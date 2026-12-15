/**
 * SEC-02 + SEC-05 (code review 2026-12-13): one SSRF-safe outbound fetch for
 * agent-supplied URLs (UCP-Agent `profile=` and return `webhook_url`).
 *
 * - The static guard must catch every literal form that WHATWG URL parsing
 *   produces for internal targets (IPv4-mapped/compatible IPv6 serialised as
 *   hex, NAT64, 6to4, trailing-dot FQDNs, decimal/octal/hex IPv4, …).
 * - Hostnames are checked against the addresses they RESOLVE to, at connect
 *   time (DNS rebinding / `127.0.0.1.nip.io`).
 * - The profile fetch goes through the same guard and its cache is bounded.
 */

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type LookupCb = (err: Error | null, addresses: Array<{ address: string; family: number }>) => void;
const mockLookup = vi.fn<(host: string, opts: unknown, cb: LookupCb) => void>();
vi.mock("node:dns", () => {
	// Accept both dns.lookup(host, cb) and dns.lookup(host, opts, cb).
	const lookup = (host: string, opts: unknown, cb?: LookupCb) => {
		return typeof opts === "function" ? mockLookup(host, {}, opts as LookupCb) : mockLookup(host, opts, cb!);
	};
	return { lookup, default: { lookup } };
});

/**
 * Fake `node:https`: instead of opening a socket it runs the request's
 * `lookup` hook (as net/tls would) and records the address it would connect
 * to. A request without a lookup hook is recorded as "unguarded".
 */
const connects: string[] = [];
type FakeLookup = (host: string, opts: unknown, cb: (err: Error | null, address?: unknown) => void) => void;
vi.mock("node:https", () => {
	const request = (
		url: URL,
		opts: { lookup?: FakeLookup },
		onResponse: (res: EventEmitter & { statusCode: number; headers: object }) => void,
	) => {
		const req = Object.assign(new EventEmitter(), {
			write: () => {},
			end: () => {
				const respond = (address: string) => {
					connects.push(address);
					const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
					onResponse(res);
					res.emit("end");
				};
				if (!opts.lookup) return respond(`${url.hostname} (unguarded)`);
				opts.lookup(url.hostname, {}, (err, address) => {
					if (err) req.emit("error", err);
					else respond(String(address));
				});
			},
		});
		return req;
	};
	return { request, default: { request } };
});

const { validateOutboundWebhookUrl, isBlockedIpAddress } = await import("@/lib/commerce/identity/url-guard");
const { safeFetch } = await import("@/lib/commerce/identity/outbound-fetch");
const { resolvePlatformProfile, _platformProfileCacheSize, _resetPlatformProfileCache } =
	await import("@/lib/channels/ucp/platform-profile");

function resolvesTo(...addresses: string[]) {
	mockLookup.mockImplementation((...args: unknown[]) => {
		const cb = args[2];
		if (typeof cb !== "function") return; // vitest may probe the spy with no args
		(cb as LookupCb)(
			null,
			addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
		);
	});
}

describe("static outbound URL guard (SEC-05)", () => {
	it.each([
		["IPv4-mapped IPv6 loopback (serialised [::ffff:7f00:1])", "https://[::ffff:127.0.0.1]/cb"],
		["IPv4-mapped IPv6 metadata (serialised [::ffff:a9fe:a9fe])", "https://[::ffff:169.254.169.254]/cb"],
		["IPv4-mapped IPv6, hex form", "https://[::ffff:7f00:1]/cb"],
		["IPv4-compatible IPv6", "https://[::127.0.0.1]/cb"],
		["SIIT ::ffff:0:0:0/96", "https://[::ffff:0:7f00:1]/cb"],
		["NAT64 64:ff9b::/96 → 127.0.0.1", "https://[64:ff9b::7f00:1]/cb"],
		["NAT64 local-use 64:ff9b:1::/48", "https://[64:ff9b:1::1]/cb"],
		["6to4 2002::/16 → 127.0.0.1", "https://[2002:7f00:1::]/cb"],
		["Teredo 2001::/32", "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/cb"],
		["site-local fed0::", "https://[fed0::1]/cb"],
		["link-local fe80::", "https://[fe80::1]/cb"],
		["multicast ff02::1", "https://[ff02::1]/cb"],
		["unspecified ::", "https://[::]/cb"],
		["trailing-dot localhost", "https://localhost./cb"],
		["trailing-dot GCP metadata", "https://metadata.google.internal./cb"],
		["trailing-dot *.internal", "https://svc.internal./cb"],
		["decimal IPv4", "https://2130706433/cb"],
		["octal IPv4", "https://0177.0.0.1/cb"],
		["hex-octet IPv4", "https://0x7f.0.0.1/cb"],
		["short IPv4", "https://127.1/cb"],
		["trailing-dot IPv4", "https://127.0.0.1./cb"],
		["TEST-NET-1", "https://192.0.2.10/cb"],
		["IETF 192.0.0.0/24", "https://192.0.0.8/cb"],
		["broadcast", "https://255.255.255.255/cb"],
		["Azure wireserver", "https://168.63.129.16/machine"],
		["non-default port (port probing)", "https://hooks.agent.example:22/cb"],
		["non-default https port", "https://hooks.agent.example:8443/cb"],
	])("blocks %s", (_label, url) => {
		expect(validateOutboundWebhookUrl(url).ok).toBe(false);
	});

	it.each([
		["public hostname", "https://hooks.agent.example/cb"],
		["public IPv4", "https://8.8.8.8/cb"],
		["public IPv6", "https://[2606:4700:4700::1111]/cb"],
		["explicit default port", "https://hooks.agent.example:443/cb"],
	])("allows %s", (_label, url) => {
		expect(validateOutboundWebhookUrl(url).ok).toBe(true);
	});

	it.each([
		["127.0.0.1", true],
		["::ffff:127.0.0.1", true],
		["::ffff:7f00:1", true],
		["::1", true],
		["10.1.2.3", true],
		["fd00::1", true],
		["64:ff9b::a9fe:a9fe", true],
		["93.184.216.34", false],
		["2606:4700:4700::1111", false],
		["64:ff9b::808:808", false],
	])("isBlockedIpAddress(%s) === %s", (ip, blocked) => {
		expect(isBlockedIpAddress(ip)).toBe(blocked);
	});
});

describe("safeFetch — resolved-address check at connect time (SEC-05 point 4)", () => {
	beforeEach(() => {
		mockLookup.mockReset();
		connects.length = 0;
	});
	afterEach(() => vi.unstubAllEnvs());

	it("connects to the address it checked when the host is public", async () => {
		resolvesTo("93.184.216.34");
		const res = await safeFetch("https://hooks.agent.example/x");
		expect(res.status).toBe(200);
		expect(connects).toEqual(["93.184.216.34"]);
	});

	it("an operator allowlist narrows the targets but never skips the resolved-address check", async () => {
		resolvesTo("127.0.0.1");
		await expect(
			safeFetch("https://hooks.agent.example/x", { allowlist: ["agent.example"] }),
		).rejects.toThrow(/private|reserved|blocked/i);
		expect(connects).toEqual([]);
	});

	it("an allowlisted internal IP literal is still refused", () => {
		vi.stubEnv("UCP_WEBHOOK_ALLOWED_HOSTS", "10.0.0.5,localhost");
		expect(validateOutboundWebhookUrl("https://10.0.0.5/cb").ok).toBe(false);
		expect(validateOutboundWebhookUrl("https://localhost/cb").ok).toBe(false);
		expect(validateOutboundWebhookUrl("https://evil.example/cb").ok).toBe(false);
	});

	it.each([["127.0.0.1"], ["169.254.169.254"], ["::ffff:127.0.0.1"], ["10.0.0.7"], ["fd12::1"]])(
		"refuses a public-looking hostname that resolves to %s",
		async (ip) => {
			resolvesTo(ip);
			await expect(
				safeFetch("https://127.0.0.1.nip.io/hook", { method: "POST", body: "{}" }),
			).rejects.toThrow(/private|reserved|blocked/i);
			expect(mockLookup).toHaveBeenCalled();
			expect(connects).toEqual([]);
		},
	);

	it("refuses when ANY resolved address is internal (mixed A records)", async () => {
		resolvesTo("93.184.216.34", "127.0.0.1");
		await expect(safeFetch("https://mixed.example/hook")).rejects.toThrow(/private|reserved|blocked/i);
	});

	it("rejects a literal internal URL before any DNS lookup", async () => {
		await expect(safeFetch("https://[::ffff:127.0.0.1]/")).rejects.toThrow();
		expect(mockLookup).not.toHaveBeenCalled();
	});
});

describe("UCP-Agent profile fetch (SEC-02)", () => {
	const fetchSpy = vi.spyOn(globalThis, "fetch");

	beforeEach(() => {
		mockLookup.mockReset();
		fetchSpy.mockReset();
		_resetPlatformProfileCache();
	});
	afterEach(() => {
		_resetPlatformProfileCache();
	});

	// UCP negotiation (platform-profile.ts): an unusable profile URL is an
	// invalid_profile_url / profile_unreachable negotiation error — what
	// matters here is that NO request reaches the internal target.
	it.each([
		["cloud metadata over http", "http://169.254.169.254/latest/meta-data/"],
		["loopback admin port", "https://127.0.0.1:8080/admin"],
		["IPv4-mapped loopback", "https://[::ffff:127.0.0.1]/.well-known/ucp"],
		["trailing-dot localhost", "https://localhost./.well-known/ucp"],
	])("never requests an internal profile URL (%s)", async (_label, url) => {
		expect((await resolvePlatformProfile(url)).ok).toBe(false);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(mockLookup).not.toHaveBeenCalled();
	});

	it("never connects when the profile host resolves to an internal address", async () => {
		connects.length = 0;
		resolvesTo("169.254.169.254");
		expect((await resolvePlatformProfile("https://profile.attacker.example/.well-known/ucp")).ok).toBe(false);
		expect(mockLookup).toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(connects).toEqual([]);
	});

	it("bounds the profile cache (unique URLs cannot grow it without limit)", async () => {
		resolvesTo("169.254.169.254");
		for (let i = 0; i < 700; i++) {
			await resolvePlatformProfile(`https://profile-${i}.attacker.example/.well-known/ucp`);
		}
		expect(_platformProfileCacheSize()).toBeLessThanOrEqual(500);
	});
});

describe("safeFetch — runtime without node:https (Workers fallback)", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("does not follow redirects and caps the body while reading it", async () => {
		vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
		let pulled = 0;
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled += 1;
				controller.enqueue(new Uint8Array(64 * 1024));
				if (pulled > 1000) controller.close();
			},
		});
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(endless, { status: 200 }));
		await expect(
			safeFetch("https://hooks.agent.example/x", { maxResponseBytes: 256 * 1024 }),
		).rejects.toThrow(/exceeds/);
		expect(pulled).toBeLessThan(20);
		expect(fetchSpy.mock.calls[0]![1]).toMatchObject({ redirect: "manual" });
		fetchSpy.mockRestore();
	});
});

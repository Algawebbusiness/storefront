import { describe, expect, it } from "vitest";
import {
	signedJsonResponse,
	signedProtocolDisabled,
	signedUnauthorized,
} from "@/lib/channels/shared/response";
import { publishedSigningKeys } from "@/lib/channels/shared/signing";
import { verifyMessage } from "@/lib/http/http-signatures";

async function verifies(res: Response): Promise<boolean> {
	const body = await res.clone().text();
	const result = await verifyMessage(
		{ kind: "response", status: res.status, headers: res.headers },
		{ keys: await publishedSigningKeys(), body, required: ["@status", "content-digest", "content-type"] },
	);
	return result.ok;
}

describe("signedJsonResponse (RFC 9421)", () => {
	it("returns the JSON body with Content-Digest and an RFC 9421 signature", async () => {
		const res = await signedJsonResponse({ hello: "world" });
		expect(res.headers.get("Content-Type")).toBe("application/json");
		expect(res.headers.get("Content-Digest")).toMatch(/^sha-256=:/);
		expect(res.headers.get("Signature")).toMatch(/^sig1=:/);
		expect(res.headers.get("UCP-Signature")).toBeNull();
		expect(await res.json()).toEqual({ hello: "world" });
	});

	it("propagates status and custom headers, and signs the status", async () => {
		const res = await signedJsonResponse({ ok: true }, { status: 201, headers: { "X-Custom": "yes" } });
		expect(res.status).toBe(201);
		expect(res.headers.get("X-Custom")).toBe("yes");
		expect(await verifies(res)).toBe(true);
	});

	it("verifies against the published key; a changed body does not", async () => {
		const res = await signedJsonResponse({ order: "ord_123", amount: 4200 });
		expect(await verifies(res)).toBe(true);
		const forged = new Response('{"order":"ord_123","amount":1}', { status: 200, headers: res.headers });
		expect(await verifies(forged)).toBe(false);
	});
});

describe("signedUnauthorized / signedProtocolDisabled", () => {
	it("returns a signed 401 with WWW-Authenticate", async () => {
		const res = await signedUnauthorized();
		expect(res.status).toBe(401);
		expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
		expect(await verifies(res)).toBe(true);
		const body = (await res.json()) as { error: { code: string } };
		expect(body.error.code).toBe("unauthorized");
	});

	it("returns a signed 404 for a disabled protocol", async () => {
		const res = await signedProtocolDisabled("UCP");
		expect(res.status).toBe(404);
		expect(await verifies(res)).toBe(true);
	});
});

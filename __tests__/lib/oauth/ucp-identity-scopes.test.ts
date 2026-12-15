/**
 * UCP identity linking (M6, spec PR 14): the standard UCP scope tokens are
 * OAuth scopes of our authorization server, and the UCP REST endpoint is an
 * RFC 8707 resource of its own.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CIMD_DEFAULT_SCOPES } from "@/lib/oauth/config";
import { defaultAudience, mcpShopResource, ucpRestResource, validateResource } from "@/lib/oauth/discovery";
import { mapOAuthToAgentScopes, UCP_SCOPES, USER_DATA_AGENT_SCOPES, VALID_SCOPES } from "@/lib/oauth/scopes";

const ORIGIN = "https://shop.example.cz";

/** `scope_token` patterns of the vendored identity_linking.json, per release. */
const SCOPE_TOKEN = {
	"2026-04-08": /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_]*)+:[a-z][a-z0-9_]*$/,
	"2026-08-25": /^[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]*[a-z0-9_])?)+:[a-z][a-z0-9_]*$/,
};

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("UCP scope tokens", () => {
	it("cover the well-known scopes of every capability we advertise and are accepted OAuth scopes", () => {
		expect([...UCP_SCOPES].sort()).toEqual([
			"dev.ucp.shopping.cart:manage",
			"dev.ucp.shopping.catalog.lookup:read",
			"dev.ucp.shopping.catalog.search:read",
			"dev.ucp.shopping.checkout:manage",
			"dev.ucp.shopping.order:manage",
			"dev.ucp.shopping.order:read",
		]);
		for (const scope of UCP_SCOPES) {
			expect(VALID_SCOPES).toContain(scope);
			expect(scope).toMatch(SCOPE_TOKEN["2026-04-08"]);
			expect(scope).toMatch(SCOPE_TOKEN["2026-08-25"]);
		}
	});

	it("map to the protocol scopes their capability's operations need", () => {
		const mapped = (s: string) => mapOAuthToAgentScopes(s).sort();
		expect(mapped("dev.ucp.shopping.order:read")).toEqual(["order.read"]);
		expect(mapped("dev.ucp.shopping.order:manage")).toEqual(["order.return"]);
		expect(mapped("dev.ucp.shopping.checkout:manage")).toEqual([
			"catalog.read",
			"checkout.complete",
			"checkout.create",
		]);
		expect(mapped("dev.ucp.shopping.cart:manage")).toEqual(["cart.create", "cart.update", "catalog.read"]);
		expect(mapped("dev.ucp.shopping.catalog.search:read dev.ucp.shopping.catalog.lookup:read")).toEqual([
			"catalog.read",
		]);
		expect(mapped("dev.ucp.shopping.order:write")).toEqual([]);
	});

	it("user-data protocol scopes are the ones that read or change the buyer's records", () => {
		expect([...USER_DATA_AGENT_SCOPES].sort()).toEqual([
			"customer.read",
			"customer.update",
			"order.read",
			"order.return",
		]);
	});

	it("metadata-document clients may be granted them unless the operator narrows the default", () => {
		for (const scope of UCP_SCOPES) expect(CIMD_DEFAULT_SCOPES).toContain(scope);
		expect(CIMD_DEFAULT_SCOPES).not.toContain("addresses");
	});
});

describe("UCP audience (RFC 8707)", () => {
	it("the UCP REST endpoint is a protected resource while UCP is enabled", () => {
		vi.stubEnv("UCP_ENABLED", "true");
		expect(ucpRestResource(ORIGIN)).toBe(`${ORIGIN}/api/ucp/rest`);
		expect(validateResource(`${ORIGIN}/api/ucp/rest/`, ORIGIN)).toBe(`${ORIGIN}/api/ucp/rest`);
		expect(validateResource(mcpShopResource(ORIGIN), ORIGIN)).toBe(mcpShopResource(ORIGIN));
		expect(validateResource(`${ORIGIN}/api/ucp/rest/orders`, ORIGIN)).toBeNull();
		vi.stubEnv("UCP_ENABLED", "false");
		expect(validateResource(`${ORIGIN}/api/ucp/rest`, ORIGIN)).toBeNull();
	});

	it("an authorization with UCP scopes and no resource is bound to the UCP endpoint", () => {
		vi.stubEnv("UCP_ENABLED", "true");
		expect(defaultAudience("dev.ucp.shopping.order:read", ORIGIN)).toBe(`${ORIGIN}/api/ucp/rest`);
		expect(defaultAudience("profile dev.ucp.shopping.checkout:manage", ORIGIN)).toBe(
			`${ORIGIN}/api/ucp/rest`,
		);
		expect(defaultAudience("profile checkout orders", ORIGIN)).toBeUndefined();
		vi.stubEnv("UCP_ENABLED", "false");
		expect(defaultAudience("dev.ucp.shopping.order:read", ORIGIN)).toBeUndefined();
	});
});

import { describe, expect, it } from "vitest";
import type { CommerceError } from "@/lib/commerce/model/error";
import {
	TRANSPORT_ERROR_STATUS,
	businessErrorReply,
	commerceErrorReply,
	errorMessage,
	errorResponseBody,
	infoMessage,
	mapCommerceError,
	mcpErrorCode,
	toUcpMessage,
	transportError,
	warningMessage,
	type TransportErrorCode,
} from "@/lib/channels/ucp/errors";
import { UCP_VERSIONS } from "@/lib/channels/ucp/versions";
import { validateUcp } from "../../protocols/ucp/validate-ucp";

const ERROR_RESPONSE: Record<string, string> = {
	"2026-08-25": "schemas/common/types/error_response.json",
	"2026-04-08": "schemas/shopping/types/error_response.json",
};
const MESSAGE: Record<string, string> = {
	"2026-08-25": "schemas/common/types/message.json",
	"2026-04-08": "schemas/shopping/types/message.json",
};

const ALL_ERRORS: CommerceError[] = [
	{ kind: "not_found", resource: "checkout" },
	{ kind: "not_found", resource: "cart" },
	{ kind: "not_found", resource: "order" },
	{ kind: "not_found", resource: "product" },
	{ kind: "not_found", resource: "return" },
	{ kind: "invalid_input", path: "$.buyer.email", reason: "Enter a valid e-mail address" },
	{ kind: "out_of_stock", lineItemId: "li_1", available: 2 },
	{ kind: "out_of_stock" },
	{ kind: "payment_declined", recoverable: true, reason: "card_declined" },
	{ kind: "payment_declined", recoverable: false },
	{ kind: "needs_buyer", reason: "approval", continueUrl: "https://shop.example/approve/1" },
	{ kind: "needs_buyer", reason: "3ds", continueUrl: "https://shop.example/3ds/1" },
	{ kind: "needs_buyer", reason: "sign_in", continueUrl: "https://shop.example/login" },
	{ kind: "conflict", reason: "This checkout is being completed and can no longer be changed" },
	{ kind: "upstream", message: "saleor: connection refused at 10.0.0.5:8000" },
];

describe("message helpers", () => {
	it.each(UCP_VERSIONS)("every helper output validates against message.json at %s", (version) => {
		for (const message of [
			errorMessage("out_of_stock", "Out of stock", { path: "$.line_items[0]", severity: "recoverable" }),
			errorMessage("x", "y"),
			warningMessage("final_sale", "Final sale", { presentation: "disclosure", path: "$.line_items[0]" }),
			warningMessage("prop65", "Warning", { url: "https://p65warnings.ca.gov/" }),
			infoMessage("Free shipping", { code: "free_shipping" }),
			infoMessage("Hello"),
		]) {
			const result = validateUcp(version, MESSAGE[version]!, message);
			expect(result.errors).toBe("");
		}
	});

	it("errorMessage defaults to recoverable", () => {
		expect(errorMessage("a", "b").severity).toBe("recoverable");
	});

	it("errorResponseBody requires at least one message", () => {
		expect(() => errorResponseBody("2026-08-25", [])).toThrow();
	});
});

describe("mapCommerceError", () => {
	it.each(ALL_ERRORS.map((e) => [e.kind, e] as const))(
		"%s maps to a valid error_response",
		(_kind, error) => {
			for (const version of UCP_VERSIONS) {
				const reply = commerceErrorReply(version, error, "https://shop.example/");
				if (error.kind === "upstream") {
					expect(reply.status).toBe(503);
					continue;
				}
				expect(reply.status).toBe(200);
				const result = validateUcp(version, ERROR_RESPONSE[version]!, reply.body);
				expect(result.errors).toBe("");
				expect(reply.body).toMatchObject({ ucp: { version, status: "error" } });
			}
		},
	);

	it("not_found is unrecoverable and reveals nothing else", () => {
		const mapped = mapCommerceError({ kind: "not_found", resource: "order" });
		expect(mapped).toMatchObject({
			kind: "message",
			message: { type: "error", code: "not_found", severity: "unrecoverable" },
		});
	});

	it("unknown product points at the line items", () => {
		expect(mapCommerceError({ kind: "not_found", resource: "product" })).toMatchObject({
			message: { path: "$.line_items" },
		});
	});

	it("invalid_input keeps its path", () => {
		expect(mapCommerceError({ kind: "invalid_input", path: "$.buyer.email", reason: "bad" })).toMatchObject({
			message: { code: "invalid_input", path: "$.buyer.email", severity: "recoverable" },
		});
	});

	it("out_of_stock uses the standard code", () => {
		expect(mapCommerceError({ kind: "out_of_stock" })).toMatchObject({
			message: { code: "out_of_stock", path: "$.line_items" },
		});
	});

	it("payment_declined → payment_failed, severity follows recoverability", () => {
		expect(mapCommerceError({ kind: "payment_declined", recoverable: true })).toMatchObject({
			message: { code: "payment_failed", severity: "recoverable", path: "$.payment" },
		});
		expect(mapCommerceError({ kind: "payment_declined", recoverable: false })).toMatchObject({
			message: { severity: "unrecoverable" },
		});
	});

	it("needs_buyer → requires_buyer_* severity and continue_url", () => {
		const approval = commerceErrorReply("2026-08-25", {
			kind: "needs_buyer",
			reason: "approval",
			continueUrl: "https://shop.example/approve/1",
		});
		expect(approval.body).toMatchObject({
			messages: [{ severity: "requires_buyer_review" }],
			continue_url: "https://shop.example/approve/1",
		});
		expect(
			mapCommerceError({ kind: "needs_buyer", reason: "sign_in", continueUrl: "https://x.example" }),
		).toMatchObject({ message: { code: "identity_required", severity: "requires_buyer_input" } });
	});

	it("upstream → 503 with Retry-After and no upstream detail", () => {
		const reply = commerceErrorReply("2026-08-25", { kind: "upstream", message: "saleor: 10.0.0.5 refused" });
		expect(reply.status).toBe(503);
		expect(reply.headers?.["Retry-After"]).toBe("5");
		expect(JSON.stringify(reply.body)).not.toContain("10.0.0.5");
		expect(reply.body).toMatchObject({ code: "service_unavailable" });
	});
});

describe("transportError", () => {
	it.each(Object.entries(TRANSPORT_ERROR_STATUS))("%s → %i with a flat body", (code, status) => {
		const reply = transportError(code as TransportErrorCode, "why");
		expect(reply.status).toBe(status);
		expect(reply.body).toEqual({ code, content: "why" });
	});

	it("negotiation statuses follow the spec table", () => {
		expect(TRANSPORT_ERROR_STATUS.invalid_profile_url).toBe(400);
		expect(TRANSPORT_ERROR_STATUS.profile_unreachable).toBe(424);
		expect(TRANSPORT_ERROR_STATUS.profile_malformed).toBe(422);
		expect(TRANSPORT_ERROR_STATUS.version_unsupported).toBe(422);
	});

	it('401 carries WWW-Authenticate: Bearer realm="ucp"', () => {
		expect(transportError("unauthorized", "x").headers).toEqual({ "WWW-Authenticate": 'Bearer realm="ucp"' });
		expect(transportError("signature_invalid", "x").headers?.["WWW-Authenticate"]).toBe('Bearer realm="ucp"');
	});

	it("a caller-supplied WWW-Authenticate wins", () => {
		const reply = transportError("unauthorized", "x", {
			headers: {
				"www-authenticate":
					'Bearer resource_metadata="https://s.example/.well-known/oauth-protected-resource"',
			},
		});
		expect(Object.keys(reply.headers!)).toEqual(["www-authenticate"]);
	});

	it("Retry-After and continue_url", () => {
		const reply = transportError("rate_limited", "slow down", {
			retryAfterS: 12.2,
			continueUrl: "https://shop.example/",
		});
		expect(reply.headers).toEqual({ "Retry-After": "13" });
		expect(reply.body).toEqual({
			code: "rate_limited",
			content: "slow down",
			continue_url: "https://shop.example/",
		});
	});

	it("MCP codes", () => {
		expect(mcpErrorCode("profile_unreachable")).toBe(-32001);
		expect(mcpErrorCode("version_unsupported")).toBe(-32001);
		expect(mcpErrorCode("signature_invalid")).toBe(-32000);
		expect(mcpErrorCode("digest_mismatch")).toBe(-32600);
		expect(mcpErrorCode("idempotency_conflict")).toBe(-32000);
		expect(mcpErrorCode("internal_error")).toBe(-32603);
	});
});

describe("businessErrorReply", () => {
	it("capabilities_incompatible is a 200 error_response", () => {
		const reply = businessErrorReply(
			"2026-08-25",
			[
				errorMessage("capabilities_incompatible", "No compatible capabilities", {
					severity: "unrecoverable",
				}),
			],
			"https://shop.example/",
		);
		expect(reply.status).toBe(200);
		expect(validateUcp("2026-08-25", ERROR_RESPONSE["2026-08-25"]!, reply.body).errors).toBe("");
	});
});

describe("toUcpMessage", () => {
	it("maps severities and rewrites paths", () => {
		expect(
			toUcpMessage(
				{ severity: "error", code: "missing", path: "$.shipping_address", content: "Add an address" },
				(p) => (p === "$.shipping_address" ? "$.fulfillment" : p),
			),
		).toEqual({
			type: "error",
			code: "missing",
			content: "Add an address",
			severity: "recoverable",
			path: "$.fulfillment",
		});
		expect(toUcpMessage({ severity: "error", code: "requires_buyer", content: "x" })).toMatchObject({
			severity: "requires_buyer_input",
		});
		expect(
			toUcpMessage({ severity: "warning", code: "disclosure", content: "x", path: "$.line_items[0]" }),
		).toEqual({
			type: "warning",
			code: "disclosure",
			content: "x",
			path: "$.line_items[0]",
			presentation: "disclosure",
		});
		expect(toUcpMessage({ severity: "info", code: "other", content: "x" })).toEqual({
			type: "info",
			content: "x",
			code: "other",
		});
	});

	it("drops a path the rewriter does not know", () => {
		expect(
			toUcpMessage({ severity: "error", code: "invalid", path: "$.internal", content: "x" }, () => undefined),
		).not.toHaveProperty("path");
	});
});

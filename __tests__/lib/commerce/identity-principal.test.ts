import { describe, expect, it } from "vitest";
import { toPrincipal } from "@/lib/commerce/identity/principal";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";

const agent = { id: "agent-1", scope: ["catalog.read"] } as unknown as AgentIdentity;

describe("toPrincipal", () => {
	it("carries the auth method, customer and platform profile", () => {
		expect(
			toPrincipal(
				{
					agent,
					authMethod: "oauth",
					profileUrl: "https://platform.example/profile",
					userContext: { userId: "u1", email: "a@b.cz", scope: "checkout", saleorToken: "" },
				},
				"ucp",
				{ protocolVersion: "2026-04-08" },
			),
		).toEqual({
			channel: "ucp",
			agent,
			authMethod: "oauth",
			customer: { userId: "u1", email: "a@b.cz", scope: "checkout" },
			platformProfileUrl: "https://platform.example/profile",
			protocolVersion: "2026-04-08",
		});
	});

	it("never copies the Saleor token into the Principal", () => {
		const p = toPrincipal(
			{ agent, userContext: { userId: "u1", email: "a@b.cz", scope: "", saleorToken: "secret" } },
			"mcp",
		);
		expect(JSON.stringify(p)).not.toContain("secret");
	});

	it("derives the auth method when an older caller does not set it", () => {
		expect(toPrincipal({ agent, isLegacy: true }, "acp").authMethod).toBe("api-key");
		expect(toPrincipal({ agent, isLegacy: false }, "acp").authMethod).toBe("http-signature");
		expect(
			toPrincipal({ agent, userContext: { userId: "u", email: "e", scope: "", saleorToken: "" } }, "acp")
				.authMethod,
		).toBe("oauth");
	});
});

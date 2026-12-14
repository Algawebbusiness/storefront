/**
 * PERF-03: only the auth SDK's own cookies may trigger the `CurrentUser`
 * query — not the locale, checkout-id or analytics cookies every visitor has.
 */

import { describe, expect, it } from "vitest";
import { encodeCookieName } from "@/lib/auth/constants";
import { hasSaleorAuthCookie, saleorAuthCookieNames } from "@/lib/auth/session-cookies";

const API = "https://saleor.example/graphql/";
const refreshName = encodeCookieName(`${API}+saleor_auth_module_refresh_token`);
const accessName = encodeCookieName(`${API}+saleor_auth_access_token`);

describe("hasSaleorAuthCookie", () => {
	it("anonymous visitor with locale / checkout / analytics cookies → false", () => {
		expect(
			hasSaleorAuthCookie(
				[
					{ name: "NEXT_LOCALE", value: "cs" },
					{ name: "checkoutId-default-channel", value: "Q2hlY2tvdXQ6MQ==" },
					{ name: "_ga", value: "GA1.1.1" },
				],
				API,
			),
		).toBe(false);
	});

	it("refresh-token cookie alone (access token expired) → true", () => {
		expect(hasSaleorAuthCookie([{ name: refreshName, value: "rt" }], API)).toBe(true);
	});

	it("access-token cookie → true", () => {
		expect(hasSaleorAuthCookie([{ name: accessName, value: "at" }], API)).toBe(true);
	});

	it("empty (cleared) auth cookie → false", () => {
		expect(hasSaleorAuthCookie([{ name: refreshName, value: "" }], API)).toBe(false);
	});

	it("auth cookie of a different Saleor API → false", () => {
		const other = encodeCookieName("https://other.example/graphql/+saleor_auth_module_refresh_token");
		expect(hasSaleorAuthCookie([{ name: other, value: "rt" }], API)).toBe(false);
	});

	it("without a configured API URL, falls back to the SDK suffix", () => {
		expect(hasSaleorAuthCookie([{ name: refreshName, value: "rt" }], "")).toBe(true);
		expect(hasSaleorAuthCookie([{ name: "NEXT_LOCALE", value: "cs" }], "")).toBe(false);
	});

	it("names match the encoding used by the server cookie storage", () => {
		expect(saleorAuthCookieNames(API)).toEqual([refreshName, accessName]);
	});
});

/**
 * QUAL-04 — small correctness fixes, one assertion group per point.
 *  1. Sitelinks SearchAction must target the parameter /search actually reads.
 *  2. OrderReceipt must not print a made-up "$0.00" when the total is unknown.
 *  4. Signature parsing must keep base64 "=" padding in the signature (now RFC 9421).
 *  6. robots.txt must block the channel-scoped private routes and /oauth/.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildWebSiteJsonLd } from "@/lib/seo/json-ld";
import { parseSignatures } from "@/lib/http/http-signatures";
import robots from "@/app/robots";
import { OrderReceipt } from "@/mcp-apps/src/components/OrderReceipt";

describe("QUAL-04 point 1 — SearchAction target", () => {
	it("uses ?query=, the parameter the search page reads", () => {
		const jsonLd = buildWebSiteJsonLd("default-channel") as unknown as {
			potentialAction: { target: string };
		};
		expect(jsonLd.potentialAction.target).toMatch(/\/default-channel\/search\?query=\{search_term_string\}$/);
	});
});

describe("QUAL-04 point 2 — OrderReceipt with an unknown total", () => {
	it("renders a dash instead of a zero amount", () => {
		const html = renderToStaticMarkup(
			createElement(OrderReceipt, {
				payload: {
					id: "ord_1",
					number: "42",
					status: "UNFULFILLED",
					statusDisplay: "UNFULFILLED",
					currency: null,
					total: null,
					isPaid: true,
				},
			}),
		);
		expect(html).toContain("Order #42");
		expect(html).not.toMatch(/0[.,]00/);
		expect(html).toContain("—");
	});
});

describe("QUAL-04 point 4 — signature parsing", () => {
	it("keeps the trailing base64 padding of the signature", () => {
		const [parsed] = parseSignatures('sig1=("@method");keyid="k1"', "sig1=:AbC+/w==:");
		expect(Array.from(parsed!.signature)).toEqual([0x01, 0xb0, 0xbe, 0xff]);
		expect(parsed!.params.get("keyid")).toBe("k1");
	});
});

/** Google robots.txt semantics: prefix match, `*` = any run of chars (incl. "/"), trailing `$` = end of URL. */
function robotsMatches(pattern: string, url: string): boolean {
	const anchored = pattern.endsWith("$");
	const body = (anchored ? pattern.slice(0, -1) : pattern)
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${body}${anchored ? "$" : ""}`).test(url);
}

describe("QUAL-04 point 6 — robots.txt", () => {
	const rules = robots().rules;
	const rule = Array.isArray(rules) ? rules[0] : rules;
	const disallow = ([] as string[]).concat(rule?.disallow ?? []);
	const blocked = (url: string) => disallow.some((pattern) => robotsMatches(pattern, url));

	it("blocks the channel-scoped private routes, checkout and OAuth", () => {
		for (const url of [
			"/default-channel/cart",
			"/default-channel/account",
			"/default-channel/account/orders/12",
			"/default-channel/login",
			"/default-channel/login?next=%2Faccount",
			"/default-channel/orders",
			"/checkout?checkout=abc",
			"/oauth/authorize?client_id=x",
			"/api/ucp/rest/carts",
		]) {
			expect(blocked(url), url).toBe(true);
		}
	});

	it("does not block catalog pages whose slug merely starts with a private word", () => {
		for (const url of [
			"/default-channel",
			"/default-channel/products/cartridge-black",
			"/default-channel/categories/accounting",
			"/default-channel/products/login-kit",
			"/default-channel/blog/orders-faq",
			"/cartier-channel/products/x",
		]) {
			expect(blocked(url), url).toBe(false);
		}
	});
});

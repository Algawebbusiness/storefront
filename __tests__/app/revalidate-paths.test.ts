/**
 * QUAL-03 (point 2): server actions must revalidate the real route patterns.
 * Every storefront route lives under `/[channel]/(main)/…`; literal "/cart",
 * "/account/addresses" or "/" match no route, so those calls did nothing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ revalidatePath, revalidateTag: vi.fn() }));

const gql = vi.hoisted(() => ({ authed: vi.fn() }));
vi.mock("@/lib/graphql", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/graphql")>()),
	executeAuthenticatedGraphQL: gql.authed,
}));
// The cart actions act on the cookie cart through the visitor-cart session
// helpers (WebMCP step 1); their Saleor calls are not under test here.
const session = vi.hoisted(() => ({ setCurrentCartLineQuantity: vi.fn() }));
vi.mock("@/lib/channels/storefront/session", () => session);
vi.mock("next/headers", () => ({
	cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {}, getAll: () => [] }),
}));

const KNOWN_ROUTE_PATTERNS = new Set([
	"/[channel]/(main)/cart",
	"/[channel]/(main)/account",
	"/[channel]/(main)/account/addresses",
]);

function assertOnlyRealRoutes() {
	expect(revalidatePath).toHaveBeenCalled();
	for (const [path] of revalidatePath.mock.calls as [string, string?][]) {
		expect(KNOWN_ROUTE_PATTERNS.has(path), `revalidatePath(${JSON.stringify(path)})`).toBe(true);
	}
}

describe("revalidatePath targets real routes", () => {
	beforeEach(() => {
		revalidatePath.mockReset();
		gql.authed.mockReset();
	});

	it("cart line update / delete (cart drawer)", async () => {
		session.setCurrentCartLineQuantity.mockResolvedValue({ ok: true, value: { id: "chk", cart: {} } });
		const { deleteCartLine, updateCartLineQuantity } = await import("@/ui/components/cart/actions");
		await deleteCartLine("default-channel", "line");
		await updateCartLineQuantity("default-channel", "line", 2);
		assertOnlyRealRoutes();
		expect(revalidatePath).toHaveBeenCalledWith("/[channel]/(main)/cart", "page");
		// The cart comes from the cookie, never from the client.
		expect(session.setCurrentCartLineQuantity).toHaveBeenCalledWith("default-channel", {
			lineId: "line",
			quantity: 0,
		});
		expect(session.setCurrentCartLineQuantity).toHaveBeenCalledWith("default-channel", {
			lineId: "line",
			quantity: 2,
		});
	});

	it("account address book", async () => {
		gql.authed.mockResolvedValue({ ok: true, data: { accountAddressDelete: { errors: [] } } });
		const { deleteAddress } = await import("@/app/[channel]/(main)/account/actions");
		const fd = new FormData();
		fd.set("id", "QWRkcmVzczox");
		await deleteAddress(fd);
		assertOnlyRealRoutes();
	});
});

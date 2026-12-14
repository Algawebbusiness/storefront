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
		gql.authed.mockResolvedValue({
			ok: true,
			data: { checkoutLinesDelete: { checkout: { lines: [{}], channel: { slug: "default-channel" } } } },
		});
		const { deleteCartLine, updateCartLineQuantity } = await import("@/ui/components/cart/actions");
		await deleteCartLine("chk", "line");
		await updateCartLineQuantity("chk", "line", 2);
		assertOnlyRealRoutes();
		expect(revalidatePath).toHaveBeenCalledWith("/[channel]/(main)/cart", "page");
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

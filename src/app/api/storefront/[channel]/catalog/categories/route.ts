import { categoriesHandler } from "@/lib/channels/storefront/catalog-routes";

/** Storefront BFF: category tree, two levels (docs/specs/webmcp.md). */
export async function GET(request: Request, { params }: { params: Promise<{ channel: string }> }) {
	const { channel } = await params;
	return categoriesHandler(request, channel);
}

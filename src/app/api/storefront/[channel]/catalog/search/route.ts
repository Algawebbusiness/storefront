import { searchHandler } from "@/lib/channels/storefront/catalog-routes";

/** Storefront BFF: product search for the page's own tools (docs/specs/webmcp.md). */
export async function GET(request: Request, { params }: { params: Promise<{ channel: string }> }) {
	const { channel } = await params;
	return searchHandler(request, channel);
}

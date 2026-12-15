import { productHandler } from "@/lib/channels/storefront/catalog-routes";

/** Storefront BFF: product detail with variants (docs/specs/webmcp.md). */
export async function GET(
	request: Request,
	{ params }: { params: Promise<{ channel: string; slug: string }> },
) {
	const { channel, slug } = await params;
	return productHandler(request, channel, slug);
}

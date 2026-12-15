import { storeInfoHandler } from "@/lib/channels/storefront/catalog-routes";

/** Storefront BFF: store information (docs/specs/webmcp.md). */
export async function GET(request: Request, { params }: { params: Promise<{ channel: string }> }) {
	const { channel } = await params;
	return storeInfoHandler(request, channel);
}

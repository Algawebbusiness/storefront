/**
 * UCP REST — Catalog product detail
 *
 * GET /api/ucp/rest/catalog/products/:slug
 *
 * Returns a full UCP catalog item including variants and structured attributes.
 * Cached for 5 minutes.
 */

import { mapProductToCatalogItem } from "@/lib/protocols/shared/catalog-mapper";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";
import { getDefaultChannel } from "@/lib/commerce/saleor/client";
import { canonicalToLegacyProtocolProduct, getCatalogProduct } from "@/lib/commerce/services/catalog";

interface ProductParams {
	slug: string;
}

export const GET = withUcpRoute<ProductParams>(
	{
		action: "catalog.product_detail",
		scope: "catalog.read",
		resourceId: (p) => p.slug,
	},
	async (_request, auth, { slug }) => {
		const channel = getDefaultChannel();
		const result = await getCatalogProduct({ slug, channel });

		if (!result.ok) {
			if (result.error.kind === "not_found") {
				return signedJsonResponse(
					{ error: { code: "not_found", message: `Product ${slug} not found` } },
					{ status: 404 },
				);
			}
			const message = result.error.kind === "upstream" ? result.error.message : "Catalog lookup failed";
			return signedJsonResponse({ error: { code: "server_error", message } }, { status: 500 });
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);
		return signedJsonResponse({
			ucp: ucpMeta,
			item: mapProductToCatalogItem(canonicalToLegacyProtocolProduct(result.value), channel, {
				includeVariants: true,
			}),
		});
	},
);

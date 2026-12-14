/**
 * UCP REST — Catalog categories
 *
 * GET /api/ucp/rest/catalog/categories
 *
 * Returns top-level categories (level 0) with channel-scoped product counts and
 * up to 50 immediate children per category. Cached for 5 minutes.
 */

import { mapCategoryToCatalogCategory } from "@/lib/protocols/shared/catalog-mapper";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";
import { getDefaultChannel } from "@/lib/commerce/saleor/client";
import { canonicalToLegacyProtocolCategory, listCatalogCategories } from "@/lib/commerce/services/catalog";

export const GET = withUcpRoute(
	{ action: "catalog.list_categories", scope: "catalog.read" },
	async (_request, auth) => {
		const channel = getDefaultChannel();
		const result = await listCatalogCategories({ first: 100, channel });

		if (!result.ok) {
			return signedJsonResponse(
				{ error: { code: "server_error", message: result.error.message } },
				{ status: 500 },
			);
		}

		const categories = result.value.map((snapshot) =>
			mapCategoryToCatalogCategory(canonicalToLegacyProtocolCategory(snapshot)),
		);

		const ucpMeta = await buildUcpMeta(auth.profileUrl);
		return signedJsonResponse({ ucp: ucpMeta, categories });
	},
);

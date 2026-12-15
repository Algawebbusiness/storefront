/**
 * Store facts every agent channel answers with (MCP `get_store_info`, the
 * WebMCP page tool of the same name). From `brandConfig` only: no Saleor call,
 * no visitor data.
 */
import { brandConfig } from "@/config/brand";
import { getBaseUrl } from "@/lib/seo";

export interface StoreInfo {
	name: string;
	organization: string;
	tagline: string;
	url: string;
	contact: { email: string | null; phone: string | null };
	social: { twitter: string | null; instagram: string | null; facebook: string | null };
	policies: { returns: string };
}

export function buildStoreInfo(): StoreInfo {
	return {
		name: brandConfig.siteName,
		organization: brandConfig.organizationName,
		tagline: brandConfig.tagline,
		url: getBaseUrl(),
		contact: {
			email: brandConfig.contactEmail,
			phone: brandConfig.contactPhone,
		},
		social: {
			twitter: brandConfig.social.twitter ? `https://twitter.com/${brandConfig.social.twitter}` : null,
			instagram: brandConfig.social.instagram
				? `https://instagram.com/${brandConfig.social.instagram}`
				: null,
			facebook: brandConfig.social.facebook,
		},
		policies: {
			returns: "14 days without reason",
		},
	};
}

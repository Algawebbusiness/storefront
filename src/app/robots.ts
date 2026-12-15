import { type MetadataRoute } from "next";
import { getBaseUrl } from "@/lib/seo";

export default function robots(): MetadataRoute.Robots {
	const baseUrl = getBaseUrl();

	return {
		rules: [
			{
				userAgent: "*",
				allow: "/",
				// Private pages live under /[channel]/…. Google matches robots
				// patterns as prefixes and `*` spans "/", so every channel-scoped
				// rule is anchored (`$`, `?`, `/`) — a bare "/*/cart" would also
				// hide catalog URLs like /<channel>/products/cartridge-….
				disallow: [
					"/api/",
					"/checkout",
					"/oauth/",
					...["cart", "account", "login", "orders"].flatMap((page) => [
						`/*/${page}$`,
						`/*/${page}?`,
						`/*/${page}/`,
					]),
				],
			},
		],
		sitemap: `${baseUrl}/sitemap.xml`,
	};
}

import type { Metadata } from "next";
import { Suspense } from "react";
import { buildOrganizationJsonLd, buildWebSiteJsonLd, JsonLdScript } from "@/lib/seo";
import { brandConfig } from "@/config/brand";
import { siteConfig } from "@/lib/site/config";
import { siteSlots } from "@/lib/site/slots";
import { DefaultHomePage } from "@/ui/components/home/featured-products";

/** Title/description: `home` in src/site/config.ts, else the brand defaults. */
export const metadata: Metadata = {
	title: siteConfig.home.title ?? brandConfig.siteName,
	description: siteConfig.home.description ?? brandConfig.description,
};

/**
 * Homepage. The body comes from the site layer (`HomePage` slot in
 * src/site/slots.tsx, default: featured-products grid); the Organization and
 * WebSite JSON-LD stay in core so no shop loses them.
 */
export default async function Page(props: { params: Promise<{ channel: string }> }) {
	const { channel } = await props.params;
	const organizationJsonLd = buildOrganizationJsonLd();
	const webSiteJsonLd = buildWebSiteJsonLd(channel);
	const HomePage = siteSlots.HomePage ?? DefaultHomePage;

	return (
		<>
			<JsonLdScript data={organizationJsonLd} />
			<JsonLdScript data={webSiteJsonLd} />
			{/* A slot that suspends streams here instead of making the JSON-LD dynamic. */}
			<Suspense>
				<HomePage channel={channel} />
			</Suspense>
		</>
	);
}

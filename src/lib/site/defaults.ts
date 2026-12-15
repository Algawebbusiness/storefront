/**
 * Neutral defaults of the site layer — the template's own look.
 *
 * A fork never edits this file: it overrides values in `src/site/config.ts`.
 * When the template adds a new site option, its default goes here, so forks
 * keep building without touching their site config.
 */

import type { SiteConfig } from "./types";

export const siteDefaults: SiteConfig = {
	id: "template",
	brand: {
		siteName: "Saleor Store",
		copyrightHolder: "Saleor Demo Store",
		organizationName: "Saleor Store",
		defaultBrand: "Saleor Store",
		tagline: "Premium products with exceptional quality. Discover our curated collection.",
		description: "Starter pack for building performant e-commerce experiences with Saleor.",
		logoAriaLabel: "Store",
		titleTemplate: "%s | Saleor Store",
		logoUrl: "/logo.svg",
		contactPhone: null,
		contactEmail: null,
		social: {
			twitter: null,
			instagram: null,
			facebook: null,
		},
		logo: {
			type: "image",
			src: "/logo.svg",
			darkSrc: "/logo-dark.svg",
			width: 100,
			height: 23,
			alt: "Paper by Saleor",
		},
	},
	i18n: {
		defaultLocale: "cs",
	},
	header: {
		nav: {
			allProductsLink: true,
			allProductsLabel: "All",
			saleorMenu: "navbar",
			items: [],
		},
	},
	footer: {
		saleorMenu: "footer",
		columns: [
			{
				title: { t: "footer.support" },
				links: [
					{ label: { t: "footer.contactUs" }, href: "/contact" },
					{ label: { t: "footer.faqs" }, href: "/faq" },
					{ label: { t: "footer.shipping" }, href: "/shipping" },
					{ label: { t: "footer.returns" }, href: "/returns" },
				],
			},
			{
				title: { t: "footer.company" },
				links: [
					{ label: { t: "footer.about" }, href: "/about" },
					{ label: { t: "footer.sustainability" }, href: "/sustainability" },
					{ label: { t: "footer.careers" }, href: "/careers" },
					{ label: { t: "footer.press" }, href: "/press" },
				],
			},
		],
		legalLinks: [
			{ label: { t: "footer.privacyPolicy" }, href: "/privacy" },
			{ label: { t: "footer.termsOfService" }, href: "/terms" },
		],
	},
	home: {},
	seo: {},
	sitemap: { entries: [] },
	features: {
		blog: true,
		channelSelector: true,
		mcp: true,
		webmcp: true,
		ucp: true,
		acp: true,
		llmsTxt: true,
		productFeed: true,
	},
};

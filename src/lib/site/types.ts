/**
 * Site layer contract (docs/SITES.md).
 *
 * Every shop is a git fork of this template. Shop-specific code lives in the
 * site layer (`src/site/**`, `public/site/**`, `(site)` route groups); the core
 * reads it only through `src/lib/site/*`. These types are the stable contract
 * between the two: the template may ADD optional fields (with a default in
 * `./defaults.ts`), but never renames or removes one without a migration note
 * in docs/SITES.md.
 *
 * Everything in `SiteConfig` must stay serialisable and secret-free: it is
 * imported by client components and injected into MCP Apps iframes as
 * `window.__BRAND__` (brand part).
 */

import type { Metadata } from "next";
import type { ComponentType, ReactNode } from "react";
import type { Locale } from "@/i18n/config";

/** Deep partial used for the site's input: every field is optional. */
export type DeepPartial<T> = T extends readonly (infer _U)[]
	? T
	: T extends object
		? { [K in keyof T]?: DeepPartial<T[K]> }
		: T;

/**
 * A visible label: a literal string, or `{ t: "namespace.key" }` resolved
 * through next-intl (core messages merged with `src/site/messages/*.json`).
 */
export type SiteLabel = string | { t: string };

/** Logo rendered by `src/ui/components/shared/logo.tsx`. */
export type SiteLogo =
	| {
			type: "image";
			/** Logo for light backgrounds, e.g. "/site/logo.svg" (put files in public/site/). */
			src: string;
			/** Logo for dark backgrounds (dark mode, inverted footer). Defaults to `src`. */
			darkSrc?: string;
			/** Intrinsic size, used for width/height + aspect-ratio (prevents CLS). */
			width: number;
			height: number;
			/** Alt text. Defaults to `brand.logoAriaLabel`. */
			alt?: string;
	  }
	| {
			type: "text";
			/** Wordmark text, e.g. "Algaweb". */
			text: string;
			/** Extra classes for the wordmark (font weight, tracking, size). */
			className?: string;
			alt?: string;
	  };

export interface SiteBrand {
	/** Site name used in titles, metadata, and headers */
	siteName: string;
	/** Legal entity name for copyright notices */
	copyrightHolder: string;
	/** Organization name for structured data (JSON-LD) */
	organizationName: string;
	/** Default brand name for products without a brand */
	defaultBrand: string;
	/** Tagline/description for the store */
	tagline: string;
	/** Homepage meta description */
	description: string;
	/** Logo aria-label for accessibility */
	logoAriaLabel: string;
	/** Title template - %s will be replaced with page title */
	titleTemplate: string;
	/** Logo URL for structured data (relative path) */
	logoUrl: string;
	/** Contact phone for structured data and llms.txt (E.164 format recommended) */
	contactPhone: string | null;
	/** Contact email for structured data and llms.txt */
	contactEmail: string | null;
	/** Social media handles (null disables) */
	social: {
		/** Twitter/X handle (without @) */
		twitter: string | null;
		/** Instagram handle (without @) */
		instagram: string | null;
		/** Facebook page URL */
		facebook: string | null;
	};
}

export interface SiteNavItem {
	/** "/path" is channel-relative; "https://…" is rendered as-is. */
	href: string;
	/** Plain text (the header nav is cached, so no `{ t }` keys here). */
	label: string;
}

export interface SiteLink {
	href: string;
	label: SiteLabel;
	/** Prefix "/path" hrefs with the current channel (LinkWithChannel). Default false. */
	channelScoped?: boolean;
}

export interface SiteFooterColumn {
	title: SiteLabel;
	links: SiteLink[];
}

/**
 * Per-shop switches. A site flag can only switch a feature OFF: `false`
 * disables it even when its env var is on; `true`/unset leaves the decision to
 * the env exactly as before (UCP_ENABLED, ACP_ENABLED, NEXT_PUBLIC_WEBMCP_ENABLED,
 * PAYLOAD_API_URL, SALEOR_APP_TOKEN). A committed site config never enables a
 * protocol that needs secrets.
 */
export interface SiteFeatures {
	/** Blog pages (/blog) — also need PAYLOAD_API_URL. */
	blog: boolean;
	/** Footer channel/currency selector — also needs SALEOR_APP_TOKEN. */
	channelSelector: boolean;
	/** Storefront MCP server (/mcp, /mcp/shop). */
	mcp: boolean;
	/** WebMCP page tools — also need NEXT_PUBLIC_WEBMCP_ENABLED=true. */
	webmcp: boolean;
	/** UCP REST + MCP binding + discovery — also need UCP_ENABLED=true. */
	ucp: boolean;
	/** ACP endpoints (frozen) — also need ACP_ENABLED=true. */
	acp: boolean;
	/** /llms.txt manifest. */
	llmsTxt: boolean;
	/** /api/products/feed.json. */
	productFeed: boolean;
}

export type SiteFeature = keyof SiteFeatures;

/** An extra sitemap entry, e.g. a page in a `(site)` route group. */
export interface SiteSitemapEntry {
	/** "/vazby" — channel-relative unless `channelScoped: false`. */
	path: string;
	/** Prefix with the default channel (`/<channel>/vazby`). Default true. */
	channelScoped?: boolean;
	changeFrequency?: "always" | "hourly" | "daily" | "weekly" | "monthly" | "yearly" | "never";
	/** 0.0–1.0. Default 0.5. */
	priority?: number;
}

export interface SiteConfig {
	/** Short shop identifier ("template", "zahradnictvi", …). Logs/telemetry only. */
	id: string;
	brand: SiteBrand & { logo: SiteLogo };
	i18n: {
		/** UI locale for visitors without a NEXT_LOCALE cookie / Accept-Language. */
		defaultLocale: Locale;
	};
	header: {
		nav: {
			/** Show the leading "All products" link. */
			allProductsLink: boolean;
			allProductsLabel: string;
			/** Saleor menu rendered in the header (slug), or false for none. */
			saleorMenu: string | false;
			/** Static items rendered after the Saleor menu items. */
			items: SiteNavItem[];
		};
	};
	footer: {
		/** Saleor menu rendered as footer columns (slug), or false for none. */
		saleorMenu: string | false;
		/** Static columns, shown when the Saleor menu is off or empty. */
		columns: SiteFooterColumn[];
		/** Links in the bottom bar next to the copyright. */
		legalLinks: SiteLink[];
	};
	home: {
		/** Homepage <title>; `{ absolute }` bypasses the title template. Defaults to brand.siteName. */
		title?: string | { absolute: string };
		/** Homepage meta description. Defaults to brand.description. */
		description?: string;
	};
	seo: {
		/**
		 * Site-verification meta tags (Next.js `metadata.verification`), e.g.
		 * `{ google: "…", other: { "msvalidate.01": "…", "seznam-wmt": "…" } }`.
		 */
		verification?: Metadata["verification"];
	};
	sitemap: {
		/** Extra URLs for sitemap.xml (the site's own pages). */
		entries: SiteSitemapEntry[];
	};
	features: SiteFeatures;
}

/**
 * What a site writes in `src/site/config.ts` (via `defineSiteConfig`).
 * Objects are merged over the defaults; arrays and `brand.logo` replace them.
 */
export type SiteConfigInput = Omit<DeepPartial<SiteConfig>, "brand"> & {
	brand?: DeepPartial<SiteBrand> & { logo?: SiteLogo };
};

/** Server component or client component; async server components allowed. */
type SlotComponent<P> = ComponentType<P> | ((props: P) => Promise<ReactNode>);

/**
 * Component slots a site may fill in `src/site/slots.tsx`. All optional; an
 * empty object renders the template's defaults. Slots are rendered by server
 * components, inside an existing <Suspense> boundary (except RootProviders).
 */
export interface SiteSlots {
	/** Replaces the homepage body (JSON-LD + metadata stay in core). */
	HomePage?: SlotComponent<{ channel: string }>;
	/** Extra header actions, rendered before the user menu (e.g. a theme toggle). */
	HeaderActions?: SlotComponent<{ channel: string }>;
	/**
	 * Wraps the whole app inside <body>, outside any Suspense boundary: must be
	 * a client component (or static server component) — no cookies()/headers().
	 */
	RootProviders?: ComponentType<{ children: ReactNode }>;
	/** Escape hatch: replaces the whole header. Prefer config + HeaderActions. */
	Header?: SlotComponent<{ channel: string }>;
	/** Escape hatch: replaces the whole footer. Prefer config + messages. */
	Footer?: SlotComponent<{ channel: string }>;
	/**
	 * Rendered at the end of <body>, inside the intl provider and its own
	 * <Suspense>: cookie bar, chat widget, analytics (next/script). May use
	 * useTranslations, usePathname, useSearchParams.
	 */
	BodyEnd?: SlotComponent<Record<string, never>>;
}

/**
 * Site layer extension points (docs/SITES.md).
 *
 * The core vitest project mocks `@/site/config` / `@/site/slots` to the
 * neutral (empty) site layer (__tests__/setup/neutral-site.ts). Tests that
 * need a customised shop re-mock them with vi.doMock + vi.resetModules.
 */

import fs from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineSiteConfig, resolveSiteConfig } from "@/lib/site/define";
import { siteDefaults } from "@/lib/site/defaults";
import { loadMessages, mergeMessages } from "@/lib/site/messages";
import type { SiteConfigInput, SiteSlots } from "@/lib/site/types";
import { withSiteNextConfig } from "@/lib/site/next-config.mjs";

async function withSite<T>(
	input: SiteConfigInput,
	load: () => Promise<T>,
	slots: SiteSlots = {},
): Promise<T> {
	vi.resetModules();
	vi.doMock("@/site/config", () => ({ default: input }));
	vi.doMock("@/site/slots", () => ({ slots }));
	return load();
}

afterEach(() => {
	vi.doUnmock("@/site/config");
	vi.doUnmock("@/site/slots");
	vi.resetModules();
});

describe("site config resolution", () => {
	it("the neutral site layer resolves to the template defaults", async () => {
		const { siteConfig } = await import("@/lib/site/config");
		const { brandConfig } = await import("@/config/brand");
		expect(siteConfig).toEqual(siteDefaults);
		expect(brandConfig.siteName).toBe("Saleor Store");
		expect(brandConfig.titleTemplate).toBe("%s | Saleor Store");
	});

	it("the real src/site/config.ts resolves to a complete config", async () => {
		const actual = await vi.importActual<{ default: SiteConfigInput }>("@/site/config");
		const resolved = resolveSiteConfig(actual.default);
		expect(resolved.brand.siteName.length).toBeGreaterThan(0);
		expect(["image", "text"]).toContain(resolved.brand.logo.type);
		expect(Object.keys(resolved.features).sort()).toEqual(Object.keys(siteDefaults.features).sort());
	});

	it("merges objects key by key and replaces arrays and the logo wholesale", () => {
		const resolved = resolveSiteConfig(
			defineSiteConfig({
				brand: { siteName: "Zahradnictví", logo: { type: "text", text: "Zahradnictví" } },
				footer: { columns: [{ title: "Firma", links: [{ label: "O nás", href: "/o-nas" }] }] },
				features: { acp: false },
			}),
		);
		expect(resolved.brand.siteName).toBe("Zahradnictví");
		expect(resolved.brand.copyrightHolder).toBe(siteDefaults.brand.copyrightHolder);
		expect(resolved.brand.logo).toEqual({ type: "text", text: "Zahradnictví" });
		expect(resolved.footer.columns).toHaveLength(1);
		expect(resolved.footer.legalLinks).toEqual(siteDefaults.footer.legalLinks);
		expect(resolved.features).toEqual({ ...siteDefaults.features, acp: false });
	});

	it("core modules pick up a fork's overrides", async () => {
		const { brandConfig, formatPageTitle } = await withSite(
			{ brand: { siteName: "Algaweb", titleTemplate: "%s | Algaweb" } },
			() => import("@/config/brand"),
		);
		expect(brandConfig.siteName).toBe("Algaweb");
		expect(formatPageTitle("Aplikace")).toBe("Aplikace | Algaweb");

		const { defaultLocale } = await withSite(
			{ i18n: { defaultLocale: "en" } },
			() => import("@/i18n/config"),
		);
		expect(defaultLocale).toBe("en");
	});
});

describe("site feature switches", () => {
	const env = (vars: Record<string, string>) => vars as unknown as NodeJS.ProcessEnv;

	it("leave the env in charge by default", async () => {
		const { isUcpEnabled, isAcpEnabled } = await import("@/lib/site/features");
		expect(isUcpEnabled(env({ UCP_ENABLED: "true" }))).toBe(true);
		expect(isUcpEnabled(env({}))).toBe(false);
		expect(isAcpEnabled(env({ ACP_ENABLED: "true" }))).toBe(true);
	});

	it("can only switch a feature off", async () => {
		const features = await withSite(
			{ features: { ucp: false, acp: true } },
			() => import("@/lib/site/features"),
		);
		expect(features.isUcpEnabled(env({ UCP_ENABLED: "true" }))).toBe(false);
		// `true` never enables a protocol the env keeps off.
		expect(features.isAcpEnabled(env({}))).toBe(false);
		expect(features.siteAllows("ucp")).toBe(false);
		expect(features.siteAllows("blog")).toBe(true);

		const webmcp = await withSite(
			{ features: { webmcp: false } },
			() => import("@/lib/channels/webmcp/config"),
		);
		expect(
			webmcp.webMcpOriginTrialTokens(
				env({ NEXT_PUBLIC_WEBMCP_ENABLED: "true", WEBMCP_ORIGIN_TRIAL_TOKENS: "A".repeat(40) }),
			),
		).toEqual([]);
	});

	it("a switched-off storefront endpoint answers 404", async () => {
		const llms = await withSite({ features: { llmsTxt: false } }, () => import("@/app/llms.txt/route"));
		expect((await llms.GET()).status).toBe(404);

		const llmsOn = await withSite({ features: { mcp: false } }, () => import("@/app/llms.txt/route"));
		const text = await (await llmsOn.GET()).text();
		expect(text).not.toContain("[MCP Server]");
		expect(text).toContain("[Product feed (JSON)]");
	});
});

describe("site messages", () => {
	it("deep-merges site messages over core ones (site wins)", () => {
		const merged = mergeMessages(
			{ footer: { support: "Support", brandTagline: "Core" }, nav: { home: "Home" } },
			{ footer: { brandTagline: "Čerstvé květiny" }, site: { hero: { title: "Jaro" } } },
		);
		expect(merged).toEqual({
			footer: { support: "Support", brandTagline: "Čerstvé květiny" },
			nav: { home: "Home" },
			site: { hero: { title: "Jaro" } },
		});
	});

	const keysOf = (value: unknown, prefix = ""): string[] =>
		value && typeof value === "object"
			? Object.entries(value).flatMap(([k, v]) => keysOf(v, prefix ? `${prefix}.${k}` : k))
			: [prefix];

	it("src/site/messages has the same keys in every locale", () => {
		const read = (locale: string) =>
			JSON.parse(
				fs.readFileSync(path.join(process.cwd(), "src", "site", "messages", `${locale}.json`), "utf8"),
			) as unknown;
		expect(keysOf(read("en")).sort()).toEqual(keysOf(read("cs")).sort());
	});

	it("every { t } label in the defaults exists in the core messages", async () => {
		const labels = JSON.stringify(siteDefaults).match(/"t":"[^"]+"/g) ?? [];
		const [cs, en] = await Promise.all([loadMessages("cs"), loadMessages("en")]);
		for (const label of labels) {
			const key = label.slice(5, -1);
			expect(keysOf(cs), key).toContain(key);
			expect(keysOf(en), key).toContain(key);
		}
		expect(labels.length).toBeGreaterThan(5);
	});

	it("loads core + site messages for every locale", async () => {
		const [cs, en] = await Promise.all([loadMessages("cs"), loadMessages("en")]);
		expect(cs).toHaveProperty("footer.brandTagline");
		expect(en).toHaveProperty("footer.brandTagline");
	});
});

describe("site Next.js config", () => {
	const core = {
		cacheComponents: true,
		images: { remotePatterns: [{ protocol: "https" as const, hostname: "core.example" }] },
		headers: async () => [{ source: "/(.*)", headers: [{ key: "X-Frame-Options", value: "DENY" }] }],
	};

	it("leaves the core config alone for an empty site config", async () => {
		const merged = withSiteNextConfig(core, {});
		expect(merged.cacheComponents).toBe(true);
		expect(merged.images).toEqual(core.images);
		expect(await merged.headers!()).toEqual(await core.headers());
		expect(merged).not.toHaveProperty("redirects");
	});

	it("appends site additions and keeps core headers last (core wins)", async () => {
		const merged = withSiteNextConfig(core, {
			images: { remotePatterns: [{ protocol: "https", hostname: "shop.example" }] },
			redirects: async () => [
				{ source: "/kontakt", destination: "/default-channel/pages/kontakt", permanent: true },
			],
			headers: async () => [{ source: "/(.*)", headers: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }] }],
		});
		expect(merged.images?.remotePatterns?.map((p) => ("hostname" in p ? p.hostname : ""))).toEqual([
			"core.example",
			"shop.example",
		]);
		expect(await merged.redirects!()).toHaveLength(1);
		const headers = await merged.headers!();
		expect(headers.at(-1)?.headers[0]?.value).toBe("DENY");
	});

	it("refuses keys the site layer may not change", () => {
		expect(() => withSiteNextConfig(core, { cacheComponents: false } as never)).toThrow(/cannot change/);
	});
});

describe("site slots and core components", () => {
	it("Logo renders the template image pair by default and a text wordmark when configured", async () => {
		const { Logo } = await import("@/ui/components/shared/logo");
		const html = renderToStaticMarkup(createElement(Logo, { className: "h-7 w-auto" }));
		expect(html).toContain('src="/logo.svg"');
		expect(html).toContain('src="/logo-dark.svg"');
		expect(html).toContain('alt="Paper by Saleor"');

		const custom = await withSite(
			{ brand: { logo: { type: "text", text: "Algaweb" } } },
			() => import("@/ui/components/shared/logo"),
		);
		const text = renderToStaticMarkup(createElement(custom.Logo, { inverted: true }));
		expect(text).toContain(">Algaweb</span>");
		expect(text).toContain("text-background");
	});

	it("the homepage renders the site's HomePage slot (JSON-LD stays in core)", async () => {
		const SiteHome = ({ channel }: { channel: string }) => createElement("p", null, `home ${channel}`);
		const page = await withSite(
			{ home: { title: { absolute: "Algaweb — e-shop" } } },
			() => import("@/app/[channel]/(main)/page"),
			{ HomePage: SiteHome },
		);
		expect(page.metadata.title).toEqual({ absolute: "Algaweb — e-shop" });
		const tree = (await page.default({
			params: Promise.resolve({ channel: "default-channel" }),
		})) as ReactElement<{
			children: ReactElement[];
		}>;
		const children = tree.props.children.filter(isValidElement);
		expect(children.map((c) => c.type)).toContain(SiteHome);
		expect(renderToStaticMarkup(tree)).toContain("home default-channel");
		expect(renderToStaticMarkup(tree)).toContain("application/ld+json");
	});

	it("the homepage falls back to the template's featured-products body", async () => {
		const page = await import("@/app/[channel]/(main)/page");
		const { DefaultHomePage } = await import("@/ui/components/home/featured-products");
		const tree = (await page.default({ params: Promise.resolve({ channel: "c" }) })) as ReactElement<{
			children: ReactElement[];
		}>;
		expect(tree.props.children.filter(isValidElement).map((c) => c.type)).toContain(DefaultHomePage);
		expect(page.metadata.title).toBe("Saleor Store");
	});
});

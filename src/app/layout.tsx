import "./globals.css";
import { Fragment, Suspense, type ReactNode } from "react";
import { NextIntlClientProvider } from "next-intl";
import { DraftModeNotification } from "@/ui/components/draft-mode-notification";
import { HtmlLangSync } from "@/ui/components/html-lang-sync";
import { defaultLocale } from "@/i18n/config";
import { rootMetadata } from "@/lib/seo";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { webMcpOriginTrialTokens } from "@/lib/channels/webmcp/config";
import { fontClassName } from "@/lib/site/fonts";
import { siteSlots } from "@/lib/site/slots";

/**
 * Root metadata for the entire site.
 * Configuration is in src/lib/seo/config.ts
 */
export const metadata = rootMetadata;

export default function RootLayout(props: { children: ReactNode }) {
	const { children } = props;
	// WebMCP origin trial (docs/specs/webmcp.md §4.4): one meta tag per token.
	// Read while the static shell is prerendered, so set the env at build time.
	const originTrialTokens = webMcpOriginTrialTokens();
	// Site layer: fonts come from src/site/fonts.ts; RootProviders (src/site/slots.tsx)
	// wraps the app outside any Suspense, so it must be a client/static component.
	const RootProviders = siteSlots.RootProviders ?? Fragment;
	const BodyEnd = siteSlots.BodyEnd;

	// The <html> shell stays static so `cacheComponents` (PPR) can prerender it.
	// The locale comes from a cookie / Accept-Language (src/i18n/request.ts), which
	// is runtime data: reading it at the top of this layout turns every route into
	// a "Blocking Route" and fails `next build`. NextIntlClientProvider resolves the
	// locale + messages inside a <Suspense> boundary instead.
	return (
		<html lang={defaultLocale} className={`${fontClassName} min-h-dvh`} suppressHydrationWarning>
			{originTrialTokens.length > 0 && (
				<head>
					{originTrialTokens.map((token) => (
						<meta key={token} httpEquiv="origin-trial" content={token} />
					))}
				</head>
			)}
			<body className="min-h-dvh font-sans" suppressHydrationWarning>
				<RootProviders>
					<Suspense>
						<NextIntlClientProvider>
							<HtmlLangSync />
							{children}
							<Suspense>
								<DraftModeNotification />
							</Suspense>
							{BodyEnd && (
								<Suspense>
									<BodyEnd />
								</Suspense>
							)}
						</NextIntlClientProvider>
					</Suspense>
				</RootProviders>
				{/* PERF-06: the Speed Insights script only exists on Vercel; elsewhere
				    (Docker/Sliplane, Cloudflare) it was a 404 request on every page. */}
				{process.env.VERCEL ? <SpeedInsights /> : null}
			</body>
		</html>
	);
}

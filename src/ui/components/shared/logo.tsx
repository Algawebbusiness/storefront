/**
 * Shared Logo Component
 *
 * Single source of truth for the storefront logo. What it shows comes from
 * the site layer: `brand.logo` in src/site/config.ts — an image pair
 * (put files in public/site/) or a text wordmark. Template default:
 *
 * - /public/logo.svg: dark logo for light backgrounds
 * - /public/logo-dark.svg: light logo for dark backgrounds
 *
 * @example
 * <Logo className="h-7 w-auto" />                    // Header (auto light/dark)
 * <Logo className="h-7 w-auto" inverted />          // Footer (inverted for dark bg)
 */

import { siteConfig } from "@/lib/site/config";

interface LogoProps {
	className?: string;
	/** Accessible label for the logo */
	ariaLabel?: string;
	/** Invert colors (for dark backgrounds like footer) */
	inverted?: boolean;
}

/**
 * Image logos switch between light/dark mode versions automatically and use
 * explicit width/height + aspect-ratio to prevent CLS while allowing flexible
 * sizing via className (e.g. h-7 w-auto).
 */
export const Logo = ({ className, ariaLabel, inverted = false }: LogoProps) => {
	const logo = siteConfig.brand.logo;

	if (logo.type === "text") {
		return (
			<span
				aria-label={ariaLabel ?? logo.alt ?? siteConfig.brand.logoAriaLabel}
				className={`font-sans text-2xl font-semibold tracking-tight ${
					inverted ? "text-background" : "text-foreground"
				} ${logo.className ?? ""} ${className ?? ""}`}
			>
				{logo.text}
			</span>
		);
	}

	const alt = ariaLabel ?? logo.alt ?? siteConfig.brand.logoAriaLabel;
	const darkSrc = logo.darkSrc ?? logo.src;
	// When inverted, swap the light/dark mode logic
	const lightModeLogo = inverted ? darkSrc : logo.src;
	const darkModeLogo = inverted ? logo.src : darkSrc;
	const style = { aspectRatio: `${logo.width} / ${logo.height}` };

	return (
		<>
			{/* Light mode */}
			{/* eslint-disable-next-line @next/next/no-img-element */}
			<img
				src={lightModeLogo}
				alt={alt}
				width={logo.width}
				height={logo.height}
				style={style}
				className={`dark:hidden ${className ?? ""}`}
			/>
			{/* Dark mode */}
			{/* eslint-disable-next-line @next/next/no-img-element */}
			<img
				src={darkModeLogo}
				alt={alt}
				width={logo.width}
				height={logo.height}
				style={style}
				className={`hidden dark:block ${className ?? ""}`}
			/>
		</>
	);
};

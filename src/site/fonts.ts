/**
 * SITE LAYER — fonts (owned by the fork).
 *
 * `fontClassName` goes on <html>. Each next/font loader sets a CSS variable;
 * point the theme at it in src/site/theme.css, e.g.
 *
 *   import { Readex_Pro } from "next/font/google";
 *   const readex = Readex_Pro({ subsets: ["latin", "latin-ext"], variable: "--font-readex", display: "swap" });
 *   export const fontClassName = readex.variable;
 *   // theme.css:  :root { --brand-font-sans: var(--font-readex); }
 */

import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";

export const fontClassName = `${GeistSans.variable} ${GeistMono.variable}`;

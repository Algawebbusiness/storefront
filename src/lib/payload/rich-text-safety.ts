/**
 * Guards for rendering CMS-authored rich text (code review SEC-10).
 *
 * Payload content is trusted-ish, but a compromised or careless CMS account
 * must not turn into script execution on the storefront: heading nodes may
 * only render h1–h6, and links may only use web, mail and phone schemes or
 * site-relative paths.
 */

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"] as const);
export type HeadingTag = "h1" | "h2" | "h3" | "h4" | "h5" | "h6";

export function safeHeadingTag(tag: string | undefined | null): HeadingTag {
	return tag && HEADING_TAGS.has(tag as HeadingTag) ? (tag as HeadingTag) : "h2";
}

const ALLOWED_SCHEMES = new Set(["http:", "https:", "mailto:", "tel:"]);

/** The link target to render, or `#` when the URL is not safe. */
export function safeRichTextHref(url: string | undefined | null): string {
	if (!url) return "#";
	// Browsers remove ASCII tab/LF/CR anywhere in a URL before parsing it, so
	// "/\t/evil.example" is "//evil.example" to them — strip them first.
	const trimmed = url.replace(/[\t\n\r]/g, "").trim();
	if (trimmed.startsWith("#")) return trimmed;
	// Site-relative path, but not protocol-relative (`//host`) or `/\host`,
	// which browsers resolve to another origin.
	if (trimmed.startsWith("/")) return /^\/[/\\]/.test(trimmed) ? "#" : trimmed;
	try {
		// Browsers strip tabs/newlines inside schemes ("java\tscript:"); URL does too.
		const parsed = new URL(trimmed);
		return ALLOWED_SCHEMES.has(parsed.protocol) ? trimmed : "#";
	} catch {
		return "#";
	}
}

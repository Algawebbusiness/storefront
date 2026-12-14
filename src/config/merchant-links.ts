/**
 * Legal links the merchant must show next to a checkout or cart (terms,
 * privacy, refunds, shipping). UCP requires `links[]` on every checkout
 * ("mandatory for legal compliance"); other channels reuse the list.
 *
 * Per store via env (absolute URLs). Without configuration the storefront's
 * Payload/Saleor content pages are assumed at `/<channel>/pages/<slug>`.
 */
import type { Link } from "@/lib/commerce/model/link";

const DEFAULTS: Array<{ kind: Link["kind"]; env: string; slug: string; title: string }> = [
	{
		kind: "terms_of_service",
		env: "MERCHANT_TERMS_URL",
		slug: "terms-of-service",
		title: "Terms of service",
	},
	{ kind: "privacy_policy", env: "MERCHANT_PRIVACY_URL", slug: "privacy-policy", title: "Privacy policy" },
	{ kind: "refund_policy", env: "MERCHANT_REFUND_URL", slug: "refund-policy", title: "Returns and refunds" },
	{ kind: "shipping_policy", env: "MERCHANT_SHIPPING_URL", slug: "shipping-policy", title: "Shipping" },
];

function absoluteHttpUrl(value: string | undefined): string | undefined {
	if (!value) return undefined;
	try {
		const url = new URL(value.trim());
		return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
	} catch {
		return undefined;
	}
}

/** The merchant's legal links for `channel`. Refund and shipping links appear only when configured. */
export function merchantLinks(channel?: string): Link[] {
	const base = (process.env.NEXT_PUBLIC_STOREFRONT_URL || "http://localhost:3000").replace(/\/+$/, "");
	const slugChannel = encodeURIComponent(
		channel || process.env.NEXT_PUBLIC_DEFAULT_CHANNEL || "default-channel",
	);
	const links: Link[] = [];
	for (const def of DEFAULTS) {
		const configured = absoluteHttpUrl(process.env[def.env]);
		const required = def.kind === "terms_of_service" || def.kind === "privacy_policy";
		if (!configured && !required) continue;
		links.push({
			kind: def.kind,
			url: configured ?? `${base}/${slugChannel}/pages/${def.slug}`,
			title: def.title,
		});
	}
	return links;
}

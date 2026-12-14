/**
 * QUAL-02: `images.remotePatterns` for next.config.js.
 *
 * Production allows Saleor Cloud plus the exact hosts (no wildcards) of the
 * configured self-hosted origins, so the Next image optimiser serves product
 * and CMS images without becoming an open image proxy / SSRF vector:
 *   - NEXT_PUBLIC_SALEOR_API_URL   (self-hosted Saleor serves /media and /thumbnail)
 *   - NEXT_PUBLIC_MEDIA_CDN_ORIGIN (S3 / CDN media origin; also used by the MCP Apps CSP)
 *   - PAYLOAD_API_URL              (Payload media lives on the API's origin)
 * The protocol (and a non-default port) is taken from each URL, so a local
 * http:// CMS works. next.config.js is evaluated at BUILD time — these env
 * vars must be present at build time (e.g. Docker build args).
 * Development additionally allows every host.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {Array<{ protocol?: "http" | "https"; hostname: string; port?: string }>}
 */
export function buildImageRemotePatterns(env = process.env) {
	/** @type {Array<{ protocol?: "http" | "https"; hostname: string; port?: string }>} */
	const patterns = [
		{ protocol: "https", hostname: "*.saleor.cloud" },
		{ protocol: "https", hostname: "*.media.saleor.cloud" },
	];
	const seen = new Set(patterns.map((p) => `${p.protocol}://${p.hostname}`));

	for (const value of [
		env.NEXT_PUBLIC_SALEOR_API_URL,
		env.NEXT_PUBLIC_MEDIA_CDN_ORIGIN,
		env.PAYLOAD_API_URL,
	]) {
		if (!value) continue;
		let url;
		try {
			url = new URL(value);
		} catch {
			continue;
		}
		if (url.protocol !== "https:" && url.protocol !== "http:") continue;
		const protocol = url.protocol === "https:" ? "https" : "http";
		const key = `${protocol}://${url.host}`;
		if (seen.has(key)) continue;
		seen.add(key);
		patterns.push(
			url.port ? { protocol, hostname: url.hostname, port: url.port } : { protocol, hostname: url.hostname },
		);
	}

	// SECURITY: the "*" wildcard would make the optimiser an open image proxy —
	// development only.
	if (env.NODE_ENV === "development") patterns.push({ hostname: "*" });
	return patterns;
}

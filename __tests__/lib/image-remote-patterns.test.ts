/**
 * QUAL-02: production `images.remotePatterns` must allow the configured
 * self-hosted Saleor / media CDN / Payload hosts — exactly those hosts, never
 * a wildcard (the image optimiser would become an open proxy).
 */

import { describe, expect, it } from "vitest";
import { buildImageRemotePatterns } from "../../image-remote-patterns.mjs";

describe("buildImageRemotePatterns", () => {
	it("production: Saleor Cloud defaults + exact hosts from the env, no wildcard", () => {
		const patterns = buildImageRemotePatterns({
			NODE_ENV: "production",
			NEXT_PUBLIC_SALEOR_API_URL: "https://saleor-core.sliplane.app/graphql/",
			NEXT_PUBLIC_MEDIA_CDN_ORIGIN: "https://media.klient.cz",
			PAYLOAD_API_URL: "http://cms.internal.example:3001/api",
		});
		expect(patterns).toEqual([
			{ protocol: "https", hostname: "*.saleor.cloud" },
			{ protocol: "https", hostname: "*.media.saleor.cloud" },
			{ protocol: "https", hostname: "saleor-core.sliplane.app" },
			{ protocol: "https", hostname: "media.klient.cz" },
			{ protocol: "http", hostname: "cms.internal.example", port: "3001" },
		]);
		expect(patterns.some((p) => p.hostname === "*")).toBe(false);
	});

	it("ignores unset, malformed and non-http(s) values and de-duplicates", () => {
		const patterns = buildImageRemotePatterns({
			NODE_ENV: "production",
			NEXT_PUBLIC_SALEOR_API_URL: "https://shop.example/graphql/",
			NEXT_PUBLIC_MEDIA_CDN_ORIGIN: "https://shop.example",
			PAYLOAD_API_URL: "not a url",
		});
		expect(patterns.map((p) => p.hostname)).toEqual([
			"*.saleor.cloud",
			"*.media.saleor.cloud",
			"shop.example",
		]);
		expect(
			buildImageRemotePatterns({ NODE_ENV: "production", PAYLOAD_API_URL: "ftp://files.example/api" }).map(
				(p) => p.hostname,
			),
		).toEqual(["*.saleor.cloud", "*.media.saleor.cloud"]);
	});

	it("development keeps the wildcard", () => {
		const patterns = buildImageRemotePatterns({ NODE_ENV: "development" });
		expect(patterns.at(-1)).toEqual({ hostname: "*" });
	});
});

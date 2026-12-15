import { headers } from "next/headers";
import { getTranslations, getLocale } from "next-intl/server";
import { validateRedirectUri } from "@/lib/oauth/config";
import { resolveClient } from "@/lib/oauth/clients";
import { consentScopes, describeRedirect } from "@/lib/oauth/consent-display";
import { clientIpFromHeaders } from "@/lib/rate-limit";
import { validateScopes, SCOPE_DESCRIPTIONS } from "@/lib/oauth/scopes";
import { validateCodeChallenge } from "@/lib/oauth/pkce";
import { publicOriginFor, validateResource } from "@/lib/oauth/discovery";
import { brandConfig } from "@/config/brand";

/**
 * OAuth2 Authorization endpoint.
 *
 * Validates the authorization request, then renders a login + consent form.
 * The form submits to /oauth/consent (POST) which handles authentication.
 *
 * Security:
 * - All params validated before rendering
 * - Invalid requests show error page (never redirect to unvalidated URIs)
 * - PKCE (S256) is required
 * - State parameter is required for CSRF protection
 * - An optional RFC 8707 `resource` must name a resource this server
 *   protects (`/mcp/shop`); the issued token is then bound to it (`aud`)
 * - A client identified by a Client ID Metadata Document is shown as
 *   unverified: the headline names its `client_id` host, not the name it
 *   gives itself; the redirect target is shown, with a warning when it is an
 *   app on this computer or a different domain. Nothing from the document is
 *   rendered as a link, and the logo is a data URI fetched once by the server.
 */

interface AuthorizeParams {
	client_id?: string;
	redirect_uri?: string;
	response_type?: string;
	scope?: string;
	state?: string;
	code_challenge?: string;
	code_challenge_method?: string;
	resource?: string | string[];
}

export default async function AuthorizePage({
	searchParams: searchParamsPromise,
}: {
	searchParams: Promise<AuthorizeParams>;
}) {
	const searchParams = await searchParamsPromise;

	const {
		client_id: clientId,
		redirect_uri: redirectUri,
		response_type: responseType,
		scope,
		state,
		code_challenge: codeChallenge,
		code_challenge_method: codeChallengeMethod,
		resource,
	} = searchParams;

	// ── Validate all required parameters ──

	const errors: string[] = [];

	if (responseType !== "code") {
		errors.push("response_type must be 'code'");
	}

	if (!clientId) {
		errors.push("client_id is required");
	}

	if (!redirectUri) {
		errors.push("redirect_uri is required");
	}

	if (!state) {
		errors.push("state is required (CSRF protection)");
	}

	if (!codeChallenge || !codeChallengeMethod) {
		errors.push("PKCE is required (code_challenge and code_challenge_method)");
	}

	if (codeChallengeMethod && codeChallengeMethod !== "S256") {
		errors.push("code_challenge_method must be S256");
	}

	if (codeChallenge && !validateCodeChallenge(codeChallenge)) {
		errors.push("Invalid code_challenge format");
	}

	if (!scope || !validateScopes(scope)) {
		errors.push("scope is required and must contain valid scopes (profile, checkout, orders, addresses)");
	}

	const requestHeaders = await headers();

	// RFC 8707: at most one resource, and only one we protect.
	let validatedResource: string | null = null;
	if (Array.isArray(resource)) {
		errors.push("Only one resource parameter is supported");
	} else if (resource !== undefined) {
		const host = requestHeaders.get("host");
		const proto = requestHeaders.get("x-forwarded-proto") === "https" ? "https" : "http";
		const origin = publicOriginFor(host ? `${proto}://${host}` : "");
		validatedResource = origin ? validateResource(resource, origin) : null;
		if (!validatedResource)
			errors.push("resource is not a protected resource of this server (invalid_target)");
	}

	// Validate client exists (registered, else a Client ID Metadata Document)
	const resolution = clientId
		? await resolveClient(clientId, { ip: clientIpFromHeaders(requestHeaders) })
		: null;
	const client = resolution?.ok ? resolution.client : null;
	if (resolution && !resolution.ok) {
		errors.push(
			resolution.description === "Unknown client"
				? "Unknown client_id"
				: `client_id: ${resolution.description}`,
		);
	}

	// Validate redirect_uri matches client registration
	if (client && redirectUri && !validateRedirectUri(client, redirectUri)) {
		errors.push("redirect_uri is not registered for this client");
	}

	// List only what consent will grant: the requested scopes this client may have.
	const scopes = client && scope && validateScopes(scope) ? consentScopes(scope, client.allowed_scopes) : [];
	if (client && scope && validateScopes(scope) && scopes.length === 0) {
		errors.push("None of the requested scopes is allowed for this client");
	}

	// ── Show error page if validation failed ──
	// NEVER redirect to an unvalidated redirect_uri with error info

	const [t, locale] = await Promise.all([getTranslations("oauth"), getLocale()]);
	const lang = locale === "cs" ? "cs" : "en";

	if (errors.length > 0) {
		return (
			<div className="mx-auto mt-16 w-full max-w-md">
				<div className="rounded-lg border border-destructive/50 bg-card p-8 shadow-xs">
					<h1 className="mb-4 text-xl font-semibold text-destructive">{t("authorizationError")}</h1>
					<ul className="space-y-2 text-sm text-muted-foreground">
						{errors.map((err) => (
							<li key={err}>• {err}</li>
						))}
					</ul>
					<p className="mt-6 text-xs text-muted-foreground">{t("contactDeveloper")}</p>
				</div>
			</div>
		);
	}

	// ── Render login + consent form ──

	const metadataDocument = client!.metadata_document;
	// For a metadata-document client the confirmed identity is its host; its name is only a claim.
	const clientName = metadataDocument ? metadataDocument.host : client!.name;
	const redirect = metadataDocument ? describeRedirect(redirectUri!, metadataDocument.host) : null;

	// Phase B7: when this OAuth client is mapped to a registered agent in the
	// agent registry, surface the agent's display name + platform badge so the
	// user knows *which platform* is asking, not just an opaque client_id.
	const { getAgentForOauthClient } = await import("@/lib/oauth/config");
	const { getAgentById } = await import("@/lib/commerce/identity/registry");
	const mappedAgentId = getAgentForOauthClient(clientId!);
	const agent = mappedAgentId ? await getAgentById(mappedAgentId) : null;
	const displayedName = agent?.display_name ?? clientName;

	return (
		<div className="mx-auto mt-16 w-full max-w-md">
			<div className="rounded-lg border border-border bg-card p-8 shadow-xs">
				{/* Header */}
				<div className="mb-6 text-center">
					<p className="mb-2 text-sm text-muted-foreground">{brandConfig.siteName}</p>
					<h1 className="text-xl font-semibold">{t("authorize", { client: displayedName })}</h1>
					<p className="mt-2 text-sm text-muted-foreground">{t("wantsAccess", { client: displayedName })}</p>
					{metadataDocument ? (
						<div className="mt-4 space-y-3 rounded-md border border-amber-500/60 bg-amber-50 p-4 text-left text-sm text-amber-950 dark:bg-amber-950/30 dark:text-amber-100">
							<div className="flex items-center gap-3">
								{metadataDocument.logo ? (
									// eslint-disable-next-line @next/next/no-img-element -- data URI fetched and checked server-side; next/image cannot optimise it
									<img
										src={metadataDocument.logo}
										alt=""
										width={40}
										height={40}
										className="h-10 w-10 shrink-0 rounded object-contain"
									/>
								) : null}
								<span className="inline-flex items-center gap-1.5 rounded-full border border-amber-600/50 px-2.5 py-0.5 text-xs font-semibold">
									<span aria-hidden="true">⚠</span>
									{t("unverifiedApp")}
								</span>
							</div>
							<p>{t("statedName", { name: client!.name })}</p>
							<p>{t("publishedBy", { host: metadataDocument.host })}</p>
							<p className="break-all">
								{t("clientIdUrl")} <span className="font-mono text-xs">{client!.client_id}</span>
							</p>
							{redirect ? (
								<div>
									<p className="text-xs tracking-wide uppercase opacity-80">{t("redirectsTo")}</p>
									<p className="mt-0.5 font-semibold break-all">
										{redirect.kind === "web" ? redirect.target : t("deviceApp", { target: redirect.target })}
									</p>
									{redirect.kind === "device" ? <p className="mt-2">{t("deviceWarning")}</p> : null}
									{redirect.kind === "web" && !redirect.sameSiteAsClient ? (
										<p className="mt-2">
											{t("otherDomainWarning", { target: redirect.target, host: metadataDocument.host })}
										</p>
									) : null}
								</div>
							) : null}
						</div>
					) : null}
					{agent ? (
						<div className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-border bg-secondary/40 px-3 py-1 text-xs font-medium">
							<span aria-hidden="true">✓</span>
							<span>
								{lang === "cs" ? "Ověřený agent" : "Verified agent"} ·{" "}
								{agent.platform.charAt(0).toUpperCase() + agent.platform.slice(1)}
							</span>
						</div>
					) : null}
				</div>

				{/* Scope list */}
				<div className="mb-6 rounded-md border border-border bg-secondary/30 p-4">
					<p className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
						{t("willBeAbleTo")}
					</p>
					<ul className="space-y-1.5 text-sm">
						{scopes.map((s) => (
							<li key={s} className="flex items-center gap-2">
								<svg className="h-4 w-4 text-green-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
									<path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
								</svg>
								{SCOPE_DESCRIPTIONS[s][lang]}
							</li>
						))}
					</ul>
				</div>

				{/* Login form — submits to /oauth/consent */}
				<form action="/oauth/consent" method="POST" className="space-y-4">
					{/* Pass OAuth params as hidden fields */}
					<input type="hidden" name="client_id" value={clientId!} />
					<input type="hidden" name="redirect_uri" value={redirectUri!} />
					<input type="hidden" name="scope" value={scope!} />
					<input type="hidden" name="state" value={state!} />
					<input type="hidden" name="code_challenge" value={codeChallenge!} />
					<input type="hidden" name="code_challenge_method" value={codeChallengeMethod!} />
					{validatedResource ? <input type="hidden" name="resource" value={validatedResource} /> : null}

					<div className="space-y-1.5">
						<label htmlFor="oauth-email" className="block py-0.5 text-sm font-medium">
							{t("email")}
						</label>
						<input
							id="oauth-email"
							name="email"
							type="email"
							autoComplete="email"
							required
							className="flex h-12 w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:ring-2 focus:ring-ring focus:outline-hidden"
							placeholder="you@example.com"
						/>
					</div>

					<div className="space-y-1.5">
						<label htmlFor="oauth-password" className="block py-0.5 text-sm font-medium">
							{t("password")}
						</label>
						<input
							id="oauth-password"
							name="password"
							type="password"
							autoComplete="current-password"
							required
							className="flex h-12 w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:ring-2 focus:ring-ring focus:outline-hidden"
						/>
					</div>

					<button
						type="submit"
						className="flex h-12 w-full items-center justify-center rounded-md bg-primary text-base font-medium text-primary-foreground transition-colors hover:bg-primary/90"
					>
						{t("signInAuthorize")}
					</button>

					<p className="text-center text-xs text-muted-foreground">
						{t("byAuthorizing", { client: clientName })}
					</p>
				</form>
			</div>
		</div>
	);
}

/**
 * Build a {@link Principal} from a verified transport identity.
 *
 * `verifyAgentRequest` stays the single authentication entry point; this is
 * the one place that turns its result into the channel-neutral identity the
 * guard chain and services consume.
 */
import type { Principal, PrincipalChannel } from "@/lib/commerce/model/principal";
import type { AgentAuthSuccess } from "./authenticate";

export type { Principal, PrincipalChannel } from "@/lib/commerce/model/principal";

/** The subset of a verified request a Principal is built from. */
export type VerifiedIdentity = Pick<AgentAuthSuccess, "agent" | "profileUrl" | "userContext"> &
	Partial<Pick<AgentAuthSuccess, "authMethod" | "isLegacy">>;

/** Verified identity → Principal for the given channel. */
export function toPrincipal(
	auth: VerifiedIdentity,
	channel: PrincipalChannel,
	extra: { protocolVersion?: string } = {},
): Principal {
	const authMethod =
		auth.authMethod ?? (auth.userContext ? "oauth" : auth.isLegacy ? "api-key" : "http-signature");
	return {
		channel,
		agent: auth.agent,
		authMethod,
		...(auth.userContext && {
			customer: {
				userId: auth.userContext.userId,
				email: auth.userContext.email,
				scope: auth.userContext.scope,
			},
		}),
		...(auth.profileUrl && { platformProfileUrl: auth.profileUrl }),
		...(extra.protocolVersion && { protocolVersion: extra.protocolVersion }),
	};
}

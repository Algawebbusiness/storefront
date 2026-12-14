/**
 * UCP REST — Approval status polling (Phase B6).
 *
 * GET /api/ucp/rest/approvals/:id
 *
 * Agent polls this when a previous mutating call returned 202 with an
 * `approval_url`. Response is signed (RFC 9421) like every other
 * /api/ucp/rest/* route. Status auto-flips to `expired` when the merchant
 * hasn't acted by `expires_at`.
 */

import { verifyAgentRequest } from "@/lib/commerce/identity/authenticate";
import { signedJsonResponse, signedProtocolDisabled } from "@/lib/channels/shared/response";
import { getApprovalStatus } from "@/lib/commerce/identity/approvals";
import { ownsAgentRecord } from "@/lib/commerce/identity/ownership";
import { buildUcpMeta } from "@/lib/channels/ucp/capabilities";
import { ucpAuthContextFor } from "@/lib/channels/ucp/platform-profile";
import { publicOrigin, ucpRestResource } from "@/lib/oauth/discovery";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
	if (process.env.UCP_ENABLED !== "true") {
		return signedProtocolDisabled("UCP");
	}

	const ucp = ucpAuthContextFor(request);
	const verify = await verifyAgentRequest(request, {
		expectedResource: ucpRestResource(publicOrigin(request)),
		...(ucp && { ucp }),
	});
	if (!verify.ok) {
		return signedJsonResponse(
			{
				error: {
					code: verify.code ?? (verify.status === 403 ? "forbidden" : "unauthorized"),
					message: verify.reason,
				},
			},
			{ status: verify.status },
		);
	}

	const { id } = await params;
	const approval = await getApprovalStatus(id);
	// SECURITY (IDOR, CWE-639): only the agent (and, for customer-scoped OAuth
	// callers, the customer — SEC-03) that created the approval may poll it.
	// 404 (not 403) to a non-owner so the approval's existence isn't leaked.
	if (!approval || !ownsAgentRecord(approval, verify)) {
		return signedJsonResponse(
			{ error: { code: "not_found", message: `Approval ${id} not found` } },
			{ status: 404 },
		);
	}

	const ucpMeta = await buildUcpMeta(verify.profileUrl);
	return signedJsonResponse({
		ucp: ucpMeta,
		approval: {
			id: approval.id,
			status: approval.status,
			action: approval.action,
			resource_id: approval.resource_id,
			amount_cents: approval.amount_cents,
			expires_at: approval.expires_at,
		},
	});
}

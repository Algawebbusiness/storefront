/**
 * Mock payment handler for the upstream UCP conformance suite, which pays
 * with `handler_id: "mock_payment_handler"` and the tokens `success_token`
 * (approved) and `fail_token` (declined).
 *
 * Doubly fenced, because it "charges" without moving money:
 *  - registered in the profile and checkout responses only while
 *    `UCP_CONFORMANCE_MODE=true`;
 *  - usable only by the conformance identity, which `withUcpOperation` grants
 *    only in that mode, only to unauthenticated calls naming a loopback
 *    platform profile. An authenticated agent cannot select it even when the
 *    flag is on by mistake.
 *
 * Saleor still has to accept completing the checkout without a captured
 * payment (a channel that allows unpaid orders); otherwise completion fails
 * after the mock "charge" and the suite reports it.
 */
import { CONFORMANCE_AGENT_ID, conformanceModeEnabled } from "../ucp/platform-profile";
import { registerPaymentHandler } from "../shared/payment-handlers";

/** Reserved test domain (RFC 2606): this handler exists for the conformance suite only. */
export const CONFORMANCE_MOCK_HANDLER = "com.example.conformance.mock_payment";
export const CONFORMANCE_MOCK_HANDLER_ID = "mock_payment_handler";

registerPaymentHandler({
	id: CONFORMANCE_MOCK_HANDLER,
	build: () =>
		conformanceModeEnabled()
			? [
					{
						id: CONFORMANCE_MOCK_HANDLER_ID,
						version: "2026-08-25",
						config: { available_payment_instruments: ["card"] },
					},
				]
			: null,
	allows: (caller) => conformanceModeEnabled() && caller.agent.id === CONFORMANCE_AGENT_ID,
	charge: async ({ credential }) =>
		credential.token === "success_token"
			? { ok: true, transactionId: `mock_${crypto.randomUUID()}` }
			: { ok: false, error: "The card was declined." },
});

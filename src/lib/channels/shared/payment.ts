/**
 * Stripe shared payment token handling for ACP/UCP checkout completion.
 *
 * Uses Saleor's transactionInitialize + transactionProcess mutations
 * to process Stripe payment tokens provided by AI agents.
 */

import { saleorQuery } from "@/lib/commerce/saleor/client";
import {
	TRANSACTION_INITIALIZE_MUTATION,
	TRANSACTION_PROCESS_MUTATION,
	type SaleorTransactionEventSummary,
	type SaleorTransactionSummary,
	type TransactionInitializeData,
	type TransactionProcessData,
} from "@/lib/commerce/saleor/checkout.queries";

/** Result of a payment processing attempt */
export interface PaymentResult {
	/** true only when Saleor reports the amount charged or authorized. */
	ok: boolean;
	transactionId?: string;
	/** "CHARGED" | "AUTHORIZED" on success. */
	status?: string;
	error?: string;
	/**
	 * true when we cannot tell whether money moved: the call to Saleor failed
	 * in transit / upstream, or the gateway left the charge pending. A definite
	 * refusal (gateway failure, request Saleor never executed, customer action
	 * required) leaves this unset.
	 */
	uncertain?: boolean;
}

/**
 * Which Stripe payment-method wire format the agent is using. C6/C7 ship two:
 *   - `spt`         — Stripe Shared Payment Token (default, A6 baseline).
 *   - `link_wallet` — Stripe Link Agent Wallet (C7). The gateway data carries
 *                     `linkWalletToken` instead of `paymentToken`. Final
 *                     Stripe 2026 schema may rename this; the handler module
 *                     is the single source of truth and we'll realign once
 *                     the public spec lands.
 */
export type StripePaymentMethod = "spt" | "link_wallet";

type Step =
	| { kind: "success"; status: "CHARGED" | "AUTHORIZED" }
	| { kind: "failed"; error: string }
	| { kind: "action_required" }
	| { kind: "pending" };

/**
 * Read one transactionInitialize/transactionProcess answer. Saleor (3.20+)
 * has no `TransactionItem.status`; the outcome is the returned
 * `transactionEvent.type` plus the transaction's charged/authorized amounts.
 */
function classify(
	transaction: SaleorTransactionSummary | null,
	event: SaleorTransactionEventSummary | null,
	amount: number | undefined,
): Step {
	const covers = (value: number | undefined) =>
		typeof value === "number" && (amount === undefined ? value > 0 : value >= amount);
	if (covers(transaction?.chargedAmount.amount)) return { kind: "success", status: "CHARGED" };
	if (covers(transaction?.authorizedAmount.amount)) return { kind: "success", status: "AUTHORIZED" };

	switch (event?.type) {
		case "CHARGE_SUCCESS":
			return { kind: "success", status: "CHARGED" };
		case "AUTHORIZATION_SUCCESS":
			return { kind: "success", status: "AUTHORIZED" };
		case "CHARGE_FAILURE":
		case "AUTHORIZATION_FAILURE":
		case "CANCEL_SUCCESS":
			return { kind: "failed", error: event.message || `Payment failed (${event.type})` };
		case "CHARGE_ACTION_REQUIRED":
		case "AUTHORIZATION_ACTION_REQUIRED":
			return { kind: "action_required" };
		default:
			// CHARGE_REQUEST / AUTHORIZATION_REQUEST / INFO / no event: the
			// gateway may still settle it asynchronously.
			return { kind: "pending" };
	}
}

/**
 * Process a Stripe payment token for a checkout. Dispatches Saleor's
 * `transactionInitialize` with the gateway-data shape appropriate for the
 * declared method (SPT or Link wallet), then walks transactionProcess if
 * the gateway needs another round-trip.
 *
 * `amount` (the checkout total as Saleor's decimal) pins the charge to the
 * amount the caller checked against spending caps / the approval threshold
 * (SEC-06). Without it Saleor charges whatever the checkout total is at the
 * moment of the call, which a concurrent cart change can inflate.
 */
export async function processStripePayment(
	checkoutId: string,
	token: string,
	method: StripePaymentMethod = "spt",
	amount?: number,
): Promise<PaymentResult> {
	const stripeGatewayId = process.env.STRIPE_GATEWAY_ID || "app.saleor.stripe";
	const gatewayData =
		method === "link_wallet"
			? { linkWalletToken: token, paymentMethodType: "link_wallet" }
			: { paymentToken: token };

	// Step 1: Initialize the transaction
	const initResult = await saleorQuery<TransactionInitializeData>(TRANSACTION_INITIALIZE_MUTATION, {
		checkoutId,
		paymentGateway: {
			id: stripeGatewayId,
			data: gatewayData,
		},
		...(amount !== undefined ? { amount } : {}),
	});

	if (!initResult.ok) {
		return { ok: false, error: initResult.error, ...(initResult.definite ? {} : { uncertain: true }) };
	}

	const initData = initResult.data.transactionInitialize;

	if (initData.errors.length > 0) {
		return {
			ok: false,
			error: initData.errors.map((e) => e.message).join("; "),
		};
	}

	if (!initData.transaction) {
		return { ok: false, error: "No transaction returned from initialization" };
	}

	const transactionId = initData.transaction.id;
	const initStep = classify(initData.transaction, initData.transactionEvent, amount);
	if (initStep.kind === "success") return { ok: true, transactionId, status: initStep.status };
	if (initStep.kind === "failed") return { ok: false, transactionId, error: initStep.error };

	// Step 2: Process the transaction if further processing is needed
	const processResult = await saleorQuery<TransactionProcessData>(TRANSACTION_PROCESS_MUTATION, {
		transactionId,
		data: initData.data,
	});

	if (!processResult.ok) {
		return {
			ok: false,
			transactionId,
			error: processResult.error,
			...(processResult.definite ? {} : { uncertain: true }),
		};
	}

	const processData = processResult.data.transactionProcess;

	if (processData.errors.length > 0) {
		return {
			ok: false,
			transactionId,
			error: processData.errors.map((e) => e.message).join("; "),
		};
	}

	const finalId = processData.transaction?.id ?? transactionId;
	const step = classify(processData.transaction, processData.transactionEvent, amount);
	switch (step.kind) {
		case "success":
			return { ok: true, transactionId: finalId, status: step.status };
		case "failed":
			return { ok: false, transactionId: finalId, error: step.error };
		case "action_required":
			// Nothing is charged until the customer acts (e.g. 3-D Secure), which
			// an agent checkout cannot do.
			return {
				ok: false,
				transactionId: finalId,
				error: "Payment requires customer action (e.g. 3-D Secure), which an agent checkout cannot complete",
			};
		case "pending":
			return {
				ok: false,
				transactionId: finalId,
				uncertain: true,
				error: "Payment is still pending at the gateway; its outcome is not known yet",
			};
	}
}

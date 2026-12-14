/**
 * Maps Saleor `Checkout` to the UCP `cart` shape (Phase A4).
 *
 * UCP cart and UCP checkout-session are two different protocol concepts but they
 * share the same Saleor backend object: `Checkout` in pre-`checkoutComplete`
 * state. The cart shape is leaner — no shipping/billing addresses, no delivery
 * method, no continue_url. It exposes a SKU per line and a top-level currency.
 *
 * Per UCP 2026-04-08, `currency` is mandatory at the top level even for empty
 * carts. We derive it from `checkout.totalPrice.gross.currency`, which Saleor
 * always populates from the channel default.
 */

import { extractContextFromMetadata } from "./context-mapper";
import {
	DISCLOSURE_ATTRIBUTE_SLUG,
	attachDisclosureSlugs,
	buildLineDisclosures,
	registerDisclosureEligibilityChecker,
} from "./disclosures";
import { checkEligibility, type EligibilityClaim, type EligibilityRequirement } from "./eligibility";
import { decimalToMinor } from "@/lib/commerce/model/money";
import type { SaleorCheckout } from "@/lib/commerce/saleor/checkout.queries";
import type { ProtocolMoney, UcpContext } from "./types";

registerDisclosureEligibilityChecker();

/** UCP cart line — one product variant with a quantity */
export interface UcpCartLine {
	id: string;
	sku: string | null;
	product_id: string;
	variant_id: string;
	name: string;
	quantity: number;
	unit_price: ProtocolMoney;
	total_price: ProtocolMoney;
	image_url?: string;
}

/** UCP cart totals — same shape as protocol totals but with explicit names */
export interface UcpCartTotals {
	subtotal: ProtocolMoney;
	tax: ProtocolMoney;
	shipping: ProtocolMoney;
	discount: ProtocolMoney;
	total: ProtocolMoney;
}

/** Discount voucher applied to a cart */
export interface UcpAppliedDiscount {
	amount: ProtocolMoney;
}

/** Cart-level warning (e.g. stock issues, price changes) */
export interface UcpCartWarning {
	code: string;
	message: string;
	line_id?: string;
}

/** Cart status — only "active" or "cancelled" at the cart layer; checkout flow takes over after that. */
export type UcpCartStatus = "active" | "cancelled";

/** UCP cart — agent's view of an in-progress shopping cart. */
export interface UcpCart {
	id: string;
	status: UcpCartStatus;
	currency: string;
	lines: UcpCartLine[];
	totals: UcpCartTotals;
	applied_discounts?: UcpAppliedDiscount[];
	warnings?: UcpCartWarning[];
	/** Agent-supplied context echoed back from Saleor metadata (Phase A7). */
	context?: UcpContext;
	/**
	 * Eligibility requirements that the buyer must clear before this cart
	 * can be paid. Surfaced only when at least one requirement is unmet
	 * (Phase C4). Empty arrays are omitted to keep the response lean.
	 */
	eligibility_requirements?: EligibilityRequirement[];
}

/** Map a Saleor Checkout into the UCP cart shape. */
export function mapCheckoutToCart(
	checkout: SaleorCheckout,
	options: { status?: UcpCartStatus; claims?: EligibilityClaim[] } = {},
): UcpCart {
	const currency = checkout.totalPrice.gross.currency;

	const lineWarnings: UcpCartWarning[] = [];

	const lines: UcpCartLine[] = checkout.lines.map((line) => {
		const image =
			line.variant.product.thumbnail?.url ?? line.variant.product.media.find((m) => m.type === "IMAGE")?.url;

		const ucpLine: UcpCartLine = {
			id: line.id,
			sku: line.variant.sku,
			product_id: line.variant.product.id,
			variant_id: line.variant.id,
			name: `${line.variant.product.name} - ${line.variant.name}`,
			quantity: line.quantity,
			unit_price: decimalToMinor(line.unitPrice.gross),
			total_price: decimalToMinor(line.totalPrice.gross),
			...(image ? { image_url: image } : {}),
		};

		// C5: surface product-level disclosures as cart warnings and stash the
		// slug list on the line so the disclosure eligibility checker can find
		// it without re-walking attribute trees.
		const attrs = line.variant.product.attributes ?? [];
		const disclosureSlugs = attrs
			.filter((a) => a.attribute.slug === DISCLOSURE_ATTRIBUTE_SLUG)
			.flatMap((a) => a.values.map((v) => v.slug))
			.filter(Boolean);
		if (disclosureSlugs.length > 0) {
			attachDisclosureSlugs(ucpLine, disclosureSlugs);
			lineWarnings.push(...buildLineDisclosures(line));
		}

		return ucpLine;
	});

	const totals: UcpCartTotals = {
		subtotal: decimalToMinor(checkout.subtotalPrice.gross),
		tax: decimalToMinor(checkout.totalPrice.tax),
		shipping: decimalToMinor(checkout.shippingPrice.gross),
		discount: checkout.discount ? decimalToMinor(checkout.discount) : { amount: 0, currency },
		total: decimalToMinor(checkout.totalPrice.gross),
	};

	const cart: UcpCart = {
		id: checkout.id,
		status: options.status ?? "active",
		currency,
		lines,
		totals,
	};

	if (checkout.discount && checkout.discount.amount > 0) {
		cart.applied_discounts = [{ amount: decimalToMinor(checkout.discount) }];
	}

	if (lineWarnings.length > 0) {
		cart.warnings = lineWarnings;
	}

	const context = extractContextFromMetadata(checkout.metadata);
	if (context) {
		cart.context = context;
	}

	const eligibility = checkEligibility(cart, options.claims ?? []);
	if (eligibility.missing_requirements.length > 0) {
		cart.eligibility_requirements = eligibility.missing_requirements;
	}

	return cart;
}

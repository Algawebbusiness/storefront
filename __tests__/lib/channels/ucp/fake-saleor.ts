/**
 * Test helper: an in-memory Saleor that answers the checkout operations the
 * commerce core sends (`saleorQuery(query, variables)`), keyed by operation
 * name. Prices are tax-inclusive (21 % VAT), like a Czech Saleor channel.
 *
 * Covers: checkout by id, create, lines add/update/delete, metadata, e-mail,
 * shipping/billing address, delivery method, promo codes, complete.
 */
import type {
	SaleorCheckout,
	SaleorCheckoutAddress,
	SaleorShippingMethod,
} from "@/lib/commerce/saleor/checkout.queries";

export interface FakeVariant {
	id: string;
	name: string;
	productName: string;
	price: number;
	stock: number;
}

export const VARIANTS: FakeVariant[] = [
	{ id: "UHJvZHVjdFZhcmlhbnQ6NDI=", name: "Velký", productName: "Věnec jarní", price: 450, stock: 50 },
	{ id: "UHJvZHVjdFZhcmlhbnQ6NDM=", name: "Malý", productName: "Věnec jarní", price: 250, stock: 50 },
	{ id: "UHJvZHVjdFZhcmlhbnQ6OTk=", name: "", productName: "Vyprodáno", price: 100, stock: 0 },
];

export const SHIPPING: SaleorShippingMethod[] = [
	{
		id: "U2hpcHBpbmdNZXRob2Q6MQ==",
		name: "Zásilkovna",
		price: { amount: 79, currency: "CZK" },
		minimumDeliveryDays: 1,
		maximumDeliveryDays: 2,
	},
	{
		id: "U2hpcHBpbmdNZXRob2Q6Mg==",
		name: "PPL",
		price: { amount: 129, currency: "CZK" },
		minimumDeliveryDays: null,
		maximumDeliveryDays: null,
	},
];

/** Voucher code → percentage off the subtotal. */
export const VOUCHERS: Record<string, number> = { JARO10: 10, LETO20: 20 };

/** Voucher code → fixed amount (Kč) off the subtotal. */
export const FIXED_VOUCHERS: Record<string, number> = { SLEVA100: 100 };

function voucherDiscount(code: string | null, subtotal: number): number {
	if (!code) return 0;
	if (code in FIXED_VOUCHERS) return Math.min(subtotal, FIXED_VOUCHERS[code]!);
	return Math.round(subtotal * VOUCHERS[code]!) / 100;
}

function voucherName(code: string | null): string | null {
	if (!code) return null;
	return code in FIXED_VOUCHERS ? `Sleva ${FIXED_VOUCHERS[code]} Kč` : `Sleva ${VOUCHERS[code]} %`;
}

interface Line {
	id: string;
	variantId: string;
	quantity: number;
}

interface FakeCheckout {
	id: string;
	email: string | null;
	lines: Line[];
	shippingAddress: SaleorCheckoutAddress | null;
	billingAddress: SaleorCheckoutAddress | null;
	deliveryMethodId: string | null;
	voucherCode: string | null;
	metadata: Map<string, string>;
	chargeStatus: string;
}

const money = (amount: number) => ({ amount: Math.round(amount * 100) / 100, currency: "CZK" });

function toAddress(input: Record<string, string | undefined>): SaleorCheckoutAddress {
	return {
		firstName: input.firstName ?? "",
		lastName: input.lastName ?? "",
		companyName: input.companyName ?? "",
		streetAddress1: input.streetAddress1 ?? "",
		streetAddress2: input.streetAddress2 ?? "",
		city: (input.city ?? "").toUpperCase(),
		cityArea: input.cityArea ?? "",
		postalCode: input.postalCode ?? "",
		country: { code: input.country ?? "", country: input.country ?? "" },
		countryArea: input.countryArea ?? "",
		phone: input.phone ?? "",
	};
}

export function createFakeSaleor() {
	const checkouts = new Map<string, FakeCheckout>();
	let seq = 0;
	const calls: string[] = [];
	const orders: Array<{ id: string; number: string; status: string; checkout: SaleorCheckout }> = [];
	let failNextComplete = false;
	const variant = (id: string) => VARIANTS.find((v) => v.id === id);

	function view(c: FakeCheckout): SaleorCheckout {
		const lines = c.lines.map((l) => {
			const v = variant(l.variantId)!;
			return {
				id: l.id,
				quantity: l.quantity,
				unitPrice: { gross: money(v.price) },
				totalPrice: { gross: money(v.price * l.quantity) },
				variant: {
					id: v.id,
					name: v.name,
					sku: null,
					product: {
						id: `product-${v.id}`,
						name: v.productName,
						slug: "venec",
						thumbnail: null,
						media: [],
					},
				},
			};
		});
		const subtotal = c.lines.reduce((acc, l) => acc + variant(l.variantId)!.price * l.quantity, 0);
		const discount = voucherDiscount(c.voucherCode, subtotal);
		const shipping = SHIPPING.find((m) => m.id === c.deliveryMethodId)?.price.amount ?? 0;
		const total = subtotal - discount + shipping;
		return {
			id: c.id,
			email: c.email,
			channel: { id: "Q2hhbm5lbDox", slug: "default-channel" },
			lines,
			totalPrice: { gross: money(total), tax: money((total * 21) / 121) },
			subtotalPrice: { gross: money(subtotal) },
			shippingPrice: { gross: money(shipping) },
			discount: discount > 0 ? money(discount) : null,
			voucherCode: c.voucherCode,
			discountName: voucherName(c.voucherCode),
			shippingAddress: c.shippingAddress,
			billingAddress: c.billingAddress,
			deliveryMethod: c.deliveryMethodId
				? { id: c.deliveryMethodId, name: SHIPPING.find((m) => m.id === c.deliveryMethodId)!.name }
				: null,
			shippingMethods: c.shippingAddress ? SHIPPING : [],
			isShippingRequired: true,
			authorizeStatus: "NONE",
			chargeStatus: c.chargeStatus,
			metadata: [...c.metadata].map(([key, value]) => ({ key, value })),
		};
	}

	type Err = { field: string | null; message: string; code: string };
	const payload = (c: FakeCheckout | null, errors: Err[] = []) => ({ checkout: c ? view(c) : null, errors });

	function stockError(lines: Line[]): Err | null {
		for (const l of lines) {
			const v = variant(l.variantId);
			if (!v) return { field: "variantId", message: "Couldn't resolve to a node", code: "GRAPHQL_ERROR" };
			if (l.quantity > v.stock)
				return { field: "quantity", message: "Insufficient stock", code: "INSUFFICIENT_STOCK" };
		}
		return null;
	}

	function handle(query: string, vars: Record<string, unknown>): unknown {
		const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "unknown";
		calls.push(op);
		// Saleor decodes global IDs leniently: other spellings of an id (padding,
		// leading dots) resolve to the same checkout, answered with the canonical id.
		const get = (id: unknown) => checkouts.get(String(id).replace(/^\.+|=+$/g, "")) ?? null;
		switch (op) {
			case "ProtocolCheckoutById":
				return {
					checkout: (() => {
						const c = get(vars.id);
						return c ? view(c) : null;
					})(),
				};
			case "ProtocolCheckoutCreate": {
				const input = vars.input as { lines: Array<{ variantId: string; quantity: number }>; email?: string };
				const lines = input.lines.map((l) => ({ id: `Q2hlY2tvdXRMaW5lOi${++seq}`, ...l }));
				const err = stockError(lines);
				if (err) return { checkoutCreate: payload(null, [err]) };
				const c: FakeCheckout = {
					id: `Q2hlY2tvdXQ6${++seq}`,
					email: input.email ?? null,
					lines,
					shippingAddress: null,
					billingAddress: null,
					deliveryMethodId: null,
					voucherCode: null,
					metadata: new Map(),
					chargeStatus: "NONE",
				};
				checkouts.set(c.id, c);
				return { checkoutCreate: payload(c) };
			}
			case "ProtocolUpdateMetadata": {
				const c = get(vars.id);
				if (!c)
					return { updateMetadata: { errors: [{ field: "id", message: "Not found", code: "NOT_FOUND" }] } };
				for (const item of vars.input as Array<{ key: string; value: string }>)
					c.metadata.set(item.key, item.value);
				return { updateMetadata: { errors: [] } };
			}
			case "ProtocolCheckoutEmailUpdate": {
				const c = get(vars.id)!;
				c.email = String(vars.email);
				return { checkoutEmailUpdate: payload(c) };
			}
			case "ProtocolCheckoutShippingAddressUpdate": {
				const c = get(vars.id)!;
				const a = vars.shippingAddress as Record<string, string>;
				if (a.postalCode === "00000") {
					return {
						checkoutShippingAddressUpdate: payload(null, [
							{ field: "postalCode", message: "Invalid postal code", code: "INVALID" },
						]),
					};
				}
				c.shippingAddress = toAddress(a);
				return { checkoutShippingAddressUpdate: payload(c) };
			}
			case "ProtocolCheckoutBillingAddressUpdate": {
				const c = get(vars.id)!;
				c.billingAddress = toAddress(vars.billingAddress as Record<string, string>);
				return { checkoutBillingAddressUpdate: payload(c) };
			}
			case "ProtocolCheckoutDeliveryMethodUpdate": {
				const c = get(vars.id)!;
				c.deliveryMethodId = String(vars.deliveryMethodId);
				return { checkoutDeliveryMethodUpdate: payload(c) };
			}
			case "ProtocolCheckoutLinesAdd": {
				const c = get(vars.id)!;
				const add = (vars.lines as Array<{ variantId: string; quantity: number }>).map((l) => ({
					id: `Q2hlY2tvdXRMaW5lOi${++seq}`,
					...l,
				}));
				const err = stockError(add);
				if (err) return { checkoutLinesAdd: payload(null, [err]) };
				c.lines.push(...add);
				return { checkoutLinesAdd: payload(c) };
			}
			case "ProtocolCheckoutLinesUpdate": {
				const c = get(vars.id)!;
				const updates = vars.lines as Array<{ lineId: string; quantity: number }>;
				const next = c.lines.map((l) => ({
					...l,
					quantity: updates.find((u) => u.lineId === l.id)?.quantity ?? l.quantity,
				}));
				const err = stockError(next);
				if (err) return { checkoutLinesUpdate: payload(null, [err]) };
				c.lines = next;
				return { checkoutLinesUpdate: payload(c) };
			}
			case "ProtocolCheckoutLinesDelete": {
				const c = get(vars.id)!;
				const ids = vars.linesIds as string[];
				c.lines = c.lines.filter((l) => !ids.includes(l.id));
				return { checkoutLinesDelete: payload(c) };
			}
			case "ProtocolCheckoutAddPromoCode": {
				const c = get(vars.checkoutId)!;
				const code = String(vars.promoCode);
				if (!(code in VOUCHERS) && !(code in FIXED_VOUCHERS)) {
					return {
						checkoutAddPromoCode: payload(null, [
							{ field: "promoCode", message: "Promo code is invalid", code: "INVALID" },
						]),
					};
				}
				c.voucherCode = code;
				return { checkoutAddPromoCode: payload(c) };
			}
			case "ProtocolCheckoutRemovePromoCode": {
				const c = get(vars.checkoutId)!;
				if (c.voucherCode === vars.promoCode) c.voucherCode = null;
				return { checkoutRemovePromoCode: payload(c) };
			}
			case "ProtocolCheckoutComplete": {
				const c = get(vars.checkoutId);
				const fail = (field: string | null, message: string, code: string) => ({
					checkoutComplete: { order: null, errors: [{ field, message, code }] },
				});
				if (!c) return fail("id", "Couldn't resolve to a node", "GRAPHQL_ERROR");
				if (failNextComplete) {
					failNextComplete = false;
					return fail(null, "Order could not be created", "INVALID");
				}
				if (!c.email) return fail("email", "Email is required", "EMAIL_NOT_SET");
				if (!c.shippingAddress)
					return fail("shippingAddress", "Shipping address is not set", "SHIPPING_ADDRESS_NOT_SET");
				if (!c.billingAddress)
					return fail("billingAddress", "Billing address is not set", "BILLING_ADDRESS_NOT_SET");
				if (!c.deliveryMethodId)
					return fail("shippingMethod", "Shipping method is not set", "SHIPPING_METHOD_NOT_SET");
				const number = String(1000 + orders.length + 1);
				const order = { id: `T3JkZXI6${number}`, number, status: "UNFULFILLED", checkout: view(c) };
				orders.push(order);
				checkouts.delete(c.id);
				return { checkoutComplete: { order: { id: order.id, number, status: order.status }, errors: [] } };
			}
			default:
				throw new Error(`fake Saleor: unhandled operation ${op}`);
		}
	}

	return {
		checkouts,
		calls,
		orders,
		/** Make the next `checkoutComplete` fail with a Saleor error (after any charge). */
		failNextComplete: () => {
			failNextComplete = true;
		},
		/** Drop-in for `saleorQuery`. */
		query: async (query: string, variables: Record<string, unknown> = {}) => ({
			ok: true as const,
			data: handle(query, variables),
		}),
	};
}

export type FakeSaleor = ReturnType<typeof createFakeSaleor>;

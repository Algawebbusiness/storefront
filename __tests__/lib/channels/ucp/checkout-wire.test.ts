/**
 * UCP checkout wire format (M3, spec PR 6): totals reconciliation, postal
 * addresses, fulfillment for both releases, the checkout serializer validated
 * against the vendored schemas, and the request parsers fed with the payloads
 * the upstream conformance suite sends.
 */
import { describe, expect, it } from "vitest";
import { buildTotals, type Checkout, type TotalLine } from "@/lib/commerce/model/checkout";
import {
	readUcpState,
	ucpStateMetadataItem,
	UCP_CHECKOUT_METADATA_KEY,
} from "@/lib/channels/ucp/checkout/state";
import { serializeCheckout, type SerializeCheckoutOptions } from "@/lib/channels/ucp/checkout/serialize";
import { parseCheckoutBody, parseCompleteBody } from "@/lib/channels/ucp/checkout/parse";
import { warningMessage } from "@/lib/channels/ucp/errors";
import { CHECKOUT, DISCOUNT, FULFILLMENT } from "@/lib/channels/ucp/registry";
import { UCP_VERSIONS, type UcpVersion } from "@/lib/channels/ucp/versions";
import { deliveryWindowText, fromPostalAddress, serializeTotals } from "@/lib/channels/ucp/wire";
import { validateUcp } from "../../protocols/ucp/validate-ucp";

const total = (kind: TotalLine["kind"], amount: number): TotalLine => ({ kind, amount });
const sumOk = (lines: Array<{ type: string; amount: number }>) =>
	lines.filter((l) => l.type !== "total").reduce((a, l) => a + l.amount, 0) ===
	lines.find((l) => l.type === "total")!.amount;

describe("serializeTotals", () => {
	it("keeps every line when prices are tax-exclusive", () => {
		const out = serializeTotals(buildTotals({ subtotal: 1000, fulfillment: 200, tax: 240, total: 1440 }));
		expect(out.map((t) => t.type)).toEqual(["subtotal", "fulfillment", "tax", "total"]);
		expect(sumOk(out)).toBe(true);
	});

	it("drops the informational tax line for tax-inclusive CZK prices", () => {
		// 1 210 Kč incl. 21 % VAT + 99 Kč shipping; VAT 227.19 Kč is already inside.
		const out = serializeTotals(
			buildTotals({ subtotal: 121000, fulfillment: 9900, tax: 22719, total: 130900 }),
		);
		expect(out).toEqual([
			{ type: "subtotal", amount: 121000 },
			{ type: "fulfillment", amount: 9900 },
			{ type: "total", amount: 130900 },
		]);
	});

	it("negates discounts and restates a subtotal that already contains them", () => {
		const out = serializeTotals(buildTotals({ subtotal: 900, discount: 100, total: 900 }));
		expect(out).toEqual([
			{ type: "subtotal", amount: 1000 },
			{ type: "discount", amount: -100 },
			{ type: "total", amount: 900 },
		]);
	});

	it("keeps a discount that is not yet in the subtotal", () => {
		const out = serializeTotals(buildTotals({ subtotal: 1000, discount: 100, fulfillment: 0, total: 900 }));
		expect(out).toContainEqual({ type: "discount", amount: -100 });
		expect(sumOk(out)).toBe(true);
	});

	it("drops zero-amount discount lines (schema requires them negative)", () => {
		const out = serializeTotals([total("subtotal", 500), total("discount", 0), total("total", 500)]);
		expect(out.map((t) => t.type)).toEqual(["subtotal", "total"]);
	});

	it("handles a zero-decimal currency (JPY) as plain integers", () => {
		expect(serializeTotals(buildTotals({ subtotal: 3500, total: 3500 }))).toEqual([
			{ type: "subtotal", amount: 3500 },
			{ type: "total", amount: 3500 },
		]);
	});

	it("adds an explicit adjustment when nothing else adds up", () => {
		const out = serializeTotals([total("subtotal", 1000), total("fulfillment", 100), total("total", 1101)]);
		expect(out).toContainEqual({ type: "adjustment", display_text: "Rounding adjustment", amount: 1 });
		expect(sumOk(out)).toBe(true);
	});
});

describe("fromPostalAddress", () => {
	const address = {
		street_address: "Náměstí 1",
		address_locality: "Brno",
		postal_code: "602 00",
		address_country: "cz",
	};

	it("maps a postal address to a Saleor address and uppercases the country", () => {
		const r = fromPostalAddress({ ...address, first_name: "Jana", phone_number: "+420777000111" }, "$.x");
		expect(r).toEqual({
			ok: true,
			value: {
				streetAddress1: "Náměstí 1",
				city: "Brno",
				postalCode: "602 00",
				country: "CZ",
				firstName: "Jana",
				phone: "+420777000111",
			},
		});
	});

	it.each(["street_address", "address_locality", "postal_code", "address_country"])(
		"requires %s",
		(field) => {
			const r = fromPostalAddress({ ...address, [field]: undefined }, "$.dest");
			expect(r).toEqual({ ok: false, path: `$.dest.${field}`, reason: "is required" });
		},
	);

	it("rejects a non alpha-2 country and over-long fields", () => {
		expect(fromPostalAddress({ ...address, address_country: "C1" }, "$.d").ok).toBe(false);
		expect(fromPostalAddress({ ...address, address_country: "CZE" }, "$.d").ok).toBe(false);
		expect(fromPostalAddress({ ...address, street_address: "x".repeat(257) }, "$.d").ok).toBe(false);
		expect(fromPostalAddress("Brno", "$.d").ok).toBe(false);
	});
});

describe("deliveryWindowText", () => {
	it("renders ranges, single days and nothing", () => {
		expect(deliveryWindowText(2, 4)).toBe("Arrives in 2–4 business days");
		expect(deliveryWindowText(1, 1)).toBe("Arrives in 1 business day");
		expect(deliveryWindowText(undefined, 3)).toBe("Arrives in 3 business days");
		expect(deliveryWindowText()).toBeUndefined();
	});
});

describe("UCP checkout state metadata", () => {
	it("round-trips and drops malformed members", () => {
		const item = ucpStateMetadataItem({
			method_id: "method_1",
			destination_id: "dest_1",
			buyer: { first_name: "Jana" },
			codes: ["JARO10"],
			canceled: true,
		});
		expect(item.key).toBe(UCP_CHECKOUT_METADATA_KEY);
		expect(readUcpState([item])).toEqual({
			method_id: "method_1",
			destination_id: "dest_1",
			buyer: { first_name: "Jana" },
			codes: ["JARO10"],
			canceled: true,
		});
		const junk = JSON.stringify({
			method_id: 5,
			codes: ["ok", 7],
			canceled: "yes",
			buyer: { phone_number: "" },
		});
		expect(readUcpState([{ key: UCP_CHECKOUT_METADATA_KEY, value: junk }])).toEqual({ codes: ["ok"] });
		expect(readUcpState([{ key: UCP_CHECKOUT_METADATA_KEY, value: "{nope" }])).toEqual({});
		expect(readUcpState([])).toEqual({});
	});
});

// ── Serializer against the vendored schemas ─────────────────────────────────

const LINKS: Checkout["links"] = [
	{ kind: "terms_of_service", url: "https://shop.example.cz/default-channel/pages/terms-of-service" },
	{ kind: "privacy_policy", url: "https://shop.example.cz/default-channel/pages/privacy-policy" },
];

function baseCheckout(overrides: Partial<Checkout> = {}): Checkout {
	return {
		id: "Q2hlY2tvdXQ6MQ==",
		state: "incomplete",
		currency: "CZK",
		lineItems: [
			{
				id: "Q2hlY2tvdXRMaW5lOjE=",
				variantId: "UHJvZHVjdFZhcmlhbnQ6NDI=",
				productId: "UHJvZHVjdDo3",
				sku: "VENEC-JARNI",
				title: "Věnec jarní",
				variantTitle: "Velký",
				imageUrl: "https://media.example.cz/venec.jpg",
				quantity: 2,
				unitPrice: { amount: 45000, currency: "CZK" },
				totals: buildTotals({ subtotal: 90000, total: 90000 }),
			},
		],
		totals: buildTotals({ subtotal: 90000, tax: 15620, total: 90000 }),
		requiresShipping: true,
		fulfillment: { options: [] },
		messages: [
			{ severity: "error", code: "missing", path: "$.buyer.email", content: "Buyer e-mail is required." },
			{
				severity: "error",
				code: "missing",
				path: "$.shipping_address",
				content: "Shipping address is required.",
			},
			{
				severity: "error",
				code: "missing",
				path: "$.fulfillment.selected_option_id",
				content: "Choose a delivery option.",
			},
		],
		links: LINKS,
		policies: [],
		continueUrl: "https://shop.example.cz/checkout?id=Q2hlY2tvdXQ6MQ==",
		...overrides,
	};
}

const READY = baseCheckout({
	state: "ready",
	buyer: { email: "jana@example.cz" },
	shippingAddress: {
		line1: "Náměstí 1",
		city: "Brno",
		postalCode: "60200",
		country: "CZ",
		firstName: "Jana",
	},
	fulfillment: {
		options: [
			{
				id: "U2hpcHBpbmdNZXRob2Q6MQ==",
				title: "Zásilkovna",
				amount: { amount: 7900, currency: "CZK" },
				minDays: 1,
				maxDays: 2,
			},
			{ id: "U2hpcHBpbmdNZXRob2Q6Mg==", title: "PPL", amount: { amount: 12900, currency: "CZK" } },
		],
		selectedOptionId: "U2hpcHBpbmdNZXRob2Q6MQ==",
	},
	totals: buildTotals({ subtotal: 81000, discount: 9000, fulfillment: 7900, tax: 15428, total: 88900 }),
	discounts: [{ code: "JARO10", title: "Jarní sleva", amount: 9000 }],
	messages: [],
});

function capabilities(version: UcpVersion, extensions: string[] = [FULFILLMENT, DISCOUNT]) {
	return Object.fromEntries([CHECKOUT, ...extensions].map((name) => [name, [{ version }]]));
}

function options(
	version: UcpVersion,
	extra: Partial<SerializeCheckoutOptions> = {},
): SerializeCheckoutOptions {
	return {
		version,
		capabilities: capabilities(version),
		paymentHandlers: {
			"com.stripe.shared_payment_token": [
				{ id: "stripe_spt", version: "2026-04-08", config: { available_payment_instruments: ["card"] } },
			],
		},
		state: {},
		...extra,
	};
}

function expectValid(version: UcpVersion, body: unknown) {
	for (const schema of [
		"schemas/shopping/checkout.json",
		"schemas/shopping/fulfillment.json#/$defs/dev.ucp.shopping.checkout",
		"schemas/shopping/discount.json#/$defs/dev.ucp.shopping.checkout",
	]) {
		expect(validateUcp(version, schema, body).errors, `${version} ${schema}`).toBe("");
	}
}

describe.each(UCP_VERSIONS.map((v) => [v]))("serializeCheckout %s", (version) => {
	it("renders an incomplete checkout with re-pathed messages", () => {
		const body = serializeCheckout(baseCheckout(), options(version));
		expectValid(version, body);
		expect(body.status).toBe("incomplete");
		expect(body.ucp).toMatchObject({ version, status: "success" });
		expect(body.line_items[0]).toEqual({
			id: "Q2hlY2tvdXRMaW5lOjE=",
			item: {
				id: "UHJvZHVjdFZhcmlhbnQ6NDI=",
				title: "Věnec jarní – Velký",
				price: 45000,
				image_url: "https://media.example.cz/venec.jpg",
			},
			quantity: 2,
			totals: [
				{ type: "subtotal", amount: 90000 },
				{ type: "total", amount: 90000 },
			],
		});
		expect(body.messages?.map((m) => ("path" in m ? m.path : undefined))).toEqual([
			"$.buyer.email",
			"$.fulfillment.methods[0].destinations",
			"$.fulfillment.methods[0].groups[0].selected_option_id",
		]);
		expect(body.fulfillment?.methods[0]).toMatchObject({
			type: "shipping",
			destinations: [],
			selected_destination_id: null,
			groups: [{ id: "group_1", options: [], selected_option_id: null }],
		});
		expect(body.continue_url).toBe("https://shop.example.cz/checkout?id=Q2hlY2tvdXQ6MQ==");
		expect(body.discounts).toEqual({ codes: [], applied: [] });
	});

	it("renders a ready checkout with destination, options, selection and discount", () => {
		const state = { method_id: "method_1", destination_id: "dest_home", codes: ["jaro10"] };
		const body = serializeCheckout(READY, options(version, { state }));
		expectValid(version, body);
		expect(body.status).toBe("ready_for_complete");
		expect(body.buyer).toEqual({ email: "jana@example.cz" });
		const method = body.fulfillment!.methods[0]!;
		expect(method.id).toBe("method_1");
		expect(method.selected_destination_id).toBe("dest_home");
		expect(method.destinations).toHaveLength(1);
		expect(method.destinations[0]).toMatchObject({
			id: "dest_home",
			street_address: "Náměstí 1",
			address_country: "CZ",
		});
		expect("type" in method.destinations[0]!).toBe(version === "2026-08-25");
		const option = method.groups[0]!.options[0]!;
		expect(option.totals).toEqual([{ type: "total", amount: 7900 }]);
		expect(option.description).toEqual(
			version === "2026-08-25" ? { plain: "Arrives in 1–2 business days" } : "Arrives in 1–2 business days",
		);
		expect(method.groups[0]!.selected_option_id).toBe("U2hpcHBpbmdNZXRob2Q6MQ==");
		expect(body.discounts).toEqual({
			codes: ["jaro10"],
			applied: [{ code: "JARO10", title: "Jarní sleva", amount: 9000 }],
		});
		expect(body.totals).toContainEqual({ type: "discount", amount: -9000 });
		expect(sumOk(body.totals)).toBe(true);
	});

	it("renders a completed checkout with the order and no continue_url", () => {
		const completed = {
			...READY,
			state: "completed" as const,
			order: {
				id: "T3JkZXI6OQ==",
				number: "1042",
				permalinkUrl: "https://shop.example.cz/orders/T3JkZXI6OQ==",
			},
		};
		const body = serializeCheckout(completed, options(version));
		expectValid(version, body);
		expect(body.status).toBe("completed");
		expect(body.order).toEqual({
			id: "T3JkZXI6OQ==",
			permalink_url: "https://shop.example.cz/orders/T3JkZXI6OQ==",
			label: "#1042",
		});
		expect(body.continue_url).toBeUndefined();
	});

	it("renders a canceled checkout from the UCP state flag", () => {
		const body = serializeCheckout(READY, options(version, { state: { canceled: true } }));
		expectValid(version, body);
		expect(body.status).toBe("canceled");
	});

	it("escalates shipping gaps when fulfillment was not negotiated", () => {
		const body = serializeCheckout(
			baseCheckout({ buyer: { email: "a@b.cz" }, messages: baseCheckout().messages.slice(1) }),
			options(version, { capabilities: capabilities(version, []) }),
		);
		expect(validateUcp(version, "schemas/shopping/checkout.json", body).errors).toBe("");
		expect(body.status).toBe("requires_escalation");
		expect(body.fulfillment).toBeUndefined();
		expect(body.discounts).toBeUndefined();
		expect(body.messages?.every((m) => m.type === "error" && m.severity === "requires_buyer_input")).toBe(
			true,
		);
		expect(body.continue_url).toBeDefined();
	});

	it("appends operation messages (rejected discount codes)", () => {
		const warning = warningMessage("discount_code_invalid", "Code not recognized.", {
			path: "$.discounts.codes[1]",
		});
		const body = serializeCheckout(READY, options(version, { messages: [warning] }));
		expectValid(version, body);
		expect(body.messages).toEqual([warning]);
		expect(body.status).toBe("ready_for_complete");
	});

	it("renders JPY amounts as integers without a shipping section when nothing ships", () => {
		const jpy = baseCheckout({
			currency: "JPY",
			requiresShipping: false,
			buyer: { email: "a@b.jp" },
			state: "ready",
			messages: [],
			totals: buildTotals({ subtotal: 3500, total: 3500 }),
		});
		const body = serializeCheckout(jpy, options(version));
		expectValid(version, body);
		expect(body.currency).toBe("JPY");
		expect(body.fulfillment).toBeUndefined();
		expect(body.totals).toEqual([
			{ type: "subtotal", amount: 3500 },
			{ type: "total", amount: 3500 },
		]);
	});
});

// ── Parsers, fed the conformance suite's payloads ───────────────────────────

const ACTIVE = { fulfillment: true, discount: true };

describe.each(UCP_VERSIONS.map((v) => [v]))("parseCheckoutBody %s", (version) => {
	it("parses the conformance create payload", () => {
		const body = {
			line_items: [{ item: { id: "UHJvZHVjdFZhcmlhbnQ6NDI=" }, quantity: 1 }],
			payment: { instruments: [], handlers: [] },
			buyer: { full_name: "John Doe", email: "john@example.com" },
			fulfillment: {
				methods: [
					{
						type: "shipping",
						destinations: [
							{
								id: "dest_1",
								type: version === "2026-08-25" ? "shipping_address" : undefined,
								address_country: "US",
								postal_code: "94105",
								address_locality: "San Francisco",
								address_region: "CA",
								street_address: "123 Market St",
							},
						],
						selected_destination_id: "dest_1",
					},
				],
			},
			context: { address_country: "US" },
			id: "attacker-chosen",
			status: "completed",
		};
		const r = parseCheckoutBody(version, body, "create", ACTIVE);
		expect(r).toEqual({
			ok: true,
			value: {
				lines: [{ variantId: "UHJvZHVjdFZhcmlhbnQ6NDI=", quantity: 1 }],
				buyer: { email: "john@example.com" },
				fulfillment: {
					destinations: [
						{
							id: "dest_1",
							address: {
								streetAddress1: "123 Market St",
								city: "San Francisco",
								countryArea: "CA",
								postalCode: "94105",
								country: "US",
							},
						},
					],
					selectedDestinationId: "dest_1",
				},
			},
		});
	});

	it("parses an update with line ids, a group selection, discount codes and billing", () => {
		const body = {
			id: "Q2hlY2tvdXQ6MQ==",
			line_items: [
				{ id: "Q2hlY2tvdXRMaW5lOjE=", item: { id: "UHJvZHVjdFZhcmlhbnQ6NDI=" }, quantity: 3 },
				{ item: { id: "UHJvZHVjdFZhcmlhbnQ6NDM=" }, quantity: 1 },
			],
			fulfillment: {
				methods: [
					{
						id: "method_1",
						type: "shipping",
						line_item_ids: ["Q2hlY2tvdXRMaW5lOjE="],
						selected_destination_id: "dest_1",
						groups: [{ id: "group_1", selected_option_id: "U2hpcHBpbmdNZXRob2Q6MQ==" }],
					},
				],
			},
			discounts: { codes: ["JARO10", "jaro10", " LETO "] },
			payment: {
				instruments: [
					{
						id: "instr_1",
						handler_id: "stripe_spt",
						type: "card",
						selected: true,
						billing_address: {
							street_address: "Náměstí 1",
							address_locality: "Brno",
							postal_code: "60200",
							address_country: "CZ",
						},
					},
				],
			},
		};
		const r = parseCheckoutBody(version, body, "update", ACTIVE);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.value.lines).toEqual([
			{ id: "Q2hlY2tvdXRMaW5lOjE=", variantId: "UHJvZHVjdFZhcmlhbnQ6NDI=", quantity: 3 },
			{ variantId: "UHJvZHVjdFZhcmlhbnQ6NDM=", quantity: 1 },
		]);
		expect(r.value.fulfillment).toEqual({
			methodId: "method_1",
			destinations: [],
			selectedDestinationId: "dest_1",
			selectedOptionId: "U2hpcHBpbmdNZXRob2Q6MQ==",
		});
		expect(r.value.codes).toEqual(["JARO10", "LETO"]);
		expect(r.value.billingAddress).toMatchObject({ city: "Brno", country: "CZ" });
	});

	it("ignores line ids on create and extension members that were not negotiated", () => {
		const r = parseCheckoutBody(
			version,
			{
				line_items: [{ id: "x", item: { id: "v" }, quantity: 1 }],
				fulfillment: { methods: "nope" },
				discounts: "nope",
			},
			"create",
			{ fulfillment: false, discount: false },
		);
		expect(r).toEqual({ ok: true, value: { lines: [{ variantId: "v", quantity: 1 }] } });
	});

	it.each([
		[{}, "$.line_items"],
		[{ line_items: [] }, "$.line_items"],
		[{ line_items: [{ item: {}, quantity: 1 }] }, "$.line_items[0].item.id"],
		[{ line_items: [{ item: { id: "v" }, quantity: 0 }] }, "$.line_items[0].quantity"],
		[{ line_items: [{ item: { id: "v" }, quantity: 1.5 }] }, "$.line_items[0].quantity"],
		[{ line_items: [{ item: { id: "v" }, quantity: 1 }], buyer: { email: "not-an-email" } }, "$.buyer.email"],
		[
			{ line_items: [{ item: { id: "v" }, quantity: 1 }], discounts: { codes: [""] } },
			"$.discounts.codes[0]",
		],
		[
			{ line_items: [{ item: { id: "v" }, quantity: 1 }], fulfillment: { methods: [{ type: "pickup" }] } },
			"$.fulfillment.methods[0].type",
		],
		[
			{ line_items: [{ item: { id: "v" }, quantity: 1 }], fulfillment: { methods: [{}, {}] } },
			"$.fulfillment.methods",
		],
		[
			{
				line_items: [{ item: { id: "v" }, quantity: 1 }],
				fulfillment: { methods: [{ type: "shipping", destinations: [{ id: "d", postal_code: "1" }] }] },
			},
			"$.fulfillment.methods[0].destinations[0].street_address",
		],
		[
			{
				line_items: [{ item: { id: "v" }, quantity: 1 }],
				fulfillment: { methods: [{ type: "shipping", groups: [{ selected_option_id: 7 }] }] },
			},
			"$.fulfillment.methods[0].groups[0].selected_option_id",
		],
	])("rejects %j at %s", (body, path) => {
		const r = parseCheckoutBody(version, body, "create", ACTIVE);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.path).toBe(path);
	});
});

describe("release-specific destination rules", () => {
	const line = { line_items: [{ item: { id: "v" }, quantity: 1 }] };
	const dest = { street_address: "a", address_locality: "b", postal_code: "c", address_country: "CZ" };

	it("2026-08-25 rejects non-shipping destination types", () => {
		const r = parseCheckoutBody(
			"2026-08-25",
			{
				...line,
				fulfillment: {
					methods: [{ type: "shipping", destinations: [{ ...dest, type: "business_location" }] }],
				},
			},
			"create",
			ACTIVE,
		);
		expect(r).toMatchObject({ ok: false, path: "$.fulfillment.methods[0].destinations[0].type" });
	});

	it("2026-04-08 rejects retail locations", () => {
		const r = parseCheckoutBody(
			"2026-04-08",
			{
				...line,
				fulfillment: { methods: [{ type: "shipping", destinations: [{ id: "store", name: "Shop" }] }] },
			},
			"create",
			ACTIVE,
		);
		expect(r).toMatchObject({ ok: false, path: "$.fulfillment.methods[0].destinations[0]" });
	});

	it("assigns ids to destinations sent without one", () => {
		const r = parseCheckoutBody(
			"2026-08-25",
			{ ...line, fulfillment: { methods: [{ destinations: [dest] }] } },
			"create",
			ACTIVE,
		);
		expect(r.ok && r.value.fulfillment?.destinations[0]?.id).toBe("dest_1");
	});
});

describe("parseCompleteBody", () => {
	const instrument = {
		id: "instr_1",
		handler_id: "mock_payment_handler",
		type: "card",
		display: { brand: "Visa", last_digits: "1111" },
		credential: { type: "token", token: "success_token" },
		billing_address: {
			street_address: "123 Main St",
			address_locality: "Anytown",
			address_region: "CA",
			address_country: "US",
			postal_code: "12345",
		},
	};

	it("parses the conformance payment payload", () => {
		expect(parseCompleteBody({ payment: { instruments: [instrument] }, risk_signals: {} })).toEqual({
			ok: true,
			value: {
				id: "instr_1",
				handlerId: "mock_payment_handler",
				type: "card",
				credential: { type: "token", token: "success_token" },
				billingAddress: {
					streetAddress1: "123 Main St",
					city: "Anytown",
					countryArea: "CA",
					postalCode: "12345",
					country: "US",
				},
			},
		});
	});

	it("picks the selected instrument", () => {
		const second = { ...instrument, id: "instr_2", selected: true, billing_address: undefined };
		const r = parseCompleteBody({ payment: { instruments: [instrument, second] } });
		expect(r.ok && r.value.id).toBe("instr_2");
	});

	it.each([
		[{}, "$.payment"],
		[{ payment: { instruments: [] } }, "$.payment.instruments"],
		[
			{ payment: { instruments: [{ ...instrument, credential: undefined }] } },
			"$.payment.instruments[0].credential",
		],
		[
			{ payment: { instruments: [{ ...instrument, credential: { type: "token" } }] } },
			"$.payment.instruments[0].credential.token",
		],
		[
			{ payment: { instruments: [{ ...instrument, handler_id: "" }] } },
			"$.payment.instruments[0].handler_id",
		],
	])("rejects %j at %s", (body, path) => {
		const r = parseCompleteBody(body);
		expect(r).toMatchObject({ ok: false, path });
	});
});

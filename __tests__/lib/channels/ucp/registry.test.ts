import { describe, expect, it } from "vitest";
import {
	ADVERTISED_CAPABILITIES,
	CAPABILITY_DEFS,
	CART,
	CHECKOUT,
	DISCOUNT,
	FULFILLMENT,
	parentsOf,
	profileCapabilities,
} from "@/lib/channels/ucp/registry";
import { UCP_VERSIONS } from "@/lib/channels/ucp/versions";

describe("UCP capability registry", () => {
	it("defines every advertised capability", () => {
		for (const name of ADVERTISED_CAPABILITIES) expect(CAPABILITY_DEFS[name]?.name).toBe(name);
	});

	it("every extension's parents are defined", () => {
		for (const def of Object.values(CAPABILITY_DEFS)) {
			for (const parent of def.extends ?? []) expect(CAPABILITY_DEFS[parent]).toBeDefined();
		}
	});

	it.each(UCP_VERSIONS)("profile entries at %s carry that version and its URLs", (version) => {
		const caps = profileCapabilities(version);
		expect(Object.keys(caps).sort()).toEqual([...ADVERTISED_CAPABILITIES].sort());
		for (const [name, entries] of Object.entries(caps)) {
			expect(entries).toHaveLength(1);
			const entry = entries[0]!;
			expect(entry.version).toBe(version);
			expect(entry.spec).toBe(`https://ucp.dev/${version}/${CAPABILITY_DEFS[name]!.spec[version]}`);
			expect(entry.schema).toMatch(new RegExp(`^https://ucp\\.dev/${version}/schemas/`));
		}
	});

	it("spec pages moved under shopping/ at 2026-08-25", () => {
		expect(profileCapabilities("2026-08-25")[CHECKOUT]![0]!.spec).toBe(
			"https://ucp.dev/2026-08-25/specification/shopping/checkout/",
		);
		expect(profileCapabilities("2026-04-08")[CHECKOUT]![0]!.spec).toBe(
			"https://ucp.dev/2026-04-08/specification/checkout/",
		);
	});

	it("single-parent extends is a string, multi-parent an array", () => {
		const caps = profileCapabilities("2026-08-25");
		expect(caps[FULFILLMENT]![0]!.extends).toBe(CHECKOUT);
		expect(caps[DISCOUNT]![0]!.extends).toEqual([CART, CHECKOUT]);
		expect(caps[CHECKOUT]![0]!.extends).toBeUndefined();
	});

	it("passes per-capability config through", () => {
		const caps = profileCapabilities("2026-08-25", { [CART]: { max_lines: 5 } });
		expect(caps[CART]![0]!.config).toEqual({ max_lines: 5 });
		expect(caps[CHECKOUT]![0]!.config).toBeUndefined();
	});

	it("parentsOf", () => {
		expect(parentsOf(DISCOUNT)).toEqual([CART, CHECKOUT]);
		expect(parentsOf(CHECKOUT)).toEqual([]);
		expect(parentsOf("unknown")).toEqual([]);
	});
});

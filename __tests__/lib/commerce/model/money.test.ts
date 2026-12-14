import { describe, expect, it } from "vitest";
import {
	decimalToMinor,
	getCurrencyDecimals,
	minorToDecimal,
	normalizeCurrency,
	zeroMoney,
} from "@/lib/commerce/model/money";
import { fromMinorUnits, toMinorUnits } from "@/lib/protocols/shared/money";

describe("commerce/model/money", () => {
	it("knows the minor-unit exponent for 2-, 0- and 3-decimal currencies", () => {
		expect(getCurrencyDecimals("CZK")).toBe(2);
		expect(getCurrencyDecimals("jpy")).toBe(0);
		expect(getCurrencyDecimals("KWD")).toBe(3);
	});

	it("converts CZK decimals to haléře", () => {
		expect(decimalToMinor({ amount: 520.0, currency: "czk" })).toEqual({ amount: 52000, currency: "CZK" });
		expect(decimalToMinor({ amount: 19.99, currency: "EUR" })).toEqual({ amount: 1999, currency: "EUR" });
	});

	it("leaves zero-decimal JPY amounts unscaled", () => {
		expect(decimalToMinor({ amount: 1000, currency: "JPY" })).toEqual({ amount: 1000, currency: "JPY" });
		expect(minorToDecimal({ amount: 1000, currency: "JPY" })).toEqual({ amount: 1000, currency: "JPY" });
	});

	it("scales three-decimal KWD by 1000", () => {
		expect(decimalToMinor({ amount: 1.234, currency: "KWD" })).toEqual({ amount: 1234, currency: "KWD" });
		expect(minorToDecimal({ amount: 1234, currency: "KWD" })).toEqual({ amount: 1.234, currency: "KWD" });
	});

	it("round-trips and normalizes", () => {
		expect(minorToDecimal(decimalToMinor({ amount: 12.34, currency: "USD" }))).toEqual({
			amount: 12.34,
			currency: "USD",
		});
		expect(normalizeCurrency("eur")).toBe("EUR");
		expect(zeroMoney("czk")).toEqual({ amount: 0, currency: "CZK" });
	});

	it("keeps the deprecated protocol helpers as exact aliases", () => {
		for (const money of [
			{ amount: 520, currency: "CZK" },
			{ amount: 1000, currency: "JPY" },
			{ amount: 1.234, currency: "KWD" },
		]) {
			expect(toMinorUnits(money)).toEqual(decimalToMinor(money));
			expect(fromMinorUnits(toMinorUnits(money))).toEqual(minorToDecimal(decimalToMinor(money)));
		}
	});
});

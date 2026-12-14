/**
 * Canonical money: integer minor units plus an ISO 4217 code.
 *
 * Every amount in `src/lib/commerce/model/**` is in minor units. Decimal
 * amounts (Saleor's wire format) never travel past `commerce/saleor/map-*.ts`.
 *
 * @example
 * decimalToMinor({ amount: 520.0, currency: "CZK" }) // → { amount: 52000, currency: "CZK" }
 * decimalToMinor({ amount: 1000, currency: "JPY" })  // → { amount: 1000, currency: "JPY" }
 * decimalToMinor({ amount: 1.234, currency: "KWD" }) // → { amount: 1234, currency: "KWD" }
 */

/** Amount in minor units (e.g. haléře, cents) with an uppercase ISO 4217 code. */
export interface Money {
	amount: number;
	currency: string;
}

/** A decimal amount as Saleor returns it. Only `commerce/saleor/**` should produce these. */
export interface DecimalMoney {
	amount: number;
	currency: string;
}

/** Currencies with no minor unit. Default is 2 decimal places. */
const ZERO_DECIMAL_CURRENCIES = new Set([
	"BIF",
	"CLP",
	"DJF",
	"GNF",
	"ISK",
	"JPY",
	"KMF",
	"KRW",
	"MGA",
	"PYG",
	"RWF",
	"UGX",
	"VND",
	"VUV",
	"XAF",
	"XOF",
	"XPF",
]);

const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

/** Number of decimal places (minor-unit exponent) for a currency. */
export function getCurrencyDecimals(currency: string): number {
	const upper = currency.toUpperCase();
	if (ZERO_DECIMAL_CURRENCIES.has(upper)) return 0;
	if (THREE_DECIMAL_CURRENCIES.has(upper)) return 3;
	return 2;
}

/** Canonical (uppercase) ISO 4217 code, so `Set.has` and equality checks stay safe. */
export function normalizeCurrency(currency: string): string {
	return currency.toUpperCase();
}

/** Decimal amount → minor units. Rounds half away from zero at the currency's exponent. */
export function decimalToMinor(money: DecimalMoney): Money {
	const factor = Math.pow(10, getCurrencyDecimals(money.currency));
	return {
		amount: Math.round(money.amount * factor),
		currency: normalizeCurrency(money.currency),
	};
}

/** Minor units → decimal amount (for Saleor inputs and PSP calls that take decimals). */
export function minorToDecimal(money: Money): DecimalMoney {
	const factor = Math.pow(10, getCurrencyDecimals(money.currency));
	return {
		amount: money.amount / factor,
		currency: money.currency,
	};
}

/** Zero in the given currency. */
export function zeroMoney(currency: string): Money {
	return { amount: 0, currency: normalizeCurrency(currency) };
}

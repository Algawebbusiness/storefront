/**
 * Currency minor units conversion for ACP/UCP protocols.
 *
 * @deprecated The implementation moved to `@/lib/commerce/model/money`
 * (`decimalToMinor` / `minorToDecimal`). These names stay as aliases until the
 * channel-core step 7 removes the old protocol paths.
 *
 * @example
 * toMinorUnits({ amount: 520.00, currency: "CZK" })  // → { amount: 52000, currency: "CZK" }
 * toMinorUnits({ amount: 1000, currency: "JPY" })     // → { amount: 1000, currency: "JPY" }
 * fromMinorUnits({ amount: 52000, currency: "CZK" })  // → { amount: 520.00, currency: "CZK" }
 */

import { decimalToMinor, minorToDecimal } from "@/lib/commerce/model/money";
import type { ProtocolMoney, SaleorMoney } from "./types";

export { getCurrencyDecimals, normalizeCurrency } from "@/lib/commerce/model/money";

/** Convert Saleor decimal amount to protocol minor units */
export function toMinorUnits(saleorMoney: SaleorMoney): ProtocolMoney {
	return decimalToMinor(saleorMoney);
}

/** Convert protocol minor units back to Saleor decimal amount */
export function fromMinorUnits(protocolMoney: ProtocolMoney): SaleorMoney {
	return minorToDecimal(protocolMoney);
}

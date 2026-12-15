/**
 * Saleor global ids: base64 of `<Type>:<pk>` (e.g. `UHJvZHVjdDox` is
 * `Product:1`).
 *
 * Saleor fails a whole request when an `ids` argument holds anything that is
 * not a global id ("Invalid ID specified"), and decodes ids leniently
 * (adversarial review H1: several spellings load the same object). Parsing
 * here lets a caller route each identifier to the right query, keep foreign
 * strings away from Saleor, and key results on one canonical spelling.
 */
export interface SaleorGlobalId {
	type: string;
	/** The canonical (padded base64) spelling. */
	id: string;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DECODED = /^([A-Za-z]+):([A-Za-z0-9_-]+)$/;

/** The type and canonical spelling of a Saleor global id, or `null` for anything else. */
export function parseSaleorGlobalId(raw: string): SaleorGlobalId | null {
	if (raw.length > 256 || !BASE64.test(raw)) return null;
	let decoded: string;
	try {
		decoded = atob(raw);
	} catch {
		return null;
	}
	const match = DECODED.exec(decoded);
	if (!match) return null;
	return { type: match[1]!, id: btoa(decoded) };
}

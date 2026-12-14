/**
 * Machine-readable merchant policies attached to a checkout or product
 * (return window, shipping promise). Free-form prose belongs in `Link`.
 */
export type Policy =
	| { kind: "returns"; windowDays: number; fee?: "free" | "paid"; url?: string }
	| { kind: "shipping"; minDays?: number; maxDays?: number; regions?: string[]; url?: string }
	| { kind: "disclosure"; type: string; text: string };

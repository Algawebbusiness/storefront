/**
 * Per-agent rate limits and spending caps (Phase B5), backed by the durable
 * store (`@/lib/store`) so counters hold across instances and cold starts.
 *
 *   - requests_per_minute  → fixed-window counter (`INCR` + `EXPIRE`)
 *   - sessions_per_day     → per-day set of session IDs (`SADD`/`SCARD`)
 *   - per_day/per_month spend → cumulative counters, incremented by
 *     `recordSpend()` after a successful charge and read here for the cap check
 *
 * The check returns a discriminated union so the route can early-return 429
 * with a Retry-After header. `null` limit values mean "unlimited".
 *
 * NOTE: `per_session_cents` caps a single completion's amount (one checkout =
 * one session), not cumulative spend across sessions. The spend check in
 * `checkLimits` is a non-atomic early read; money paths enforce the caps with
 * the atomic `reserveSpend` below (SEC-06).
 */

import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";
import { getStore, _resetStore } from "@/lib/store";

export type LimitCheckResult = { allowed: true } | { allowed: false; reason: string; retry_after_s?: number };

const PER_MINUTE_WINDOW_S = 60;
const DAY_TTL_S = 90_000; // ~25h, so a per-day key lives just past midnight
const SPEND_DAY_TTL_S = 2 * 24 * 60 * 60;
const SPEND_MONTH_TTL_S = 32 * 24 * 60 * 60;

export async function checkLimits(
	agent: AgentIdentity,
	requestedAmountCents?: number | null,
	sessionId?: string | null,
): Promise<LimitCheckResult> {
	// 1. requests_per_minute
	const rpmCheck = await checkRequestsPerMinute(agent.id, agent.rate_limit.requests_per_minute);
	if (!rpmCheck.allowed) return rpmCheck;

	// 2. sessions_per_day
	if (sessionId) {
		const sessionCheck = await checkSessionsPerDay(agent.id, sessionId, agent.rate_limit.sessions_per_day);
		if (!sessionCheck.allowed) return sessionCheck;
	}

	// 3. spending caps — only when an amount is supplied
	if (typeof requestedAmountCents === "number" && requestedAmountCents > 0) {
		const sessionCap = agent.spending_limit.per_session_cents;
		if (sessionCap !== null && requestedAmountCents > sessionCap) {
			return {
				allowed: false,
				reason: `Cart total ${requestedAmountCents}¢ exceeds per-session cap ${sessionCap}¢`,
			};
		}

		const dayCap = agent.spending_limit.per_day_cents;
		const monthCap = agent.spending_limit.per_month_cents;
		if (dayCap !== null || monthCap !== null) {
			const aggregates = await fetchSpentAggregates(agent.id);
			if (dayCap !== null && aggregates.spent_today_cents + requestedAmountCents > dayCap) {
				return {
					allowed: false,
					reason: `Day spending cap exceeded (${aggregates.spent_today_cents}¢ + ${requestedAmountCents}¢ > ${dayCap}¢)`,
				};
			}
			if (monthCap !== null && aggregates.spent_this_month_cents + requestedAmountCents > monthCap) {
				return {
					allowed: false,
					reason: `Month spending cap exceeded (${aggregates.spent_this_month_cents}¢ + ${requestedAmountCents}¢ > ${monthCap}¢)`,
				};
			}
		}
	}

	return { allowed: true };
}

/**
 * Record a committed charge against the agent's day + month spend counters.
 * Call AFTER a successful checkout completion so caps reflect real spend.
 *
 * Money paths use `reserveSpend` instead (atomic check-and-count before the
 * charge); this remains for callers that only need to account after the fact.
 */
export async function recordSpend(agentId: string, amountCents: number): Promise<void> {
	if (!(amountCents > 0)) return;
	const store = getStore();
	const dayKey = `spend:day:${agentId}:${utcDayKey()}`;
	const monthKey = `spend:month:${agentId}:${utcMonthKey()}`;
	await store.incrby(dayKey, amountCents);
	await store.expire(dayKey, SPEND_DAY_TTL_S);
	await store.incrby(monthKey, amountCents);
	await store.expire(monthKey, SPEND_MONTH_TTL_S);
}

/** A spend amount counted against the caps before the charge runs. */
export interface SpendReservation {
	amountCents: number;
	/** Keys captured at reserve time so a release across midnight hits the same buckets. */
	dayKey: string;
	monthKey: string;
}

export type SpendReservationResult =
	{ allowed: true; reservation: SpendReservation | null } | { allowed: false; reason: string };

/**
 * Atomically count `amountCents` against the agent's day + month caps
 * (code review SEC-06, CWE-367).
 *
 * `checkLimits` + `recordSpend` read the counters, charge, and only then add
 * the amount, so N concurrent completions of different checkouts all saw the
 * same "spent so far" and all passed. Here the amount is added FIRST with the
 * store's atomic `incrby`; the value that comes back already includes every
 * concurrent reservation, so at most the requests that fit under the cap
 * succeed. A request that overshoots takes its own amount back out.
 *
 * Under contention this errs on the safe side: a request that is being rolled
 * back can briefly make a concurrent one see a higher total and be refused.
 *
 * Release the reservation (`releaseSpend`) when the charge definitely did not
 * happen; keep it when it did (or when the outcome is unknown).
 */
export async function reserveSpend(
	agent: AgentIdentity,
	amountCents: number,
): Promise<SpendReservationResult> {
	if (!Number.isFinite(amountCents) || amountCents < 0) {
		return { allowed: false, reason: "Invalid amount" };
	}
	if (amountCents === 0) return { allowed: true, reservation: null };

	const overSession = exceedsSessionCap(agent, amountCents);
	if (overSession) return { allowed: false, reason: overSession };

	const store = getStore();
	const reservation: SpendReservation = {
		amountCents,
		dayKey: `spend:day:${agent.id}:${utcDayKey()}`,
		monthKey: `spend:month:${agent.id}:${utcMonthKey()}`,
	};

	const day = await store.incrby(reservation.dayKey, amountCents);
	await store.expire(reservation.dayKey, SPEND_DAY_TTL_S);
	const month = await store.incrby(reservation.monthKey, amountCents);
	await store.expire(reservation.monthKey, SPEND_MONTH_TTL_S);

	const dayCap = agent.spending_limit.per_day_cents;
	const monthCap = agent.spending_limit.per_month_cents;
	let reason: string | null = null;
	if (dayCap !== null && day > dayCap) {
		reason = `Day spending cap exceeded (${day - amountCents}¢ + ${amountCents}¢ > ${dayCap}¢)`;
	} else if (monthCap !== null && month > monthCap) {
		reason = `Month spending cap exceeded (${month - amountCents}¢ + ${amountCents}¢ > ${monthCap}¢)`;
	}
	if (reason) {
		await releaseSpend(reservation);
		return { allowed: false, reason };
	}
	return { allowed: true, reservation };
}

/**
 * The fixed per-completion cap, checked on its own so a cart that can never be
 * paid is refused before anything else happens (e.g. before the merchant is
 * asked to approve it). Returns the refusal reason, or null when it fits.
 */
export function exceedsSessionCap(agent: AgentIdentity, amountCents: number): string | null {
	const sessionCap = agent.spending_limit.per_session_cents;
	if (sessionCap !== null && amountCents > sessionCap) {
		return `Cart total ${amountCents}¢ exceeds per-session cap ${sessionCap}¢`;
	}
	return null;
}

/** Undo a reservation whose charge did not happen. */
export async function releaseSpend(reservation: SpendReservation | null): Promise<void> {
	if (!reservation) return;
	const store = getStore();
	await store.incrby(reservation.dayKey, -reservation.amountCents);
	await store.incrby(reservation.monthKey, -reservation.amountCents);
}

// ─────────────────────────── windows ────────────────────────────────────────

async function checkRequestsPerMinute(agentId: string, capPerMinute: number): Promise<LimitCheckResult> {
	if (capPerMinute <= 0) return { allowed: true };
	const store = getStore();
	const nowS = Math.floor(Date.now() / 1000);
	const minute = Math.floor(nowS / 60);
	const key = `rl:rpm:${agentId}:${minute}`;
	const count = await store.incr(key);
	if (count === 1) await store.expire(key, PER_MINUTE_WINDOW_S);
	if (count > capPerMinute) {
		return {
			allowed: false,
			reason: `Rate limit exceeded: ${capPerMinute} req/min`,
			retry_after_s: Math.max(1, PER_MINUTE_WINDOW_S - (nowS % 60)),
		};
	}
	return { allowed: true };
}

async function checkSessionsPerDay(
	agentId: string,
	sessionId: string,
	capPerDay: number,
): Promise<LimitCheckResult> {
	if (capPerDay <= 0) return { allowed: true };
	const store = getStore();
	const key = `rl:sess:${agentId}:${utcDayKey()}`;
	if (await store.sismember(key, sessionId)) return { allowed: true };
	const size = await store.scard(key);
	if (size + 1 > capPerDay) {
		return {
			allowed: false,
			reason: `Sessions/day cap exceeded: ${capPerDay}`,
			retry_after_s: secondsToTomorrow(),
		};
	}
	await store.sadd(key, sessionId);
	await store.expire(key, DAY_TTL_S);
	return { allowed: true };
}

// ─────────────────────────── spend read ─────────────────────────────────────

interface SpentAggregates {
	spent_today_cents: number;
	spent_this_month_cents: number;
}

async function fetchSpentAggregates(agentId: string): Promise<SpentAggregates> {
	const store = getStore();
	const [day, month] = await Promise.all([
		store.get(`spend:day:${agentId}:${utcDayKey()}`),
		store.get(`spend:month:${agentId}:${utcMonthKey()}`),
	]);
	return {
		spent_today_cents: Number(day) || 0,
		spent_this_month_cents: Number(month) || 0,
	};
}

// ─────────────────────────── time helpers ───────────────────────────────────

function utcDayKey(): string {
	return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}
function utcMonthKey(): string {
	return new Date().toISOString().slice(0, 7); // YYYY-MM
}
function secondsToTomorrow(): number {
	const d = new Date();
	d.setUTCHours(24, 0, 0, 0);
	return Math.max(1, Math.ceil((d.getTime() - Date.now()) / 1000));
}

// ─────────────────────────── test helper ────────────────────────────────────

/** Drop durable counters so tests get a clean slate (resets the store singleton). */
export function _resetLimitBuckets(): void {
	_resetStore();
}

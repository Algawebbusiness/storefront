/**
 * Run work after the response is sent without losing it on serverless
 * runtimes: Next.js `after()` keeps the invocation alive (Cloudflare
 * `waitUntil` under OpenNext). Outside a request scope (tests, scripts)
 * `after()` throws, and the task simply runs detached.
 *
 * The task must not throw; errors are logged, never surfaced to the caller.
 */
import { after } from "next/server";

export function runAfterResponse(label: string, task: () => Promise<unknown>): void {
	const guarded = async () => {
		try {
			await task();
		} catch (error) {
			console.error(`[after-response] ${label} failed`, error);
		}
	};
	try {
		after(guarded);
	} catch {
		void guarded();
	}
}

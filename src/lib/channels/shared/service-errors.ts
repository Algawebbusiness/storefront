/**
 * Translate commerce service errors into the `{ error: { code, message } }`
 * body + HTTP status the UCP/ACP REST adapters have always answered with.
 */
import type { CommerceError } from "@/lib/commerce/model/error";

export interface LegacyServiceError {
	status: 400 | 404 | 409 | 500;
	code: "bad_request" | "not_found" | "conflict" | "server_error";
	message: string;
}

/** `notFoundMessage` is the adapter's own 404 text ("Cart not found", …). */
export function legacyServiceError(error: CommerceError, notFoundMessage: string): LegacyServiceError {
	switch (error.kind) {
		case "upstream":
			return { status: 500, code: "server_error", message: error.message };
		case "invalid_input":
			return { status: 400, code: "bad_request", message: error.reason };
		case "not_found":
			return { status: 404, code: "not_found", message: notFoundMessage };
		case "conflict":
			return { status: 409, code: "conflict", message: error.reason };
		default:
			return { status: 500, code: "server_error", message: "Unexpected commerce error" };
	}
}

/** The JSON body for a `LegacyServiceError`. */
export function legacyErrorBody(error: LegacyServiceError): { error: { code: string; message: string } } {
	return { error: { code: error.code, message: error.message } };
}

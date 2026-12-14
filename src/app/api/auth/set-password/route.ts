import { NextRequest, NextResponse } from "next/server";
import { executeRawGraphQL, asValidationError, getUserMessage } from "@/lib/graphql";
import { clientIp, rateLimit } from "@/lib/rate-limit";

const SET_PASSWORD_MUTATION = `
  mutation SetPassword($email: String!, $token: String!, $password: String!) {
    setPassword(email: $email, token: $token, password: $password) {
      token
      refreshToken
      errors {
        field
        message
        code
      }
    }
  }
`;

interface SetPasswordRequest {
	email: string;
	token: string;
	password: string;
}

interface SetPasswordResult {
	setPassword?: {
		token?: string;
		refreshToken?: string;
		errors?: Array<{ field?: string | null; message: string; code?: string | null }>;
	};
}

export async function POST(request: NextRequest) {
	let body: SetPasswordRequest;
	try {
		body = (await request.json()) as SetPasswordRequest;
	} catch {
		return NextResponse.json(
			{ errors: [{ message: "Invalid request body", code: "INVALID" }] },
			{ status: 400 },
		);
	}
	const { email, token, password } = body;

	if (
		typeof email !== "string" ||
		!email ||
		typeof token !== "string" ||
		!token ||
		typeof password !== "string" ||
		!password
	) {
		return NextResponse.json(
			{ errors: [{ message: "Email, token, and password are required", code: "REQUIRED" }] },
			{ status: 400 },
		);
	}

	if (password.length < 8) {
		return NextResponse.json(
			{ errors: [{ message: "Password must be at least 8 characters", code: "PASSWORD_TOO_SHORT" }] },
			{ status: 400 },
		);
	}

	// SEC-14: throttle reset-token guessing (CWE-307) per e-mail and per IP.
	const ip = clientIp(request);
	// Per IP only: Saleor reset tokens are not guessable, and a per-e-mail
	// bucket would let anyone lock a victim out of their own reset with a few
	// junk requests (adversarial review M7).
	const ipLimit = await rateLimit(`setpw:ip:${ip}`, 30, 900); // 30 / 15 min per IP
	if (!ipLimit.allowed) {
		const retry = ipLimit.retryAfterSeconds;
		return NextResponse.json(
			{ errors: [{ message: "Too many attempts. Please try again later.", code: "RATE_LIMITED" }] },
			{ status: 429, headers: { "Retry-After": String(retry) } },
		);
	}

	const result = await executeRawGraphQL<SetPasswordResult>({
		query: SET_PASSWORD_MUTATION,
		variables: { email, token, password },
	});

	// Network or GraphQL error
	if (!result.ok) {
		console.error("Set password error:", result.error.type);
		return NextResponse.json(
			{ errors: [{ message: getUserMessage(result.error), code: result.error.type.toUpperCase() }] },
			{ status: result.error.type === "network" ? 503 : 400 },
		);
	}

	const setPassword = result.data.setPassword;

	// Saleor validation errors
	if (setPassword?.errors?.length) {
		console.error("Set password validation errors");
		const validationResult = asValidationError(setPassword.errors);
		return NextResponse.json({ errors: validationResult.error.validationErrors }, { status: 400 });
	}

	if (setPassword?.token) {
		// SEC-14: the password is set; the customer signs in through the normal
		// login flow (the UI redirects to /login). We deliberately do NOT set
		// ad-hoc "token"/"refreshToken" cookies (they did not match the encoded
		// cookie names used by src/lib/auth and outlived sign-out) and never echo
		// the Saleor JWT in the response body.
		return NextResponse.json({ success: true, message: "Password updated successfully" });
	}

	return NextResponse.json(
		{ errors: [{ message: "Failed to set password", code: "UNKNOWN" }] },
		{ status: 500 },
	);
}

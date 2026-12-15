import { NextRequest, NextResponse } from "next/server";
import { executeRawGraphQL, asValidationError, getUserMessage } from "@/lib/graphql";
import { isValidChannelSlug, resolveAuthRedirectUrl } from "@/lib/auth/redirect-url";
import { clientIp, rateLimit } from "@/lib/rate-limit";

const REGISTER_MUTATION = `
  mutation AccountRegister($input: AccountRegisterInput!) {
    accountRegister(input: $input) {
      user {
        id
        email
      }
      errors {
        field
        message
        code
      }
    }
  }
`;

interface RegisterRequest {
	email: string;
	password: string;
	firstName?: string;
	lastName?: string;
	channel: string;
	redirectUrl: string;
}

interface AccountRegisterResult {
	accountRegister?: {
		user?: { id: string; email: string };
		errors?: Array<{ field?: string | null; message: string; code?: string | null }>;
	};
}

export async function POST(request: NextRequest) {
	let body: RegisterRequest;
	try {
		body = (await request.json()) as RegisterRequest;
	} catch {
		return NextResponse.json(
			{ errors: [{ message: "Invalid request body", code: "INVALID" }] },
			{ status: 400 },
		);
	}
	const { email, password, firstName, lastName, channel } = body;

	if (typeof email !== "string" || !email || typeof password !== "string" || !password) {
		return NextResponse.json(
			{ errors: [{ message: "Email and password are required", code: "REQUIRED" }] },
			{ status: 400 },
		);
	}
	if (!isValidChannelSlug(channel)) {
		return NextResponse.json({ errors: [{ message: "Invalid channel", code: "INVALID" }] }, { status: 400 });
	}

	// SEC-14: throttle account creation + verification e-mails (CWE-307/799).
	// Keyed on IP and on the target e-mail regardless of whether it exists.
	const ip = clientIp(request);
	const [ipLimit, emailLimit] = await Promise.all([
		rateLimit(`register:ip:${ip}`, 10, 3600), // 10 / hour per IP
		rateLimit(`register:email:${email.toLowerCase()}`, 5, 3600), // 5 / hour per e-mail
	]);
	if (!ipLimit.allowed || !emailLimit.allowed) {
		return tooMany(
			Math.max(ipLimit.retryAfterSeconds, emailLimit.retryAfterSeconds),
			"Too many sign-up attempts. Please try again later.",
		);
	}

	// SEC-14: the confirmation link may only point back at this storefront.
	const redirectUrl = resolveAuthRedirectUrl(body.redirectUrl, channel, "/login");

	const result = await executeRawGraphQL<AccountRegisterResult>({
		query: REGISTER_MUTATION,
		variables: {
			input: {
				email,
				password,
				firstName: firstName || "",
				lastName: lastName || "",
				channel,
				redirectUrl,
			},
		},
	});

	// Network or GraphQL error
	if (!result.ok) {
		console.error("Registration error:", result.error.type);
		return NextResponse.json(
			{ errors: [{ message: getUserMessage(result.error), code: result.error.type.toUpperCase() }] },
			{ status: result.error.type === "network" ? 503 : 400 },
		);
	}

	const accountRegister = result.data.accountRegister;

	// Saleor validation errors
	if (accountRegister?.errors?.length) {
		const validationResult = asValidationError(accountRegister.errors);
		return NextResponse.json({ errors: validationResult.error.validationErrors }, { status: 400 });
	}

	// Success
	return NextResponse.json({
		user: accountRegister?.user,
		message: "Account created successfully. Please check your email to verify your account.",
	});
}

function tooMany(retryAfterSeconds: number, message: string) {
	return NextResponse.json(
		{ errors: [{ message, code: "RATE_LIMITED" }] },
		{ status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
	);
}

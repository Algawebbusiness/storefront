import { type ReactNode, Suspense } from "react";
import { cookies } from "next/headers";
import { AuthProvider } from "@/lib/auth";
import { hasSaleorAuthCookie } from "@/lib/auth/session-cookies";
import { LoginForm } from "@/ui/components/login-form";
import { AccountNav } from "@/ui/components/account/account-nav";
import { AccountSkeleton } from "@/ui/components/account/account-skeleton";
import { AccountProvider } from "@/ui/components/account/account-context";
import { getCurrentUser } from "./get-current-user";

export const metadata = {
	title: "My Account",
};

export default function AccountLayout({ children }: { children: ReactNode }) {
	return (
		<Suspense fallback={<AccountSkeleton />}>
			<AccountShell>{children}</AccountShell>
		</Suspense>
	);
}

async function AccountShell({ children }: { children: ReactNode }) {
	let hasSession = false;
	try {
		const cookieStore = await cookies();
		hasSession = hasSaleorAuthCookie(cookieStore.getAll());
	} catch {
		// Static generation
	}

	const user = hasSession ? await getCurrentUser() : null;

	if (!user) {
		// QUAL-01: LoginMode uses useSaleorAuthContext(), which needs the provider
		// (as on /login); without it /account crashed for signed-out visitors.
		return (
			<AuthProvider>
				<LoginForm />
			</AuthProvider>
		);
	}

	return (
		<AccountProvider user={user}>
			<div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
				<div className="flex flex-col gap-8 md:flex-row">
					<aside className="shrink-0 md:min-h-[60vh] md:w-52">
						<AccountNav />
					</aside>
					<div className="min-w-0 flex-1">{children}</div>
				</div>
			</div>
		</AccountProvider>
	);
}

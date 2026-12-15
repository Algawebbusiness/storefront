"use client";
import { ErrorBoundary } from "react-error-boundary";
import { type Client, Provider as UrqlProvider, cacheExchange, createClient, fetchExchange } from "urql";

import { useAuthChange, useSaleorAuthContext } from "@saleor/auth-sdk/react";
import { useState } from "react";

import { RootViews } from "./views/root-views";
import { PageNotFound } from "@/checkout/views/page-not-found";
import { GraphQLMonitor, createMonitoredFetch } from "@/ui/components/dev/graphql-monitor";
import { withRetry } from "@/lib/fetch-retry";
import "./index.css";

export const Root = ({ saleorApiUrl }: { saleorApiUrl: string }) => {
	const saleorAuthClient = useSaleorAuthContext();

	const makeUrqlClient = () => {
		// Build fetch chain: auth -> (monitor with chaos) -> retry -> actual fetch
		// Chaos is inside retry so failures get retried (tests retry behavior)
		const authFetch = (input: RequestInfo | URL, init?: RequestInit) =>
			saleorAuthClient.fetchWithAuth(input as Parameters<typeof fetch>[0], init);

		const monitoredFetch =
			process.env.NODE_ENV === "development" ? createMonitoredFetch(authFetch, "checkout") : authFetch;

		const finalFetch = withRetry(monitoredFetch);

		return createClient({
			url: saleorApiUrl,
			// urql 5 sends short queries as GET by default; Saleor answers GET with
			// its Playground HTML instead of data (checkout then has no countries).
			preferGetMethod: false,
			suspense: true,
			requestPolicy: "cache-first",
			// Type assertion needed due to urql's overloaded fetch type
			fetch: finalFetch as typeof fetch,
			exchanges: [cacheExchange, fetchExchange],
		});
	};

	// Lazy initialiser: build the client once, not on every render (PERF-04).
	const [urqlClient, setUrqlClient] = useState<Client>(() => makeUrqlClient());
	useAuthChange({
		saleorApiUrl,
		onSignedOut: () => setUrqlClient(makeUrqlClient()),
		onSignedIn: () => setUrqlClient(makeUrqlClient()),
	});

	return (
		<UrqlProvider value={urqlClient}>
			<ErrorBoundary FallbackComponent={PageNotFound}>
				<RootViews />
			</ErrorBoundary>
			{process.env.NODE_ENV === "development" && <GraphQLMonitor />}
		</UrqlProvider>
	);
};

import Link from "next/link";
import { cacheLife, cacheTag } from "next/cache";
import { NavLink } from "./nav-link";
import { executePublicGraphQL } from "@/lib/graphql";
import { MenuGetBySlugDocument } from "@/gql/graphql";
import { siteConfig } from "@/lib/site/config";

/**
 * Header navigation. What it contains comes from the site layer
 * (`header.nav` in src/site/config.ts): the leading "All" link, the Saleor
 * menu (slug, default "navbar") and static items rendered after it.
 */
export const NavLinks = async ({ channel }: { channel: string }) => {
	"use cache";
	cacheLife("hours"); // 1 hour cache - navigation rarely changes
	cacheTag("navigation");

	const { allProductsLink, allProductsLabel, saleorMenu, items } = siteConfig.header.nav;
	const allLink = allProductsLink ? <NavLink href="/products">{allProductsLabel}</NavLink> : null;
	const staticItems = items.map((item) => (
		<NavLink key={item.href} href={item.href}>
			{item.label}
		</NavLink>
	));

	if (saleorMenu === false) {
		return (
			<>
				{allLink}
				{staticItems}
			</>
		);
	}

	const result = await executePublicGraphQL(MenuGetBySlugDocument, {
		variables: { slug: saleorMenu, channel },
		revalidate: 60 * 60, // 1 hour
	});

	if (!result.ok) {
		// During build, if the API is unreachable, render minimal nav.
		// The page will re-fetch when a user visits.
		console.warn(`[NavLinks] Failed to fetch navigation for ${channel}:`, result.error.message);
		return (
			<>
				{allLink}
				{staticItems}
			</>
		);
	}

	return (
		<>
			{allLink}
			{result.data.menu?.items?.map((item) => {
				if (item.category) {
					return (
						<NavLink key={item.id} href={`/categories/${item.category.slug}`}>
							{item.category.name}
						</NavLink>
					);
				}
				if (item.collection) {
					return (
						<NavLink key={item.id} href={`/collections/${item.collection.slug}`}>
							{item.collection.name}
						</NavLink>
					);
				}
				if (item.page) {
					return (
						<NavLink key={item.id} href={`/pages/${item.page.slug}`}>
							{item.page.title}
						</NavLink>
					);
				}
				if (item.url) {
					return (
						<Link key={item.id} href={item.url} prefetch={false}>
							{item.name}
						</Link>
					);
				}
				return null;
			})}
			{staticItems}
		</>
	);
};

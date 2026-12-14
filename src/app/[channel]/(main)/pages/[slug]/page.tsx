import { cache } from "react";
import { notFound } from "next/navigation";
import { type Metadata } from "next";
import { PageGetBySlugDocument } from "@/gql/graphql";
import { executePublicGraphQL } from "@/lib/graphql";
import { parseEditorJSToHtml } from "@/lib/editorjs";
import { getPageBySlug } from "@/lib/payload/queries";
import { PayloadRichTextRenderer } from "@/ui/components/payload-rich-text";
import { buildPageMetadata } from "@/lib/seo";

/**
 * PERF-05: Payload and Saleor are queried in parallel (CLAUDE.md: never
 * sequentially) and the pair is memoised per request, so generateMetadata
 * and the page share one round-trip. Payload content still wins when both
 * have the slug.
 */
const loadPage = cache(async (slug: string) => {
	const [payloadPage, saleorResult] = await Promise.all([
		getPageBySlug(slug),
		executePublicGraphQL(PageGetBySlugDocument, {
			variables: { slug },
			revalidate: 60,
		}),
	]);
	return { payloadPage, saleorPage: saleorResult.ok ? saleorResult.data.page : null };
});

export const generateMetadata = async (props: { params: Promise<{ slug: string }> }): Promise<Metadata> => {
	const params = await props.params;
	const { payloadPage, saleorPage: page } = await loadPage(params.slug);

	if (payloadPage) {
		return buildPageMetadata({
			title: payloadPage.seoTitle || payloadPage.title,
			description: payloadPage.seoDescription,
		});
	}

	return buildPageMetadata({
		title: page?.seoTitle || page?.title || "Page",
		description: page?.seoDescription || page?.seoTitle || page?.title,
	});
};

export default async function Page(props: { params: Promise<{ slug: string }> }) {
	const params = await props.params;

	const { payloadPage, saleorPage: page } = await loadPage(params.slug);

	// ── Payload CMS content wins ──
	if (payloadPage) {
		return (
			<div className="mx-auto max-w-7xl p-8 pb-16">
				<h1 className="text-3xl font-semibold">{payloadPage.title}</h1>
				<div className="mt-6">
					<PayloadRichTextRenderer content={payloadPage.content} />
				</div>
			</div>
		);
	}

	// ── Fall back to Saleor page ──
	if (!page) {
		notFound();
	}

	const { title, content } = page;
	const contentHtml = parseEditorJSToHtml(content);

	return (
		<div className="mx-auto max-w-7xl p-8 pb-16">
			<h1 className="text-3xl font-semibold">{title}</h1>
			{contentHtml && (
				<div className="prose mt-6">
					{contentHtml.map((html, i) => (
						<div key={i} dangerouslySetInnerHTML={{ __html: html }} />
					))}
				</div>
			)}
		</div>
	);
}

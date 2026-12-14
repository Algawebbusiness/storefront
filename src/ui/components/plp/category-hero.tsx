import Link from "next/link";
import Image from "next/image";
import { ChevronRight } from "lucide-react";
import { WavePattern } from "./wave-pattern";

interface BreadcrumbItem {
	label: string;
	href: string;
}

interface CategoryHeroProps {
	title: string;
	description?: string | null;
	backgroundImage?: string | null;
	breadcrumbs: BreadcrumbItem[];
}

export function CategoryHero({ title, description, backgroundImage, breadcrumbs }: CategoryHeroProps) {
	const hasImage = !!backgroundImage;

	return (
		<section className="relative h-[340px] overflow-hidden border-b border-border">
			{/* Background */}
			<div className="absolute inset-0">
				{hasImage ? (
					<>
						{/* PERF-04: optimised (AVIF/WebP + srcset) and preloaded — this
						    banner is the LCP element of category/collection pages. */}
						<Image src={backgroundImage} alt={title} fill preload sizes="100vw" className="object-cover" />
						<div className="absolute inset-0 bg-linear-to-r from-foreground/70 via-foreground/40 to-transparent" />
					</>
				) : (
					<WavePattern className="h-full w-full" />
				)}
			</div>

			{/* Content - text colors adapt based on background */}
			<div className="relative mx-auto flex h-full max-w-7xl flex-col justify-end px-4 pb-10 sm:px-6 lg:px-8">
				{/* Breadcrumbs */}
				<nav
					className={`mb-4 flex items-center gap-1.5 text-sm ${
						hasImage ? "text-background/70" : "text-muted-foreground"
					}`}
				>
					{breadcrumbs.map((crumb, index) => (
						<span key={crumb.href} className="flex items-center gap-1.5">
							{index > 0 && <ChevronRight className="h-3.5 w-3.5" />}
							{index === breadcrumbs.length - 1 ? (
								<span className={`font-medium ${hasImage ? "text-background" : "text-foreground"}`}>
									{crumb.label}
								</span>
							) : (
								<Link
									href={crumb.href}
									className={`transition-colors ${
										hasImage ? "hover:text-background" : "hover:text-foreground"
									}`}
								>
									{crumb.label}
								</Link>
							)}
						</span>
					))}
				</nav>

				<h1
					className={`text-3xl font-semibold tracking-tight md:text-4xl lg:text-5xl ${
						hasImage ? "text-background" : "text-foreground"
					}`}
				>
					{title}
				</h1>
				{description && (
					<p
						className={`mt-3 max-w-lg text-base md:text-lg ${
							hasImage ? "text-background/80" : "text-muted-foreground"
						}`}
					>
						{description}
					</p>
				)}
			</div>
		</section>
	);
}

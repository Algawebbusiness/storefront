import { forwardRef, type LabelHTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export interface LabelProps extends LabelHTMLAttributes<HTMLLabelElement> {}

/**
 * shadcn/ui Label component.
 * Accessible label for form inputs.
 */
export const Label = forwardRef<HTMLLabelElement, LabelProps>(({ className, ...props }, ref) => {
	return (
		<label
			ref={ref}
			className={cn(
				// `block`: Tailwind v4 `space-y-*` puts the margin on the previous sibling, which
				// has no effect on an inline <label>. py-0.5 keeps the v3 line-box height (24px).
				"block py-0.5 text-sm font-medium",
				"peer-disabled:cursor-not-allowed peer-disabled:opacity-70",
				className,
			)}
			{...props}
		/>
	);
});

Label.displayName = "Label";

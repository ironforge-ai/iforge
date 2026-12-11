import { sectionLabelClasses } from "@iforge/shared/ui";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function SectionLabel({
	children,
	count,
	leading,
	trailing,
	className,
}: {
	children: ReactNode;
	count?: ReactNode;
	leading?: ReactNode;
	/** Pushed to the row's far end — a chip or a control that governs the group. */
	trailing?: ReactNode;
	className?: string;
}) {
	return (
		<div className={cn(sectionLabelClasses.root, className)}>
			{leading ? <span className={sectionLabelClasses.leading}>{leading}</span> : null}
			<span className={sectionLabelClasses.label}>{children}</span>
			{count !== undefined ? <span className={sectionLabelClasses.count}>{count}</span> : null}
			{trailing ? <div className={sectionLabelClasses.trailing}>{trailing}</div> : null}
		</div>
	);
}

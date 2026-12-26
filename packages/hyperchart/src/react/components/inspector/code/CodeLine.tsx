import type { ReactNode, Ref } from "react";

/** One line of code behind its numbers; long lines wrap, so a dialog scrolls only down. */
export function CodeLine({
	numbers,
	sign,
	className = "",
	lineRef,
	children,
	...data
}: {
	/** The line's number in each file shown; undefined where a file lacks the line. */
	numbers: readonly (number | undefined)[];
	/** A mark between the numbers and the code, such as a diff's plus. */
	sign?: string;
	className?: string;
	lineRef?: Ref<HTMLDivElement> | undefined;
	children: ReactNode;
	[data: `data-${string}`]: string | undefined;
}) {
	return (
		<div ref={lineRef} className={`flex scroll-mt-4 pr-3 font-mono ${className}`} {...data}>
			{numbers.map((number, column) => (
				<span
					key={column === 0 ? "first" : "second"}
					className="w-10 shrink-0 select-none pr-2 text-right text-[var(--text-muted)]"
				>
					{number}
				</span>
			))}
			{sign !== undefined && <span className="w-4 shrink-0 select-none text-[var(--text-muted)]">{sign}</span>}
			<span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</span>
		</div>
	);
}

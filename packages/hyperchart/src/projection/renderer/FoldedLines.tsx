import { type ReactNode, useState } from "react";

/** Stands in for unchanged lines until it is clicked. */
export function FoldedLines({ count, children }: { count: number; children: () => ReactNode }) {
	const [open, setOpen] = useState(false);
	return open ? (
		children()
	) : (
		<button
			type="button"
			className="w-full bg-[var(--bg-tertiary)] px-2 py-0.5 text-center text-[10px] text-[var(--hc-blue-text)] hover:underline"
			onClick={() => setOpen(true)}
		>
			{count} unchanged lines
		</button>
	);
}

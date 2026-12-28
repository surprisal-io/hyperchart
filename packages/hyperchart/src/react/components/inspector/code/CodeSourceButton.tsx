import { CodeBracketIcon } from "@heroicons/react/24/outline";
import { type ReactNode, useState } from "react";
import { FullPreDialog } from "../ui/FullPreDialog.js";
import { SourceCodeView } from "./SourceCodeView.js";
import type { CodeSource } from "./state-code.js";

function codeTitle({ path, export: exportName }: CodeSource): string {
	return exportName === undefined ? path : `${path} · ${exportName}`;
}

/** Names a file, and the function called in it, and opens its code. */
export function CodeSourceButton({
	source,
	children,
	renderDialog,
}: {
	source: CodeSource;
	/** What follows the name, such as how the file changed. */
	children?: ReactNode;
	/** Shows something else than the file itself, such as its diff. */
	renderDialog?: (title: string, onClose: () => void) => ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const title = codeTitle(source);
	const close = () => setOpen(false);
	return (
		<>
			<button
				type="button"
				title={`Open ${title}`}
				onClick={() => setOpen(true)}
				className="flex w-full min-w-0 items-center gap-1.5 rounded-lg border border-blue-500/25 bg-blue-500/10 px-2 py-1.5 text-left font-mono text-[10px] text-[var(--hc-blue-text)] hover:bg-blue-500/15"
			>
				<CodeBracketIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
				<span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
					{source.path}
					{source.export !== undefined && <span className="text-[var(--text-primary)]"> · {source.export}</span>}
				</span>
				{children}
			</button>
			{open &&
				(renderDialog?.(title, close) ?? (
					<FullPreDialog title={title} onClose={close} renderContent={() => <SourceCodeView source={source} />}>
						{source.text ?? ""}
					</FullPreDialog>
				))}
		</>
	);
}

export function CodeSourceButtons({ sources }: { sources: readonly CodeSource[] | undefined }) {
	return sources?.map((source) => <CodeSourceButton key={`${source.path}:${source.export}`} source={source} />);
}

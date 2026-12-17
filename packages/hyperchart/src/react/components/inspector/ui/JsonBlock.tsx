import { ExpandablePre } from "./ExpandablePre.js";

export function JsonBlock({ value, previewLines = 12 }: { value: unknown; previewLines?: number }) {
	const serialized = JSON.stringify(value, null, 2) ?? "undefined";
	return (
		<ExpandablePre collapsedLines={previewLines} language="json" wrapLongLines>
			{serialized}
		</ExpandablePre>
	);
}

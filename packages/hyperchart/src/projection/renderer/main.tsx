import { Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App.js";
import type { DrawnCounts } from "./ChartGraph.js";
import { type ChartDiff, diffCharts } from "./chart-diff.js";
import { afterFrames } from "./frames.js";
import {
	type ColorMode,
	type ComparisonMode,
	connectHost,
	type HostConnection,
	type HostEnvironment,
	type HostMessage,
	type InitMessage,
	readEmbeddedDocument,
	readFragment,
} from "./host.js";
import { summaryCounts } from "./summary.js";

/** Tall enough for a chart's graph beside its details, in a host that sizes the frame to its content. */
const CONTENT_HEIGHT_PX = 820;

interface View {
	init: InitMessage;
	charts: ChartDiff[];
	mode: ComparisonMode;
	environment: HostEnvironment;
	progress: number;
	highlight: boolean;
	selectedId: string | null;
}

const darkScheme = window.matchMedia("(prefers-color-scheme: dark)");
const fragment = readFragment(window.location.hash);
const root = createRoot(document.getElementById("root") as HTMLElement);
let host: HostConnection | undefined;
let view: View | undefined;
/** Whether the current document has been drawn, so later paints can be acknowledged at once. */
let drawn = false;

function colorMode(environment: HostEnvironment | undefined): ColorMode {
	return environment?.theme?.colorMode ?? fragment?.colorMode ?? (darkScheme.matches ? "dark" : "light");
}

function openDocument(init: InitMessage): View {
	const comparing = init.mode === "comparison";
	return {
		init,
		charts: diffCharts(comparing ? init.before : undefined, comparing ? init.after : init.extraction, comparing),
		mode: init.comparisonMode ?? "side-by-side",
		environment: init,
		progress: 1,
		highlight: true,
		selectedId: init.focus?.id ?? null,
	};
}

function acknowledge() {
	if (view === undefined || !drawn) {
		return;
	}
	const { generation, paintSize } = view.init;
	host?.post({
		type: "rendered",
		progress: view.progress,
		...(generation !== undefined && { generation }),
		...(paintSize && {
			size: { width: window.innerWidth, height: window.innerHeight },
		}),
	});
}

function acknowledgeNextPaint() {
	afterFrames(2, acknowledge);
}

function onDrawn({ items, changes }: DrawnCounts) {
	drawn = true;
	host?.post({ type: "drawn", items, changes });
	acknowledge();
}

function selectItem(id: string | null) {
	if (view === undefined || view.environment.selectable === false) {
		return;
	}
	update({ selectedId: id });
	host?.post({ type: "select", id });
}

function reportFailure(error: unknown) {
	host?.post({
		type: "error",
		message: error instanceof Error ? error.message : String(error),
	});
}

class FailureBoundary extends Component<{ children: ReactNode }, { message?: string }> {
	override state: { message?: string } = {};

	static getDerivedStateFromError(error: unknown) {
		return { message: error instanceof Error ? error.message : String(error) };
	}

	override componentDidCatch(error: unknown) {
		reportFailure(error);
	}

	override render() {
		return this.state.message === undefined ? (
			this.props.children
		) : (
			<p role="alert">The chart cannot be drawn: {this.state.message}</p>
		);
	}
}

function render() {
	const mode = colorMode(view?.environment);
	document.documentElement.style.colorScheme = mode;
	if (view === undefined) {
		return;
	}
	const { init, charts, environment, highlight, selectedId } = view;
	root.render(
		<FailureBoundary key={init.generation}>
			<App
				charts={charts}
				comparing={init.mode === "comparison"}
				mode={view.mode}
				pane={environment.pane}
				insetTop={environment.theme?.tokens?.["stage-inset-top"]}
				colorMode={mode}
				highlight={highlight}
				selectedId={selectedId}
				onSelect={selectItem}
				onMode={host === undefined ? (next) => update({ mode: next }) : undefined}
				onDrawn={onDrawn}
			/>
		</FailureBoundary>,
	);
}

function update(change: Partial<View>) {
	if (view !== undefined) {
		view = { ...view, ...change };
		render();
	}
}

function open(init: InitMessage) {
	drawn = false;
	try {
		view = openDocument(init);
	} catch (error) {
		reportFailure(error);
		throw error;
	}
	render();
	const { before, after = init.extraction, mode } = init;
	host?.post({
		type: "summary",
		items: summaryCounts(before, after, mode === "comparison"),
	});
	host?.post({ type: "height", px: CONTENT_HEIGHT_PX });
}

function onHostMessage(message: HostMessage) {
	switch (message.type) {
		case "init":
			open(message);
			break;
		case "environment":
			update({ environment: message });
			break;
		case "progress":
			update({
				progress: message.progress,
				highlight: message.highlighting > 0,
			});
			acknowledgeNextPaint();
			break;
		case "select":
			update({ selectedId: message.id });
			break;
	}
}

if (fragment === undefined) {
	const embedded = readEmbeddedDocument(document);
	if (embedded === undefined) {
		root.render(<p>This page draws inside a Projections host.</p>);
	} else {
		open(embedded);
		darkScheme.addEventListener("change", render);
	}
} else {
	host = connectHost(window, fragment, onHostMessage);
	window.addEventListener("resize", acknowledgeNextPaint);
	render();
}

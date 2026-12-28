import { EMBEDDED_DOCUMENT_ID, type HyperchartExtraction } from "../document.js";
import type { SummaryCount } from "./summary.js";

export const PROTOCOL_VERSION = 0;
export const COMPARISON_MODES = ["diff", "side-by-side"] as const;

export type ColorMode = "light" | "dark";
export type ComparisonMode = (typeof COMPARISON_MODES)[number];
export type Pane = "before" | "after";

/** The host's presentation context; an `environment` message replaces the whole of it. */
export interface HostEnvironment {
	theme?: { colorMode?: ColorMode; tokens?: Record<string, string> };
	/** Set while this frame is one side of a comparison the host shows in two frames. */
	pane?: Pane;
	selectable?: boolean;
}

export interface InitMessage extends HostEnvironment {
	type: "init";
	mode: "extraction" | "comparison";
	extraction?: HyperchartExtraction;
	before?: HyperchartExtraction;
	after?: HyperchartExtraction;
	/** Absent in the modes the host drives with `progress`, side by side among them. */
	comparisonMode?: ComparisonMode;
	/** What the view opens on, such as the item an image is drawn of. */
	focus?: { id?: string };
	generation?: number;
	paintSize?: boolean;
}

export type HostMessage =
	| InitMessage
	| ({ type: "environment" } & HostEnvironment)
	| { type: "progress"; progress: number; highlighting: number }
	| { type: "select"; id: string | null };

const HANDLED_TYPES = new Set(["init", "environment", "progress", "select"]);

export interface FrameFragment {
	channel: string;
	/** The host's origin, or `*` for a host without one (a page opened from a file). */
	targetOrigin: string;
	colorMode: ColorMode | undefined;
}

/** Reads the `#channel=…&origin=…&color=…` a Projections host opens the frame with. */
export function readFragment(hash: string): FrameFragment | undefined {
	const params = new URLSearchParams(hash.replace(/^#/, ""));
	const channel = params.get("channel");
	const origin = params.get("origin");
	if (!channel || !origin) {
		return undefined;
	}
	const color = params.get("color");
	return {
		channel,
		targetOrigin: origin === "null" ? "*" : origin,
		colorMode: color === "light" || color === "dark" ? color : undefined,
	};
}

/** The message in a host's envelope, or undefined for another frame's or an unhandled one. */
export function readHostMessage(data: unknown, channel: string): HostMessage | undefined {
	if (typeof data !== "object" || data === null) {
		return undefined;
	}
	const envelope = data as Record<string, unknown>;
	return envelope.projections === PROTOCOL_VERSION &&
		envelope.channel === channel &&
		HANDLED_TYPES.has(String(envelope.type))
		? (data as HostMessage)
		: undefined;
}

export type RendererMessage =
	| { type: "ready"; capabilities: Record<string, unknown> }
	| { type: "drawn"; items: number; changes: number }
	| {
			type: "rendered";
			progress: number;
			generation?: number;
			size?: { width: number; height: number };
	  }
	| { type: "summary"; items: SummaryCount[] }
	| { type: "height"; px: number }
	| { type: "select"; id: string | null }
	| { type: "error"; message: string };

export interface HostConnection {
	post(message: RendererMessage): void;
}

export function connectHost(
	frame: Window,
	fragment: FrameFragment,
	onMessage: (message: HostMessage) => void,
): HostConnection {
	const { channel, targetOrigin } = fragment;
	const post = (message: RendererMessage) =>
		frame.parent.postMessage({ projections: PROTOCOL_VERSION, channel, ...message }, targetOrigin);
	frame.addEventListener("message", (event) => {
		const trusted = event.source === frame.parent && (targetOrigin === "*" || event.origin === targetOrigin);
		const message = trusted ? readHostMessage(event.data, channel) : undefined;
		if (message !== undefined) {
			onMessage(message);
		}
	});
	post({
		type: "ready",
		capabilities: {
			changeHighlighting: "supported",
			comparisonModes: COMPARISON_MODES,
			// An edge stands for every transition between two states, so none carries a relationship's ID.
			drawsRelationships: false,
		},
	});
	return { post };
}

/** The comparison of a page that opens by itself, without a Projections host around it. */
export function readEmbeddedDocument(page: Document): InitMessage | undefined {
	const text = page.getElementById(EMBEDDED_DOCUMENT_ID)?.textContent;
	if (!text) {
		return undefined;
	}
	return {
		type: "init",
		mode: "comparison",
		comparisonMode: "diff",
		...JSON.parse(text),
	};
}

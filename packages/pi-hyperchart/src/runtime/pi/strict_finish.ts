import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { markFinishStrict } from "@surprisal/hyperchart/runtime";

export { markFinishStrict };

/**
 * Marks the `finish` function strict in the provider request so a provider with strict tool
 * calls constrains its arguments to the finish schema while decoding. Pi cannot do this itself:
 * its strict conversion rejects unions of objects, which reply schemas use. The finish tool is
 * created with the strict-mode schema already (createFinishTool with `strict`); this only sets
 * the flag, and leaves every other tool and non-OpenAI payload shapes unchanged.
 */
export function strictFinishExtension(): InlineExtension {
	return {
		name: "hyperchart-strict-finish",
		hidden: true,
		factory: (pi) => {
			pi.on("before_provider_request", (event) => markFinishStrict(event.payload));
		},
	};
}

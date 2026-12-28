import { createContext, useContext } from "react";

/** A script or module a state runs, with its text when the host has it. */
export interface CodeSource {
	path: string;
	/** The function of the module the state calls. */
	export?: string;
	/** Prism's name of the language. */
	language: string;
	bytes: number;
	/** Absent when the file was too large to keep. */
	text?: string;
}

export interface StateCode {
	action: readonly CodeSource[];
	guard: readonly CodeSource[];
}

/** Looks up what a state runs. A host without the sources provides nothing, and the Inspector shows only names. */
export const StateCodeContext = createContext<(stateId: string) => StateCode | undefined>(() => undefined);

export function useStateCode(stateId: string): StateCode | undefined {
	return useContext(StateCodeContext)(stateId);
}

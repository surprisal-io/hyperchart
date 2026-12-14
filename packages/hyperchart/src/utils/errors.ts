export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Extract a non-empty string error code from an error object, its cause chain, or AggregateError items. */
export function extractErrorCode(error: unknown): string | undefined {
	const seen = new Set<object>();
	const queue: unknown[] = [error];
	while (queue.length > 0) {
		const current = queue.shift();
		if (typeof current !== "object" || current === null || seen.has(current)) {
			continue;
		}
		seen.add(current);
		const code = (current as { code?: unknown }).code;
		if (typeof code === "string" && code.length > 0) {
			return code;
		}
		const cause = (current as { cause?: unknown }).cause;
		if (cause !== undefined) {
			queue.push(cause);
		}
		const errors = (current as { errors?: unknown }).errors;
		if (Array.isArray(errors)) {
			queue.push(...errors);
		}
	}
	return undefined;
}

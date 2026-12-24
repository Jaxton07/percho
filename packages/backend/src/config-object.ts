/** Accept empty and recognizable configuration objects, without discarding newer fields. */
export function parseConfigObject(text: string, fields: readonly string[]): Record<string, unknown> {
	const value: unknown = JSON.parse(text);
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Expected a configuration object");
	}
	if (Object.keys(value).length && !fields.some((field) => Object.hasOwn(value, field))) {
		throw new Error("Unrecognized configuration fields");
	}
	return value as Record<string, unknown>;
}

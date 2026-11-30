/** JSON.parse errors can quote credentials from malformed configuration text. */
export function modelDiagnosticMessage(error: string | undefined): string | null {
	return (
		error?.replace(
			/Failed to parse models\.json:[\s\S]*?(?=\n\nFile: |$)/g,
			"Failed to parse models.json: Invalid JSON syntax",
		) ?? null
	);
}

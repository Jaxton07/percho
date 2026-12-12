import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("Windows makes packaged media evidence available without including it in formal release assets", async () => {
	const workflow = await readFile(
		new URL("../../.github/workflows/desktop-package.yml", import.meta.url),
		"utf8",
	);
	const acceptance = workflow.split("\n  windows-accept:")[1];
	assert.match(acceptance, /--phase accept\b/);
	assert.match(
		acceptance,
		/if: always\(\)\s+with:\s+name: media-worker-Windows\s+path: \.local\/tmp\/session-media-package-check\/\*\*\/report\.json/,
	);
	assert.match(acceptance, /name: desktop-Windows\s+path: \.local\/release-output\/artifacts\/\*/);
});

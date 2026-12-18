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
		/if: always\(\)\s+with:\s+name: media-worker-Windows-\$\{\{ github.run_attempt \}\}\s+path: \.local\/tmp\/session-media-package-check\/\*\*\/report\.json/,
	);
	assert.match(acceptance, /name: desktop-Windows\s+path: \.local\/release-output\/artifacts\/\*/);
	const replay = await readFile(
		new URL("../../.github/workflows/windows-replay.yml", import.meta.url),
		"utf8",
	);
	assert.match(replay, /name: media-worker-Windows-replay-\$\{\{ github.run_attempt \}\}/);
	assert.match(replay, /--phase verify\b/);
	const driver = await readFile(new URL("../package-release.mjs", import.meta.url), "utf8");
	assert.match(
		driver,
		/if \(args.phase === "accept" \|\| args.phase === "verify"\) \{\s+phase = "packaged media worker and recovery";[\s\S]+check-session-media-package\.mjs/,
	);
	assert.match(
		driver,
		/await verifyPackage\([\s\S]+?if \(args.phase !== "verify"\) \{[\s\S]+?await collectRelease\(/,
	);
});

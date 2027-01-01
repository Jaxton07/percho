import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import test from "node:test";
import { agentDocs, readAgentDocs } from "../agent-docs.mjs";
import { root } from "./plan.mjs";

test("the shipped handbook covers every topic and resolves local references, including section links", async () => {
	const dir = join(root, "packages/backend/agent-docs");
	const docs = await readAgentDocs(dir);
	const files = (await readdir(dir, { recursive: true }))
		.filter((name) => name.endsWith(".md"))
		.map((name) => name.replaceAll("\\", "/"));
	assert.equal(docs.size, 16);
	assert.deepEqual(files.sort(), [...agentDocs].sort());
	const overview = docs.get("overview.md");
	for (const [name, content] of docs) {
		assert.match(content, /^# .+\n\s*\n\S/m, name);
		if (name !== "overview.md") assert.ok(overview.includes(`](${name})`), name);
		for (const [, href] of content.matchAll(/\]\(([^)]+)\)/g)) {
			const [file, section] = href.split("#");
			const target = docs.get(posix.join(posix.dirname(name), file));
			assert.ok(target, `${name}: ${href}`);
			if (section) assert.ok(target.split("\n").includes(`## ${section}`), `${name}: ${href}`);
		}
	}
});

test("desktop plugin references point to examples seeded by the current host", async () => {
	const plugins = join(root, "packages/desktop/resources/ui-plugins");
	for (const file of [
		"SPEC.md",
		"skills/percho-ui-plugin/SKILL.md",
		"../../../backend/agent-docs/app/ui-plugins.md",
	]) {
		const page = await readFile(join(plugins, file), "utf8");
		const refs = [...page.matchAll(/_examples\/([\w-]+)/g)].map((m) => m[1]);
		assert.ok(refs.length > 0, file);
		for (const name of new Set(refs)) {
			const manifest = JSON.parse(await readFile(join(plugins, "examples", name, "plugin.json"), "utf8"));
			assert.equal(manifest.name, name);
		}
	}
});

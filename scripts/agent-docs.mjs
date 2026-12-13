import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// Explicit archive allowlist: release assets contain only these versioned manuals.
export const agentDocs = [
	"overview.md",
	"app/sessions.md",
	"app/permissions.md",
	"app/models.md",
	"app/scheduled-tasks.md",
	"app/subagents.md",
	"app/channels.md",
	"app/remote.md",
	"app/extensions.md",
	"app/ui-plugins.md",
	"app/settings.md",
	"app/troubleshooting.md",
	"tools/schedule.md",
	"tools/show-chart.md",
	"tools/subagent.md",
	"tools/channels.md",
];

export async function readAgentDocs(root) {
	for (const directory of [root, join(root, "app"), join(root, "tools")]) {
		if (!(await lstat(directory)).isDirectory())
			throw new Error(`Expected a regular manual directory: ${directory}`);
	}
	const docs = new Map();
	for (const name of agentDocs) {
		const file = join(root, name);
		if (!(await lstat(file)).isFile()) throw new Error(`Expected a regular manual file: ${file}`);
		const content = await readFile(file, "utf8");
		if (!content.trim()) throw new Error(`Empty manual file: ${file}`);
		docs.set(name, content);
	}
	return docs;
}

export async function stageAgentDocs(source, stage) {
	const docs = await readAgentDocs(source);
	for (const [name, content] of docs) {
		const file = join(stage, "agent-docs", name);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, content);
	}
}

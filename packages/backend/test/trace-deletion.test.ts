import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { PiBackend } from "../src/pi-backend";

it("deletes trace segments of an unloaded child through the verified public session deletion", async () => {
	const base = fileURLToPath(new URL("../../../.local/tmp/trace-deletion/", import.meta.url));
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	const agent = join(root, "agent"),
		project = join(root, "project");
	await mkdir(project);
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
	const file = join(agent, "sessions-subagents", "project", "child.jsonl");
	const traces = join(dirname(file), "traces");
	await mkdir(traces, { recursive: true });
	await writeFile(
		file,
		`${JSON.stringify({
			type: "session",
			version: 3,
			id: "child",
			cwd: project,
			timestamp: new Date().toISOString(),
		})}\n`,
	);
	for (const name of ["trace-child.jsonl", "trace-child.archive.jsonl", "trace-child-other.jsonl"])
		await writeFile(join(traces, name), '{"type":"agent_start"}\n');
	const backend = new PiBackend({ projectTrust: false, permissionGates: false });
	try {
		await backend.deleteSession("child", file);
		expect(await readdir(traces)).toEqual(["trace-child-other.jsonl"]);
	} finally {
		await backend.shutdown();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	}
});

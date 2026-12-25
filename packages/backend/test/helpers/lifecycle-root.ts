import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

export async function lifecycleRoot() {
	const base = fileURLToPath(
		new URL("../../../../.local/tmp/general-optimization/lifecycle/", import.meta.url),
	);
	await mkdir(base, { recursive: true });
	const root = await realpath(await mkdtemp(join(base, "t")));
	const agent = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agent, { mode: 0o700 });
	await mkdir(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
	if (getAgentDir() !== agent) throw new Error("SDK did not select the private lifecycle fixture agent");
	const sessionDir = join(agent, "sessions");
	const session = SessionManager.create(cwd, sessionDir);
	if (relative(agent, session.getSessionDir()) !== "sessions")
		throw new Error("SDK did not select the private lifecycle fixture session directory");
	return {
		root,
		agent,
		cwd,
		session,
		async dispose() {
			vi.unstubAllEnvs();
			await rm(root, { recursive: true, force: true });
		},
	};
}

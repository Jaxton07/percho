import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { REMOTE_DAILY_UNAVAILABLE } from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionHandlers } from "../src/execution-handlers";
import { PiBackend } from "../src/pi-backend";
import { createRuntimeExecution } from "../src/runtime/server";

let root: string;
let backend: PiBackend;
beforeEach(async () => {
	const base = resolve("../../.local/tmp/daily-boundary");
	await mkdir(base, { recursive: true });
	root = await mkdtemp(join(base, "run-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
});
afterEach(async () => {
	await backend?.shutdown();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

describe("remote daily boundary", () => {
	it("assembles the remote host without creating daily even before discovery", async () => {
		const agent = join(root, "agent");
		const execution = createRuntimeExecution({ root, agent, run: root, logs: root, socket: "", lock: "" });
		backend = execution.backend;
		await expect(backend.createSession({ cwd: join(agent, "daily") })).rejects.toThrow(/daily/i);
		await expect(readFile(join(agent, "daily"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await execution.handlers.getDailyDir()).toBeNull();
		await expect(readFile(join(root, "agent", "daily"))).rejects.toMatchObject({ code: "ENOENT" });
		const local = join(root, "local-daily");
		expect(await createExecutionHandlers(backend, { getDailyDir: async () => local }).getDailyDir()).toBe(
			local,
		);
		expect(await createExecutionHandlers(backend).getDailyDir()).toBeNull();
		await expect(readFile(join(agent, "daily"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("allows ordinary projects named daily and local daily creation and reopening", async () => {
		const agent = join(root, "agent"),
			daily = join(agent, "daily"),
			ordinary = join(root, "project", "daily");
		await mkdir(daily, { recursive: true });
		await mkdir(ordinary, { recursive: true });
		backend = new PiBackend({ disabledDailyAgentDir: agent, validateWorkspace: true, projectTrust: false });
		const remote = await backend.createSession({ cwd: ordinary });
		expect(remote.cwd).toBe(ordinary);
		await rm(daily, { recursive: true });
		await symlink(ordinary, daily);
		await expect(backend.forkSession(remote.sessionId, {})).rejects.toThrow(/daily/i);
		await backend.shutdown();
		await rm(daily);
		backend = new PiBackend({ projectTrust: false });
		expect(await createExecutionHandlers(backend).getDailyDir()).toBe(daily);
		const local = await backend.createSession({ cwd: daily });
		expect(local.cwd).toBe(daily);
		const file = join(root, "local.jsonl");
		await writeFile(
			file,
			`${JSON.stringify({ type: "session", version: 3, id: "local-old", cwd: daily, timestamp: new Date().toISOString() })}\n`,
		);
		expect((await backend.openSession(file)).cwd).toBe(daily);
	});

	it.each([1, 2])(
		"rejects v%s remote daily history without migration in either open mode",
		async (version) => {
			const agent = join(root, "agent");
			const daily = join(agent, "daily");
			await mkdir(daily, { recursive: true });
			backend = new PiBackend({ disabledDailyAgentDir: agent, validateWorkspace: true });
			for (const background of [false, true]) {
				const file = join(root, `old-${version}-${background}.jsonl`);
				const history = `${JSON.stringify({ type: "session", version, id: `old-${version}-${background}`, cwd: daily, timestamp: "2020-01-01T00:00:00.000Z" })}\n${JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: "2020-01-01T00:00:01.000Z", message: { role: "user", content: "hello", timestamp: 1577836801000 } })}\n`;
				await writeFile(file, history);
				await expect(backend.openSession(file, background)).rejects.toThrow(REMOTE_DAILY_UNAVAILABLE);
				expect(await readFile(file, "utf8")).toBe(history);
			}
		},
	);

	it.each([1, 2])("opens and migrates v%s ordinary remote and local daily history", async (version) => {
		const agent = join(root, "agent");
		const daily = join(agent, "daily");
		const ordinary = join(root, "project", "daily");
		await mkdir(daily, { recursive: true });
		await mkdir(ordinary, { recursive: true });
		for (const [cwd, remote] of [
			[ordinary, true],
			[daily, false],
		] as const) {
			backend = new PiBackend({ disabledDailyAgentDir: remote ? agent : undefined, projectTrust: false });
			const file = join(root, `allowed-${version}-${remote}.jsonl`);
			await writeFile(
				file,
				`${JSON.stringify({ type: "session", version, id: `allowed-${version}-${remote}`, cwd, timestamp: "2020-01-01T00:00:00.000Z" })}\n`,
			);
			expect((await backend.openSession(file)).cwd).toBe(cwd);
			expect(JSON.parse((await readFile(file, "utf8")).split("\n")[0]).version).toBe(3);
			await backend.shutdown();
		}
	});

	it("does not modify unverifiable remote session headers", async () => {
		backend = new PiBackend({ disabledDailyAgentDir: join(root, "agent") });
		const file = join(root, "invalid.jsonl");
		const history = '{"type":"session","version":1}\n';
		await writeFile(file, history);
		await expect(backend.openSession(file)).rejects.toThrow(/header unavailable/i);
		expect(await readFile(file, "utf8")).toBe(history);
	});

	it("rejects daily creation and old session reopening including aliases, preserving history", async () => {
		const agent = join(root, "agent"),
			daily = join(agent, "daily");
		await mkdir(daily, { recursive: true });
		const alias = join(root, "alias");
		await symlink(daily, alias);
		const file = join(root, "old.jsonl");
		const history = `${JSON.stringify({ type: "session", version: 3, id: "old", cwd: daily, timestamp: new Date().toISOString() })}\n`;
		await writeFile(file, history);
		backend = new PiBackend({ disabledDailyAgentDir: agent, validateWorkspace: true });
		await expect(backend.createSession({ cwd: daily })).rejects.toThrow(/daily/i);
		await expect(backend.createSession({ cwd: alias })).rejects.toThrow(/daily/i);
		await expect(backend.openSession(file)).rejects.toThrow(/daily/i);
		await expect(backend.openSession(file, true)).rejects.toThrow(/daily/i);
		expect(await readFile(file, "utf8")).toBe(history);
	});
});

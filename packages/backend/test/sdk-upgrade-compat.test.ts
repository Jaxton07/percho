import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
	createBashTool,
	createFindTool,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionDialogRequest } from "@percho/shared";
import { afterEach, expect, it, vi } from "vitest";
import { ExtensionDialogHost } from "../src/session/extension-dialog-host";
import { makeUiContext } from "../src/session/ui-context";
import { textReply, workflow } from "./helpers/subagent-workflow";

const directories: string[] = [];
async function directory() {
	const parent = resolve("../../.local/tmp/sdk-upgrade-compat");
	await mkdir(parent, { recursive: true });
	const dir = await mkdtemp(join(parent, "case-"));
	directories.push(dir);
	vi.stubEnv("HOME", dir);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "agent"));
	return dir;
}
afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("官方 1.5.1 生成的历史保持分支、上下文编辑和嵌套结果，可继续并再次打开", async () => {
	const f = await workflow(() => textReply("continued"));
	try {
		// Generated with the official 1.5.1 SessionManager; only cwd is substituted for isolation.
		const fixture = await readFile(new URL("./fixtures/pi-1.5.1-session.jsonl", import.meta.url), "utf8");
		const original = fixture.replaceAll("__FIXTURE_CWD__", JSON.stringify(f.cwd).slice(1, -1));
		const path = join(f.agentDir, "sessions", "legacy.jsonl");
		await mkdir(join(f.agentDir, "sessions"), { recursive: true });
		await writeFile(path, original);
		const meta = await f.backend.openSession(path);
		expect(meta.sessionId).toBe("01a22d04-018c-773f-9e7e-a49e03f242e3");
		expect(meta.model).toEqual({ provider: "async-fixture", modelId: "fixture" });
		expect(meta.thinkingLevel).toBe("off");
		const baseline = f.backend.getSessionBaseline(meta.sessionId);
		expect(JSON.stringify(baseline.transcript)).toContain("legacy report");
		expect(JSON.stringify(baseline.transcript)).toContain("image/png");
		expect(JSON.stringify(baseline.transcript)).not.toContain("obsolete answer");
		await f.run(meta.sessionId, "continue legacy");
		expect(f.requests).toHaveLength(1);
		expect(JSON.stringify(f.requests[0].messages)).not.toContain("iVBORw0KGgo");
		await f.backend.closeSession(meta.sessionId);
		const reopened = await f.backend.openSession(path);
		expect(reopened.sessionId).toBe(meta.sessionId);
		const branch = SessionManager.open(path).getBranch();
		expect(
			branch.filter(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					JSON.stringify(entry.message.content).includes("continue legacy"),
			),
		).toHaveLength(1);
		expect(JSON.stringify(f.backend.getSessionBaseline(meta.sessionId).transcript)).toContain("continued");
		expect((await readFile(path, "utf8")).startsWith(original)).toBe(true);
		expect(
			SessionManager.open(path)
				.getEntries()
				.some((entry) => entry.type === "context_edit"),
		).toBe(true);
	} finally {
		await f.close();
	}
});

it("普通历史、派生历史和显式子目录各归其主，离线改名不搬文件", async () => {
	const f = await workflow(() => textReply("fork point"));
	try {
		const parent = await f.create();
		const file = parent.sessionFile!;
		expect(file.startsWith(join(f.agentDir, "sessions") + sep)).toBe(true);
		await f.run(parent.sessionId, "first turn");
		const fork = await f.backend.forkSession(parent.sessionId, { text: "fork point" });
		expect(fork.sessionId).not.toBe(parent.sessionId);
		expect(dirname(fork.sessionFile!)).toBe(dirname(file));
		expect(SessionManager.open(fork.sessionFile!).getHeader()?.parentSession).toBe(file);
		await f.backend.closeSession(parent.sessionId);
		await f.backend.setSessionName(parent.sessionId, "renamed", f.cwd);
		expect(SessionManager.findById(f.cwd, parent.sessionId)).toBe(file);
		expect(SessionManager.open(file).getSessionName()).toBe("renamed");

		const children = join(f.agentDir, "sessions-subagents", "explicit");
		const child = SessionManager.create(f.cwd, children);
		expect(child.getSessionDir()).toBe(children);
		child.appendMessage({ role: "user", content: "child turn", timestamp: Date.now() });
		child.appendMessage(textReply("child result"));
		expect(SessionManager.findById(f.cwd, child.getSessionId())).toBeUndefined();
		expect(SessionManager.findById(f.cwd, child.getSessionId(), children)).toBe(child.getSessionFile());
		expect(SessionManager.open(child.getSessionFile()!, children).getSessionDir()).toBe(children);
	} finally {
		await f.close();
	}
});

it("旧通知设置迁移保持缓存选择和无关字段，多次读取保存不重置选择", async () => {
	const dir = await directory();
	const path = join(dir, "settings.json");
	await writeFile(path, JSON.stringify({ showCacheMissNotices: false, cacheWarming: "off", custom: "keep" }));
	const settings = SettingsManager.create(dir, dir);
	expect(settings.getNotices()).toEqual({
		cacheMisses: false,
		cacheWarming: false,
		compactionCosts: false,
		reasoningDrops: false,
	});
	settings.setNotice("cacheMisses", true);
	await settings.flush();
	const reopened = SettingsManager.create(dir, dir);
	expect(reopened.getNotices().cacheMisses).toBe(true);
	expect(reopened.getNotices().reasoningDrops).toBe(false);
	expect(reopened.getCacheWarmingMode()).toBe("off");
	expect(JSON.parse(await readFile(path, "utf8")).custom).toBe("keep");
});

it("find 的路径模式相对搜索目录，./ 和跨层模式得到各自匹配", async () => {
	const dir = await directory();
	await mkdir(join(dir, "src"), { recursive: true });
	await mkdir(join(dir, "nested", "src"), { recursive: true });
	await writeFile(join(dir, "src", "top.ts"), "top");
	await writeFile(join(dir, "nested", "src", "deep.ts"), "deep");
	const find = createFindTool(dir);
	const run = async (pattern: string) =>
		JSON.stringify((await find.execute("find", { pattern, path: dir })).content);
	const relative = await run("src/*.ts");
	expect(relative).toContain("top.ts");
	expect(relative).not.toContain("deep.ts");
	expect(await run("./src/*.ts")).toBe(relative);
	expect(await run("**/src/*.ts")).toContain("deep.ts");
});

it("bash 完整输出不能保存时仍返回截断内容和真实原因", async () => {
	const dir = await directory();
	const blocked = join(dir, "not-a-directory");
	await writeFile(blocked, "fixture");
	vi.stubEnv("TMPDIR", blocked);
	vi.stubEnv("TEMP", blocked);
	vi.stubEnv("TMP", blocked);
	const bash = createBashTool(dir, {
		operations: {
			exec: async (_command, _cwd, options) => {
				options.onData(Buffer.from("large-output\n".repeat(200000)));
				return { exitCode: 0 };
			},
		},
	});
	const result = await bash.execute("bash-output", { command: "synthetic output" });
	expect(result.details?.fullOutputError).toBeTruthy();
	expect(result.details?.fullOutputPath).toBeUndefined();
	expect(JSON.stringify(result.content)).toContain("large-output");
	expect(JSON.stringify(result.content)).toContain("Could not save");
});

it("blockedKind 只是提示，真实对话仍等待答复且 abort 按取消结算", async () => {
	const requests: ExtensionDialogRequest[] = [];
	const host = new ExtensionDialogHost({
		onRequest: (request) => requests.push(request),
		onResolved: () => {},
	});
	host.bind("isolated-dialog");
	const ui = makeUiContext({ dialogs: host });
	const confirm = ui.confirm("Question", "Approve?", { blockedKind: "permission" });
	expect(host.listPending()).toHaveLength(1);
	host.respond(requests[0].id, { confirmed: false });
	await expect(confirm).resolves.toBe(false);
	const controller = new AbortController();
	const input = ui.input("Login", undefined, { blockedKind: "login", signal: controller.signal });
	const select = ui.select("Choose", ["one"], { blockedKind: "question", signal: controller.signal });
	controller.abort();
	await expect(input).resolves.toBeUndefined();
	await expect(select).resolves.toBeUndefined();
	expect(host.listPending()).toEqual([]);
	host.dispose();
});

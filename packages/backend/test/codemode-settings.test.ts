import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import {
	codemodeSessionOptions,
	readCodemodeConfig,
	readCodemodeEnabled,
	writeCodemodeEnabled,
	writeCodemodeOnly,
} from "../src/settings/codemode";

const roots: string[] = [];
function isolatedDir() {
	const base = resolve("../../.local/tmp/codemode-tests");
	mkdirSync(base, { recursive: true });
	const root = mkdtempSync(join(base, "run-"));
	roots.push(root);
	return root;
}
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("独占模式默认关闭，和总开关独立保存；并发写入不互相覆盖", async () => {
	const dir = isolatedDir();
	expect(readCodemodeConfig(dir)).toEqual({ enabled: true, only: false });
	await Promise.all([writeCodemodeOnly(dir, true), writeCodemodeEnabled(dir, false)]);
	expect(readCodemodeConfig(dir)).toEqual({ enabled: false, only: true });
	await writeCodemodeEnabled(dir, true);
	expect(readCodemodeConfig(dir)).toEqual({ enabled: true, only: true });
	await writeCodemodeOnly(dir, false);
	expect(readCodemodeConfig(dir)).toEqual({ enabled: true, only: false });
});

it("缺省开启，保存关闭与重新开启；不覆盖其他字段", async () => {
	const dir = isolatedDir();
	expect(readCodemodeEnabled(dir)).toBe(true);
	writeFileSync(join(dir, "codemode.json"), JSON.stringify({ extra: 1 }));
	await writeCodemodeEnabled(dir, false);
	expect(readCodemodeEnabled(dir)).toBe(false);
	expect(JSON.parse(readFileSync(join(dir, "codemode.json"), "utf8"))).toEqual({
		extra: 1,
		enabled: false,
	});
	await writeCodemodeEnabled(dir, true);
	expect(readCodemodeEnabled(dir)).toBe(true);
});

it.each(["{", "null", "[]"])("损坏配置拒绝保存：%s", async (raw) => {
	const dir = isolatedDir();
	writeFileSync(join(dir, "codemode.json"), raw);
	await expect(writeCodemodeEnabled(dir, false)).rejects.toThrow("配置文件损坏");
});

it.each([undefined, ["read", "tool_search"], ["+grep", "-write"]])(
	"默认激活 Code Mode，保留其他工具选择：%j",
	async (defaultTools) => {
		const dir = isolatedDir();
		const settings = SettingsManager.inMemory({ defaultTools });
		const before = settings.getDefaultTools() ?? ["read", "bash", "edit", "write", "grep", "find", "ls"];
		codemodeSessionOptions(settings, dir);
		expect(settings.getDefaultTools()).toEqual([...before, "codemode"]);
	},
);

it.each([
	{ name: "新建", reopen: false, defaultTools: undefined },
	{ name: "重开此前只有 PowerShell 的会话", reopen: true, defaultTools: undefined },
	{
		name: "继承未启用 Shell 的自定义默认工具",
		reopen: false,
		defaultTools: ["read", "edit", "write", "grep", "find", "ls"],
	},
])("双 Shell 并存且保留其他工具：$name", async ({ reopen, defaultTools }) => {
	const dir = isolatedDir();
	const settings = SettingsManager.inMemory({ defaultTools });
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		extensionFactories: [
			{ name: "codemode", builtin: true, factory: createCodemodeExtension() },
			{
				name: "probe",
				factory: (pi) => {
					pi.registerTool({
						name: "ext_probe",
						label: "Extension probe",
						description: "Regression-test extension tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
					});
					pi.on("session_start", () => {
						pi.registerTool({
							name: "late_probe",
							label: "Late probe",
							description: "Deferred tool registered after the session starts",
							exposure: "deferred",
							parameters: Type.Object({}),
							execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
						});
					});
				},
			},
		],
	});
	await resourceLoader.reload();
	const options = codemodeSessionOptions(settings, dir);
	let sessionManager = SessionManager.inMemory(dir);
	if (reopen) {
		const saved = SessionManager.create(dir, join(dir, "sessions"));
		saved.appendMessage({
			role: "system",
			content: "Previously declared tools, before Bash was restored",
			toolsAdded: [
				"read",
				"edit",
				"write",
				"grep",
				"find",
				"ls",
				"codemode",
				"powershell",
				"ext_probe",
				"host_probe",
			].map((name) => ({ name, description: "Previously available tool", parameters: Type.Object({}) })),
			timestamp: Date.now(),
		});
		saved.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Previous reply" }],
			api: "openai-completions",
			provider: "fixture",
			model: "fixture",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const savedPath = saved.getSessionFile();
		assert(savedPath);
		sessionManager = SessionManager.open(savedPath);
	}
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		tools: ["+bash", "+powershell"],
		customTools: [
			{
				name: "host_probe",
				label: "Host probe",
				description: "Regression-test host custom tool",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
			},
		],
		settingsManager: settings,
		resourceLoader,
		sessionManager,
		...options,
	});
	const expectedTools = [
		"read",
		"edit",
		"write",
		"grep",
		"find",
		"ls",
		"codemode",
		"bash",
		"powershell",
		"ext_probe",
		"host_probe",
	];
	try {
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(expectedTools));
		expect(session.getCallableToolNames()).not.toContain("late_probe");
		await session.bindExtensions({});
		expect(session.getCallableToolNames()).toContain("late_probe");
		await session.reload();
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(expectedTools));
		expect(session.getCallableToolNames()).toContain("late_probe");
	} finally {
		session.dispose();
	}
});

it.each([true, false])("双 Shell 选择保留 Code Mode 的激活与排除行为：enabled=%s", async (enabled) => {
	const dir = isolatedDir();
	await writeCodemodeEnabled(dir, enabled);
	const settings = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		extensionFactories: [{ name: "codemode", builtin: true, factory: createCodemodeExtension() }],
	});
	await resourceLoader.reload();
	const options = codemodeSessionOptions(settings, dir);
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		tools: ["+bash", "+powershell"],
		settingsManager: settings,
		resourceLoader,
		sessionManager: SessionManager.inMemory(dir),
		...options,
	});
	try {
		expect(session.getActiveToolNames().includes("codemode")).toBe(enabled);
		expect(session.getActiveToolNames()).toEqual(
			expect.arrayContaining(["bash", "powershell", "grep", "find", "ls"]),
		);
		if (!enabled) {
			// MCP 的自动激活也经这个公开入口，关闭后不能重新加入。
			session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
			expect(session.getActiveToolNames()).not.toContain("codemode");
		}
	} finally {
		session.dispose();
	}
});

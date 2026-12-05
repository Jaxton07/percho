import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { PiBackend } from "../src/pi-backend";
import type { SessionRegistry } from "../src/session/registry";

/**
 * 会话层接缝（产品接缝）：真实 PiBackend + 真实 SDK 会话，
 * 断言的是模型可见的工具清单，而不是内部布尔值。
 * 凭据来自隔离 agent 目录的 auth.json；宿主的 DEEPSEEK_API_KEY 必须清掉，
 * 否则「没配 key 就不出现」会假通过。
 */

const roots: string[] = [];
const backends: PiBackend[] = [];
const savedEnv = { agentDir: process.env.PI_CODING_AGENT_DIR, deepSeekKey: process.env.DEEPSEEK_API_KEY };

afterEach(async () => {
	for (const backend of backends.splice(0)) await backend.dispose();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	restoreEnv("PI_CODING_AGENT_DIR", savedEnv.agentDir);
	restoreEnv("DEEPSEEK_API_KEY", savedEnv.deepSeekKey);
});

function restoreEnv(name: string, value: string | undefined) {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

interface Fixture {
	agentDir: string;
	cwd: string;
	backend: PiBackend;
}

function setup(auth?: Record<string, unknown>, searchConfig?: Record<string, unknown>): Fixture {
	const base = resolve("../../.local/tmp/websearch-exposure");
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(join(base, "capsule-"));
	roots.push(dir);
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	mkdirSync(agentDir);
	mkdirSync(cwd);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	// 宿主的真实 key 不能参与门控判定
	delete process.env.DEEPSEEK_API_KEY;
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "off" }));
	if (auth) writeFileSync(join(agentDir, "auth.json"), JSON.stringify(auth));
	if (searchConfig) writeFileSync(join(agentDir, "web-search.json"), JSON.stringify(searchConfig));
	new ProjectTrustStore(agentDir).set(cwd, true);
	const backend = new PiBackend({ permissionGates: false });
	backends.push(backend);
	return { agentDir, cwd, backend };
}

interface Opened {
	session: NonNullable<ReturnType<SessionRegistry["get"]>>["session"];
	tools: string[];
}

async function openSession(fixture: Fixture): Promise<Opened> {
	const meta = await fixture.backend.createSession({ cwd: fixture.cwd });
	const registry = (fixture.backend as unknown as { registry: SessionRegistry }).registry;
	const session = registry.get(meta.sessionId)?.session;
	if (!session) throw new Error("Missing actual SDK session");
	return { session, tools: session.getActiveToolNames() };
}

async function visibleTools(fixture: Fixture): Promise<string[]> {
	return (await openSession(fixture)).tools;
}

describe("DeepSeek 搜索工具的暴露门控", () => {
	it("没有凭据时不出现在模型可见工具里", async () => {
		const tools = await visibleTools(setup());
		expect(tools).not.toContain("web_search");
		expect(tools).toContain("webfetch");
	});

	it("只有聊天的 DeepSeek key 时不出现（联网搜索是独立配置）", async () => {
		const tools = await visibleTools(setup({ deepseek: { type: "api_key", key: "sk-fixture-deepseek" } }));
		expect(tools).not.toContain("web_search");
	});

	it("只有其它 provider 的 key 时不出现在所有会话", async () => {
		const tools = await visibleTools(setup({ openai: { type: "api_key", key: "sk-fixture-openai" } }));
		expect(tools).not.toContain("web_search");
	});

	it("自建的 deepseek 同名前缀 provider 不触发出现在会话", async () => {
		const tools = await visibleTools(
			setup({ "deepseek-proxy": { type: "api_key", key: "sk-fixture-proxy" } }),
		);
		expect(tools).not.toContain("web_search");
	});

	it("订阅式（OAuth）凭据不触发出现在会话", async () => {
		const tools = await visibleTools(
			setup({
				deepseek: {
					type: "oauth",
					access: "access-fixture",
					refresh: "refresh-fixture",
					expires: 9_999_999_999_999,
				},
			}),
		);
		expect(tools).not.toContain("web_search");
	});

	it("配了联网搜索的 key 才出现（聊天可走别的 provider 或网关）", async () => {
		const tools = await visibleTools(
			setup({ deepseek: { type: "api_key", key: "sk-fixture-deepseek" } }, { apiKey: "sk-fixture-search" }),
		);
		expect(tools).toContain("web_search");
	});

	it("只填搜索端点、没有搜索 key 时不出现", async () => {
		const tools = await visibleTools(
			setup(
				{ deepseek: { type: "api_key", key: "sk-fixture-deepseek" } },
				{ baseUrl: "https://api.deepseek.com" },
			),
		);
		expect(tools).not.toContain("web_search");
	});

	it("会话创建后新增搜索配置不改已打开的会话，新会话才包含", async () => {
		const fixture = setup();
		const opened = await openSession(fixture);
		expect(opened.tools).not.toContain("web_search");
		writeFileSync(join(fixture.agentDir, "web-search.json"), JSON.stringify({ apiKey: "sk-fixture-search" }));
		expect(opened.session.getActiveToolNames()).not.toContain("web_search");
		expect(await visibleTools(fixture)).toContain("web_search");
	});
});

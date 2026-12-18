import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverAgents, parseAgentMarkdown, type SubagentDefinition } from "../src/tools/subagent/agents";
import { subagentLoadout } from "../src/tools/subagent/tool-names";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** 只提供 loadout 判定用到的两个方法 */
function parentWith(tools: string[]) {
	return { getActiveToolNames: () => tools, getCallableToolNames: () => [] } as unknown as Parameters<
		typeof subagentLoadout
	>[0];
}

const worker: SubagentDefinition = {
	name: "worker",
	description: "x",
	tools: ["read", "webfetch", "web_search"],
	systemPrompt: "x",
	source: "builtin",
};

describe("subagent 工具继承", () => {
	it("web_search 跟着父会话实际可见工具走：父会话没有时子代理也拿不到", () => {
		expect(subagentLoadout(parentWith(["read", "webfetch"]), worker).tools).not.toContain("web_search");
		expect(subagentLoadout(parentWith(["read", "web_search"]), worker).tools).toContain("web_search");
	});

	it("ask_user 只留给主会话：内置与自定义子代理都拿不到，即使自定义定义显式列出", () => {
		const parent = parentWith(["read", "ask_user"]);
		const custom: SubagentDefinition = {
			...worker,
			name: "custom",
			source: "user",
			tools: ["read", "ask_user"],
		};
		for (const agent of [worker, custom]) {
			const loadout = subagentLoadout(parent, agent);
			expect(loadout.tools).toEqual(["read"]);
			expect(loadout.toolRestrictions).toContain("ask_user reserved for the main session");
		}
	});
});

describe("subagent agent definitions", () => {
	it("唯一内置 worker 提供开发工具", async () => {
		const root = join(process.cwd(), ".local/tmp/subagent-dev-capability/empty");
		const agents = await discoverAgents(root, { agentDir: root, projectTrusted: false });
		expect(agents).toHaveLength(1);
		expect(agents[0]).toMatchObject({
			name: "worker",
			source: "builtin",
			tools: ["read", "write", "edit", "bash", "grep", "find", "ls", "webfetch", "web_search"],
		});
	});

	it("可选边界字段：合法保留、非法丢弃并保留 deny 警示", () => {
		const definition = (fields: string) => parseAgentMarkdown(`---\nname: worker\n${fields}\n---\nRole`);
		expect(definition('permissionMode: fullAccess\ndeny: ["bash: npm publish*", write]')).toMatchObject({
			permissionMode: "fullAccess",
			deny: ["bash: npm publish*", "write"],
		});
		expect(definition('deny:\n  - "bash: rm *"\n  - 42\n  - "bad:pattern"')).toMatchObject({
			deny: ["bash: rm *"],
			denyWarnings: ["42", "bad:pattern"],
		});
		expect(definition('deny: ["unterminated')).toMatchObject({ denyWarnings: expect.any(Array) });
		expect(definition("permissionMode: invalid\nunknown: ignored")?.permissionMode).toBeUndefined();
		expect(definition("")?.deny).toBeUndefined();
	});
	it("parses frontmatter and body", () => {
		const agent = parseAgentMarkdown(
			`---\nname: scout\ndescription: Code scout\ntools: read, grep, find\nmodel: provider/model # optional\n---\n\nInspect files only.`,
		);
		expect(agent).toMatchObject({
			name: "scout",
			description: "Code scout",
			tools: ["read", "grep", "find"],
			model: "provider/model",
			systemPrompt: "Inspect files only.",
		});
	});

	describe("frontmatter thinking（#47）", () => {
		it("合法档位保留，且不影响 systemPrompt", () => {
			const agent = parseAgentMarkdown(
				`---\nname: scout\ndescription: Code scout\nthinking: high # 覆盖全局默认\n---\n\nInspect files only.`,
			);
			expect(agent).toMatchObject({ thinking: "high", systemPrompt: "Inspect files only." });
			expect(agent?.thinkingWarning).toBeUndefined();
		});

		it("非法档位丢弃并带原文警示（不阻断加载）", () => {
			const agent = parseAgentMarkdown(
				`---\nname: scout\ndescription: Code scout\nthinking: ultra\n---\n\nBody.`,
			);
			expect(agent?.thinking).toBeUndefined();
			expect(agent?.thinkingWarning).toBe("ultra");
			expect(agent?.systemPrompt).toBe("Body.");
		});

		it("缺省 thinking 时两项均为 undefined", () => {
			const agent = parseAgentMarkdown(`---\nname: scout\ndescription: Code scout\n---\n\nBody.`);
			expect(agent?.thinking).toBeUndefined();
			expect(agent?.thinkingWarning).toBeUndefined();
		});
	});

	it("applies builtin → user → trusted project precedence", async () => {
		const root = await mkdtemp(join(tmpdir(), "percho-subagent-agents-"));
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		await mkdir(join(agentDir, "agents"), { recursive: true });
		await mkdir(join(root, ".pi", "agents"), { recursive: true });
		await writeFile(
			join(agentDir, "agents", "worker.md"),
			"---\nname: worker\ndescription: user\ntools: read\n---\nuser",
		);
		await writeFile(
			join(root, ".pi", "agents", "worker.md"),
			"---\nname: worker\ndescription: project\ntools: grep\n---\nproject",
		);

		const trusted = await discoverAgents(root, { agentDir, projectTrusted: true });
		expect(trusted.find((agent) => agent.name === "worker")).toMatchObject({
			description: "project",
			source: "project",
		});
		const untrusted = await discoverAgents(root, { agentDir, projectTrusted: false });
		expect(untrusted.find((agent) => agent.name === "worker")).toMatchObject({
			description: "user",
			source: "user",
		});
	});
});

describe("isSubagentSessionPath", () => {
	it("识别 sessions-subagents 目录下的会话文件（防 .. 绕判）", async () => {
		const { isSubagentSessionPath, subagentSessionsRoot } = await import("../src/tools/subagent");
		const root = "/tmp/percho-agent-dir";
		expect(isSubagentSessionPath(`${root}/sessions-subagents/proj/abc.jsonl`, root)).toBe(true);
		expect(isSubagentSessionPath(`${root}/sessions/proj/abc.jsonl`, root)).toBe(false);
		expect(isSubagentSessionPath(`${root}/sessions-subagents/../sessions/x.jsonl`, root)).toBe(false);
		expect(isSubagentSessionPath(`${root}/sessions-subagents-bogus/x.jsonl`, root)).toBe(false);
		expect(subagentSessionsRoot(root)).toBe(`${root}/sessions-subagents`);
	});
});

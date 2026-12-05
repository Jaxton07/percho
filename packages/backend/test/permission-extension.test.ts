import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ToolCallEvent,
	ToolCallEventResult,
	ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { PermissionMode } from "@percho/shared";
import { describe, expect, it } from "vitest";
import type { PermissionAuditEntry } from "../src/permissions/audit";
import { permissionAuditPath } from "../src/permissions/audit";
import { makePermissionGateExtension, type PermissionConfirm } from "../src/permissions/extension";
import { PermissionGate } from "../src/permissions/gate";
import { isTemporaryPath } from "../src/permissions/tmp-zone";
import { workspaceConfigPath } from "../src/project/workspace-store";
import type { SubagentPolicy } from "../src/tools/subagent/policy";

type ToolCallHandler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;

type PermissionModeRef = { current: PermissionMode };

/** 读取审计文件行（无文件 → 空数组） */
function readAudit(agentDir: string): PermissionAuditEntry[] {
	const path = permissionAuditPath(agentDir);
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as PermissionAuditEntry);
}

interface ConfirmCall {
	title: string;
	message: string;
	kind?: "path" | "command" | "other";
	suggestDir?: string;
}

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-perm-ext-"));
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** 造 getAllTools() 的条目（只填判定用得到的字段） */
function toolInfo(name: string, options: { path?: string; readOnlyHint?: boolean } = {}): ToolInfo {
	return {
		name,
		description: "x",
		parameters: {},
		sourceInfo: { path: options.path ?? `builtin:${name}` },
		annotations: options.readOnlyHint === undefined ? undefined : { readOnlyHint: options.readOnlyHint },
	} as unknown as ToolInfo;
}

/** 挂载扩展并返回 tool_call 触发器；confirmAnswer 控制弹窗结果，confirmCalls 捕获元数据；
 * ctx.cwd 缺省 homedir（非临时区基准；临时区豁免测试按需覆盖 cwd）；
 * mode 注入会话权限模式引用（缺省 default，与现状行为一致）；
 * tools 喂给 pi.getAllTools()（非内置工具的声明层判定用它，缺省空表 = 一律 ask） */
function makeHarness(
	agentDir: string,
	confirmAnswer: boolean | ((title: string) => boolean) = false,
	options?: {
		projectRoot?: string;
		confirmCalls?: ConfirmCall[];
		cwd?: string;
		mode?: PermissionModeRef;
		tools?: ToolInfo[];
		subagentPolicy?: SubagentPolicy;
	},
) {
	const confirmCalls = options?.confirmCalls;
	const confirm: PermissionConfirm | undefined = confirmCalls
		? async (title, message, meta) => {
				confirmCalls.push({ title, message, ...meta });
				return typeof confirmAnswer === "function" ? confirmAnswer(title) : confirmAnswer;
			}
		: undefined;
	const mode = options?.mode;
	const extension = makePermissionGateExtension(agentDir, {
		projectRoot: options?.projectRoot,
		confirm,
		getMode: mode ? () => mode.current : undefined,
		subagentPolicy: options?.subagentPolicy,
	});
	if (typeof extension === "function" || !("factory" in extension)) {
		throw new Error("expected named inline extension");
	}
	let handler: ToolCallHandler | undefined;
	const pi = {
		on: (event: string, h: ToolCallHandler) => {
			if (event === "tool_call") handler = h;
		},
		getAllTools: () => options?.tools ?? [],
	};
	extension.factory(pi as unknown as ExtensionAPI);
	if (!handler) throw new Error("tool_call handler not registered");

	const confirms: { title: string; message: string }[] = [];
	const ctx = {
		cwd: options?.cwd ?? homedir(),
		ui: {
			confirm: async (title: string, message: string) => {
				confirms.push({ title, message });
				return typeof confirmAnswer === "function" ? confirmAnswer(title) : confirmAnswer;
			},
		},
	} as unknown as ExtensionContext;

	const call = (toolName: string, input: Record<string, unknown>) =>
		handler({ type: "tool_call", toolCallId: "tc-1", toolName, input } as ToolCallEvent, ctx);
	return { call, confirms };
}

describe("permission-gate 扩展", () => {
	it("代理允许本地 Git，push 的全局参数、包装与替换仍拒绝", async () => {
		const dir = makeAgentDir();
		try {
			const { call, confirms } = makeHarness(dir, false, { subagentPolicy: { agentDir: dir, deny: [] } });
			for (const command of [
				"git push",
				"git -c user.name=x push",
				"git -C /repo push",
				"/usr/bin/git push",
				'bash -c "git push"',
				"echo $(git push)",
				"git --git-dir=x push",
				"git --work-tree x push",
				"git --no-pager -C/repo -cuser.name=x push",
				"git status && git push",
				"git -C . pu\\\nsh --dry-run",
				'git "pu\\\nsh" --dry-run',
				"bash -c 'git -C . pu\\\nsh --dry-run'",
				"bash -c 'ba\\\nsh -c \"git pu\\\nsh --dry-run\"'",
				"(git push --dry-run)",
				"if true; then git push --dry-run; fi",
				"env GIT_EDITOR=true git push --dry-run",
				"env -i -u GIT_DIR git push --dry-run",
				"command git push --dry-run",
				"git -C repo{test} push --dry-run",
				"git --git-dir=repo{test} push --dry-run",
				"git -c user.name=Name{team} push --dry-run",
				"X={x} git push --dry-run",
			]) {
				expect(await call("bash", { command }), command).toMatchObject({
					block: true,
					reason: expect.stringContaining("代理边界"),
				});
			}
			for (const command of [
				"git status",
				"git diff",
				"git add -- file.txt",
				"git commit -m push",
				"git -c user.name=x commit",
				"git -C /repo status",
				"git --git-dir=x log",
				"git branch task",
				"git switch task",
				"git restore --staged file.txt",
				"git 'pu\\\nsh' --dry-run",
				"git grep 'git push'",
				"git commit -m '(git push)'",
				"command -v git push",
			])
				expect(await call("bash", { command }), command).toBeUndefined();
			expect(await call("bash", { command: "npm test" })).toBeUndefined();
			expect(confirms).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each(["default", "fullAccess", "disabled"])("硬边界早于授权、记忆与门控：%s", async (mode) => {
		const dir = makeAgentDir();
		try {
			if (mode === "disabled")
				writeFileSync(join(dir, "permissions.json"), JSON.stringify({ enabled: false }));
			writeFileSync(
				workspaceConfigPath(dir),
				JSON.stringify({ projects: { "/project": { allowed: ["bash: npm publish*", "write"] } } }),
			);
			const { call, confirms } = makeHarness(dir, true, {
				projectRoot: "/project",
				mode: { current: mode === "fullAccess" ? "fullAccess" : "default" },
				subagentPolicy: { agentDir: dir, deny: ["bash: npm publish*"] },
			});
			for (const [tool, input] of [
				["bash", { command: "npm publish" }],
				["bash", { command: "git push" }],
				["bash", { command: "echo '{}' > permissions.json" }],
				["write", { path: join(dir, "auth.json") }],
				["edit", { path: join(dir, "../", dir.split("/").at(-1) ?? "", "settings.json") }],
			] as const) {
				expect(await call(tool, input)).toMatchObject({
					block: true,
					reason: expect.stringContaining("permissions.json 无法放行"),
				});
			}
			expect(await call("write", { path: "/project/unexpected.ts" })).toBeUndefined();
			expect(confirms).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("默认规则：普通 bash/文件工具直接放行，不弹窗", async () => {
		const { call, confirms } = makeHarness(makeAgentDir());
		await expect(call("bash", { command: "npm test" })).resolves.toBeUndefined();
		await expect(call("edit", { path: "/tmp/a.ts" })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(0);
	});

	it("高危命令弹窗；用户允许则放行", async () => {
		const { call, confirms } = makeHarness(makeAgentDir(), true);
		await expect(call("bash", { command: "rm -rf /etc/perm-x" })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(1);
		expect(confirms[0].title).toBe("bash: rm -rf*");
		expect(confirms[0].message).toBe("rm -rf /etc/perm-x");
	});

	it("高危命令弹窗；用户拒绝则 block 并给 LLM reason", async () => {
		const { call } = makeHarness(makeAgentDir(), false);
		const result = await call("bash", { command: "sudo rm -rf /" });
		expect(result).toMatchObject({ block: true });
		expect((result as ToolCallEventResult).reason).toContain("denied");
	});

	it("命令链中藏高危命令同样弹窗；标题定位危险段", async () => {
		const { call, confirms } = makeHarness(makeAgentDir(), false);
		const result = await call("bash", { command: "cd /tmp && ls && rm -rf /etc/xxx" });
		expect(result).toMatchObject({ block: true });
		expect((result as ToolCallEventResult).reason).toContain("denied");
		expect(confirms).toHaveLength(1);
		expect(confirms[0].title).toBe("bash: rm -rf*");
		expect(confirms[0].message).toBe("cd /tmp && ls && rm -rf /etc/xxx");
	});

	it("deny 规则直接 block，不弹窗", async () => {
		const dir = makeAgentDir();
		writeFileSync(
			join(dir, "permissions.json"),
			JSON.stringify({ rules: { bash: { "*": "allow", "git push *": "deny" } } }),
		);
		const { call, confirms } = makeHarness(dir, true);
		const result = await call("bash", { command: "git push origin main" });
		expect(result).toMatchObject({ block: true });
		expect((result as ToolCallEventResult).reason).toContain("permission rule");
		expect(confirms).toHaveLength(0);
	});

	it("enabled=false 整体放行", async () => {
		const dir = makeAgentDir();
		writeFileSync(join(dir, "permissions.json"), JSON.stringify({ enabled: false }));
		const { call, confirms } = makeHarness(dir, false);
		await expect(call("bash", { command: "rm -rf /" })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(0);
	});

	it("自保护默认规则：触及权限/凭证配置的 bash 与 edit/write 必确认", async () => {
		const { call, confirms } = makeHarness(makeAgentDir(), false);
		await expect(call("bash", { command: "cat ~/.pi/agent/permissions.json" })).resolves.toMatchObject({
			block: true,
		});
		await expect(call("edit", { path: "/somewhere/auth.json" })).resolves.toMatchObject({ block: true });
		expect(confirms).toHaveLength(2);
	});

	it("项目边界：界外写确认（含 ../../ 相对逃逸），界内与不设边界放行", async () => {
		const dir = makeAgentDir();
		const fixtureParent = fileURLToPath(
			new URL("../../../.local/tmp/session-archive-catalog/tests/", import.meta.url),
		);
		mkdirSync(fixtureParent, { recursive: true });
		const fixture = mkdtempSync(join(fixtureParent, "permission-boundary-"));
		const root = join(fixture, "nested", "proj");
		mkdirSync(root, { recursive: true });
		try {
			const { call, confirms } = makeHarness(dir, false, { projectRoot: root });
			// 根内绝对/相对路径直接放行
			await expect(call("edit", { path: join(root, "a.ts") })).resolves.toBeUndefined();
			await expect(call("read", { path: "src/b.ts" })).resolves.toBeUndefined();
			// 根外绝对路径与相对逃逸都确认（confirmAnswer=false → block）。
			expect(isTemporaryPath(resolve(root, "../../../escape.ts"))).toBe(false);
			await expect(call("edit", { path: "/etc/hosts" })).resolves.toMatchObject({ block: true });
			const escapePath = resolve(root, "../../../escape.ts");
			const escapeResult = await call("write", { path: "../../../escape.ts" });
			expect(escapeResult).toMatchObject({ block: true });
			// 标题 = 记忆模式键：macOS 的临时区有父目录，按目录授权；Linux 会逃到 /，
			// 根目录过宽时降级为精确文件授权。
			const expectedEscapeTitle =
				dirname(escapePath) === sep ? `write: ${escapePath}` : `write: ${dirname(escapePath)}${sep}*`;
			expect(confirms.map((c) => c.title)).toEqual(["edit: /etc/*", expectedEscapeTitle]);
			// 不传 projectRoot → 无边界检查，任意路径放行
			const open = makeHarness(dir, false);
			await expect(open.call("edit", { path: "/etc/hosts" })).resolves.toBeUndefined();
			// bash 无法路径约束，不受边界影响
			await expect(call("bash", { command: "ls /etc" })).resolves.toBeUndefined();
		} finally {
			rmSync(fixture, { recursive: true, force: true });
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("读写分离：界外读默认放行（outside.read=allow）", async () => {
		const dir = makeAgentDir();
		const root = join(dir, "proj");
		mkdirSync(root, { recursive: true });
		const { call, confirms } = makeHarness(dir, false, { projectRoot: root });
		await expect(call("read", { path: "/etc/hosts" })).resolves.toBeUndefined();
		await expect(call("ls", { path: join(dir, "elsewhere") })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(0);
	});

	it("读写分离：outside.read=ask 收紧后界外读确认", async () => {
		const dir = makeAgentDir();
		writeFileSync(join(dir, "permissions.json"), JSON.stringify({ outside: { read: "ask" } }));
		const root = join(dir, "proj");
		mkdirSync(root, { recursive: true });
		const { call, confirms } = makeHarness(dir, false, { projectRoot: root });
		await expect(call("read", { path: "/etc/hosts" })).resolves.toMatchObject({ block: true });
		// 界内读不受影响
		await expect(call("read", { path: join(root, "a.ts") })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(1);
	});

	it("工作区多根：根集合内的路径视为界内直接放行", async () => {
		const dir = makeAgentDir();
		const root = join(dir, "proj");
		const other = join(dir, "other-repo");
		mkdirSync(root, { recursive: true });
		mkdirSync(join(other, "src"), { recursive: true });
		writeFileSync(
			workspaceConfigPath(dir),
			JSON.stringify({ version: 1, projects: { [root]: { roots: [other], allowed: [] } } }),
		);
		const { call, confirms } = makeHarness(dir, false, { projectRoot: root });
		// other 根内读写均放行（界内规则：默认 allow）
		await expect(call("edit", { path: join(other, "src", "a.ts") })).resolves.toBeUndefined();
		await expect(call("read", { path: join(other, "README.md") })).resolves.toBeUndefined();
		// 仍在全部根之外 → 确认
		await expect(call("edit", { path: "/etc/hosts" })).resolves.toMatchObject({ block: true });
		expect(confirms).toHaveLength(1);
	});

	it("项目记忆（allowAlways 持久化）：allowed 模式命中不再弹窗；deny 不可被记忆覆盖", async () => {
		const dir = makeAgentDir();
		writeFileSync(join(dir, "permissions.json"), JSON.stringify({ rules: { bash: { "*": "ask" } } }));
		const root = join(dir, "proj");
		mkdirSync(root, { recursive: true });
		writeFileSync(
			workspaceConfigPath(dir),
			JSON.stringify({
				version: 1,
				projects: { [root]: { roots: [], allowed: ["bash: npm test*", "write: /safe/*"] } },
			}),
		);
		const { call, confirms } = makeHarness(dir, false, { projectRoot: root });
		// 记忆命中（含命令链切段：cd x && npm test 命中 bash: npm test*）
		await expect(call("bash", { command: "npm test" })).resolves.toBeUndefined();
		await expect(call("bash", { command: "cd /tmp && npm test --watch" })).resolves.toBeUndefined();
		// 未记忆的模式仍确认
		await expect(call("bash", { command: "npm run build" })).resolves.toMatchObject({ block: true });
		expect(confirms).toHaveLength(1);
		// 界外写命中目录前缀记忆 → 放行
		await expect(call("write", { path: "/safe/notes.md" })).resolves.toBeUndefined();
		// deny 规则不被记忆覆盖
		writeFileSync(
			join(dir, "permissions.json"),
			JSON.stringify({ rules: { bash: { "*": "ask", "npm test *": "deny" } } }),
		);
		await expect(call("bash", { command: "npm test -- --grep x" })).resolves.toMatchObject({ block: true });
	});

	it("ask 元数据：path 类带 kind/suggestDir（git 根候选）；bash 为 command 无 suggestDir", async () => {
		const dir = makeAgentDir();
		const root = join(dir, "proj");
		// git 根候选 fixture 必须在临时区之外（tmp 路径走 temporary 分支：默认放行不弹窗，
		// 收紧后也不给 suggestDir）；仓库锚定的 .local probe 与 TMPDIR 分离，用后清理。
		const fixtureParent = fileURLToPath(
			new URL(
				"../../../.local/agent-work/probe/architecture-simplification/permission-git/",
				import.meta.url,
			),
		);
		mkdirSync(fixtureParent, { recursive: true });
		const fixtureBase = mkdtempSync(join(fixtureParent, "case-"));
		const repo = join(fixtureBase, "other-repo");
		mkdirSync(root, { recursive: true });
		mkdirSync(join(repo, "sub"), { recursive: true });
		mkdirSync(join(repo, ".git")); // git 根候选
		try {
			expect(isTemporaryPath(fixtureBase)).toBe(false);
			const isWithin = (parent: string, child: string) => {
				const rel = relative(parent, child);
				return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== "..");
			};
			expect(isWithin(resolve(tmpdir()), fixtureBase)).toBe(false);
			expect(isWithin(fixtureBase, resolve(tmpdir()))).toBe(false);
			expect(isWithin(root, fixtureBase)).toBe(false);
			const calls: ConfirmCall[] = [];
			const { call } = makeHarness(dir, false, { projectRoot: root, confirmCalls: calls });
			await call("edit", { path: join(repo, "sub", "a.ts") });
			await call("bash", { command: "rm -rf /etc/perm-x" });
			expect(calls[0]).toMatchObject({ kind: "path", suggestDir: repo });
			expect(calls[1]).toMatchObject({ kind: "command" });
			expect(calls[1].suggestDir).toBeUndefined();
		} finally {
			rmSync(fixtureBase, { recursive: true, force: true });
		}
	});

	it("工具名级规则优先；未声明的非内置工具默认 ask", async () => {
		const dir = makeAgentDir();
		writeFileSync(join(dir, "permissions.json"), JSON.stringify({ rules: { my_tool: "deny" } }));
		const { call, confirms } = makeHarness(dir);
		// 显式 deny → 直接 block，不进声明层
		await expect(call("my_tool", { foo: 1 })).resolves.toMatchObject({ block: true });
		// 无显式规则 + 工具表里没有/没声明 readOnlyHint → 声明层收紧为 ask（默认确认拒绝 → block）
		await expect(call("other_tool", { foo: 1 })).resolves.toMatchObject({ block: true });
		expect(confirms).toHaveLength(1);
	});

	it("非内置工具的声明层：MCP 只读放行、写/无声明弹窗（spec §3.1-7）", async () => {
		const dir = makeAgentDir();
		const { call, confirms } = makeHarness(dir, true, {
			tools: [
				toolInfo("mcp__docs__search", { path: "builtin:mcp", readOnlyHint: true }),
				toolInfo("mcp__docs__write", { path: "builtin:mcp" }),
				toolInfo("mcp__docs__edit", { path: "builtin:mcp", readOnlyHint: false }),
			],
		});

		await expect(call("mcp__docs__search", { q: "x" })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(0);
		await expect(call("mcp__docs__write", { q: "x" })).resolves.toBeUndefined();
		await expect(call("mcp__docs__edit", { q: "x" })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(2);
	});

	it("第三方盘上扩展的工具（无 annotations）→ 弹窗", async () => {
		const dir = makeAgentDir();
		const { call, confirms } = makeHarness(dir, true, {
			tools: [toolInfo("third_party_tool", { path: "/Users/x/.pi/agent/extensions/ext.ts" })],
		});

		await expect(call("third_party_tool", {})).resolves.toBeUndefined();
		expect(confirms).toHaveLength(1);
	});

	it("受信内置不受声明层影响：Percho 自研工具声明为写也直接放行", async () => {
		const dir = makeAgentDir();
		const { call, confirms } = makeHarness(dir, false, {
			tools: [
				toolInfo("channel_post", { path: "<inline:channel-watch>", readOnlyHint: false }),
				toolInfo("subagent", { path: "<sdk:subagent>", readOnlyHint: false }),
				toolInfo("todo", { path: "<sdk:todo>", readOnlyHint: true }),
			],
		});

		await expect(call("channel_post", { topic: "t", message: "m" })).resolves.toBeUndefined();
		await expect(call("subagent", { task: "x" })).resolves.toBeUndefined();
		await expect(call("todo", { todos: [] })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(0);
	});

	it("web_search 默认放行；显式规则 deny 直接 block、ask 时弹窗", async () => {
		const tools = [toolInfo("web_search", { path: "<sdk:web_search>", readOnlyHint: true })];
		const allowed = makeHarness(makeAgentDir(), false, { tools });
		await expect(allowed.call("web_search", { queries: ["a"] })).resolves.toBeUndefined();
		expect(allowed.confirms).toHaveLength(0);

		const denying = makeAgentDir();
		writeFileSync(join(denying, "permissions.json"), JSON.stringify({ rules: { web_search: "deny" } }));
		const blocked = makeHarness(denying, false, { tools });
		await expect(blocked.call("web_search", { queries: ["a"] })).resolves.toMatchObject({ block: true });

		const asking = makeAgentDir();
		writeFileSync(join(asking, "permissions.json"), JSON.stringify({ rules: { web_search: "ask" } }));
		const prompted = makeHarness(asking, false, { tools });
		await expect(prompted.call("web_search", { queries: ["a"] })).resolves.toMatchObject({ block: true });
		expect(prompted.confirms).toHaveLength(1);
	});

	it("codemode 默认放行，内部工具各自检查权限", async () => {
		const dir = makeAgentDir();
		const { call, confirms } = makeHarness(dir, true, {
			tools: [toolInfo("codemode", { path: "builtin:codemode" })],
		});

		await expect(call("codemode", { code: "1" })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(0);
	});

	it("MCP 工具也吃显式规则：规则 allow 时不弹窗、规则 deny 时直接 block", async () => {
		const dir = makeAgentDir();
		writeFileSync(
			join(dir, "permissions.json"),
			JSON.stringify({ rules: { mcp__docs__search: "allow", mcp__docs__write: "deny" } }),
		);
		const { call, confirms } = makeHarness(dir, false, {
			tools: [
				toolInfo("mcp__docs__search", { path: "builtin:mcp", readOnlyHint: true }),
				toolInfo("mcp__docs__write", { path: "builtin:mcp" }),
			],
		});

		await expect(call("mcp__docs__search", {})).resolves.toBeUndefined();
		await expect(call("mcp__docs__write", {})).resolves.toMatchObject({ block: true });
		expect(confirms).toHaveLength(0);
	});

	it("ask 走 PermissionGate：allowAlways 后同模式不再弹窗", async () => {
		const dir = makeAgentDir();
		writeFileSync(
			join(dir, "permissions.json"),
			JSON.stringify({ rules: { bash: { "*": "ask", "git *": "allow" } } }),
		);
		const extension = makePermissionGateExtension(dir);
		if (typeof extension === "function" || !("factory" in extension)) throw new Error("unexpected");
		let handler: ToolCallHandler | undefined;
		extension.factory({
			on: (_event: string, h: ToolCallHandler) => {
				handler = h;
			},
		} as unknown as ExtensionAPI);

		const confirms: string[] = [];
		const gate = new PermissionGate((req) => {
			confirms.push(req.title);
			queueMicrotask(() => gate.respond(req.id, "allowAlways"));
		});
		gate.bindSession("s1");
		const ctx = {
			ui: {
				confirm: (title: string, message: string) => gate.confirm(title, message),
			},
		} as unknown as ExtensionContext;
		const call = (command: string) =>
			handler?.(
				{ type: "tool_call", toolCallId: "tc", toolName: "bash", input: { command } } as ToolCallEvent,
				ctx,
			);

		await expect(call("npm test")).resolves.toBeUndefined();
		await expect(call("npm run build")).resolves.toBeUndefined();
		await expect(call("npm test --watch")).resolves.toBeUndefined();
		// npm run build 的模式键不同会再问一次；npm test --watch 命中已记忆的 bash: npm test* 不再问
		expect(confirms).toEqual(["bash: npm test*", "bash: npm run*"]);
	});

	it("临时区默认放行：write/edit 落 tmp 不弹窗；rm 删 tmp 目标跳过兜底；穿越/混合目标仍确认", async () => {
		const { call, confirms } = makeHarness(makeAgentDir(), false);
		await expect(call("write", { path: `${resolve(tmpdir())}/x.ts` })).resolves.toBeUndefined();
		await expect(call("edit", { path: "/tmp/y.ts" })).resolves.toBeUndefined();
		await expect(call("bash", { command: `rm -rf ${resolve(tmpdir())}/sub/` })).resolves.toBeUndefined();
		await expect(call("bash", { command: "rm -rf /tmp/a /tmp/b" })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(0);
		// 路径穿越与混合目标不被豁免（fail-safe）
		await expect(call("bash", { command: "rm -rf /tmp/../etc/perm-test" })).resolves.toMatchObject({
			block: true,
		});
		await expect(call("bash", { command: "rm -rf /tmp/a /etc/b" })).resolves.toMatchObject({ block: true });
		expect(confirms.map((c) => c.title)).toEqual(["bash: rm -rf*", "bash: rm -rf*"]);
	});

	it("自保护规则不受临时区影响：tmp 下的 permissions.json 写入仍确认（显式 ask 不被放松）", async () => {
		const { call, confirms } = makeHarness(makeAgentDir(), false);
		await expect(call("write", { path: `${resolve(tmpdir())}/permissions.json` })).resolves.toMatchObject({
			block: true,
		});
		expect(confirms).toHaveLength(1);
	});

	it("outside.temporary=ask 收紧：tmp 写与 tmp rm 目标从默认放行变确认", async () => {
		const dir = makeAgentDir();
		writeFileSync(join(dir, "permissions.json"), JSON.stringify({ outside: { temporary: "ask" } }));
		const { call, confirms } = makeHarness(dir, false);
		await expect(call("write", { path: `${resolve(tmpdir())}/x.ts` })).resolves.toMatchObject({
			block: true,
		});
		await expect(call("bash", { command: `rm -rf ${resolve(tmpdir())}/x` })).resolves.toMatchObject({
			block: true,
		});
		expect(confirms.map((c) => c.title)).toEqual([`write: ${resolve(tmpdir())}${sep}*`, "bash: rm -rf*"]);
	});

	it("outside.temporary=deny 收紧：tmp 写走确认（拒→block）；rm tmp 目标在求值层直接 block（deny 地板）", async () => {
		const dir = makeAgentDir();
		writeFileSync(join(dir, "permissions.json"), JSON.stringify({ outside: { temporary: "deny" } }));
		const { call, confirms } = makeHarness(dir, false);
		await expect(call("write", { path: "/tmp/x.ts" })).resolves.toMatchObject({ block: true });
		const rmResult = await call("bash", { command: "rm -rf /tmp/x" });
		expect(rmResult).toMatchObject({ block: true });
		expect((rmResult as ToolCallEventResult).reason).toContain("permission rule");
		expect(confirms).toHaveLength(1); // 只有 write 弹窗；bash 段 deny 地板在 evaluateBashCommand 内生效，不弹窗
	});

	it("用户显式 deny 永不被 temporary=allow 覆盖（rm -rf /tmp/precious* 直接 block 不弹窗）", async () => {
		const dir = makeAgentDir();
		writeFileSync(
			join(dir, "permissions.json"),
			JSON.stringify({ rules: { bash: { "*": "allow", "rm -rf /tmp/precious*": "deny" } } }),
		);
		const { call, confirms } = makeHarness(dir, false);
		const result = await call("bash", { command: "rm -rf /tmp/precious-data" });
		expect(result).toMatchObject({ block: true });
		expect((result as ToolCallEventResult).reason).toContain("permission rule");
		expect(confirms).toHaveLength(0);
	});

	it("projectRoot 本身在临时区：地理优先，按 temporary 语义处置（ask → 确认）", async () => {
		const dir = makeAgentDir();
		writeFileSync(join(dir, "permissions.json"), JSON.stringify({ outside: { temporary: "ask" } }));
		const root = join(dir, "proj"); // 沙箱本身在 tmpdir 下
		const { call, confirms } = makeHarness(dir, false, { projectRoot: root });
		await expect(call("write", { path: join(root, "a.ts") })).resolves.toMatchObject({ block: true });
		expect(confirms).toHaveLength(1);
	});

	it("rm 相对目标按 ctx.cwd resolve：cwd 在临时区 → 豁免；不在 → 确认", async () => {
		const inTmp = makeHarness(makeAgentDir(), false, { cwd: resolve(tmpdir()) });
		await expect(inTmp.call("bash", { command: "rm -rf sub/x" })).resolves.toBeUndefined();
		expect(inTmp.confirms).toHaveLength(0);
		const atHome = makeHarness(makeAgentDir(), false, { cwd: homedir() });
		await expect(atHome.call("bash", { command: "rm -rf sub/x" })).resolves.toMatchObject({ block: true });
		expect(atHome.confirms).toHaveLength(1);
	});
});

describe("权限模式（fullAccess = 一切放行 + 高危审计）", () => {
	it("fullAccess：ask 规则（rm -rf）放行并审计命中段；不弹窗", async () => {
		const dir = makeAgentDir();
		const { call, confirms } = makeHarness(dir, false, { mode: { current: "fullAccess" } });
		await expect(call("bash", { command: "cd /tmp && ls && rm -rf /etc/xxx" })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(0);
		const entries = readAudit(dir);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ tool: "bash", action: "ask", text: "rm -rf /etc/xxx" });
	});

	it("fullAccess：deny 规则同样降级为记录 + 放行（含自保护规则）", async () => {
		const dir = makeAgentDir();
		writeFileSync(
			join(dir, "permissions.json"),
			JSON.stringify({ rules: { bash: { "*": "allow", "git push *": "deny" } } }),
		);
		const { call, confirms } = makeHarness(dir, false, { mode: { current: "fullAccess" } });
		await expect(call("bash", { command: "git push origin main" })).resolves.toBeUndefined();
		await expect(call("write", { path: "/somewhere/auth.json" })).resolves.toBeUndefined();
		expect(confirms).toHaveLength(0);
		const entries = readAudit(dir);
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({ tool: "bash", action: "deny", text: "git push origin main" });
		expect(entries[1]).toMatchObject({ tool: "write", action: "ask" });
	});

	it("fullAccess：普通命令放行且无审计行", async () => {
		const dir = makeAgentDir();
		const { call } = makeHarness(dir, false, { mode: { current: "fullAccess" } });
		await expect(call("bash", { command: "ls" })).resolves.toBeUndefined();
		await expect(call("read", { path: "/etc/hosts" })).resolves.toBeUndefined();
		expect(readAudit(dir)).toHaveLength(0);
	});

	it("fullAccess：界外写审计带 boundary 与 resolve 后绝对路径；项目记忆命中不记（口径一致）", async () => {
		const dir = makeAgentDir();
		// bash 全 ask + 记忆已放行 npm test*：default 档下记忆命中本就不弹窗，fullAccess 也不应记审计
		writeFileSync(join(dir, "permissions.json"), JSON.stringify({ rules: { bash: { "*": "ask" } } }));
		const root = join(dir, "proj");
		mkdirSync(root, { recursive: true });
		writeFileSync(
			workspaceConfigPath(dir),
			JSON.stringify({
				version: 1,
				projects: { [root]: { roots: [], allowed: ["bash: npm test*"] } },
			}),
		);
		const { call } = makeHarness(dir, false, { projectRoot: root, mode: { current: "fullAccess" } });
		// 记忆命中：不记审计
		await expect(call("bash", { command: "npm test --watch" })).resolves.toBeUndefined();
		expect(readAudit(dir)).toHaveLength(0);
		// 界外写：审计 boundary + resolve 后绝对路径
		await expect(call("write", { path: "../../../escape-audit.ts" })).resolves.toBeUndefined();
		// 未记忆的 ask：审计命中段（整串）
		await expect(call("bash", { command: "npm run build" })).resolves.toBeUndefined();
		const entries = readAudit(dir);
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({
			tool: "write",
			action: "ask",
			boundary: "outside-write",
			text: resolve(root, "../../../escape-audit.ts"),
		});
		expect(entries[1]).toMatchObject({ tool: "bash", action: "ask", text: "npm run build" });
	});

	it("fullAccess：enabled=false 逃生舱仍在（无审计，整体放行）", async () => {
		const dir = makeAgentDir();
		writeFileSync(join(dir, "permissions.json"), JSON.stringify({ enabled: false }));
		const { call } = makeHarness(dir, false, { mode: { current: "fullAccess" } });
		await expect(call("bash", { command: "rm -rf /" })).resolves.toBeUndefined();
		expect(readAudit(dir)).toHaveLength(0);
	});

	it("default 回归：无 getMode 时行为与现状一致（deny block / ask confirm）", async () => {
		const dir = makeAgentDir();
		writeFileSync(
			join(dir, "permissions.json"),
			JSON.stringify({ rules: { bash: { "*": "allow", "git push *": "deny", "rm -rf *": "ask" } } }),
		);
		const { call, confirms } = makeHarness(dir, false);
		await expect(call("bash", { command: "git push origin main" })).resolves.toMatchObject({ block: true });
		await expect(call("bash", { command: "rm -rf /etc/x" })).resolves.toMatchObject({ block: true });
		expect(confirms).toHaveLength(1);
		expect(readAudit(dir)).toHaveLength(0);
	});

	it("模式切换即时生效：同 holder default→fullAccess→default，行为逐调用跟随", async () => {
		const dir = makeAgentDir();
		const mode: PermissionModeRef = { current: "default" };
		const { call, confirms } = makeHarness(dir, false, { mode });
		await expect(call("bash", { command: "rm -rf /etc/x" })).resolves.toMatchObject({ block: true });
		mode.current = "fullAccess";
		await expect(call("bash", { command: "rm -rf /etc/x" })).resolves.toBeUndefined();
		mode.current = "default";
		await expect(call("bash", { command: "rm -rf /etc/x" })).resolves.toMatchObject({ block: true });
		expect(confirms).toHaveLength(2);
		const entries = readAudit(dir);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ action: "ask", tool: "bash" });
	});
});

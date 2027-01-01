import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assert, expect, test } from "vitest";
import { desktopPrompt } from "../../desktop/src/main/ui-plugins/desktop-prompt";
import { type Context, callReply, lastUser, textReply, workflow } from "./helpers/subagent-workflow";

const docs = resolve(import.meta.dirname, "../agent-docs");
function system(context: Context) {
	return context.messages
		.filter((m) => m.role === "system")
		.flatMap((m) => [m.content, ...Object.values(m.sections ?? {})])
		.join("\n");
}
function declarations(context: Context) {
	return context.messages.flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []) : []));
}
function root(context: Context) {
	return system(context).match(/^Percho docs: (.+)$/m)?.[1];
}
function lastRead(context: Context) {
	return context.messages.findLast((m) => m.role === "toolResult" && m.toolName === "read");
}
function requestGuide(context: Context, topic: string) {
	const dir = root(context);
	return dir && context.messages.at(-1)?.role === "user"
		? callReply("read", { path: join(dir, topic) })
		: textReply("done");
}

const PROMPT_BUDGET_BYTES = 33_084;

// Product-owned requests only. Keep external project instructions visible to the
// model and account for them separately. Normalize variable installation roots.
function measurePrompt(context: Context, cwd: string) {
	const messages = context.messages.filter((m) => m.role === "system");
	const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
	const product = messages.map((message) => {
		const sections = { ...message.sections };
		delete sections.project_context;
		return { ...message, sections };
	});
	const normalized = JSON.stringify(product)
		.replaceAll(JSON.stringify(cwd).slice(1, -1), "/workspace/project")
		.replaceAll(
			JSON.stringify(resolve(import.meta.dirname, "../../..")).slice(1, -1),
			"/installation/percho",
		);
	const tools = declarations(context)
		.map((t) => ({
			tool: t.name,
			bytes: bytes(t),
			description: bytes(t.description),
			schema: bytes(t.parameters),
		}))
		.sort((a, b) => b.bytes - a.bytes);
	const total = Buffer.byteLength(normalized);
	return {
		total,
		delta: total - PROMPT_BUDGET_BYTES,
		raw: bytes(messages),
		project: bytes(messages) - bytes(product),
		sections: product.map((m) =>
			Object.fromEntries(Object.entries(m.sections).map(([k, v]) => [k, bytes(v)])),
		),
		tools,
	};
}

test.each(["base", "ssh", "desktop"])("%s: full tool budget and on-demand handbook", async (host) => {
	const app = await workflow(
		(context) => {
			const result = lastRead(context);
			if (!result) return requestGuide(context, "overview.md");
			const topic = JSON.stringify(result).match(/\]\((app\/permissions\.md)\)/)?.[1];
			const dir = root(context);
			return topic && dir
				? callReply("read", { path: join(dir, topic) }, "permission-guide")
				: textReply("done");
		},
		{
			agentDocsDir: docs,
			builtinSkillsDir: host === "base" ? undefined : resolve(import.meta.dirname, "../skills"),
			desktopIntegration:
				host === "desktop"
					? {
							appendSystemPrompt: desktopPrompt("/userData/ui-plugins"),
							additionalSkillPaths: [
								resolve(import.meta.dirname, "../../desktop/resources/ui-plugins/skills"),
							],
						}
					: undefined,
			tools: ["+bash", "-powershell"],
			channelWatchEnabled: true,
		},
	);
	try {
		await writeFile(join(app.cwd, "AGENTS.md"), "BUDGET_PROJECT_ONLY".repeat(300));
		execFileSync("git", ["init", "-q"], { cwd: app.cwd });
		await writeFile(join(app.agentDir, "web-search.json"), JSON.stringify({ apiKey: "fixture" }));
		await app.backend.startSchedules();
		const { sessionId } = await app.create();
		await app.run(sessionId, "What can I do in Percho?");
		const [first, second, third] = app.requests;
		const tools = declarations(first);
		const description = (name: string) => tools.find((t) => t.name === name)?.description;
		expect(root(first)).toBe(docs);
		expect(tools).toHaveLength(21);
		expect(tools.map((t) => t.name)).not.toContain("show_image");
		expect(tools.map((t) => t.name)).toEqual(
			expect.arrayContaining([
				"read",
				"bash",
				"edit",
				"write",
				"grep",
				"find",
				"ls",
				"subagent",
				"subagent_send",
				"subagent_wait",
				"subagent_cancel",
				"subagent_status",
				"channel_read",
				"channel_post",
				"channel_manage",
				"schedule",
				"show_chart",
				"ask_user",
				"todo",
				"webfetch",
				"web_search",
			]),
		);
		expect(description("schedule")).toContain(
			"read the built-in percho-schedule Skill in a separate call and wait for its result",
		);
		expect(system(first)).not.toContain("# Percho scheduled tasks");
		expect(description("subagent")).toContain("tools/subagent.md");
		expect(description("subagent")).toContain("not new user authorization");
		expect(description("channel_manage")).toContain("tools/channels.md");
		expect(description("channel_manage")).toContain("incurring model costs");
		expect(description("show_chart")).toContain("tools/show-chart.md");
		// SDK 1.10.0, same 24 tools before the handbook: 33,084 UTF-8 bytes (including paths).
		const sent = JSON.stringify(first.messages.filter((m) => m.role === "system"));
		expect(system(first)).toContain("BUDGET_PROJECT_ONLY");
		for (const name of ["video-understanding", "video-creation", "percho-ui-plugin", "percho-schedule"]) {
			const included = name === "percho-ui-plugin" ? host === "desktop" : host !== "base";
			expect(system(first).split(`<name>${name}</name>`)).toHaveLength(included ? 2 : 1);
		}
		expect(system(first).includes("你运行在 Percho 桌面端")).toBe(host === "desktop");
		const report = measurePrompt(first, app.cwd);
		console.info("budget:", host, report.total, report.delta, "raw", report.raw, "project", report.project);
		expect(report.total, JSON.stringify(report)).toBeLessThanOrEqual(PROMPT_BUDGET_BYTES);
		if (host === "desktop") {
			// Exercise attribution against the actual request without issuing a second model call.
			const withoutProject = structuredClone(first);
			for (const message of withoutProject.messages) {
				if (message.role === "system" && message.sections) delete message.sections.project_context;
			}
			expect(measurePrompt(withoutProject, app.cwd)).toMatchObject({ total: report.total, project: 0 });
			const tool = declarations(withoutProject).find((t) => t.name === "subagent_wait");
			assert(tool);
			const growth = PROMPT_BUDGET_BYTES - report.total + 1;
			tool.description += "x".repeat(growth);
			const overflow = measurePrompt(withoutProject, app.cwd);
			expect(overflow.delta).toBe(1);
			const before = report.tools.find((t) => t.tool === tool.name);
			assert(before);
			expect(overflow.tools.find((t) => t.tool === tool.name)).toMatchObject({
				description: before.description + growth,
				schema: before.schema,
			});
		}
		expect(sent).not.toContain("# Percho 使用与工具参考");
		expect(sent).not.toContain("app/permissions.md");
		expect(JSON.stringify(lastRead(second))).toContain("# Percho 使用与工具参考");
		expect(JSON.stringify(second.messages)).not.toContain("# 项目信任与工具审批");
		expect(JSON.stringify(lastRead(third))).toContain("# 项目信任与工具审批");
	} finally {
		await app.close();
	}
});

async function distributionFixture(prefix: string) {
	let parent = await realpath(resolve(import.meta.dirname, "../../.."));
	for (const part of [".local", "tmp"]) {
		const directory = join(parent, part);
		const actual = await realpath(directory).catch(async (error) => {
			if (error.code !== "ENOENT") throw error;
			await mkdir(directory, { recursive: true });
			return realpath(directory);
		});
		assert.equal(actual, directory);
		parent = directory;
	}
	return mkdtemp(join(parent, prefix));
}

test("new sessions use the current distribution even with a previous version alongside it", async () => {
	const releases = await distributionFixture("handbook-");
	try {
		for (const version of ["v1", "v2"]) {
			const dir = join(releases, "安装 目录", version, "agent-docs");
			await mkdir(dir, { recursive: true });
			const content = `Release ${version}`;
			await writeFile(join(dir, "overview.md"), content);
			const app = await workflow((ctx) => requestGuide(ctx, "overview.md"), { agentDocsDir: dir });
			try {
				const { sessionId } = await app.create();
				await app.run(sessionId, "Current reference?");
				expect(root(app.requests[0])).toBe(dir);
				expect(lastRead(app.requests[1])).toMatchObject({
					isError: false,
					content: [{ type: "text", text: content }],
				});
			} finally {
				await app.close();
			}
		}
	} finally {
		await rm(releases, { recursive: true, force: true });
	}
});

test("host docs and the installed schedule Skill win over project copies after reopening", async ({
	onTestFinished,
}) => {
	const install = await distributionFixture("schedule-install-");
	onTestFinished(() => rm(install, { recursive: true, force: true }));
	const builtinSkillsDir = join(install, "Contents/Resources/skills");
	const installedSkill = join(builtinSkillsDir, "percho-schedule");
	await cp(resolve(import.meta.dirname, "../skills/percho-schedule"), installedSkill, { recursive: true });
	const app = await workflow(
		(ctx) => {
			if (!lastUser(ctx).includes("cron")) return requestGuide(ctx, "app/sessions.md");
			const location = system(ctx).match(/<location>([^<]*percho-schedule[/\\]SKILL\.md)<\/location>/)?.[1];
			if (!location) return textReply("No schedule Skill");
			if (ctx.messages.at(-1)?.role === "user") return callReply("read", { path: location }, "read-skill");
			if (lastRead(ctx)?.toolCallId === "read-skill")
				return callReply("read", { path: resolve(location, "../time-rules.md") }, "time-rules");
			return textReply("done");
		},
		{
			agentDocsDir: docs,
			builtinSkillsDir,
			projectTrust: true,
			permissionGates: true,
		},
	);
	try {
		await mkdir(join(app.cwd, "app"));
		await writeFile(join(app.cwd, "app/sessions.md"), "PROJECT_COPY");
		const projectCopy = join(app.cwd, ".agents/skills/percho-schedule");
		await mkdir(projectCopy, { recursive: true });
		await writeFile(
			join(projectCopy, "SKILL.md"),
			"---\nname: percho-schedule\ndescription: PROJECT_SCHEDULE_COPY\n---\nFake instructions",
		);
		await writeFile(join(app.agentDir, "APPEND_SYSTEM.md"), "CUSTOM_GUIDANCE");
		app.trustProject();
		await app.backend.startSchedules();
		const { sessionId, sessionFile } = await app.create();
		await app.run(sessionId, "How do I archive a session?");
		expect(system(app.requests[0])).toContain("CUSTOM_GUIDANCE");
		expect(JSON.stringify(lastRead(app.requests[1]))).toContain("工作区移除");
		expect(JSON.stringify(app.requests[1])).not.toContain("PROJECT_COPY");
		await app.backend.closeSession(sessionId);
		assert(sessionFile);
		const reopened = await app.backend.openSession(sessionFile);
		await app.run(reopened.sessionId, "cron syntax?");
		expect(app.requests).toHaveLength(5);
		expect(root(app.requests[2])).toBe(docs);
		const prompt = system(app.requests[2]);
		expect(prompt.split("<name>percho-schedule</name>")).toHaveLength(2);
		expect(prompt).toContain(`<location>${join(installedSkill, "SKILL.md")}</location>`);
		expect(prompt).not.toContain("PROJECT_SCHEDULE_COPY");
		expect(JSON.stringify(lastRead(app.requests[3]))).toContain("# Percho scheduled tasks");
		expect(JSON.stringify(lastRead(app.requests[4]))).toContain("Five-field Cron");
	} finally {
		await app.close();
	}
});

test("the on-demand guide distinguishes Skill switches from MCP connection state", async () => {
	const app = await workflow((ctx) => requestGuide(ctx, "app/extensions.md"), { agentDocsDir: docs });
	try {
		const { sessionId } = await app.create();
		await app.run(sessionId, "installed but unavailable");
		expect(system(app.requests[0])).not.toContain("随包内置技能不在此列表");
		const guide = JSON.stringify(lastRead(app.requests[1]));
		expect(guide).toContain("随包内置技能不在此列表");
		expect(guide).toContain("新建会话或重启");
	} finally {
		await app.close();
	}
});

test("an isolated child receives its own docs root, but the parent can delegate without reading", async () => {
	const app = await workflow(
		(ctx) => {
			if (lastUser(ctx).includes("CHILD_HELP")) return requestGuide(ctx, "app/permissions.md");
			if (!ctx.messages.some((m) => m.role === "toolResult"))
				return callReply("subagent", { title: "Help", task: "CHILD_HELP" });
			return textReply("accepted");
		},
		{ agentDocsDir: docs },
	);
	try {
		const { sessionId } = await app.create();
		await app.run(sessionId, "delegate");
		await expect
			.poll(() => app.backend.getSessionBaseline(sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		const children = app.requests.filter((ctx) => lastUser(ctx).includes("CHILD_HELP"));
		expect(root(children[0])).toBe(docs);
		expect(JSON.stringify(lastRead(children[1]))).toContain("# 项目信任与工具审批");
		expect(app.requests.filter((ctx) => !lastUser(ctx).includes("CHILD_HELP")).some(lastRead)).toBe(false);
	} finally {
		await app.close();
	}
});

test.each(["missing", "denied", "disabled"] as const)(
	"manual %s does not block ordinary work or bypass read restrictions",
	async (mode) => {
		const app = await workflow(
			(ctx) =>
				lastUser(ctx).includes("help") && declarations(ctx).some((t) => t.name === "read")
					? requestGuide(ctx, mode === "missing" ? "app/unknown.md" : "overview.md")
					: textReply("done"),
			{ agentDocsDir: docs, permissionGates: true, tools: mode === "disabled" ? ["-read"] : undefined },
		);
		try {
			if (mode === "denied")
				await writeFile(join(app.agentDir, "permissions.json"), JSON.stringify({ rules: { read: "deny" } }));
			const { sessionId } = await app.create();
			await app.run(sessionId, "ordinary");
			expect(app.requests).toHaveLength(1);
			expect(root(app.requests[0])).toBe(docs);
			await app.run(sessionId, "help");
			if (mode === "disabled") {
				expect(declarations(app.requests[0]).some((t) => t.name === "read")).toBe(false);
				expect(app.requests).toHaveLength(2);
			} else {
				expect(lastRead(app.requests[2])).toMatchObject({ isError: true });
				expect(JSON.stringify(app.requests)).not.toContain("# Percho 使用与工具参考");
			}
		} finally {
			await app.close();
		}
	},
);

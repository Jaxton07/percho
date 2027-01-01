import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { assert, expect, it, vi } from "vitest";
import type { PiBackend } from "../src/pi-backend";
import { latch, mcpWire, offlineModel, withMcpSession } from "./mcp-session-fixture";

async function sampleId(backend: PiBackend, sessionId: string) {
	const skillId = (await backend.getLoadedResources(sessionId)).skills.find((s) => s.name === "sample")?.id;
	assert(skillId);
	return skillId;
}

function install(agent: string) {
	const dir = join(agent, "skills", "sample");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "SKILL.md"),
		"---\nname: sample\ndescription: Visible sample skill\n---\nSAMPLE_BODY\n",
	);
}

it("updates the next real request and menus without applying pending MCP changes", async () => {
	const wire = mcpWire();
	const connect = vi.fn(() => wire.client);
	await withMcpSession(
		{ demo: { command: "unused", exposure: "direct" } },
		connect,
		async ({ agent, backend, cwd, open }) => {
			install(agent);
			const { createExecutionHandlers } = await import("../src/execution-handlers");
			const api = createExecutionHandlers(backend);
			const session = await open();
			const { sessionId } = session;
			const model = offlineModel(session);
			const prompts: string[] = [];
			const stream = session.agent.streamFunction;
			session.agent.streamFunction = (model, context, options) => {
				prompts.push(JSON.stringify(getCurrentSystemMessage(context.messages)));
				return stream(model, context, options);
			};
			await model.prompt();
			expect(prompts.at(-1)).toContain("Visible sample skill");
			const skillId = await sampleId(backend, sessionId);
			const toggle = (enabled: boolean) => api.setSkillEnabled({ sessionId, skillId, enabled });
			expect(connect).toHaveBeenCalledTimes(1);
			expect(session.getActiveToolNames()).toContain("mcp__demo__echo");
			await api.mcpConfigUpsert({ scope: "user", name: "demo", enabled: false });
			const toolsBefore = session.agent.state.tools;
			expect(await toggle(false)).toMatchObject({
				skills: expect.arrayContaining([expect.objectContaining({ name: "sample", enabled: false })]),
				pending: [],
				failed: [],
			});
			expect(session.agent.state.tools).toBe(toolsBefore);
			const command = expect.objectContaining({ name: "skill:sample" });
			expect(await backend.listSlashCommands(sessionId)).not.toContainEqual(command);
			expect(await backend.listSlashCommandsForCwd(cwd)).not.toContainEqual(command);
			expect((await model.prompt("mcp__demo__echo")).text).toContain("mcp-wire-echo");
			expect(prompts[1]).not.toContain("Visible sample skill");
			const next = await open();
			await offlineModel(next).prompt();
			expect(next.getActiveToolNames()).not.toContain("mcp__demo__echo");
			expect(next.systemPrompt).not.toContain("Visible sample skill");
			expect(
				(await backend.getLoadedResources(next.sessionId)).skills.find((s) => s.name === "sample")?.enabled,
			).toBe(false);
			await toggle(true);
			await model.prompt();
			expect(prompts.at(-1)).toContain("Visible sample skill");
			expect(await backend.listSlashCommands(next.sessionId)).toContainEqual(command);
			expect(connect).toHaveBeenCalledTimes(1);
		},
	);
}, 15000);

it("waits for manual compaction before rebuilding and reports a failed idle refresh without undoing the save", async () => {
	await withMcpSession({}, undefined, async ({ agent, backend, open }) => {
		install(agent);
		const session = await open();
		const { sessionId } = session;
		const skillId = await sampleId(backend, sessionId);
		const toggle = (enabled: boolean) => backend.setSkillEnabled({ sessionId, skillId, enabled });
		offlineModel(session);
		session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 50 } });
		await session.prompt("first topic ".repeat(100));
		await session.prompt("second topic ".repeat(100));
		const stream = session.agent.streamFunction;
		const block = latch();
		const started = latch();
		session.agent.streamFunction = async (...args) => {
			started.resolve();
			await block.promise;
			return stream(...args);
		};
		const compact = session.compact();
		try {
			await Promise.race([started.promise, compact]);
			expect(session.isCompacting).toBe(true);
			expect((await toggle(false)).pending).toEqual([sessionId]);
			expect(session.systemPrompt).toContain("Visible sample skill");
		} finally {
			block.resolve();
			await compact;
		}
		await vi.waitFor(() => expect(session.systemPrompt).not.toContain("Visible sample skill"));
		vi.spyOn(session, "refreshSkillPrompt").mockImplementationOnce(() => {
			throw new Error("fixture refresh error");
		});
		const result = await toggle(true);
		expect(result.failed).toEqual([sessionId]);
		expect(result.skills.find((s) => s.name === "sample")?.enabled).toBe(true);
		expect((await open()).systemPrompt).toContain("Visible sample skill");
	});
}, 15000);

it("rejects disabled commands and old references during a run, then applies only the last choice", async () => {
	await withMcpSession({}, undefined, async ({ agent, backend, open }) => {
		install(agent);
		const session = await open();
		const { sessionId } = session;
		const model = offlineModel(session);
		const skillId = await sampleId(backend, sessionId);
		const id = (await backend.listSlashCommands(sessionId)).find((c) => c.name === "skill:sample")?.skillId;
		assert(id);
		const toggle = (enabled: boolean) => backend.setSkillEnabled({ sessionId, skillId, enabled });
		const block = latch();
		const started = latch();
		const stream = session.agent.streamFunction;
		session.agent.streamFunction = async (...args) => {
			started.resolve();
			await block.promise;
			return stream(...args);
		};
		const refreshed = vi.fn();
		backend.onSkillRefresh(refreshed);
		const run = model.prompt();
		try {
			await started.promise;
			expect((await toggle(false)).pending).toEqual([sessionId]);
			await toggle(true);
			const saved = await toggle(false);
			expect(saved.skills.find((skill) => skill.id === skillId)).toMatchObject({
				enabled: false,
				loaded: true,
			});
			expect(session.systemPrompt).toContain("Visible sample skill");
			expect(await backend.listSlashCommands(sessionId)).not.toContainEqual(
				expect.objectContaining({ skillId: id }),
			);
			await expect(backend.prompt(sessionId, "/skill:sample args")).rejects.toThrow(/unavailable/i);
			await expect(
				backend.prompt(sessionId, "", undefined, {
					version: 1,
					parts: [{ type: "skill", id, label: "sample" }],
				}),
			).rejects.toThrow(/unavailable/i);
		} finally {
			block.resolve();
			await run;
		}
		expect(model.requests).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(refreshed).toHaveBeenCalledExactlyOnceWith({ sessionId, failed: false }));
		await vi.waitFor(() => expect(session.systemPrompt).not.toContain("Visible sample skill"));
		expect(
			(await backend.getLoadedResources(sessionId)).skills.find((skill) => skill.id === skillId),
		).toMatchObject({ enabled: false, loaded: false });
		await expect(backend.prompt(sessionId, "/skill:sample")).rejects.toThrow(/unavailable/i);
		const resume = latch();
		const generating = latch();
		session.agent.streamFunction = async (...args) => {
			generating.resolve();
			await resume.promise;
			return stream(...args);
		};
		await backend.prompt(sessionId, "/skill:unknown");
		try {
			await generating.promise;
			expect((await toggle(true)).pending).toEqual([sessionId]);
			expect(await backend.listSlashCommands(sessionId)).not.toContainEqual(
				expect.objectContaining({ skillId: id }),
			);
		} finally {
			resume.resolve();
			await session.waitForIdle();
		}
		expect(model.requests).toHaveBeenCalledTimes(2);
		expect(await backend.listSlashCommands(sessionId)).toContainEqual(
			expect.objectContaining({ skillId: id }),
		);
		await backend.prompt(sessionId, "/skill:sample again");
		await session.waitForIdle();
		expect(JSON.stringify(session.messages.findLast((message) => message.role === "user"))).toContain(
			"SAMPLE_BODY",
		);
	});
}, 15000);

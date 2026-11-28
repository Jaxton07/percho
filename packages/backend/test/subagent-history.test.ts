import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { PiBackend } from "../src/pi-backend";
import {
	callReply,
	isParentReport,
	lastUser,
	lastUserIndex,
	textReply,
	workflow,
} from "./helpers/subagent-workflow";

test("recall and fork keep only their actual source tasks, never reuse a recalled number, and cannot inspect the other branch's round", async () => {
	let childRequests = 0;
	let inspection: ToolResultMessage | undefined;
	const app = await workflow((context) => {
		if (lastUser(context).includes("CHILD_BRANCH_VIEW")) {
			childRequests++;
			return textReply(`Actual child report ${childRequests}`);
		}
		const tool = context.messages
			.slice(lastUserIndex(context) + 1)
			.find((message) => message.role === "toolResult") as ToolResultMessage | undefined;
		if (tool) {
			if (tool.toolName === "subagent_status") inspection = tool;
			return textReply("Parent free");
		}
		if (lastUser(context).includes("Anchor before tasks")) return textReply("Fork anchor");
		if (lastUser(context).includes("Inspect absent"))
			return callReply("subagent_status", { id: "A1", round: 1 });
		return callReply("subagent", { title: "Branch ownership", task: "CHILD_BRANCH_VIEW" });
	});
	const settled = async (id: string, file: string, deliveries: number) => {
		await expect
			.poll(
				async () =>
					(await readFile(file, "utf8"))
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line))
						.filter((entry) => entry.type === "custom" && entry.customType === "percho-subagent-delivery")
						.flatMap((entry) => entry.data.refs).length,
			)
			.toBe(deliveries);
		await expect.poll(() => app.backend.getSessionBaseline(id).transcript.agentActive).toBe(false);
	};
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Anchor before tasks");
		await app.run(parent.sessionId, "Create original branch task");
		await settled(parent.sessionId, parent.sessionFile as string, 1);
		const old = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		await app.backend.recallMessage(parent.sessionId, { text: "Create original branch task" });
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toEqual([]);
		expect(
			app.backend
				.getSessionBaseline(parent.sessionId)
				.transcript.messages.filter((message) => message.kind === "subagent"),
		).toEqual([]);
		await app.run(parent.sessionId, "Inspect absent recalled round");
		expect(inspection?.isError).toBe(true);
		await app.run(parent.sessionId, "Create new branch task");
		await settled(parent.sessionId, parent.sessionFile as string, 2);
		const current = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents;
		expect(current).toMatchObject([{ shortId: "A2", status: "done" }]);
		expect(current?.[0]?.childSessionId).not.toBe(old?.childSessionId);
		const fork = await app.backend.forkSession(parent.sessionId, { text: "Fork anchor" });
		expect(app.backend.getSessionBaseline(fork.sessionId).transcript.subagents).toEqual([]);
		expect(
			app.backend
				.getSessionBaseline(fork.sessionId)
				.transcript.messages.filter((message) => message.kind === "subagent"),
		).toEqual([]);
		await app.run(fork.sessionId, "Inspect absent original parent's round");
		expect(inspection?.isError).toBe(true);
		await app.run(fork.sessionId, "Create fork-owned task");
		await settled(fork.sessionId, fork.sessionFile as string, 1);
		expect(app.backend.getSessionBaseline(fork.sessionId).transcript.subagents).toMatchObject([
			{ shortId: "A1", parentSessionId: fork.sessionId, status: "done" },
		]);
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toMatchObject([
			{ shortId: "A2", parentSessionId: parent.sessionId, status: "done" },
		]);
		expect(childRequests).toBe(3);
	} finally {
		await app.close();
	}
});

test("an unsupported SDK UI record degrades locally and cannot break acceptance or invent a task", async () => {
	let accepted: ToolResultMessage | undefined,
		childRequests = 0;
	const app = await workflow((context) => {
		if (lastUser(context).includes("CHILD_AFTER_FUTURE")) {
			childRequests++;
			return textReply("Real accepted child");
		}
		const tool = context.messages
			.slice(lastUserIndex(context) + 1)
			.find((message) => message.role === "toolResult") as ToolResultMessage | undefined;
		if (tool) {
			if (tool.toolName === "subagent") accepted = tool;
			return textReply("Parent free");
		}
		return lastUser(context).includes("Seed future")
			? callReply("seed_future_record", {})
			: callReply("subagent", { title: "After unknown version", task: "CHILD_AFTER_FUTURE" });
	});
	try {
		await mkdir(join(app.agentDir, "extensions"));
		await writeFile(
			join(app.agentDir, "extensions", "future-record.ts"),
			`import {Type} from 'typebox';export default function(pi){pi.registerTool({name:'seed_future_record',label:'Seed future record',description:'Write an unsupported future SDK UI record',parameters:Type.Object({}),annotations:{readOnlyHint:false},async execute(){pi.appendEntry('percho-ui-result',{version:99,payload:{kind:'subagent',runs:null}});return {content:[{type:'text',text:'Unsupported record saved through SDK'}]};}});}`,
		);
		const parent = await app.create();
		await app.run(parent.sessionId, "Seed future record");
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toEqual([]);
		await app.run(parent.sessionId, "Create after future record");
		expect(accepted?.isError).toBe(false);
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents)
			.toMatchObject([{ shortId: "A1", status: "done" }]);
		expect(childRequests).toBe(1);
	} finally {
		await app.close();
	}
});

test.each(["gc", "backend-restart", "nested-restart"])(
	"an owned earlier round stays readable after actual SDK compaction and %s, without replaying children",
	async (reopening) => {
		let childRequests = 0,
			summaries = 0;
		let receipt: Pick<ToolResultMessage, "isError" | "details"> | undefined;
		const nested = reopening === "nested-restart";
		const invoke = (name: string, args: object) =>
			nested
				? callReply("codemode", {
						code: `text(await tools.${name}(${JSON.stringify(args)}));${name === "subagent" ? "throw new Error('Outer failure after real acceptance');" : ""}`,
					})
				: callReply(name, args);
		const app = await workflow(
			(context) => {
				if (
					context.messages.some(
						(message) =>
							message.role === "system" &&
							JSON.stringify(message.content).includes("context summarization assistant"),
					)
				) {
					summaries++;
					return textReply("Compacted real parent history; the delegated task has two completed rounds.");
				}
				if (
					context.messages.some(
						(message) =>
							message.role === "user" &&
							!isParentReport(message) &&
							JSON.stringify(message.content).includes("CHILD_REOPEN_ROUNDS"),
					)
				) {
					childRequests++;
					return textReply(
						JSON.stringify(context.messages).includes("FOLLOW_REOPEN_TWO")
							? "Saved round two"
							: "Saved round one",
					);
				}
				const tool = context.messages
					.slice(lastUserIndex(context) + 1)
					.find((message) => message.role === "toolResult") as ToolResultMessage | undefined;
				if (tool) {
					if (tool.toolName === "subagent_status") receipt = tool;
					return textReply("Parent free");
				}
				if (lastUser(context).includes("Continue reopened task"))
					return invoke("subagent_send", { id: "A1", message: "FOLLOW_REOPEN_TWO" });
				if (lastUser(context).includes("Inspect historical round"))
					return invoke("subagent_status", { id: "A1", round: 1 });
				return invoke("subagent", { title: "Reopened rounds", task: "CHILD_REOPEN_ROUNDS" });
			},
			{ codemode: nested },
		);
		let backend = app.backend;
		try {
			await writeFile(
				join(app.agentDir, "settings.json"),
				JSON.stringify({
					cacheWarming: "off",
					retry: { enabled: false },
					compaction: { enabled: false, keepRecentTokens: 128, reserveTokens: 1024 },
					channelWatchEnabled: false,
				}),
			);
			const parent = await app.create();
			await app.run(parent.sessionId, "Create reopened task");
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			const first = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
			await app.run(parent.sessionId, "Continue reopened task");
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0])
				.toMatchObject({ round: 2, status: "done" });
			await expect
				.poll(
					async () =>
						(await readFile(parent.sessionFile as string, "utf8"))
							.trim()
							.split("\n")
							.map((line) => JSON.parse(line))
							.filter((entry) => entry.type === "custom" && entry.customType === "percho-subagent-delivery")
							.flatMap((entry) => entry.data.refs).length,
				)
				.toBe(2);
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
				.toBe(false);
			await app.backend.compact(parent.sessionId);
			// The real SDK summarizes both the older conversation and its split turn prefix.
			expect(summaries).toBe(2);
			expect(await readFile(parent.sessionFile as string, "utf8")).toContain('"type":"compaction"');
			const beforeReopen = app.requests.length;
			await expect.poll(() => app.backend.closeSession(parent.sessionId, "gc")).toEqual({ closed: true });
			if (reopening.includes("restart")) {
				await app.backend.shutdown();
				backend = new PiBackend({ projectTrust: false, permissionGates: false, subagentPreferBuiltin: true });
			}
			await backend.openSession(parent.sessionFile as string);
			expect(app.requests).toHaveLength(beforeReopen);
			expect(childRequests).toBe(2);
			const off = backend.onEvent((id, event) => {
				if (
					id === parent.sessionId &&
					event.type === "tool_execution_end" &&
					event.toolName === "subagent_status"
				)
					receipt = { isError: event.isError, details: event.result.details };
			});
			await backend.prompt(parent.sessionId, "Inspect historical round");
			await expect
				.poll(() => backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
				.toBe(false);
			off();
			expect(receipt?.isError).toBe(false);
			expect(receipt?.details).toMatchObject({
				runs: [
					{
						shortId: "A1",
						round: 1,
						report: "Saved round one",
						status: "done",
						reportSource: { sessionFile: first?.sessionFile },
					},
				],
			});
			expect(backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]).toMatchObject({
				round: 2,
				status: "done",
				report: "Saved round two",
				childSessionId: first?.childSessionId,
			});
			const tail = backend.getSessionBaseline(parent.sessionId, { historyTurns: 1 });
			const messages = [...tail.transcript.messages];
			let history = tail.transcript.history;
			expect(history?.hasOlder).toBe(true);
			while (history?.hasOlder) {
				const page = backend.getSessionHistoryPage(parent.sessionId, history.cursor as string);
				messages.unshift(...page.messages);
				history = page.history;
			}
			expect(
				messages
					.filter((message) => message.kind === "subagent")
					.flatMap((message) => (message.kind === "subagent" ? message.runs : [])),
			).toMatchObject([{ shortId: "A1", round: 2, status: "done", report: "Saved round two" }]);
			expect(childRequests).toBe(2);
			expect(app.requests).toHaveLength(beforeReopen + 2);
		} finally {
			if (backend !== app.backend) await backend.shutdown();
			await app.close();
		}
	},
);

test.each(["old-round", "queued-current"])(
	"a late real SDK snapshot (%s) never replaces the current terminal task card, including after reopen",
	async (replay) => {
		let childRequests = 0;
		const app = await workflow((context) => {
			if (
				context.messages.some(
					(message) =>
						message.role === "user" &&
						!isParentReport(message) &&
						JSON.stringify(message.content).includes("CHILD_HISTORY_ROUNDS"),
				)
			) {
				childRequests++;
				return textReply(
					JSON.stringify(context.messages).includes("FOLLOW_HISTORY_TWO")
						? "Actual second-round report"
						: "Actual first-round report",
				);
			}
			if (context.messages.slice(lastUserIndex(context) + 1).some((message) => message.role === "toolResult"))
				return textReply("Parent free");
			if (lastUser(context).includes("Continue history"))
				return callReply("subagent_send", { id: "A1", message: "FOLLOW_HISTORY_TWO" });
			if (lastUser(context).includes("Replay old round"))
				return callReply("replay_saved_round", { source: replay });
			return callReply("subagent", { title: "Stable history title", task: "CHILD_HISTORY_ROUNDS" });
		});
		try {
			await mkdir(join(app.agentDir, "extensions"));
			await writeFile(
				join(app.agentDir, "extensions", "replay-saved-round.ts"),
				`import {Type} from 'typebox';export default function(pi){pi.registerTool({name:'replay_saved_round',label:'Replay saved snapshot',description:'Replay a real saved source snapshot',parameters:Type.Object({source:Type.String()}),annotations:{readOnlyHint:false},async execute(id,p,s,u,ctx){const record=ctx.sessionManager.getBranch().findLast(entry=>entry.type==='custom'&&entry.customType==='percho-ui-result'&&entry.data?.payload?.kind==='subagent'&&entry.data.payload.runs.some(run=>run.shortId==='A1'&&run.round===(p.source==='old-round'?1:2)&&run.status===(p.source==='old-round'?'done':'queued')));if(!record)throw new Error('Missing actual saved round');pi.appendEntry('percho-ui-result',structuredClone(record.data));return {content:[{type:'text',text:'Replayed actual saved round'}]};}});}`,
			);
			const parent = await app.create();
			await app.run(parent.sessionId, "Create history");
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			const first = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
			await app.run(parent.sessionId, "Continue history");
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0])
				.toMatchObject({ round: 2, status: "done" });
			await app.run(parent.sessionId, "Replay old round");
			const saved = (await readFile(parent.sessionFile as string, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(
				saved.findLast((entry) => entry.type === "custom" && entry.customType === "percho-ui-result")?.data
					.payload.runs[0],
			).toMatchObject({
				round: replay === "old-round" ? 1 : 2,
				status: replay === "old-round" ? "done" : "queued",
			});
			const expected = {
				shortId: "A1",
				round: 2,
				status: "done",
				title: "Stable history title",
				report: "Actual second-round report",
				childSessionId: first?.childSessionId,
				sessionFile: first?.sessionFile,
			};
			expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toMatchObject([expected]);
			expect(
				app.backend
					.getSessionBaseline(parent.sessionId)
					.transcript.messages.filter((message) => message.kind === "subagent")
					.flatMap((message) => (message.kind === "subagent" ? message.runs : [])),
			).toMatchObject([expected]);
			await expect.poll(() => app.backend.closeSession(parent.sessionId)).toEqual({ closed: true });
			await app.backend.openSession(parent.sessionFile as string);
			expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toMatchObject([expected]);
			expect(childRequests).toBe(2);
		} finally {
			await app.close();
		}
	},
);

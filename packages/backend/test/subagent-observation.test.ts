import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context, ToolResultMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import {
	callReply,
	isParentReport,
	lastUser,
	lastUserIndex,
	latch,
	reply,
	textReply,
	workflow,
} from "./helpers/subagent-workflow";

const child = (context: Context, marker: string) =>
	context.messages.some(
		(m) => m.role === "user" && !isParentReport(m) && JSON.stringify(m.content).includes(marker),
	);

test.each(["bounded", "retry"])(
	"%s diagnostics use actual recent events and do not declare a quiet child dead",
	async (mode) => {
		const paused = latch(),
			release = latch();
		let calls = 0;
		let receipt: ToolResultMessage | undefined;
		const app = await workflow(
			async (context) => {
				if (child(context, "CHILD_TRACE")) {
					calls++;
					if (mode === "retry" && calls === 1)
						return {
							...textReply(""),
							stopReason: "error",
							errorMessage:
								"429 rate limit token=private-retry-token https://user:pass@example.test/error?key=hidden",
						};
					const count = context.messages.filter((m) => m.role === "toolResult").length;
					if (mode === "bounded" && count < 12)
						return reply([
							{ type: "text", text: `Visible read ${count}` },
							{ type: "toolCall", id: `trace-read-${count}`, name: "read", arguments: { path: "trace.txt" } },
						]);
					paused.resolve();
					await release.promise;
					return textReply("Still a report, not a goal-completion protocol");
				}
				const index = lastUserIndex(context);
				const result = context.messages.slice(index + 1).find((m) => m.role === "toolResult") as
					| ToolResultMessage
					| undefined;
				if (result) {
					if (result.toolName === "subagent_status") receipt = result;
					return textReply("Parent free");
				}
				return lastUser(context).includes("OBS_TRACE")
					? callReply("subagent_status", { id: "A1" })
					: callReply("subagent", { title: "Recent trace", task: "CHILD_TRACE" });
			},
			{ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
		);
		try {
			await writeFile(join(app.cwd, "trace.txt"), "Tiny actual read");
			const parent = await app.create();
			await app.run(parent.sessionId, "Create recent trace");
			await paused.promise;
			await app.run(parent.sessionId, "OBS_TRACE");
			const text = receipt?.content.find((block) => block.type === "text");
			expect(text?.type).toBe("text");
			const run = JSON.parse(text?.type === "text" ? text.text : "[]")[0];
			expect(run.status).toBe(mode === "retry" ? "retrying" : "running");
			expect(run.activity.events.length).toBeLessThanOrEqual(20);
			expect(run.activity.lastActivityAt).toBeGreaterThan(0);
			if (mode === "bounded") {
				expect(run.activity.truncated).toBe(true);
				expect(run.activity.events).toHaveLength(20);
				expect(run.activity.events.at(-1).event).toBe("tool_execution_end");
			} else {
				expect(
					run.activity.events.some((event: { event: string }) => event.event === "auto_retry_start"),
				).toBe(true);
				expect(JSON.stringify(run)).not.toContain("private-retry-token");
				expect(JSON.stringify(run)).not.toContain("user:pass");
			}
			release.resolve();
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
		} finally {
			release.resolve();
			await app.close();
		}
	},
);

test.each(["filter", "error", "stop"])(
	"an %s before successful report handling does not record delivery, and explicit waiting can retry",
	async (failure) => {
		const entered = latch(),
			release = latch(),
			childRelease = latch();
		let childRequests = 0;
		const seen: boolean[] = [];
		const app = await workflow(async (context) => {
			if (child(context, "CHILD_DELIVERY")) {
				childRequests++;
				await childRelease.promise;
				return textReply("Actual child report");
			}
			const index = context.messages.findLastIndex(
				(m) => m.role === "user" && !isParentReport(m) && JSON.stringify(m.content).includes("OBS_"),
			);
			const command = JSON.stringify(context.messages[index].content);
			const tool = context.messages.slice(index + 1).find((m) => m.role === "toolResult") as
				| ToolResultMessage
				| undefined;
			if (tool) {
				if (tool.toolName === "subagent_wait") {
					seen.push(
						JSON.stringify(context.messages.map((m) => ({ role: m.role, content: m.content }))).includes(
							"Actual child report",
						),
					);
					if (command.includes("OBS_FIRST")) {
						entered.resolve();
						if (failure === "stop") await release.promise;
						if (failure === "error")
							return {
								...textReply(""),
								stopReason: "error",
								errorMessage: "Fixture parent response failed",
							};
					}
				}
				return textReply("Parent finished handling the current context");
			}
			return command.includes("OBS_CREATE")
				? callReply("subagent", { title: "Delivery target", task: "CHILD_DELIVERY" })
				: callReply("subagent_wait", { ids: ["A1"], timeoutMinutes: 0.1 });
		});
		try {
			if (failure === "filter") {
				await mkdir(join(app.agentDir, "extensions"));
				await writeFile(
					join(app.agentDir, "extensions", "drop-first-report.ts"),
					`export default function(pi){let first;pi.on('context_with_system',event=>({messages:event.messages.filter(message=>{if(message.role!=='custom'||message.customType!=='percho-subagent-report')return true;first??=message.details.receiptId;return message.details.receiptId!==first;})}));}`,
				);
			}
			const parent = await app.create();
			app.backend.onEvent((id, event) => {
				if (
					id === parent.sessionId &&
					event.type === "tool_execution_start" &&
					event.toolName === "subagent_wait"
				)
					childRelease.resolve();
			});
			await app.run(parent.sessionId, "OBS_CREATE");
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("running");
			const pending = app.run(parent.sessionId, "OBS_FIRST");
			await entered.promise;
			if (failure === "stop") {
				expect(await readFile(parent.sessionFile as string, "utf8")).not.toContain(
					"percho-subagent-delivery",
				);
				await app.backend.abort(parent.sessionId);
				release.resolve();
			}
			await pending;
			expect(await readFile(parent.sessionFile as string, "utf8")).not.toContain("percho-subagent-delivery");
			await app.run(parent.sessionId, "OBS_RETRY");
			expect(seen.at(-1)).toBe(true);
			expect(childRequests).toBe(1);
			const entries = (await readFile(parent.sessionFile as string, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(
				entries
					.filter((e) => e.type === "custom" && e.customType === "percho-subagent-delivery")
					.flatMap((e) => e.data.refs),
			).toMatchObject([{ shortId: "A1", round: 1 }]);
			if (failure === "filter") expect(seen[0]).toBe(false);
		} finally {
			childRelease.resolve();
			release.resolve();
			await app.close();
		}
	},
);

test("bounded all-wait reports timeout, waits for both rounds, and rereads completed reports without rerunning children", async () => {
	const first = latch(),
		second = latch(),
		started = latch(),
		allStarted = latch();
	let childRequests = 0,
		waitStarts = 0;
	const receipts = new Map<string, ToolResultMessage>();
	const app = await workflow(async (context) => {
		if (child(context, "CHILD_ALL_WAIT")) {
			if (++childRequests === 2) started.resolve();
			await (lastUser(context).includes("first") ? first.promise : second.promise);
			return textReply(lastUser(context).includes("first") ? "First real report" : "Second real report");
		}
		const index = context.messages.findLastIndex(
			(m) => m.role === "user" && !isParentReport(m) && JSON.stringify(m.content).includes("OBS_"),
		);
		const command = JSON.stringify(context.messages[index].content);
		const result = context.messages.slice(index + 1).find((m) => m.role === "toolResult") as
			| ToolResultMessage
			| undefined;
		if (result) {
			receipts.set(command, result);
			return textReply("Parent read the result");
		}
		if (command.includes("OBS_CREATE"))
			return callReply("subagent", {
				tasks: [
					{ title: "First", task: "CHILD_ALL_WAIT first" },
					{ title: "Second", task: "CHILD_ALL_WAIT second" },
				],
			});
		return callReply("subagent_wait", {
			ids: command.includes("OBS_UNKNOWN")
				? ["A99"]
				: command.includes("OBS_REREAD")
					? ["A1"]
					: ["A1", "A2", "A1"],
			mode: "all",
			timeoutMinutes: command.includes("OBS_ALL") ? 30 : 0,
		});
	});
	const resultFor = (marker: string) => [...receipts].find(([command]) => command.includes(marker))?.[1];
	try {
		await mkdir(join(app.agentDir, "extensions"));
		await writeFile(
			join(app.agentDir, "extensions", "report-filter.ts"),
			`export default function(pi){const seen=new Set();pi.on('context_with_system',event=>({messages:event.messages.filter(message=>{if(message.role!=='custom'||message.customType!=='percho-subagent-report')return true;const id=message.details.receiptId;if(seen.has(id))return false;seen.add(id);return true;})}));}`,
		);
		const parent = await app.create();
		app.backend.onEvent((id, event) => {
			if (
				id === parent.sessionId &&
				event.type === "tool_execution_start" &&
				event.toolName === "subagent_wait" &&
				++waitStarts === 2
			)
				allStarted.resolve();
		});
		await app.run(parent.sessionId, "OBS_CREATE");
		await started.promise;
		await app.run(parent.sessionId, "OBS_TIMEOUT");
		const timeout = resultFor("OBS_TIMEOUT")?.content[0];
		if (timeout?.type !== "text") throw new Error("Expected wait result");
		console.info("timeout bytes", Buffer.byteLength(timeout.text));
		const observation = JSON.parse(timeout.text);
		expect(observation.pending).toHaveLength(2);
		expect
			.soft(observation.pending[0].lastActivity)
			.toMatchObject({ at: expect.any(Number), event: "none-observed" });
		expect(observation.pending[0]).not.toHaveProperty("tools");
		expect(observation).toMatchObject({ timedOut: true, mode: "all", observedAt: expect.any(Number) });
		expect(resultFor("OBS_TIMEOUT")?.details).toMatchObject({
			completed: [],
			pending: [
				{ shortId: "A1", status: "running" },
				{ shortId: "A2", status: "running" },
			],
			timedOut: true,
		});
		expect(childRequests).toBe(2);
		const pending = app.run(parent.sessionId, "OBS_ALL");
		await allStarted.promise;
		first.resolve();
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(resultFor("OBS_ALL")).toBeUndefined();
		second.resolve();
		await pending;
		expect(resultFor("OBS_ALL")?.details).toMatchObject({
			completed: [
				{ shortId: "A1", report: "First real report" },
				{ shortId: "A2", report: "Second real report" },
			],
			pending: [],
			timedOut: false,
		});
		await app.run(parent.sessionId, "OBS_REREAD");
		const reread = app.requests.at(-1);
		expect(
			JSON.stringify(reread?.messages.map((message) => ({ role: message.role, content: message.content }))),
		).toContain("First real report");
		expect(resultFor("OBS_REREAD")?.details).toMatchObject({
			completed: [{ shortId: "A1", report: "First real report" }],
			pending: [],
			timedOut: false,
		});
		expect(childRequests).toBe(2);
		await app.run(parent.sessionId, "OBS_UNKNOWN");
		expect(resultFor("OBS_UNKNOWN")?.isError).toBe(true);
		const other = await app.create();
		await app.run(other.sessionId, "OBS_REREAD");
		expect(resultFor("OBS_REREAD")?.isError).toBe(true);
		expect(JSON.stringify(resultFor("OBS_REREAD")?.content)).toContain("Unknown subagent A1");
		const saved = (await readFile(parent.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const refs = saved
			.filter((e) => e.type === "custom" && e.customType === "percho-subagent-delivery")
			.flatMap((e) => e.data.refs);
		expect(refs.map((ref) => `${ref.shortId}:${ref.round}`)).toEqual(["A1:1", "A2:1"]);
	} finally {
		first.resolve();
		second.resolve();
		await app.close();
	}
});

test("stopping the parent interrupts its wait and settles the entire group without delivering late reports", async () => {
	const release = latch(),
		childStarted = latch(),
		waitStarted = latch();
	const app = await workflow(async (context) => {
		if (child(context, "CHILD_STOP_WAIT")) {
			childStarted.resolve();
			await release.promise;
			return textReply("Late report");
		}
		const index = lastUserIndex(context);
		if (context.messages.slice(index + 1).some((m) => m.role === "toolResult"))
			return textReply("Parent free");
		return lastUser(context).includes("OBS_STOP_WAIT")
			? callReply("subagent_wait", { ids: ["A1"], timeoutMinutes: 30 })
			: callReply("subagent", { title: "Stop waiting", task: "CHILD_STOP_WAIT" });
	});
	try {
		const parent = await app.create();
		app.backend.onEvent((id, event) => {
			if (
				id === parent.sessionId &&
				event.type === "tool_execution_start" &&
				event.toolName === "subagent_wait"
			)
				waitStarted.resolve();
		});
		await app.run(parent.sessionId, "Create stop target");
		await childStarted.promise;
		const pending = app.run(parent.sessionId, "OBS_STOP_WAIT");
		await waitStarted.promise;
		await app.backend.abort(parent.sessionId);
		await pending;
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status).toBe(
			"aborted",
		);
		const requests = app.requests.length;
		release.resolve();
		expect(await readFile(parent.sessionFile as string, "utf8")).not.toContain("percho-subagent-report");
		expect(app.requests.length).toBe(requests);
	} finally {
		release.resolve();
		await app.close();
	}
});

test("waiting for a queued round returns its real aborted fact when that target is cancelled", async () => {
	const release = latch();
	let running = 0;
	let waitError: boolean | undefined;
	let waitResult: unknown;
	const app = await workflow(
		async (context) => {
			if (child(context, "CHILD_SLOT")) {
				running++;
				await release.promise;
				return textReply("Slot released");
			}
			const index = context.messages.findLastIndex(
				(m) => m.role === "user" && /OBS_QUEUE|Create slot group/.test(JSON.stringify(m.content)),
			);
			if (context.messages.slice(index + 1).some((m) => m.role === "toolResult"))
				return textReply("Parent free");
			const tasks = Array.from({ length: 5 }, (_, i) => ({
				title: `Slot ${i + 1}`,
				task: `CHILD_SLOT ${i + 1}`,
			}));
			return callReply("codemode", {
				code: JSON.stringify(context.messages[index].content).includes("OBS_QUEUE")
					? "const waiting=tools.subagent_wait({ids:['A6'],timeoutMinutes:1});text(await tools.subagent_cancel({id:'A6'}));text(await waiting);"
					: `text(await tools.subagent(${JSON.stringify({ tasks })}));text(await tools.subagent({title:'Queued sixth',task:'CHILD_SLOT 6'}));`,
			});
		},
		{ codemode: true },
	);
	try {
		const parent = await app.create();
		app.backend.onEvent((id, event) => {
			if (
				id === parent.sessionId &&
				event.type === "tool_execution_end" &&
				event.toolName === "subagent_wait"
			) {
				waitError = event.isError;
				waitResult = event.result.details;
			}
		});
		await app.run(parent.sessionId, "Create slot group");
		await expect.poll(() => running).toBe(5);
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[5]?.status).toBe("queued");
		await app.run(parent.sessionId, "OBS_QUEUE");
		expect(waitError).toBe(false);
		expect(waitResult).toMatchObject({
			completed: [{ shortId: "A6", status: "aborted", round: 1 }],
			pending: [],
			timedOut: false,
		});
		expect(running).toBe(5);
	} finally {
		release.resolve();
		await app.close();
	}
});

test("status observes real child activity and distinct usage without exposing prompts, thinking or credentials", async () => {
	let receipt: ToolResultMessage | undefined;
	const app = await workflow(
		(context) => {
			if (child(context, "CHILD_DIAGNOSTIC")) {
				const count = context.messages.filter((m) => m.role === "toolResult").length;
				const message =
					count < 2
						? reply([
								{ type: "thinking", thinking: "THOUGHT_ONLY_SECRET" },
								{
									type: "text",
									text: count
										? "Visible second stage"
										: "Visible progress Authorization: Bearer credential-only https://name:password@example.test/x?api_key=hidden",
								},
								{
									type: "toolCall",
									id: `read-${count}`,
									name: "read",
									arguments: { path: `probe-${count}.txt` },
								},
							])
						: textReply("Diagnostic report");
				message.usage = {
					input: count === 0 ? 11 : count === 1 ? 20 : 0,
					output: count === 0 ? 2 : count === 1 ? 3 : 0,
					cacheRead: count === 0 ? 5 : count === 1 ? 7 : 0,
					cacheWrite: count === 0 ? 1 : count === 1 ? 2 : 0,
					totalTokens: count === 0 ? 19 : count === 1 ? 32 : 0,
					cost: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						total: count === 0 ? 0.02 : count === 1 ? 0.03 : 0,
					},
				};
				return message;
			}
			const index = lastUserIndex(context);
			const tool = context.messages.slice(index + 1).find((m) => m.role === "toolResult") as
				| ToolResultMessage
				| undefined;
			if (tool) {
				if (tool.toolName === "subagent_status" || tool.toolName === "subagent_wait") receipt = tool;
				return textReply("Parent free");
			}
			if (lastUser(context).includes("CHECK_PENDING"))
				return callReply("subagent_wait", { ids: ["A1"], timeoutMinutes: 0 });
			return lastUser(context).includes("CHECK_STATUS")
				? callReply("subagent_status", { id: "A1" })
				: callReply("subagent", { title: "Safe diagnostic", task: "CHILD_DIAGNOSTIC PROMPT_ONLY_SECRET" });
		},
		{ permissionGates: true },
	);
	try {
		for (let i = 0; i < 2; i++) await writeFile(join(app.cwd, `probe-${i}.txt`), "PRIVATE_TOOL_OUTPUT");
		await writeFile(join(app.agentDir, "permissions.json"), JSON.stringify({ rules: { read: "ask" } }));
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate diagnostic task");
		await expect.poll(() => app.backend.getPendingInteractions().permissions.length).toBe(1);
		app.backend.respondPermission(app.backend.getPendingInteractions().permissions[0].id, "allow");
		await expect.poll(() => app.backend.getPendingInteractions().permissions[0]?.title).toContain("read");
		await expect
			.poll(() => app.backend.getPendingInteractions().permissions[0]?.message)
			.toContain("probe-1");
		const requests = app.requests.length;
		await app.run(parent.sessionId, "CHECK_PENDING");
		const pending = receipt?.content[0];
		if (pending?.type !== "text") throw new Error("Missing receipt");
		expect(JSON.parse(pending.text).pending[0]).toMatchObject({
			shortId: "A1",
			status: "waiting",
			waitingFor: "permission",
		});
		expect(pending.text).not.toContain("probe-1");
		await app.run(parent.sessionId, "CHECK_STATUS");
		expect(app.requests.length).toBe(requests + 4);
		expect(receipt?.isError).toBe(false);
		const block = receipt?.content.find((block) => block.type === "text");
		const text = block?.type === "text" ? block.text : "";
		for (const secret of [
			"PROMPT_ONLY_SECRET",
			"THOUGHT_ONLY_SECRET",
			"credential-only",
			"password",
			"api_key=hidden",
			"PRIVATE_TOOL_OUTPUT",
		])
			expect(text).not.toContain(secret);
		const run = JSON.parse(text)[0];
		expect(run.status).toBe("waiting");
		expect(run.waitingFor).toBe("permission");
		expect(run.activity.scope).toBe("current-round");
		expect(run.activity.events.length).toBeLessThanOrEqual(20);
		expect(run.activity.events.map((e: { event: string }) => e.event)).toContain("tool_execution_end");
		expect(JSON.stringify(run.activity)).toContain("Visible second stage");
		expect(run.usage).toEqual({
			input: 31,
			output: 5,
			cacheRead: 12,
			cacheWrite: 3,
			contextPeak: 32,
			estimatedCostUsd: 0.05,
		});
		const times = run.activity.events.map((e: { at: number }) => e.at);
		expect(times).toEqual([...times].sort((a: number, b: number) => a - b));
		app.backend.respondPermission(app.backend.getPendingInteractions().permissions[0].id, "allow");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
	} finally {
		await app.close();
	}
});

test("waiting for any owned child returns the first settled round and leaves its sibling running", async () => {
	const fast = latch(),
		slow = latch(),
		started = latch(),
		waiting = latch();
	let children = 0;
	let receipt: ToolResultMessage | undefined;
	const app = await workflow(async (context) => {
		if (child(context, "CHILD_WAIT")) {
			if (++children === 2) started.resolve();
			await (lastUser(context).includes("fast") ? fast.promise : slow.promise);
			return textReply(
				lastUser(context).includes("fast") ? "Fast child is blocked on a product decision" : "Slow report",
			);
		}
		const index = context.messages.findLastIndex(
			(m) => m.role === "user" && /WAIT_ANY|Create two delegates/.test(JSON.stringify(m.content)),
		);
		const tool = context.messages.slice(index + 1).find((m) => m.role === "toolResult") as
			| ToolResultMessage
			| undefined;
		if (tool) {
			if (tool.toolName === "subagent_wait") {
				receipt = tool;
				if (tool.isError) waiting.resolve();
			}
			return textReply("Parent handles machine facts separately from the report");
		}
		return JSON.stringify(context.messages[index].content).includes("WAIT_ANY")
			? callReply("subagent_wait", { ids: ["A1", "A2", "A1"], mode: "any", timeoutMinutes: 30 })
			: callReply("subagent", {
					tasks: [
						{ title: "Slow", task: "CHILD_WAIT slow" },
						{ title: "Fast", task: "CHILD_WAIT fast" },
					],
				});
	});
	try {
		const parent = await app.create();
		app.backend.onEvent((id, event) => {
			if (
				id === parent.sessionId &&
				event.type === "tool_execution_start" &&
				event.toolName === "subagent_wait"
			)
				waiting.resolve();
		});
		await app.run(parent.sessionId, "Create two delegates");
		await started.promise;
		const pending = app.run(parent.sessionId, "WAIT_ANY");
		await waiting.promise;
		fast.resolve();
		await pending;
		expect(receipt?.isError, JSON.stringify(receipt)).toBe(false);
		const result = receipt?.details as {
			completed: { shortId: string; round: number; report: string; status: string }[];
			pending: { shortId: string; status: string }[];
			timedOut: boolean;
		};
		expect(result.completed).toMatchObject([
			{ shortId: "A2", round: 1, status: "done", report: "Fast child is blocked on a product decision" },
		]);
		expect(result.pending).toMatchObject([{ shortId: "A1", status: "running" }]);
		expect(result.timedOut).toBe(false);
		const saved = (await readFile(parent.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const delivered = saved.find(
			(entry) => entry.type === "custom" && entry.customType === "percho-subagent-delivery",
		);
		expect(delivered?.data).toMatchObject({ version: 1, via: "wait", refs: [{ shortId: "A2", round: 1 }] });
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status).toBe(
			"running",
		);
	} finally {
		fast.resolve();
		slow.resolve();
		await app.close();
	}
});

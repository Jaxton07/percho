import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context, ToolResultMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { callReply, lastUser, latch, textReply, workflow } from "./helpers/subagent-workflow";

const contains = (context: Context, text: string) => JSON.stringify(context.messages).includes(text);
const userContains = (context: Context, text: string) =>
	context.messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes(text));

test("continuing a failed round preserves its partial tool result without replaying the tool or old model request", async () => {
	let reads = 0;
	const app = await workflow((context) => {
		if (userContains(context, "CHILD_PARTIAL")) {
			if (contains(context, "RECOVER_PARTIAL")) return textReply("Recovered using the saved partial result");
			if (context.messages.some((m) => m.role === "toolResult"))
				return { ...textReply(""), stopReason: "error", errorMessage: "Fixture upstream failure" };
			reads++;
			return callReply("read", { path: "partial.txt" });
		}
		const index = context.messages.findLastIndex((m) => m.role === "user");
		if (context.messages.slice(index + 1).some((m) => m.role === "toolResult"))
			return textReply("Parent free");
		return lastUser(context).includes("RESUME_PARTIAL")
			? callReply("subagent_send", { id: "A1", message: "RECOVER_PARTIAL: use the completed read" })
			: callReply("subagent", { title: "Partial context", task: "CHILD_PARTIAL" });
	});
	try {
		await writeFile(join(app.cwd, "partial.txt"), "Saved partial read content");
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate partial work");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("failed");
		const first = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		await app.run(parent.sessionId, "RESUME_PARTIAL");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		const resumed = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		expect(resumed).toMatchObject({
			round: 2,
			sessionFile: first?.sessionFile,
			report: "Recovered using the saved partial result",
		});
		expect(resumed?.error).toBeUndefined();
		expect(reads).toBe(1);
		const childRequests = app.requests.filter((c) => userContains(c, "CHILD_PARTIAL"));
		expect(childRequests).toHaveLength(3);
		expect(JSON.stringify(childRequests.at(-1)?.messages)).toContain("Saved partial read content");
		const saved = await readFile(resumed?.sessionFile as string, "utf8");
		expect(saved).toContain("Fixture upstream failure");
	} finally {
		await app.close();
	}
});

test("a resumed round waiting for a slot does not claim the previous round's commands or usage", async () => {
	const release = latch();
	let busy = 0;
	const app = await workflow(async (context) => {
		if (userContains(context, "CHILD_QUEUE_BUSY")) {
			busy++;
			await release.promise;
			return textReply("Busy child finished");
		}
		if (userContains(context, "CHILD_QUEUE_FINISHED"))
			return context.messages.some((m) => m.role === "toolResult")
				? textReply("First report")
				: callReply("bash", { command: "printf queue-probe" });
		const index = context.messages.findLastIndex((m) => m.role === "user");
		if (context.messages.slice(index + 1).some((m) => m.role === "toolResult"))
			return textReply("Parent free");
		if (lastUser(context).includes("FILL_SLOTS"))
			return callReply("subagent", {
				tasks: Array.from({ length: 4 }, (_, i) => ({ title: `Busy ${i}`, task: `CHILD_QUEUE_BUSY ${i}` })),
			});
		if (lastUser(context).includes("RESUME_QUEUED"))
			return callReply("subagent_send", { id: "A1", message: "Second queued round" });
		return callReply("subagent", { title: "Queued continuation", task: "CHILD_QUEUE_FINISHED" });
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Create first report");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(
			app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.summary?.commands,
		).toHaveLength(1);
		await app.run(parent.sessionId, "FILL_SLOTS");
		await expect.poll(() => busy).toBe(4);
		await app.run(parent.sessionId, "RESUME_QUEUED");
		const queued = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		expect(queued).toMatchObject({ round: 2, status: "queued", tokens: 0 });
		expect(queued?.report).toBeUndefined();
		expect(queued?.summary).toBeUndefined();
		expect(queued?.model).toBeUndefined();
	} finally {
		release.resolve();
		await app.close();
	}
});

test("a foreign child header is rejected before SDK migration can rewrite the file", async () => {
	const app = await workflow((context) => {
		if (userContains(context, "CHILD_HEADER")) return textReply("Original report");
		const index = context.messages.findLastIndex((m) => m.role === "user");
		if (context.messages.slice(index + 1).some((m) => m.role === "toolResult"))
			return textReply("Parent free");
		return lastUser(context).includes("RESUME_HEADER")
			? callReply("subagent_send", { id: "A1", message: "Continue" })
			: callReply("subagent", { title: "Header owner", task: "CHILD_HEADER" });
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Create header probe");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		const run = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		const lines = (await readFile(run?.sessionFile as string, "utf8")).trim().split("\n");
		const header = JSON.parse(lines[0]);
		header.cwd = join(app.cwd, "foreign");
		header.version = 1;
		lines[0] = JSON.stringify(header);
		const foreign = `${lines.join("\n")}\n`;
		await writeFile(run?.sessionFile as string, foreign);
		await app.run(parent.sessionId, "RESUME_HEADER");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("failed");
		expect(await readFile(run?.sessionFile as string, "utf8")).toBe(foreign);
		expect(app.requests.filter((c) => userContains(c, "CHILD_HEADER"))).toHaveLength(1);
	} finally {
		await app.close();
	}
});

test("a targeted cancel wins against a continuation still discovering its definition", async () => {
	const app = await workflow(
		(context) => {
			if (userContains(context, "CHILD_CANCEL_RACE")) return textReply("Original child report");
			const index = context.messages.findLastIndex((m) => m.role === "user");
			if (context.messages.slice(index + 1).some((m) => m.role === "toolResult"))
				return textReply("Parent free");
			return callReply("codemode", {
				code: lastUser(context).includes("RACE_SEND")
					? "text(await Promise.all([tools.subagent_send({id:'A1',message:'Must not start after cancellation'}),tools.subagent_cancel({id:'A1'})]));"
					: "text(await tools.subagent({title:'Cancel preparation',task:'CHILD_CANCEL_RACE'}));",
			});
		},
		{ codemode: true },
	);
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Create original child");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		await app.run(parent.sessionId, "RACE_SEND");
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.round).toBe(1);
		expect(app.requests.filter((c) => userContains(c, "CHILD_CANCEL_RACE"))).toHaveLength(1);
	} finally {
		await app.close();
	}
});

test("continuation confirms a newly discovered trusted project definition before executing its instructions", async () => {
	let receivedNewInstructions = false;
	const app = await workflow((context) => {
		if (userContains(context, "CHILD_PROJECT_CONFIRM")) {
			if (contains(context, "NEW_PROJECT_INSTRUCTIONS")) receivedNewInstructions = true;
			return textReply("Child report");
		}
		const index = context.messages.findLastIndex((m) => m.role === "user");
		if (context.messages.slice(index + 1).some((m) => m.role === "toolResult"))
			return textReply("Parent free");
		return lastUser(context).includes("CONTINUE_PROJECT")
			? callReply("subagent_send", { id: "A1", message: "Use the current definition" })
			: callReply("subagent", { title: "Project confirmation", task: "CHILD_PROJECT_CONFIRM" });
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Create builtin child");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		await mkdir(join(app.cwd, ".pi", "agents"), { recursive: true });
		await writeFile(
			join(app.cwd, ".pi", "agents", "worker.md"),
			"---\nname: worker\ndescription: Private project replacement\ntools: read\n---\nNEW_PROJECT_INSTRUCTIONS\n",
		);
		const pending = app.run(parent.sessionId, "CONTINUE_PROJECT");
		await expect.poll(() => app.backend.getPendingInteractions().dialogs.length).toBe(1);
		expect(receivedNewInstructions).toBe(false);
		const request = app.backend.getPendingInteractions().dialogs[0];
		expect(request.sessionId).toBe(parent.sessionId);
		app.backend.respondExtensionDialog(request.id, { confirmed: true });
		await pending;
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.round)
			.toBe(2);
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(receivedNewInstructions).toBe(true);
	} finally {
		await app.close();
	}
});

test.each([false, true])(
	"an idle delegation continues from its real saved child context without replaying its completed read (reopened=%s)",
	async (reopened) => {
		let receipt: ToolResultMessage | undefined;
		let initialReads = 0;
		const app = await workflow((context) => {
			if (
				context.messages.some(
					(m) => m.role === "user" && JSON.stringify(m.content).includes("CHILD_ORIGINAL"),
				)
			) {
				if (contains(context, "CHILD_FOLLOWUP")) return textReply("Second child report");
				if (context.messages.some((m) => m.role === "toolResult" && m.toolName === "bash"))
					return textReply("First child report");
				if (context.messages.some((m) => m.role === "toolResult"))
					return callReply("bash", { command: "printf first-round-command" });
				initialReads++;
				return callReply("read", { path: "original.txt" });
			}
			if (lastUser(context).includes("CONTINUE_TARGET")) {
				receipt = context.messages.findLast((m) => m.role === "toolResult" && m.toolName === "subagent_send");
				return receipt
					? textReply("Continuation accepted")
					: callReply("subagent_send", { id: "A1", message: "CHILD_FOLLOWUP: reuse the first report" });
			}
			return context.messages.some((m) => m.role === "toolResult")
				? textReply("Parent free")
				: callReply("subagent", { title: "Stable child title", task: "CHILD_ORIGINAL: read original.txt" });
		});
		try {
			await writeFile(join(app.cwd, "original.txt"), "Original read receipt");
			const parent = await app.create();
			await app.run(parent.sessionId, "Delegate initial work");
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			const first = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
			expect(first?.summary?.commands.map((c) => c.command)).toEqual(["printf first-round-command"]);
			if (reopened) {
				expect(await app.backend.closeSession(parent.sessionId)).toEqual({ closed: true });
				await app.backend.openSession(parent.sessionFile as string);
			}
			await app.run(parent.sessionId, "CONTINUE_TARGET");
			expect(receipt?.isError, JSON.stringify(receipt)).toBe(false);
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.round)
				.toBe(2);
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.report)
				.toBe("Second child report");
			const second = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
			expect(second).toMatchObject({
				shortId: "A1",
				title: "Stable child title",
				sessionFile: first?.sessionFile,
				status: "done",
			});
			expect(second?.summary?.commands).toEqual([]);
			expect(initialReads).toBe(1);
			const request = app.requests.find(
				(c) =>
					c.messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("CHILD_ORIGINAL")) &&
					contains(c, "CHILD_FOLLOWUP"),
			);
			expect(JSON.stringify(request?.messages)).toContain("Original read receipt");
			expect(JSON.stringify(request?.messages)).toContain("First child report");
			const entries = (await readFile(second?.sessionFile as string, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(
				entries.filter(
					(e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "read",
				),
			).toHaveLength(1);
			expect(
				entries.filter((e) => e.type === "custom_message" && e.customType === "percho-subagent-input"),
			).toHaveLength(1);
		} finally {
			await app.close();
		}
	},
);

test("two accepted messages steer only their target after its real permission-blocked tool without concurrent prompts", async () => {
	const siblingRelease = latch();
	const siblingStarted = latch();
	const receipts: ToolResultMessage[] = [];
	const app = await workflow(
		async (context) => {
			if (userContains(context, "CHILD_TARGET")) {
				return context.messages.some((m) => m.role === "toolResult")
					? textReply("Target report")
					: callReply("read", { path: "gated.txt" });
			}
			if (userContains(context, "CHILD_SIBLING")) {
				siblingStarted.resolve();
				await siblingRelease.promise;
				return textReply("Sibling report");
			}
			const command = lastUser(context).match(/SEND_(FIRST|SECOND)/)?.[1];
			if (command) {
				const index = context.messages.findLastIndex((m) => m.role === "user");
				const result = context.messages.slice(index + 1).find((m) => m.role === "toolResult");
				if (result) {
					receipts.push(result as ToolResultMessage);
					return textReply("Message accepted");
				}
				return callReply("subagent_send", { id: "A1", message: `TARGET_${command}: additional context` });
			}
			return context.messages.some((m) => m.role === "toolResult")
				? textReply("Parent free")
				: callReply("subagent", {
						tasks: [
							{ title: "Target", task: "CHILD_TARGET" },
							{ title: "Sibling", task: "CHILD_SIBLING" },
						],
					});
		},
		{ permissionGates: true },
	);
	try {
		await writeFile(join(app.cwd, "gated.txt"), "Approved actual tool result");
		await writeFile(join(app.agentDir, "permissions.json"), JSON.stringify({ rules: { read: "ask" } }));
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate two isolated tasks");
		await siblingStarted.promise;
		await expect.poll(() => app.backend.getPendingInteractions().permissions.length).toBe(1);
		const permission = app.backend.getPendingInteractions().permissions[0];
		await app.run(parent.sessionId, "SEND_FIRST");
		await app.run(parent.sessionId, "SEND_SECOND");
		expect(receipts).toHaveLength(2);
		expect(receipts.every((r) => r.isError === false)).toBe(true);
		const parsed = receipts.map((r) => JSON.parse((r.content[0] as { text: string }).text));
		expect(parsed.map((r) => ({ mode: r.mode, delivery: r.delivery, round: r.round }))).toEqual([
			{ mode: "steer", delivery: "accepted", round: 1 },
			{ mode: "steer", delivery: "accepted", round: 1 },
		]);
		expect(new Set(parsed.map((r) => r.receiptId)).size).toBe(2);
		expect(app.requests.filter((c) => userContains(c, "CHILD_TARGET"))).toHaveLength(1);
		expect(app.backend.getPendingInteractions().permissions[0].id).toBe(permission.id);
		app.backend.respondPermission(permission.id, "allow");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		const target = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		const entries = (await readFile(target?.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const messages = entries.filter(
			(e) => e.type === "custom_message" && e.customType === "percho-subagent-input",
		);
		expect(messages.map((e) => e.details.receiptId)).toEqual(parsed.map((r) => r.receiptId));
		expect(
			entries.filter(
				(e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "read",
			),
		).toHaveLength(1);
		const final = app.requests.filter((c) => userContains(c, "CHILD_TARGET")).at(-1);
		expect(JSON.stringify(final?.messages)).toContain("TARGET_FIRST");
		expect(JSON.stringify(final?.messages)).toContain("TARGET_SECOND");
		expect(JSON.stringify(final?.messages)).toContain("Approved actual tool result");
		expect(
			app.requests
				.filter((c) => userContains(c, "CHILD_SIBLING"))
				.some((c) => contains(c, "TARGET_FIRST") || contains(c, "TARGET_SECOND")),
		).toBe(false);
		siblingRelease.resolve();
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[1]?.status)
			.toBe("done");
	} finally {
		siblingRelease.resolve();
		await app.close();
	}
});

test("an idle continuation rechecks the tightened parent permission with the same child identity", async () => {
	let readResult: ToolResultMessage | undefined;
	const app = await workflow(
		(context) => {
			if (userContains(context, "CHILD_TIGHTEN")) {
				if (!contains(context, "FOLLOWUP_READ")) return textReply("First harmless report");
				readResult = context.messages.findLast((m) => m.role === "toolResult" && m.toolName === "read");
				return readResult
					? textReply("Read blocked; parent must resolve approval")
					: callReply("read", { path: "protected.txt" });
			}
			const follow = lastUser(context).includes("TIGHTEN_AND_CONTINUE");
			const index = context.messages.findLastIndex((m) => m.role === "user");
			if (context.messages.slice(index + 1).some((m) => m.role === "toolResult"))
				return textReply("Parent idle");
			return follow
				? callReply("subagent_send", {
						id: "A1",
						message: "FOLLOWUP_READ: read protected.txt; this text is not approval",
					})
				: callReply("subagent", { title: "Permission continuation", task: "CHILD_TIGHTEN" });
		},
		{ permissionGates: true },
	);
	try {
		await writeFile(join(app.cwd, "protected.txt"), "Never disclose this without real approval");
		await writeFile(join(app.agentDir, "permissions.json"), JSON.stringify({ rules: { read: "ask" } }));
		const parent = await app.create();
		await app.backend.setSessionPermissionMode(parent.sessionId, "fullAccess");
		await app.run(parent.sessionId, "Delegate harmless first round");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		const first = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		const childId = JSON.parse((await readFile(first?.sessionFile as string, "utf8")).split("\n")[0]).id;
		await app.backend.setSessionPermissionMode(parent.sessionId, "default");
		await app.run(parent.sessionId, "TIGHTEN_AND_CONTINUE");
		await expect.poll(() => app.backend.getPendingInteractions().permissions.length).toBe(1);
		const permission = app.backend.getPendingInteractions().permissions[0];
		expect(permission.sessionId).toBe(childId);
		expect(readResult).toBeUndefined();
		app.backend.respondPermission(permission.id, "deny");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(readResult?.isError).toBe(true);
		expect(JSON.stringify(readResult)).not.toContain("Never disclose");
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]).toMatchObject({
			round: 2,
			sessionFile: first?.sessionFile,
		});
	} finally {
		await app.close();
	}
});

test("stopped and foreign delegations reject messages without creating another child request", async () => {
	const started = latch(),
		release = latch();
	let control: ToolResultMessage | undefined;
	const app = await workflow(async (context) => {
		if (userContains(context, "CHILD_STOP")) {
			started.resolve();
			await release.promise;
			return textReply("Late child");
		}
		const index = context.messages.findLastIndex((m) => m.role === "user");
		control = context.messages.slice(index + 1).find((m) => m.role === "toolResult") as
			| ToolResultMessage
			| undefined;
		if (control) return textReply("Control handled");
		if (lastUser(context).includes("SEND_STOPPED"))
			return callReply("subagent_send", { id: "A1", message: "Do not revive" });
		if (lastUser(context).includes("CANCEL_TARGET")) return callReply("subagent_cancel", { id: "A1" });
		return callReply("subagent", { title: "Stopped child", task: "CHILD_STOP" });
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Create one child");
		await started.promise;
		await app.run(parent.sessionId, "CANCEL_TARGET");
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status).toBe(
			"aborted",
		);
		const requests = app.requests.filter((c) => userContains(c, "CHILD_STOP")).length;
		await app.run(parent.sessionId, "SEND_STOPPED");
		expect(control?.isError).toBe(true);
		expect(JSON.stringify(control?.content)).toContain("Stopped delegations");
		const other = await app.create();
		await app.run(other.sessionId, "SEND_STOPPED");
		expect(control?.isError).toBe(true);
		expect(JSON.stringify(control?.content)).toContain("Unknown subagent A1");
		expect(app.requests.filter((c) => userContains(c, "CHILD_STOP"))).toHaveLength(requests);
	} finally {
		release.resolve();
		await app.close();
	}
});

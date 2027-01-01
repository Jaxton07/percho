import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionBaseline, SessionMeta } from "@percho/shared";
import { expect, test } from "vitest";
import { runtimeLoopback } from "./helpers/runtime-loopback";
import {
	type Context,
	callReply,
	isParentReport,
	lastUser,
	lastUserIndex,
	latch,
	textReply,
	workflow,
} from "./helpers/subagent-workflow";

type ToolResultMessage = Extract<Context["messages"][number], { role: "toolResult" }>;

function body(message: ToolResultMessage) {
	const block = message.content[0];
	if (block?.type !== "text") throw new Error("Missing tool receipt");
	return block.text;
}

test("one batch lists the shared allowance once and identifies each accepted round", async () => {
	const release = latch();
	let receipt: ToolResultMessage | undefined;
	const app = await workflow(async (ctx) => {
		if (lastUser(ctx).includes("CHILD_HOLD")) {
			await release.promise;
			return textReply("child result");
		}
		const result = ctx.messages.find((m) => m.role === "toolResult");
		if (result) {
			receipt = result;
			return textReply("do independent work");
		}
		return callReply("subagent", {
			tasks: Array.from({ length: 5 }, (_, i) => ({ title: `Review ${i}`, task: `CHILD_HOLD ${i}` })),
		});
	});
	try {
		const { sessionId } = await app.create();
		await app.run(sessionId, "delegate reviews");
		if (!receipt) throw new Error("Missing acceptance");
		const message = body(receipt);
		console.info("batch bytes", Buffer.byteLength(message));
		expect(message.match(/Effective tool allowance/g)).toHaveLength(1);
		for (let i = 1; i <= 5; i++) {
			expect(message).toMatch(new RegExp(`A${i}.*Review ${i - 1}.*queued.*round 1`));
		}
		expect(message).toContain("automatically");
		expect((receipt.details as { results: unknown[] }).results).toHaveLength(5);
	} finally {
		release.resolve();
		await app.close();
	}
});

test("listing 30 historical delegations stays compact while an owned round remains inspectable", async () => {
	const report = `Diagnostic result ${"x".repeat(2300)}`;
	const app = await workflow((ctx) => {
		if (lastUser(ctx).includes("CHILD_REPORT")) return textReply(report);
		if (ctx.messages.slice(-1).some(isParentReport)) return textReply("reviewed");
		if (ctx.messages.slice(lastUserIndex(ctx) + 1).some((m) => m.role === "toolResult"))
			return textReply("parent free");
		if (lastUser(ctx).includes("LIST")) return callReply("subagent_status", {}, "list");
		if (lastUser(ctx).includes("DETAIL"))
			return callReply("subagent_status", { id: "A1", round: 1 }, "detail");
		return callReply(
			"subagent",
			{ tasks: Array.from({ length: 5 }, (_, i) => ({ title: `Review ${i}`, task: "CHILD_REPORT" })) },
			lastUser(ctx),
		);
	});
	try {
		const { sessionId } = await app.create();
		for (let batch = 1; batch <= 6; batch++) {
			await app.run(sessionId, `batch ${batch}`);
			await expect
				.poll(
					() =>
						app.backend.getSessionBaseline(sessionId).transcript.subagents?.filter((r) => r.status === "done")
							.length,
					{ timeout: 8000 },
				)
				.toBe(5 * batch);
			await expect.poll(() => app.backend.getSessionBaseline(sessionId).transcript.agentActive).toBe(false);
		}
		await app.run(sessionId, "LIST");
		await app.run(sessionId, "DETAIL");
		// Automatic reports can follow a tool result in the same request. The fixture records
		// requests before deciding how to answer, so match the two receipts by their call IDs.
		const messages = app.requests.flatMap((ctx) => ctx.messages);
		const statusReceipt = (id: string) => {
			const receipt = messages.find(
				(message): message is ToolResultMessage =>
					message.role === "toolResult" &&
					message.toolName === "subagent_status" &&
					message.toolCallId === id,
			);
			if (!receipt) throw new Error(`Missing subagent_status receipt for ${id}`);
			return receipt;
		};
		const listReceipt = statusReceipt("list");
		const list = body(listReceipt);
		console.info("list bytes", Buffer.byteLength(list));
		expect(Buffer.byteLength(list)).toBeLessThan(6000);
		expect(JSON.parse(list)).toMatchObject({
			total: 30,
			counts: { done: 30 },
			runs: expect.arrayContaining([expect.objectContaining({ shortId: "A30", round: 1, status: "done" })]),
		});
		expect(list).not.toContain("Diagnostic result");
		expect(JSON.parse(body(statusReceipt("detail")))).toMatchObject([{ shortId: "A1", round: 1, report }]);
		expect((listReceipt.details as { runs: unknown[] }).runs).toHaveLength(30);
	} finally {
		await app.close();
	}
}, 30000);

test("remote execution can inspect a saved report after reconnect without re-running its child", async () => {
	const proof = "Unverified change requiring review";
	let children = 0;
	const app = await workflow((ctx) => {
		if (lastUser(ctx).includes("CHILD_REMOTE")) {
			children++;
			return textReply(proof);
		}
		if (ctx.messages.some(isParentReport) && !lastUser(ctx).includes("LIST")) return textReply("reviewed");
		if (ctx.messages.slice(lastUserIndex(ctx) + 1).some((m) => m.role === "toolResult"))
			return textReply("checked");
		if (lastUser(ctx).includes("LIST")) return callReply("subagent_status", {}, "remote-list");
		return callReply("subagent", { title: "Remote", task: "CHILD_REMOTE" });
	});
	let remote = runtimeLoopback(app.backend, app.agentDir);
	try {
		await remote.client.attach("before");
		const { sessionId, sessionFile } = (await remote.client.invoke("createSession", {
			options: { cwd: app.cwd, provider: "async-fixture", modelId: "fixture" },
		})) as SessionMeta;
		await remote.client.invoke("prompt", { sessionId, text: "review" });
		await expect
			.poll(() => app.requests.some((ctx) => ctx.messages.some(isParentReport)), { timeout: 5000 })
			.toBe(true);
		await expect
			.poll(() => remote.client.invoke("closeSession", { sessionId, intent: "gc" }), { timeout: 5000 })
			.toMatchObject({ closed: true });
		remote.close();
		remote = runtimeLoopback(app.backend, app.agentDir);
		await remote.client.attach("after");
		await remote.client.invoke("openSession", { filePath: sessionFile });
		const baseline = (await remote.client.invoke("getSessionBaseline", { sessionId })) as SessionBaseline;
		expect(baseline.transcript.subagents).toMatchObject([{ shortId: "A1", round: 1, report: proof }]);
		await remote.client.invoke("prompt", { sessionId, text: "LIST" });
		await expect
			.poll(
				() =>
					app.requests.some((c) =>
						c.messages.some((m) => m.role === "toolResult" && m.toolCallId === "remote-list"),
					),
				{ timeout: 5000 },
			)
			.toBe(true);
		const result = app.requests
			.flatMap((c) => c.messages)
			.find((m) => m.role === "toolResult" && m.toolCallId === "remote-list");
		if (result?.role !== "toolResult") throw new Error("missing list");
		expect(JSON.parse(body(result))).toMatchObject({ total: 1, counts: { done: 1 } });
		expect(body(result)).not.toContain(proof);
		expect(children).toBe(1);
	} finally {
		remote.close();
		await app.close();
	}
}, 20000);

test("identical tools do not hide different approval modes and an empty cancel cannot target the list", async () => {
	const release = latch();
	const receipts: ToolResultMessage[] = [];
	const app = await workflow(async (ctx) => {
		if (lastUser(ctx).includes("CHILD_APPROVAL")) {
			await release.promise;
			return textReply("finished");
		}
		if (ctx.messages.slice(-1).some(isParentReport)) return textReply("reviewed");
		const result = ctx.messages.slice(lastUserIndex(ctx) + 1).find((m) => m.role === "toolResult");
		if (result) {
			receipts.push(result);
			return textReply("received");
		}
		if (lastUser(ctx).includes("cancel")) return callReply("subagent_cancel", { id: "" });
		return callReply("subagent", {
			tasks: ["limited", "allowed"].map((agent) => ({ agent, title: agent, task: "CHILD_APPROVAL" })),
		});
	});
	try {
		const agents = join(app.agentDir, "agents");
		await mkdir(agents, { recursive: true });
		for (const [name, mode] of [
			["limited", "default"],
			["allowed", "fullAccess"],
		]) {
			await writeFile(
				join(agents, `${name}.md`),
				`---
name: ${name}
tools: read
permissionMode: ${mode}
---
Review only.
`,
			);
		}
		const { sessionId } = await app.create();
		await app.backend.setSessionPermissionMode(sessionId, "fullAccess");
		await app.run(sessionId, "delegate");
		await app.run(sessionId, "cancel");
		expect.soft(body(receipts[0])).toMatch(/A1: Effective tool allowance: read; .*default/);
		expect.soft(body(receipts[0])).toMatch(/A2: Effective tool allowance: read; .*fullAccess/);
		expect.soft(receipts[1].isError).toBe(true);
		expect(body(receipts[1])).not.toContain("already-ended");
	} finally {
		release.resolve();
		await app.close();
	}
});

test.skipIf(process.platform === "win32")(
	"cancelling an executing shell command reports interruption without claiming completion or failure",
	async () => {
		const app = await workflow((ctx) => {
			if (lastUser(ctx).includes("CHILD_SLEEP"))
				return callReply("bash", { command: "echo started > started.txt && sleep 20" });
			if (
				ctx.messages.slice(-1).some(isParentReport) ||
				ctx.messages.slice(lastUserIndex(ctx) + 1).some((m) => m.role === "toolResult")
			)
				return textReply("acknowledged");
			if (lastUser(ctx).includes("cancel")) return callReply("subagent_cancel", { id: "A1" });
			return callReply("subagent", { title: "sleep", task: "CHILD_SLEEP" });
		});
		try {
			const { sessionId } = await app.create();
			await app.run(sessionId, "delegate");
			await expect
				.poll(() => readFile(join(app.cwd, "started.txt"), "utf8").catch(() => ""))
				.toContain("started");
			await app.run(sessionId, "cancel");
			const result = app.requests
				.flatMap((ctx) => ctx.messages)
				.find((m) => m.role === "toolResult" && m.toolName === "subagent_cancel");
			if (result?.role !== "toolResult") throw new Error("Missing cancellation receipt");
			expect(JSON.parse(body(result))).toMatchObject([
				{
					status: "aborted",
					outcome: "stopped",
					evidence: { succeededCommands: 0, failedCommands: 0, interruptedCommands: 1, unknownCommands: 0 },
				},
			]);
		} finally {
			await app.close();
		}
	},
	15000,
);

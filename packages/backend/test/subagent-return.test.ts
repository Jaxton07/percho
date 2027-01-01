import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { callReply, lastUser, latch, textReply, workflow } from "./helpers/subagent-workflow";

const child = (context: Context, marker: string) =>
	context.messages.some(
		(message) => message.role === "user" && JSON.stringify(message.content).includes(marker),
	);
const isReport = (message: Context["messages"][number]) =>
	message.role === "user" && JSON.stringify(message.content).includes("Delegated round reports (");
const report = (context: Context) =>
	context.messages
		.slice(context.messages.findLastIndex((message) => message.role === "user" && !isReport(message)) + 1)
		.some(isReport);

test("report pending is published before the terminal snapshot and cleared before parent settles", async () => {
	const releaseChild = latch(),
		releaseParent = latch(),
		reportStarted = latch();
	const events: import("@percho/shared").SessionEvent[] = [];
	const app = await workflow(async (context) => {
		if (child(context, "CHILD_PENDING_FACT")) {
			await releaseChild.promise;
			return textReply("private report content");
		}
		if (report(context)) {
			reportStarted.resolve();
			await releaseParent.promise;
			return textReply("Report processed");
		}
		return context.messages.some((message) => message.role === "toolResult")
			? textReply("Parent idle")
			: callReply("subagent", { title: "Pending", task: "CHILD_PENDING_FACT" });
	});
	try {
		const parent = await app.create();
		app.backend.onEvent((id, event) => {
			if (id === parent.sessionId) events.push(event);
		});
		await app.run(parent.sessionId, "Check pending fact");
		releaseChild.resolve();
		await reportStarted.promise;
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagentReportPending).toBe(true);
		const pendingIndex = events.findIndex(
			(event) => event.type === "subagent_report_pending" && event.pending,
		);
		const terminalIndex = events.findIndex(
			(event) => event.type === "subagent_update" && event.runs.some((run) => run.status === "done"),
		);
		expect(pendingIndex).toBeGreaterThanOrEqual(0);
		expect(terminalIndex).toBeGreaterThan(pendingIndex);
		releaseParent.resolve();
		await expect
			.poll(() => events.filter((event) => event.type === "agent_settled").length)
			.toBeGreaterThanOrEqual(2);
		const transitions = events.filter((event) => event.type === "subagent_report_pending");
		expect(transitions).toEqual([
			{ type: "subagent_report_pending", pending: true },
			{ type: "subagent_report_pending", pending: false },
		]);
		const cleared = events.findIndex((event) => event.type === "subagent_report_pending" && !event.pending);
		expect(cleared).toBeLessThan(events.findLastIndex((event) => event.type === "agent_settled"));
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagentReportPending).toBe(false);
	} finally {
		releaseChild.resolve();
		releaseParent.resolve();
		await app.close();
	}
});

test("removed parent credentials pause automatic return without losing the child result or retrying the model", async () => {
	const release = latch(),
		started = latch();
	let parentRequests = 0;
	const notices: string[] = [];
	const app = await workflow(async (context) => {
		if (child(context, "CHILD_CREDENTIAL_RETURN")) {
			started.resolve();
			await release.promise;
			return textReply("Saved despite removed provider");
		}
		parentRequests++;
		return context.messages.some((message) => message.role === "toolResult")
			? textReply("Parent idle")
			: callReply("subagent", { title: "Credentials changed", task: "CHILD_CREDENTIAL_RETURN" });
	});
	try {
		app.backend.onExtensionNotify((event) => notices.push(event.message));
		const parent = await app.create();
		await app.run(parent.sessionId, "Create before provider removal");
		await started.promise;
		// The child response is already in flight. Restore real runtime auth for the next parent request.
		vi.restoreAllMocks();
		await app.backend.settings.removeCustomProvider("async-fixture");
		release.resolve();
		await expect.poll(() => notices).toEqual(["subagent-report-delivery-paused"]);
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagentReportPending).toBe(false);
		expect(parentRequests).toBe(2);
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]).toMatchObject({
			status: "done",
			report: "Saved despite removed provider",
		});
		expect(await readFile(parent.sessionFile as string, "utf8")).not.toContain("percho-subagent-delivery");
	} finally {
		release.resolve();
		await app.close();
	}
});

test.each(["error", "ordinary-tool-error"])(
	"only the final child outcome returns once (%s)",
	async (mode) => {
		const release = latch(),
			toolErrorSeen = latch();
		const received: Context[] = [];
		let parentRequests = 0;
		const app = await workflow(async (context) => {
			if (child(context, "CHILD_FINAL_OUTCOME")) {
				if (!context.messages.some((message) => message.role === "toolResult"))
					return callReply("read", { path: "does-not-exist.txt" });
				toolErrorSeen.resolve();
				await release.promise;
				return mode === "error"
					? {
							...textReply(""),
							stopReason: "error",
							errorMessage:
								'Upstream unavailable token=private-value {"token":"hidden value","api_key":"hidden-json"} https://name:password@example.test/api?key=private-value',
						}
					: textReply("Partial report: an ordinary read failed, parent decides what to do");
			}
			parentRequests++;
			if (report(context)) {
				received.push(context);
				return textReply("Parent handled the actual final outcome");
			}
			return context.messages.some((message) => message.role === "toolResult")
				? textReply("Parent naturally idle")
				: callReply("subagent", { title: "Final outcome", task: "CHILD_FINAL_OUTCOME" });
		});
		try {
			const parent = await app.create();
			await app.run(parent.sessionId, "Create final outcome probe");
			await toolErrorSeen.promise;
			expect(parentRequests).toBe(2);
			expect(received).toHaveLength(0);
			release.resolve();
			await expect.poll(() => received.length).toBe(1);
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
				.toBe(false);
			expect(parentRequests).toBe(3);
			const status = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status;
			expect(status).toBe(mode === "error" ? "failed" : "done");
			const returned = received[0].messages
				.filter(isReport)
				.map((message) =>
					typeof message.content === "string"
						? message.content
						: message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
				)
				.join("\n");
			console.info("automatic report bytes", mode, Buffer.byteLength(returned));
			const [delivery] = JSON.parse(returned.slice(returned.indexOf("\n") + 1));
			expect(delivery).toMatchObject({
				shortId: "A1",
				round: 1,
				title: "Final outcome",
				status,
				evidence: { durationMs: expect.any(Number) },
			});
			expect(delivery).not.toHaveProperty("activity");
			expect(delivery).not.toHaveProperty("tools");
			if (mode === "error") {
				expect(returned).toContain("Upstream unavailable");
				expect(returned).not.toContain("private-value");
				expect(returned).not.toContain("hidden");
				expect(returned).not.toContain("password");
			} else expect(returned).toContain("an ordinary read failed");
		} finally {
			release.resolve();
			await app.close();
		}
	},
);

test("an undelivered old round remains distinct when explicit continuation starts an identical new report", async () => {
	const first = latch(),
		second = latch();
	const reports: string[] = [];
	const app = await workflow(async (context) => {
		if (child(context, "CHILD_ROUND_IDENTITY")) {
			await (JSON.stringify(context.messages).includes("CONTINUE_SAME_REPORT")
				? second.promise
				: first.promise);
			return textReply("Identical report in two real rounds");
		}
		if (report(context)) {
			reports.push(
				context.messages
					.filter(isReport)
					.map((message) =>
						typeof message.content === "string"
							? message.content
							: message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
					)
					.join("\n"),
			);
			return textReply("Parent read the distinct round");
		}
		const latest = context.messages.findLastIndex((message) => message.role === "user");
		const hasTool = context.messages.slice(latest + 1).some((message) => message.role === "toolResult");
		if (lastUser(context).includes("Continue after failure"))
			return hasTool
				? textReply("Parent waits for new round")
				: callReply("subagent_send", { id: "A1", message: "CONTINUE_SAME_REPORT" });
		return hasTool
			? { ...textReply(""), stopReason: "error", errorMessage: "Controlled final parent failure" }
			: callReply("subagent", { title: "Round identity", task: "CHILD_ROUND_IDENTITY" });
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Create before final parent failure");
		first.resolve();
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(reports).toHaveLength(0);
		await app.run(parent.sessionId, "Continue after failure");
		await expect.poll(() => reports.length).toBe(1);
		expect(reports[0]).toContain('"round":1');
		expect(reports[0]).not.toContain('"round":2');
		second.resolve();
		await expect.poll(() => reports.length).toBe(2);
		expect(reports[1]).toContain('"round":2');
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
			.toBe(false);
		const ledger = (await readFile(parent.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((entry) => entry.type === "custom" && entry.customType === "percho-subagent-delivery")
			.flatMap((entry) => entry.data.refs);
		expect(ledger.map((ref) => ref.round)).toEqual([1, 2]);
		expect(new Set(ledger.map((ref) => ref.childSessionId)).size).toBe(1);
	} finally {
		first.resolve();
		second.resolve();
		await app.close();
	}
});

test("a filtered automatic report pauses once and resumes only after a real new parent instruction", async () => {
	const release = latch(),
		started = latch();
	let parentRequests = 0,
		received = 0;
	const notices: string[] = [];
	const app = await workflow(async (context) => {
		if (child(context, "CHILD_FILTER_RETURN")) {
			started.resolve();
			await release.promise;
			return textReply("Saved target report");
		}
		parentRequests++;
		if (report(context)) {
			received++;
			return textReply("Parent handled the restored report");
		}
		if (parentRequests > 4 && !child(context, "Restore report delivery"))
			return { ...textReply(""), stopReason: "error", errorMessage: "Fixture detected automatic retry loop" };
		return context.messages.some((message) => message.role === "toolResult")
			? textReply("Parent naturally idle")
			: callReply("subagent", { title: "Filtered return", task: "CHILD_FILTER_RETURN" });
	});
	try {
		const flag = join(app.agentDir, "drop-report.txt");
		await writeFile(flag, "yes");
		await mkdir(join(app.agentDir, "extensions"));
		await writeFile(
			join(app.agentDir, "extensions", "filter-reports.ts"),
			`import {readFileSync} from 'node:fs';export default function(pi){pi.on('context_with_system',event=>readFileSync(${JSON.stringify(flag)},'utf8')==='yes'?{messages:event.messages.filter(message=>message.role!=='custom'||message.customType!=='percho-subagent-report')}:undefined);}`,
		);
		app.backend.onExtensionNotify((event) => notices.push(event.message));
		const parent = await app.create();
		await app.run(parent.sessionId, "Create filter target");
		await started.promise;
		release.resolve();
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		// The parent can still be idle between child completion and automatic report delivery.
		await expect.poll(() => notices).toEqual(["subagent-report-delivery-paused"]);
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
			.toBe(false);
		expect(parentRequests).toBe(3);
		expect(received).toBe(0);
		expect(await readFile(parent.sessionFile as string, "utf8")).not.toContain("percho-subagent-delivery");
		await writeFile(flag, "no");
		await app.run(parent.sessionId, "Restore report delivery");
		await expect.poll(() => received).toBe(1);
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
			.toBe(false);
		expect(parentRequests).toBe(5);
		expect(notices).toHaveLength(1);
	} finally {
		release.resolve();
		await app.close();
	}
});

test.each(["failed", "stopped"])(
	"a %s parent is never restarted by its child's late terminal result",
	async (mode) => {
		const childRelease = latch(),
			childStarted = latch(),
			abortSeen = latch(),
			abortAck = latch();
		let received = 0,
			parentRequests = 0;
		const app = await workflow(
			async (context) => {
				if (child(context, "CHILD_LATE_RETURN")) {
					childStarted.resolve();
					await childRelease.promise;
					return textReply("Late terminal report");
				}
				parentRequests++;
				if (report(context)) {
					received++;
					return textReply("This request must not run");
				}
				if (context.messages.some((message) => message.role === "toolResult"))
					return mode === "failed"
						? { ...textReply(""), stopReason: "error", errorMessage: "Fixture final parent failure" }
						: textReply("Parent naturally idle");
				return callReply("subagent", { title: "Late result", task: "CHILD_LATE_RETURN" });
			},
			{ abortResponse: abortAck.promise, onAbort: () => abortSeen.resolve() },
		);
		try {
			const parent = await app.create();
			await app.run(parent.sessionId, "Delegate before parent outcome");
			await childStarted.promise;
			if (mode === "stopped") {
				const pending = app.backend.abort(parent.sessionId);
				await abortSeen.promise;
				expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status).toBe(
					"cancelling",
				);
				childRelease.resolve();
				await pending;
			} else {
				childRelease.resolve();
				await expect
					.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
					.toBe("done");
			}
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
				.toBe(false);
			expect(received).toBe(0);
			expect(parentRequests).toBe(2);
			const saved = await readFile(parent.sessionFile as string, "utf8");
			expect(saved).not.toContain("percho-subagent-report");
			expect(saved).not.toContain("percho-subagent-delivery");
		} finally {
			abortAck.resolve();
			childRelease.resolve();
			await app.close();
		}
	},
);

test.each([1, 2])(
	"a busy parent receives %s terminal reports after its real side-effect tool in one request",
	async (count) => {
		const toolStarted = latch(),
			childReleases = [latch(), latch()],
			childStarted = latch();
		let response: http.ServerResponse | undefined;
		const received: Context[] = [];
		let parentRequests = 0;
		const server = http.createServer((_req, res) => {
			response = res;
			toolStarted.resolve();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const app = await workflow(async (context) => {
			if (child(context, "CHILD_BUSY_RETURN")) {
				childStarted.resolve();
				await childReleases[lastUser(context).includes("two") ? 1 : 0].promise;
				return textReply("Child report needs the parent's decision");
			}
			parentRequests++;
			if (report(context)) {
				received.push(context);
				return textReply("Parent handles the report after the tool.");
			}
			const tools = context.messages.filter((message) => message.role === "toolResult");
			if (tools.some((message) => message.toolName === "bash"))
				return textReply("Parent side effect complete");
			return tools.length
				? callReply("bash", { command: "node parent-side-effect.mjs" })
				: callReply(
						"subagent",
						count === 1
							? { title: "Busy boundary", task: "CHILD_BUSY_RETURN" }
							: {
									tasks: [
										{ title: "First boundary", task: "CHILD_BUSY_RETURN one" },
										{ title: "Second boundary", task: "CHILD_BUSY_RETURN two" },
									],
								},
					);
		});
		try {
			const port = (server.address() as import("node:net").AddressInfo).port;
			await writeFile(
				join(app.cwd, "parent-side-effect.mjs"),
				`import {appendFile} from 'node:fs/promises';await fetch('http://127.0.0.1:${port}/hold').then(response=>response.text());await appendFile('side-effect.txt','once\\n');`,
			);
			const parent = await app.create();
			await app.backend.prompt(parent.sessionId, "Delegate and run one side effect");
			await childStarted.promise;
			await toolStarted.promise;
			if (count === 2) {
				childReleases[1].resolve();
				await expect
					.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[1]?.status)
					.toBe("done");
			}
			childReleases[0].resolve();
			await expect
				.poll(() =>
					app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.map((run) => run.status),
				)
				.toEqual(Array(count).fill("done"));
			expect(parentRequests).toBe(2);
			await expect(readFile(join(app.cwd, "side-effect.txt"), "utf8")).rejects.toThrow();
			response?.end("release the real tool");
			await expect.poll(() => received.length).toBe(1);
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
				.toBe(false);
			expect(parentRequests).toBe(3);
			expect(await readFile(join(app.cwd, "side-effect.txt"), "utf8")).toBe("once\n");
			expect(JSON.stringify(received[0].messages)).toContain("Child report needs the parent's decision");
			const saved = (await readFile(parent.sessionFile as string, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(
				saved
					.filter((entry) => entry.type === "custom" && entry.customType === "percho-subagent-delivery")
					.flatMap((entry) => entry.data.refs)
					.map((ref) => ref.shortId),
			).toEqual(count === 1 ? ["A1"] : ["A1", "A2"]);
		} finally {
			for (const release of childReleases) release.resolve();
			response?.end("cleanup");
			try {
				await app.close();
			} finally {
				server.closeAllConnections();
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		}
	},
);

test("a user's single-child cancellation is reported as user cancellation while its sibling continues", async () => {
	const release = latch();
	const received: Context[] = [];
	const app = await workflow(async (context) => {
		if (child(context, "CHILD_CANCELLED_ONE") || child(context, "CHILD_UNSTOPPED_TWO")) {
			await release.promise;
			return textReply("Sibling terminal report");
		}
		if (report(context)) {
			received.push(context);
			return textReply("Parent processes owned terminal facts without restarting children");
		}
		return context.messages.some((message) => message.role === "toolResult")
			? textReply("Parent idle")
			: callReply("subagent", {
					tasks: [
						{ title: "Cancel only this", task: "CHILD_CANCELLED_ONE" },
						{ title: "Keep this running", task: "CHILD_UNSTOPPED_TWO" },
					],
				});
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate independent siblings");
		await expect
			.poll(() =>
				app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.map((run) => run.status),
			)
			.toEqual(["running", "running"]);
		const first = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		await app.backend.abort(first?.childSessionId as string);
		await expect.poll(() => received.length).toBe(1);
		expect(
			received[0].messages
				.filter(isReport)
				.map((message) =>
					typeof message.content === "string"
						? message.content
						: message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
				)
				.join("\n"),
		).toContain('"cancellation":"user"');
		expect(
			app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.map((run) => run.status),
		).toEqual(["aborted", "running"]);
		release.resolve();
		await expect.poll(() => received.length).toBe(2);
		expect(
			app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.map((run) => run.status),
		).toEqual(["aborted", "done"]);
	} finally {
		release.resolve();
		await app.close();
	}
});

test("a naturally idle parent processes its child's real terminal report without polling or a new user prompt", async () => {
	const release = latch(),
		started = latch();
	const received: Context[] = [];
	let parentRequests = 0;
	const app = await workflow(async (context) => {
		if (child(context, "CHILD_AUTOMATIC")) {
			started.resolve();
			await release.promise;
			return textReply("Blocked: parent must choose the required product behavior.");
		}
		parentRequests++;
		if (report(context)) {
			received.push(context);
			return textReply("Parent observed the decision blocker; machine completion is separate.");
		}
		return context.messages.some((message) => message.role === "toolResult")
			? textReply("Parent naturally idle")
			: callReply("subagent", { title: "Independent task", task: "CHILD_AUTOMATIC" });
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Create independent child");
		await started.promise;
		expect(parentRequests).toBe(2);
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive).toBe(false);
		release.resolve();
		await expect.poll(() => received.length).toBe(1);
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
			.toBe(false);
		expect(parentRequests).toBe(3);
		expect(JSON.stringify(received[0].messages)).toContain("Blocked: parent must choose");
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toMatchObject([
			{ shortId: "A1", round: 1, status: "done" },
		]);
		const saved = (await readFile(parent.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(
			saved
				.filter((entry) => entry.type === "custom" && entry.customType === "percho-subagent-delivery")
				.flatMap((entry) => entry.data.refs),
		).toMatchObject([{ shortId: "A1", round: 1 }]);
	} finally {
		release.resolve();
		await app.close();
	}
});

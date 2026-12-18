import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { uiResultEntries } from "@percho/shared";
import { expect, test } from "vitest";
import { callReply, isParentReport, lastUser, latch, textReply, workflow } from "./helpers/subagent-workflow";

test("owned status preserves a normal blocked report, sources, and numbering after close/reopen", async () => {
	const release = latch();
	const steps = new Map<string, number>();
	const f = await workflow(async (context) => {
		const user = lastUser(context);
		if (user.includes("CHILD_TASK")) {
			await release.promise;
			return textReply("Report: blocked on review; no goal completion claim");
		}
		const step = steps.get(user) ?? 0;
		steps.set(user, step + 1);
		if (step) return textReply("parent done");
		if (user.includes("STATUS")) return callReply("subagent_status", { id: "A1" });
		return callReply("subagent", { title: "独立标题", task: "CHILD_TASK" });
	});
	try {
		const parent = await f.create();
		await f.run(parent.sessionId, "CREATE");
		expect(f.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toMatchObject([
			{ shortId: "A1", title: "独立标题", round: 1 },
		]);
		expect(await f.backend.closeSession(parent.sessionId, "gc")).toEqual({ closed: false });
		release.resolve();
		await expect
			.poll(() => f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		const status = await f.run(parent.sessionId, "STATUS");
		expect(JSON.stringify(status)).toContain("Report: blocked on review");
		const run = status.transcript.subagents?.[0];
		expect(run).toMatchObject({ status: "done", title: "独立标题", shortId: "A1" });
		expect(await readFile(run?.sessionFile ?? "", "utf8")).toContain("独立标题");
		await expect.poll(() => f.backend.closeSession(parent.sessionId)).toEqual({ closed: true });
		await f.backend.openSession(parent.sessionFile ?? "");
		expect(f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]).toMatchObject({
			shortId: "A1",
			status: "done",
			report: expect.stringContaining("blocked"),
		});
		await f.run(parent.sessionId, "CREATE AGAIN");
		expect(
			f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.map((run) => run.shortId),
		).toEqual(["A1", "A2"]);
	} finally {
		release.resolve();
		await f.close();
	}
});

test("single cancellation settles only its target; stopping the idle parent settles all and starts no extra model", async () => {
	const gates = [latch(), latch()];
	let first = true;
	const f = await workflow(async (context) => {
		const user = lastUser(context);
		if (user.includes("CHILD_0")) {
			await gates[0]?.promise;
			return textReply("late first report");
		}
		if (user.includes("CHILD_1")) {
			await gates[1]?.promise;
			return textReply("late second report");
		}
		if (
			user.includes("CANCEL") &&
			!context.messages.some((m) => m.role === "toolResult" && m.toolCallId === "cancel")
		)
			return callReply("subagent_cancel", { id: "A1" }, "cancel");
		if (first) {
			first = false;
			return callReply("subagent", {
				tasks: [
					{ title: "First", task: "CHILD_0" },
					{ title: "Second", task: "CHILD_1" },
				],
			});
		}
		return textReply("parent idle");
	});
	try {
		const parent = await f.create();
		await f.run(parent.sessionId, "CREATE");
		await expect.poll(() => f.requests.filter((c) => lastUser(c).includes("CHILD_")).length).toBe(2);
		await f.run(parent.sessionId, "CANCEL");
		expect(
			f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.map((run) => run.status),
		).toEqual(["aborted", "running"]);
		const before = f.requests.length;
		await f.backend.abort(parent.sessionId);
		expect(
			f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.map((run) => run.status),
		).toEqual(["aborted", "aborted"]);
		for (const gate of gates) gate.resolve();
		await f.backend.closeSession(parent.sessionId);
		expect(f.requests).toHaveLength(before);
	} finally {
		for (const gate of gates) gate.resolve();
		await f.close();
	}
});

test("multiple creates share five execution slots and cancel queued work without starting it", async () => {
	const gates = Array.from({ length: 10 }, () => latch());
	const started: number[] = [];
	const calls = new Map<string, number>();
	const f = await workflow(async (context) => {
		const user = lastUser(context),
			child = user.match(/CHILD_(\d+)/);
		if (child) {
			const i = Number(child[1]);
			started.push(i);
			await gates[i]?.promise;
			return textReply(`report ${i}`);
		}
		const n = calls.get(user) ?? 0;
		calls.set(user, n + 1);
		if (n) return textReply("parent idle");
		const offset = user.includes("SECOND") ? 5 : 0;
		return callReply("subagent", {
			tasks: Array.from({ length: 5 }, (_, i) => ({ title: "Repeated", task: `CHILD_${i + offset}` })),
		});
	});
	try {
		const parent = await f.create();
		await f.run(parent.sessionId, "FIRST");
		await expect.poll(() => started.length).toBe(5);
		await f.run(parent.sessionId, "SECOND");
		expect(started).toHaveLength(5);
		const runs = () => f.backend.getSessionBaseline(parent.sessionId).transcript.subagents ?? [];
		expect(runs()).toHaveLength(10);
		expect(runs().filter((r) => r.status === "queued")).toHaveLength(5);
		expect(runs().map((r) => r.shortId)).toEqual(Array.from({ length: 10 }, (_, i) => `A${i + 1}`));
		gates[0]?.resolve();
		await expect.poll(() => started.length).toBe(6);
		expect(runs().filter((r) => r.status === "done")).toHaveLength(1);
		await f.backend.abort(parent.sessionId);
		expect(started).toHaveLength(6);
		expect(runs().filter((r) => r.status === "aborted")).toHaveLength(9);
	} finally {
		for (const gate of gates) gate.resolve();
		await f.close();
	}
});

test("a batch of six is rejected before accepting or starting any child", async () => {
	let childRequests = 0;
	const f = await workflow((context) => {
		if (lastUser(context).includes("CHILD_OVERSIZED")) {
			childRequests++;
			return textReply("This child must not start");
		}
		if (context.messages.some((message) => message.role === "toolResult"))
			return textReply("Parent observed the batch result");
		return callReply("subagent", {
			tasks: Array.from({ length: 6 }, (_, i) => ({ title: `Task ${i}`, task: "CHILD_OVERSIZED" })),
		});
	});
	try {
		const parent = await f.create();
		await f.run(parent.sessionId, "Submit an oversized batch");
		const result = f.requests
			.flatMap((request) => request.messages)
			.find((message) => message.role === "toolResult" && message.toolName === "subagent");
		expect(result).toMatchObject({ isError: true });
		expect(f.backend.getSessionBaseline(parent.sessionId).transcript.subagents ?? []).toEqual([]);
		expect(childRequests).toBe(0);
	} finally {
		await f.close();
	}
});

test("another parent and a recalled source cannot control an old short id; numbering is never reused", async () => {
	const steps = new Map<string, number>();
	const f = await workflow((context) => {
		const user = lastUser(context);
		if (user.includes("CHILD_TASK")) return textReply("child report");
		const n = steps.get(user) ?? 0;
		steps.set(user, n + 1);
		if (n) return textReply("parent done");
		if (user.includes("STATUS")) return callReply("subagent_status", { id: "A1" });
		return callReply("subagent", { title: "Same title", task: "CHILD_TASK" });
	});
	try {
		const first = await f.create(),
			second = await f.create();
		await f.run(first.sessionId, "CREATE FIRST");
		await expect
			.poll(() => f.backend.getSessionBaseline(first.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		const foreign = await f.run(second.sessionId, "STATUS FOREIGN");
		expect(JSON.stringify(foreign)).toContain("Unknown subagent A1 in this parent and branch");
		await expect
			.poll(async () => await readFile(first.sessionFile as string, "utf8"))
			.toContain("percho-subagent-delivery");
		await expect.poll(() => f.backend.getSessionBaseline(first.sessionId).transcript.agentActive).toBe(false);
		await f.backend.recallMessage(first.sessionId, { text: "CREATE FIRST" });
		const old = await f.run(first.sessionId, "STATUS OLD BRANCH");
		expect(JSON.stringify(old)).toContain("Unknown subagent A1 in this parent and branch");
		await f.run(first.sessionId, "CREATE NEW BRANCH");
		expect(f.backend.getSessionBaseline(first.sessionId).transcript.subagents?.map((r) => r.shortId)).toEqual(
			["A2"],
		);
	} finally {
		await f.close();
	}
});

test("nested acceptance survives an outer script error and restores one current card", async () => {
	const gate = latch();
	let parentCalls = 0;
	const f = await workflow(
		async (context) => {
			if (lastUser(context).includes("CHILD_TASK")) {
				await gate.promise;
				return textReply("nested child report");
			}
			if (parentCalls++ === 0)
				return callReply("codemode", {
					code: 'await tools.subagent({title:"Nested title",task:"CHILD_TASK"});throw new Error("outer failed")',
				});
			return textReply("parent done");
		},
		{ codemode: true },
	);
	try {
		const parent = await f.create();
		await f.run(parent.sessionId, "NESTED");
		expect(f.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toMatchObject([
			{ shortId: "A1", title: "Nested title" },
		]);
		gate.resolve();
		await expect
			.poll(() => f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		await expect.poll(() => f.backend.closeSession(parent.sessionId)).toEqual({ closed: true });
		await f.backend.openSession(parent.sessionFile ?? "");
		const baseline = f.backend.getSessionBaseline(parent.sessionId);
		const rows = baseline.transcript.messages.flatMap((m) => (m.kind === "subagent" ? m.runs : []));
		expect(rows).toMatchObject([{ shortId: "A1", title: "Nested title", status: "done" }]);
		expect(rows).toHaveLength(1);
		expect(JSON.stringify(baseline)).toContain("outer failed");
	} finally {
		gate.resolve();
		await f.close();
	}
});

test("post-acceptance filesystem startup errors retain every identity and do not start a child model", async () => {
	let calls = 0;
	const f = await workflow(() =>
		calls++ === 0
			? callReply("subagent", {
					tasks: [
						{ title: "First", task: "CHILD_FIRST" },
						{ title: "Second", task: "CHILD_SECOND" },
					],
				})
			: textReply("parent continued"),
	);
	try {
		await writeFile(`${f.agentDir}/sessions-subagents`, "External filesystem obstruction");
		const parent = await f.create();
		await f.run(parent.sessionId, "CREATE");
		await expect
			.poll(() => f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.map((r) => r.status))
			.toEqual(["failed", "failed"]);
		const runs = f.backend.getSessionBaseline(parent.sessionId).transcript.subagents;
		expect(runs).toMatchObject([
			{ shortId: "A1", title: "First", error: expect.any(String) },
			{ shortId: "A2", title: "Second", error: expect.any(String) },
		]);
		// A failed child can wake the parent to collect its terminal report. This is a parent
		// request, not a child model invocation. Every request must still belong to CREATE.
		expect(f.requests.every((context) => lastUser(context).includes("CREATE"))).toBe(true);
		expect(f.requests.filter((context) => !context.messages.some(isParentReport)).length).toBeLessThanOrEqual(
			2,
		);
	} finally {
		await f.close();
	}
});

test("an actual unfinished disk snapshot reopens as interrupted without a model call or id reuse", async () => {
	const gate = latch();
	const steps = new Map<string, number>();
	const f = await workflow(async (context) => {
		const user = lastUser(context);
		if (user.includes("CHILD_TASK")) {
			await gate.promise;
			return textReply("child report");
		}
		const n = steps.get(user) ?? 0;
		steps.set(user, n + 1);
		return n
			? textReply("parent idle")
			: callReply("subagent", { title: "Interrupted title", task: "CHILD_TASK" });
	});
	try {
		const parent = await f.create();
		await f.run(parent.sessionId, "CREATE");
		await expect
			.poll(() => f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("running");
		const snapshot = await readFile(parent.sessionFile ?? "", "utf8");
		await f.backend.abort(parent.sessionId);
		await f.backend.closeSession(parent.sessionId);
		// Restore bytes captured from the real active SDK file, simulating an interrupted process checkpoint.
		await writeFile(parent.sessionFile ?? "", snapshot);
		const count = f.requests.length;
		await f.backend.openSession(parent.sessionFile ?? "");
		expect(f.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toMatchObject([
			{ shortId: "A1", title: "Interrupted title", status: "interrupted" },
		]);
		expect(f.requests).toHaveLength(count);
		await f.run(parent.sessionId, "CREATE SECOND");
		expect(
			f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.map((r) => r.shortId),
		).toEqual(["A1", "A2"]);
	} finally {
		gate.resolve();
		await f.close();
	}
});

test("host shutdown waits for child cleanup and persists the real aborted terminal", async () => {
	const gate = latch();
	let parentCalls = 0;
	const f = await workflow(async (context) => {
		if (lastUser(context).includes("CHILD_TASK")) {
			await gate.promise;
			return textReply("late child report");
		}
		return parentCalls++ === 0
			? callReply("subagent", { title: "Shutdown child", task: "CHILD_TASK" })
			: textReply("parent idle");
	});
	try {
		const parent = await f.create();
		await f.run(parent.sessionId, "CREATE");
		await expect
			.poll(() => f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("running");
		const count = f.requests.length;
		await expect(f.backend.shutdown()).resolves.toBeUndefined();
		const facts = uiResultEntries(SessionManager.open(parent.sessionFile ?? "").getBranch());
		expect(facts.find((r) => r.data.payload.kind === "subagent")?.data.payload).toMatchObject({
			kind: "subagent",
			runs: [{ shortId: "A1", status: "aborted" }],
		});
		expect(f.requests).toHaveLength(count);
	} finally {
		gate.resolve();
		await f.close();
	}
});

test("the acceptance capability summary excludes the whole management family just like the actual child", async () => {
	let parentCalls = 0;
	const f = await workflow((context) => {
		if (lastUser(context).includes("CHILD_TASK")) return textReply("child report");
		return parentCalls++ === 0
			? callReply("subagent", { title: "Restricted child", task: "CHILD_TASK", agent: "restricted" })
			: textReply("parent idle");
	});
	try {
		await mkdir(`${f.agentDir}/agents`);
		await writeFile(
			`${f.agentDir}/agents/restricted.md`,
			"---\nname: restricted\ntools: read, subagent, subagent_status, subagent_cancel\n---\nRead the task.",
		);
		const parent = await f.create();
		await f.run(parent.sessionId, "CREATE");
		const next = f.requests.find((c) =>
			c.messages.some((m) => m.role === "toolResult" && m.toolName === "subagent"),
		);
		const result = next?.messages.find((m) => m.role === "toolResult" && m.toolName === "subagent");
		expect(JSON.stringify(result)).toContain("Effective tool allowance: read;");
		await expect.poll(() => f.requests.some((c) => lastUser(c).includes("CHILD_TASK"))).toBe(true);
		const child = f.requests.find((c) => lastUser(c).includes("CHILD_TASK"));
		expect(
			child?.messages
				.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
				.map((tool) => tool.name),
		).toEqual(["read"]);
		await expect
			.poll(() => f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.tools)
			.toEqual(["read"]);
	} finally {
		await f.close();
	}
});

test("a queued persistence failure cannot finish parent stop ahead of still-settling sibling model requests", async () => {
	const gate = latch(),
		abortReply = latch(),
		aborted = latch();
	let parentCalls = 0,
		aborts = 0;
	const f = await workflow(
		async (context) => {
			if (lastUser(context).includes("CHILD_TASK")) {
				await gate.promise;
				return textReply("late report");
			}
			const call = parentCalls++;
			return call === 0
				? callReply("subagent", {
						tasks: Array.from({ length: 5 }, (_, i) => ({ title: `Task ${i}`, task: `CHILD_TASK ${i}` })),
					})
				: call === 1
					? callReply("subagent", { title: "Queued task", task: "CHILD_TASK 5" }, "queued-sixth")
					: textReply("parent idle");
		},
		{
			abortResponse: abortReply.promise,
			onAbort: () => {
				if (++aborts === 5) aborted.resolve();
			},
		},
	);
	let file = "";
	let shutting: Promise<void> | undefined;
	try {
		const parent = await f.create();
		file = parent.sessionFile ?? "";
		await f.run(parent.sessionId, "CREATE");
		await expect.poll(() => f.requests.filter((c) => lastUser(c).includes("CHILD_TASK")).length).toBe(5);
		expect(f.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toHaveLength(6);
		expect(
			f.backend
				.getSessionBaseline(parent.sessionId)
				.transcript.subagents?.filter((r) => r.status === "queued"),
		).toHaveLength(1);
		await chmod(file, 0o400);
		let finished = false;
		shutting = f.backend.abort(parent.sessionId).finally(() => {
			finished = true;
		});
		void shutting.catch(() => {});
		await aborted.promise;
		// An actual I/O roundtrip lets a premature rejected stop reach its public caller.
		await readFile(file);
		expect(finished).toBe(false);
		await chmod(file, 0o600);
		abortReply.resolve();
		await expect(shutting).rejects.toThrow(/stop|cleanup/);
		expect(aborts).toBe(5);
	} finally {
		if (file) await chmod(file, 0o600);
		abortReply.resolve();
		gate.resolve();
		await shutting?.catch(() => {});
		await f.close();
	}
});

import { expect, test } from "vitest";
import { callReply, lastUser, textReply, workflow } from "./helpers/subagent-workflow";

test("a real pending child permission is reported as waiting, not model execution", async () => {
	let calls = 0;
	const f = await workflow(
		(context) => {
			if (lastUser(context).includes("CHILD_TASK"))
				return callReply("bash", { command: "rm -rf isolated-output" });
			return calls++ === 0
				? callReply("subagent", { title: "Permission task", task: "CHILD_TASK" })
				: textReply("parent idle");
		},
		{ permissionGates: true },
	);
	try {
		const parent = await f.create();
		await f.run(parent.sessionId, "CREATE");
		await expect.poll(() => f.backend.getPendingInteractions().permissions.length).toBe(1);
		expect(f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status).toBe("waiting");
		const requests = f.requests.length;
		await f.backend.abort(parent.sessionId);
		expect(f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status).toBe("aborted");
		expect(f.requests).toHaveLength(requests);
	} finally {
		await f.close();
	}
});

test("SDK automatic retry remains active and is reported separately until cancelled", async () => {
	let calls = 0;
	const f = await workflow(
		(context) => {
			if (lastUser(context).includes("CHILD_TASK"))
				return { ...textReply(""), stopReason: "error", errorMessage: "429 rate limit exceeded" };
			return calls++ === 0
				? callReply("subagent", { title: "Retry task", task: "CHILD_TASK" })
				: textReply("parent idle");
		},
		{ retry: { enabled: true, maxRetries: 1, baseDelayMs: 10000 } },
	);
	try {
		const parent = await f.create();
		await f.run(parent.sessionId, "CREATE");
		await expect
			.poll(() => f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status, {
				timeout: 1000,
			})
			.toBe("retrying");
		const requests = f.requests.length;
		await f.backend.abort(parent.sessionId);
		expect(f.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status).toBe("aborted");
		expect(f.requests).toHaveLength(requests);
	} finally {
		await f.close();
	}
});

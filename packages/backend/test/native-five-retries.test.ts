import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { callReply, lastUser, latch, textReply, workflow } from "./helpers/subagent-workflow";

const isSummary = (context: Context) =>
	JSON.stringify(context.messages[0]).includes("context summarization assistant");

test("ordinary requests default to five retries", async () => {
	const started = latch();
	let attempts = 0;
	const app = await workflow(
		() => {
			attempts++;
			if (attempts === 1) vi.useFakeTimers();
			started.resolve();
			return attempts < 6
				? { ...textReply(""), stopReason: "error", errorMessage: "503 Service Unavailable" }
				: textReply("Success");
		},
		{ retry: { enabled: true } },
	);
	const delays: number[] = [];
	const unsubscribe = app.backend.onEvent((_id, event) => {
		if (event.type === "auto_retry_start") delays.push(event.delayMs);
	});
	try {
		const session = await app.create();
		const request = app.run(session.sessionId, "hello");
		await started.promise;
		await vi.advanceTimersByTimeAsync(65000);
		vi.useRealTimers();
		await request;
		expect(attempts).toBe(6);
		expect(delays).toEqual([2000, 4000, 8000, 16000, 32000]);
	} finally {
		unsubscribe();
		vi.useRealTimers();
		await app.close();
	}
}, 30000);

test("automatic summaries respect explicitly disabled retries", async () => {
	const started = latch();
	let summaries = 0;
	const app = await workflow((context) => {
		if (isSummary(context)) {
			summaries++;
			if (summaries === 1) vi.useFakeTimers();
			started.resolve();
			return summaries === 1
				? { ...textReply(""), stopReason: "error", errorMessage: "503 Service Unavailable" }
				: textReply("Summary");
		}
		const reply = textReply("response");
		return lastUser(context).includes("ARM")
			? { ...reply, usage: { ...reply.usage, input: 110_000, totalTokens: 110_001 } }
			: reply;
	});
	try {
		const path = join(app.agentDir, "settings.json");
		const settings = JSON.parse(await readFile(path, "utf8"));
		await writeFile(
			path,
			JSON.stringify({
				...settings,
				compaction: { enabled: true, keepRecentTokens: 50, reserveTokens: 1000 },
			}),
		);
		const session = await app.create();
		for (let i = 0; i < 3; i++) await app.run(session.sessionId, `history ${i} ${"old ".repeat(100)}`);
		const request = app.run(session.sessionId, "ARM");
		await started.promise;
		await vi.advanceTimersByTimeAsync(3000);
		vi.useRealTimers();
		await request;
		expect(summaries).toBe(1);
	} finally {
		vi.useRealTimers();
		await app.close();
	}
}, 30000);

test.each([
	{ mode: "automatic", maxRetries: undefined, attempts: 6 },
	{ mode: "manual", maxRetries: undefined, attempts: 6 },
	{ mode: "automatic", maxRetries: 1, attempts: 2 },
	{ mode: "manual", maxRetries: 1, attempts: 2 },
] as const)(
	"$mode summaries use the configured retry budget",
	async ({ mode, maxRetries, attempts }) => {
		const started = latch();
		let summaries = 0;
		const app = await workflow(
			(context) => {
				if (isSummary(context)) {
					summaries++;
					if (summaries === 1) vi.useFakeTimers();
					started.resolve();
					return summaries < attempts
						? { ...textReply(""), stopReason: "error", errorMessage: "503 Service Unavailable" }
						: textReply("Summary succeeds.");
				}
				const reply = textReply("response");
				return lastUser(context).includes("ARM")
					? { ...reply, usage: { ...reply.usage, input: 110_000, totalTokens: 110_001 } }
					: reply;
			},
			{ retry: { enabled: true, maxRetries } },
		);
		const delays: number[] = [];
		let finished = 0;
		const unsubscribe = app.backend.onEvent((_id, event) => {
			if (event.type === "summarization_retry_scheduled") delays.push(event.delayMs);
			if (event.type === "summarization_retry_finished") finished++;
		});
		try {
			const path = join(app.agentDir, "settings.json");
			const settings = JSON.parse(await readFile(path, "utf8"));
			await writeFile(
				path,
				JSON.stringify({
					...settings,
					compaction: { enabled: true, keepRecentTokens: 50, reserveTokens: 1000 },
				}),
			);
			const session = await app.create();
			for (let i = 0; i < 3; i++) await app.run(session.sessionId, `history ${i} ${"old ".repeat(100)}`);
			const request =
				mode === "automatic" ? app.run(session.sessionId, "ARM") : app.backend.compact(session.sessionId);
			await started.promise;
			await vi.advanceTimersByTimeAsync(65000);
			vi.useRealTimers();
			await request;
			expect(summaries).toBe(attempts);
			expect(delays).toEqual(attempts === 6 ? [2000, 4000, 8000, 16000, 32000] : [2000]);
			expect(finished).toBe(1);
		} finally {
			unsubscribe();
			vi.useRealTimers();
			await app.close();
		}
	},
	30000,
);

async function prepareHistory(app: Awaited<ReturnType<typeof workflow>>) {
	const path = join(app.agentDir, "settings.json");
	const settings = JSON.parse(await readFile(path, "utf8"));
	await writeFile(
		path,
		JSON.stringify({ ...settings, compaction: { enabled: true, keepRecentTokens: 50, reserveTokens: 1000 } }),
	);
	const session = await app.create();
	for (let i = 0; i < 3; i++) await app.run(session.sessionId, `history ${i} ${"old ".repeat(100)}`);
	return session;
}

test("manual summary exhaustion publishes five retries and preserves its error", async () => {
	const started = latch();
	let attempts = 0;
	const app = await workflow(
		(context) => {
			if (!isSummary(context)) return textReply("response");
			if (++attempts === 1) vi.useFakeTimers();
			started.resolve();
			return { ...textReply(""), stopReason: "error", errorMessage: "503 Service Unavailable" };
		},
		{ retry: { enabled: true } },
	);
	const delays: number[] = [];
	let finished = 0;
	const unsub = app.backend.onEvent((_id, event) => {
		if (event.type === "summarization_retry_scheduled") delays.push(event.delayMs);
		if (event.type === "summarization_retry_finished") finished++;
	});
	try {
		const session = await prepareHistory(app);
		const request = app.backend.compact(session.sessionId);
		const outcome = expect(request).rejects.toThrow("503 Service Unavailable");
		await started.promise;
		await vi.advanceTimersByTimeAsync(65000);
		vi.useRealTimers();
		await outcome;
		expect(attempts).toBe(6);
		expect(delays).toEqual([2000, 4000, 8000, 16000, 32000]);
		expect(finished).toBe(1);
		expect((await readFile(session.sessionFile as string, "utf8")).split('"type":"compaction"')).toHaveLength(
			1,
		);
	} finally {
		unsub();
		vi.useRealTimers();
		await app.close();
	}
}, 30000);

test("cancel during summary backoff stops further model attempts", async () => {
	const scheduled = latch();
	let attempts = 0;
	const app = await workflow(
		(context) => {
			if (!isSummary(context)) return textReply("response");
			if (++attempts === 1) vi.useFakeTimers();
			return { ...textReply(""), stopReason: "error", errorMessage: "503 Service Unavailable" };
		},
		{ retry: { enabled: true } },
	);
	const delays: number[] = [];
	const unsub = app.backend.onEvent((_id, event) => {
		if (event.type === "summarization_retry_scheduled") {
			delays.push(event.delayMs);
			scheduled.resolve();
		}
	});
	try {
		const session = await prepareHistory(app);
		const request = app.backend.compact(session.sessionId);
		const outcome = expect(request).rejects.toThrow("Compaction cancelled");
		await scheduled.promise;
		await app.backend.abort(session.sessionId);
		await vi.advanceTimersByTimeAsync(65000);
		vi.useRealTimers();
		await outcome;
		expect(attempts).toBe(1);
		expect(delays).toEqual([2000]);
		expect((await readFile(session.sessionFile as string, "utf8")).split('"type":"compaction"')).toHaveLength(
			1,
		);
	} finally {
		unsub();
		vi.useRealTimers();
		await app.close();
	}
}, 30000);

test.each(["automatic", "manual"] as const)(
	"%s summary does not retry an unauthorized response",
	async (mode) => {
		let attempts = 0;
		const app = await workflow(
			(context) => {
				if (isSummary(context)) {
					attempts++;
					return { ...textReply(""), stopReason: "error", errorMessage: "401 Unauthorized" };
				}
				const reply = textReply("response");
				return lastUser(context).includes("ARM")
					? { ...reply, usage: { ...reply.usage, input: 110_000, totalTokens: 110_001 } }
					: reply;
			},
			{ retry: { enabled: true } },
		);
		const retries: string[] = [];
		const errors: string[] = [];
		const unsub = app.backend.onEvent((_id, event) => {
			if (event.type === "summarization_retry_scheduled") retries.push(event.type);
			if (event.type === "compaction_end" && event.errorMessage) errors.push(event.errorMessage);
		});
		try {
			const session = await prepareHistory(app);
			if (mode === "manual")
				await expect(app.backend.compact(session.sessionId)).rejects.toThrow("401 Unauthorized");
			else await app.run(session.sessionId, "ARM");
			expect(attempts).toBe(1);
			expect(retries).toEqual([]);
			expect(errors).toEqual([expect.stringContaining("401 Unauthorized")]);
		} finally {
			unsub();
			await app.close();
		}
	},
	30000,
);

test("a split summary does not regenerate successful history when turn summary retries", async () => {
	const started = latch();
	let history = 0;
	let prefix = 0;
	let calls = 0;
	const app = await workflow(
		(context) => {
			if (isSummary(context)) {
				if (JSON.stringify(context).includes("earlier context from an ongoing conversation")) {
					if (++prefix === 1) {
						vi.useFakeTimers();
						started.resolve();
						return { ...textReply(""), stopReason: "error", errorMessage: "503 Service Unavailable" };
					}
					return textReply("Turn summary");
				}
				history++;
				return textReply("History summary");
			}
			if (lastUser(context).includes("SPLIT_TURN")) {
				if (calls++ === 0) return callReply("write", { path: "split.txt", content: "written once" });
				return textReply("final content ".repeat(100));
			}
			return textReply("response");
		},
		{ retry: { enabled: true } },
	);
	try {
		const session = await prepareHistory(app);
		await app.run(session.sessionId, "SPLIT_TURN");
		const request = app.backend.compact(session.sessionId);
		await started.promise;
		await vi.advanceTimersByTimeAsync(65000);
		vi.useRealTimers();
		await request;
		expect({ history, prefix, calls }).toEqual({ history: 1, prefix: 2, calls: 2 });
		expect(await readFile(join(app.cwd, "split.txt"), "utf8")).toBe("written once");
		const saved = await readFile(session.sessionFile as string, "utf8");
		expect(saved).toContain("History summary");
		expect(saved).toContain("Turn summary");
	} finally {
		vi.useRealTimers();
		await app.close();
	}
}, 30000);

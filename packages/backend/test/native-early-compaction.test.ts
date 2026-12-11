import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { callReply, lastUser, textReply, workflow } from "./helpers/subagent-workflow";

const isSummary = (context: Context) =>
	JSON.stringify(context.messages[0]).includes("context summarization assistant");
const withUsage = (message: AssistantMessage, total: number): AssistantMessage => ({
	...message,
	usage: { ...message.usage, input: total - 1, totalTokens: total },
});

async function configure(app: Awaited<ReturnType<typeof workflow>>, extra: Record<string, unknown> = {}) {
	const path = join(app.agentDir, "settings.json");
	const settings = JSON.parse(await readFile(path, "utf8"));
	await writeFile(
		path,
		JSON.stringify({
			...settings,
			compaction: { enabled: true, keepRecentTokens: 50, reserveTokens: 1000 },
			...extra,
		}),
	);
}

async function seed(app: Awaited<ReturnType<typeof workflow>>, id: string) {
	for (let i = 0; i < 3; i++) await app.run(id, `seed ${i} ${"history ".repeat(100)}`);
}

test.each([
	{ name: "below default 80%", usage: 102299, expected: false },
	{ name: "at default 80%", usage: 102300, expected: true },
	{ name: "above default 80%", usage: 102301, expected: true },
	{ name: "explicit 90% below", usage: 102300, guard: { thresholdPct: 90 }, expected: false },
	{ name: "explicit 75% at boundary", usage: 95900, guard: { thresholdPct: 75 }, expected: true },
	{ name: "guard disabled", usage: 102300, guard: { enabled: false }, expected: false },
	{ name: "SDK auto disabled", usage: 102300, native: false, expected: false },
	{ name: "native reserve exact boundary does not trigger", usage: 87900, reserve: 40000, expected: false },
	{ name: "native reserve earlier than 80%", usage: 87901, reserve: 40000, expected: true },
])(
	"$name",
	async ({ usage, guard, native = true, reserve = 1000, expected }) => {
		const app = await workflow((context) => {
			if (isSummary(context)) return textReply("summary of the earlier conversation");
			return lastUser(context).includes("ARM") ? withUsage(textReply("ready"), usage) : textReply("done");
		});
		const events: string[] = [];
		const off = app.backend.onEvent((_id, event) => {
			if (event.type === "compaction_start" || event.type === "compaction_end") events.push(event.type);
		});
		try {
			await configure(app, {
				compaction: { enabled: native, keepRecentTokens: 50, reserveTokens: reserve },
				...(guard ? { compactionGuard: guard } : {}),
			});
			const { sessionId } = await app.create();
			await seed(app, sessionId);
			await app.run(sessionId, "ARM");
			app.requests.length = 0;
			events.length = 0;
			const baseline = await app.run(sessionId, "x".repeat(400));
			expect(app.requests.map(isSummary)).toEqual(expected ? [true, false] : [false]);
			expect(events).toEqual(expected ? ["compaction_start", "compaction_end"] : []);
			expect(JSON.stringify(app.requests.at(-1)?.messages)).toContain("x".repeat(400));
			expect(baseline.transcript.pendingMessages).toEqual([]);
		} finally {
			off();
			await app.close();
		}
	},
	30000,
);

test("native post-response reserve check survives disabled guard", async () => {
	const app = await workflow((context) => {
		if (isSummary(context)) return textReply("summary");
		return lastUser(context).includes("NATIVE_ARM") ? withUsage(textReply("done"), 88001) : textReply("seed");
	});
	try {
		await configure(app, {
			compaction: { enabled: true, keepRecentTokens: 50, reserveTokens: 40000 },
			compactionGuard: { enabled: false },
		});
		const { sessionId } = await app.create();
		await seed(app, sessionId);
		app.requests.length = 0;
		const baseline = await app.run(sessionId, "NATIVE_ARM");
		expect(app.requests.map(isSummary)).toEqual([false, true]);
		expect(baseline.transcript.pendingMessages).toEqual([]);
	} finally {
		await app.close();
	}
}, 30000);

test("a large input makes previously uncompacted short history eligible before dispatch", async () => {
	const app = await workflow((context) => {
		if (isSummary(context)) return textReply("summary");
		return lastUser(context).includes("ARM_SHORT_HISTORY")
			? withUsage(textReply("ready"), 103000)
			: textReply("done");
	});
	const compactions: string[] = [];
	const off = app.backend.onEvent((_id, event) => {
		if (event.type === "compaction_start" || event.type === "compaction_end") compactions.push(event.type);
	});
	try {
		// Keep the seeded conversation (including the system prompt and declarations),
		// but not the 105k estimated tokens added by the next input.
		await configure(app, { compaction: { enabled: true, keepRecentTokens: 32_000, reserveTokens: 1_000 } });
		const { sessionId } = await app.create();
		await seed(app, sessionId);
		await app.run(sessionId, "ARM_SHORT_HISTORY");
		expect(app.requests.filter(isSummary)).toHaveLength(0);
		expect(compactions).toEqual([]);
		app.requests.length = 0;
		const input = `NEW_INPUT_${"x".repeat(420_000)}`;
		const baseline = await app.run(sessionId, input);
		const order = app.requests.map(isSummary);
		expect(order.indexOf(true)).toBeGreaterThanOrEqual(0);
		expect(order.lastIndexOf(true)).toBeLessThan(order.indexOf(false));
		expect(order.filter((summary) => !summary)).toHaveLength(1);
		expect(compactions).toEqual(["compaction_start", "compaction_end"]);
		expect(
			JSON.stringify(app.requests.find((context) => !isSummary(context))?.messages).split(input),
		).toHaveLength(2);
		expect(baseline.transcript.pendingMessages).toEqual([]);
	} finally {
		off();
		await app.close();
	}
}, 30000);

test("a large first input of a new turn compacts before dispatch without dropping it", async () => {
	const app = await workflow((context) =>
		isSummary(context) ? textReply("short summary") : textReply("done"),
	);
	try {
		await configure(app);
		const { sessionId } = await app.create();
		await seed(app, sessionId);
		app.requests.length = 0;
		const input = `LARGE_INPUT_${"x".repeat(420000)}`;
		const baseline = await app.run(sessionId, input);
		expect(app.requests.map(isSummary)).toEqual([true, false]);
		expect(JSON.stringify(app.requests[1].messages).split(input)).toHaveLength(2);
		expect(baseline.transcript.pendingMessages).toEqual([]);
	} finally {
		await app.close();
	}
}, 30000);

test("a large first-ever input is dispatched when there is no compactable history", async () => {
	const app = await workflow(() => textReply("done"));
	try {
		await configure(app);
		const { sessionId } = await app.create();
		const input = `FIRST_INPUT_${"x".repeat(420000)}`;
		const baseline = await app.run(sessionId, input);
		expect(app.requests.map(isSummary)).toEqual([false]);
		expect(JSON.stringify(app.requests[0].messages).split(input)).toHaveLength(2);
		expect(baseline.transcript.pendingMessages).toEqual([]);
	} finally {
		await app.close();
	}
}, 30000);

test("two real tool writes finish before the next request is compacted", async () => {
	let calls = 0;
	const app = await workflow((context) => {
		if (isSummary(context)) return textReply("short summary");
		if (!lastUser(context).includes("RUN_TOOLS")) return textReply("seed reply");
		const index = calls++;
		if (index < 2)
			return withUsage(
				callReply("write", { path: `effect-${index}.txt`, content: `effect ${index}` }, `write-${index}`),
				index === 0 ? 100 : 103000,
			);
		return textReply("finished");
	});
	const timeline: string[] = [];
	const off = app.backend.onEvent((_id, event) => {
		if (
			event.type === "tool_execution_end" ||
			event.type === "compaction_start" ||
			event.type === "compaction_end"
		)
			timeline.push(event.type);
	});
	try {
		await configure(app);
		const { sessionId } = await app.create();
		await seed(app, sessionId);
		app.requests.length = 0;
		timeline.length = 0;
		const baseline = await app.run(sessionId, "RUN_TOOLS");
		expect(app.requests.map(isSummary)).toEqual([false, false, true, true, false]);
		expect(timeline).toEqual([
			"tool_execution_end",
			"tool_execution_end",
			"compaction_start",
			"compaction_end",
		]);
		expect(calls).toBe(3);
		for (let i = 0; i < 2; i++)
			expect(await readFile(join(app.cwd, `effect-${i}.txt`), "utf8")).toBe(`effect ${i}`);
		expect(baseline.transcript.pendingMessages).toEqual([]);
	} finally {
		off();
		await app.close();
	}
}, 30000);

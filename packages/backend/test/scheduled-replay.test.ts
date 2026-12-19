import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { PiBackend } from "../src/pi-backend";
import { scheduleInstance } from "./helpers/schedule-instance";

const reads = vi.hoisted(() => ({ file: "", stream: 0, whole: 0 }));
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		readFile: ((...args: Parameters<typeof fs.readFile>) => {
			if (args[0] === reads.file) reads.whole++;
			return fs.readFile(...args);
		}) as typeof fs.readFile,
		open: (async (...args: Parameters<typeof fs.open>) => {
			const file = await fs.open(...args);
			if (args[0] === reads.file) {
				const stream = file.createReadStream.bind(file);
				file.createReadStream = (...options) => {
					reads.stream++;
					return stream(...options);
				};
			}
			return file;
		}) as typeof fs.open,
	};
});

const date = "2025-01-01T00:00:00.000Z";
const when = Date.parse(date);
let backend: PiBackend | undefined;
let dir: string | undefined;
afterEach(async () => {
	await backend?.shutdown();
	vi.unstubAllEnvs();
	if (dir) await rm(dir, { recursive: true, force: true });
});

async function fixture(
	mode: "normal" | "damaged" | "ambiguous" | "withdrawn" | "truncated-answer" | "check-results" = "normal",
) {
	dir = scheduleInstance();
	const root = join(dir, "agent");
	const project = join(dir, "project");
	const sessions = join(root, "sessions");
	await mkdir(sessions, { recursive: true });
	await mkdir(project);
	vi.stubEnv("PI_CODING_AGENT_DIR", root);
	expect(await realpath(getAgentDir())).toBe(root);
	expect(dirname(SessionManager.create(project).getSessionDir())).toBe(sessions);
	const session = { sessionId: "chat", sessionFile: join(sessions, "chat.jsonl") };
	const header = { type: "session", id: session.sessionId, cwd: project, timestamp: date, version: 3 };
	const entry = (id: string, parentId: string | null, data: object) => ({
		id,
		parentId,
		timestamp: date,
		...data,
	});
	const input = (id: string, parentId: string, runId: string) =>
		entry(id, parentId, {
			type: "message",
			message: { role: "user", timestamp: when, perchoScheduledRunId: runId },
		});
	const plan = {
		id: "plan",
		version: 1,
		name: "Test",
		prompt: "Check",
		mode: "wake",
		target: session,
		cwd: project,
		status: "paused",
		anchorAt: when,
		rule: { type: "daily", time: "09:00" },
		timeZone: "UTC",
		notify: true,
		...(mode === "check-results" && { requireResult: true }),
	};
	const runs = ["a", "b"].map((id) => ({
		id,
		planId: plan.id,
		version: 1,
		trigger: "manual",
		dueAt: when,
		status: "running",
		...(mode === "check-results" && { requireResult: true }),
		session,
		entryId: id,
	}));
	const lines = [
		header,
		entry("root", null, { type: "model_change", provider: "fixture", modelId: "old" }),
		entry("before", "root", { type: "thinking_level_change", thinkingLevel: "high" }),
		entry("image", "before", {
			type: "message",
			message: { role: "user", content: [{ type: "image", data: "a".repeat(6 * 1024 * 1024) }] },
		}),
		input("a", "image", "a"),
		input("b", "a", "b"),
		entry("retry", "b", {
			type: "message",
			message: {
				role: "assistant",
				provider: "fixture",
				model: "retry",
				stopReason: mode === "truncated-answer" ? "length" : "error",
				errorMessage: "transient",
				content: [],
			},
		}),
		...(mode === "withdrawn"
			? [entry("edit", "retry", { type: "context_edit", targetId: "b", replacement: null })]
			: []),
		...(mode === "truncated-answer"
			? [entry("human", "retry", { type: "message", message: { role: "user", timestamp: when + 1 } })]
			: []),
		...(mode === "check-results"
			? [
					entry("report-call", "retry", {
						type: "message",
						message: {
							role: "assistant",
							provider: "fixture",
							model: "answer",
							stopReason: "stop",
							content: [
								{
									type: "toolCall",
									id: "completion",
									name: "report_schedule_success",
									arguments: { planId: plan.id, runId: "a" },
								},
							],
						},
					}),
					entry("report", "report-call", {
						type: "message",
						message: {
							role: "toolResult",
							toolCallId: "completion",
							toolName: "report_schedule_success",
							isError: false,
							details: { planId: plan.id, runId: "a" },
						},
					}),
				]
			: []),
		entry(
			"answer",
			mode === "withdrawn"
				? "edit"
				: mode === "truncated-answer"
					? "human"
					: mode === "check-results"
						? "report"
						: "retry",
			{
				type: "message",
				message: {
					role: "assistant",
					provider: "fixture",
					model: "answer",
					stopReason: "stop",
					content: [{ type: "text", text: "  first \n reply  " }],
				},
			},
		),
		entry("other", "answer", { type: "thinking_level_change", thinkingLevel: "low" }),
		...(mode === "ambiguous" ? [entry("fork", "b", { type: "label" })] : []),
		entry("leaf", "before", { type: "model_change", provider: "fixture", modelId: "latest" }),
	];
	await writeFile(
		session.sessionFile,
		`${lines.map((line) => JSON.stringify(line)).join("\r\n")}\r\n${mode === "damaged" ? '{"partial":' : ""}`,
	);
	await writeFile(
		join(root, "scheduled-tasks.json"),
		JSON.stringify({
			schema: 1,
			plans: [plan],
			runs,
			proposals: [],
			pending: {},
			directories: { [plan.id]: { path: project, dev: "1", ino: "1", birth: "1" } },
		}),
	);
	Object.assign(reads, { file: session.sessionFile, stream: 0, whole: 0 });
	backend = new PiBackend({ projectTrust: false });
	await backend.startSchedules();
	return backend.getSchedule();
}

test("restart scans a large chat once for two runs and selects settings from the current branch", async () => {
	const { plans, runs } = await fixture();
	expect(runs.map(({ id, status, summary, entryId }) => ({ id, status, summary, entryId }))).toEqual([
		{ id: "a", status: "done", summary: "first reply", entryId: "a" },
		{ id: "b", status: "done", summary: "first reply", entryId: "b" },
	]);
	expect(plans[0]?.currentSettings).toEqual({
		provider: "fixture",
		modelId: "latest",
		thinkingLevel: "high",
		permission: "default",
	});
	expect(backend?.getLoadedSessions()).toEqual([]);
	expect(reads.whole).toBe(0);
	// One startup replay scan, one independent cold settings scan after startup.
	expect(reads.stream).toBe(2);
});

test("restart keeps the report with the exact run and does not complete the unreported check", async () => {
	const { plans, runs } = await fixture("check-results");
	expect(runs.map(({ id, status, summary }) => ({ id, status, summary }))).toEqual([
		{ id: "a", status: "done", summary: "first reply" },
		{ id: "b", status: "unreported", summary: "first reply" },
	]);
	expect(plans[0]?.problem).toBeUndefined();
});

test("a truncated transcript cannot prove completion or settings", async () => {
	const { plans, runs } = await fixture("damaged");
	expect(runs.map((run) => run.status)).toEqual(["unknown", "unknown"]);
	expect(plans[0]?.currentSettings).toBeUndefined();
});

test("a fork before the answer cannot settle either alarm, but settings still follow the current branch", async () => {
	const { plans, runs } = await fixture("ambiguous");
	expect(runs.map((run) => run.status)).toEqual(["unknown", "unknown"]);
	expect(plans[0]?.currentSettings).toMatchObject({ modelId: "latest", thinkingLevel: "high" });
});

test("a human follow-up after an output limit cannot hide the prior failed result on restart", async () => {
	const { runs } = await fixture("truncated-answer");
	expect(runs.map((run) => run.status)).toEqual(["failed", "failed"]);
	expect(runs[0]?.summary).toBe("SCHEDULE:outputLimit");
});

test("a persisted withdrawal stops only the alarm it names", async () => {
	const { runs } = await fixture("withdrawn");
	expect(runs.map((run) => run.status)).toEqual(["done", "stopped"]);
});

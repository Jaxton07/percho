import type {
	ExtensionDialogRequest,
	PermissionRequest,
	ScheduledPlan,
	ScheduleRun,
	ScheduleSnapshot,
	SessionMeta,
} from "@percho/shared";
import { describe, expect, it, vi } from "vitest";
import { type Translate, translate } from "../i18n";
import {
	formatPendingAge,
	type PendingProjectionInput,
	projectPendingItems,
	scheduledPendingContexts,
	selectPendingEntries,
	sortPendingItems,
} from "./pending-actions";

const t: Translate = (key, params) => translate("zh", key, params);
const permission = (overrides: Partial<PermissionRequest> = {}): PermissionRequest => ({
	id: "perm-1",
	sessionId: "s1",
	title: "bash",
	message: "npm run build && rm -rf .cache",
	kind: "command",
	requestedAt: 10_000,
	...overrides,
});
const dialog = (overrides: Partial<ExtensionDialogRequest> = {}): ExtensionDialogRequest => ({
	id: "dlg-1",
	sessionId: "s1",
	title: "确认操作",
	kind: "confirm",
	requestedAt: 20_000,
	...overrides,
});
const meta = (sessionId: string, name?: string): SessionMeta => ({
	sessionId,
	cwd: "/repo",
	name,
	active: true,
	messageCount: 1,
	createdAt: 1,
});
const emptySchedule: ScheduleSnapshot = { plans: [], runs: [], proposals: [] };
const handlers = () => ({
	respondPermission: vi.fn(async () => {}),
	respondDialog: vi.fn(async () => {}),
});
const input = (overrides: Partial<PendingProjectionInput> = {}): PendingProjectionInput => ({
	entries: [],
	sessions: [],
	schedule: emptySchedule,
	remoteAlias: () => undefined,
	canAnswer: () => true,
	observedAt: () => 5_000,
	t,
	handlers: handlers(),
	...overrides,
});

describe("pending action projection", () => {
	it("projects a permission request with scheduled source, one-line code detail and quick actions", async () => {
		const respondPermission = vi.fn(async () => {});
		const items = projectPendingItems(
			input({
				entries: [{ sessionId: "s1", kind: "permission", permission: permission() }],
				sessions: [meta("s1", "重构设计稿组件库")],
				schedule: {
					plans: [
						{
							id: "plan-1",
							version: 1,
							name: "每日构建检查",
							prompt: "run build",
							cwd: "/repo",
							status: "active",
							anchorAt: 1,
							timeZone: "Asia/Shanghai",
							rule: { type: "daily", time: "09:00" },
							mode: "dedicated",
							notify: true,
							target: { sessionId: "s1", sessionFile: "/repo/s1.jsonl" },
						},
					],
					runs: [
						{
							id: "run-1",
							planId: "plan-1",
							version: 1,
							trigger: "scheduled",
							dueAt: 100,
							status: "approval",
							session: { sessionId: "s1", sessionFile: "/repo/s1.jsonl" },
						},
					],
					proposals: [],
				},
				handlers: {
					respondPermission,
					respondDialog: vi.fn(async () => {}),
				},
			}),
		);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			glyph: "approval",
			tone: "warning",
			source: "定时任务 · 每日构建检查",
			title: "bash",
			detail: { kind: "code", text: "npm run build && rm -rf .cache" },
			createdAt: 10_000,
		});
		expect(items[0]?.actions.map((action) => [action.id, action.label, action.tone])).toEqual([
			["deny", "拒绝", "neutral"],
			["allow-once", "允许一次", "primary"],
		]);
		await items[0]?.actions[0]?.run();
		await items[0]?.actions[1]?.run();
		expect(respondPermission).toHaveBeenNthCalledWith(
			1,
			"s1",
			expect.objectContaining({ id: "perm-1" }),
			"deny",
		);
		expect(respondPermission).toHaveBeenNthCalledWith(
			2,
			"s1",
			expect.objectContaining({ id: "perm-1" }),
			"allow",
		);
	});

	it("does not create a phantom card from a scheduled approval state without a pending request", () => {
		const schedule: ScheduleSnapshot = {
			plans: [
				{
					id: "plan-1",
					version: 1,
					name: "每日构建检查",
					prompt: "run build",
					cwd: "/repo",
					status: "active",
					anchorAt: 1,
					timeZone: "Asia/Shanghai",
					rule: { type: "daily", time: "09:00" },
					mode: "dedicated",
					notify: true,
					target: { sessionId: "s1", sessionFile: "/repo/s1.jsonl" },
				},
			],
			runs: [
				{
					id: "run-1",
					planId: "plan-1",
					version: 1,
					trigger: "scheduled",
					dueAt: 100,
					status: "approval",
					session: { sessionId: "s1", sessionFile: "/repo/s1.jsonl" },
				},
			],
			proposals: [],
		};
		expect(projectPendingItems(input({ schedule }))).toEqual([]);
		expect(scheduledPendingContexts(schedule).get("s1")?.plan.name).toBe("每日构建检查");
	});

	it("keeps only unreviewed scheduled failures after live requests and does not expose diagnostics", () => {
		const plan: ScheduledPlan = {
			id: "plan",
			version: 1,
			name: "每日巡检",
			prompt: "check",
			cwd: "/repo",
			status: "active",
			anchorAt: 1,
			timeZone: "UTC",
			rule: { type: "interval", minutes: 30 },
			mode: "fresh",
			notify: false,
		};
		const failure: ScheduleRun = {
			id: "failure",
			planId: plan.id,
			version: 1,
			trigger: "scheduled",
			dueAt: 100,
			endedAt: 300,
			status: "failed",
			needsReview: true,
			summary: "Private model error",
		};
		const options = input({
			entries: [{ sessionId: "s1", kind: "permission", permission: permission() }],
			schedule: {
				plans: [
					plan,
					{ ...plan, id: "deleted", status: "deleted" },
					{ ...plan, id: "memory", mode: "memory" },
				],
				runs: [
					failure,
					{ ...failure, id: "reviewed-or-legacy", needsReview: undefined },
					{ ...failure, id: "completed", status: "done", needsReview: undefined },
					{ ...failure, id: "deleted-failure", planId: "deleted" },
					{ ...failure, id: "memory-failure", planId: "memory" },
				],
				proposals: [],
			},
		});
		const items = projectPendingItems(options);
		expect(items.map((item) => item.glyph)).toEqual(["approval", "failure"]);
		expect(items[1]).toMatchObject({
			id: "schedule-failure:failure",
			source: "定时任务 · 每日巡检",
			tone: "danger",
			createdAt: 300,
			actions: [],
			scheduledFailure: { planId: plan.id, runId: failure.id },
		});
		expect(JSON.stringify(items[1])).not.toContain(failure.summary);
	});

	it("projects dialog kinds with minimal quick actions and plain one-line summaries", async () => {
		const respondDialog = vi.fn(async () => {});
		const questions: ExtensionDialogRequest = {
			id: "q1",
			sessionId: "s1",
			title: "",
			kind: "questions",
			questions: [{ header: "认证", question: "用哪种登录方式？", options: [] }],
			requestedAt: 30_000,
		};
		const items = projectPendingItems(
			input({
				entries: [
					{ sessionId: "s1", kind: "dialog", dialog: dialog() },
					{
						sessionId: "s2",
						kind: "dialog",
						dialog: dialog({ id: "select", sessionId: "s2", kind: "select", title: "选一个" }),
					},
					{ sessionId: "s3", kind: "dialog", dialog: questions },
				],
				sessions: [meta("s1", "会话一"), meta("s2", "会话二"), meta("s3", "会话三")],
				handlers: { respondPermission: vi.fn(async () => {}), respondDialog },
			}),
		);
		expect(items.map((item) => item.title)).toEqual(["需要你确认", "等你选择一个选项", "等你回答一个问题"]);
		expect(items[2]?.detail).toEqual({ kind: "text", text: "用哪种登录方式？" });
		expect(items[0]?.actions.map((action) => action.label)).toEqual(["取消", "确认"]);
		expect(items[1]?.actions.map((action) => action.label)).toEqual(["跳过"]);
		expect(items[2]?.actions.map((action) => action.label)).toEqual(["跳过"]);
		await items[0]?.actions[1]?.run();
		await items[2]?.actions[0]?.run();
		expect(respondDialog).toHaveBeenNthCalledWith(1, "s1", expect.objectContaining({ id: "dlg-1" }), {
			confirmed: true,
		});
		expect(respondDialog).toHaveBeenNthCalledWith(2, "s3", expect.objectContaining({ id: "q1" }), {
			cancelled: true,
		});
	});

	it("selects one head per session with permission priority and preserves queue order", () => {
		const entries = selectPendingEntries({
			s1: { pendingPermissions: [permission({ id: "p1" })], pendingDialogs: [dialog()] },
			s2: {
				pendingPermissions: [],
				pendingDialogs: [dialog({ id: "d1", sessionId: "s2" }), dialog({ id: "d2", sessionId: "s2" })],
			},
			s3: { pendingPermissions: [], pendingDialogs: [] },
		});
		expect(
			entries.map((entry) => [entry.sessionId, entry.kind, entry.permission?.id ?? entry.dialog?.id]),
		).toEqual([
			["s1", "permission", "p1"],
			["s2", "dialog", "d1"],
		]);
	});

	it("sorts by urgency, then oldest wait, then stable id", () => {
		const make = (id: string, glyph: "approval" | "question" | "memory", createdAt: number) =>
			({
				id,
				glyph,
				tone: "neutral",
				source: "",
				title: id,
				createdAt,
				actions: [],
			}) as Parameters<typeof sortPendingItems>[0][number];
		const sorted = sortPendingItems([
			make("q-new", "question", 30),
			make("m-old", "memory", 1),
			make("p-new", "approval", 20),
			make("p-old", "approval", 10),
			make("p-old-b", "approval", 10),
			make("q-old", "question", 5),
		]);
		expect(sorted.map((item) => item.id)).toEqual(["p-old", "p-old-b", "p-new", "q-old", "q-new", "m-old"]);
	});

	it("uses the observation fallback timestamp, remote alias and visible connection reason", () => {
		const observedAt = vi.fn(() => 4_000);
		const remoteSession =
			"percho-env-v1:" +
			encodeURIComponent(
				JSON.stringify([{ kind: "ssh", connectionId: "c1", environmentId: "e1" }, "remote-session"]),
			);
		const request = permission({ id: "remote-perm", sessionId: remoteSession, requestedAt: undefined });
		const items = projectPendingItems(
			input({
				entries: [{ sessionId: remoteSession, kind: "permission", permission: request }],
				sessions: [{ ...meta(remoteSession, "远端会话"), cwd: remoteSession }],
				remoteAlias: () => "公司主机",
				canAnswer: () => false,
				observedAt,
			}),
		);
		expect(items[0]).toMatchObject({
			createdAt: 4_000,
			source: "远端 公司主机 · 远端会话",
			unavailableReason: "等待远端连接",
		});
		expect(observedAt).toHaveBeenCalledWith(request, expect.any(String));
		expect(items[0]?.actions).toHaveLength(2);
	});

	it("keeps identities distinct across environments with the same raw request id", () => {
		const remoteSession =
			"percho-env-v1:" +
			encodeURIComponent(
				JSON.stringify([{ kind: "ssh", connectionId: "c1", environmentId: "e1" }, "remote-session"]),
			);
		const items = projectPendingItems(
			input({
				entries: [
					{ sessionId: "s1", kind: "permission", permission: permission({ id: "same" }) },
					{
						sessionId: remoteSession,
						kind: "permission",
						permission: permission({ id: "same", sessionId: remoteSession }),
					},
				],
				remoteAlias: () => "主机",
				canAnswer: () => true,
			}),
		);
		expect(items).toHaveLength(2);
		expect(new Set(items.map((item) => item.id)).size).toBe(2);
	});

	it("associates scheduled approvals with the exact run session and labels active wake runs", () => {
		const plan = {
			id: "plan-1",
			version: 2,
			name: "每日构建检查",
			prompt: "run build",
			cwd: "/repo",
			status: "active" as const,
			anchorAt: 1,
			timeZone: "Asia/Shanghai",
			rule: { type: "daily" as const, time: "09:00" },
			mode: "dedicated" as const,
			notify: true,
			target: { sessionId: "latest", sessionFile: "/repo/latest.jsonl" },
		};
		const snapshot: ScheduleSnapshot = {
			plans: [
				plan,
				{
					...plan,
					id: "wake-plan",
					name: "晚点跟进",
					mode: "wake",
					target: undefined,
				},
			],
			runs: [
				{
					id: "run-old",
					planId: "plan-1",
					version: 1,
					trigger: "scheduled",
					dueAt: 1,
					status: "approval",
					session: { sessionId: "old-run", sessionFile: "/repo/old.jsonl" },
				},
				{
					id: "run-latest",
					planId: "plan-1",
					version: 2,
					trigger: "scheduled",
					dueAt: 2,
					status: "approval",
					session: { sessionId: "latest", sessionFile: "/repo/latest.jsonl" },
				},
				{
					id: "run-wake",
					planId: "wake-plan",
					version: 1,
					trigger: "scheduled",
					dueAt: 3,
					status: "running",
					session: { sessionId: "original-chat", sessionFile: "/repo/original.jsonl" },
				},
			],
			proposals: [],
		};
		const contexts = scheduledPendingContexts(snapshot);
		expect(contexts.get("old-run")?.session).toEqual({
			sessionId: "old-run",
			sessionFile: "/repo/old.jsonl",
		});
		expect(contexts.get("latest")?.session).toEqual(plan.target);
		expect(contexts.get("original-chat")?.plan.name).toBe("晚点跟进");
	});

	it("disambiguates duplicate local session titles with the project folder", () => {
		const items = projectPendingItems(
			input({
				entries: [
					{ sessionId: "s1", kind: "permission", permission: permission({ id: "p1" }) },
					{ sessionId: "s2", kind: "permission", permission: permission({ id: "p2", sessionId: "s2" }) },
				],
				sessions: [
					{ ...meta("s1", "同名会话"), cwd: "/repo/alpha" },
					{ ...meta("s2", "同名会话"), cwd: "/repo/beta" },
				],
			}),
		);
		expect(items.map((item) => item.source)).toEqual(["会话 · alpha · 同名会话", "会话 · beta · 同名会话"]);
	});

	it("formats relative waiting time in both languages", () => {
		expect(formatPendingAge(1000, 30_000, "zh", t)).toBe("刚刚");
		expect(formatPendingAge(1000, 121_000, "zh", t)).toBe("2 分钟前");
		expect(formatPendingAge(1000, 3_601_000, "en", (key, params) => translate("en", key, params))).toBe(
			"1h ago",
		);
	});
});

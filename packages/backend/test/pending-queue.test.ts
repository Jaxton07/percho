import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, assert, expect, it, vi } from "vitest";
import { PiBackend } from "../src/pi-backend";
import { admitScheduled } from "../src/schedule/admission";
import type { RegisteredSession, SessionRegistry } from "../src/session/registry";

const base = process.env.PERCHO_TEST_TMP_DIR
	? resolve(process.env.PERCHO_TEST_TMP_DIR, "pending-queue")
	: resolve(import.meta.dirname, "../../../.local/tmp/composer-queue/pending-queue");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

const image = {
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWP4z8DwHwAFAAH/e+m+7wAAAABJRU5ErkJggg==",
	mimeType: "image/png",
};

/** 真实 openSession：走 wireSession，因此队列模式与投影都是生产路径。 */
async function fixture() {
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	for (const name of ["home", "agent", "xdg", "tmp", "project"]) await mkdir(join(root, name));
	for (const [key, name] of Object.entries({
		HOME: "home",
		PI_CODING_AGENT_DIR: "agent",
		XDG_CONFIG_HOME: "xdg",
		XDG_CACHE_HOME: "xdg",
		TMPDIR: "tmp",
	}))
		vi.stubEnv(key, join(root, name));
	const agentDir = await realpath(join(root, "agent"));
	const sessionsDir = join(agentDir, "sessions");
	await mkdir(sessionsDir);
	if ((await realpath(getAgentDir())) !== agentDir) throw new Error("Unexpected SDK agent root");
	const manager = SessionManager.create(join(root, "project"));
	if (dirname(manager.getSessionDir()) !== sessionsDir) throw new Error("Unexpected SDK sessions root");
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });
	const file = manager.getSessionFile();
	if (!file) throw new Error("missing session file");
	const backend = new PiBackend({ projectTrust: false, permissionGates: false });
	cleanups.push(() => backend.dispose());
	const meta = await backend.openSession(file);
	const entry = (backend as unknown as { registry: SessionRegistry }).registry.get(meta.sessionId);
	if (!entry || entry.readOnly) throw new Error("missing session");
	return { backend, entry: entry as RegisteredSession & { readOnly?: false }, id: meta.sessionId };
}

const seed = (entry: RegisteredSession, text: string, images: { data: string; mimeType: string }[] = []) => {
	entry.session.agent.followUp({
		role: "user",
		content: [
			...(text ? [{ type: "text" as const, text }] : []),
			...images.map((item) => ({ type: "image" as const, ...item })),
		],
		timestamp: Date.now(),
	} as never);
};

it("待发送内容按“同一批一起投递”运行，且不改用户设置", async () => {
	const { entry } = await fixture();
	expect(entry.session.agent.followUpMode).toBe("all");
	expect(entry.session.agent.steeringMode).toBe("all");
});

it("列表带身份、附件与稳定的相对顺序", async () => {
	const { backend, entry, id } = await fixture();
	seed(entry, "第一条");
	seed(entry, "带图", [image]);
	const list = backend.getSessionBaseline(id).transcript.pendingMessages;
	expect(list.map((item) => [item.kind, item.text])).toEqual([
		["queue", "第一条"],
		["queue", "带图"],
	]);
	expect(list[1]?.images).toEqual([image]);
	expect(list[0]?.id).not.toBe(list[1]?.id);
	// 身份在同一会话内稳定：重复读取得到同一组 id
	expect(backend.getSessionBaseline(id).transcript.pendingMessages.map((item) => item.id)).toEqual(
		list.map((item) => item.id),
	);
});

async function queueAlarm(entry: RegisteredSession) {
	const prepare = vi.fn(async () => {});
	const rejected = vi.fn();
	await admitScheduled(entry.session, { runId: "alarm", text: "定时指令", prepare, rejected });
	return { prepare, rejected };
}

it("SDK 入队事件和快照都区分定时任务与普通排队消息", async () => {
	const { backend, entry, id } = await fixture();
	await entry.session.abort(); // 停止保护使闹钟留在 SDK 队列中等待人工输入。
	const events: unknown[] = [];
	const off = backend.onEvent((sessionId, event) => {
		if (sessionId === id && event.type === "pending_messages") events.push(event.pendingMessages);
	});
	await entry.session.followUp("人工消息");
	await queueAlarm(entry);
	off();
	const pending = backend.getSessionBaseline(id).transcript.pendingMessages;
	expect(pending).toMatchObject([
		{ kind: "queue", text: "人工消息" },
		{ kind: "queue", source: "scheduled", text: "定时指令" },
	]);
	expect(pending[0]).not.toHaveProperty("source");
	expect(events).toEqual([pending.slice(0, 1), pending]);
});

it("定时任务不能逐条取回或引导，仍可明确删除", async () => {
	const { backend, entry, id } = await fixture();
	await entry.session.abort();
	const { prepare, rejected } = await queueAlarm(entry);
	const before = backend.getSessionBaseline(id).transcript.pendingMessages;
	const alarm = before[0];
	assert(alarm);
	for (const action of ["steer", "unsteer", "restore"] as const) {
		await expect(backend.queueAction({ sessionId: id, itemId: alarm.id, action })).rejects.toThrow();
		expect(backend.getSessionBaseline(id).transcript.pendingMessages).toEqual(before);
	}
	expect(rejected).not.toHaveBeenCalled();
	const result = await backend.queueAction({ sessionId: id, itemId: alarm.id, action: "delete" });
	expect(result.pendingMessages).toEqual([]);
	expect(result.restored).toBeUndefined();
	expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "AbortError" }));
	expect(prepare).not.toHaveBeenCalled();
});

it("整队清空取消定时任务，只返回人工消息供停止时回填", async () => {
	const { backend, entry, id } = await fixture();
	await entry.session.abort();
	const { rejected } = await queueAlarm(entry);
	await entry.session.followUp("人工消息");
	const cleared = await backend.clearQueue(id);
	expect(cleared.followUp).toEqual(["人工消息"]);
	expect(cleared.followUpInputs).toHaveLength(1);
	expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "AbortError" }));
	expect(backend.getSessionBaseline(id).transcript.pendingMessages).toEqual([]);
});

it("逐条取回只移走那一条，其余保持顺序，并广播新列表", async () => {
	const { backend, entry, id } = await fixture();
	seed(entry, "第一条");
	seed(entry, "第二条", [image]);
	seed(entry, "第三条");
	const before = backend.getSessionBaseline(id).transcript.pendingMessages;
	const events: string[][] = [];
	const off = backend.onEvent((sessionId, event) => {
		if (sessionId === id && event.type === "pending_messages")
			events.push(event.pendingMessages.map((item) => item.text));
	});
	const result = await backend.queueAction({
		sessionId: id,
		itemId: before[1]?.id ?? "",
		action: "restore",
	});
	off();
	expect(result.restored?.images).toEqual([image]);
	expect(result.pendingMessages.map((item) => item.text)).toEqual(["第一条", "第三条"]);
	expect(events.at(-1)).toEqual(["第一条", "第三条"]);
	expect(entry.session.agent.getQueuedMessages("followUp")).toHaveLength(2);
});

it("逐条删除只移走那一条", async () => {
	const { backend, entry, id } = await fixture();
	seed(entry, "第一条");
	seed(entry, "第二条");
	const before = backend.getSessionBaseline(id).transcript.pendingMessages;
	const result = await backend.queueAction({ sessionId: id, itemId: before[0]?.id ?? "", action: "delete" });
	expect(result.pendingMessages.map((item) => item.text)).toEqual(["第二条"]);
});

it("引导越过排队项先执行，撤回后回到原来的相对位置", async () => {
	const { backend, entry, id } = await fixture();
	seed(entry, "排队一");
	seed(entry, "排队二");
	seed(entry, "排队三");
	const before = backend.getSessionBaseline(id).transcript.pendingMessages;
	const middle = before[1]?.id ?? "";
	const steered = await backend.queueAction({ sessionId: id, itemId: middle, action: "steer" });
	expect(steered.pendingMessages.map((item) => [item.kind, item.text])).toEqual([
		["steer", "排队二"],
		["queue", "排队一"],
		["queue", "排队三"],
	]);
	const withdrawn = await backend.queueAction({ sessionId: id, itemId: middle, action: "unsteer" });
	// 回到原位（中间），不是追加到队尾
	expect(withdrawn.pendingMessages.map((item) => [item.kind, item.text])).toEqual([
		["queue", "排队一"],
		["queue", "排队二"],
		["queue", "排队三"],
	]);
	expect(entry.session.agent.getQueuedMessages("followUp")).toHaveLength(3);
});

it("两条引导之间按原来的入队先后排序", async () => {
	const { backend, entry, id } = await fixture();
	seed(entry, "排队一");
	seed(entry, "排队二");
	seed(entry, "排队三");
	const before = backend.getSessionBaseline(id).transcript.pendingMessages;
	await backend.queueAction({ sessionId: id, itemId: before[2]?.id ?? "", action: "steer" });
	const after = await backend.queueAction({ sessionId: id, itemId: before[0]?.id ?? "", action: "steer" });
	expect(after.pendingMessages.map((item) => [item.kind, item.text])).toEqual([
		["steer", "排队一"],
		["steer", "排队三"],
		["queue", "排队二"],
	]);
});

it("清空队列后广播空列表，界面据此收掉引导气泡", async () => {
	const { backend, entry, id } = await fixture();
	seed(entry, "排队一");
	const events: number[] = [];
	const off = backend.onEvent((sessionId, event) => {
		if (sessionId === id && event.type === "pending_messages") events.push(event.pendingMessages.length);
	});
	await backend.clearQueue(id);
	off();
	expect(events.at(-1)).toBe(0);
	expect(backend.getSessionBaseline(id).transcript.pendingMessages).toEqual([]);
});

it("未知身份直接报错，不静默成功", async () => {
	const { backend, id } = await fixture();
	await expect(backend.queueAction({ sessionId: id, itemId: "missing", action: "delete" })).rejects.toThrow(
		"Pending message not found",
	);
});

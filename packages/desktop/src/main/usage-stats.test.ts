import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ dir: "", packaged: true, channel: "stable" as "stable" | "beta" | "dev" }));
vi.mock("electron", () => ({
	app: {
		get isPackaged() {
			return fake.packaged;
		},
		getVersion: () => "0.8.0",
		getPath: () => fake.dir,
	},
}));
vi.mock("./app-identity", () => ({
	get releaseChannel() {
		return fake.channel;
	},
}));

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../.local/tmp/usage-stats-test");
const fetchMock = vi.fn();
const MINUTE = 60_000;
const HOURS_6 = 6 * 60 * MINUTE;

beforeEach(() => {
	vi.resetModules();
	mkdirSync(root, { recursive: true });
	fake.dir = mkdtempSync(join(root, "case-"));
	fake.packaged = true;
	fake.channel = "stable";
	vi.stubEnv("PERCHO_AGENT_DIR", "");
	vi.stubEnv("DO_NOT_TRACK", "");
	fetchMock.mockReset();
	fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
	vi.stubGlobal("fetch", fetchMock);
	vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
	vi.setSystemTime(new Date("2026-12-06T10:00:00Z"));
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(fake.dir, { recursive: true, force: true });
});

const statePath = () => join(fake.dir, "usage-stats.json");
const state = () => (existsSync(statePath()) ? JSON.parse(readFileSync(statePath(), "utf8")) : {});
const sentBodies = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));

/** 文件读写走真实 IO，用 setImmediate 轮询等待检查流程收尾 */
async function settle(done: () => boolean) {
	for (let i = 0; i < 2000 && !done(); i++) await new Promise((r) => setImmediate(r));
	for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}
async function advance(ms: number, done: () => boolean = () => false) {
	await vi.advanceTimersByTimeAsync(ms);
	await settle(done);
}
async function start() {
	const stats = await import("./usage-stats");
	stats.startUsageStats();
	return stats;
}

it("正式版启动约 1 分钟后发送一次，只含约定字段，并记录标识和日期", async () => {
	await start();
	await advance(MINUTE - 1000);
	expect(fetchMock).not.toHaveBeenCalled();
	await advance(1000, () => state().lastSentDay !== undefined);
	expect(fetchMock).toHaveBeenCalledOnce();
	const [url, init] = fetchMock.mock.calls[0] ?? [];
	expect(url).toBe("https://stats.percho.org/hb");
	expect(init.method).toBe("POST");
	const [body] = sentBodies();
	expect(Object.keys(body).sort()).toEqual(["arch", "channel", "id", "platform", "version"]);
	expect(body).toMatchObject({ version: "0.8.0", channel: "stable", platform: process.platform });
	expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
	expect(state()).toMatchObject({ id: body.id, lastSentDay: "2026-12-06" });
});

it("同一天只发一次，跨过 UTC 零点后用同一标识再发", async () => {
	await start();
	await advance(MINUTE, () => state().lastSentDay !== undefined);
	await advance(HOURS_6); // 16:01
	await advance(HOURS_6); // 22:01
	expect(fetchMock).toHaveBeenCalledOnce();
	await advance(HOURS_6, () => state().lastSentDay === "2026-12-07"); // 次日 04:01
	expect(fetchMock).toHaveBeenCalledTimes(2);
	const [first, second] = sentBodies();
	expect(second.id).toBe(first.id);
});

it("Beta 版上报 beta 通道", async () => {
	fake.channel = "beta";
	await start();
	await advance(MINUTE, () => fetchMock.mock.calls.length > 0);
	expect(sentBodies()[0].channel).toBe("beta");
});

it.each([
	["开发运行", () => Object.assign(fake, { packaged: false, channel: "dev" })],
	["隔离实例", () => vi.stubEnv("PERCHO_AGENT_DIR", "/tmp/isolated-agent")],
	["DO_NOT_TRACK", () => vi.stubEnv("DO_NOT_TRACK", "1")],
])("%s不发送", async (_name, arrange) => {
	arrange();
	await start();
	await advance(MINUTE + HOURS_6);
	expect(fetchMock).not.toHaveBeenCalled();
});

it("开关缺省打开；关闭后不发送，重新打开沿用原标识", async () => {
	const stats = await start();
	expect(await stats.getUsageStatsEnabled()).toBe(true);
	await advance(MINUTE, () => state().lastSentDay !== undefined);
	const { id } = state();
	await stats.setUsageStatsEnabled({ enabled: false });
	expect(await stats.getUsageStatsEnabled()).toBe(false);
	await advance(3 * HOURS_6); // 跨日
	expect(fetchMock).toHaveBeenCalledOnce();
	await stats.setUsageStatsEnabled({ enabled: true });
	await advance(HOURS_6, () => fetchMock.mock.calls.length > 1);
	expect(fetchMock).toHaveBeenCalledTimes(2);
	expect(sentBodies()[1].id).toBe(id);
});

it("请求失败或服务端报错时不记录日期、不抛出，下次检查重试", async () => {
	fetchMock.mockRejectedValueOnce(new Error("timeout"));
	fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
	await start();
	await advance(MINUTE, () => fetchMock.mock.calls.length > 0);
	await advance(HOURS_6, () => fetchMock.mock.calls.length > 1);
	expect(state().lastSentDay).toBeUndefined();
	await advance(HOURS_6, () => state().lastSentDay !== undefined);
	expect(fetchMock).toHaveBeenCalledTimes(3);
	expect(state().lastSentDay).toBe("2026-12-06");
	expect(new Set(sentBodies().map((body) => body.id)).size).toBe(1);
});

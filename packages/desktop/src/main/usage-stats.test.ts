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
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(fake.dir, { recursive: true, force: true });
});

const statePath = () => join(fake.dir, "usage-stats.json");
const state = () => (existsSync(statePath()) ? JSON.parse(readFileSync(statePath(), "utf8")) : {});
const sentBodies = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));

/** 捕获实际注册的检查，等真实磁盘 IO 完成后再触发下一轮，不猜测要等多少次事件循环。 */
async function start() {
	const stats = await import("./usage-stats");
	const timeout = vi.spyOn(globalThis, "setTimeout");
	const interval = vi.spyOn(globalThis, "setInterval");
	stats.startUsageStats();
	const initial = timeout.mock.calls[0];
	const recurring = interval.mock.calls[0];
	if (!initial || !recurring) throw new Error("Usage stats checks were not scheduled");
	const [first, delay] = initial;
	const [repeat, period] = recurring;
	return { stats, first, repeat, delay, period };
}

it("正式版启动约 1 分钟后发送一次，只含约定字段，并记录标识和日期", async () => {
	const { first, delay, period } = await start();
	expect(delay).toBe(MINUTE);
	expect(period).toBe(HOURS_6);
	expect(fetchMock).not.toHaveBeenCalled();
	await first();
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
	const { first, repeat } = await start();
	await first();
	await repeat();
	expect(fetchMock).toHaveBeenCalledOnce();
	vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
	await repeat();
	expect(fetchMock).toHaveBeenCalledTimes(2);
	const [a, b] = sentBodies();
	expect(b.id).toBe(a.id);
});

it("Beta 版上报 beta 通道", async () => {
	fake.channel = "beta";
	const { first } = await start();
	await first();
	expect(sentBodies()[0].channel).toBe("beta");
});

it.each([
	["开发运行", () => Object.assign(fake, { packaged: false, channel: "dev" })],
	["隔离实例", () => vi.stubEnv("PERCHO_AGENT_DIR", "/tmp/isolated-agent")],
])("%s不安排发送", async (_name, arrange) => {
	arrange();
	const { startUsageStats } = await import("./usage-stats");
	const before = vi.getTimerCount();
	startUsageStats();
	expect(vi.getTimerCount()).toBe(before);
	expect(fetchMock).not.toHaveBeenCalled();
});

it("DO_NOT_TRACK 不发送", async () => {
	vi.stubEnv("DO_NOT_TRACK", "1");
	const { first, repeat } = await start();
	await first();
	await repeat();
	expect(fetchMock).not.toHaveBeenCalled();
});

it("开关缺省打开；关闭后不发送，重新打开沿用原标识", async () => {
	const { stats, first, repeat } = await start();
	expect(await stats.getUsageStatsEnabled()).toBe(true);
	await first();
	const { id } = state();
	await stats.setUsageStatsEnabled({ enabled: false });
	expect(await stats.getUsageStatsEnabled()).toBe(false);
	vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
	await repeat();
	expect(fetchMock).toHaveBeenCalledOnce();
	await stats.setUsageStatsEnabled({ enabled: true });
	await repeat();
	expect(fetchMock).toHaveBeenCalledTimes(2);
	expect(sentBodies()[1].id).toBe(id);
});

it("请求失败或服务端报错时不记录日期、不抛出，下次检查重试", async () => {
	fetchMock.mockRejectedValueOnce(new Error("timeout"));
	fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
	const { first, repeat } = await start();
	await first();
	expect(state().lastSentDay).toBeUndefined();
	await repeat();
	expect(state().lastSentDay).toBeUndefined();
	await repeat();
	expect(fetchMock).toHaveBeenCalledTimes(3);
	expect(state().lastSentDay).toBe("2026-12-06");
	expect(new Set(sentBodies().map((body) => body.id)).size).toBe(1);
});

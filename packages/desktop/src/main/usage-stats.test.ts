import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	dir: "",
	packaged: true,
	channel: "stable" as "stable" | "beta" | "dev",
	failWrite: false,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...fs,
		rename: (source: string, target: string) => {
			if (fake.failWrite && target === join(fake.dir, "usage-stats.json")) {
				return Promise.reject(new Error("simulated atomic write failure"));
			}
			return fs.rename(source, target);
		},
	};
});
// Exercise the real store without loading the unrelated SDK through the backend barrel.
vi.mock("@percho/backend", async () => ({
	JsonStore: (await import("../../../backend/src/json-store")).JsonStore,
	createLogger: () => ({ debug: vi.fn() }),
}));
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

const root = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../../../../.local/tmp/general-optimization/delivery/usage-stats-test",
);
const fetchMock = vi.fn();
const MINUTE = 60_000;
const HOURS_6 = 6 * 60 * MINUTE;

beforeEach(() => {
	vi.resetModules();
	mkdirSync(root, { recursive: true });
	fake.dir = mkdtempSync(join(root, "case-"));
	fake.packaged = true;
	fake.channel = "stable";
	fake.failWrite = false;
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

it.each(["{", "null", '{"enabled":"false"}'])("偏好损坏 (%s) 时不重写、不发送，修好后恢复", async (raw) => {
	writeFileSync(statePath(), raw);
	const { first, repeat } = await start();
	await first();
	expect(fetchMock).not.toHaveBeenCalled();
	expect(readFileSync(statePath(), "utf8")).toBe(raw);
	writeFileSync(statePath(), "{}");
	await repeat();
	expect(fetchMock).toHaveBeenCalledOnce();
	expect(state().lastSentDay).toBe("2026-12-06");
});

it("偏好读取出错不发送，恢复后再发", async () => {
	mkdirSync(statePath());
	const { first, repeat } = await start();
	await first();
	expect(fetchMock).not.toHaveBeenCalled();
	rmSync(statePath(), { recursive: true });
	await repeat();
	expect(fetchMock).toHaveBeenCalledOnce();
});

it("安装标识写入失败不发；成功日期写入失败不推进，下轮沿用同一标识", async () => {
	const { first, repeat } = await start();
	fake.failWrite = true;
	await first();
	expect(fetchMock).not.toHaveBeenCalled();
	expect(state()).toEqual({});
	fake.failWrite = false;
	fetchMock.mockImplementationOnce(async () => {
		fake.failWrite = true;
		return new Response(null, { status: 204 });
	});
	await repeat();
	expect(fetchMock).toHaveBeenCalledOnce();
	expect(state().lastSentDay).toBeUndefined();
	fake.failWrite = false;
	await repeat();
	expect(fetchMock).toHaveBeenCalledTimes(2);
	expect(sentBodies()[1].id).toBe(sentBodies()[0].id);
	expect(state().lastSentDay).toBe("2026-12-06");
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

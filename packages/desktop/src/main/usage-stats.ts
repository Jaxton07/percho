import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createLogger, JsonStore } from "@percho/backend";
import { app } from "electron";
import { releaseChannel } from "./app-identity";

const log = createLogger("usage-stats");

/** 统计接收端（Cloudflare Worker，源码见仓库 services/usage-worker） */
const ENDPOINT = "https://stats.percho.org/hb";
const FIRST_CHECK_DELAY = 60_000;
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT = 5_000;

/** enabled 缺省视为打开；id 首次需要上报时生成；lastSentDay 为最近一次成功发送的 UTC 日期 */
interface UsageStatsState {
	enabled?: boolean;
	id?: string;
	lastSentDay?: string;
}

let store: JsonStore<UsageStatsState> | undefined;
function getStore(): JsonStore<UsageStatsState> {
	store ??= new JsonStore<UsageStatsState>({
		path: join(app.getPath("userData"), "usage-stats.json"),
		defaultValue: () => ({}),
	});
	return store;
}

/** 开发运行与指定 PERCHO_AGENT_DIR 的隔离/测试实例都不上报 */
function eligible(): boolean {
	return app.isPackaged && releaseChannel !== "dev" && !process.env.PERCHO_AGENT_DIR;
}

async function check(): Promise<void> {
	const state = await getStore().read();
	const today = new Date().toISOString().slice(0, 10);
	if (state.enabled === false || process.env.DO_NOT_TRACK === "1" || state.lastSentDay === today) return;
	const id = state.id ?? randomUUID();
	if (!state.id) await getStore().update((draft) => ({ ...draft, id }));
	try {
		const response = await fetch(ENDPOINT, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				id,
				version: app.getVersion(),
				channel: releaseChannel,
				platform: process.platform,
				arch: process.arch,
			}),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT),
		});
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		await getStore().update((draft) => ({ ...draft, lastSentDay: today }));
	} catch (error) {
		log.debug("heartbeat failed", error instanceof Error ? error.message : String(error));
	}
}

/** 启动约 1 分钟后检查一次，之后每 6 小时检查一次；每个 UTC 日最多成功发送一次 */
export function startUsageStats(): void {
	if (!eligible()) return;
	setTimeout(() => void check(), FIRST_CHECK_DELAY);
	setInterval(() => void check(), CHECK_INTERVAL);
}

export async function getUsageStatsEnabled(): Promise<boolean> {
	return (await getStore().read()).enabled !== false;
}

export async function setUsageStatsEnabled({ enabled }: { enabled: boolean }): Promise<void> {
	await getStore().update((draft) => ({ ...draft, enabled }));
}

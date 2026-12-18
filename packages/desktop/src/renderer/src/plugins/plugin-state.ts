import { isValidUiPluginStateKey, type UiPluginStateChange } from "@percho/shared";
import { createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore } from "react";
import { getPi } from "../api";

/** 插件名由 PluginBoundary 提供，用于给共享工作台中的状态分区，不是安全隔离。 */
export const PluginNameContext = createContext<string | null>(null);

type Entry = {
	name: string;
	ready: boolean;
	loadStarted: boolean;
	values: Map<string, unknown>;
	// 记录读盘结算前的本地变更，包括已经发出 IPC、在 values 中已不存在的删除。
	changedDuringLoad: Set<string>;
	pending: Map<string, UiPluginStateChange>;
	listeners: Set<() => void>;
};

const entries = new Map<string, Entry>();

function entryFor(name: string): Entry {
	let entry = entries.get(name);
	if (!entry) {
		entry = {
			name,
			ready: false,
			loadStarted: false,
			values: new Map(),
			changedDuringLoad: new Set(),
			pending: new Map(),
			listeners: new Set(),
		};
		entries.set(name, entry);
	}
	return entry;
}

function notify(entry: Entry): void {
	for (const listener of entry.listeners) listener();
}

async function ensureLoaded(entry: Entry): Promise<void> {
	if (entry.loadStarted) return;
	entry.loadStarted = true;
	try {
		const stored = await getPi().uiPluginsReadState({ name: entry.name });
		for (const [key, value] of Object.entries(stored)) {
			if (!entry.changedDuringLoad.has(key)) entry.values.set(key, value);
		}
	} catch {
		// 不输出 IPC 异常内容：其中可能包含插件的状态值。
		console.warn(`[ui-plugins] ${entry.name} 读取状态失败`);
	}
	entry.changedDuringLoad.clear();
	entry.ready = true;
	notify(entry);
}

async function sendWrites(entry: Entry): Promise<void> {
	if (!entry.pending.size) return;
	const changes = [...entry.pending.values()];
	entry.pending.clear();
	try {
		const result = await getPi().uiPluginsWriteState({ name: entry.name, changes });
		if (result.ok) return;
	} catch {
		// IPC 拒绝与宿主拒绝都保留乐观值；不记录可能包含状态值的错误详情。
	}
	console.warn(`[ui-plugins] ${entry.name} 保存状态失败`);
}

/** 同一微任务批次按插件合并，只发每个 key 的最后一次变更；主进程负责落盘防抖。 */
function enqueueWrite(entry: Entry, change: UiPluginStateChange): void {
	if (!entry.pending.size) queueMicrotask(() => void sendWrites(entry));
	entry.pending.set(change.key, change);
}

/**
 * 插件持久化状态：`const [pos, setPos, ready] = usePluginState("position", { x: 0, y: 0 })`。
 * - 状态按插件名分区，跨 Percho 重启保留；同一工作台共享运行环境，不提供安全隔离。
 * - 写入按 JSON 语义正规化，`undefined` 删除该 key；整份上限 64 KB、最多 64 个 key。
 * - ready 只表示首次读取已结算，不表示已落盘。保存失败时保留乐观值直至重载。
 */
export function usePluginState<T>(
	key: string,
	fallback: T,
): [T, (next: T | ((prev: T) => T)) => void, boolean] {
	const name = useContext(PluginNameContext);
	const entry = name ? entryFor(name) : undefined;
	const fallbackRef = useRef(fallback);
	fallbackRef.current = fallback;
	const subscribe = useCallback(
		(listener: () => void) => {
			if (!entry) return () => {};
			entry.listeners.add(listener);
			return () => entry.listeners.delete(listener);
		},
		[entry],
	);
	const stored = useSyncExternalStore(subscribe, () => entry?.values.get(key) as T | undefined);
	const ready = useSyncExternalStore(subscribe, () => entry?.ready ?? true);
	useEffect(() => {
		if (entry) void ensureLoaded(entry);
	}, [entry]);
	const set = useCallback(
		(next: T | ((prev: T) => T)) => {
			if (!entry) return;
			if (!isValidUiPluginStateKey(key)) {
				console.warn(`[ui-plugins] ${entry.name} 状态键无效`);
				return;
			}
			const stored = entry.values.get(key) as T | undefined;
			const prev = stored === undefined ? fallbackRef.current : stored;
			const value = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
			let change: UiPluginStateChange;
			if (value === undefined) {
				entry.values.delete(key);
				change = { key };
			} else {
				try {
					const json = JSON.stringify(value);
					if (json === undefined) throw new TypeError("Not a JSON value");
					// 对象无需二次 stringify（避免重复执行 getter/toJSON）；简单标量无需 parse。
					const normalized =
						value === null ||
						typeof value === "string" ||
						typeof value === "boolean" ||
						(typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0))
							? value
							: JSON.parse(json);
					entry.values.set(key, normalized);
					change = { key, json };
				} catch {
					console.warn(`[ui-plugins] ${entry.name} 状态无法序列化为 JSON`);
					return;
				}
			}
			if (!entry.ready) entry.changedDuringLoad.add(key);
			enqueueWrite(entry, change);
			notify(entry);
		},
		[entry, key],
	);
	return [stored === undefined ? fallback : stored, set, ready];
}

/** internal：测试用，清空内存缓存与排队写入 */
export function resetPluginStateForTests(): void {
	for (const entry of entries.values()) entry.pending.clear();
	entries.clear();
}

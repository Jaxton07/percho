import { create } from "zustand";
import { getPi } from "../api";

/** 当前退出确认请求；null 表示没有待确认的退出。 */
interface AppQuitStore {
	requestId: string | null;
}

export const useAppQuitStore = create<AppQuitStore>()(() => ({ requestId: null }));

let initialized = false;

/**
 * 接管退出确认（App 挂载时调用一次；模块级标志防 StrictMode 双执行）。
 * 只有 Windows 的退出请求使用该确认界面；未接管时由主进程处理退出兜底。
 */
export function initAppQuit(): void {
	if (initialized) return;
	initialized = true;
	const pi = getPi();
	if (pi.platform !== "win32") return;
	pi.onQuitRequested(({ requestId }) => useAppQuitStore.setState({ requestId }));
	void pi.setQuitGuard({ enabled: true });
}

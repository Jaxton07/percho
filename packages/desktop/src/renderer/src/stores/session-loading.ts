import type { PermissionMode, SessionBaseline, SessionMeta } from "@percho/shared";
import { environmentEntityKey, environmentEntityRef, REMOTE_DAILY_UNAVAILABLE } from "@percho/shared";
import { getExecutionApi } from "../environment-api";
import { isRetiredRemoteDailyCwd } from "../lib/daily";
import { errText } from "../lib/error-text";
import { measureRendererSwitch } from "../lib/session-switch-probe";
import { installSessionBaseline } from "./session-baseline-install";
import {
	beginSessionBaseline,
	failSessionBaseline,
	isCurrentSessionBaseline,
} from "./session-event-boundary";
import {
	clearSessionHistory,
	deferSessionHistory,
	finishSessionHistory,
	historyOpenEpoch,
	isHistoryReady,
	reloadSessionHistory,
} from "./session-history";
import { pushToast } from "./toasts";
import { setSessionHistoryLoadError, useTranscriptStore } from "./transcript";

export interface SessionDataPorts {
	getCachedMeta?(file: string): SessionMeta | undefined;
	isOpen(sessionId: string): boolean;
	isReadOnly(sessionId: string): boolean;
	landMeta(meta: SessionMeta): void;
	writePermissionMode(sessionId: string, mode: PermissionMode): void;
}

/** Data loading only: each instance owns file/session flights, never navigation or drafts. */
export function createSessionLoader(ports: SessionDataPorts) {
	/** 同会话在途的 bundle 装载（key = sessionId） */
	const bundleInFlight = new Map<string, Promise<void>>();

	function landBaseline(baseline: SessionBaseline): void {
		ports.landMeta(baseline.meta);
		ports.writePermissionMode(baseline.meta.sessionId, baseline.permissionMode);
	}

	/**
	 * 打开会话时从同一基线恢复历史、活动态、元数据和权限，再接续缓冲事件。
	 * 权限模式以后端基线为准，不从界面偏好恢复。
	 *
	 * 同会话同时在途时复用同一个 Promise（spec D3，见 `ensureOpenSession`）：open 完成时 meta 会先落进
	 * `sessions`，用户这时再点那一行就走 `switchSession` 的懒加载，两条路会撞车重复拉四件套。
	 */
	function loadSessionBundle(
		sessionId: string,
		opts?: { skipHistoryIfLive?: boolean; observeSubagent?: boolean },
	): Promise<void> {
		const existing = bundleInFlight.get(sessionId);
		if (existing) return existing;
		const promise = loadSessionBundleInner(sessionId, opts).finally(() => {
			if (bundleInFlight.get(sessionId) === promise) bundleInFlight.delete(sessionId);
		});
		bundleInFlight.set(sessionId, promise);
		return promise;
	}

	async function loadSessionBundleInner(
		sessionId: string,
		opts?: { skipHistoryIfLive?: boolean; observeSubagent?: boolean },
	): Promise<void> {
		// 已完整装载的活动会话不用再覆盖；GC重开和尚未就绪的活动会话必须恢复原子基线。
		if (
			opts?.skipHistoryIfLive &&
			isHistoryReady(sessionId) &&
			useTranscriptStore.getState().bySession[sessionId]?.agentActive
		)
			return;
		const openingEpoch = historyOpenEpoch(sessionId);
		const token = beginSessionBaseline(sessionId);
		try {
			if (opts?.observeSubagent) await getExecutionApi(sessionId).setViewedSubagent({ sessionId });
			if (historyOpenEpoch(sessionId) !== openingEpoch) return;
			const endRead = measureRendererSwitch("historyRoundTrip");
			const baseline = await getExecutionApi(sessionId).getSessionBaseline({
				sessionId,
				imageMode: "references",
				historyTurns: 4,
			});
			endRead();
			if (
				historyOpenEpoch(sessionId) !== openingEpoch ||
				!ports.isOpen(sessionId) ||
				!isCurrentSessionBaseline(sessionId, token)
			)
				return;
			const installed = installSessionBaseline(sessionId, token, baseline, () => landBaseline(baseline));
			if (!installed) return;
			finishSessionHistory(sessionId, baseline.hydrationToken);
		} catch (error) {
			failSessionBaseline(sessionId, token);
			if (
				isCurrentSessionBaseline(sessionId, token) &&
				historyOpenEpoch(sessionId) === openingEpoch &&
				ports.isOpen(sessionId)
			) {
				setSessionHistoryLoadError(sessionId, error);
				// 只有当前读取失败才能发起补拉；旧失败不能抢占较新的基线。
				if (!isHistoryReady(sessionId) && environmentEntityRef(sessionId).environment.kind === "local")
					deferSessionHistory(sessionId, () => ports.isOpen(sessionId), landBaseline);
			}
			throw error;
		}
	}

	/** 按trim后的file单飞，失败一次提示且可重试；GC loadBundle:false保留现有transcript。 */
	type OpenFlight = { promise: Promise<SessionMeta | null>; onBackgroundFailure?: () => void };
	const openInFlight = new Map<string, OpenFlight>();
	function ensureOpenSession(
		filePath: string,
		opts?: { loadBundle?: boolean; onBackgroundFailure?: () => void },
	): Promise<SessionMeta | null> {
		const key = filePath.trim();
		const existing = openInFlight.get(key);
		if (existing) {
			// An explicit open joining background recovery still owns the normal user feedback.
			if (!opts?.onBackgroundFailure) existing.onBackgroundFailure = undefined;
			return existing.promise;
		}
		const notifyFailure = (error?: unknown, phase: "open" | "history" = "open") => {
			if (flight.onBackgroundFailure) {
				flight.onBackgroundFailure();
				return;
			}
			const detail = errText(error);
			if (error && environmentEntityRef(key).environment.kind === "local")
				console.error("打开或装载会话失败", error);
			pushToast(
				"warning",
				phase === "open" && detail?.includes("CHANNEL_WAKE_PAUSED:")
					? "toast.channelWakeOpenFailed"
					: "toast.sessionOpenFailed",
				detail,
			);
		};
		const flight: OpenFlight = {
			onBackgroundFailure: opts?.onBackgroundFailure,
			promise: ensureOpenSessionInner(
				key,
				opts?.loadBundle !== false,
				() => openInFlight.has(key) && openInFlight.get(key) === flight,
				notifyFailure,
			).finally(() => {
				if (openInFlight.get(key) === flight) openInFlight.delete(key);
			}),
		};
		openInFlight.set(key, flight);
		return flight.promise;
	}

	async function ensureOpenSessionInner(
		filePath: string,
		loadBundle: boolean,
		isCurrent: () => boolean,
		notifyFailure: (error?: unknown, phase?: "open" | "history") => void,
	): Promise<SessionMeta | null> {
		let meta: SessionMeta;
		try {
			const environment = environmentEntityRef(filePath).environment;
			if (environment.kind === "ssh") {
				// Let the caller register this flight before a cached rejection.
				await Promise.resolve();
				if (!isCurrent()) return null;
				let known = ports.getCachedMeta?.(filePath);
				if (!known) {
					const results = await getExecutionApi(environment).verifySessionCatalog({
						references: [{ sessionFile: filePath }],
					});
					if (!isCurrent()) return null;
					const result = results[0];
					if (result?.status !== "present" || !result.meta?.cwd) {
						notifyFailure();
						return null;
					}
					known = result.meta;
				}
				const cwd =
					environmentEntityRef(known.cwd).environment.kind === "local"
						? environmentEntityKey(environment, known.cwd)
						: known.cwd;
				if (isRetiredRemoteDailyCwd(cwd)) throw new Error(REMOTE_DAILY_UNAVAILABLE);
			}
			meta = await getExecutionApi(filePath).openSession({ filePath });
		} catch (error) {
			if (isCurrent()) notifyFailure(error);
			return null;
		}
		// 数据先落：meta 进 tabs + LRU 打点 —— 这些与「谁抢到焦点」无关（由调用者的 token 决定）。
		// lastUsedAt 必须在数据路径打：用户确实点了这一行，不然 GC 会把它当成「从没用过」。
		if (!isCurrent()) return null;
		ports.landMeta(meta);
		if (!loadBundle) return isCurrent() ? meta : null;
		try {
			// 运行中子会话的事件已按其 sessionId 实时转发；保留已有流式态，
			// 否则会在点击卡片时把 agent_start 建立的进度视图重置为静态历史。
			await loadSessionBundle(meta.sessionId, { skipHistoryIfLive: true });
		} catch (error) {
			// 会话已经打开了（后端在内存里、meta 在 tabs）：数据装载失败只能提示，
			// 不能当成「打开失败」——否则用户点了行却什么都没发生。
			if (isCurrent()) notifyFailure(error, "history");
		}
		return isCurrent() ? meta : null;
	}

	function reloadHistory(sessionId: string, full = false, recovering?: () => boolean) {
		return reloadSessionHistory(sessionId, () => ports.isOpen(sessionId), landBaseline, full, recovering);
	}

	function forget(sessionId: string, file?: string, options: { preserveHistoryAck?: boolean } = {}): void {
		clearSessionHistory(sessionId, options);
		if (file) openInFlight.delete(file.trim());
		bundleInFlight.delete(sessionId);
	}
	function invalidateBundle(sessionId: string): void {
		clearSessionHistory(sessionId, { preserveHistoryAck: true });
		bundleInFlight.delete(sessionId);
	}
	return { ensureOpenSession, loadSessionBundle, reloadHistory, forget, invalidateBundle };
}

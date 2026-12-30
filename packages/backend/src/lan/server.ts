import { timingSafeEqual } from "node:crypto";
import { lstat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
	type CreateSessionOptions,
	encodeLanImage,
	isImageInput,
	type LanGoalBody,
	type LanPendingPermission,
	type LanPromptDisposition,
	type LanSessionBrief,
	type LanSessionView,
	type LanSnapshot,
	type LanSseFrame,
	type LanStatus,
	type LanTranscriptHistory,
	type LanTranscriptProjection,
	matchLanImageRoute,
	type PermissionRequest,
	type ReferenceImage,
	type SessionEvent,
	type SessionGoal,
	type SessionMessage,
	type SessionMeta,
} from "@percho/shared";
import { LanAuditLog } from "./audit";
import type { LanConfigService } from "./config";
import { type LanImageBytes, LanImages } from "./images";
import {
	isLocalNavigationSession,
	type LanNavigationBackend,
	LanNavigationDirectory,
	type LocalLanNavigationSource,
	matchNavigationRoute,
} from "./navigation";
import {
	applyEvent,
	applyPermissionRequest,
	applyPermissionResolved,
	deriveView,
	type SessionProjection,
	sanitizeProjectionForWire,
	seedProjection,
} from "./projector";
import { projectLanSessionMessage, sanitizeGoal, sanitizeSessionEvent } from "./sanitize";
import { LanSubagentHttp, matchSubagentRoute } from "./subagent-http";
import type { LanSubagentBackendSource } from "./subagent-source";
import { isSubmissionId, LanSubmissions, LanWriteDenied } from "./submissions";

const CLIENT_LIMIT = 5;
const CLIENT_QUEUE_LIMIT = 256;
const DIRTY_FLUSH_MS = 120;
const PING_MS = 20_000;
/** EventSource 自动重连间隔建议（默认浏览器自定偏慢，显式下发加快重连） */
const SSE_RETRY_MS = 1500;
const RECONCILE_MS = 60_000;
const MAX_PENDING_SESSIONS = 32;
const MAX_PENDING_EVENTS_PER_SESSION = 64;
const MAX_UNSEEDABLE_SESSIONS = 256;
/** text_delta 类高频 event 帧按会话微批合并（delta 字符串拼接）的窗口。 */
const DELTA_BATCH_MS = 50;
/** snapshot 每会话消息尾部上限。 */
const TRANSCRIPT_TAIL_LIMIT = 100;
/** M2：prompt 正文上限 8KB；写端点 body 上限 16KB（防放大）。 */
const PROMPT_MAX_BYTES = 8 * 1024;
const BODY_MAX_BYTES = 16 * 1024;

type WriteRoute = { action: "prompt" | "abort" | "goal" | "perm" | "firstPrompt"; id: string };

/** 写端点路由匹配：/api/sessions/:id/prompt|abort|goal、/api/permissions/:id/respond */
function matchWriteRoute(pathname: string): WriteRoute | null {
	const session = /^\/api\/sessions\/([^/]+)\/(prompt|abort|goal)$/.exec(pathname);
	if (session?.[1] && (session[2] === "prompt" || session[2] === "abort" || session[2] === "goal")) {
		return { action: session[2], id: decodeURIComponent(session[1]) };
	}
	const project = /^\/api\/projects\/([\w-]{1,128})\/prompt$/.exec(pathname);
	if (project?.[1]) return { action: "firstPrompt", id: project[1] };
	const perm = /^\/api\/permissions\/([^/]+)\/respond$/.exec(pathname);
	if (perm?.[1]) return { action: "perm", id: decodeURIComponent(perm[1]) };
	return null;
}

async function hasNotPersisted(file: string): Promise<boolean> {
	try {
		await lstat(file);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

function lanPermission({
	id,
	sessionId,
	title,
	message,
	kind,
	revision,
}: PermissionRequest): PermissionRequest {
	return { id, sessionId, title, message, kind, revision };
}

function bearerToken(req: IncomingMessage): string | null {
	const header = req.headers.authorization;
	if (!header?.startsWith("Bearer ")) return null;
	return header.slice("Bearer ".length).trim() || null;
}

/** GET /api/sessions/:id/transcript → 会话 id（不匹配返回 null）。 */
function matchTranscriptRoute(pathname: string): string | null {
	const match = /^\/api\/sessions\/([^/]+)\/transcript$/.exec(pathname);
	return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/** 读 JSON body（上限 16KB，超限/解析失败返回错误）。 */
function readJsonBody(
	req: IncomingMessage,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > BODY_MAX_BYTES) {
				resolve({ ok: false, error: "body too large" });
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					resolve({ ok: false, error: "invalid json" });
					return;
				}
				resolve({ ok: true, data: parsed as Record<string, unknown> });
			} catch {
				resolve({ ok: false, error: "invalid json" });
			}
		});
		req.on("error", () => resolve({ ok: false, error: "read error" }));
	});
}

/** LAN server 所需的 PiBackend 只读/订阅面；方便无 SDK 的单测替身。 */
type LanLiveGoal = { goal: SessionGoal | null; canControl: boolean };

export interface LanObserverBackend extends LanNavigationBackend {
	readonly lanSubagentSource?: LanSubagentBackendSource;
	getSessionMessages(sessionId: string): Promise<SessionMessage[]>;
	/** 历史会话只读透视（未打开的会话纯解析文件）；不存在返回 null。 */
	peekSessionMessages(sessionId: string): Promise<SessionMessage[] | null>;
	/** Verified local source. Unloaded history is read without activating the session. */
	peekLanSessionHistory?(
		meta: SessionMeta,
	): Promise<{ messages: SessionMessage[]; goal?: SessionGoal | null } | null>;
	/** Only called with an asset selected from the verified main-session history. */
	readLanImageAsset?(meta: SessionMeta, image: ReferenceImage): Promise<LanImageBytes | undefined>;
	/** Exact loaded local source; undefined if absent or not a regular Goal session. */
	readLanSessionGoal?(meta: SessionMeta): LanLiveGoal | undefined;
	setLanSessionGoal?(meta: SessionMeta, body: LanGoalBody, assertAdmission: () => void): Promise<void>;
	getTodos(sessionId: string): Promise<LanSessionView["todos"]>;
	getStats(sessionId: string): Promise<NonNullable<LanSessionView["stats"]>>;
	onEvent(handler: (sessionId: string, event: SessionEvent) => void): () => void;
	onLanGoalSourceChanged?(handler: (change: LanGoalSourceChange) => void): () => void;
	onPermissionRequest(handler: (req: PermissionRequest) => void): () => void;
	onPermissionResolved(
		handler: (result: { sessionId: string; requestId: string; answered: boolean }) => void,
	): () => void;
	/** M2 写端点前置检查（registry 直查，无磁盘 IO）。 */
	checkSessionWritable(sessionId: string): "ok" | "not_found" | "read_only";
	prompt(sessionId: string, text: string): Promise<void>;
	submitLanPrompt?(sessionId: string, text: string, assertAllowed: () => void): Promise<LanPromptDisposition>;
	resumeLanPrompt?(
		meta: SessionMeta,
		text: string,
		assertAllowed: () => void,
		seed: (id: string) => Promise<void>,
	): Promise<LanPromptDisposition>;
	firstLanPrompt?(
		options: CreateSessionOptions,
		text: string,
		allocated: string | undefined,
		record: (id: string) => void,
		checkTarget: () => Promise<void>,
		assertAllowed: () => void,
		seed: (id: string) => Promise<void>,
	): Promise<{ sessionId: string; disposition: LanPromptDisposition }>;
	abort(sessionId: string): Promise<void>;
	respondPermission(requestId: string, answer: "allow" | "deny"): void;
}

export type LanGoalSourceChange = { sessionId: string } & (
	| { kind: "loaded" | "restored" }
	| { kind: "unloaded"; cwd: string; sessionFile?: string; goal: SessionGoal | null }
);

interface SseClient {
	res: ServerResponse;
	queue: string[];
	blocked: boolean;
}

export interface LanObserverServerOptions {
	pageHtml: string;
	navigation?: LocalLanNavigationSource;
	newSessionDefaults?: () => Promise<Omit<CreateSessionOptions, "cwd" | "channelProjectRoot">>;
	/** PWA manifest JSON（无鉴权、no-store）。 */
	pwaManifest?: string;
	/** PWA 图标 PNG 二进制（无鉴权、no-store）。 */
	iconPng?: Buffer;
	/** M2 写操作审计日志路径（userData/lan-audit.jsonl；缺省不记录）。 */
	auditPath?: string;
	/** 心跳间隔（缺省 PING_MS；测试注入短间隔用）。 */
	pingMs?: number;
}

/** 默认关闭时零资源；启动后才订阅 backend 并提供只读 HTTP/SSE 投影。 */
export class LanObserverServer {
	private server: Server | null = null;
	private port: number | null = null;
	private run: AbortController | null = null;
	private starting: Promise<void> | null = null;
	private closing: Promise<void> = Promise.resolve();
	private phase: LanStatus["phase"] = "stopped";
	private readonly projections = new Map<string, SessionProjection>();
	private readonly dirty = new Set<string>();
	/** 首个事件到达而尚未完成快照种子的会话，逐会话有界缓存。 */
	private readonly pendingEvents = new Map<string, SessionEvent[]>();
	/** 同一未知 session 只能有一个种子请求在途。 */
	private readonly seedInFlight = new Map<string, Promise<void>>();
	/** 未出现在最近一次快照的 session（典型为 sessions-subagents）；reconcile 时清空以允许重试。 */
	private readonly unseedableSessions = new Set<string>();
	private readonly clients = new Set<SseClient>();
	private readonly submissions = new LanSubmissions();
	/** Only server-allocated first-send sessions may have a live baseline before a file exists. */
	private readonly awaitingFirstPersist = new Map<string, { cwd: string; sessionFile?: string }>();
	private controlVersion = 0;
	private tokenVersion = 0;
	private readonly images = new LanImages();
	/** 每会话待合并的 delta 事件（text/thinking/toolcall delta 50ms 微批）。 */
	private readonly deltaBatches = new Map<string, { event: SessionEvent; timer: NodeJS.Timeout }>();
	private list: LanSessionBrief[] = [];
	private nextCursor: string | undefined;
	private listComplete = false;
	private seq = 0;
	private unsubscribers: Array<() => void> = [];
	private dirtyTimer: ReturnType<typeof setInterval> | null = null;
	private pingTimer: ReturnType<typeof setInterval> | null = null;
	private reconcileTimer: ReturnType<typeof setInterval> | null = null;
	private readonly auditLog: LanAuditLog | null;
	private navigationDirectory?: LanNavigationDirectory;
	private readonly subagentHttp?: LanSubagentHttp;

	constructor(
		private readonly backend: LanObserverBackend,
		private readonly config: LanConfigService,
		private readonly options: LanObserverServerOptions,
	) {
		this.auditLog = options.auditPath ? new LanAuditLog(options.auditPath) : null;
		if (backend.lanSubagentSource)
			this.subagentHttp = new LanSubagentHttp(
				backend.lanSubagentSource,
				async (id) => (await backend.verifySessionCatalog([{ sessionId: id }]))[0],
			);
	}

	start(): Promise<void> {
		if (this.run) return this.starting ?? Promise.resolve();
		const run = new AbortController();
		this.run = run;
		this.phase = "starting";
		this.starting = new Promise<void>((resolve, reject) => {
			// Stopping need not wait for a backend read that cannot be cancelled.
			run.signal.addEventListener(
				"abort",
				() => {
					if (this.phase === "stopped") resolve();
				},
				{ once: true },
			);
			void this.startRun(run.signal).then(resolve, async (error: unknown) => {
				if (run.signal.aborted) return;
				this.phase = "failed";
				await this.releaseRun();
				reject(error);
			});
		});
		return this.starting;
	}

	private async startRun(signal: AbortSignal): Promise<void> {
		await this.closing;
		if (signal.aborted) return;
		const config = await this.config.load();
		if (signal.aborted) return;
		if (!config.token) throw new Error("LAN observer token is not configured");
		// Subscribe before taking the initial baseline, while the workbench is already usable.
		this.unsubscribers.push(
			this.backend.onEvent((sessionId, event) => {
				if (!signal.aborted) this.handleEvent(sessionId, event);
			}),
		);
		this.unsubscribers.push(
			this.backend.onPermissionRequest((req) => {
				if (!signal.aborted) this.handlePermissionRequest(req);
			}),
		);
		this.unsubscribers.push(
			this.backend.onPermissionResolved((result) => {
				if (!signal.aborted) this.handlePermissionResolved(result);
			}),
		);
		this.unsubscribers.push(
			this.config.onChanged(({ current, previous }) => {
				if (signal.aborted) return;
				if (current.token !== previous.token) {
					this.tokenVersion++;
					this.images.clearCache();
					this.broadcast({ event: "access_revoked", data: null });
					for (const { res } of this.clients) res.end();
					this.clients.clear();
					this.subagentHttp?.close();
					this.submissions.clear();
				}
				if (current.remoteControl !== previous.remoteControl) {
					this.controlVersion++;
					this.broadcast({
						event: "control",
						data: { remoteControl: current.remoteControl, seq: ++this.seq },
					});
					for (const id of this.projections.keys()) this.dirty.add(id);
				}
			}),
		);
		const stopGoalSource = this.backend.onLanGoalSourceChanged?.((event) => {
			if (!signal.aborted) this.handleGoalSourceChange(event);
		});
		if (stopGoalSource) this.unsubscribers.push(stopGoalSource);
		await this.reconcile(signal);
		if (signal.aborted) return;

		if (this.options.navigation)
			this.navigationDirectory = new LanNavigationDirectory(this.backend, this.options.navigation);
		const server = createServer((req, res) => {
			if (signal.aborted || this.phase !== "running") return res.destroy();
			void this.handleRequest(req, res, signal).catch((error: unknown) => {
				if (res.destroyed) return;
				if (res.headersSent) res.destroy();
				else this.sendJson(res, error instanceof URIError ? 400 : 503, { error: "request unavailable" });
			});
		});
		this.server = server;
		const port = await listenWithRetry(server, config.port, signal);
		if (signal.aborted) return;
		this.dirtyTimer = setInterval(() => this.flushDirty(), DIRTY_FLUSH_MS);
		// 心跳必须是命名事件帧（注释帧 `: ping` 不触发 EventSource 任何 JS 事件），
		// 客户端 watchdog 靠它判活：静默半开连接（移动端切网后常见）能在 PING_MS*2.5 内主动重连
		this.pingTimer = setInterval(
			() => this.broadcast({ event: "ping", data: { serverTime: Date.now() } }),
			this.options.pingMs ?? PING_MS,
		);
		let reconciling = false;
		this.reconcileTimer = setInterval(() => {
			if (reconciling) return;
			reconciling = true;
			void this.reconcile(signal)
				.catch(() => {
					/* Keep serving the prior baseline and retry at the next interval. */
				})
				.finally(() => {
					reconciling = false;
				});
		}, RECONCILE_MS);
		this.port = port;
		this.phase = "running";
	}

	stop(): Promise<void> {
		this.phase = "stopped";
		return this.releaseRun();
	}

	private releaseRun(): Promise<void> {
		this.run?.abort();
		this.run = null;
		this.starting = null;
		for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
		if (this.dirtyTimer) clearInterval(this.dirtyTimer);
		if (this.pingTimer) clearInterval(this.pingTimer);
		if (this.reconcileTimer) clearInterval(this.reconcileTimer);
		this.dirtyTimer = null;
		this.pingTimer = null;
		this.reconcileTimer = null;
		this.subagentHttp?.close();
		for (const client of this.clients) client.res.end();
		this.clients.clear();
		this.submissions.clear();
		this.awaitingFirstPersist.clear();
		for (const batch of this.deltaBatches.values()) clearTimeout(batch.timer);
		this.deltaBatches.clear();
		const server = this.server;
		this.server = null;
		this.port = null;
		this.projections.clear();
		this.dirty.clear();
		this.pendingEvents.clear();
		this.seedInFlight.clear();
		this.unseedableSessions.clear();
		this.list = [];
		this.nextCursor = undefined;
		this.listComplete = false;
		this.navigationDirectory = undefined;
		this.images.clearCache();
		if (server) {
			this.closing = new Promise<void>((resolve) => server.close(() => resolve()));
			server.closeAllConnections?.();
		}
		return this.closing;
	}

	status(): LanStatus {
		return {
			enabled: this.phase === "running",
			requestedEnabled: this.config.cached()?.enabled ?? false,
			phase: this.phase,
			port: this.port,
			urls: [],
			qrDataUrl: null,
			clients: this.clients.size,
			remoteControl: this.config.cached()?.remoteControl ?? false,
		};
	}

	private async handleRequest(req: IncomingMessage, res: ServerResponse, signal: AbortSignal): Promise<void> {
		const url = new URL(req.url ?? "/", "http://localhost");
		const path = url.pathname;
		if (req.method === "GET" && path === "/") {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			res.end(this.options.pageHtml);
			return;
		}
		if (req.method === "GET" && path === "/manifest.webmanifest" && this.options.pwaManifest) {
			res.writeHead(200, {
				"Content-Type": "application/manifest+json; charset=utf-8",
				"Cache-Control": "no-store",
			});
			res.end(this.options.pwaManifest);
			return;
		}
		if (req.method === "GET" && path === "/icon.png" && this.options.iconPng) {
			res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
			res.end(this.options.iconPng);
			return;
		}
		const imageRoute = req.method === "GET" ? matchLanImageRoute(path) : undefined;
		if (imageRoute) return this.serveImage(req, res, imageRoute);
		const navigationRoute = req.method === "GET" ? matchNavigationRoute(path) : undefined;
		const subagentRoute = req.method === "GET" ? matchSubagentRoute(path) : undefined;
		const isGetApi =
			req.method === "GET" &&
			(navigationRoute !== undefined ||
				subagentRoute !== undefined ||
				path === "/api/snapshot" ||
				path === "/api/stream" ||
				path === "/api/sessions" ||
				matchTranscriptRoute(path) !== null);
		const writeRoute = req.method === "POST" ? matchWriteRoute(path) : null;
		const receiptId = req.method === "GET" && /^\/api\/submissions\/([0-9a-f]{32})$/.exec(path)?.[1];
		if (!isGetApi && !writeRoute && !receiptId) return this.sendJson(res, 404, { error: "not found" });
		// Bearer or an explicit token; the LAN service never authenticates using cookies.
		const token = bearerToken(req) ?? url.searchParams.get("t");
		if (!(await this.authorized(token))) {
			return this.sendJson(res, 401, { error: "invalid token" });
		}
		if (signal.aborted) return;
		if (subagentRoute) {
			if (!this.subagentHttp) return this.sendJson(res, 404, { error: "not found" });
			return this.subagentHttp.respond(
				subagentRoute,
				res,
				async () => !signal.aborted && (await this.authorized(token)) && !signal.aborted,
			);
		}
		if (navigationRoute) {
			if (!this.navigationDirectory) return this.sendJson(res, 503, { error: "catalog unavailable" });
			const { status, body } = await this.navigationDirectory.respond(navigationRoute, url.searchParams);
			if (this.config.cached()?.token !== token) return this.sendJson(res, 401, { error: "invalid token" });
			return this.sendJson(res, status, body);
		}
		if (path === "/api/sessions") {
			try {
				const page = await this.backend.querySessionCatalog({
					archived: false,
					sort: "modified",
					limit: 100,
					cursor: url.searchParams.get("cursor") ?? undefined,
				});
				if (this.config.cached()?.token !== token) return this.sendJson(res, 401, { error: "invalid token" });
				return this.sendJson(res, 200, {
					list: page.sessions.map(toBrief),
					nextCursor: page.nextCursor,
					complete: page.complete,
				});
			} catch {
				return this.sendJson(res, 400, { error: "invalid cursor or catalog unavailable" });
			}
		}
		if (receiptId) {
			const outcome = this.submissions.get(receiptId);
			return outcome
				? this.sendJson(res, 200, outcome)
				: this.sendJson(res, 404, { error: "unknown submission" });
		}
		if (path === "/api/snapshot") {
			await this.pruneProjections(signal);
			if (signal.aborted) return;
			if (this.config.cached()?.token !== token) return this.sendJson(res, 401, { error: "invalid token" });
			// 先冲刷待合并 delta 再记录序号：客户端丢弃 seq ≤ snapshotSeq 的 event 帧（效果已含在快照内）。
			// seq 边界与消息收集须对事件投递原子（getSessionMessages 全链路同步，仅微任务让出，事件在
			// macrotask 投递插不进来）；稳定性双重校验是保险：若未来链条里混入真实 await，重试一轮取一致快照。
			let snapshotSeq = 0;
			let transcripts: LanTranscriptProjection[] = [];
			for (let attempt = 0; attempt < 3; attempt++) {
				this.flushAllDeltas();
				snapshotSeq = this.seq;
				transcripts = this.collectTranscripts();
				if (this.seq === snapshotSeq) break;
			}
			const snapshot: LanSnapshot & { nextCursor?: string; complete: boolean } = {
				serverTime: Date.now(),
				list: this.list,
				nextCursor: this.nextCursor,
				complete: this.listComplete,
				views: [...this.projections].map(([id, projection]) => this.buildView(id, projection)),
				transcripts,
				pendingPermissions: this.backend
					.getPendingPermissionRequests()
					.filter((request) => this.projections.has(request.sessionId))
					.map(lanPermission),
				remoteControl: this.config.cached()?.remoteControl ?? false,
				snapshotSeq,
			};
			this.sendJson(res, 200, snapshot);
			return;
		}
		if (path === "/api/stream") {
			await this.pruneProjections(signal);
			if (signal.aborted) return;
			if (this.config.cached()?.token !== token) return this.sendJson(res, 401, { error: "invalid token" });
			this.openStream(req, res);
			return;
		}
		// 历史会话按需拉取（M1 补：快照只带活跃会话 transcript；点历史会话时单独拉）
		const transcriptId = matchTranscriptRoute(path);
		if (transcriptId) {
			const found = await this.lookupSession(transcriptId);
			if (found.status === "unavailable") return this.sendJson(res, 503, { error: "catalog unavailable" });
			if (found.status !== "present" || found.meta.readOnly)
				return this.sendJson(res, 404, { error: "session not found" });
			const { meta } = found;
			const history =
				meta.sessionId === transcriptId &&
				isLocalNavigationSession(meta) &&
				this.backend.peekLanSessionHistory
					? await this.backend.peekLanSessionHistory(meta)
					: { messages: await this.backend.peekSessionMessages(transcriptId), goal: null };
			if (signal.aborted) return;
			const current = await this.lookupSession(transcriptId);
			if (signal.aborted) return;
			if (this.config.cached()?.token !== token) return this.sendJson(res, 401, { error: "invalid token" });
			if (current.status === "missing") return this.sendJson(res, 404, { error: "session not found" });
			if (!history?.messages || current.status === "unavailable")
				return this.sendJson(res, 503, { error: "history unavailable" });
			if (
				current.status !== "present" ||
				current.meta.readOnly ||
				current.meta.sessionFile !== meta.sessionFile
			)
				return this.sendJson(res, 404, { error: "session not found" });
			const { messages } = history;
			const localSource =
				current.meta.sessionId === transcriptId &&
				current.meta.cwd === meta.cwd &&
				isLocalNavigationSession(current.meta)
					? current.meta
					: undefined;
			const liveGoal = localSource && this.backend.readLanSessionGoal?.(localSource);
			const goal = liveGoal
				? this.projectLiveGoal(liveGoal)
				: sanitizeGoal(localSource && history.goal, false);
			const transcript: LanTranscriptHistory = {
				sessionId: transcriptId,
				goal,
				readOnly: meta.readOnly ?? false,
				canContinue: Boolean(
					this.backend.resumeLanPrompt && meta.sessionFile && isLocalNavigationSession(meta),
				),
				messages: this.projectHistory(messages, localSource),
				truncated: messages.length > TRANSCRIPT_TAIL_LIMIT,
			};
			return this.sendJson(res, 200, transcript);
		}
		// M2 写端点双闸门之二：remoteControl 运行态（请求时实时读，开关即时生效无需重启）
		if (!this.config.cached()?.remoteControl) {
			this.audit(req, writeRoute?.action ?? "unknown", writeRoute?.id ?? "", "denied: remote_control_off");
			return this.sendJson(res, 403, { error: "remote control disabled" });
		}
		if (writeRoute) {
			const server = this.server;
			const controlVersion = this.controlVersion;
			const assertAllowed = () => {
				if (!server || this.server !== server || this.config.cached()?.token !== token)
					throw new LanWriteDenied(401, "invalid token");
				if (!this.config.cached()?.remoteControl || this.controlVersion !== controlVersion)
					throw new LanWriteDenied(403, "remote control disabled");
			};
			try {
				await this.handleWrite(req, res, writeRoute, assertAllowed);
			} catch (error) {
				const denied = error instanceof LanWriteDenied ? error : new LanWriteDenied(400, "write failed");
				const auditReason =
					denied.status === 404
						? "not_found"
						: denied.message === "only allowOnce/deny allowed remotely"
							? "bad_answer"
							: denied.message;
				this.audit(req, writeRoute.action, writeRoute.id, `denied: ${auditReason}`);
				this.sendJson(res, denied.status, { error: denied.message });
			}
			return;
		}
		this.sendJson(res, 404, { error: "not found" });
	}

	private projectHistory(messages: SessionMessage[], target?: SessionMeta): SessionMessage[] {
		const project = target && this.imageProjection(target);
		return messages
			.slice(-TRANSCRIPT_TAIL_LIMIT)
			.map((message) => projectLanSessionMessage(message, project));
	}

	private imageProjection(target: SessionMeta) {
		if (!this.backend.peekLanSessionHistory) return;
		return this.images.project.bind(this.images, target);
	}

	private sanitizeLive(event: SessionEvent, projection: SessionProjection): SessionEvent | null {
		const target = projection.base.localSource;
		const meta = target?.accessible ? target.meta : undefined;
		const delta = event.type === "message_update" && event.assistantMessageEvent;
		const streaming = projection.state.streaming;
		let redactToolDelta = false;
		if (delta && delta.type === "toolcall_delta") {
			const name =
				streaming?.tools[streaming.toolByContentIndex[delta.contentIndex] ?? streaming.activeToolIndex]?.name;
			redactToolDelta = !name || name === "show_image";
		}
		return sanitizeSessionEvent(event, meta && this.imageProjection(meta), redactToolDelta);
	}

	private async imageSource(sessionId: string): Promise<{ meta: SessionMeta; identity: string } | undefined> {
		const meta = await this.verifyPresent(sessionId);
		if (!meta || meta.sessionId !== sessionId || !isLocalNavigationSession(meta)) return;
		if (meta.sessionFile) {
			try {
				const info = await lstat(meta.sessionFile, { bigint: true });
				if (info.isFile()) return { meta, identity: `${info.dev}:${info.ino}:${info.birthtimeNs}` };
				return;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
			}
		}
		// Only the observer's existing first-persist exception may use a fileless live source.
		if (this.firstLiveMeta(sessionId, meta)) return { meta, identity: "first-live" };
	}

	private async serveImage(
		req: IncomingMessage,
		res: ServerResponse,
		{ sessionId, imageId }: NonNullable<ReturnType<typeof matchLanImageRoute>>,
	): Promise<void> {
		const token = bearerToken(req); // Never accept the SSE query token here.
		const server = this.server;
		const tokenVersion = this.tokenVersion;
		const authorized = () =>
			server !== null &&
			this.server === server &&
			this.tokenVersion === tokenVersion &&
			!!token &&
			this.config.cached()?.token === token;
		const denied = () => this.sendJson(res, 401, { error: "invalid token" });
		const missing = () => this.sendJson(res, 404, { error: "image not found" });
		if (!(await this.authorized(token)) || !authorized()) return denied();
		if (!this.images.issuedForSession(sessionId, imageId)) return missing();
		const work = this.images.queue(async () => {
			if (res.destroyed) return;
			if (!authorized()) return denied();
			const source = await this.imageSource(sessionId);
			if (!authorized()) return denied();
			if (!source || !this.backend.peekLanSessionHistory) return missing();
			const { meta } = source;
			const sameSource = (current: typeof source | undefined) =>
				current?.meta.cwd === meta.cwd &&
				current.meta.sessionFile === meta.sessionFile &&
				(current.identity === source.identity || source.identity === "first-live");
			const select = async () => {
				const history = await this.backend.peekLanSessionHistory?.(meta);
				return authorized() && history ? this.images.find(meta, imageId, history.messages) : undefined;
			};
			let image = await select();
			// The SDK publishes message_start/tool_execution_end just before persisting them.
			// Wait briefly only when the exact marker is already visible in the live projection.
			if (!image && authorized() && this.hasLiveImage(sessionId, imageId)) {
				await delay(100);
				if (!sameSource(await this.imageSource(sessionId))) return authorized() ? missing() : denied();
				image = await select();
			}
			if (!authorized()) return denied();
			if (!image) return missing();
			if (!sameSource(await this.imageSource(sessionId))) return authorized() ? missing() : denied();
			if (!authorized()) return denied();
			const thumbnail = await this.images.thumbnail(
				imageId,
				image,
				(reference) =>
					this.backend.readLanImageAsset?.(meta, reference).catch(() => undefined) ??
					Promise.resolve(undefined),
			);
			if (!authorized()) return denied();
			// Verify current-branch membership and the catalog/file identity after the asynchronous read/decode.
			const stillProjected = thumbnail && (await select());
			const current = await this.imageSource(sessionId);
			if (res.destroyed) return;
			if (!authorized()) return denied();
			if (!thumbnail || !stillProjected || !sameSource(current)) return missing();
			res.writeHead(200, {
				"Content-Type": thumbnail.mimeType,
				"Content-Length": thumbnail.bytes.length,
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				"Cross-Origin-Resource-Policy": "same-origin",
			});
			res.end(thumbnail.bytes);
		});
		if (!work) return this.sendJson(res, 503, { error: "image service busy" });
		await work;
	}

	private hasLiveImage(sessionId: string, imageId: string): boolean {
		const marker = encodeLanImage(sessionId, imageId);
		const state = this.projections.get(sessionId)?.state;
		const matches = (image: unknown) => isImageInput(image) && image.data === marker;
		return (
			!!state &&
			(state.streaming?.pendingImages.some(({ images }) => images.some(matches)) ||
				state.messages.some(
					(message) => (message.kind === "user" || message.kind === "image") && message.images.some(matches),
				))
		);
	}

	private async authorized(token: string | null): Promise<boolean> {
		const expected = (await this.config.load()).token;
		if (!token || !expected) return false;
		const suppliedBuffer = Buffer.from(token, "base64url");
		const expectedBuffer = Buffer.from(expected, "base64url");
		return suppliedBuffer.length === expectedBuffer.length && timingSafeEqual(suppliedBuffer, expectedBuffer);
	}

	private sendJson(res: ServerResponse, status: number, body: unknown): void {
		res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
		res.end(JSON.stringify(body));
	}

	private async writableTarget(id: string) {
		const found = await this.lookupSession(id);
		if (found.status === "unavailable") throw new LanWriteDenied(503, "catalog unavailable");
		if (found.status !== "present" || found.meta.sessionId !== id)
			throw new LanWriteDenied(404, "session not found");
		const { meta } = found;
		const writable = this.backend.checkSessionWritable(id);
		if (meta.readOnly || writable === "read_only") throw new LanWriteDenied(403, "read-only session");
		if (!isLocalNavigationSession(meta)) throw new LanWriteDenied(404, "session not found");
		return { meta, loaded: writable === "ok" };
	}

	private async assertWritable(id: string) {
		if (!(await this.writableTarget(id)).loaded) throw new LanWriteDenied(404, "session not found");
	}

	private async handleWrite(
		req: IncomingMessage,
		res: ServerResponse,
		route: WriteRoute,
		assertAllowed: () => void,
	): Promise<void> {
		if (route.action === "abort") {
			await this.assertWritable(route.id);
			assertAllowed();
			await this.backend.abort(route.id);
			this.audit(req, "abort", route.id, "ok");
			return this.sendJson(res, 200, { ok: true });
		}
		const body = await readJsonBody(req);
		if (!body.ok) throw new LanWriteDenied(400, body.error);
		assertAllowed();
		if (route.action === "goal") {
			const { goalId, action } = body.data;
			if (typeof goalId !== "string" || !goalId.trim() || (action !== "pause" && action !== "resume"))
				throw new LanWriteDenied(400, "invalid goal action");
			const { meta, loaded } = await this.writableTarget(route.id);
			const { backend } = this;
			assertAllowed();
			if (!loaded || !backend.setLanSessionGoal) throw new LanWriteDenied(404, "session not found");
			const check = () => {
				assertAllowed();
				const writable = backend.checkSessionWritable(route.id);
				if (writable === "read_only") throw new LanWriteDenied(403, "read-only session");
				if (writable !== "ok") throw new LanWriteDenied(404, "session not found");
				const live = backend.readLanSessionGoal?.(meta);
				if (!live?.canControl) throw new LanWriteDenied(403, "goal control unavailable");
				const goal = live.goal;
				if (
					!goal ||
					goal.id !== goalId ||
					(action === "pause"
						? goal.status !== "active"
						: goal.status !== "paused" && goal.status !== "blocked")
				)
					throw new LanWriteDenied(409, "goal changed");
			};
			check();
			await backend.setLanSessionGoal(meta, { goalId, action }, check);
			this.audit(req, "goal", route.id, `ok: ${action}`);
			return this.sendJson(res, 200, { ok: true });
		}
		if (route.action === "prompt" || route.action === "firstPrompt") {
			const text = typeof body.data.text === "string" ? body.data.text.trim() : "";
			if (!text) throw new LanWriteDenied(400, "empty prompt");
			if (Buffer.byteLength(text, "utf8") > PROMPT_MAX_BYTES)
				throw new LanWriteDenied(400, "prompt too long");
			const id = body.data.submissionId;
			if (id !== undefined && !isSubmissionId(id)) throw new LanWriteDenied(400, "invalid submission");
			if (route.action === "firstPrompt") {
				const draftId = body.data.draftId;
				if (!id || !isSubmissionId(draftId)) throw new LanWriteDenied(400, "invalid draft or submission");
				const directory = this.navigationDirectory;
				const create = this.backend.firstLanPrompt?.bind(this.backend);
				if (!directory || !create) throw new LanWriteDenied(404, "project not found");
				const receipt = await this.submissions.run(id, `project:${route.id}:${draftId}`, text, () =>
					this.submissions.firstPrompt(draftId, route.id, async (allocated, record, bindTarget) => {
						const target = await directory.resolveWritableTarget(route.id);
						if (!target) throw new LanWriteDenied(404, "project not found");
						bindTarget(target.directoryIdentity);
						const checkAdmission = () => {
							assertAllowed();
							if (!target.isCurrent()) throw new LanWriteDenied(409, "project selection changed");
						};
						const checkTarget = async () => {
							if (
								(await directory.resolveWritableTarget(route.id))?.directoryIdentity !==
								target.directoryIdentity
							)
								throw new LanWriteDenied(404, "project not found");
							checkAdmission();
						};
						const defaults = await this.options.newSessionDefaults?.();
						const outcome = await create(
							{ ...defaults, cwd: target.cwd },
							text,
							allocated,
							record,
							checkTarget,
							checkAdmission,
							(id) => this.prepareFirstLive(id),
						);
						return {
							state: "accepted",
							sessionId: outcome.sessionId,
							queued: outcome.disposition === "queued",
						};
					}),
				);
				this.audit(
					req,
					route.action,
					route.id,
					receipt.state === "accepted" ? "ok" : `denied: ${receipt.error}`,
				);
				return this.sendJson(res, receipt.state === "accepted" ? 200 : 400, receipt);
			}
			const submit = async () => {
				const { meta, loaded } = await this.writableTarget(route.id);
				assertAllowed();
				let result: LanPromptDisposition | void;
				if (!loaded) {
					if (!id || !meta.sessionFile || !this.backend.resumeLanPrompt)
						throw new LanWriteDenied(404, "session not found");
					result = await this.backend.resumeLanPrompt(meta, text, assertAllowed, (id) =>
						this.prepareLive(id),
					);
				} else {
					await this.prepareLive(route.id);
					assertAllowed();
					result = this.backend.submitLanPrompt
						? await this.backend.submitLanPrompt(route.id, text, assertAllowed)
						: await this.backend.prompt(route.id, text);
				}
				return { state: "accepted" as const, sessionId: route.id, queued: result === "queued" };
			};
			const receipt = id
				? await this.submissions.run(id, `session:${route.id}`, text, submit)
				: await submit();
			this.audit(req, "prompt", route.id, receipt.state === "accepted" ? "ok" : `denied: ${receipt.error}`);
			return this.sendJson(res, receipt.state === "accepted" ? 200 : 400, id ? receipt : { ok: true });
		}
		const answer = body.data.answer;
		if (answer !== "allowOnce" && answer !== "deny")
			throw new LanWriteDenied(403, "only allowOnce/deny allowed remotely");
		const pending = this.backend.getPendingPermissionRequests().find((r) => r.id === route.id);
		if (!pending) throw new LanWriteDenied(404, "request not found");
		await this.assertWritable(pending.sessionId);
		assertAllowed();
		if (
			!this.backend
				.getPendingPermissionRequests()
				.some((r) => r.id === pending.id && r.sessionId === pending.sessionId)
		)
			throw new LanWriteDenied(404, "request not found");
		this.backend.respondPermission(route.id, answer === "allowOnce" ? "allow" : "deny");
		this.audit(req, "perm", route.id, `ok: ${answer}`);
		return this.sendJson(res, 200, { ok: true });
	}

	private audit(req: IncomingMessage, action: string, target: string, result: string): void {
		this.auditLog?.record({
			t: new Date().toISOString(),
			ip: req.socket.remoteAddress ?? "",
			action,
			target,
			result: result.slice(0, 200),
		});
	}

	private openStream(req: IncomingMessage, res: ServerResponse): void {
		if (this.clients.size >= CLIENT_LIMIT) {
			this.sendJson(res, 403, { error: "too many clients" });
			return;
		}
		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-store",
			Connection: "keep-alive",
		});
		const client: SseClient = { res, queue: [], blocked: false };
		this.clients.add(client);
		// retry 字段：提示 EventSource 断线后按此间隔自动重连（浏览器默认 ~3s，移动端切回时显得久）
		this.sendRaw(client, `retry: ${SSE_RETRY_MS}\n\n`);
		this.sendFrame(client, { event: "hello", data: { seq: this.seq } });
		for (const [sessionId, projection] of this.projections)
			this.sendFrame(client, this.viewFrame(this.buildView(sessionId, projection)));
		req.on("close", () => this.clients.delete(client));
		res.on("drain", () => this.flushClient(client));
	}

	private handleGoalSourceChange(change: LanGoalSourceChange): void {
		const { sessionId } = change;
		const projection = this.projections.get(sessionId);
		if (change.kind === "loaded" && !projection) {
			void this.prepareLive(sessionId);
			return;
		}
		if (change.kind !== "unloaded") {
			this.flushGoalView(sessionId);
			return;
		}
		const source = projection?.base.localSource;
		const target = source?.accessible && source.meta;
		if (!target || target.cwd !== change.cwd || target.sessionFile !== change.sessionFile) return;
		this.flushDelta(sessionId);
		const final = this.projections.get(sessionId);
		this.projections.delete(sessionId);
		this.dirty.delete(sessionId);
		if (final)
			this.broadcast(this.viewFrame(deriveView(sessionId, final, sanitizeGoal(change.goal, false)), true));
	}

	private flushGoalView(sessionId: string): void {
		if (!this.projections.get(sessionId)?.base.localSource) return;
		this.flushDelta(sessionId);
		const projection = this.projections.get(sessionId);
		if (projection) this.broadcast(this.viewFrame(this.buildView(sessionId, projection)));
	}

	private handleEvent(sessionId: string, event: SessionEvent): void {
		if (
			this.projections.has(sessionId) &&
			!this.backend.getLoadedSessions().some((item) => item.meta.sessionId === sessionId)
		) {
			this.projections.delete(sessionId);
		}
		const projection = this.projections.get(sessionId);
		if (projection) {
			if (event.type === "goal_update") {
				// Only the sanitized transcript submission can be relayed. The public
				// goal view is built separately from verified execution state.
				if (event.submission) this.relayEvent(sessionId, event);
				this.flushGoalView(sessionId);
				return;
			}
			// 投影与广播同链：sanitize → delta 微批 → projectEvent（reduce + 帧广播一次完成，
			// 客户端收到的每一帧都已同步进服务端投影，重连快照无缝续接）
			this.relayEvent(sessionId, event);
			return;
		} // 子代理子会话也会转发原生事件，却不在本机会话目录（物理隔离）中；
		// 对已知不可种子的 id 直接丢弃，避免每个 delta 都触发磁盘扫描。
		// 未知会话的事件绝不转发为 event 帧（R1 防护不退化）。
		if (this.unseedableSessions.has(sessionId)) return;
		let events = this.pendingEvents.get(sessionId);
		if (!events) {
			if (this.pendingEvents.size >= MAX_PENDING_SESSIONS) return;
			events = [];
			this.pendingEvents.set(sessionId, events);
		}
		if ((event.type !== "goal_update" || event.submission) && events.length < MAX_PENDING_EVENTS_PER_SESSION)
			events.push(event);
		void this.seedSession(sessionId);
	}

	/** 已知活跃会话的事件 sanitize 后转发 event 帧；delta 类 50ms 微批拼接，其余即时。
	 *  帧广播与投影更新同点完成（projectEvent）。 */
	private relayEvent(sessionId: string, event: SessionEvent): void {
		const projection = this.projections.get(sessionId);
		if (!projection) return;
		const sanitized = this.sanitizeLive(event, projection);
		if (!sanitized) return;
		const delta = deltaKind(sanitized);
		if (!delta) {
			this.flushDelta(sessionId);
			this.projectEvent(sessionId, sanitized);
			return;
		}
		const pending = this.deltaBatches.get(sessionId);
		if (pending && deltaKind(pending.event)?.key === delta.key) {
			// 同类型同 contentIndex 的连续 delta：拼接进待发帧（message 字段取最新）
			mergeDelta(pending.event, sanitized);
			return;
		}
		this.flushDelta(sessionId);
		const timer = setTimeout(() => this.flushDelta(sessionId), DELTA_BATCH_MS);
		this.deltaBatches.set(sessionId, { event: sanitized, timer });
	}

	/** sanitize 后事件驱动投影（shared reducer）并广播同帧（seq 同步递增）。 */
	private projectEvent(sessionId: string, sanitized: SessionEvent): void {
		const projection = this.projections.get(sessionId);
		if (!projection) return;
		this.projections.set(sessionId, applyEvent(projection, sanitized));
		this.dirty.add(sessionId);
		this.broadcast({ event: "event", data: { sessionId, event: sanitized, seq: ++this.seq } });
	}

	private flushDelta(sessionId: string): void {
		const batch = this.deltaBatches.get(sessionId);
		if (!batch) return;
		clearTimeout(batch.timer);
		this.deltaBatches.delete(sessionId);
		this.projectEvent(sessionId, batch.event);
	}

	private flushAllDeltas(): void {
		for (const sessionId of [...this.deltaBatches.keys()]) this.flushDelta(sessionId);
	}

	/** 活跃会话投影快照（共享 reducer 态 + in-flight 容器，客户端直接种子；
	 *  收集为同步快照——投影在内存，seq 一致性由调用处 flushAllDeltas + 重试保障）。 */
	private collectTranscripts(): LanTranscriptProjection[] {
		return [...this.projections].map(([sessionId, projection]) => {
			const { state, truncated } = sanitizeProjectionForWire(projection, TRANSCRIPT_TAIL_LIMIT);
			return { sessionId, state, truncated };
		});
	}

	private handlePermissionRequest(req: PermissionRequest): void {
		// perm 帧即时转发（M2 远程应答依赖 requestId；快照种子也从 gate 快照补）
		const projection = this.projections.get(req.sessionId);
		if (projection)
			this.broadcast({
				event: "perm",
				data: { sessionId: req.sessionId, request: lanPermission(req), seq: ++this.seq },
			});
		if (projection) {
			this.projections.set(req.sessionId, applyPermissionRequest(projection, req));
			this.dirty.add(req.sessionId);
			return;
		}
		void this.seedSession(req.sessionId);
	}

	private handlePermissionResolved(result: {
		sessionId: string;
		requestId: string;
		answered: boolean;
	}): void {
		const projection = this.projections.get(result.sessionId);
		if (projection) this.broadcast({ event: "perm_resolved", data: { ...result, seq: ++this.seq } });
		if (!projection) return;
		this.projections.set(result.sessionId, applyPermissionResolved(projection));
		this.dirty.add(result.sessionId);
	}

	private async reconcile(signal: AbortSignal): Promise<void> {
		const page = await this.backend.querySessionCatalog({ archived: false, sort: "modified", limit: 100 });
		if (signal.aborted) return;
		const activeIds = new Set(this.backend.getLoadedSessions().map((session) => session.meta.sessionId));
		// 下一个对账周期允许未知 session 再试一次（例如刚创建、尚未落盘的主会话）。
		this.unseedableSessions.clear();
		for (const id of this.projections.keys()) if (!activeIds.has(id)) this.projections.delete(id);
		for (const id of this.awaitingFirstPersist.keys())
			if (!activeIds.has(id)) this.awaitingFirstPersist.delete(id);
		await Promise.all([...activeIds].map((sessionId) => this.seedSession(sessionId)));
		if (signal.aborted) return;
		const nextList = page.sessions.map(toBrief);
		const listChanged =
			this.nextCursor !== page.nextCursor ||
			this.listComplete !== page.complete ||
			JSON.stringify(nextList) !== JSON.stringify(this.list);
		this.nextCursor = page.nextCursor;
		this.listComplete = page.complete;
		this.list = nextList;
		if (listChanged) this.broadcast(this.listFrame());
	}

	private prepareFirstLive(sessionId: string): Promise<void> {
		const meta = this.backend
			.getLoadedSessions()
			.find((session) => session.meta.sessionId === sessionId)?.meta;
		if (meta && isLocalNavigationSession(meta))
			this.awaitingFirstPersist.set(sessionId, { cwd: meta.cwd, sessionFile: meta.sessionFile });
		return this.prepareLive(sessionId);
	}

	private prepareLive(sessionId: string): Promise<void> {
		// Earlier unknown events may have probed this id before the session registered.
		this.unseedableSessions.delete(sessionId);
		return this.seedSession(sessionId);
	}

	private seedSession(sessionId: string): Promise<void> {
		if (this.projections.has(sessionId) || this.unseedableSessions.has(sessionId)) return Promise.resolve();
		const existing = this.seedInFlight.get(sessionId);
		if (existing) return existing;
		const signal = this.run?.signal;
		if (!signal) return Promise.resolve();
		const seed = this.seedSessionImpl(sessionId, signal).finally(() => {
			if (this.seedInFlight.get(sessionId) === seed) this.seedInFlight.delete(sessionId);
		});
		this.seedInFlight.set(sessionId, seed);
		return seed;
	}

	private async pruneProjections(signal: AbortSignal): Promise<void> {
		const loaded = new Map(this.backend.getLoadedSessions().map(({ meta }) => [meta.sessionId, meta]));
		await Promise.all(
			[...this.projections.keys()].map(async (id) => {
				if (!loaded.has(id)) {
					this.projections.delete(id);
					this.awaitingFirstPersist.delete(id);
					return;
				}
				const found = await this.lookupSession(id, loaded.get(id));
				if (signal.aborted) return;
				if (found.status === "missing") {
					this.projections.delete(id);
					return;
				}
				const source = this.projections.get(id)?.base.localSource;
				if (source) {
					const accessible =
						found.status === "present" &&
						found.meta.sessionId === id &&
						found.meta.sessionFile === source.meta.sessionFile &&
						found.meta.cwd === source.meta.cwd &&
						isLocalNavigationSession(found.meta);
					if (source.accessible !== accessible) this.dirty.add(id);
					source.accessible = accessible;
				}
			}),
		);
	}

	private firstLiveMeta(sessionId: string, meta: SessionMeta | undefined): SessionMeta | undefined {
		const target = this.awaitingFirstPersist.get(sessionId);
		if (!target) return;
		if (
			meta &&
			meta.cwd === target.cwd &&
			meta.sessionFile === target.sessionFile &&
			isLocalNavigationSession(meta)
		)
			return meta;
	}

	private async lookupSession(
		sessionId: string,
		loaded = this.backend.getLoadedSessions().find(({ meta }) => meta.sessionId === sessionId)?.meta,
	): Promise<{ status: "present"; meta: SessionMeta } | { status: "missing" | "unavailable" }> {
		const signal = this.run?.signal;
		try {
			// An exact host-owned source can be verified before the by-ID index has caught up.
			const [result] = await this.backend.verifySessionCatalog([
				{ sessionId, ...(loaded?.sessionFile ? { sessionFile: loaded.sessionFile } : {}) },
			]);
			if (signal?.aborted) return { status: "unavailable" };
			if (result?.status === "present" || result?.status === "archived") {
				this.awaitingFirstPersist.delete(sessionId);
				return result.status === "present" && result.meta
					? { status: "present", meta: result.meta }
					: { status: "missing" };
			}
			if (result?.status === "ambiguous") return { status: "missing" };
			const fresh = this.firstLiveMeta(sessionId, loaded);
			// A new session has no file until its first conversational message is written.
			// Only this server's allocated, archive-checked generation may seed in that gap.
			if (
				fresh &&
				(result?.status === "missing" || (fresh.sessionFile && (await hasNotPersisted(fresh.sessionFile))))
			)
				return { status: "present", meta: fresh };
			return { status: result?.status === "missing" ? "missing" : "unavailable" };
		} catch {
			return { status: "unavailable" };
		}
	}

	private async verifyPresent(sessionId: string): Promise<SessionMeta | undefined> {
		const found = await this.lookupSession(sessionId);
		return found.status === "present" ? found.meta : undefined;
	}

	private async seedSessionImpl(sessionId: string, signal: AbortSignal): Promise<void> {
		if (this.projections.has(sessionId)) return;
		const first = await this.verifyPresent(sessionId);
		if (signal.aborted) return;
		if (
			!first ||
			first.readOnly ||
			!this.backend.getLoadedSessions().some((session) => session.meta.sessionId === sessionId)
		) {
			this.pendingEvents.delete(sessionId);
			this.markUnseedable(sessionId);
			return;
		}
		const runtime = this.backend.listActiveSessionRuntime().find((item) => item.sessionId === sessionId);
		const [todos, stats, messages] = await Promise.all([
			this.backend.getTodos(sessionId).catch(() => []),
			this.backend.getStats(sessionId).catch(() => null),
			this.backend.getSessionMessages(sessionId).catch(() => []),
		]);
		if (signal.aborted) return;
		const meta = await this.verifyPresent(sessionId);
		if (signal.aborted) return;
		if (
			!meta ||
			meta.readOnly ||
			meta.sessionFile !== first.sessionFile ||
			meta.cwd !== first.cwd ||
			!this.backend.getLoadedSessions().some((item) => item.meta.sessionId === sessionId)
		) {
			this.pendingEvents.delete(sessionId);
			return;
		}
		// 种子消息经 sanitize 后映射（与 LAN 客户端历史拉取同净化标准）；pendingEvents 原始事件
		// replay 走 sanitize → reduce（projectEvent 不广播，种子期无订阅者续帧需求）
		let projection = seedProjection(
			sessionId,
			meta.name ?? sessionId,
			meta.cwd,
			runtime,
			todos,
			stats,
			this.projectHistory(
				messages,
				meta.sessionId === sessionId && isLocalNavigationSession(meta) ? meta : undefined,
			),
			this.pendingPermission(sessionId),
			meta.sessionId === sessionId && isLocalNavigationSession(meta) ? meta : undefined,
		);
		for (const event of this.pendingEvents.get(sessionId) ?? []) {
			const sanitized = this.sanitizeLive(event, projection);
			if (sanitized) projection = applyEvent(projection, sanitized);
		}
		this.pendingEvents.delete(sessionId);
		this.projections.set(sessionId, projection);
		this.dirty.add(sessionId);
	}

	private markUnseedable(sessionId: string): void {
		if (this.unseedableSessions.size >= MAX_UNSEEDABLE_SESSIONS) {
			const oldest = this.unseedableSessions.values().next().value;
			if (oldest) this.unseedableSessions.delete(oldest);
		}
		this.unseedableSessions.add(sessionId);
	}

	private pendingPermission(sessionId: string): LanPendingPermission | null {
		const pending = this.backend
			.getPendingPermissionRequests()
			.find((request) => request.sessionId === sessionId);
		return pending ? { title: pending.title, message: pending.message, kind: pending.kind } : null;
	}

	private flushDirty(): void {
		for (const sessionId of this.dirty) {
			const projection = this.projections.get(sessionId);
			if (projection) this.broadcast(this.viewFrame(this.buildView(sessionId, projection)));
		}
		this.dirty.clear();
	}

	private projectLiveGoal(live: LanLiveGoal) {
		return sanitizeGoal(
			live.goal,
			live.canControl && !!this.backend.setLanSessionGoal && !!this.config.cached()?.remoteControl,
		);
	}

	private buildView(sessionId: string, projection: SessionProjection): LanSessionView {
		const target = projection.base.localSource;
		const live = target?.accessible && this.backend.readLanSessionGoal?.(target.meta);
		return deriveView(sessionId, projection, live ? this.projectLiveGoal(live) : null);
	}

	private viewFrame(view: LanSessionView, unloaded?: true): Extract<LanSseFrame, { event: "view" }> {
		return { event: "view", data: { sessionId: view.sessionId, view, seq: ++this.seq, unloaded } };
	}

	private listFrame(): Extract<LanSseFrame, { event: "list" }> {
		return { event: "list", data: { list: this.list, seq: ++this.seq } };
	}

	private broadcast(frame: LanSseFrame): void {
		for (const client of this.clients) this.sendFrame(client, frame);
	}

	private sendFrame(client: SseClient, frame: LanSseFrame): void {
		this.sendRaw(client, `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
	}

	private sendRaw(client: SseClient, payload: string): void {
		if (client.blocked) {
			if (client.queue.length >= CLIENT_QUEUE_LIMIT) {
				client.res.destroy();
				this.clients.delete(client);
				return;
			}
			client.queue.push(payload);
			return;
		}
		client.blocked = !client.res.write(payload);
	}

	private flushClient(client: SseClient): void {
		client.blocked = false;
		while (client.queue.length > 0 && !client.blocked) {
			const payload = client.queue.shift();
			if (payload) client.blocked = !client.res.write(payload);
		}
	}
}

function toBrief(session: SessionMeta): LanSessionBrief {
	return {
		sessionId: session.sessionId,
		name: session.name?.trim() || "New session",
		cwd: session.cwd,
		active: session.active,
		modifiedAt: session.modifiedAt ?? session.createdAt,
		readOnly: session.readOnly || undefined,
	};
}

/** 可微批合并的 delta 事件（message_update 的 text/thinking/toolcall delta）；key = 类型+块位置。 */
function deltaKind(event: SessionEvent): { key: string } | null {
	if (event.type !== "message_update") return null;
	const e = event.assistantMessageEvent;
	if (e.type !== "text_delta" && e.type !== "thinking_delta" && e.type !== "toolcall_delta") return null;
	return { key: `${e.type}:${e.contentIndex}` };
}

/** 把后到的同 key delta 拼接进待发帧（message 字段取最新一份）。 */
function mergeDelta(target: SessionEvent, next: SessionEvent): void {
	if (target.type !== "message_update" || next.type !== "message_update") return;
	const t = target.assistantMessageEvent;
	const n = next.assistantMessageEvent;
	if (t.type !== n.type) return;
	if (
		(t.type === "text_delta" || t.type === "thinking_delta" || t.type === "toolcall_delta") &&
		(n.type === "text_delta" || n.type === "thinking_delta" || n.type === "toolcall_delta")
	) {
		(t as { delta: string }).delta += (n as { delta: string }).delta;
		(target as { message: unknown }).message = next.message;
	}
}

async function listenWithRetry(server: Server, initialPort: number, signal: AbortSignal): Promise<number> {
	let port = initialPort;
	for (let attempt = 0; attempt < 20; attempt++, port++) {
		signal.throwIfAborted();
		try {
			await new Promise<void>((resolve, reject) => {
				const cleanup = () => {
					server.off("listening", onListening);
					server.off("error", onError);
					signal.removeEventListener("abort", onAbort);
				};
				const onError = (error: unknown) => {
					cleanup();
					reject(error);
				};
				const onListening = () => {
					cleanup();
					resolve();
				};
				const onAbort = () => onError(signal.reason);
				server.once("error", onError);
				server.once("listening", onListening);
				signal.addEventListener("abort", onAbort, { once: true });
				try {
					server.listen(port, "0.0.0.0");
				} catch (error) {
					onError(error);
				}
			});
			const address = server.address();
			return typeof address === "object" && address ? address.port : port;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt === 19) throw error;
		}
	}
	throw new Error("Unable to listen for LAN observer");
}

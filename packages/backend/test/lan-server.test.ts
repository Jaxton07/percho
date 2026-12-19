import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, get, request as requestRaw } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LanConfigService } from "../src/lan/config";
import type { LanObserverBackend } from "../src/lan/server";
import { LanObserverServer } from "../src/lan/server";

const token = Buffer.from("0123456789ab").toString("base64url");
const servers: LanObserverServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => server.stop()));
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function backend(): LanObserverBackend {
	const session = {
		sessionId: "session-1",
		cwd: "/work",
		name: "LAN test",
		active: true,
		messageCount: 1,
		createdAt: 1,
		modifiedAt: 2,
	};
	return {
		querySessionCatalog: async () => ({ sessions: [session], revision: "1", complete: true, errors: 0 }),
		verifySessionCatalog: async (refs) =>
			refs.map((reference) =>
				reference.sessionId === session.sessionId || reference.sessionId === "hist-1"
					? { reference, status: "present" as const, meta: session }
					: { reference, status: "missing" as const },
			),
		getLoadedSessions: () => [{ meta: session } as never],
		getSessionMessages: async () =>
			[{ role: "assistant", text: "hello", thinking: "", tools: [], images: [], timestamp: 1 }] as never,
		getTodos: async () => [{ content: "ship", status: "in_progress" }],
		getStats: async () => ({ inputTokens: 1, outputTokens: 2, cost: 0.01 }),
		listActiveSessionRuntime: () => [{ sessionId: session.sessionId, streaming: true, compacting: false }],
		getPendingPermissionRequests: () => [],
		peekSessionMessages: async () => null,
		checkSessionWritable: () => "ok",
		prompt: async () => {},
		abort: async () => {},
		respondPermission: () => {},
		onEvent: () => () => {},
		onPermissionRequest: () => () => {},
		onPermissionResolved: () => () => {},
	};
}

async function start(
	port = 0,
	observer: LanObserverBackend = backend(),
	options: { auditPath?: string; remoteControl?: boolean; pingMs?: number } = {},
): Promise<LanObserverServer> {
	const root = join(process.cwd(), ".local/tmp/session-archive-catalog/ticket08");
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, "percho-lan-"));
	dirs.push(dir);
	const config = new LanConfigService(join(dir, "lan-observer.json"));
	// 配置层不接受 0；先申请测试专用端口，避免退回正式版默认的 7331。
	const lease = port === 0 ? createServer() : undefined;
	if (lease) {
		await new Promise<void>((resolve) => lease.listen(0, "127.0.0.1", resolve));
		port = (lease.address() as { port: number }).port;
	}
	await config.save({ enabled: true, port, token, remoteControl: options.remoteControl ?? false });
	if (lease) await new Promise<void>((resolve) => lease.close(() => resolve()));
	const server = new LanObserverServer(observer, config, {
		pageHtml: "<h1>observer</h1>",
		auditPath: options.auditPath,
		pingMs: options.pingMs,
	});
	servers.push(server);
	await server.start();
	return server;
}

function request(url: string): Promise<{ status: number; text: string }> {
	return new Promise((resolve, reject) => {
		get(url, (res) => {
			let text = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => (text += chunk));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
		}).on("error", reject);
	});
}

/** POST JSON（Authorization: Bearer）。 */
function post(
	url: string,
	body: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
	return new Promise((resolve, reject) => {
		const data = JSON.stringify(body);
		const req = requestRaw(
			url,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": Buffer.byteLength(data),
					...headers,
				},
			},
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => (text += chunk));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
			},
		);
		req.on("error", reject);
		req.write(data);
		req.end();
	});
}

function sse(url: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const req = get(url, (res) => {
			let text = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => {
				text += chunk;
				if (text.includes("event: hello") && text.includes("event: view")) {
					req.destroy();
					resolve(text);
				}
			});
		});
		req.on("error", reject);
	});
}

/** 收集 SSE 流直到 predicate 命中或超时；返回已收到的原始文本。 */
function sseCollect(url: string, predicate: (text: string) => boolean, timeoutMs = 3000): Promise<string> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			req.destroy();
			reject(new Error(`sseCollect timeout; received:\n${text}`));
		}, timeoutMs);
		let text = "";
		const req = get(url, (res) => {
			res.setEncoding("utf8");
			res.on("data", (chunk) => {
				text += chunk;
				if (predicate(text)) {
					clearTimeout(timer);
					req.destroy();
					resolve(text);
				}
			});
		});
		req.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
	});
}

describe("LanObserverServer", () => {
	it("retains active projections when catalog verification is uncertain", async () => {
		const base = backend();
		let mode = "present";
		const observer: LanObserverBackend = {
			...base,
			verifySessionCatalog: async (refs) => {
				if (mode === "throw") throw new Error("offline");
				if (mode === "present") return base.verifySessionCatalog(refs);
				return refs.map((reference) => ({ reference, status: mode as "unknown" | "archived" }));
			},
		};
		const server = await start(0, observer);
		const url = `http://127.0.0.1:${server.status().port}/api/snapshot?t=${token}`;
		for (mode of ["unknown", "throw"]) {
			const snapshot = JSON.parse((await request(url)).text);
			expect(snapshot.views).toHaveLength(1);
		}
		mode = "archived";
		expect(JSON.parse((await request(url)).text).views).toHaveLength(0);
	});
	it("uses bounded cursor pages and rejects archived and ambiguous direct access", async () => {
		const base = backend();
		const queries: unknown[] = [];
		const refs: unknown[] = [];
		let peeks = 0;
		const observer: LanObserverBackend = {
			...base,
			querySessionCatalog: async (query) => {
				queries.push(query);
				if (query.cursor && query.cursor !== "next") throw new Error("stale cursor");
				return {
					sessions: [],
					nextCursor: query.cursor ? undefined : "next",
					complete: true,
					revision: "1",
					errors: 0,
				};
			},
			verifySessionCatalog: async (references) => {
				refs.push(references);
				return references.map((reference) =>
					reference.sessionId === "session-1"
						? {
								reference,
								status: "present" as const,
								meta: { sessionId: "session-1", cwd: "/work", active: true, messageCount: 0, createdAt: 1 },
							}
						: {
								reference,
								status: reference.sessionId === "archived" ? ("archived" as const) : ("ambiguous" as const),
							},
				);
			},
			peekSessionMessages: async () => {
				peeks++;
				return [];
			},
		};
		const server = await start(0, observer, { remoteControl: true });
		const url = `http://127.0.0.1:${server.status().port}`;
		const snapshot = JSON.parse((await request(`${url}/api/snapshot?t=${token}`)).text);
		expect(snapshot.list).toEqual([]);
		expect(snapshot.views).toHaveLength(1);
		expect(snapshot.nextCursor).toBe("next");
		expect((await request(`${url}/api/sessions?t=${token}&cursor=next`)).status).toBe(200);
		expect((await request(`${url}/api/sessions?t=${token}&cursor=bad`)).status).toBe(400);
		for (const id of ["archived", "ambiguous"]) {
			expect((await request(`${url}/api/sessions/${id}/transcript?t=${token}`)).status).toBe(404);
			expect(
				(await post(`${url}/api/sessions/${id}/abort`, {}, { Authorization: `Bearer ${token}` })).status,
			).toBe(404);
		}
		expect(peeks).toBe(0);
		expect(queries).toEqual(
			expect.arrayContaining([{ archived: false, sort: "modified", limit: 100, cursor: "next" }]),
		);
		expect(refs.every((ref) => (ref as unknown[]).length === 1)).toBe(true);
	});

	it("requires a valid token and serves the original LAN stats fields in the snapshot and SSE", async () => {
		const server = await start(0, {
			...backend(),
			getStats: async () => ({
				inputTokens: 1,
				outputTokens: 2,
				cost: 0.01,
				cacheReadTokens: 3,
				cacheWriteTokens: 4,
			}),
		});
		const port = server.status().port;
		expect(port).not.toBeNull();
		await expect(request(`http://127.0.0.1:${port}/api/snapshot`)).resolves.toMatchObject({ status: 401 });
		await expect(request(`http://127.0.0.1:${port}/api/snapshot?t=bad`)).resolves.toMatchObject({
			status: 401,
		});
		await expect(request(`http://127.0.0.1:${port}/`)).resolves.toMatchObject({
			status: 200,
			text: "<h1>observer</h1>",
		});
		const snapshot = await request(`http://127.0.0.1:${port}/api/snapshot?t=${token}`);
		expect(snapshot.status).toBe(200);
		expect(JSON.parse(snapshot.text)).toMatchObject({
			list: [{ sessionId: "session-1" }],
			views: [{ sessionId: "session-1", assistantTail: "hello", agentActive: true }],
		});
		expect(JSON.parse(snapshot.text).views[0].stats).toEqual({ inputTokens: 1, outputTokens: 2, cost: 0.01 });
		const stream = await sse(`http://127.0.0.1:${port}/api/stream?t=${token}`);
		expect(stream).toContain("event: view");
		expect(stream).not.toMatch(/cache(?:Read|Write)Tokens/);
	});

	it("stream handshake carries retry hint and named ping heartbeat (client watchdog relies on it)", async () => {
		const server = await start(0, backend(), { pingMs: 50 });
		const port = server.status().port;
		const text = await sseCollect(
			`http://127.0.0.1:${port}/api/stream?t=${token}`,
			(received) => received.includes("retry: 1500") && received.includes("event: ping"),
		);
		expect(text).toContain("retry: 1500");
		// 心跳必须是命名事件帧：注释帧 `: ping` 不触发 EventSource 任何 JS 事件，客户端无法判活
		const ping = /event: ping\ndata: (.+)/.exec(text);
		expect(ping?.[1]).toBeTruthy();
		expect(JSON.parse(ping?.[1] ?? "{}")).toHaveProperty("serverTime");
	});

	it("drops unknown subagent events after one bounded seed attempt", async () => {
		let listCalls = 0;
		let eventHandler: ((sessionId: string, event: never) => void) | undefined;
		const observer: LanObserverBackend = {
			...backend(),
			querySessionCatalog: async () => {
				listCalls++;
				return { sessions: [], revision: "1", complete: false, errors: 0 };
			},
			onEvent: (handler) => {
				eventHandler = handler as (sessionId: string, event: never) => void;
				return () => {};
			},
		};
		const server = await start(0, observer);
		for (let index = 0; index < 200; index++) {
			eventHandler?.("subagent-session", {
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
			} as never);
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
		const pending = (server as unknown as { pendingEvents: Map<string, unknown[]> }).pendingEvents;
		expect(listCalls).toBeLessThanOrEqual(2);
		expect(pending.size).toBe(0);
	});

	it("retries an occupied expected port and releases its actual port on stop", async () => {
		const blocker = createServer();
		await new Promise<void>((resolve) => blocker.listen(0, "0.0.0.0", resolve));
		const port = (blocker.address() as { port: number }).port;
		const server = await start(port);
		expect(server.status().port).toBe(port + 1);
		await new Promise<void>((resolve) => blocker.close(() => resolve()));
		const actualPort = server.status().port as number;
		await server.stop();
		servers.splice(servers.indexOf(server), 1);
		const replacement = createServer();
		await new Promise<void>((resolve) => replacement.listen(actualPort, "0.0.0.0", resolve));
		await new Promise<void>((resolve) => replacement.close(() => resolve()));
	});

	it("snapshot carries sanitized transcripts, remoteControl and snapshotSeq", async () => {
		const observer: LanObserverBackend = {
			...backend(),
			getSessionMessages: async () =>
				[
					{
						role: "user",
						text: "hi",
						thinking: "",
						tools: [],
						images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
						timestamp: 1,
						sourceText: "secret source",
					},
					{ role: "assistant", text: "hello", thinking: "", tools: [], images: [], timestamp: 2 },
				] as never,
		};
		const server = await start(0, observer);
		const port = server.status().port;
		const res = await request(`http://127.0.0.1:${port}/api/snapshot?t=${token}`);
		const snapshot = JSON.parse(res.text);
		expect(snapshot.remoteControl).toBe(false);
		expect(typeof snapshot.snapshotSeq).toBe("number");
		expect(snapshot.transcripts).toHaveLength(1);
		const transcript = snapshot.transcripts[0];
		expect(transcript.sessionId).toBe("session-1");
		expect(transcript.truncated).toBe(false);
		// D6：快照携带服务端投影态（shared reducer 产物，含 in-flight 容器位）；sourceText 不出网
		const user = transcript.state.messages[0];
		expect(user.sourceText).toBeUndefined();
		expect(user.images[0].data).toBe("lan-image-stripped");
		expect(transcript.state.messages[1].text).toBe("hello");
		// runtime 快照 streaming=true → 种子投影 agentActive 同步为 true
		expect(transcript.state.agentActive).toBe(true);
	});

	it("relays sanitized event frames for known sessions with 50ms delta batching", async () => {
		let eventHandler: ((sessionId: string, event: never) => void) | undefined;
		const observer: LanObserverBackend = {
			...backend(),
			onEvent: (handler) => {
				eventHandler = handler as (sessionId: string, event: never) => void;
				return () => {};
			},
		};
		const server = await start(0, observer);
		const port = server.status().port;
		const collected = sseCollect(
			`http://127.0.0.1:${port}/api/stream?t=${token}`,
			(text) => text.includes("event: event") && text.includes("agent_start"),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		// 连续 3 个同 contentIndex 的 text_delta 应合并为一帧
		for (const delta of ["你", "好", "呀"]) {
			eventHandler?.("session-1", {
				type: "message_update",
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
			} as never);
		}
		// 非 delta 事件即时转发
		eventHandler?.("session-1", { type: "agent_start" } as never);
		const text = await collected;
		const frames = [...text.matchAll(/^event: event\ndata: (.+)$/gm)].map((m) => JSON.parse(m[1] ?? ""));
		expect(frames).toHaveLength(2);
		expect(frames[0].event.assistantMessageEvent.delta).toBe("你好呀");
		expect(frames[1].event.type).toBe("agent_start");
		expect(frames[0].seq).toBeLessThan(frames[1].seq);
	});

	it("does not relay event frames for unknown (subagent) sessions", async () => {
		let eventHandler: ((sessionId: string, event: never) => void) | undefined;
		const observer: LanObserverBackend = {
			...backend(),
			onEvent: (handler) => {
				eventHandler = handler as (sessionId: string, event: never) => void;
				return () => {};
			},
		};
		const server = await start(0, observer);
		const port = server.status().port;
		let text = "";
		await new Promise<void>((resolve, reject) => {
			const req = get(`http://127.0.0.1:${port}/api/stream?t=${token}`, (res) => {
				res.setEncoding("utf8");
				res.on("data", (chunk) => (text += chunk));
				setTimeout(() => {
					req.destroy();
					resolve();
				}, 300);
			});
			req.on("error", reject);
		});
		for (let index = 0; index < 50; index++) {
			eventHandler?.("subagent-session", {
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
			} as never);
		}
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(text).not.toContain("event: event");
	});

	it("broadcasts perm and perm_resolved frames", async () => {
		let requestHandler: ((req: never) => void) | undefined;
		let resolvedHandler: ((result: never) => void) | undefined;
		const observer: LanObserverBackend = {
			...backend(),
			onPermissionRequest: (handler) => {
				requestHandler = handler as (req: never) => void;
				return () => {};
			},
			onPermissionResolved: (handler) => {
				resolvedHandler = handler as (result: never) => void;
				return () => {};
			},
		};
		const server = await start(0, observer);
		const port = server.status().port;
		const collected = sseCollect(`http://127.0.0.1:${port}/api/stream?t=${token}`, (text) =>
			text.includes("event: perm_resolved"),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		requestHandler?.({
			id: "req-1",
			sessionId: "session-1",
			title: "写文件",
			message: "edit /work/a.ts",
			kind: "path",
			suggestDir: "/work",
		} as never);
		resolvedHandler?.({ sessionId: "session-1", requestId: "req-1", answered: true } as never);
		const text = await collected;
		const perm = /event: perm\ndata: (.+)/.exec(text);
		const resolved = /event: perm_resolved\ndata: (.+)/.exec(text);
		expect(perm).not.toBeNull();
		expect(JSON.parse(perm?.[1] ?? "")).toMatchObject({
			sessionId: "session-1",
			request: { id: "req-1", title: "写文件", kind: "path", suggestDir: "/work" },
		});
		expect(JSON.parse(resolved?.[1] ?? "")).toMatchObject({ requestId: "req-1", answered: true });
	});

	it("serves per-session transcript on demand (history peek), sanitized + 404 for unknown", async () => {
		const observer: LanObserverBackend = {
			...backend(),
			peekSessionMessages: async (id) =>
				id === "hist-1"
					? [
							{
								role: "user",
								text: "历史问题",
								sourceText: "raw secret source",
								thinking: "",
								tools: [],
								images: [{ data: "base64secret", mimeType: "image/png" }],
								timestamp: 1,
							} as never,
						]
					: null,
		};
		const server = await start(0, observer);
		const port = server.status().port;
		// 401 / 404 / 200 + sanitize（sourceText 剥离、图片占位）
		expect((await request(`http://127.0.0.1:${port}/api/sessions/hist-1/transcript`)).status).toBe(401);
		expect((await request(`http://127.0.0.1:${port}/api/sessions/ghost/transcript?t=${token}`)).status).toBe(
			404,
		);
		const res = await request(`http://127.0.0.1:${port}/api/sessions/hist-1/transcript?t=${token}`);
		expect(res.status).toBe(200);
		const body = JSON.parse(res.text);
		expect(body.sessionId).toBe("hist-1");
		expect(body.messages[0].text).toBe("历史问题");
		expect(res.text).not.toContain("base64secret");
		expect(res.text).not.toContain("raw secret source");
		expect(body.messages[0].images[0].data).toBe("lan-image-stripped");
	});

	it("M2 write endpoints: full auth/control/validation matrix", async () => {
		const calls: Array<{ method: string; args: unknown[] }> = [];
		const observer: LanObserverBackend = {
			...backend(),
			prompt: async (...args) => {
				calls.push({ method: "prompt", args });
			},
			abort: async (...args) => {
				calls.push({ method: "abort", args });
			},
			respondPermission: (...args) => {
				calls.push({ method: "respondPermission", args });
			},
			getPendingPermissionRequests: () => [
				{ id: "req-1", sessionId: "session-1", title: "写文件", message: "edit a.ts", kind: "path" },
			],
		};
		// remoteControl 关闭：写端点 403
		const off = await start(0, observer);
		const offPort = off.status().port;
		const denied = await post(
			`http://127.0.0.1:${offPort}/api/sessions/session-1/prompt`,
			{ text: "hi" },
			{ Authorization: `Bearer ${token}` },
		);
		expect(denied.status).toBe(403);
		expect(JSON.parse(denied.text).error).toBe("remote control disabled");
		await off.stop();
		servers.splice(servers.indexOf(off), 1);

		// remoteControl 开启
		const auditDir = await mkdtemp(
			join(process.cwd(), ".local/tmp/session-archive-catalog/ticket08/percho-lan-audit-"),
		);
		dirs.push(auditDir);
		const auditPath = join(auditDir, "lan-audit.jsonl");
		const server = await start(0, observer, { auditPath, remoteControl: true });
		const port = server.status().port;
		const base = `http://127.0.0.1:${port}`;
		const auth = { Authorization: `Bearer ${token}` };

		// 401：无 token / 错 token
		expect((await post(`${base}/api/sessions/session-1/prompt`, { text: "hi" })).status).toBe(401);
		expect(
			(await post(`${base}/api/sessions/session-1/prompt`, { text: "hi" }, { Authorization: "Bearer bad" }))
				.status,
		).toBe(401);
		// 400：空文本 / 缺 text 字段
		expect((await post(`${base}/api/sessions/session-1/prompt`, { text: "  " }, auth)).status).toBe(400);
		expect((await post(`${base}/api/sessions/session-1/prompt`, {}, auth)).status).toBe(400);
		// 404：未知会话（checkSessionWritable）
		const notFoundBackend = { ...observer, checkSessionWritable: () => "not_found" as const };
		const server404 = await start(0, notFoundBackend, { remoteControl: true });
		expect(
			(
				await post(
					`http://127.0.0.1:${server404.status().port}/api/sessions/ghost/prompt`,
					{ text: "hi" },
					auth,
				)
			).status,
		).toBe(404);
		await server404.stop();
		servers.splice(servers.indexOf(server404), 1);
		// 403：readOnly 会话
		const roBackend = { ...observer, checkSessionWritable: () => "read_only" as const };
		const serverRO = await start(0, roBackend, { remoteControl: true });
		expect(
			(
				await post(
					`http://127.0.0.1:${serverRO.status().port}/api/sessions/session-1/prompt`,
					{ text: "hi" },
					auth,
				)
			).status,
		).toBe(403);
		await serverRO.stop();
		servers.splice(servers.indexOf(serverRO), 1);

		// 200：prompt / abort 调进 backend
		expect((await post(`${base}/api/sessions/session-1/prompt`, { text: " 你好 " }, auth)).status).toBe(200);
		expect((await post(`${base}/api/sessions/session-1/abort`, {}, auth)).status).toBe(200);
		// respond：allowOnce → allow 映射；allowAlways 硬拒 403；未知 requestId 404
		expect((await post(`${base}/api/permissions/req-1/respond`, { answer: "allowOnce" }, auth)).status).toBe(
			200,
		);
		expect(
			(await post(`${base}/api/permissions/req-1/respond`, { answer: "allowAlways" }, auth)).status,
		).toBe(403);
		expect((await post(`${base}/api/permissions/ghost/respond`, { answer: "deny" }, auth)).status).toBe(404);

		expect(calls).toEqual([
			{ method: "prompt", args: ["session-1", "你好"] },
			{ method: "abort", args: ["session-1"] },
			{ method: "respondPermission", args: ["req-1", "allow"] },
		]);

		// 审计日志：写尝试（含被拒）都有记录，且不含 token
		const audit = await readFile(auditPath, "utf8");
		const lines = audit
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(lines.some((l) => l.action === "prompt" && l.result === "ok")).toBe(true);
		expect(lines.some((l) => l.result === "denied: bad_answer")).toBe(true);
		expect(lines.some((l) => l.result === "denied: not_found")).toBe(true);
		expect(lines.every((l) => !JSON.stringify(l).includes(token))).toBe(true);
		expect(lines[0]).toMatchObject({ ip: expect.any(String), t: expect.any(String) });
	});
});

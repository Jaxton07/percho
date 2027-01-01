import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer, get, request as requestRaw } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import {
	encodeLanImage,
	environmentEntityKey,
	LAN_IMAGE_PLACEHOLDER,
	lanImageUrl,
	type SessionEvent,
	type SessionGoal,
	type SessionMessage,
} from "@percho/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanConfigService } from "../src/lan/config";
import type { LanObserverBackend } from "../src/lan/server";
import { LanObserverServer } from "../src/lan/server";
import { LanWriteDenied } from "../src/lan/submissions";
import { latch, textReply, workflow } from "./helpers/subagent-workflow";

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
	options: {
		auditPath?: string;
		remoteControl?: boolean;
		pingMs?: number;
		onConfig?: (config: LanConfigService) => void;
		navigation?: ConstructorParameters<typeof LanObserverServer>[2]["navigation"];
		workingRoot?: string;
	} = {},
): Promise<LanObserverServer> {
	const root = options.workingRoot ?? join(process.cwd(), ".local/tmp/session-archive-catalog/ticket08");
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
	options.onConfig?.(config);
	if (lease) await new Promise<void>((resolve) => lease.close(() => resolve()));
	const server = new LanObserverServer(observer, config, {
		pageHtml: "<h1>observer</h1>",
		auditPath: options.auditPath,
		pingMs: options.pingMs,
		navigation: options.navigation,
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

// A synthetic 640×320 desktop-like image, requiring actual downsampling and re-encoding.
function screenshot() {
	const bytes = Buffer.alloc(54 + 640 * 320 * 3, 0xc2);
	bytes.fill(0, 0, 54);
	bytes.write("BM");
	bytes.writeUInt32LE(bytes.length, 2);
	bytes.writeUInt32LE(54, 10);
	bytes.writeUInt32LE(40, 14);
	bytes.writeInt32LE(640, 18);
	bytes.writeInt32LE(320, 22);
	bytes.writeUInt16LE(1, 26);
	bytes.writeUInt16LE(24, 28);
	return bytes;
}

describe("LanObserverServer", () => {
	it("serves only bearer-authorized, source-bound thumbnails projected into history, snapshot and SSE", async () => {
		// This test uses a stub backend; neither session files nor server config come from the SDK.
		const root = fileURLToPath(new URL("../../../.local/tmp/lan-image-http", import.meta.url));
		await mkdir(root, { recursive: true });
		expect(await realpath(root)).toBe(root);
		const dir = await mkdtemp(join(root, "sessions-"));
		dirs.push(dir);
		const fake = backend();
		const [{ meta }] = fake.getLoadedSessions();
		meta.sessionFile = join(dir, "active.jsonl");
		const hist = { ...meta, sessionId: "history", sessionFile: join(dir, "history.jsonl") };
		const child = { ...hist, sessionId: "child", readOnly: true };
		const other = { ...hist, sessionId: "other" };
		await Promise.all([meta.sessionFile, hist.sessionFile].map((file) => writeFile(file, "test source")));
		const original = screenshot();
		const image = { data: original.toString("base64"), mimeType: "image/bmp" };
		const asset = {
			kind: "reference" as const,
			ownerSessionId: hist.sessionId,
			id: `asset:${"a".repeat(64)}`,
			revision: "a".repeat(64),
			mimeType: image.mimeType,
			byteLength: original.length,
		};
		const small = {
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWP4z8DwHwAFAAH/e+m+7wAAAABJRU5ErkJggg==",
			mimeType: "image/png",
		};
		const huge = Buffer.from(small.data, "base64");
		huge.writeUInt32BE(20000, 16);
		huge.writeUInt32BE(20000, 20);
		const user = {
			role: "user",
			text: "screenshot",
			images: [image, small, { ...small, data: huge.toString("base64") }],
			timestamp: 1,
		} satisfies SessionMessage;
		const liveShown = {
			role: "image",
			images: [small],
			paths: ["/private/live.png"],
			timestamp: 2,
		} satisfies SessionMessage;
		const liveMessages: SessionMessage[] = [user];
		const shown = {
			role: "image",
			images: [asset],
			paths: ["/private/show-image.bmp"],
			ownerSessionId: hist.sessionId,
			timestamp: 2,
		} satisfies SessionMessage;
		let config!: LanConfigService;
		let relay: ((id: string, event: SessionEvent) => void) | undefined;
		let whileReading: (() => Promise<void>) | undefined;
		const read = vi.fn(async (source, reference) => {
			expect(source).toBe(hist);
			expect(reference).toBe(asset);
			await whileReading?.();
			return { bytes: original, mimeType: image.mimeType };
		});
		const server = await start(
			0,
			{
				...fake,
				verifySessionCatalog: async (refs) =>
					refs.map((reference) => {
						const source = [meta, hist, other, child].find((item) => item.sessionId === reference.sessionId);
						return source ? { reference, status: "present", meta: source } : { reference, status: "missing" };
					}),
				getSessionMessages: async () => liveMessages,
				peekLanSessionHistory: async (source) => ({ messages: source === hist ? [shown] : liveMessages }),
				readLanImageAsset: read,
				onEvent: (handler) => {
					relay = handler;
					return () => {};
				},
			},
			{
				workingRoot: root,
				onConfig: (value) => {
					config = value;
				},
			},
		);
		const base = `http://127.0.0.1:${server.status().port}`;
		const headers = { Authorization: `Bearer ${token}` };
		const getImage = (path: string, sendHeader = true) =>
			fetch(`${base}${path}`, {
				headers: sendHeader ? headers : undefined,
			});
		const marker = encodeLanImage(meta.sessionId, "0".repeat(32));
		if (!marker) throw new Error("Invalid image route fixture");
		const urlOf = (data: string) => {
			const url = lanImageUrl(data);
			if (!url) throw new Error("Expected a valid LAN image marker");
			return url;
		};
		for (const invalid of [
			`${marker}\n`,
			`${marker}?t=x`,
			marker.replace(meta.sessionId, "%2e%2e"),
			LAN_IMAGE_PLACEHOLDER,
		])
			expect(lanImageUrl(invalid)).toBeUndefined();
		const missing = urlOf(marker);
		expect((await getImage(missing, false)).status).toBe(401);
		expect((await getImage(`${missing}?t=${token}`, false)).status).toBe(401);
		expect((await getImage(missing)).status).toBe(404);
		const snapshot = await (await fetch(`${base}/api/snapshot`, { headers })).text();
		const [activeMarker, smallMarker, hugeMarker] = JSON.parse(
			snapshot,
		).transcripts[0].state.messages[0].images.map((attachment: { data: string }) => attachment.data);
		const history = await (await fetch(`${base}/api/sessions/history/transcript`, { headers })).text();
		const historyMarker = JSON.parse(history).messages[0].images[0].data;
		const activeUrl = urlOf(activeMarker);
		const historyUrl = urlOf(historyMarker);
		expect(activeUrl).toMatch(/^\/api\/sessions\/session-1\/images\//);
		expect(historyUrl).toMatch(/^\/api\/sessions\/history\/images\//);
		for (const session of ["other", "child", "unknown"])
			expect((await getImage(historyUrl.replace("/history/", `/${session}/`))).status).toBe(404);
		expect(read).not.toHaveBeenCalled();
		let streamReady = false;
		const sse = await sseCollect(`${base}/api/stream?t=${token}`, (value) => {
			if (!streamReady && value.includes("event: view")) {
				streamReady = true;
				const live = (event: SessionEvent) => relay?.(meta.sessionId, event);
				live({ type: "agent_start" });
				live({
					type: "message_start",
					message: { role: "user", content: [{ type: "image", ...image }], timestamp: 1 },
				});
				live({
					type: "tool_execution_start",
					toolName: "show_image",
					toolCallId: "shown",
					args: { paths: liveShown.paths },
				});
				live({
					type: "tool_execution_end",
					toolName: "show_image",
					toolCallId: "shown",
					isError: false,
					result: { content: [{ type: "text", text: liveShown.paths[0] }], details: liveShown },
				});
				liveMessages.push(liveShown);
				live({
					type: "agent_end",
					messages: [
						{ role: "user", content: [{ type: "image", ...image }], timestamp: 1 },
						{ role: "toolResult", toolName: "read", content: [{ type: "image", ...image }] },
					],
				} as SessionEvent);
			}
			return value.includes("agent_end");
		});
		const seen = [...sse.matchAll(/lan-image:session-1:[a-f0-9]{32}/g)].map(([marker]) => marker);
		const shownMarker = seen.find((value) => value !== activeMarker);
		if (!shownMarker) throw new Error("Missing live show_image marker");
		const shownUrl = urlOf(shownMarker);
		expect((await getImage(shownUrl)).status).toBe(200);
		liveMessages.pop();
		expect((await getImage(shownUrl)).status).toBe(404);
		expect(sse).toContain(activeMarker);
		expect(sse).toContain(LAN_IMAGE_PLACEHOLDER);
		for (const wire of [snapshot, history, sse]) {
			expect(wire).not.toContain(image.data.slice(0, 100));
			expect(wire).not.toContain(asset.id);
			expect(wire).not.toContain(shown.paths[0]);
			expect(wire).not.toContain(liveShown.paths[0]);
			expect(wire).not.toContain(small.data);
		}
		const reply = await getImage(activeUrl);
		expect(reply.status).toBe(200);
		expect(reply.headers.get("cache-control")).toBe("no-store");
		expect(reply.headers.get("x-content-type-options")).toBe("nosniff");
		expect(reply.headers.get("content-type")).toMatch(/^image\/(png|jpeg)$/);
		const bytes = Buffer.from(await reply.arrayBuffer());
		expect(bytes.length).toBeGreaterThan(20);
		expect(bytes.length).toBeLessThan(original.length);
		const tiny = await getImage(urlOf(smallMarker));
		expect(tiny.status).toBe(200);
		expect(Buffer.from(await tiny.arrayBuffer()).toString("base64")).not.toBe(small.data);
		expect((await getImage(urlOf(hugeMarker))).status).toBe(404);
		expect((await getImage(historyUrl)).status).toBe(200);
		whileReading = async () => {
			await rename(hist.sessionFile, `${hist.sessionFile}.deleted`);
		};
		expect((await getImage(historyUrl)).status).toBe(404);
		await rename(`${hist.sessionFile}.deleted`, hist.sessionFile);
		whileReading = async () => {
			await rename(hist.sessionFile, `${hist.sessionFile}.deleted`);
			await writeFile(hist.sessionFile, "a replacement with the same path");
		};
		expect((await getImage(historyUrl)).status).toBe(404);
		await rename(`${hist.sessionFile}.deleted`, hist.sessionFile);
		whileReading = async () => {
			await config.rotateToken();
		};
		expect((await getImage(historyUrl)).status).toBe(401);
		expect((await getImage(activeUrl)).status).toBe(401);
	});
	it("projects only the current goal for each session in snapshots, history and sequenced views", async () => {
		const fake = backend();
		const [{ meta }] = fake.getLoadedSessions();
		const other = { ...meta, sessionId: "session-2" };
		const history = { ...meta, sessionId: "hist-1", sessionFile: "/owned/history.jsonl" };
		const active: SessionGoal = {
			id: "a",
			text: "Check CI",
			status: "active",
			phase: "working",
			elapsedMs: 700,
			runningSince: Date.now() - 2000,
			reason: "/internal/diagnostic",
			failure: "review",
		};
		let current: SessionGoal | null = active;
		let emit!: (id: string, event: SessionEvent) => void;
		const server = await start(0, {
			...fake,
			getLoadedSessions: () => [{ meta }, { meta: other }] as ReturnType<typeof fake.getLoadedSessions>,
			verifySessionCatalog: async (refs) =>
				refs.map((reference) => {
					const target = [meta, other, history].find((m) => m.sessionId === reference.sessionId);
					return target ? { reference, status: "present", meta: target } : { reference, status: "missing" };
				}),
			readLanSessionGoal: (target) =>
				target.sessionId === meta.sessionId ? { goal: current, canControl: true } : undefined,
			peekLanSessionHistory: async () => ({ messages: [], goal: { ...active, status: "paused" } }),
			setLanSessionGoal: async () => {
				throw Error("read must not execute a goal");
			},
			onEvent: (handler) => {
				emit = handler;
				return () => {};
			},
		});
		const base = `http://127.0.0.1:${server.status().port}`;
		const snapshot = async () => JSON.parse((await request(`${base}/api/snapshot?t=${token}`)).text);
		const initial = await snapshot();
		expect(initial.views.find((v: { sessionId: string }) => v.sessionId === meta.sessionId).goal).toEqual({
			id: "a",
			text: "Check CI",
			status: "active",
			phase: "working",
			elapsedMs: 700,
			runningSince: active.runningSince,
			canControl: false,
		});
		expect(initial.views.find((v: { sessionId: string }) => v.sessionId === other.sessionId).goal).toBeNull();
		expect(initial.transcripts.every((t: { state: { goal: unknown } }) => t.state.goal == null)).toBe(true);
		const fromDisk = await request(`${base}/api/sessions/hist-1/transcript?t=${token}`);
		expect(JSON.parse(fromDisk.text).goal).toEqual({
			id: "a",
			text: "Check CI",
			status: "paused",
			elapsedMs: 700,
			canControl: false,
		});
		const feed = sseCollect(`${base}/api/stream?t=${token}`, (text) => text.includes('"status":"paused"'));
		await vi.waitFor(() => expect(server.status().clients).toBe(1));
		current = { ...active, status: "paused", elapsedMs: 2550 };
		emit(meta.sessionId, { type: "goal_update", goal: { ...current, reason: "/internal/live-diagnostic" } });
		const frames = await feed;
		expect(frames).not.toMatch(/goal_update|internal\/|event: event|"failure"/);
		const paused = frames
			.split("\n\n")
			.map((frame) => /^event: view\ndata: (.*)$/m.exec(frame)?.[1])
			.flatMap((data) => (data ? [JSON.parse(data)] : []))
			.at(-1);
		expect(paused).toMatchObject({
			sessionId: meta.sessionId,
			view: { goal: { status: "paused", elapsedMs: 2550 } },
		});
		expect(paused.seq).toBeGreaterThan(initial.snapshotSeq);
		expect(paused.view.goal).not.toHaveProperty("runningSince");
		current = { ...active, status: "completed" };
		emit(meta.sessionId, { type: "goal_update", goal: current });
		const reconnect = await snapshot();
		expect(reconnect.views.every((v: { goal: unknown }) => v.goal === null)).toBe(true);
		expect(reconnect.snapshotSeq).toBeGreaterThanOrEqual(paused.seq);
	});

	it("limits goal writes to the currently authorized loaded session and goal", async () => {
		const fake = backend();
		const [{ meta }] = fake.getLoadedSessions();
		let target = meta;
		let loaded = true;
		let current: SessionGoal = { id: "original", text: "Check CI", status: "active", elapsedMs: 0 };
		let config!: LanConfigService;
		let beforeAdmission = async () => {};
		const submit = vi.fn<NonNullable<LanObserverBackend["setLanSessionGoal"]>>(async (_meta, body, admit) => {
			await beforeAdmission();
			admit();
			current = { ...current, status: body.action === "pause" ? "paused" : "active" };
		});
		const server = await start(
			0,
			{
				...fake,
				getLoadedSessions: () => (loaded ? [{ meta: target } as never] : []),
				verifySessionCatalog: async (refs) =>
					refs.map((reference) =>
						reference.sessionId === target.sessionId
							? { reference, status: "present", meta: target }
							: { reference, status: "missing" },
					),
				checkSessionWritable: () => (!loaded ? "not_found" : target.readOnly ? "read_only" : "ok"),
				readLanSessionGoal: () => (loaded ? { goal: current, canControl: true } : undefined),
				setLanSessionGoal: submit,
			},
			{
				onConfig: (value) => {
					config = value;
				},
			},
		);
		const base = `http://127.0.0.1:${server.status().port}`;
		const url = `${base}/api/sessions/${meta.sessionId}/goal`;
		const auth = { Authorization: `Bearer ${token}` };
		const pause = { action: "pause", goalId: current.id };
		expect((await post(url, pause)).status).toBe(401);
		expect((await post(url, pause, auth)).status).toBe(403);
		await config.save({ remoteControl: true });
		expect((await post(url, { ...pause, action: "clear" }, auth)).status).toBe(400);
		expect((await post(url, { ...pause, goalId: "replaced" }, auth)).status).toBe(409);
		loaded = false;
		expect((await post(url, pause, auth)).status).toBe(404);
		loaded = true;
		target = { ...meta, readOnly: true };
		expect((await post(url, pause, auth)).status).toBe(403);
		target = {
			...meta,
			cwd: environmentEntityKey({ kind: "ssh", connectionId: "host", environmentId: "remote" }, "/work"),
		};
		expect((await post(url, pause, auth)).status).toBe(404);
		target = meta;
		expect(submit).not.toHaveBeenCalled();
		beforeAdmission = async () => {
			await config.save({ remoteControl: false });
			await config.save({ remoteControl: true });
		};
		expect((await post(url, pause, auth)).status).toBe(403);
		expect(current.status).toBe("active");
		beforeAdmission = async () => {
			current = { ...current, id: "replacement" };
		};
		expect((await post(url, pause, auth)).status).toBe(409);
		expect(current.status).toBe("active");
		beforeAdmission = async () => {};
		const applied = await post(url, { ...pause, goalId: current.id }, auth);
		expect(applied.status).toBe(200);
		expect(JSON.parse(applied.text)).toEqual({ ok: true });
		expect(current.status).toBe("paused");
		beforeAdmission = async () => {
			await config.rotateToken();
		};
		expect((await post(url, { action: "resume", goalId: current.id }, auth)).status).toBe(401);
		expect(current.status).toBe("paused");
	});

	it("uses the real Goal controller, fences SDK admission, and peeks unloaded Goal history without opening it", async () => {
		const working = latch(),
			release = latch(),
			resumeSdk = latch();
		const app = await workflow(async (context) => {
			if (context.systemPrompt?.startsWith("[percho:goal-")) return textReply("Private summary");
			if (JSON.stringify(context.messages).includes("Check the test suite")) {
				working.resolve();
				await release.promise;
			}
			return textReply("done");
		});
		let server: LanObserverServer | undefined;
		let config!: LanConfigService;
		try {
			const { sessionId, sessionFile } = await app.create();
			if (!sessionFile) throw Error("Expected an isolated persisted session source");
			await app.run(sessionId, "Seed the conversation");
			server = await start(0, app.backend, {
				remoteControl: true,
				onConfig: (v) => {
					config = v;
				},
			});
			const base = `http://127.0.0.1:${server.status().port}`;
			const snapshot = async () => JSON.parse((await request(`${base}/api/snapshot?t=${token}`)).text);
			const feed = sseCollect(`${base}/api/stream?t=${token}`, (raw) => raw.includes('"submission":'));
			await vi.waitFor(() => expect(server?.status().clients).toBe(1));
			await app.backend.setSessionGoal({
				sessionId,
				action: "start",
				text: "Check the test suite",
				source: "composer",
			});
			await working.promise;
			const initial = await snapshot();
			const { id: goalId } = initial.views[0].goal;
			const bubble = { goalSubmissionId: goalId, text: "Check the test suite" };
			const submissions = initial.transcripts[0].state.messages.filter(
				(m: { goalSubmissionId?: string }) => m.goalSubmissionId,
			);
			expect(submissions).toMatchObject([{ ...bubble, kind: "user", id: `goal-submission:${goalId}` }]);
			const frames = await feed;
			expect(frames).toContain(`"type":"goal_update","goal":null,"submission":{"id":"${goalId}"`);
			expect(frames).not.toContain("Private summary");
			expect(initial.views[0].goal).toMatchObject({
				status: "active",
				canControl: true,
				text: "Check the test suite",
			});
			expect(JSON.stringify(initial)).not.toContain("Private summary");
			const write = (action: "pause" | "resume") =>
				post(
					`${base}/api/sessions/${sessionId}/goal`,
					{ goalId, action },
					{ Authorization: `Bearer ${token}` },
				);
			expect((await write("pause")).status).toBe(200);
			expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("paused");
			const waitingForSdk = latch();
			const waitForIdle = AgentSession.prototype.waitForIdle;
			vi.spyOn(AgentSession.prototype, "waitForIdle").mockImplementationOnce(async function (
				this: AgentSession,
			) {
				waitingForSdk.resolve();
				await resumeSdk.promise;
				await waitForIdle.call(this);
			});
			const pending = write("resume");
			await Promise.race([
				waitingForSdk.promise,
				pending.then((r) => {
					throw Error(`SDK admission not reached: ${r.status}`);
				}),
			]);
			await config.save({ remoteControl: false });
			await config.save({ remoteControl: true });
			resumeSdk.resolve();
			expect((await pending).status).toBe(403);
			expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("paused");
			const unloadedView = sseCollect(`${base}/api/stream?t=${token}`, (raw) =>
				raw.includes('"unloaded":true'),
			);
			await vi.waitFor(() => expect(server?.status().clients).toBe(1));
			expect(await app.backend.closeSession(sessionId)).toEqual({ closed: true });
			expect(await unloadedView).toContain('"status":"paused"');
			const before = await readFile(sessionFile, "utf8");
			// By-ID history requires a discovered source once the registry no longer has its path.
			await app.backend.getSessionCatalog().refresh();
			const history = await request(`${base}/api/sessions/${sessionId}/transcript?t=${token}`);
			expect(history.status, history.text).toBe(200);
			expect(JSON.parse(history.text).goal).toMatchObject({
				id: goalId,
				status: "paused",
				canControl: false,
			});
			const replaySubmissions = JSON.parse(history.text).messages.filter(
				(m: { goalSubmissionId?: string }) => m.goalSubmissionId,
			);
			expect(replaySubmissions).toMatchObject([{ ...bubble, role: "user" }]);
			expect(replaySubmissions[0]).not.toHaveProperty("entryId");
			expect(history.text).not.toContain("Private summary");
			expect((await write("resume")).status).toBe(404);
			expect(app.backend.getLoadedSessions()).toEqual([]);
			expect(await readFile(sessionFile, "utf8")).toBe(before);
			await app.backend.openSession(sessionFile);
			expect((await write("resume")).status).toBe(200);
			expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("active");
			const abort = AgentSession.prototype.abort;
			vi.spyOn(AgentSession.prototype, "abort").mockImplementationOnce(async function (this: AgentSession) {
				await abort.call(this);
				throw new Error("Synthetic cleanup failure after pause");
			});
			expect((await write("pause")).status).toBe(503);
			expect((await snapshot()).views[0].goal.status).toBe("paused");

			// Displace the file only after the history checks so a concurrent catalog scan
			// cannot index the intentional fault as missing history.
			const source = app.backend.getLoadedSessions().find(({ meta }) => meta.sessionId === sessionId)?.meta;
			if (!source) throw new Error("Expected the active Goal source");
			const displaced = `${sessionFile}.displaced`;
			await rename(sessionFile, displaced);
			try {
				await expect(
					app.backend.setLanSessionGoal(source, { goalId, action: "resume" }, () => {}),
				).rejects.toMatchObject({ status: 409 });
				expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("paused");
			} finally {
				await rename(displaced, sessionFile);
			}
		} finally {
			resumeSdk.resolve();
			release.resolve();
			await server?.stop();
			await app.close();
		}
	}, 15_000);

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
		const close = (server: ReturnType<typeof createServer>) =>
			new Promise<void>((resolve) => server.close(() => resolve()));
		let port: number;
		// An OS-assigned port can be 65535. Keep room for the retry window.
		do {
			if (blocker.listening) await close(blocker);
			await new Promise<void>((resolve) => blocker.listen(0, "0.0.0.0", resolve));
			port = (blocker.address() as { port: number }).port;
		} while (port > 65535 - 19);
		try {
			const server = await start(port);
			const actualPort = server.status().port as number;
			expect(actualPort).toBeGreaterThan(port);
			expect(actualPort).toBeLessThanOrEqual(port + 19);
			await server.stop();
			servers.splice(servers.indexOf(server), 1);
			const replacement = createServer();
			await new Promise<void>((resolve, reject) => {
				replacement.once("error", reject);
				replacement.listen(actualPort, "0.0.0.0", resolve);
			});
			await close(replacement);
		} finally {
			await close(blocker);
		}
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
			request: { id: "req-1", title: "写文件", kind: "path", message: "edit /work/a.ts" },
		});
		expect(JSON.parse(perm?.[1] ?? "").request).not.toHaveProperty("suggestDir");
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

	it("reports an accepted send after a dropped receipt without admitting the same submission again", async () => {
		const messages: string[] = [];
		const server = await start(
			0,
			{
				...backend(),
				prompt: async (_id, text) => {
					messages.push(text);
				},
			},
			{ remoteControl: true },
		);
		const base = `http://127.0.0.1:${server.status().port}`;
		const auth = { Authorization: `Bearer ${token}` };
		const submissionId = "f1b71953f6fd4dcd9092348ff17521c8";
		const send = (text: string) =>
			post(`${base}/api/sessions/session-1/prompt`, { text, submissionId }, auth);
		const responses = await Promise.all([send("only once"), send("only once")]);
		expect(responses.map((r) => r.status)).toEqual([200, 200]);
		const receipt = await request(`${base}/api/submissions/${submissionId}?t=${token}`);
		expect(JSON.parse(receipt.text)).toEqual({ state: "accepted", sessionId: "session-1", queued: false });
		expect((await send("different draft")).status).toBe(409);
		expect(messages).toEqual(["only once"]);
	});

	it("does not load a historical session on read or stop; fences a first send when control is revoked", async () => {
		const baseBackend = backend();
		let resumeCount = 0;
		let sent = 0;
		let entered!: () => void;
		let release!: () => void;
		const opening = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const ready = new Promise<void>((resolve) => {
			release = resolve;
		});
		let config!: LanConfigService;
		const server = await start(
			0,
			{
				...baseBackend,
				verifySessionCatalog: async (refs) =>
					(await baseBackend.verifySessionCatalog(refs)).map((result) =>
						result.meta
							? { ...result, meta: { ...result.meta, sessionFile: "/isolated/session.jsonl" } }
							: result,
					),
				checkSessionWritable: () => "not_found",
				resumeLanPrompt: async (_meta, _text, assertAllowed) => {
					resumeCount++;
					entered();
					await ready;
					await assertAllowed();
					sent++;
					return "started";
				},
			},
			{
				remoteControl: true,
				onConfig: (value) => {
					config = value;
				},
			},
		);
		const base = `http://127.0.0.1:${server.status().port}`;
		const auth = { Authorization: `Bearer ${token}` };
		await request(`${base}/api/sessions/session-1/transcript?t=${token}`);
		expect((await post(`${base}/api/sessions/session-1/abort`, {}, auth)).status).toBe(404);
		expect(resumeCount).toBe(0);
		const sending = post(
			`${base}/api/sessions/session-1/prompt`,
			{ text: "continue", submissionId: "1".repeat(32) },
			auth,
		);
		await Promise.race([opening, sending]);
		expect(resumeCount).toBe(1);
		const changed = sseCollect(`${base}/api/stream?t=${token}`, (text) =>
			text.includes('"remoteControl":false'),
		);
		// Wait for a stream attached to the current server before flipping the switch.
		await new Promise<void>((resolve, reject) => {
			const req = get(`${base}/api/stream?t=${token}`, (res) =>
				res.once("data", () => {
					req.destroy();
					resolve();
				}),
			);
			req.on("error", reject);
		});
		await config.save({ remoteControl: false });
		expect(await changed).toContain("event: control");
		release();
		expect(JSON.parse((await sending).text)).toEqual({ state: "rejected", error: "remote control disabled" });
		expect(sent).toBe(0);
	});

	it("retains an allocated project session across a rejected first send, then accepts that draft only once", async () => {
		const root =
			process.env.PI_CODING_AGENT_DIR ?? join(process.cwd(), ".local/tmp/session-archive-catalog/ticket08");
		await mkdir(root, { recursive: true });
		const cwd = await mkdtemp(join(root, "lan-first-send-"));
		dirs.push(cwd);
		const sessionFile = join(cwd, "awaiting-first-persist.jsonl");
		const meta = { sessionId: "allocated-1", cwd, sessionFile, active: true, createdAt: 1, messageCount: 0 };
		const ordinary = backend();
		let visible = true;
		let revision = 0;
		let changeDuringAdmission = false;
		let created = 0;
		let deliveries = 0;
		const server = await start(
			0,
			{
				...ordinary,
				getLoadedSessions: () => [
					...ordinary.getLoadedSessions(),
					...(created
						? [{ meta, sequence: 0, permissionMode: "default" as const, pendingMessages: [] }]
						: []),
				],
				verifySessionCatalog: async (refs) =>
					await Promise.all(
						refs.map(async (reference) => {
							if (reference.sessionId !== meta.sessionId) {
								const [known] = await ordinary.verifySessionCatalog([reference]);
								return known ?? { reference, status: "missing" as const };
							}
							return reference.sessionFile === sessionFile && deliveries
								? { reference, status: "present" as const, meta }
								: { reference, status: "unknown" as const };
						}),
					),
				firstLanPrompt: async (options, _text, allocated, record, checkTarget, checkAllowed, seed) => {
					expect(options.cwd).toBe(cwd);
					await checkTarget();
					checkAllowed();
					if (!allocated) {
						created++;
						record("allocated-1");
						throw new LanWriteDenied(403, "project trust required");
					}
					if (changeDuringAdmission) revision++;
					checkAllowed();
					await seed(allocated);
					deliveries++;
					return { sessionId: allocated, disposition: "started" };
				},
			},
			{
				remoteControl: true,
				navigation: {
					visibilityRevision: () => revision,
					read: async () => ({
						targets: visible
							? [{ cwd, project: { id: "empty-project", name: "Empty", kind: "project" } }]
							: [],
						pinnedSessions: [],
					}),
				},
			},
		);
		const base = `http://127.0.0.1:${server.status().port}`;
		const auth = { Authorization: `Bearer ${token}` };
		const draftId = "d".repeat(32);
		const send = (submissionId: string, projectId = "empty-project") =>
			post(`${base}/api/projects/${projectId}/prompt`, { draftId, submissionId, text: "first" }, auth);
		const started = "a".repeat(32);
		expect(JSON.parse((await send(started)).text)).toEqual({
			state: "rejected",
			error: "project trust required",
		});
		visible = false;
		expect(JSON.parse((await send(started)).text)).toEqual({ state: "rejected", error: "project not found" });
		visible = true;
		changeDuringAdmission = true;
		expect(JSON.parse((await send(started)).text)).toEqual({
			state: "rejected",
			error: "project selection changed",
		});
		changeDuringAdmission = false;
		const accepted = { state: "accepted", sessionId: "allocated-1", queued: false };
		expect((await Promise.all([send(started), send(started)])).map((r) => JSON.parse(r.text))).toEqual([
			accepted,
			accepted,
		]);
		expect(JSON.parse((await request(`${base}/api/submissions/${started}?t=${token}`)).text)).toEqual(
			accepted,
		);
		expect((await send("b".repeat(32))).status).toBe(400);
		expect((await send("c".repeat(32), "another-project")).status).toBe(400);
		expect([created, deliveries]).toEqual([1, 1]);
		const snapshot = JSON.parse((await request(`${base}/api/snapshot?t=${token}`)).text);
		expect(snapshot.transcripts).toEqual(
			expect.arrayContaining([expect.objectContaining({ sessionId: meta.sessionId })]),
		);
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

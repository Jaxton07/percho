// Opt in: LAN_CHAT_CHROME=/path/to/chrome bash .local/tmp/lan-web-implementation/run-isolated.sh npm run test -w packages/desktop -- ChatView.browser
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";
import { connect } from "../../../../../../scripts/session-rendering-cdp.mjs";
import { LanConfigService } from "../../../../../backend/src/lan/config";
import { LanObserverServer } from "../../../../../backend/src/lan/server";

const chrome = process.env.LAN_CHAT_CHROME;
const thumbnailFixture = {
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGNgrPsPRwzEcQBdMhfh6HhcMAAAAABJRU5ErkJggg==",
};
const message = (text, timestamp, role = "user") => ({
	role,
	text,
	timestamp,
	images: [],
	tools: [],
	thinking: "",
});
const fixtureSession = {
	sessionId: "reading",
	cwd: "/fixture",
	name: "Reading fixture",
	active: true,
	messageCount: 32,
	createdAt: 1,
	modifiedAt: 2,
};

it.runIf(Boolean(chrome))(
	"reads and follows the production LAN page using touch, keyboard, real SSE and a replacement baseline",
	async () => {
		const agent = await realpath(process.env.PI_CODING_AGENT_DIR ?? "/");
		const isolated = dirname(agent);
		const expected = fileURLToPath(
			new URL("../../../../../../.local/tmp/lan-web-implementation/", import.meta.url),
		);
		expect(`${dirname(isolated)}/`).toBe(expected);
		expect(basename(agent)).toBe("agent");
		expect(basename(isolated)).toMatch(/^test\./);
		const dir = await mkdtemp(join(isolated, "lan-chat-"));
		const profile = join(dir, "chrome");
		let browser;
		let cdp;
		let server;
		try {
			await mkdir(profile);
			expect(await realpath(profile)).toBe(profile);
			const session = { ...fixtureSession, sessionFile: join(dir, "reading.jsonl") };
			await writeFile(session.sessionFile, "fixture source", { flag: "wx" });
			let history = Array.from({ length: 32 }, (_, i) =>
				message(
					i === 19
						? `Reading anchor ${"word ".repeat(18)}`
						: `Fixture message ${i} ${i === 8 ? "z".repeat(400) : ""}`,
					100 + i,
				),
			);
			history[0].images = [thumbnailFixture];
			history[31].images = [thumbnailFixture];
			let listener;
			let goal = null;
			const backend = {
				querySessionCatalog: async () => ({
					sessions: [session],
					revision: "fixture",
					complete: true,
					errors: 0,
				}),
				verifySessionCatalog: async (refs) =>
					refs.map((reference) => ({ reference, status: "present", meta: session })),
				getLoadedSessions: () => [{ meta: session }],
				getSessionMessages: async () => history,
				peekSessionMessages: async () => history,
				peekLanSessionHistory: async () => ({ messages: history }),
				getTodos: async () => [],
				readLanSessionGoal: () => ({ goal, canControl: true }),
				checkSessionWritable: () => "ok",
				async setLanSessionGoal(meta, body, assertAllowed) {
					assertAllowed();
					expect(meta.sessionId).toBe(session.sessionId);
					expect(body.goalId).toBe(goal.id);
					await new Promise((resolve) => setTimeout(resolve, 250));
					assertAllowed();
					goal = {
						...goal,
						status: body.action === "pause" ? "paused" : "active",
						runningSince: body.action === "pause" ? undefined : Date.now(),
					};
					listener(session.sessionId, { type: "goal_update", goal });
				},
				getStats: async () => ({ inputTokens: 0, outputTokens: 0, cost: 0 }),
				listActiveSessionRuntime: () => [],
				getPendingPermissionRequests: () => [],
				onEvent(handler) {
					listener = handler;
					return () => {
						listener = undefined;
					};
				},
				onPermissionRequest: () => () => {},
				onPermissionResolved: () => () => {},
			};
			const lease = createServer();
			await new Promise((resolve) => lease.listen(0, "127.0.0.1", resolve));
			const port = lease.address().port;
			await new Promise((resolve) => lease.close(resolve));
			const token = randomBytes(12).toString("base64url");
			const config = new LanConfigService(join(dir, "lan-observer.json"));
			await config.save({ enabled: true, port, token, remoteControl: false });
			const outDir = join(dir, "lan-web");
			await build({
				configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
				build: { outDir },
				logLevel: "warn",
			});
			const pageHtml = await readFile(join(outDir, "index.html"), "utf8");
			server = new LanObserverServer(backend, config, { pageHtml, pingMs: 500 });
			await server.start();
			const origin = `http://127.0.0.1:${server.status().port}`;
			browser = spawn(
				chrome,
				[
					"--headless=new",
					"--enable-automation",
					"--no-first-run",
					"--disable-background-networking",
					"--remote-debugging-port=0",
					`--user-data-dir=${profile}`,
					"about:blank",
				],
				{ stdio: "ignore" },
			);
			await once(browser, "spawn");
			const portFile = () => readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
			await expect.poll(portFile, { timeout: 6000 }).not.toBe("");
			const debuggerPort = Number((await portFile()).split("\n")[0]);
			cdp = await connect(debuggerPort, { timeoutMs: 4000 });
			expect((await cdp.send("Browser.getBrowserCommandLine")).arguments).toContain(
				`--user-data-dir=${profile}`,
			);
			await cdp.send("Page.enable");
			await cdp.send("Runtime.enable");
			const exceptions = [];
			cdp.on("Runtime.exceptionThrown", ({ exceptionDetails }) =>
				exceptions.push(exceptionDetails.exception?.description?.split("\n")[0]),
			);
			await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
				source: `if (location.origin === ${JSON.stringify(origin)}) {
					sessionStorage.setItem("percho-lan-selection", "reading");
					Object.defineProperty(navigator, "language", { value: "zh-CN" });
				}`,
			});
			await cdp.send("Emulation.setEmulatedMedia", {
				features: [{ name: "prefers-color-scheme", value: "light" }],
			});
			await cdp.send("Emulation.setDeviceMetricsOverride", {
				width: 320,
				height: 700,
				deviceScaleFactor: 1,
				mobile: false,
			});
			await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
			await cdp.send("Page.navigate", { url: `${origin}/?t=${encodeURIComponent(token)}` });
			const poll = (expression) => expect.poll(() => cdp.eval(expression), { timeout: 7000 });
			const scroll = `document.querySelector('.chat-scroll')`;
			const bottom = `(() => { const s = ${scroll}; return s ? s.scrollHeight - s.clientHeight - s.scrollTop : -1; })()`;
			try {
				await poll(
					`location.origin === ${JSON.stringify(origin)} && document.querySelectorAll('.m-user').length`,
				).toBe(32);
			} catch (error) {
				throw new Error(`${error.message}\nPage exceptions: ${exceptions.join("; ")}`, { cause: error });
			}
			await poll(bottom).toBeLessThanOrEqual(2);
			const visibleAttachment = `document.querySelectorAll('.lan-user-message')[31]?.querySelector('.lan-image-tile img')`;
			await poll(`${visibleAttachment}?.naturalWidth ?? 0`).toBeGreaterThan(0);
			expect(
				await cdp.eval(`(() => {
				const image = ${visibleAttachment};
				const bubble = image.closest('.lan-user-message').querySelector('.m-user');
				const tile = image.closest('.lan-image-tile').getBoundingClientRect();
				const text = bubble.getBoundingClientRect();
				return image.src.startsWith('blob:') && !bubble.contains(image) && tile.width === 64 &&
					tile.height === 64 && text.top - tile.bottom === 6 && text.right === tile.right &&
					!document.querySelector('.lan-chat-row:first-child .lan-image-tile img');
			})()`),
			).toBe(true);
			expect(await cdp.eval(`${scroll}.scrollTop`)).toBeGreaterThan(0);
			expect(
				await cdp.eval(
					`${scroll}.scrollWidth === ${scroll}.clientWidth && document.documentElement.scrollWidth === 320`,
				),
			).toBe(true);

			const emit = (event) => listener(session.sessionId, event);
			const assistant = { role: "assistant", content: [], timestamp: 200 };
			emit({ type: "agent_start" });
			await poll(`document.querySelector('.lan-meta-label')?.textContent`).toBe("工作中");
			emit({ type: "message_start", message: assistant });
			emit({
				type: "message_update",
				message: assistant,
				assistantMessageEvent: {
					type: "thinking_delta",
					contentIndex: 0,
					delta: "not the visible activity label",
				},
			});
			await poll(`document.querySelector('.lan-meta-label')?.textContent`).toBe("正在思考");
			const call = {
				type: "toolCall",
				id: "read-fixture",
				name: "read",
				arguments: { path: "/fixture/allowed-detail" },
			};
			emit({
				type: "message_update",
				message: assistant,
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 1,
					partial: { content: [{ type: "thinking" }, call] },
				},
			});
			emit({
				type: "message_update",
				message: assistant,
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: 1,
					toolCall: call,
				},
			});
			emit({
				type: "tool_execution_start",
				toolName: "read",
				toolCallId: "read-fixture",
				args: { path: "/fixture/allowed-detail" },
			});
			await poll(`document.querySelector('.lan-meta-label')?.textContent`).toBe("正在查看相关内容");
			const labelBackground = `getComputedStyle(document.querySelector('.lan-meta-label')).backgroundImage`;
			await poll(labelBackground).toContain("linear-gradient");
			await poll(bottom).toBeLessThanOrEqual(2);
			const frame = `document.querySelector('.lan-meta-avatar canvas')?.toDataURL()`;
			const first = await cdp.eval(frame);
			expect(first).toMatch(/^data:image\/png/);
			await poll(frame).not.toBe(first);
			const hidden = (value) =>
				cdp.eval(
					`Object.defineProperty(document, 'hidden', { configurable: true, value: ${value} }); document.dispatchEvent(new Event('visibilitychange'));`,
				);
			await hidden(true);
			const stable = `(async () => { await new Promise(r => setTimeout(r, 80)); const a = ${frame}; await new Promise(r => setTimeout(r, 160)); return a === ${frame}; })()`;
			expect(await cdp.eval(stable)).toBe(true);
			await hidden(false);
			await cdp.send("Emulation.setEmulatedMedia", {
				features: [
					{ name: "prefers-color-scheme", value: "dark" },
					{ name: "prefers-reduced-motion", value: "reduce" },
				],
			});
			await poll(`document.documentElement.dataset.theme`).toBe("dark");
			await poll(labelBackground).toBe("none");
			expect(await cdp.eval(stable)).toBe(true);

			const positions = `Array.from(document.querySelectorAll('.lan-meta-head, .lan-meta-label, .lan-meta-avatar')).flatMap(el => { const r = el.getBoundingClientRect(); return [r.x, r.y]; })`;
			const before = await cdp.eval(positions);
			const [, , activeOrbX] = before;
			const { x, y } = await cdp.eval(
				`(() => { const r = document.querySelector('.lan-meta-head').getBoundingClientRect(); return {x: r.right - 10, y: r.top + 20}; })()`,
			);
			expect(
				await cdp.eval(`Boolean(document.elementFromPoint(${x}, ${y})?.closest('.lan-meta-head'))`),
			).toBe(true);
			await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
			await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
			await poll(`document.querySelector('.lan-meta-head').getAttribute('aria-expanded')`).toBe("true");
			const expanded = await cdp.eval(positions);
			expect(expanded.every((n, i) => Math.abs(n - before[i]) <= 1)).toBe(true);
			expect(await cdp.eval(`getComputedStyle(document.querySelector('.lan-meta-dots')).visibility`)).toBe(
				"hidden",
			);
			expect(await cdp.eval(`document.querySelector('.lan-meta-head').querySelectorAll('svg').length`)).toBe(
				0,
			);
			await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
			await cdp.eval(`document.querySelector('.lan-meta-head').focus({preventScroll:true})`);
			expect(await cdp.eval(`document.activeElement.className`)).toBe("lan-meta-head");
			const space = { key: " ", code: "Space", windowsVirtualKeyCode: 32 };
			await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...space });
			await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...space });
			await poll(`document.querySelector('.lan-meta-head').getAttribute('aria-expanded')`).toBe("false");
			emit({
				type: "tool_execution_end",
				toolName: "read",
				toolCallId: "read-fixture",
				result: { content: [] },
				isError: false,
			});
			const command = {
				type: "toolCall",
				id: "test-fixture",
				name: "bash",
				arguments: { command: "npm test" },
			};
			emit({
				type: "message_update",
				message: assistant,
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 2,
					partial: { content: [{ type: "thinking" }, call, command] },
				},
			});
			emit({
				type: "message_update",
				message: assistant,
				assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, toolCall: command },
			});
			emit({
				type: "tool_execution_start",
				toolName: "bash",
				toolCallId: "test-fixture",
				args: command.arguments,
			});
			await poll(`document.querySelector('.lan-meta-label')?.textContent`).toBe("正在运行项目测试");
			emit({
				type: "tool_execution_end",
				toolName: "bash",
				toolCallId: "test-fixture",
				result: { content: [] },
				isError: false,
			});
			emit({ type: "agent_end", messages: [] });
			await poll(`document.querySelector('.lan-meta-label')?.textContent`).toBe(
				"读取 1 个文件 · 执行 1 条命令",
			);
			expect(await cdp.eval(`Boolean(document.querySelector('.lan-meta-avatar'))`)).toBe(false);
			const { offset, labelX } = await cdp.eval(`(() => {
				const line = document.querySelector('.lan-meta-line').getBoundingClientRect();
				const label = document.querySelector('.lan-meta-label').getBoundingClientRect();
				return { offset: Math.abs(label.left - line.left), labelX: label.left };
			})()`);
			expect(offset).toBeLessThanOrEqual(1);
			expect(Math.abs(labelX - activeOrbX)).toBeLessThanOrEqual(1);

			const anchor = `Array.from(document.querySelectorAll('.m-user')).find(el => el.textContent.startsWith('Reading anchor'))`;
			const anchorTop = `${anchor}.getBoundingClientRect().top`;
			await cdp.send("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				x: 160,
				y: 360,
				deltaX: 0,
				deltaY: -550,
			});
			await poll(`Boolean(document.querySelector('.lan-chat-latest'))`).toBe(true);
			await poll(`${anchorTop} >= 74 && ${anchorTop} < 620`).toBe(true);
			const top = await cdp.eval(anchorTop);
			emit({
				type: "message_start",
				message: { role: "user", content: "Appended over SSE", timestamp: 201 },
			});
			await poll(`document.body.textContent.includes('Appended over SSE')`).toBe(true);
			expect(Math.abs((await cdp.eval(anchorTop)) - top)).toBeLessThanOrEqual(1);
			await server.stop();
			history = [message("Replacement prefix ".repeat(16), 2), ...history, message("Appended over SSE", 201)];
			await server.start();
			expect(server.status().port).toBe(Number(new URL(origin).port));
			await poll(`document.body.textContent.includes('Replacement prefix')`).toBe(true);
			expect(Math.abs((await cdp.eval(anchorTop)) - top)).toBeLessThanOrEqual(1);
			const { point: latest, ...button } = await cdp.eval(`(() => {
				const button = document.querySelector('.lan-chat-latest');
				const r = button.getBoundingClientRect();
				return {
					point: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
					width: r.width, height: r.height, radius: getComputedStyle(button).borderRadius,
					rotation: getComputedStyle(button.querySelector('svg')).transform,
					label: button.getAttribute('aria-label'), text: button.textContent,
				};
			})()`);
			expect(button).toEqual({
				width: 36,
				height: 36,
				radius: "50%",
				rotation: "matrix(-1, 0, 0, -1, 0, 0)",
				label: "回到最新",
				text: "",
			});
			await cdp.send("Input.dispatchMouseEvent", {
				type: "mousePressed",
				button: "left",
				clickCount: 1,
				...latest,
			});
			await cdp.send("Input.dispatchMouseEvent", {
				type: "mouseReleased",
				button: "left",
				clickCount: 1,
				...latest,
			});
			await poll(bottom).toBeLessThanOrEqual(2);
			emit({ type: "message_start", message: { role: "user", content: "Following again", timestamp: 202 } });
			await poll(`document.body.textContent.includes('Following again')`).toBe(true);
			await poll(bottom).toBeLessThanOrEqual(2);
			history.push({ ...message("", 203), images: [thumbnailFixture] });
			emit({
				type: "message_start",
				message: { role: "user", content: [{ type: "image", ...thumbnailFixture }], timestamp: 203 },
			});
			const liveAttachment = `document.querySelector('.lan-chat-row:last-child .lan-user-message')`;
			await poll(`${liveAttachment}?.querySelector('img')?.naturalWidth ?? 0`).toBeGreaterThan(0);
			expect(await cdp.eval(`${liveAttachment}.querySelector('.m-user') === null`)).toBe(true);
			await poll(bottom).toBeLessThanOrEqual(2);

			const todos = Array.from({ length: 18 }, (_, i) => ({
				content: `Fixture task ${i + 1}`,
				status: i === 0 ? "completed" : i === 1 ? "in_progress" : "pending",
			}));
			const publishTodos = (list) =>
				emit({
					type: "tool_execution_end",
					toolName: "todo",
					toolCallId: "todo-fixture",
					result: { content: [], details: { todos: list } },
					isError: false,
				});
			publishTodos(todos);
			const todo = `Array.from(document.querySelectorAll('button[aria-expanded]')).find(button => button.textContent.includes('任务清单'))`;
			await poll(`(${todo})?.textContent`).toMatch(/1\s*\/\s*18/);
			const point = await cdp.eval(
				`(() => { const r = (${todo}).getBoundingClientRect(); return {x: r.x + r.width/2, y: r.y + r.height/2}; })()`,
			);
			const chatPosition = await cdp.eval(`${scroll}.scrollTop`);
			await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
			await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
			await poll(`(${todo})?.getAttribute('aria-expanded')`).toBe("true");
			const taskList = `document.getElementById((${todo}).getAttribute('aria-controls')).querySelector('ul')`;
			await poll(`${taskList}.scrollHeight > ${taskList}.clientHeight && ${taskList}.clientHeight > 0`).toBe(
				true,
			);
			const listPoint = await cdp.eval(
				`(() => { const r = ${taskList}.getBoundingClientRect(); return {x: r.x + r.width/2, y: r.y + r.height/2}; })()`,
			);
			await cdp.send("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				...listPoint,
				deltaX: 0,
				deltaY: 400,
			});
			await poll(`${taskList}.scrollTop`).toBeGreaterThan(0);
			expect(await cdp.eval(`${scroll}.scrollTop`)).toBeCloseTo(chatPosition, 0);
			publishTodos(todos.map((todo, i) => (i === 1 ? { ...todo, status: "completed" } : todo)));
			await poll(`(${todo})?.textContent`).toMatch(/2\s*\/\s*18/);
			expect(await cdp.eval(`(${todo}).getAttribute('aria-expanded')`)).toBe("true");

			goal = {
				id: "fixture-goal",
				text: "Validate mobile reading",
				status: "active",
				phase: "working",
				elapsedMs: 32_000,
				runningSince: Date.now(),
			};
			emit({ type: "goal_update", goal });
			const goalToggle = `document.querySelector('button[aria-label="展开目标"]')`;
			const pause = `document.querySelector('button[aria-label="暂停目标"]')`;
			const resume = `document.querySelector('button[aria-label="继续目标"]')`;
			const tap = async (element) => {
				const point = await cdp.eval(
					`(() => {const r = ${element}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };})()`,
				);
				await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
				await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
			};
			await poll(`Boolean(${goalToggle})`).toBe(true);
			expect(await cdp.eval(`Boolean(${pause})`)).toBe(false);
			await tap(goalToggle);
			await poll(`document.querySelector('section[aria-label="会话目标"] p')?.textContent`).toBe(
				"Validate mobile reading",
			);
			expect(
				await cdp.eval(
					`(${todo}).getBoundingClientRect().top > document.querySelector('section[aria-label="会话目标"]').getBoundingClientRect().bottom`,
				),
			).toBe(true);
			await config.save({ remoteControl: true });
			await poll(`Boolean(${pause})`).toBe(true);
			await tap(pause);
			await poll(`(${pause})?.disabled`).toBe(true);
			await poll(`Boolean(${resume} && !${resume}.disabled)`).toBe(true);
			const time = `document.querySelector('section[aria-label="会话目标"] time').dateTime`;
			const pausedTime = await cdp.eval(time);
			await new Promise((resolve) => setTimeout(resolve, 1050));
			expect(await cdp.eval(time)).toBe(pausedTime);
			await tap(resume);
			await poll(`Boolean(${pause} && !${pause}.disabled)`).toBe(true);
			await poll(time).not.toBe(pausedTime);
			await cdp.send("Emulation.setDeviceMetricsOverride", {
				width: 320,
				height: 400,
				deviceScaleFactor: 1,
				mobile: false,
			});
			await cdp.send("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				x: 24,
				y: 230,
				deltaX: 0,
				deltaY: -240,
			});
			await poll(`(() => {
				const latest = document.querySelector('.lan-chat-latest');
				if (!latest) return false;
				const { x, y, width, height } = latest.getBoundingClientRect();
				return latest.contains(document.elementFromPoint(x + width / 2, y + height / 2));
			})()`).toBe(true);
			goal = { ...goal, status: "completed", runningSince: undefined };
			emit({ type: "goal_update", goal });
			await poll(`document.querySelector('section[aria-label="会话目标"]') === null`).toBe(true);
			await cdp.send("Emulation.setDeviceMetricsOverride", {
				width: 1024,
				height: 768,
				deviceScaleFactor: 1,
				mobile: false,
			});
			await poll(`document.querySelector('.chat-content').getBoundingClientRect().width`).toBe(760);
			expect(
				await cdp.eval(`document.querySelector('.chat-content').getBoundingClientRect().left`),
			).toBeCloseTo(132);
		} finally {
			await cdp?.closeAndWait();
			if (browser && browser.exitCode === null && browser.signalCode === null && browser.pid) {
				const exited = once(browser, "exit");
				browser.kill();
				await exited;
			}
			await server?.stop();
			await rm(dir, { recursive: true, force: true });
		}
	},
	45000,
);

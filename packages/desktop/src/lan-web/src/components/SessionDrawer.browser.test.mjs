// Opt in: LAN_DRAWER_CHROME=/path/to/chrome with PI_CODING_AGENT_DIR=.local/tmp/lan-session-drawer/test.*/agent (absolute).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";
import { connect } from "../../../../../../scripts/session-rendering-cdp.mjs";

const chrome = process.env.LAN_DRAWER_CHROME;
const repo = new URL("../../../../../../", import.meta.url);
const short = "One row project";
const long = "Paged project";
const selectedName = "Selected fixture";
const rowName = (i) => `Story ${String(i).padStart(2, "0")}`;

it.runIf(Boolean(chrome))(
	"supports real LAN touch drawer gestures, focus, and accessible project disclosure motion",
	async () => {
		const agent = await realpath(process.env.PI_CODING_AGENT_DIR ?? "/");
		const instance = dirname(agent);
		expect(dirname(instance)).toBe(await realpath(new URL(".local/tmp/lan-session-drawer/", repo)));
		expect(basename(instance)).toMatch(/^test\./);
		expect(basename(agent)).toBe("agent");
		const { getAgentDir, getSessionsDir } = await import(
			/* @vite-ignore */ new URL("node_modules/@earendil-works/pi-coding-agent/dist/config.js", repo).href
		);
		expect(await realpath(getAgentDir())).toBe(agent);
		expect(getSessionsDir()).toBe(join(agent, "sessions"));
		const { LanConfigService } = await import("../../../../../backend/src/lan/config");
		const { LanObserverServer } = await import("../../../../../backend/src/lan/server");
		const dir = await mkdtemp(join(instance, "browser-"));
		const profile = join(dir, "chrome");
		let browser;
		let cdp;
		let server;
		try {
			const single = join(dir, "short");
			const paged = join(dir, "long");
			await Promise.all([mkdir(single), mkdir(paged), mkdir(profile)]);
			expect(await realpath(profile)).toBe(profile);
			const session = (sessionId, name, cwd) => ({
				sessionId,
				name,
				cwd,
				active: true,
				messageCount: 28,
				createdAt: 1,
				modifiedAt: 2,
			});
			const initial = session("reading", selectedName, single);
			const rows = Array.from({ length: 22 }, (_, i) => session(`story-${i}`, rowName(i), paged));
			const all = [initial, ...rows];
			const messages = Array.from({ length: 28 }, (_, i) => ({
				role: "user",
				text: `Fixture message ${i}`,
				timestamp: 100 + i,
				images: [],
				tools: [],
				thinking: "",
			}));
			let listener;
			const backend = {
				querySessionCatalog: async ({ cwd, limit, cursor }) => {
					const candidates = cwd ? all.filter((item) => item.cwd === cwd) : all;
					const offset = Number(cursor ?? 0);
					return {
						sessions: candidates.slice(offset, offset + limit),
						nextCursor: offset + limit < candidates.length ? String(offset + limit) : undefined,
						revision: "fixture",
						complete: true,
						errors: 0,
					};
				},
				verifySessionCatalog: async (refs) =>
					refs.map((reference) => ({
						reference,
						status: "present",
						meta: all.find(({ sessionId }) => sessionId === reference.sessionId),
					})),
				getLoadedSessions: () => all.map((meta) => ({ meta })),
				getSessionMessages: async () => messages,
				peekSessionMessages: async () => messages,
				getTodos: async () => [],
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
			const { port } = lease.address();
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
			server = new LanObserverServer(backend, config, {
				pageHtml,
				pingMs: 500,
				navigation: {
					read: async () => ({
						targets: [
							{ project: { id: "single", kind: "project", name: short }, cwd: single },
							{ project: { id: "paged", kind: "project", name: long }, cwd: paged },
						],
						pinnedSessions: [],
					}),
				},
			});
			await server.start();
			const origin = `http://127.0.0.1:${server.status().port}`;
			browser = spawn(
				chrome,
				[
					"--headless=new",
					"--window-size=800,900",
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
			cdp = await connect(Number((await portFile()).split("\n")[0]), { timeoutMs: 4000 });
			const send = (method, params) => cdp.send(method, params);
			expect((await send("Browser.getBrowserCommandLine")).arguments).toContain(`--user-data-dir=${profile}`);
			await send("Page.enable");
			await send("Page.addScriptToEvaluateOnNewDocument", {
				source: `if (location.origin === ${JSON.stringify(origin)}) {
					sessionStorage.setItem("percho-lan-selection", "reading");
					Object.defineProperty(navigator, "language", { value: "en-US" });
				}`,
			});
			await send("Emulation.setDeviceMetricsOverride", {
				width: 390,
				height: 700,
				deviceScaleFactor: 1,
				mobile: true,
			});
			await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
			const motion = (value) =>
				send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });
			await motion("no-preference");
			await send("Page.navigate", { url: `${origin}/?t=${encodeURIComponent(token)}` });
			const evaluate = (expression) => cdp.eval(expression);
			const poll = (expression) => expect.poll(() => evaluate(expression), { timeout: 4000 });
			const byText = (text) =>
				`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === ${JSON.stringify(text)})`;
			const folder = (text) => `(${byText(text)})`;
			const group = (text) => `document.getElementById(${folder(text)}?.getAttribute('aria-controls'))`;
			const drawer = `document.querySelector('dialog#lan-session-menu')`;
			const menu = `document.querySelector('[aria-controls="lan-session-menu"]')`;
			const main = `document.querySelector('main')`;
			const scroll = `document.querySelector('.chat-scroll')`;
			const right = `${drawer}.getBoundingClientRect().right`;
			const opacity = `+getComputedStyle(${drawer}, '::backdrop').opacity`;
			const focused = `document.activeElement`;
			const title = `document.getElementById(${drawer}.getAttribute('aria-labelledby'))`;
			const touch = (type, ...points) =>
				send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
			const point = (element) =>
				evaluate(
					`(() => { const r = ${element}.getBoundingClientRect(); return [r.x + Math.min(60, r.width / 2), r.y + r.height / 2]; })()`,
				);
			const tap = async (element) => {
				const [x, y] = await point(element);
				expect(await evaluate(`${element}.contains(document.elementFromPoint(${x}, ${y}))`)).toBe(true);
				await touch("touchStart", [x, y]);
				await touch("touchEnd");
			};
			const key = async (code, key, windowsVirtualKeyCode) => {
				const event = { code, key, windowsVirtualKeyCode };
				await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...event });
				await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
			};
			await send("Emulation.setFocusEmulationEnabled", { enabled: true });
			await poll(`${scroll}?.querySelectorAll('.m-user').length`).toBe(28);
			const width = await evaluate(`${main}.clientWidth`);
			const beforeScroll = await evaluate(`${scroll}.scrollTop`);
			await touch("touchStart", [12, 290]);
			await touch("touchMove", [13, 380]);
			await touch("touchMove", [13, 450]);
			await touch("touchEnd");
			await poll(`${scroll}.scrollTop`).toBeLessThan(beforeScroll);
			expect(await evaluate(`${drawer}.open`)).toBe(false);
			await touch("touchStart", [130, 290]);
			await touch("touchMove", [265, 291]);
			await touch("touchEnd");
			expect(await evaluate(`${drawer}.open`)).toBe(false);

			await touch("touchStart", [12, 290]);
			await touch("touchMove", [52, 292]);
			await poll(right).toBeCloseTo(40, 0);
			await poll(opacity).toBeCloseTo(40 / 320);
			await touch("touchEnd");
			await poll(`${drawer}.open`).toBe(false);
			await touch("touchStart", [12, 290]);
			await touch("touchMove", [132, 291]);
			await poll(right).toBeCloseTo(120, 0);
			await touch("touchCancel");
			await poll(`${drawer}.open`).toBe(false);
			await touch("touchStart", [12, 290]);
			await touch("touchMove", [112, 291]);
			await touch("touchStart", [112, 291], [170, 325]);
			await touch("touchEnd");
			await poll(`${drawer}.open`).toBe(false);

			// The left edge is usable even in the top rail, above the message viewport.
			await touch("touchStart", [12, 10]);
			await touch("touchMove", [17, 10]);
			await touch("touchMove", [22, 11]);
			await touch("touchMove", [73, 11]);
			await poll(right).toBeCloseTo(61, 0);
			await touch("touchMove", [128, 11]);
			await poll(right).toBeCloseTo(116, 0);
			await poll(opacity).toBeCloseTo(116 / 320);
			await touch("touchEnd");
			await poll(right).toBeCloseTo(320, 0);
			await poll(`${focused} === ${title}`).toBe(true);
			expect(await evaluate(`${main}.clientWidth`)).toBe(width);
			expect(await evaluate(`(${menu}.focus(), ${focused} !== ${menu})`)).toBe(true);

			const selected = byText(selectedName);
			await poll(`${selected}?.getAttribute('aria-current')`).toBe("page");
			const [x, y] = await point(selected);
			await touch("touchStart", [x, y]);
			await touch("touchMove", [x - 27, y]);
			await poll(right).toBeCloseTo(293, 0);
			await touch("touchEnd");
			await poll(right).toBeCloseTo(320, 0);
			await touch("touchStart", [240, y]);
			await touch("touchMove", [115, y]);
			await poll(right).toBeCloseTo(195, 0);
			await poll(opacity).toBeCloseTo(195 / 320);
			await touch("touchCancel");
			await poll(right).toBeCloseTo(320, 0);
			await touch("touchStart", [240, y]);
			await touch("touchMove", [115, y]);
			await touch("touchEnd");
			await poll(`${drawer}.open`).toBe(false);
			await poll(`${focused} === ${menu}`).toBe(true);

			await tap(menu);
			await poll(right).toBeCloseTo(320, 0);
			await poll(`${selected}?.getAttribute('aria-current')`).toBe("page");
			const hasAccessibleButton = async (name) =>
				(await send("Accessibility.getFullAXTree")).nodes.some(
					(node) => !node.ignored && node.role?.value === "button" && node.name?.value === name,
				);
			expect(await hasAccessibleButton(selectedName)).toBe(true);
			// Capture actual intermediate frames without relying on an arbitrary sleep.
			const sample = (project) =>
				evaluate(`{ const el = ${group(project)}; const samples = window.framesSeen = []; const frame = () => {
					samples.push([el.getBoundingClientRect().height, +getComputedStyle(el).opacity]);
					if (el.isConnected && samples === window.framesSeen && samples.length < 30) requestAnimationFrame(frame);
				}; requestAnimationFrame(frame); }`);
			const interpolated = (height) =>
				`window.framesSeen.some(([h, o]) => h > 0 && h < ${height} && o > 0 && o < 1)`;
			await sample(short);
			await tap(folder(short));
			await poll(`${folder(short)}.getAttribute('aria-expanded')`).toBe("false");
			expect(await evaluate(`(${selected}.focus(), ${focused} !== ${selected})`)).toBe(true);
			expect(await hasAccessibleButton(selectedName)).toBe(false);
			await poll(`${group(short)}.clientHeight`).toBe(0);
			expect(await evaluate(interpolated(44))).toBe(true);
			await evaluate(`${folder(short)}.focus()`);
			await sample(short);
			await key("Space", " ", 32);
			listener(initial.sessionId, { type: "agent_start" });
			await poll(`Boolean(${selected}?.querySelector('[role="img"]'))`).toBe(true);
			await poll(`${group(short)}.clientHeight`).toBe(44);
			expect(await evaluate(interpolated(44))).toBe(true);
			expect(await evaluate(`${focused} === ${folder(short)}`)).toBe(true);

			await sample(long);
			await tap(folder(long));
			await poll(`${group(long)}.querySelectorAll('[data-lan-session-select]').length`).toBe(20);
			await poll(`${group(long)}.clientHeight`).toBe(21 * 44);
			expect(await evaluate(interpolated(21 * 44))).toBe(true);
			const drawerScroll = `${group(long)}.closest('.session-drawer-body')`;
			await touch("touchStart", [180, 350]);
			await touch("touchMove", [182, 280]);
			await touch("touchMove", [182, 210]);
			await touch("touchEnd");
			await poll(`${drawerScroll}.scrollTop`).toBeGreaterThan(0);
			expect(await evaluate(`${drawer}.open`)).toBe(true);
			const more = `${group(long)}.querySelector('button:not([data-lan-session-select])')`;
			await evaluate(`${more}.focus()`);
			await key("Space", " ", 32);
			await poll(`${group(long)}.querySelectorAll('[data-lan-session-select]').length`).toBe(22);
			await key("Escape", "Escape", 27);
			await poll(`${drawer}.open`).toBe(false);
			await poll(`${focused} === ${menu}`).toBe(true);
			await tap(menu);
			await poll(right).toBeCloseTo(320, 0);
			await poll(`${group(long)}?.querySelectorAll('[data-lan-session-select]').length`).toBe(22);
			expect(await evaluate(`${folder(short)}.getAttribute('aria-expanded')`)).toBe("true");
			expect(await evaluate(`${selected}.getAttribute('aria-current')`)).toBe("page");
			await evaluate(`${folder(long)}.scrollIntoView({block:'nearest'})`);
			await sample(long);
			await tap(folder(long));
			await poll(`${group(long)}.clientHeight`).toBe(0);
			expect(await evaluate(interpolated(22 * 44))).toBe(true);
			await motion("reduce");
			await poll(`matchMedia('(prefers-reduced-motion: reduce)').matches`).toBe(true);
			await evaluate(`${folder(long)}.focus()`);
			await key("Space", " ", 32);
			await poll(
				`${group(long)}.clientHeight === 22 * 44 && ${group(long)}.getAnimations().length === 0`,
			).toBe(true);
			await key("Space", " ", 32);
			await poll(`${group(long)}.clientHeight === 0 && ${group(long)}.getAnimations().length === 0`).toBe(
				true,
			);
			await touch("touchStart", [370, 250]);
			await touch("touchEnd");
			await poll(`${drawer}.open`).toBe(false);
			await poll(`${focused} === ${menu}`).toBe(true);
			await tap(menu);
			await poll(`${right} === 320 && ${drawer}.getAnimations().length === 0`).toBe(true);
			await evaluate(`${folder(long)}.focus()`);
			await key("Space", " ", 32);
			await poll(`${group(long)}?.clientHeight`).toBe(22 * 44);
			const next = byText(rowName(0));
			await evaluate(`${next}.scrollIntoView({block:'nearest'})`);
			await tap(next);
			await poll(`${drawer}.open`).toBe(false);
			await poll(
				`${focused} === ${main} && ${main}.getAttribute('aria-label') === ${JSON.stringify(rowName(0))}`,
			).toBe(true);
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

// Run with PERCHO_LAN_CHROME=/absolute/path/to/chrome npm run test:lan-browser.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { emptyTranscript } from "@percho/shared";
import { build } from "vite";
import { expect, it } from "vitest";
import {
	connectLanPage,
	isolatedBrowserRun,
	isolatedChromeFlags,
	navigateLanPage,
} from "../../../../../../scripts/ci/lan-browser.mjs";

const chrome = process.env.PERCHO_LAN_CHROME;
const scroll = "document.querySelector('.chat-scroll')";
const bottomGap = `${scroll}.scrollHeight - ${scroll}.clientHeight - ${scroll}.scrollTop`;
const measure = `(() => {
	const rect = selector => document.querySelector(selector)?.getBoundingClientRect();
	const parent = document.querySelector('.lan-inspection-parent');
	return { bottom: rect('.chat-scroll')?.bottom, dock: rect('.lan-composer-dock')?.top,
		bar: rect('.composer-bar')?.top, height: parseFloat(getComputedStyle(parent).getPropertyValue('--lan-dock-height')),
		approval: rect('.perm-btns')?.bottom, latest: rect('.lan-chat-latest')?.bottom };
})()`;

it.runIf(Boolean(chrome))(
	"floats above the real LAN scroller and preserves follow intent as the dock, viewport and baseline change",
	async () => {
		const run = await isolatedBrowserRun();
		const dir = await mkdtemp(join(run, "floating-composer-"));
		const profile = join(dir, "chrome");
		await mkdir(profile);
		expect(await realpath(profile)).toBe(profile);
		const outDir = join(dir, "lan-web");
		await build({
			configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
			build: { outDir },
			logLevel: "warn",
		});
		const page = await readFile(join(outDir, "index.html"), "utf8");
		const session = { sessionId: "dock", name: "Dock fixture", cwd: run, active: true, modifiedAt: 1 };
		const request = {
			id: "approval",
			sessionId: "dock",
			title: "Fixture approval",
			message: "Fixture",
			kind: "other",
		};
		const row = (i, text = `Fixture message ${i}`) => ({
			id: `row-${i}`,
			kind: "user",
			text,
			timestamp: i,
			images: [],
		});
		const messages = Array.from({ length: 45 }, (_, i) => row(i));
		const baseline = {
			serverTime: 1,
			list: [session],
			views: [
				{
					...session,
					agentActive: false,
					todos: [],
					stats: { inputTokens: 1234, outputTokens: 765, cost: 0 },
				},
			],
			transcripts: [{ sessionId: "dock", state: { ...emptyTranscript(), messages }, truncated: false }],
			pendingPermissions: [request],
			remoteControl: true,
			snapshotSeq: 1,
		};
		const writes = [];
		const history = {
			sessionId: session.sessionId,
			state: { ...emptyTranscript(), messages },
			truncated: false,
		};
		let historyReads = 0;
		let historyExists = true;
		let stream;
		let connectionGate;
		let resumeConnection;
		const emit = (event, data) => stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		const server = createServer(async (req, res) => {
			const path = new URL(req.url, "http://localhost").pathname;
			const json = (value) =>
				res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
			if (path === "/") res.writeHead(200, { "Content-Type": "text/html" }).end(page);
			else if (path === "/api/snapshot") json(baseline);
			else if (path === `/api/sessions/${session.sessionId}/transcript`) {
				historyReads++;
				if (historyExists) json(history);
				else res.writeHead(404).end();
			} else if (path === "/api/stream") {
				await connectionGate;
				if (res.destroyed) return;
				stream = res;
				res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
				res.write("retry: 100\n\n");
			} else if (req.method === "POST") {
				let data = "";
				for await (const chunk of req) data += chunk;
				writes.push({ path, body: JSON.parse(data) });
				json(
					path.endsWith("/prompt") ? { state: "accepted", sessionId: "dock", queued: true } : { ok: true },
				);
			} else res.writeHead(404).end();
		});
		let browser;
		let cdp;
		try {
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const origin = `http://127.0.0.1:${server.address().port}`;
			browser = spawn(
				chrome,
				[...isolatedChromeFlags, "--window-size=800,900", `--user-data-dir=${profile}`, "about:blank"],
				{ stdio: "ignore" },
			);
			await once(browser, "spawn");
			const portFile = () => readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
			await expect.poll(portFile, { timeout: 6000 }).not.toBe("");
			cdp = await connectLanPage(Number((await portFile()).split("\n")[0]));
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
				source: `if (location.origin === ${JSON.stringify(origin)}) sessionStorage.setItem('percho-lan-selection', 'dock')`,
			});
			await cdp.send("Emulation.setEmulatedMedia", {
				features: [{ name: "prefers-reduced-motion", value: "reduce" }],
			});
			await cdp.send("Emulation.setDeviceMetricsOverride", {
				width: 320,
				height: 700,
				deviceScaleFactor: 1,
				mobile: true,
			});
			await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
			await navigateLanPage(cdp, origin, "fixture");
			const poll = (expression) => expect.poll(() => cdp.eval(expression), { timeout: 6000 });
			try {
				await poll(`document.querySelectorAll('.m-user').length`).toBe(45);
			} catch (error) {
				throw new Error(`${error.message}\nPage exceptions: ${exceptions.join("; ")}`, { cause: error });
			}
			await poll(`document.querySelectorAll('.perm-btns button').length`).toBe(2);
			const atBottom = async () => {
				await poll(bottomGap).toBeLessThanOrEqual(2);
				await poll(`${measure}.approval < ${measure}.dock`).toBe(true);
				const m = await cdp.eval(measure);
				expect(m.bottom - m.dock).toBeCloseTo(m.height, 0);
				return m;
			};
			// The scroll container goes edge to edge, including behind the two floating navigation buttons.
			await poll(`${scroll}.getBoundingClientRect().top`).toBe(0);
			await poll(`${scroll}.getBoundingClientRect().bottom`).toBe(700);
			expect(await cdp.eval(`getComputedStyle(${scroll}).overscrollBehaviorY`)).toBe("none");
			expect(await cdp.eval(`getComputedStyle(document.documentElement).overscrollBehaviorY`)).toBe("none");
			expect(await cdp.eval(`document.querySelector('.usage-line') === null`)).toBe(true);
			const edgeSwipe = (yDistance) =>
				cdp.send("Input.synthesizeScrollGesture", {
					x: 148,
					y: 350,
					yDistance,
					speed: 540,
					gestureSourceType: "touch",
					preventFling: true,
				});
			await atBottom();
			await edgeSwipe(-100);
			expect(await cdp.eval(bottomGap)).toBeLessThanOrEqual(2);
			await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 30 } });
			const nav = "[...document.querySelectorAll('.mobile-menu')]";
			await poll(`${nav}[0].getBoundingClientRect().top`).toBe(44);
			await cdp.eval(`${scroll}.scrollTop = 0`);
			await edgeSwipe(100);
			await poll(`${scroll}.scrollTop`).toBe(0);
			expect(await cdp.eval(`window.scrollY`)).toBe(0);
			const first = "document.querySelector('.m-user')";
			expect(
				await cdp.eval(`(() => {
					const buttons = ${nav};
					const bubble = ${first};
					const hit = (el) => {
						const r = el.getBoundingClientRect();
						return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
					};
					return buttons.length === 2 && buttons.every(button =>
						hit(button) && button.getBoundingClientRect().bottom < bubble.getBoundingClientRect().top
					) && hit(bubble);
				})()`),
			).toBe(true);
			await cdp.eval(`${scroll}.scrollTop = 85`);
			// Between the two buttons, a message is hittable above the original scrollport boundary.
			await poll(`${first}.contains(document.elementFromPoint(215, 52))`).toBe(true);
			await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 0 } });
			await cdp.eval(`${scroll}.scrollTop = ${scroll}.scrollHeight`);
			const single = await atBottom();
			await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 28 } });
			await poll(`${measure}.height`).toBe(single.height + 18); // 28px inset replaces the normal 10px gap.
			await atBottom();
			await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 0 } });
			await poll(`${measure}.height`).toBe(single.height);
			const input = "document.querySelector('.composer-input')";
			const text = "中文草稿\n第二行\n第三行\n第四行\n第五行";
			await cdp.eval(`${input}.focus({ preventScroll: true })`);
			await cdp.send("Input.insertText", { text });
			await poll(`${input}.value`).toBe(text);
			await poll(`${measure}.height`).toBeGreaterThan(single.height);
			const multi = await atBottom();
			await cdp.eval(`document.activeElement.blur()`);
			// Hit and touch-scroll the gutter beside the capsule, at a y covered by its bounding box.
			const touchY = Math.round(multi.bar + 10);
			await poll(`Boolean(document.elementFromPoint(6, ${touchY})?.closest('.chat-scroll'))`).toBe(true);
			const touch = (type, x, y) =>
				cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
			// Move the finger directly on the gutter, not via the platform's synthetic gesture source.
			await touch("touchStart", 6, touchY);
			await touch("touchMove", 6, touchY + 30);
			await touch("touchMove", 6, touchY + 60);
			await poll(bottomGap).toBeGreaterThan(10);
			// Hold still before lifting so a fling cannot compete with the next wheel gesture.
			await cdp.eval(`new Promise(resolve => setTimeout(resolve, 160))`);
			await touch("touchEnd");
			await poll(bottomGap).toBeGreaterThan(10);
			await cdp.send("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				x: 150,
				y: 310,
				deltaX: 0,
				deltaY: -640,
			});
			await poll(bottomGap).toBeGreaterThan(600);
			const anchor = `(() => [...document.querySelectorAll('.m-user')].find(e => e.getBoundingClientRect().top > 100 && e.getBoundingClientRect().top < 190)?.textContent)()`;
			await poll(anchor).toMatch(/Fixture message/);
			const mark = await cdp.eval(anchor);
			const anchorTop = `[...document.querySelectorAll('.m-user')].find(e => e.textContent === ${JSON.stringify(mark)}).getBoundingClientRect().top`;
			const anchorY = await cdp.eval(anchorTop);
			// Model the visual viewport reduction and its scroll offset independently of the layout viewport.
			await cdp.eval(
				`Object.defineProperties(visualViewport, { height: { configurable: true, value: 420 }, offsetTop: { configurable: true, value: 24 } }); visualViewport.dispatchEvent(new Event('resize'));`,
			);
			await poll(`${measure}.bottom`).toBe(444);
			await poll(`Math.abs(${anchorTop} - ${anchorY + 24})`).toBeLessThanOrEqual(1);
			await cdp.eval(
				`delete visualViewport.height; delete visualViewport.offsetTop; visualViewport.dispatchEvent(new Event('scroll'));`,
			);
			await poll(`Math.abs(${anchorTop} - ${anchorY})`).toBeLessThanOrEqual(1);
			// A reconnect both changes the dock's notices and inserts a row above the reading anchor.
			connectionGate = new Promise((resolve) => {
				resumeConnection = resolve;
			});
			stream.end();
			await poll(`${measure}.height`).toBeGreaterThan(multi.height);
			expect(Math.abs((await cdp.eval(anchorTop)) - anchorY)).toBeLessThanOrEqual(1);
			messages.unshift(row(-1, "Replacement prefix"));
			resumeConnection();
			await poll(`document.body.textContent.includes('Replacement prefix')`).toBe(true);
			await poll(`${measure}.height`).toBeCloseTo(multi.height, 0);
			await poll(`Math.abs(${anchorTop} - ${anchorY})`).toBeLessThanOrEqual(1);
			emit("event", {
				seq: 2,
				sessionId: "dock",
				event: { type: "message_start", message: { role: "user", content: "SSE append", timestamp: 50 } },
			});
			await poll(`document.body.textContent.includes('SSE append')`).toBe(true);
			expect(Math.abs((await cdp.eval(anchorTop)) - anchorY)).toBeLessThanOrEqual(1);
			const tap = async (selector) => {
				const { x, y, hit } = await cdp.eval(`(() => {
					const el = document.querySelector(${JSON.stringify(selector)}), r = el.getBoundingClientRect();
					const x = r.x + r.width / 2, y = r.y + r.height / 2;
					return { x, y, hit: el.contains(document.elementFromPoint(x, y)) };
				})()`);
				expect(hit).toBe(true);
				await touch("touchStart", x, y);
				await touch("touchEnd");
			};
			const reading = await cdp.eval(measure);
			expect(reading.latest).toBeLessThan(reading.dock);
			await tap(".lan-chat-latest");
			await atBottom();
			await tap(".perm-btns .primary");
			await expect
				.poll(() => writes)
				.toMatchObject([{ path: "/api/permissions/approval/respond", body: { answer: "allowOnce" } }]);
			await cdp.eval(
				`${input}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));`,
			);
			expect(await cdp.eval(`${input}.value`)).toBe(text);
			expect(writes).toHaveLength(1);
			await tap(".composer-bar .send");
			await poll(`Boolean(document.querySelector('.queue-hint'))`).toBe(true);
			await expect
				.poll(() => writes)
				.toMatchObject([{}, { path: "/api/sessions/dock/prompt", body: { text } }]);
			await atBottom();
			emit("view", { seq: 3, sessionId: "dock", view: { ...baseline.views[0], agentActive: true } });
			await poll(`document.querySelector('.composer-bar .send').ariaLabel`).toMatch(/Stop|停止/);
			await tap(".composer-bar .send");
			await expect.poll(() => writes.at(-1)?.path).toBe("/api/sessions/dock/abort");
			emit("list", { seq: 4, list: [{ ...session, readOnly: true }] });
			await poll(`Boolean(document.querySelector('.composer-readonly')) && !${input}`).toBe(true);
			await atBottom();
			emit("control", { seq: 5, remoteControl: false });
			await poll(`Boolean(${input})`).toBe(false);
			await poll(`${measure}.height`).toBe(0);
			await poll(bottomGap).toBeLessThanOrEqual(2);

			// Unloading switches to HTTP history. A later list change must reverify rather than keep
			// rendering a transcript whose authoritative endpoint now says it no longer exists.
			emit("view", { seq: 6, sessionId: session.sessionId, view: baseline.views[0], unloaded: true });
			await expect.poll(() => historyReads).toBe(1);
			expect(await cdp.eval(`document.body.textContent.includes('Replacement prefix')`)).toBe(true);
			historyExists = false;
			emit("list", { seq: 7, list: [] });
			await expect.poll(() => historyReads).toBeGreaterThan(1);
			await poll(`document.body.textContent.includes('Replacement prefix')`).toBe(false);
		} finally {
			await cdp?.closeAndWait();
			if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
				const exited = once(browser, "exit");
				browser.kill();
				await exited;
			}
			resumeConnection?.();
			stream?.end();
			server.closeAllConnections();
			if (server.listening) await new Promise((resolve) => server.close(resolve));
		}
	},
	60000,
);

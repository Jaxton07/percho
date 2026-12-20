// Opt-in, with a dedicated Chromium profile and a production LAN bundle:
// LAN_SUBAGENT_CHROME=/path/to/chrome LAN_SUBAGENT_HTML=/path/to/index.html bash .local/tmp/lan-web-implementation/run-isolated.sh npm run test -w packages/backend -- test/lan-subagents.browser.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { Server } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { expect, it } from "vitest";
import { privateEnvironment } from "../../../scripts/desktop-verification/environment.mjs";
import { connect } from "../../../scripts/session-rendering-cdp.mjs";
import { LanConfigService } from "../src/lan/config";
import { LanObserverServer } from "../src/lan/server";
import { callReply, isParentReport, lastUser, latch, textReply, workflow } from "./helpers/subagent-workflow";

const chrome = process.env.LAN_SUBAGENT_CHROME;
const html = process.env.LAN_SUBAGENT_HTML;

it.runIf(Boolean(chrome && html))(
	"inspects a real running and completed Pi child in the production LAN page",
	async () => {
		const isolated = await realpath(process.env.PI_CODING_AGENT_DIR);
		assert.equal(
			dirname(dirname(isolated)),
			resolve(import.meta.dirname, "../../../.local/tmp/lan-web-implementation"),
		);
		assert.equal(basename(isolated), "agent");
		const pageHtml = await readFile(html, "utf8");
		const release = latch();
		const nextTool = latch();
		const requested = latch();
		let childCalls = 0;
		const app = await workflow(async (context) => {
			if (lastUser(context).includes("LAN_BROWSER_CHILD_FIXTURE")) {
				childCalls++;
				if (childCalls === 1) return callReply("read", { path: "fixture.txt" });
				if (childCalls === 2) {
					requested.resolve();
					await nextTool.promise;
					return callReply("todo", {
						todos: [{ content: "Child kept working after opening", status: "in_progress" }],
					});
				}
				await release.promise;
				return textReply("Browser fixture final child reply");
			}
			if (context.messages.some((m) => m.role === "toolResult" || isParentReport(m)))
				return textReply(`Parent stays active independently.\n\n${"Reading position fixture. ".repeat(300)}`);
			return callReply("subagent", { title: "Browser child", task: "LAN_BROWSER_CHILD_FIXTURE" });
		});
		let backend, browser, cdp;
		const wait = async (label, predicate) => {
			for (const until = Date.now() + 7000; Date.now() < until; ) {
				const value = await predicate();
				if (value) return value;
				await pause(60);
			}
			throw new Error(`Timed out: ${label}`);
		};
		try {
			await writeFile(join(app.cwd, "fixture.txt"), "private fixture output");
			const parent = await app.create();
			// The standard workflow verifies this session manager's agent root before creating any data.
			assert(parent.sessionFile.startsWith(`${app.agentDir}/sessions/`));
			const config = new LanConfigService(join(app.agentDir, "lan-browser-fixture.json"));
			const token = randomBytes(12).toString("base64url");
			await config.save({ enabled: true, remoteControl: false, port: 1, token });
			backend = new LanObserverServer(app.backend, config, { pageHtml, pingMs: 500 });
			const bind = Server.prototype.listen;
			Server.prototype.listen = function (...args) {
				return args[1] === "0.0.0.0" ? bind.call(this, 0, "127.0.0.1") : Reflect.apply(bind, this, args);
			};
			try {
				await backend.start();
			} finally {
				Server.prototype.listen = bind;
			}
			const origin = `http://127.0.0.1:${backend.status().port}`;
			const privateBrowser = join(dirname(app.agentDir), "browser-env");
			await mkdir(privateBrowser);
			const env = await privateEnvironment(privateBrowser);
			const profile = join(dirname(app.agentDir), "chrome");
			browser = spawn(
				chrome,
				[
					"--headless=new",
					"--no-first-run",
					"--disable-background-networking",
					"--disable-sync",
					"--disable-component-update",
					"--use-mock-keychain",
					"--remote-debugging-address=127.0.0.1",
					"--remote-debugging-port=0",
					`--user-data-dir=${profile}`,
					"about:blank",
				],
				{ env, stdio: "ignore" },
			);
			await once(browser, "spawn");
			const debug = await wait("private DevTools listener", async () =>
				Number((await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0]),
			);
			cdp = await connect(debug, { timeoutMs: 4000 });
			await cdp.send("Page.enable");
			await cdp.send("Emulation.setDeviceMetricsOverride", {
				width: 390,
				height: 780,
				deviceScaleFactor: 1,
				mobile: true,
			});
			await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
			await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
				source: `if (location.origin === ${JSON.stringify(origin)}) { sessionStorage.setItem('percho-lan-selection', ${JSON.stringify(parent.sessionId)}); Object.defineProperty(navigator, 'language', {value:'en-US'}); }`,
			});
			await cdp.send("Page.navigate", { url: `${origin}/?t=${token}` });
			await app.run(parent.sessionId, "Delegate the browser inspection fixture");
			await requested.promise;
			assert.equal(await realpath(parent.sessionFile), parent.sessionFile);
			const row = 'button[data-lan-subagent="A1"]';
			const click = async (selector) => {
				const point = await wait("hittable control", () =>
					cdp.eval(
						`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return false; const r=el.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2;return el.contains(document.elementFromPoint(x,y))&&{x,y};})()`,
					),
				);
				await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
				await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
			};
			const query = (selector) =>
				cdp.eval(`document.querySelector(${JSON.stringify(selector)})?.textContent`);
			const rowRect = () =>
				cdp.eval(
					`(()=>{const r=document.querySelector(${JSON.stringify(row)})?.getBoundingClientRect();return r&&[r.y,r.height];})()`,
				);
			await wait("running clickable row", () => query(row));
			await cdp.eval(`document.querySelector(${JSON.stringify(row)}).scrollIntoView({block:'center'}); true`);
			const before = await rowRect();
			expect(before[1]).toBeGreaterThanOrEqual(44);
			await click(row);
			await wait("running viewport", async () =>
				(await query(".lan-inspection-page"))?.includes("LAN_BROWSER_CHILD_FIXTURE"),
			);
			expect(await query(".lan-inspection-readonly")).toContain("cannot be continued");
			expect(
				await cdp.eval(
					"!document.querySelector('textarea:not([inert] textarea), .lan-approval-actions, .mobile-new-session')",
				),
			).toBe(true);
			expect(app.backend.getLoadedSessions().map(({ meta }) => meta.sessionId)).toEqual([parent.sessionId]);
			nextTool.resolve();
			await wait("progress update while the same child is still running", async () =>
				(await query(".lan-inspection-page"))?.includes("Child kept working after opening"),
			);
			expect(await query(".lan-inspection-status")).toContain("Running");
			release.resolve();
			await wait("terminal result in the same page", async () =>
				(await query(".lan-inspection-page"))?.includes("Browser fixture final child reply"),
			);
			await click('button[aria-label="Back to parent conversation"]');
			await wait("focus restored to parent", () =>
				cdp.eval(`document.activeElement.matches(${JSON.stringify(row)})`),
			);
			expect(Math.abs((await rowRect())[0] - before[0])).toBeLessThanOrEqual(1);
			await cdp.send("Emulation.setEmulatedMedia", {
				features: [{ name: "prefers-reduced-motion", value: "reduce" }],
			});
			await click(row);
			await wait("completed child opens again", async () =>
				(await query(".lan-inspection-page"))?.includes("Browser fixture final child reply"),
			);
			expect(childCalls).toBe(3);
		} finally {
			nextTool.resolve();
			release.resolve();
			await cdp?.close();
			if (browser && browser.exitCode === null && browser.signalCode === null) {
				const exit = once(browser, "exit");
				browser.kill();
				await exit;
			}
			await backend?.stop();
			await app.close();
		}
	},
	30_000,
);

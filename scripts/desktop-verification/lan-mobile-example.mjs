#!/usr/bin/env node
// Production-file Electron LAN + production LAN Chromium. Only external model IO and bind address are fixtures.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, open, readFile, realpath, writeFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { PNG } from "pngjs";
import { connect } from "../session-rendering-cdp.mjs";
import { privateEnvironment } from "./environment.mjs";
import { openPage, start, stop } from "./instance.mjs";

const preparation = process.argv[2];
assert.match(preparation ?? "", /^[a-f0-9-]{36}$/);
const chrome = process.env.LAN_ACCEPTANCE_CHROME;
assert(chrome?.startsWith("/"), "Set LAN_ACCEPTANCE_CHROME to an absolute Chromium executable path");
const exec = promisify(execFile);
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => controller.abort());
const report = {
	ok: false,
	preparation,
	stages: [],
	failures: [],
	pending: ["iOS Safari / iOS home screen", "Android Chrome", "physical tablet"],
};
let stage = "prepare-model";
let instance, desktop, main, browser, cdp, origin, token;
const receipts = [];
const modelErrors = [];
const release = new Map();
const provider = "lan-acceptance-fixture";
const approvalContents = "Private synthetic approval fixture.\n";
const approvalFiles = new Map([
	["LAN09_APPROVAL_ALLOW", "lan09-allowed.txt"],
	["LAN09_APPROVAL_DENY", "lan09-denied.txt"],
]);
const model = http.createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/v1/chat/completions");
		let body = "";
		for await (const chunk of req) body += chunk;
		const input = JSON.parse(body);
		const idx = input.messages.findLastIndex(
			(m) => m.role === "user" && /LAN09_[A-Z_0-9]+/.test(JSON.stringify(m.content)),
		);
		assert(idx >= 0, "Unexpected model input");
		const marker = /LAN09_[A-Z_0-9]+/.exec(JSON.stringify(input.messages[idx].content))[0];
		const tool = input.messages.slice(idx + 1).find((m) => m.role === "tool");
		receipts.push({
			marker,
			tool: Boolean(tool),
			seededHistory: input.messages.slice(0, idx).some((m) => JSON.stringify(m).includes("LAN09_SEED_1")),
		});
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const send = (delta, finish_reason = null) =>
			res.write(
				`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
			);
		send({ role: "assistant" });
		if (marker === "LAN09_RESUME" && !tool) {
			assert(
				input.tools.some((t) => t.function.name === "read"),
				"Fixture requires the real SDK read tool",
			);
			send({
				tool_calls: [
					{
						index: 0,
						id: "lan09-read",
						type: "function",
						function: { name: "read", arguments: JSON.stringify({ path: "fixture.txt" }) },
					},
				],
			});
			send({}, "tool_calls");
		} else if (!tool && approvalFiles.has(marker)) {
			assert(input.tools.some((t) => t.function.name === "write"));
			send({
				tool_calls: [
					{
						index: 0,
						id: marker.toLowerCase(),
						type: "function",
						function: {
							name: "write",
							arguments: JSON.stringify({
								path: `../${approvalFiles.get(marker)}`,
								content: approvalContents,
							}),
						},
					},
				],
			});
			send({}, "tool_calls");
		} else {
			if (marker === "LAN09_RESUME" || marker === "LAN09_STOP") {
				send({ content: `Running synthetic model: ${marker}. ` });
				await new Promise((resolve) => {
					release.set(marker, resolve);
					res.once("close", resolve);
				});
				release.delete(marker);
				if (res.destroyed) return;
			}
			const detail = marker.startsWith("LAN09_SEED_")
				? `\n\n${"Reading fixture paragraph. ".repeat(50)}`
				: "";
			send({ content: `Fixture done: ${marker}.${detail}` });
			send({}, "stop");
		}
		res.end("data: [DONE]\n\n");
	} catch (error) {
		modelErrors.push(error.message);
		if (!res.headersSent) res.writeHead(500);
		res.end();
	}
});

async function wait(label, predicate, timeout = 10000) {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		controller.signal.throwIfAborted();
		if (modelErrors.length) throw new Error(modelErrors.join("; "));
		const value = await predicate();
		if (value) return value;
		await pause(70);
	}
	throw new Error(`Timed out: ${label}`);
}
const methods = (base) => (method, args) =>
	desktop.eval(`${base}.${method}(${args === undefined ? "" : JSON.stringify(args)})`);
const local = methods("window.pi.forEnvironment({kind:'local'})");
const shell = methods("window.pi");
const element = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
const row = (selector, text) =>
	`[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.textContent.trim()===${JSON.stringify(text)})`;
const visible = (text) => cdp.eval(`document.body?.textContent?.includes(${JSON.stringify(text)}) ?? false`);
const composer = element("textarea.composer-input");
const menu = element("button[aria-controls=lan-session-menu]");
const newButton = element(".mobile-new-session");
const sendButton = element("button.send");
async function click(expression, touch = true) {
	const point = await wait(`hittable ${expression}`, () =>
		cdp.eval(
			`(()=>{const e=${expression};if(!e||e.disabled)return false;const r=e.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))&&{x,y};})()`,
		),
	);
	if (touch) {
		await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
		await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	} else {
		for (const type of ["mousePressed", "mouseReleased"])
			await cdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
	}
}
async function key(key, windowsVirtualKeyCode) {
	for (const type of ["keyDown", "keyUp"])
		await cdp.send("Input.dispatchKeyEvent", { type, key, windowsVirtualKeyCode });
}
async function type(text) {
	await click(composer);
	await cdp.send("Input.insertText", { text });
	await wait("typed composer", () => cdp.eval(`${composer}?.value===${JSON.stringify(text)}`));
}
async function snapshot(label) {
	const dir = instance.directory;
	const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
	await writeFile(join(dir, `${label}.png`), Buffer.from(data, "base64"), { mode: 0o600 });
	report.stages.push(label);
	console.log(`PASS ${label}`);
}
async function openHistory(name) {
	await click(menu);
	const folder = row(".lan-nav-folder", "project");
	await wait("project listed", () => cdp.eval(`!!(${folder})`));
	if (!(await cdp.eval(`(${folder}).getAttribute('aria-expanded')==='true'`))) await click(folder);
	await click(row(".lan-nav-session", name));
}
async function ownedListener(port, pid) {
	const args = ["-nP", "-a", "-p", String(pid), `-iTCP:${port}`, "-sTCP:LISTEN", "-Fn"];
	const output = (await exec("lsof", args, { timeout: 3000 })).stdout;
	assert.deepEqual(output.match(/^n.*$/gm), [`n127.0.0.1:${port}`], "Expected one owned loopback listener");
}

try {
	model.listen(0, "127.0.0.1");
	await once(model, "listening");
	stage = "verify-owned-desktop";
	instance = await start({ preparation, signal: controller.signal });
	report.handle = instance.handle;
	report.build = instance.build?.sha256;
	assert(instance.ok, JSON.stringify(instance.failure));
	assert.equal(await realpath(instance.agentDir), instance.agentDir);
	assert.equal(await realpath(instance.userDataDir), instance.userDataDir);
	({ client: desktop } = await openPage(instance.handle));
	await ownedListener(instance.inspectPort, instance.pid);
	main = await connect(instance.inspectPort, { select: (target) => target.type === "node", timeoutMs: 5000 });
	assert.deepEqual(
		await main.eval(
			"[process.pid, process.env.PERCHO_VERIFY_OWNER, process.env.PI_CODING_AGENT_DIR, process.env.PERCHO_AGENT_DIR]",
		),
		[instance.pid, instance.handle, instance.agentDir, instance.agentDir],
	);
	const scope = join(instance.agentDir, "sessions");
	assert.equal(await realpath(scope), scope);
	assert.equal((await shell("lanGetStatus")).enabled, false);
	// Before enabling LAN, redirect the production wildcard bind to an OS-assigned loopback port.
	// Refuse the enable step if the owned Electron process cannot install the fixture guard.
	assert.equal(
		await main.eval(`(()=>{const p=process.getBuiltinModule('node:net').Server.prototype;
		const listen=p.listen; globalThis.lan09BindCount=0;
		globalThis.lan09Sockets=new Set(); globalThis.lan09Drop=false;
		p.listen=function(...args){if(args[1]==='0.0.0.0'){
			globalThis.lan09BindCount++;
			this.prependListener('connection',socket=>{
				if(globalThis.lan09Drop){socket.destroy();return;}
				globalThis.lan09Sockets.add(socket);socket.once('close',()=>globalThis.lan09Sockets.delete(socket));
			});
			return listen.call(this,0,'127.0.0.1');
		}return Reflect.apply(listen,this,args);};
		return p.listen!==listen;})()`),
		true,
	);
	stage = "seed-private-projects";
	const cwd = await realpath(join(instance.directory, "project"));
	const newCwd = join(instance.directory, "empty-lan09");
	await mkdir(newCwd, { mode: 0o700 });
	await writeFile(join(cwd, "fixture.txt"), "Private LAN acceptance fixture contents.\n", { mode: 0o600 });
	await local("setCacheWarming", { mode: "off" });
	await local("setCodemodeOnly", { only: false });
	await local("setCodemodeEnabled", { enabled: false });
	await local("setChannelWatchEnabled", { enabled: false });
	await local("addCustomProvider", {
		input: {
			id: provider,
			api: "openai-completions",
			apiKey: "private-fixture",
			baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
			models: [{ id: "fixture", contextWindow: 128000, maxTokens: 2048 }],
		},
	});
	for (const path of [cwd, newCwd]) {
		await exec("git", ["init", "-q", path], {
			env: {
				PATH: process.env.PATH,
				HOME: join(instance.directory, "home"),
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			},
		});
		await desktop.eval(
			`globalThis.lan09Trust=window.pi.forEnvironment({kind:'local'}).ensureProjectTrust({cwd:${JSON.stringify(path)}});true`,
		);
		const trust = await wait("synthetic project trust", async () =>
			(await local("getPendingInteractions")).trust.find((item) => item.cwd === path),
		);
		await local("respondTrust", {
			requestId: trust.id,
			answer: trust.options.findIndex((item) => item.key === "trust"),
		});
		assert(await desktop.eval("globalThis.lan09Trust"));
	}
	await shell("saveUiState", {
		state: { lastUsedModel: { provider, modelId: "fixture" }, lastUsedThinkingLevel: "off" },
	});
	const history = await local("createSession", {
		options: { cwd, provider, modelId: "fixture", thinkingLevel: "off" },
	});
	assert(history.sessionFile.startsWith(`${scope}/`));
	await local("setSessionName", { sessionId: history.sessionId, name: "LAN09 history" });
	const done = async (id, marker) => {
		const baseline = await local("getSessionBaseline", { sessionId: id });
		return !baseline.transcript.agentActive && JSON.stringify(baseline).includes(`Fixture done: ${marker}.`);
	};
	const fixtureImage = new PNG({ width: 200, height: 128 });
	for (let y = 0; y < fixtureImage.height; y++) {
		for (let x = 0; x < fixtureImage.width; x++) {
			const inset = x > 46 && x < 154 && y > 24 && y < 104;
			const ridge = y > 88 - Math.abs(x - 100) * 0.6;
			const color = inset ? (ridge ? [25, 121, 117, 255] : [120, 207, 237, 255]) : [90, 62, 174, 255];
			fixtureImage.data.set(color, (y * fixtureImage.width + x) * 4);
		}
	}
	const attachment = { data: PNG.sync.write(fixtureImage).toString("base64"), mimeType: "image/png" };
	for (let i = 1; i <= 4; i++) {
		const text = `LAN09_SEED_${i}`;
		await local("prompt", { sessionId: history.sessionId, text, ...(i === 4 && { images: [attachment] }) });
		await wait(`persisted seed turn ${i}`, () => done(history.sessionId, text));
	}
	assert.equal(await realpath(history.sessionFile), history.sessionFile);
	assert((await local("closeSession", { sessionId: history.sessionId })).closed);
	const original = await readFile(history.sessionFile, "utf8");
	const loaded = async () => (await local("getLoadedSessions")).map((entry) => entry.meta);
	assert.equal(
		(await loaded()).some((item) => item.sessionId === history.sessionId),
		false,
	);
	const navigation = await shell("loadEnvironmentUiState");
	assert(navigation);
	await shell("saveEnvironmentUiState", {
		state: { ...navigation, projects: [cwd, newCwd], projectOrder: [cwd, newCwd], pinnedProjects: [cwd] },
	});
	assert((await shell("loadEnvironmentUiState")).projects.includes(newCwd));
	// Let the actual desktop store hydrate from the fixture so later desktop events cannot overwrite it.
	await desktop.eval("window.lan09PreviousDocument=true");
	await desktop.send("Page.reload");
	await wait("desktop newly hydrated", () =>
		desktop
			.eval(
				"!window.lan09PreviousDocument&&document.documentElement.dataset.appReady==='true'&&!document.querySelector('#splash')",
			)
			.catch(() => false),
	);
	assert(
		(await shell("loadEnvironmentUiState")).projects.includes(newCwd),
		"Desktop overwrote seeded project",
	);
	const desktopAnchor = () =>
		desktop.eval(
			`JSON.stringify([document.querySelector('[data-session-page]')?.dataset.sessionId,location.href])`,
		);
	const originalDesktop = await desktopAnchor();
	const workspace = async () => JSON.stringify((await shell("loadEnvironmentUiState")).workspace);
	const originalWorkspace = await workspace();
	stage = "verify-owned-lan-and-chrome";
	const lan = await shell("lanSetEnabled", { enabled: true });
	assert(lan.enabled && lan.qrDataUrl?.startsWith("data:image/png") && lan.urls.length);
	assert.equal(await main.eval("globalThis.lan09BindCount"), 1);
	await ownedListener(lan.port, instance.pid);
	origin = `http://127.0.0.1:${lan.port}`;
	token = new URL(lan.urls[0]).searchParams.get("t");
	assert(token);
	const landing = await fetch(origin, { signal: AbortSignal.timeout(5000) });
	assert.equal(landing.status, 200);
	assert.match(await landing.text(), /<title>Percho/);
	const browserEnvironment = join(instance.directory, "browser-env");
	await mkdir(browserEnvironment, { mode: 0o700 });
	const env = await privateEnvironment(browserEnvironment);
	const profile = join(instance.directory, "chrome");
	const browserLog = await open(join(instance.directory, "chrome.log"), "wx", 0o600);
	try {
		browser = spawn(
			chrome,
			[
				"--headless=new",
				"--no-first-run",
				"--no-default-browser-check",
				"--disable-background-networking",
				"--disable-sync",
				"--disable-component-update",
				"--use-mock-keychain",
				"--no-proxy-server",
				"--remote-debugging-address=127.0.0.1",
				"--remote-debugging-port=0",
				`--user-data-dir=${profile}`,
				"about:blank",
			],
			{ env, stdio: ["ignore", browserLog.fd, browserLog.fd] },
		);
	} finally {
		await browserLog.close();
	}
	let browserError;
	browser.on("error", (error) => {
		browserError = error;
	});
	const port = await wait("owned Chromium DevTools port", async () => {
		if (browserError) throw browserError;
		return Number(
			(await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0],
		);
	});
	await ownedListener(port, browser.pid);
	cdp = await connect(port, {
		select: (target) => target.type === "page" && target.url === "about:blank",
		timeoutMs: 6000,
	});
	await cdp.send("Page.enable");
	await cdp.send("Network.enable");
	const trace = [];
	cdp.on("Network.responseReceived", ({ response }) => {
		const url = new URL(response.url);
		if (url.origin !== origin || !url.pathname.startsWith("/api/")) return;
		const route = url.pathname.replace(
			/\/(sessions|permissions|projects|navigation)\/(?!session(?:\/|$))[^/]+(?=\/)/g,
			"/$1/:fixture-id",
		);
		if (trace.length < 100) trace.push({ stage, route, status: response.status });
	});
	report.http = trace;
	await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
	await cdp.send("Emulation.setDeviceMetricsOverride", {
		width: 320,
		height: 700,
		deviceScaleFactor: 1,
		mobile: true,
	});
	await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
	const media = (theme, motion) =>
		cdp.send("Emulation.setEmulatedMedia", {
			features: [
				{ name: "prefers-color-scheme", value: theme },
				{ name: "prefers-reduced-motion", value: motion },
			],
		});
	await media("light", "no-preference");
	const version = await cdp.send("Browser.getVersion");
	report.browser = version.product;
	await cdp.send("Network.setUserAgentOverride", { userAgent: version.userAgent, acceptLanguage: "en-US" });
	stage = "token-and-observe";
	await cdp.send("Page.navigate", { url: origin });
	await wait("token gate", () =>
		cdp.eval(`location.origin===${JSON.stringify(origin)}&&!!document.querySelector('input')`),
	);
	assert.equal(await visible("LAN09 history"), false);
	// Loopback equivalent of the generated QR URL; does not claim a physical scan.
	stage = "qr-token-observe";
	await cdp.send("Page.navigate", { url: `${origin}/?t=${encodeURIComponent(token)}` });
	await wait("authorized blank conversation", () =>
		cdp.eval(`!!(${menu})&&location.origin===${JSON.stringify(origin)}&&navigator.language==='en-US'`),
	);
	assert(
		await cdp.eval(
			`!(${composer})&&!(${newButton})&&!document.querySelector('.chat-content')&&document.activeElement===document.body&&innerWidth===320&&document.documentElement.scrollWidth===320`,
		),
	);
	await click(menu);
	await wait("drawer shown", () =>
		cdp.eval(`!!document.querySelector('dialog[open], [role=dialog]:not([inert])')`),
	);
	await key("Escape", 27);
	await wait("Escape restores menu focus", () =>
		cdp.eval(`document.activeElement===${menu}&&(${menu}).getAttribute('aria-expanded')==='false'`),
	);
	await openHistory("LAN09 history");
	await wait("unloaded transcript visible", () => visible("Fixture done: LAN09_SEED_4."));
	assert.equal(await cdp.eval(`!!(${composer})`), false);
	assert.equal(
		(await loaded()).some((item) => item.sessionId === history.sessionId),
		false,
	);
	assert.equal(await readFile(history.sessionFile, "utf8"), original);
	assert.equal(receipts.length, 4);
	await wait("history drawer closed", () => cdp.eval("!document.querySelector('#lan-session-menu').open"));
	await snapshot("observe-unloaded-320-light");
	const rail = await cdp.eval(`(() => {
		const scroll = document.querySelector('.chat-scroll');
		const button = ${menu};
		const r = button.getBoundingClientRect();
		return { top:scroll.getBoundingClientRect().top, overscroll:getComputedStyle(scroll).overscrollBehaviorY,
			menuHittable:button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) };
	})()`);
	assert.deepEqual(rail, { top: 0, overscroll: "none", menuHittable: true });
	assert.equal(await cdp.eval("Boolean(document.querySelector('.usage-line'))"), false);
	stage = "persisted-lan-image-thumbnail";
	const tile = element(".lan-image-attachments .lan-image-tile");
	await wait("historical attachment in DOM", () => cdp.eval(`Boolean(${tile})`));
	await cdp.eval(`${tile}.scrollIntoView({block:'center'})`);
	const dimensions = await wait("decoded historical attachment outside the user bubble", () =>
		cdp.eval(`(() => {
			const tile = ${tile};
			const img = tile.querySelector('img');
			if (!img?.naturalWidth) return false;
			const bubble = tile.closest('.lan-user-message').querySelector('.m-user');
			const box = tile.getBoundingClientRect(), text = bubble.getBoundingClientRect();
			return {width:box.width,height:box.height,naturalWidth:img.naturalWidth,
				aligned:box.right===text.right,above:text.top>box.bottom,blob:img.src.startsWith('blob:')};
		})()`),
	);
	assert(dimensions.naturalWidth > 100);
	assert.deepEqual(
		[dimensions.width, dimensions.height, dimensions.aligned, dimensions.above, dimensions.blob],
		[64, 64, true, true, true],
	);
	const requested = await cdp.eval(
		"performance.getEntriesByType('resource').find(e=>e.name.includes('/images/'))?.name",
	);
	const thumbnailUrl = new URL(requested);
	assert.equal(thumbnailUrl.origin, origin);
	assert.equal(thumbnailUrl.search, "");
	thumbnailUrl.searchParams.set("t", token);
	const unauthorized = await fetch(thumbnailUrl);
	assert.equal(unauthorized.status, 401);
	await unauthorized.body?.cancel();
	await media("dark", "reduce");
	await wait("dark preview", () => cdp.eval("document.documentElement.dataset.theme==='dark'"));
	await snapshot("lan-thumbnail-mobile");
	await cdp.eval(
		"{const scroll=document.querySelector('.chat-scroll');scroll.scrollTop=scroll.scrollHeight;} true",
	);
	await media("light", "no-preference");
	stage = "resume-real-model";
	await shell("lanSetRemoteControl", { enabled: true });
	await wait("history can continue", () => cdp.eval(`${composer}?.placeholder.startsWith('Continue')`));
	await type("LAN09_RESUME");
	await click(sendButton);
	await wait("resume runs real read + model", () => release.has("LAN09_RESUME"));
	await wait("real tool group rendered", () => cdp.eval("!!document.querySelector('.lan-meta-head')"));
	assert.deepEqual(
		receipts.filter((r) => r.marker === "LAN09_RESUME").map((r) => [r.tool, r.seededHistory]),
		[
			[false, true],
			[true, true],
		],
	);
	assert((await loaded()).some((item) => item.sessionId === history.sessionId));
	assert.equal(await desktopAnchor(), originalDesktop);
	assert.equal(await workspace(), originalWorkspace);
	await snapshot("resume-original-real-tool");
	stage = "queue-and-scroll";
	await type("LAN09_QUEUE");
	await click(sendButton);
	await wait("queue acknowledgment", () =>
		cdp.eval("document.querySelector('.queue-hint')?.textContent.toLowerCase().includes('queued')"),
	);
	assert.equal(receipts.filter((r) => r.marker === "LAN09_QUEUE").length, 0);
	await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 160, y: 320, deltaX: 0, deltaY: -420 });
	await wait("reading off bottom", () => cdp.eval("!!document.querySelector('.lan-chat-latest')"));
	await media("dark", "reduce");
	await wait("dark theme", () => cdp.eval("document.documentElement.dataset.theme==='dark'"));
	release.get("LAN09_RESUME")();
	await wait("queued prompt automatically consumed once", () => visible("Fixture done: LAN09_QUEUE."));
	assert.equal(receipts.filter((r) => r.marker === "LAN09_QUEUE").length, 1);
	assert(await cdp.eval("!!document.querySelector('.lan-chat-latest')"));
	await snapshot("queue-terminal-scroll-dark-reduce");
	await click(element(".lan-chat-latest"));
	stage = "stop-real-model";
	await type("LAN09_STOP");
	await click(sendButton);
	await wait(
		"real stream held and Stop available",
		async () => release.has("LAN09_STOP") && cdp.eval(`${sendButton}?.getAttribute('aria-label')==='Stop'`),
	);
	await click(sendButton);
	await wait("real stream closed", () => !release.has("LAN09_STOP"));
	assert.equal(receipts.filter((r) => r.marker === "LAN09_STOP").length, 1);
	await snapshot("stop-closed-model-stream");
	stage = "new-session-explicit-project";
	const beforeNew = await loaded();
	const beforeModel = receipts.length;
	await click(newButton);
	const picker = element(".composer-zone select, select[aria-label='Project for new session']");
	await wait("explicit empty project is selectable", () =>
		cdp.eval(`!!(${picker})&&[...(${picker}).options].some(o=>o.text==='empty-lan09')`),
	);
	await wait("project picker is enabled", () => cdp.eval(`!(${picker}).disabled`));
	try {
		await wait(
			"authoritative history project is selected after the draft directory settles",
			() => cdp.eval(`!(${picker}).disabled&&(${picker}).selectedOptions[0].text==='project'`),
			6000,
		);
	} catch {
		report.failures.push({
			check: "draft defaults to original project",
			actual: await cdp.eval(`(${picker}).selectedOptions[0].text`),
		});
	}
	await click(picker, false);
	await key("End", 35);
	await key("Enter", 13);
	await wait("empty project selected via keyboard", () =>
		cdp.eval(`(${picker}).selectedOptions[0].text==='empty-lan09'`),
	);
	await type("LAN09_NEW");
	await click(newButton);
	assert.equal(await cdp.eval(`${composer}.value`), "LAN09_NEW");
	assert.equal((await loaded()).length, beforeNew.length);
	assert.equal(receipts.length, beforeModel);
	await click(sendButton);
	await wait("real first reply in new session", () => visible("Fixture done: LAN09_NEW."));
	const newSessions = (await loaded()).filter(
		(entry) => !beforeNew.some((old) => old.sessionId === entry.sessionId),
	);
	assert.equal(newSessions.length, 1);
	const created = newSessions[0];
	const file = created.sessionFile;
	assert(file.startsWith(`${scope}/`));
	const data = (await readFile(file, "utf8")).trim().split("\n").map(JSON.parse);
	assert.equal(data[0].cwd, newCwd);
	assert.equal(
		data.filter(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "user" &&
				JSON.stringify(entry.message.content).includes("LAN09_NEW"),
		).length,
		1,
	);
	assert.equal(receipts.filter((r) => r.marker === "LAN09_NEW").length, 1);
	assert.equal(await desktopAnchor(), originalDesktop);
	assert.equal(await workspace(), originalWorkspace);
	await snapshot("draft-first-send-original-project");
	stage = "real-approval-observe-allow-deny";
	const approvalCard = element(".perm-card2");
	let settled = "LAN09_NEW";
	for (const [marker, name] of approvalFiles) {
		await wait("previous turn settled before next approval", () => done(created.sessionId, settled));
		const output = join(instance.directory, name);
		const allow = marker.endsWith("_ALLOW");
		await type(marker);
		await click(sendButton);
		await wait("real approval reached the browser", () =>
			cdp.eval(`(${approvalCard})?.textContent.includes(${JSON.stringify(name)})`),
		);
		await assert.rejects(readFile(output), { code: "ENOENT" });
		if (allow) {
			await shell("lanSetRemoteControl", { enabled: false });
			await wait("observation retains only the approval waiting message", () =>
				cdp.eval(
					`(${approvalCard})?.querySelector('.perm-waiting')&&!(${approvalCard})?.querySelector('button')&&!(${composer})`,
				),
			);
			await snapshot("approval-observer-has-no-actions");
			await shell("lanSetRemoteControl", { enabled: true });
		}
		await wait("approval only offers two touch-sized actions", () =>
			cdp.eval(
				`(()=>{const bs=[...(${approvalCard})?.querySelectorAll('button')??[]];return bs.length===2&&bs.every(b=>b.getBoundingClientRect().height>=44&&b.getBoundingClientRect().width>=44)})()`,
			),
		);
		await click(element(allow ? ".perm-card2 button.primary" : ".perm-card2 button:not(.primary)"));
		await wait(
			"approval resolved and terminal model reply arrived",
			async () => (await visible(`Fixture done: ${marker}.`)) && cdp.eval(`!(${approvalCard})`),
		);
		assert.deepEqual(
			receipts.filter((r) => r.marker === marker).map((r) => r.tool),
			[false, true],
		);
		if (allow) assert.equal(await readFile(output, "utf8"), approvalContents);
		else await assert.rejects(readFile(output), { code: "ENOENT" });
		settled = marker;
	}
	await wait("last approval turn settled", () => done(created.sessionId, settled));
	await snapshot("approval-writes-once-only-when-allowed");
	stage = "reload-reconnect-and-invalidate";
	await cdp.send("Page.reload");
	await wait("selected conversation survives refresh", () => visible("Fixture done: LAN09_NEW."));
	await type("LAN09_UNSENT");
	const beforeDisconnect = receipts.length;
	assert(
		(await main.eval(
			"globalThis.lan09Drop=true;const sockets=[...globalThis.lan09Sockets];for(const socket of sockets)socket.destroy();sockets.length",
		)) > 0,
	);
	await wait(
		"reconnect pauses writes",
		() => cdp.eval(`${sendButton}?.disabled&&${composer}?.value==='LAN09_UNSENT'`),
		35000,
	);
	assert(await visible("Fixture done: LAN09_NEW."));
	await main.eval("globalThis.lan09Drop=false");
	await wait(
		"reconnect retains draft and recovers writes",
		() => cdp.eval(`!${sendButton}?.disabled&&${composer}?.value==='LAN09_UNSENT'`),
		35000,
	);
	assert.equal(receipts.length, beforeDisconnect);
	await shell("lanSetRemoteControl", { enabled: false });
	await wait("control off removes writes", () => cdp.eval(`!(${composer})&&!(${newButton})`));
	assert(await visible("Fixture done: LAN09_NEW."));
	await cdp.send("Emulation.setDeviceMetricsOverride", {
		width: 1024,
		height: 768,
		deviceScaleFactor: 1,
		mobile: false,
	});
	await wait("tablet-width reading column", () =>
		cdp.eval("document.querySelector('.chat-content')?.getBoundingClientRect().width===760"),
	);
	await snapshot("reload-reconnect-observe-1024");
	assert.equal(receipts.length, beforeDisconnect);
	stage = "invalid-token-clears-protected-view";
	await cdp.send("Page.navigate", { url: `${origin}/?t=lan09-known-invalid` });
	await wait("rejected token shows gate", () =>
		cdp.eval(`!!document.querySelector('input')&&!document.querySelector('.chat-content')`),
	);
	assert.equal(await visible("Fixture done: LAN09_NEW."), false);
	await snapshot("invalid-token-clears-protected-view");
	report.ok = report.failures.length === 0;
	if (!report.ok) process.exitCode = 1;
} catch (error) {
	process.exitCode = 1;
	const redact = (message) => (token ? message.replaceAll(token, "[private token]") : message);
	report.error = { stage, message: redact(error.message) };
	if (cdp) {
		try {
			report.failurePage = await cdp.eval(
				`({ title:document.title, tail:document.body.textContent.slice(-500), view: [innerWidth,innerHeight,scrollY], elements: Object.fromEntries(['.app','.mobile-conversation','.lan-chat','.chat-scroll','.composer-zone','textarea','.mobile-menu'].map(selector=>{const e=document.querySelector(selector);if(!e)return [selector,null];const r=e.getBoundingClientRect(),s=getComputedStyle(e);return [selector,{top:r.top,bottom:r.bottom,width:r.width,display:s.display,height:s.height,overflowY:s.overflowY,paddingTop:s.paddingTop,zIndex:s.zIndex,atPoint:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.className,rules:[...document.styleSheets].flatMap(sheet=>[...sheet.cssRules]).filter(rule=>rule.selectorText&&e.matches(rule.selectorText)&&/\\b(lan-chat|mobile-shell|app)\\b/.test(rule.selectorText)).map(rule=>rule.cssText.slice(0,300))}];})) })`,
			);
			const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
			await writeFile(join(instance.directory, "failed.png"), Buffer.from(data, "base64"), { mode: 0o600 });
		} catch {
			/* page may no longer exist */
		}
	}
} finally {
	for (const resolve of release.values()) resolve();
	if (cdp) await cdp.closeAndWait();
	if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
		const stopped = once(browser, "exit");
		browser.kill();
		await stopped;
	}
	report.browserClosed = !browser?.pid || browser.exitCode !== null || browser.signalCode !== null;
	main?.close();
	desktop?.close();
	if (instance) report.cleanup = (await stop(instance.handle)).cleanup;
	model.closeAllConnections();
	if (model.listening) await new Promise((resolve) => model.close(resolve));
	report.modelClosed = !model.listening;
	report.receipts = receipts;
	if (!report.browserClosed || !report.modelClosed || !report.cleanup?.completed) {
		report.ok = false;
		process.exitCode = 1;
	}
	if (instance)
		await writeFile(join(instance.directory, "lan-mobile-report.json"), JSON.stringify(report, null, 2), {
			mode: 0o600,
		});
	console.log(JSON.stringify(report));
}

#!/usr/bin/env node
// Real SDK / IPC / file renderer; only the model's loopback HTTP response is a fixture.
// Uses existing output. Run desktop-verification.mjs prepare explicitly after source changes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { check, readEvidence } from "./check.mjs";
import { openPage, start, stop } from "./instance.mjs";

const option = {
	title: { text: "Private chart acceptance" },
	color: ["#D95D39"],
	xAxis: { type: "category", data: ["A", "B", "C"] },
	yAxis: { type: "value" },
	series: [{ type: "bar", name: "Private bars", data: [2, 5, 3] }],
};
const receipts = [];
const modelErrors = [];
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => controller.abort(new Error("Chart verification cancelled")));
let requests = 0;
const model = http.createServer(async (req, res) => {
	try {
		let body = "";
		for await (const chunk of req) body += chunk;
		const input = JSON.parse(body);
		requests++;
		assert(requests <= 4, "Unexpected additional model request");
		const index = input.messages.findLastIndex(
			(message) => message.role === "user" && /C05_(POSITIVE|NEGATIVE)/.test(JSON.stringify(message.content)),
		);
		assert(index >= 0, "Unexpected model task");
		const negative = JSON.stringify(input.messages[index].content).includes("C05_NEGATIVE");
		const tool = input.messages.slice(index + 1).find((message) => message.role === "tool");
		if (!tool) assert(input.tools.some((item) => item.function.name === "show_chart"));
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const send = (delta, finish_reason = null) =>
			res.write(
				`data: ${JSON.stringify({
					id: "c05-private-chart",
					object: "chat.completion.chunk",
					created: 1,
					model: "fixture",
					choices: [{ index: 0, delta, finish_reason }],
				})}\n\n`,
			);
		send({ role: "assistant" });
		if (tool) {
			receipts.push({ negative, content: tool.content });
			send({ content: negative ? "C05_NEGATIVE_DONE" : "C05_POSITIVE_DONE" });
			send({}, "stop");
		} else {
			const chart = negative
				? {
						...option,
						title: { text: "Rejected mixed data" },
						xAxis: { type: "category", data: ["A", "B", "C", "D"] },
						series: [{ ...option.series[0], data: [2, "5", 3, 4] }],
					}
				: option;
			send({
				tool_calls: [
					{
						index: 0,
						id: negative ? "c05-invalid-chart" : "c05-valid-chart",
						type: "function",
						function: { name: "show_chart", arguments: JSON.stringify({ option: chart }) },
					},
				],
			});
			send({}, "tool_calls");
		}
		res.end("data: [DONE]\n\n");
	} catch (error) {
		modelErrors.push(error.message);
		res.writeHead(500);
		res.end("Private model fixture rejected the request");
	}
});

const report = { ok: false, mode: "production-file", evidence: [] };
let instance;
let client;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function wait(label, work) {
	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		controller.signal.throwIfAborted();
		const result = await work();
		if (result) return result;
		await pause(80);
	}
	throw new Error(`Timed out: ${label}`);
}

// Read actual raster pixels, not ECharts state: three separated bars of relative heights 2:5:3.
const pixels = `(()=>{
const canvas=document.querySelector('[role=img] canvas');
if(!canvas)return {pass:false,bars:[]};
const {width:w,height:h}=canvas, data=canvas.getContext('2d').getImageData(0,0,w,h).data;
const bars=[]; let current;
for(let x=0;x<w;x++){
 let top=h,bottom=-1;
 for(let y=0;y<h;y++){const i=(y*w+x)*4;
  if(Math.abs(data[i]-217)<3&&Math.abs(data[i+1]-93)<3&&Math.abs(data[i+2]-57)<3&&data[i+3]>250){top=Math.min(top,y);bottom=y;}}
 if(bottom-top>5){if(!current){current={left:x,right:x,top,bottom};bars.push(current)}else{current.right=x;current.top=Math.min(current.top,top);current.bottom=Math.max(current.bottom,bottom)}}else current=undefined;
}
const heights=bars.map(b=>b.bottom-b.top+1);
return {pass:bars.length===3&&Math.abs(heights[0]/heights[1]-.4)<.03&&Math.abs(heights[2]/heights[1]-.6)<.03&&Math.max(...bars.map(b=>b.bottom))-Math.min(...bars.map(b=>b.bottom))<3,bars,width:w,height:h};
})()`;
const preferences = { viewport: { width: 760, height: 800 }, theme: "light", reducedMotion: true };
async function capture(expression, business = "passed") {
	const result = await check(instance.handle, { ...preferences, expression }, { signal: controller.signal });
	report.evidence.push(result);
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.business, business, JSON.stringify(result));
	return result;
}
async function evidenceText(evidence) {
	let text = "";
	let offset = 0;
	for (;;) {
		const part = await readEvidence(instance.handle, evidence, offset, 700);
		assert.equal(part.offset, offset);
		assert.equal(part.unit, "unicode-code-points");
		text += part.text;
		if (!part.hasMore) return text;
		offset = part.next;
	}
}
async function click(elementExpression) {
	const point = await client.eval(
		`(()=>{const e=${elementExpression};e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`,
	);
	for (const type of ["mousePressed", "mouseReleased"])
		await client.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
}

try {
	await new Promise((resolve, reject) => {
		model.once("error", reject);
		model.listen(0, "127.0.0.1", resolve);
	});
	report.modelPort = model.address().port;
	instance = await start({ signal: controller.signal });
	report.handle = instance.handle;
	assert.equal(instance.ok, true, JSON.stringify(instance.failure));
	assert.equal(instance.mode, report.mode);
	report.build = instance.build;
	assert.match(instance.page.url, /^file:/);
	({ client } = await openPage(instance.handle));
	await client.send("Emulation.setFocusEmulationEnabled", { enabled: true });
	await client.send("Emulation.setDeviceMetricsOverride", {
		...preferences.viewport,
		deviceScaleFactor: 1,
		mobile: false,
	});
	await client.send("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "reduce" }],
	});
	const call = (method, args) =>
		client.eval(
			`window.pi.forEnvironment({kind:'local'}).${method}(${args === undefined ? "" : JSON.stringify(args)})`,
		);
	const cwd = join(instance.directory, "project");
	await promisify(execFile)("git", ["init", "-q", cwd], {
		timeout: 3000,
		env: {
			PATH: process.env.PATH,
			HOME: join(instance.directory, "home"),
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
		},
	});
	await call("setCacheWarming", { mode: "off" });
	await call("setCodemodeOnly", { only: false });
	await call("setCodemodeEnabled", { enabled: false });
	await call("setChannelWatchEnabled", { enabled: false });
	await call("addCustomProvider", {
		input: {
			id: "c05-chart-fixture",
			api: "openai-completions",
			apiKey: "private-fixture",
			baseUrl: `http://127.0.0.1:${report.modelPort}/v1`,
			models: [{ id: "fixture", contextWindow: 128000, maxTokens: 2048 }],
		},
	});
	await client.eval(
		`window.c05Trust=window.pi.forEnvironment({kind:'local'}).ensureProjectTrust({cwd:${JSON.stringify(cwd)}});true`,
	);
	const trust = await wait("private project trust", async () =>
		(await call("getPendingInteractions")).trust.find((item) => item.cwd === cwd),
	);
	await call("respondTrust", {
		requestId: trust.id,
		answer: trust.options.findIndex((item) => item.key === "trust"),
	});
	assert(await client.eval("window.c05Trust"));
	const session = await call("createSession", {
		options: { cwd, provider: "c05-chart-fixture", modelId: "fixture", thinkingLevel: "off" },
	});
	report.sessionFile = session.sessionFile;
	assert(session.sessionFile.startsWith(`${instance.agentDir}/`));
	const name = "C05 private chart acceptance";
	await call("setSessionName", { sessionId: session.sessionId, name });
	async function prompt(marker) {
		await call("prompt", {
			sessionId: session.sessionId,
			text: `${marker}: use show_chart once, then finish`,
		});
		await wait(`${marker} SDK completion`, async () => {
			const baseline = await call("getSessionBaseline", { sessionId: session.sessionId });
			return !baseline.transcript.agentActive && JSON.stringify(baseline).includes(`${marker}_DONE`);
		});
	}
	async function openFromSearch() {
		await click("document.querySelector('[data-session-search-toggle]')");
		await wait("search input", () => client.eval("!!document.querySelector('input[role=combobox]')"));
		await client.eval("document.querySelector('input[role=combobox]').focus();true");
		await client.send("Input.insertText", { text: name });
		await wait("saved session option", () =>
			client.eval(
				`[...document.querySelectorAll('[role=option]')].some(e=>e.textContent.includes(${JSON.stringify(name)}))`,
			),
		);
		await click(
			`[...document.querySelectorAll('[role=option]')].find(e=>e.textContent.includes(${JSON.stringify(name)}))`,
		);
		await wait("opened session", () =>
			client.eval(
				`document.querySelector('[data-session-page]')?.dataset.sessionId===${JSON.stringify(session.sessionId)}&&!document.documentElement.hasAttribute('data-session-slide')`,
			),
		);
	}
	await prompt("C05_POSITIVE");
	assert.match(JSON.stringify(receipts[0]), /Chart ready\./);
	report.executed = true;
	const entries = (await readFile(session.sessionFile, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const chart = entries.find(
		(entry) =>
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			entry.message.toolCallId === "c05-valid-chart",
	);
	assert.equal(chart?.message.isError, false);
	assert.deepEqual(chart?.message.details.chart.option, option);
	report.saved = true;
	await openFromSearch();
	await wait("real chart pixels", () => client.eval(pixels).then((result) => result.pass));
	const drawing = await capture(pixels);
	const originalText = await evidenceText(drawing.evidence);
	const original = JSON.parse(originalText);
	assert.equal(original.truncated, undefined);
	assert.equal(original.diagnostics.scope, "from-check-connection");
	assert.equal(original.preferences.viewport.width, 760);
	assert.equal(original.page.url, instance.page.url);
	await click("document.querySelector('button[aria-pressed]')");
	await wait("legend hides actual bars", () =>
		client.eval(pixels).then((result) => result.bars.length === 0),
	);
	await capture(
		`({pass:document.querySelector('button[aria-pressed]')?.getAttribute('aria-pressed')==='false'&&(${pixels}).bars.length===0})`,
	);
	await click("document.querySelector('button[aria-pressed]')");
	await wait("legend restores bars", () => client.eval(pixels).then((result) => result.pass));
	await prompt("C05_NEGATIVE");
	const messages = await call("getSessionMessages", { sessionId: session.sessionId });
	assert(
		messages.some(
			(message) =>
				message.role === "assistant" &&
				message.tools.some((tool) => tool.id === "c05-invalid-chart" && tool.isError),
		),
	);
	assert.equal(receipts.length, 2);
	assert.notEqual(JSON.stringify(receipts[1].content), JSON.stringify(receipts[0].content));
	// Deliberately false business assertion: invalid data must not render the requested fourth bar.
	report.failure = await capture(
		`(()=>{const drawing=${pixels};return {pass:drawing.bars.length===4,expected:4,actual:drawing.bars.length,scenario:'known rejected mixed data'}})()`,
		"failed",
	);
	assert.equal((await call("closeSession", { sessionId: session.sessionId })).closed, true);
	const reload = await check(
		instance.handle,
		{ ...preferences, reload: true },
		{ signal: controller.signal },
	);
	report.evidence.push(reload);
	assert.equal(reload.ok, true);
	assert.equal(
		(await call("getLoadedSessions")).some((item) => item.sessionId === session.sessionId),
		false,
	);
	await openFromSearch();
	await wait("reopened disk chart pixels", () => client.eval(pixels).then((result) => result.pass));
	await capture(pixels);
	assert.equal(requests, 4, "Reopening must not ask the model to redraw");
	assert.deepEqual(modelErrors, []);
	report.reopened = true;
	assert.equal(
		await evidenceText(drawing.evidence),
		originalText,
		"Reading evidence must not rerun the business",
	);
	report.ok = true;
} catch (error) {
	report.error = error.message;
	process.exitCode = 1;
} finally {
	client?.close();
	const cleanup = await Promise.allSettled([
		instance ? stop(instance.handle) : Promise.resolve(undefined),
		new Promise((resolve, reject) => {
			model.closeAllConnections();
			model.close((error) => (error ? reject(error) : resolve()));
		}),
	]);
	if (cleanup[0].status === "fulfilled") report.cleanup = cleanup[0].value?.cleanup;
	else report.cleanupError = cleanup[0].reason.message;
	report.modelClosed = cleanup[1].status === "fulfilled";
	if (!report.cleanup?.completed || !report.modelClosed) {
		report.ok = false;
		process.exitCode = 1;
	}
	report.requests = requests;
	if (instance) {
		try {
			if (report.failure) {
				const after = JSON.parse(await evidenceText(report.failure.evidence));
				assert.equal(after.business, "failed");
				assert.equal(after.ok, true);
				await readFile(after.screenshot);
				report.evidenceReadableAfterStop = true;
			}
			await writeFile(join(instance.directory, "chart-example.json"), JSON.stringify(report, null, 2), {
				mode: 0o600,
			});
		} catch (error) {
			report.ok = false;
			report.evidenceError = error.message;
			process.exitCode = 1;
		}
	}
	console.log(JSON.stringify(report));
}

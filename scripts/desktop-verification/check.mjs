import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { diagnosticUrl } from "./diagnostic-url.mjs";
import { openPage, readInstance, stop } from "./instance.mjs";

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const maxText = 200000;

function captureDiagnostics(client) {
	const data = {
		scope: "from-check-connection",
		startedAt: new Date().toISOString(),
		network: [],
		console: [],
		exceptions: [],
		omitted: { network: 0, console: 0, exceptions: 0 },
		privacy: "No headers, console arguments, exception messages or response bodies captured",
	};
	const requests = new Map();
	const append = (kind, value) => {
		if (data[kind].length >= 128) {
			data.omitted[kind]++;
			return false;
		}
		data[kind].push(value);
		return true;
	};
	client.on("Network.requestWillBeSent", (event) => {
		const value = { ...diagnosticUrl(event.request.url), method: event.request.method, type: event.type };
		if (append("network", value)) requests.set(event.requestId, value);
	});
	client.on("Network.responseReceived", (event) => {
		const value = requests.get(event.requestId);
		if (value) Object.assign(value, { status: event.response.status, mimeType: event.response.mimeType });
	});
	client.on("Network.loadingFailed", (event) => {
		const value = requests.get(event.requestId);
		if (value) value.failed = true;
	});
	client.on("Runtime.consoleAPICalled", (event) => {
		if (event.timestamp >= Date.parse(data.startedAt))
			append("console", { type: event.type, timestamp: event.timestamp });
	});
	client.on("Runtime.exceptionThrown", ({ timestamp, exceptionDetails: event }) => {
		if (timestamp >= Date.parse(data.startedAt))
			append("exceptions", {
				line: event.lineNumber,
				column: event.columnNumber,
				...diagnosticUrl(event.url),
			});
	});
	return data;
}

async function ready(client, state, signal) {
	const url = pathToFileURL(join(state.host, "out/renderer/index.html")).href;
	for (;;) {
		signal.throwIfAborted();
		const page =
			await client.eval(`({url:location.href,ready:document.documentElement?.dataset.appReady==='true',
			splash:!!document.querySelector('#splash'),width:innerWidth,height:innerHeight,
			theme:document.documentElement?.dataset.theme,dark:matchMedia('(prefers-color-scheme: dark)').matches,
			reducedMotion:matchMedia('(prefers-reduced-motion: reduce)').matches})`);
		assert.equal(page.url.split(/[?#]/)[0], url, "Page changed ownership");
		if (page.ready && !page.splash) return { ...page, ...diagnosticUrl(page.url) };
		await pause(100);
	}
}

export async function check(handle, options = {}, { signal } = {}) {
	assert(options && typeof options === "object" && !Array.isArray(options), "Invalid check options");
	const {
		viewport,
		theme,
		reducedMotion,
		expression,
		commands = [],
		reload = false,
		timeoutMs = 30000,
	} = options;
	assert(typeof reload === "boolean", "Invalid reload option");
	assert(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 90000, "Invalid check timeout");
	if (viewport)
		for (const key of ["width", "height"])
			assert(
				Number.isInteger(viewport[key]) && viewport[key] >= 300 && viewport[key] <= 4000,
				"Invalid viewport",
			);
	assert(theme === undefined || ["dark", "light"].includes(theme), "Invalid theme");
	assert(
		reducedMotion === undefined || typeof reducedMotion === "boolean",
		"Invalid reduced motion preference",
	);
	assert(
		expression === undefined || (typeof expression === "string" && expression.length <= 50000),
		"Invalid expression",
	);
	assert(Array.isArray(commands) && commands.length <= 20, "Too many CDP input commands");
	for (const command of commands)
		assert(
			/^(Input\.(insertText|dispatchMouseEvent|dispatchKeyEvent|dispatchTouchEvent|synthesizeScrollGesture)|Runtime\.evaluate)$/.test(
				command.method,
			),
			"Only page input/evaluation commands are supported",
		);
	const state = await readInstance(handle);
	const evidence = randomUUID();
	const directory = join(state.directory, "evidence");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	assert.equal(await realpath(directory), directory, "Evidence directory changed ownership");
	const record = {
		handle,
		evidence,
		phase: "connecting",
		ok: false,
		business: "not-checked",
		startedAt: new Date().toISOString(),
	};
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(new Error("Page check timed out")), timeoutMs);
	const cancelled = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
	let client;
	const close = () => client?.close();
	cancelled.addEventListener("abort", close, { once: true });
	try {
		cancelled.throwIfAborted();
		({ client } = await openPage(handle));
		cancelled.throwIfAborted();
		record.phase = "preferences";
		record.diagnostics = captureDiagnostics(client);
		await client.send("Page.enable");
		await client.send("Network.enable");
		await client.send("Runtime.enable");
		const before = (await client.send("Page.getFrameTree")).frameTree.frame;
		let loading = false;
		client.on("Page.frameStartedLoading", ({ frameId }) => {
			if (frameId === before.id) loading = true;
		});
		client.on("Page.frameStoppedLoading", ({ frameId }) => {
			if (frameId === before.id) loading = false;
		});
		const settle = async () => {
			while (loading) {
				cancelled.throwIfAborted();
				await pause(50);
			}
			return ready(client, state, cancelled);
		};
		await client.send("Emulation.setFocusEmulationEnabled", { enabled: true });
		if (viewport)
			await client.send("Emulation.setDeviceMetricsOverride", {
				...viewport,
				deviceScaleFactor: 1,
				mobile: false,
			});
		const features = [];
		if (theme) features.push({ name: "prefers-color-scheme", value: theme });
		if (reducedMotion !== undefined)
			features.push({ name: "prefers-reduced-motion", value: reducedMotion ? "reduce" : "no-preference" });
		if (features.length) await client.send("Emulation.setEmulatedMedia", { features });
		// Media listeners and React layout commit on actual frames, after CDP acknowledges the override.
		await client.eval(
			"new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))",
		);
		if (reload) {
			record.phase = "reloading";
			let loaded = false;
			const unsubscribe = client.on("Page.loadEventFired", () => {
				loaded = true;
			});
			try {
				await client.send("Page.reload");
				for (;;) {
					cancelled.throwIfAborted();
					const current = (await client.send("Page.getFrameTree")).frameTree.frame;
					if (loaded && current.loaderId !== before.loaderId) break;
					await pause(50);
				}
			} finally {
				unsubscribe();
			}
		}
		record.phase = "ready";
		record.page = await settle();
		record.commands = [];
		if (commands.length) record.phase = "commands";
		for (const command of commands) {
			cancelled.throwIfAborted();
			const params =
				command.method === "Runtime.evaluate"
					? { ...command.params, awaitPromise: true, returnByValue: true }
					: command.params;
			const result = await client.send(command.method, params);
			record.commands.push({ method: command.method, completed: !result.exceptionDetails });
			assert(!result.exceptionDetails, "Page input preparation failed");
			await settle();
		}
		if (expression !== undefined) {
			record.phase = "evaluating";
			record.evaluation = { loaderId: (await client.send("Page.getFrameTree")).frameTree.frame.loaderId };
			const result = await client.send("Runtime.evaluate", {
				expression,
				awaitPromise: true,
				returnByValue: true,
			});
			if (result.exceptionDetails) {
				record.business = "failed";
				record.failure = { phase: "evaluating", code: "BUSINESS_EXCEPTION" };
				record.error = {
					message: "Page evaluation threw",
					type: result.exceptionDetails.exception?.className ?? "Error",
				};
			} else {
				record.result = result.result?.value;
				if (typeof record.result?.pass === "boolean")
					record.business = record.result.pass ? "passed" : "failed";
			}
		}
		record.page = await settle();
		record.preferences = {
			viewport: { width: record.page.width, height: record.page.height },
			theme: record.page.theme,
			mediaColorScheme: record.page.dark ? "dark" : "light",
			reducedMotion: record.page.reducedMotion,
		};
		const current = (await client.send("Page.getFrameTree")).frameTree.frame;
		record.document = { beforeLoaderId: before.loaderId, loaderId: current.loaderId };
		if (record.evaluation && record.evaluation.loaderId !== current.loaderId) {
			record.invalidated = true;
			record.business = "not-checked";
			record.failure = { phase: "evaluating", code: "DOCUMENT_CHANGED" };
			record.error = { message: "Document changed during evaluation; result not applied" };
		}
		record.phase = "screenshot";
		const shot = await client.send("Page.captureScreenshot", { format: "png" });
		const after = (await client.send("Page.getFrameTree")).frameTree.frame;
		record.document.screenshotLoaderId = after.loaderId;
		assert(current.loaderId === after.loaderId && !loading, "Document changed during screenshot");
		assert.equal(
			after.url.split(/[?#]/)[0],
			pathToFileURL(join(state.host, "out/renderer/index.html")).href,
			"Page changed during screenshot",
		);
		cancelled.throwIfAborted();
		record.screenshot = join(directory, `${evidence}.png`);
		await writeFile(record.screenshot, Buffer.from(shot.data, "base64"), { mode: 0o600, flag: "wx" });
		cancelled.throwIfAborted();
		record.phase = record.invalidated ? "document-changed" : "completed";
		record.ok = !record.invalidated;
	} catch (error) {
		record.failure = { phase: record.phase, code: error.code ?? "CHECK_FAILED" };
		if (record.business === "passed") record.business = "not-checked";
		if (error.code === "CDP_TIMEOUT") deadline.abort(new Error("CDP request timed out"));
		record.phase = cancelled.aborted ? "cancelled" : "failed";
		record.error = {
			message: cancelled.aborted ? "Page check cancelled or timed out" : "Owned page check failed",
			code: error.code ?? "CHECK_FAILED",
		};
	} finally {
		clearTimeout(timer);
		cancelled.removeEventListener("abort", close);
		client?.close();
		if (cancelled.aborted) {
			record.ok = false;
			record.phase = "cancelled";
			record.cleanup = (await stop(handle)).cleanup;
		}
	}
	record.finishedAt = new Date().toISOString();
	let text = JSON.stringify(record, null, 2);
	if (text.length > maxText) {
		record.result = { truncated: true, note: "Evaluation result exceeded the evidence limit" };
		record.truncated = true;
		text = JSON.stringify(record, null, 2);
	}
	await writeFile(join(directory, `${evidence}.json`), text, { mode: 0o600, flag: "wx" });
	return {
		ok: record.ok,
		phase: record.phase,
		business: record.business,
		evidence,
		screenshot: record.screenshot,
		cleanup: record.cleanup,
		truncated: record.truncated === true,
		failedAt: record.failure?.phase,
	};
}

export async function readEvidence(handle, evidence, offset = 0, limit = 8000) {
	assert.match(evidence ?? "", /^[a-f0-9-]{36}$/, "Unknown evidence reference");
	assert(Number.isInteger(offset) && offset >= 0, "Invalid evidence offset");
	assert(Number.isInteger(limit) && limit > 0 && limit <= 16000, "Invalid evidence limit");
	const state = await readInstance(handle);
	const path = join(state.directory, "evidence", `${evidence}.json`);
	assert.equal(await realpath(path), path, "Evidence changed ownership");
	const text = Array.from(await readFile(path, "utf8"));
	assert(offset <= text.length, "Evidence offset exceeds captured content");
	const next = Math.min(text.length, offset + limit);
	return {
		ok: true,
		evidence,
		offset,
		next,
		total: text.length,
		hasMore: next < text.length,
		unit: "unicode-code-points",
		text: text.slice(offset, next).join(""),
	};
}

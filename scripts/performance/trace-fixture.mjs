import assert from "node:assert/strict";
import { mkdir, open, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { subagentHistory } from "./subagent-fixture.mjs";

const MiB = 1024 ** 2;

/** Sparse logical bytes exercise the real quota without filling the user's disk. */
export async function seedTraceDisk(agentDir, scenario) {
	if (!["startup", "cleanup"].includes(scenario)) return;
	const directory = join(agentDir, "sessions-subagents", "unopened-project", "traces");
	await mkdir(directory, { recursive: true });
	const ts = Date.now() - 31 * 86400000;
	const header = `${JSON.stringify({ ts, type: "trace_custom", kind: "fixture" })}\n`;
	if (scenario === "startup")
		for (let i = 0; i < 1000; i++)
			await writeFile(join(directory, `trace-old-${i}.jsonl`), header + " ".repeat(1024));
	const file = await open(join(directory, "trace-sparse.jsonl"), "wx");
	try {
		await file.writeFile(header);
		await file.truncate(8 * 1024 ** 3 + MiB);
	} finally {
		await file.close();
	}
}

export function traceHistory(...args) {
	const entries = subagentHistory(...args)
		.trim()
		.split("\n")
		.map(JSON.parse);
	const message = entries.findLast((e) => e.message?.role === "assistant").message;
	entries.push({
		type: "message",
		id: "detail-call",
		parentId: entries.at(-1).id,
		timestamp: "2026-01-02T00:00:00Z",
		message: {
			...message,
			content: [
				{ type: "text", text: "Selection stays readable" },
				{ type: "toolCall", id: "detail-read", name: "read", arguments: { path: "probe.txt" } },
			],
		},
	});
	entries.push({
		type: "message",
		id: "detail-result",
		parentId: "detail-call",
		timestamp: "2026-01-02T00:00:01Z",
		message: {
			role: "toolResult",
			toolCallId: "detail-read",
			toolName: "read",
			content: [{ type: "text", text: "Expanded tool remains open" }],
			isError: false,
			timestamp: 1001,
		},
	});
	return `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;
}

export async function installTraceFault(host, scenario) {
	const mode = scenario === "stalled-read" ? "stalled" : scenario;
	await host.main.eval(`(()=>{
		const traces=__perfBackend().traces;
		const d=globalThis.__traceMeasure={scenario:${JSON.stringify(scenario)},mode:${JSON.stringify(mode)},startupMs:${JSON.stringify(host.startupMs ?? null)},events:0,characters:0,tools:0,samples:[],initial:traces.snapshot()};
		d.append=traces.io.append;d.unlink=traces.io.unlink;d.record=traces.record;
		d.gate=new Promise(resolve=>{d.release=resolve});
		traces.io.append=async(...args)=>{if(d.mode==='stalled')await d.gate;else if(d.mode==='slow')await new Promise(r=>setTimeout(r,2000));return d.append(...args)};
		traces.io.unlink=async(...args)=>{if(d.mode==='cleanup')throw new Error('Isolated cleanup failure');return d.unlink(...args)};
		traces.record=function(...args){const e=args[1];if(e.type==='message_update'&&e.assistantMessageEvent.type==='toolcall_delta'){d.events++;d.characters+=e.assistantMessageEvent.delta.length}if(e.type==='tool_execution_end')d.tools++;return d.record.apply(this,args)};
		d.timer=setInterval(()=>{if(d.samples.length<4096)d.samples.push({at:Date.now(),events:d.events,characters:d.characters,tools:d.tools,...traces.snapshot()})},100);
		return true;
	})()`);
	if (scenario === "cleanup") {
		await seedTraceDisk(host.agentDir, scenario);
		await host.main.eval(
			`(()=>{const t=__perfBackend().traces;void t.start('fixture-old',${JSON.stringify(join(host.agentDir, "sessions-subagents", "unopened-project"))});void t.stop('fixture-old');return true})()`,
		);
	}
}

export async function warmTraceFault(host, model, scenario, wait, signal) {
	if (scenario.startsWith("stalled")) {
		model.setChunkDelay(2);
		if (scenario === "stalled-read") model.setRate(2000);
		await wait(
			"actual eight MiB diagnostic overflow",
			async () => {
				const s = await host.main.eval("__perfBackend().traces.snapshot()");
				return s.droppedEvents > 0 && s.queuedBytes + s.inFlightBytes > 7.8 * MiB;
			},
			signal,
			90000,
		);
		model.setChunkDelay(40);
		model.setRate(34);
	}
	if (scenario === "cleanup")
		await wait(
			"cleanup failure at actual eight GiB quota",
			async () => {
				const s = await host.main.eval("__perfBackend().traces.snapshot()");
				return s.diskBytes > 8 * 1024 ** 3 && s.droppedEvents > 0;
			},
			signal,
		);
	return host.main.eval(
		"({events:__traceMeasure.events,characters:__traceMeasure.characters,tools:__traceMeasure.tools,...__perfBackend().traces.snapshot()})",
	);
}

export async function recoverTraceFault(host, wait, signal) {
	await host.main.eval("(()=>{const d=__traceMeasure;d.mode='normal';d.release();return true})()");
	await wait(
		"diagnostic writer recovers",
		async () => {
			const s = await host.main.eval("__perfBackend().traces.snapshot()");
			return s.inventory === "ready" && s.queuedBytes < MiB && s.reservedDiskBytes === 0;
		},
		signal,
		30000,
	);
}

export async function finishTraceFault(host) {
	return host.main.eval(
		`(()=>{const d=__traceMeasure,t=__perfBackend().traces;clearInterval(d.timer);d.release();t.io.append=d.append;t.io.unlink=d.unlink;t.record=d.record;return {scenario:d.scenario,startupMs:d.startupMs,initial:d.initial,events:d.events,characters:d.characters,tools:d.tools,samples:d.samples,final:t.snapshot()}})()`,
	);
}

export async function inspectTraceBehavior(host, wait, signal) {
	const r = host.renderer;
	const point = await r.eval(
		"(()=>{const r=document.querySelector('.chat-scrollbar').getBoundingClientRect();return {x:r.left+r.width*.5,y:r.top+r.height*.4}})()",
	);
	// Under a stalled writer the parent keeps streaming throughout warmup. Its height can
	// push the previous tool outside the virtual window. Scroll back until it mounts.
	const selector = 'details[data-view-key^="tool:"][data-view-key*=":detail-call:"]';
	const detail = `document.querySelector(${JSON.stringify(selector)})`;
	await wait(
		"scroll back to the history tool",
		async () => {
			await r.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY: -250 });
			await new Promise((resolve) => setTimeout(resolve, 400));
			return r.eval(`!!${detail}`);
		},
		signal,
	);
	// A wheel acknowledgement can precede the scroll and a virtual row remount.
	// Make one real click only after the same summary is stable under the pointer.
	let toggle;
	await wait(
		"stable history tool summary",
		async () => {
			toggle = await r.eval(`(async()=>{
				const row=${detail},summary=row?.querySelector('summary');
				if(!summary)return null;
				summary.scrollIntoView({block:'center',behavior:'instant'});
				await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
				if(!summary.isConnected)return null;
				const b=summary.getBoundingClientRect();
				__subPerf.detailKey=row.dataset.viewKey;
				return {x:b.left+b.width/2,y:b.top+b.height/2};
			})()`);
			if (!toggle) return false;
			await r.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...toggle });
			await new Promise((resolve) => setTimeout(resolve, 120));
			return r.eval(`(()=>{
				const row=${detail},summary=row?.querySelector('summary');
				return row?.dataset.viewKey===__subPerf.detailKey &&
					summary?.contains(document.elementFromPoint(${toggle.x},${toggle.y})) && summary.matches(':hover');
			})()`);
		},
		signal,
	);
	await r.send("Input.dispatchMouseEvent", {
		type: "mousePressed",
		...toggle,
		button: "left",
		clickCount: 1,
	});
	await r.send("Input.dispatchMouseEvent", {
		type: "mouseReleased",
		...toggle,
		button: "left",
		clickCount: 1,
	});
	await wait(
		"history tool opened",
		() =>
			r.eval(
				"[...document.querySelectorAll('details')].some(d=>d.dataset.viewKey===__subPerf.detailKey&&d.open)",
			),
		signal,
	);
	await new Promise((resolve) => setTimeout(resolve, 400));
	await r.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY: -80 });
	await new Promise((resolve) => setTimeout(resolve, 400));
	await r.eval(
		"(()=>{const p=[...document.querySelectorAll('.markdown-body p')].find(n=>n.textContent==='Selection stays readable');if(!p)throw Error('History selection probe missing');p.scrollIntoView({block:'center'});return true})()",
	);
	await r.eval("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
	await r.eval(`(()=>{const e=document.querySelector('.chat-scrollbar'),box=e.getBoundingClientRect();
		const node=[...e.querySelectorAll('.markdown-body p')].find(n=>n.textContent==='Selection stays readable');if(!node)throw Error('History selection probe missing');const visible=node.getBoundingClientRect();if(!visible.width||visible.top<=box.top||visible.bottom>=box.bottom)throw Error('History paragraph not visible');
		const range=document.createRange();range.selectNodeContents(node);const s=getSelection();s.removeAllRanges();s.addRange(range);const b=range.getBoundingClientRect();if(!b.width||!b.height)throw Error('Selection has no geometry');
		window.__traceBehavior={node,text:s.toString(),anchor:b.top,top:e.scrollTop};return true})()`);
	await new Promise((resolve) => setTimeout(resolve, 1200));
	const retained = await r.eval(
		`(()=>{const b=__traceBehavior,s=getSelection(),e=document.querySelector('.chat-scrollbar'),t=__subPerf.m.diagTranscripts.getState().bySession[__subPerf.sid],detail=[...document.querySelectorAll('details')].find(d=>d.dataset.viewKey===__subPerf.detailKey);return {selection:s.toString()===b.text,connected:b.node.isConnected,detailOpen:!!detail?.open&&detail.isConnected,positionDelta:Math.abs(e.scrollTop-b.top),anchorDelta:Math.abs(s.getRangeAt(0).getBoundingClientRect().top-b.anchor),awayFromBottom:e.scrollHeight-e.clientHeight-e.scrollTop>50,parentStreaming:!!t.streaming?.text.includes('PERF_PARENT_STREAM')}})()`,
	);
	assert(
		retained.selection &&
			retained.connected &&
			retained.detailOpen &&
			retained.awayFromBottom &&
			retained.parentStreaming &&
			retained.anchorDelta < 2 &&
			retained.positionDelta < 2,
		`Live progress preserves selected history and expanded tool: ${JSON.stringify(retained)}`,
	);
	const child = await r.eval(
		"(async()=>{const d=__subPerf,s=d.m.diagSessions.getState(),run=d.m.diagTranscripts.getState().bySession[d.sid].subagents.find(x=>x.title==='Live delegate 1');d.previousActivity=run.activity?.lastActivityAt??0;await s.openSubagentSession(run.sessionFile);const state=d.m.diagSessions.getState();d.child=state.activeSessionId;return {readOnly:state.sessions.find(x=>x.sessionId===d.child)?.readOnly}})()",
	);
	assert(child.readOnly, "Child inspection is read-only");
	await wait(
		"progress while inspecting child",
		() =>
			r.eval(
				"__subPerf.m.diagTranscripts.getState().bySession[__subPerf.sid].subagents.find(x=>x.title==='Live delegate 1').activity.lastActivityAt>__subPerf.previousActivity",
			),
		signal,
		25000,
	);
	const returned = await r.eval(
		"(async()=>{const d=__subPerf,s=d.m.diagSessions.getState();if(s.activeSessionId!==d.child)throw Error('Background progress stole focus');return {ok:await s.returnToParent(d.child),parent:d.m.diagSessions.getState().activeSessionId===d.sid}})()",
	);
	assert(returned.ok && returned.parent);
	return { retained, child, returned };
}

export async function verifyTraceFiles(cwd, content, runs, parentSessionDir) {
	const files = (await readdir(cwd)).filter((name) => name.startsWith("trace-write-"));
	if (content) {
		assert(files.length >= 5, "Each real delegate must successfully write a complete file");
		for (const file of files) assert.equal(await readFile(join(cwd, file), "utf8"), content);
	}
	for (const run of runs) {
		const rows = (await readFile(run.sessionFile, "utf8")).trim().split("\n").map(JSON.parse);
		const results = rows.filter((row) => row.message?.role === "toolResult");
		assert(
			results.length > 0 && results.every((row) => !row.message.isError),
			"Persisted actual tool results must succeed",
		);
	}
	let traceRows = 0,
		gapRows = 0,
		traceBytes = 0;
	for (const folder of new Set(
		[parentSessionDir, ...runs.map((run) => dirname(run.sessionFile))].map((dir) => join(dir, "traces")),
	)) {
		for (const file of await readdir(folder)) {
			const data = await readFile(join(folder, file));
			traceBytes += data.length;
			for (const line of data.toString("utf8").trim().split("\n").filter(Boolean)) {
				const row = JSON.parse(line);
				traceRows++;
				if (row.type === "trace_gap") gapRows++;
			}
		}
	}
	return {
		traceRows,
		gapRows,
		traceBytes,
		completedFiles: files.length,
		completedBytes: files.length * Buffer.byteLength(content ?? ""),
		childHistories: runs.length,
	};
}

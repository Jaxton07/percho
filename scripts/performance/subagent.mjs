import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { outputDigest } from "../desktop-verification/artifacts.mjs";
import { createCheckpoint } from "./checkpoint.mjs";
import { desktopOverrides, withDesktop } from "./desktop.mjs";
import { validateWorkPath } from "./paths.mjs";
import { SUBAGENT_PROVIDER, subagentHistory } from "./subagent-fixture.mjs";
import { subagentModel } from "./subagent-model.mjs";
import {
	finishTraceFault,
	inspectTraceBehavior,
	installTraceFault,
	recoverTraceFault,
	seedTraceDisk,
	traceHistory,
	verifyTraceFiles,
	warmTraceFault,
} from "./trace-fixture.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? 0;
async function wait(label, test, signal, timeout = 45000) {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		signal?.throwIfAborted();
		if (await test()) return;
		await pause(30);
	}
	throw new Error(`Subagent performance: ${label} timed out`);
}

export async function runSubagent({
	repo,
	runDir,
	profile,
	env,
	signal,
	cleanupResults,
	traceScenario,
	launches,
}) {
	const full = profile === "full";
	const parameters = {
		launches: launches ?? (full ? 3 : 1),
		snapshots: traceScenario ? [1500] : full ? [500, 1500, 3500] : [3500],
		rates: traceScenario ? [34] : [25, 34],
		interactions: 220,
		durationMs: 10000,
		centralAnimation: "absent",
		workers: 5,
		historicalWorkers: 30,
		inputDelivery: "ordered-concurrent-pair",
		...(traceScenario ? { traceScenario } : {}),
	};
	const artifact = traceScenario ? `trace-resources-${traceScenario}` : "subagent";
	const root = join(runDir, "work", artifact);
	await mkdir(root, { mode: 0o700 });
	const checkpoint = createCheckpoint(join(runDir, "raw", `${artifact}.json`));
	const samples = [];
	let viewport;
	let inProgress;
	const save = (status) =>
		checkpoint.save({
			version: 2,
			status,
			mode: "built-renderer",
			parameters,
			viewport,
			samples,
			inProgress,
		});
	await save("running");
	try {
		for (let launch = 1; launch <= parameters.launches; launch++) {
			const writeContent =
				traceScenario && !traceScenario.endsWith("-read")
					? (await readFile(join(repo, "packages/backend/src/session/traces.ts"), "utf8")).repeat(8)
					: undefined;
			const model = await subagentModel({ writeContent, streamParent: !!traceScenario });
			try {
				await withDesktop(
					{
						repo,
						directory: join(root, `launch-${launch}`),
						kind: "subagent",
						env: desktopOverrides(env),
						signal,
						cleanupResults,
						beforeLaunch:
							traceScenario === "startup" ? (host) => seedTraceDisk(host.agentDir, traceScenario) : undefined,
					},
					async (host) => {
						const { renderer: r, main } = host;
						// Read explicit completion, rather than CDP awaitPromise during renderer GC.
						const evaluateSync = async (client, expression) => {
							const response = await client.send("Runtime.evaluate", { expression, returnByValue: true });
							assert(!response.exceptionDetails, response.exceptionDetails?.text);
							return response.result?.value;
						};
						main.eval = (expression) => evaluateSync(main, expression);
						r.eval = async (expression) => {
							await r.send("Runtime.evaluate", {
								expression: `(()=>{window.__subPerfCall={pending:true};window.__subPerfPending=Promise.resolve().then(()=>(${expression})).then(value=>{window.__subPerfCall={value}},error=>{window.__subPerfCall={error:String(error)}});return true})()`,
								returnByValue: true,
							});
							const deadline = Date.now() + 30000;
							for (;;) {
								const result = await evaluateSync(r, "window.__subPerfCall");
								if (!result.pending) {
									assert(!result.error, result.error);
									return result.value;
								}
								assert(Date.now() < deadline, "Subagent evaluation timed out");
								await pause(2);
							}
						};
						const call = (method, args) =>
							r.eval(
								`window.pi.forEnvironment({kind:'local'}).${method}(${args === undefined ? "" : JSON.stringify(args)})`,
							);
						if (traceScenario) await installTraceFault(host, traceScenario);
						const cwd = join(host.agentDir, "..", "project");
						await mkdir(cwd);
						await writeFile(join(cwd, "probe.txt"), "Synthetic read result\n");
						new ProjectTrustStore(host.agentDir).set(cwd, true);
						for (const [method, args] of [
							["setCacheWarming", { mode: "off" }],
							["setCodemodeOnly", { only: false }],
							["setCodemodeEnabled", { enabled: false }],
							["setChannelWatchEnabled", { enabled: false }],
							["setSubagentPreferBuiltin", { enabled: true }],
						])
							await call(method, args);
						await call("addCustomProvider", {
							input: {
								id: SUBAGENT_PROVIDER,
								api: "openai-completions",
								apiKey: "private-fixture",
								baseUrl: model.url,
								models: [
									{ id: "fixture", contextWindow: traceScenario ? 8_000_000 : 128000, maxTokens: 2048 },
								],
							},
						});
						await r.eval(
							`(async()=>{window.__subPerf={m:await import(${JSON.stringify(host.moduleFile)})};const p=__subPerf.m.diagPrefs;if('centerOrbEnabled' in p.getState())p.setState({centerOrbEnabled:false});p.setState({sidebarCollapsed:true});window.resizeTo(1440,960);return true})()`,
						);
						await r.send("Performance.enable");
						await r.send("Emulation.setDeviceMetricsOverride", {
							width: 1440,
							height: 860,
							deviceScaleFactor: 2,
							mobile: false,
						});
						await r.send("Emulation.setEmulatedMedia", {
							features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
						});
						await r.eval("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
						const currentViewport = await r.eval(
							"({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})",
						);
						if (viewport) assert.deepEqual(currentViewport, viewport);
						viewport = currentViewport;
						const idleFrames = await r.eval(
							"new Promise(resolve=>{const frames=[];let last;const tick=t=>{if(last)frames.push(t-last);last=t;if(frames.length===60)resolve(frames);else requestAnimationFrame(tick)};requestAnimationFrame(tick)})",
						);
						const refreshPeriodMs = percentile(idleFrames, 0.5);
						const buildHash = await outputDigest(host.hostDir);
						for (const snapshots of parameters.snapshots)
							for (const rate of parameters.rates) {
								signal?.throwIfAborted();
								model.configure(rate);
								const sid = `subagent-performance-${snapshots}-${rate}`;
								const file = join(host.agentDir, "sessions", `${sid}.jsonl`);
								await mkdir(join(host.agentDir, "sessions"), { recursive: true });
								await writeFile(file, (traceScenario ? traceHistory : subagentHistory)(cwd, snapshots, sid), {
									flag: "wx",
									mode: 0o600,
								});
								await r.eval(
									`(async()=>{const d=__subPerf;const opened=await d.m.diagSessions.getState().openFromHistory(${JSON.stringify(file)});d.sid=opened.meta.sessionId;return true})()`,
								);
								await wait(
									"history ready",
									() =>
										r.eval(
											"__subPerf.m.diagHistoryReady(__subPerf.sid)&&!!document.querySelector('.chat-scrollbar')",
										),
									signal,
								);
								await main.eval(
									`(()=>{const b=__perfBackend(),group=b.subagentGroups.get(b.registry.get(${JSON.stringify(sid)}).modeRef);if(!group)throw new Error('Missing real subagent group');const original=group.snapshot;const delay=process.getBuiltinModule('perf_hooks').monitorEventLoopDelay({resolution:5});globalThis.__subMeasure={group,original,times:[],delay};group.snapshot=function(parent){const t=performance.now();try{return original.call(this,parent)}finally{__subMeasure.times.push(performance.now()-t)}};delay.enable();return true})()`,
								);
								await r.eval(
									`(()=>{const d=__subPerf;d.received=0;d.frames=[];d.tasks=[];d.last=0;d.off=d.m.diagApi({kind:'local'}).onEvent(e=>{if(e.sessionId===d.sid&&e.event.type==='subagent_update')d.received++});d.observer=new PerformanceObserver(l=>d.tasks.push(...l.getEntries().map(e=>e.duration)));d.observer.observe({entryTypes:['longtask']});const tick=t=>{if(d.last)d.frames.push(t-d.last);d.last=t;d.raf=requestAnimationFrame(tick)};d.raf=requestAnimationFrame(tick);d.started=performance.now();return true})()`,
								);
								await call("prompt", {
									sessionId: sid,
									text: "PERF_START: delegate five tasks and continue",
								});
								await wait(
									"five live workers",
									() =>
										r.eval(
											"(__subPerf.m.diagTranscripts.getState().bySession[__subPerf.sid]?.subagents??[]).filter(x=>x.title?.startsWith('Live delegate')&&['running','waiting'].includes(x.status)).length===5",
										),
									signal,
								);
								const traceWarm = traceScenario
									? await warmTraceFault(host, model, traceScenario, wait, signal)
									: undefined;
								const behavior = traceScenario ? await inspectTraceBehavior(host, wait, signal) : undefined;
								const expanded = snapshots === 1500 || rate === 34;
								if (expanded)
									await r.eval(
										"document.querySelector('[data-subagent-panel] button[aria-expanded=false]')?.click()",
									);
								await wait(
									"panel transition",
									() =>
										r.eval(
											"[...document.querySelector('[data-subagent-panel] fieldset').getAnimations()].every(a=>a.playState==='finished')",
										),
									signal,
								);
								const startup = await r.eval(
									"(()=>{const d=__subPerf;const result={frames:d.frames,longTasks:d.tasks,elapsedMs:performance.now()-d.started,received:d.received};d.frames=[];d.tasks=[];d.last=0;d.received=0;return result})()",
								);
								const startupMain = await main.eval(
									"(()=>{const d=__subMeasure;const times=d.times;d.times=[];d.delay.reset();return {times}})()",
								);
								const traceBefore = traceScenario
									? await main.eval(
											"({events:__traceMeasure.events,characters:__traceMeasure.characters,tools:__traceMeasure.tools,...__perfBackend().traces.snapshot()})",
										)
									: undefined;
								const hover = await r.eval(
									"(()=>{const r=document.querySelector('[data-subagent-panel] button').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()",
								);
								const point = await r.eval(
									"(()=>{const e=document.querySelector('.chat-scrollbar');const r=e.getBoundingClientRect();return {x:r.left+r.width*.55,y:r.top+r.height*.4}})()",
								);
								const collectInputs = async (count, durationMs) => {
									const interactions = [];
									const began = performance.now();
									for (let i = 0; i < count || performance.now() - began < durationMs; i++) {
										signal?.throwIfAborted();
										const start = performance.now();
										const wheel = r.send("Input.dispatchMouseEvent", {
											type: "mouseWheel",
											...point,
											deltaX: 0,
											deltaY: i % 40 < 20 ? -65 : 65,
										});
										const move = r.send("Input.dispatchMouseEvent", {
											type: "mouseMoved",
											...(i % 2 ? point : hover),
										});
										// Preserve wire order without adding a compositor acknowledgement between inputs.
										await Promise.all([wheel, move]);
										const dispatchedAt = performance.now();
										const feedback = await r.eval(
											"new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve({position:document.querySelector('.chat-scrollbar').scrollTop,hovered:document.querySelector('[data-subagent-panel] button')?.matches(':hover'),active:(__subPerf.m.diagTranscripts.getState().bySession[__subPerf.sid]?.subagents??[]).filter(x=>x.title?.startsWith('Live delegate')&&x.status==='running').length}))))",
										);
										interactions.push({
											at: Date.now(),
											ms: performance.now() - start,
											dispatchMs: dispatchedAt - start,
											feedbackMs: performance.now() - dispatchedAt,
											...feedback,
										});
										await pause(Math.max(0, 40 - (performance.now() - start)));
									}
									return interactions;
								};
								const collectorDelay = monitorEventLoopDelay({ resolution: 5 });
								const collectorCpu = process.cpuUsage();
								collectorDelay.enable();
								const interactions = await collectInputs(parameters.interactions, parameters.durationMs);
								collectorDelay.disable();
								const inputMeasurements = {
									collector: {
										maxDelayMs: collectorDelay.max / 1e6,
										p95DelayMs: collectorDelay.percentile(95) / 1e6,
										cpuUsageUs: process.cpuUsage(collectorCpu),
									},
									main: await main.eval(
										"({maxDelayMs:__subMeasure.delay.max/1e6,p95DelayMs:__subMeasure.delay.percentile(95)/1e6})",
									),
								};
								const readUi = () =>
									r.eval(
										"(()=>{const d=__subPerf;d.tasks.push(...d.observer.takeRecords().map(e=>e.duration));return {frames:d.frames,longTasks:d.tasks,received:d.received,rows:document.querySelectorAll('[data-chat-row-key]').length,hidden:document.hidden}})()",
									);
								const ui = await readUi();
								const traceDuring = traceScenario
									? await main.eval(
											"({events:__traceMeasure.events,characters:__traceMeasure.characters,tools:__traceMeasure.tools,...__perfBackend().traces.snapshot()})",
										)
									: undefined;
								inProgress = {
									inputMeasurements,
									launch,
									snapshots,
									rate,
									ui,
									interactions,
									traceBefore,
									traceDuring,
									behavior,
								};
								await save("running");
								let recovery;
								if (traceScenario && ["slow", "stalled", "stalled-read", "cleanup"].includes(traceScenario)) {
									await recoverTraceFault(host, wait, signal);
									await r.eval(
										"(()=>{const d=__subPerf;d.frames=[];d.tasks=[];d.last=0;d.received=0;return true})()",
									);
									const inputs = await collectInputs(parameters.interactions, parameters.durationMs);
									recovery = {
										interactions: inputs,
										...(await readUi()),
										snapshot: await main.eval("__perfBackend().traces.snapshot()"),
									};
									assert(inputs.every((x) => x.active === 5));
								}
								await r.eval(
									"(()=>{const d=__subPerf;cancelAnimationFrame(d.raf);d.observer.disconnect();d.off();return true})()",
								);
								if (!writeContent) assert(ui.received > 100, "Real progress events must arrive");
								if (writeContent)
									assert(
										traceDuring.events > traceBefore.events + 100 &&
											traceDuring.characters > traceBefore.characters + 100000,
										"Actual SDK arguments progress during diagnostic fault",
									);
								if (traceScenario?.startsWith("stalled"))
									assert(
										traceDuring.droppedEvents > traceBefore.droppedEvents,
										"Diagnostic drops must continue during actual full-buffer input sampling",
									);
								assert(
									interactions.every((x) => x.active === 5),
									"Workers must remain active throughout every input sample",
								);
								assert(
									interactions.some((x) => x.hovered) && interactions.some((x) => !x.hovered),
									"Real mouse must change hover feedback",
								);
								assert(
									new Set(interactions.map((x) => Math.round(x.position))).size > 5,
									"Real wheel must move history",
								);
								model.release();
								await wait(
									"settled delegates",
									() =>
										r.eval(
											"(__subPerf.m.diagTranscripts.getState().bySession[__subPerf.sid]?.subagents??[]).filter(x=>x.title?.startsWith('Live delegate')&&x.status==='done').length===5",
										),
									signal,
								);
								const projection = await main.eval(
									`(()=>{const d=__subMeasure;d.delay.disable();const parent=d.group.boundParent;const batch=[];for(let i=0;i<31;i++){const t=performance.now();d.original.call(d.group,parent);batch.push(performance.now()-t)}d.group.snapshot=d.original;return {times:d.times,batch,eventLoopMaxMs:d.delay.max/1e6,eventLoopP95Ms:d.delay.percentile(95)/1e6}})()`,
								);
								const settledInteractions = await collectInputs(80, 0);
								assert(settledInteractions.every((sample) => sample.active === 0));
								const saved = (await readFile(file, "utf8")).trim().split("\n").map(JSON.parse);
								const liveSnapshots = saved.filter(
									(entry) =>
										entry.customType === "percho-ui-result" &&
										entry.data.payload.kind === "subagent" &&
										entry.data.payload.runs.some((run) => run.title?.startsWith("Live delegate")),
								);
								const checkpointCount = liveSnapshots.length;
								const checkpointBytes = liveSnapshots.reduce(
									(n, row) => n + Buffer.byteLength(JSON.stringify(row)) + 1,
									0,
								);
								if (!writeContent)
									assert(
										checkpointCount > 0 && checkpointCount < ui.received / 2,
										"Live progress must be coalesced on disk",
									);
								const latest = new Map();
								for (const entry of saved)
									if (entry.customType === "percho-ui-result" && entry.data.payload.kind === "subagent")
										for (const run of entry.data.payload.runs) latest.set(run.shortId, run);
								assert.equal(
									[...latest.values()].filter(
										(run) => run.title?.startsWith("Live delegate") && run.status === "done",
									).length,
									5,
									"Real persisted terminal states",
								);
								model.check();
								const trace = traceScenario ? await finishTraceFault(host) : undefined;
								const actualFiles = traceScenario
									? await verifyTraceFiles(
											cwd,
											writeContent,
											[...latest.values()].filter((run) => run.title?.startsWith("Live delegate")),
											// The SDK writes traces in its project session directory, even for a flat fixture.
											validateWorkPath(
												repo,
												await main.eval("__subMeasure.group.boundParent.sessionManager.getSessionDir()"),
											),
										)
									: undefined;
								if (traceScenario) {
									await r.eval(
										"(async()=>{const d=__subPerf;d.m.diagSessions.getState().activateNewSessionDraft();await d.m.diagSessions.getState().closeSession(d.sid);return true})()",
									);
									await r.eval(
										`(async()=>{await __subPerf.m.diagSessions.getState().openFromHistory(${JSON.stringify(file)});return true})()`,
									);
									await wait(
										"reopened terminal reports",
										() =>
											r.eval(
												"__subPerf.m.diagHistoryReady(__subPerf.sid)&&(__subPerf.m.diagTranscripts.getState().bySession[__subPerf.sid]?.subagents??[]).filter(x=>x.title?.startsWith('Live delegate')&&x.status==='done'&&x.report?.includes('PERF_REPORT')).length===5",
											),
										signal,
									);
								}
								const sample = {
									checkpointCount,
									checkpointBytes,
									inputMeasurements,
									traceWarm,
									traceBefore,
									traceDuring,
									trace,
									actualFiles,
									behavior,
									recovery,
									status: "passed",
									launch,
									snapshots,
									rate,
									expanded,
									buildHash,
									...ui,
									projection,
									startup,
									startupMain,
									interactions,
									settledInteractions,
									inputP95Ms: percentile(
										interactions.map((x) => x.ms),
										0.95,
									),
									frameP95Ms: percentile(ui.frames, 0.95),
									refreshPeriodMs,
									idleFrames,
									projectionP95Ms: percentile(projection.batch, 0.95),
									batch31Ms: projection.batch.reduce((a, b) => a + b, 0),
								};
								samples.push(sample);
								inProgress = undefined;
								await save("running");
								console.log(
									JSON.stringify({
										launch,
										snapshots,
										rate,
										inputP95Ms: sample.inputP95Ms,
										projectionP95Ms: sample.projectionP95Ms,
										batch31Ms: sample.batch31Ms,
									}),
								);
								await r.eval(
									"(async()=>{const d=__subPerf;d.m.diagSessions.getState().activateNewSessionDraft();await d.m.diagSessions.getState().closeSession(d.sid);return true})()",
								);
							}
					},
				);
			} finally {
				await model.close();
			}
		}
		await save("passed");
	} catch (error) {
		await save("failed");
		throw error;
	}
	const hash = createHash("sha256");
	for (const name of ["subagent", "subagent-fixture", "subagent-model"])
		hash.update(await readFile(join(repo, `scripts/performance/${name}.mjs`)));
	return {
		status: "passed",
		contract: { version: 2, mode: "built-renderer", fixtureHash: hash.digest("hex"), parameters, viewport },
		metrics: samples.flatMap((s) =>
			["inputP95Ms", "frameP95Ms", "projectionP95Ms", "batch31Ms", "checkpointCount", "checkpointBytes"].map(
				(name) => ({
					name: `${s.snapshots}.${s.rate}.${s.launch}.${name}`,
					value: s[name],
					unit: name === "checkpointCount" ? "count" : name === "checkpointBytes" ? "bytes" : "ms",
					lowerIsBetter: true,
				}),
			),
		),
		rawFiles: [`raw/${artifact}.json`],
		notes: [
			"Real SDK progress and persistence; loopback model fixture. Numeric budgets are reported, not inferred from execution success.",
		],
	};
}

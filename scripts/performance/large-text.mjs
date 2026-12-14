import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { createCheckpoint, safeErrorMessage } from "./checkpoint.mjs";
import { desktopOverrides, withDesktop } from "./desktop.mjs";
import { validateRunOwner, validateWorkPath } from "./paths.mjs";

const PROFILES = { quick: { warmup: 1, rounds: 3 }, full: { warmup: 2, rounds: 5 } };
const BODY_SIZE = 4718592;
const PATTERN = "Synthetic output. ";
const SESSION_ID = "switch-diagnostic-large-turn";
const TWO_FRAMES = "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))";
const sha = (text) => createHash("sha256").update(text).digest("hex");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Same 20 final groups in both cases. Only the number of intermediate checkpoints differs.
function addDelegations(entries, timestamp, dense) {
	let parentId = "e1";
	for (let i = 0; i < 20; i++) {
		const id = `call${i}`,
			source = `s${i}`;
		entries.push({
			type: "message",
			id: source,
			parentId,
			timestamp,
			message: {
				...entries[2].message,
				content: [{ type: "toolCall", id, name: "subagent", arguments: {} }],
				stopReason: "toolUse",
			},
		});
		parentId = source;
		const count = dense ? 361 + (i < 4 ? 1 : 0) : 1;
		for (let j = 0; j < count; j++) {
			const runs = Array.from({ length: 4 }, (_, index) => ({
				agent: "synthetic",
				index,
				shortId: `probe-${i}-${index}`,
				task: "合成任务 ".repeat(420),
				status: j === count - 1 ? "done" : "running",
				round: 1,
				tokens: j === count - 1 ? 1000 : j,
			}));
			const key = `snapshot${i}-${j}`;
			entries.push({
				id: key,
				type: "custom",
				customType: "percho-ui-result",
				parentId,
				timestamp,
				data: {
					version: 1,
					order: 0,
					timestamp: j,
					sourceEntryId: source,
					toolCallId: id,
					rootToolCallId: id,
					payload: { kind: "subagent", runs },
				},
			});
			parentId = key;
		}
		entries.push({
			type: "message",
			id: `t${i}`,
			parentId,
			timestamp,
			message: {
				timestamp: 4,
				role: "toolResult",
				toolName: "subagent",
				toolCallId: id,
				isError: false,
				content: [{ type: "text", text: "ok" }],
			},
		});
		parentId = `t${i}`;
	}
}
function largeTextFixture(cwd, scenario = "prose") {
	const body =
		scenario !== "prose"
			? PATTERN.repeat(10)
			: PATTERN.repeat(Math.ceil(BODY_SIZE / PATTERN.length)).slice(0, BODY_SIZE);
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const timestamp = "2026-01-01T00:00:00.000Z";
	const entries = [
		{ type: "session", version: 3, id: SESSION_ID, timestamp, cwd },
		{
			type: "message",
			id: "e0",
			parentId: null,
			timestamp,
			message: { timestamp: 1, role: "user", content: [{ type: "text", text: "Synthetic task 0" }] },
		},
		{
			type: "message",
			id: "e1",
			parentId: "e0",
			timestamp,
			message: {
				timestamp: 2,
				role: "assistant",
				content: [{ type: "text", text: body }],
				stopReason: "stop",
				usage,
				api: "openai-completions",
				provider: "synthetic",
				model: "synthetic",
			},
		},
	];
	if (scenario !== "prose") {
		entries[0].id = scenario;
		addDelegations(entries, timestamp, scenario === "dense");
	}
	return {
		body,
		bodyHash: sha(body),
		fixtureHash: sha(JSON.stringify({ schema: 1, body, user: "Synthetic task 0", role: "assistant" })),
		jsonl: `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
	};
}
export function createLargeTextFixture(cwd) {
	return largeTextFixture(cwd).jsonl;
}
export async function runLargeText({ repo, runDir, profile, env = {}, signal, cleanupResults = [] }) {
	const config = PROFILES[profile];
	assert(config, "Unknown large-text profile");
	const root = validateWorkPath(repo, join(runDir, "work/large-text"));
	assert.equal(env.PERCHO_PERF_RUN_DIR, runDir, "Performance run directory mismatch");
	validateRunOwner(repo, runDir, env.PERCHO_PERF_OWNER);
	const directory = join(root, "host-run");
	const cwd = validateWorkPath(repo, join(root, "project"));
	await mkdir(cwd, { recursive: true, mode: 0o700 });
	const fixture = largeTextFixture(cwd);
	const renderedBody = fixture.body.trimEnd();
	const renderedBodyHash = sha(renderedBody);
	const rawFile = join(runDir, "raw/large-text.json");
	const records = [];
	let viewport,
		current,
		stopped = false;
	const checkpoint = createCheckpoint(rawFile);
	const save = async (status, error) => {
		const data = {
			version: 2,
			status,
			profile,
			viewport,
			fixtureHash: fixture.fixtureHash,
			bodyHash: fixture.bodyHash,
			bodyCharacters: fixture.body.length,
			renderedBodyHash,
			renderedBodyCharacters: renderedBody.length,
			samples: records,
			...(error ? { error: safeErrorMessage(error) } : {}),
		};
		await checkpoint.save(data);
	};
	await save("running");
	try {
		await withDesktop(
			{
				repo,
				directory,
				kind: "large-text",
				env: desktopOverrides(env),
				signal,
				cleanupResults,
			},
			async (host) => {
				if (!cleanupResults.includes(host.cleanupResult)) cleanupResults.push(host.cleanupResult);
				const { renderer, main, moduleFile } = host;
				const agentDir = join(directory, "agent");
				assert.equal(host.agentDir, agentDir, "Unexpected large-text agent directory");
				const storage = await renderer.eval("window.pi.storageStartupGet()");
				assert.equal(storage.phase, "launching", "Private storage startup did not complete");
				assert.equal(storage.target, agentDir, "Storage target is not the isolated agent directory");
				assert.equal(storage.source, null, "Large-text must not import any existing storage");
				assert.equal(await main.eval("process.env.PI_CODING_AGENT_DIR"), agentDir, "Unexpected SDK root");
				// Seed a managed session after storage startup, not an external history file.

				const loadedSessions = "globalThis.__perfBackend().getLoadedSessions()";
				assert.equal(
					await main.eval(`${loadedSessions}.length`),
					0,
					"Private host already has loaded sessions",
				);
				assert.equal((await host.backendStats()).views, 0, "Private host already has source views");
				await renderer.eval(`(async()=>{
					window.__perfLargeText=await import(${JSON.stringify(moduleFile)});
					window.resizeTo(1440,960);
					return true;
				})()`);
				await renderer.eval(TWO_FRAMES);
				viewport = await renderer.eval("({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})");
				for (const scenario of ["prose", "sparse", "dense"]) {
					const sessionId = scenario === "prose" ? SESSION_ID : scenario;
					const file = validateWorkPath(repo, join(agentDir, "sessions", `${sessionId}.jsonl`));
					await mkdir(dirname(file), { recursive: true, mode: 0o700 });
					await writeFile(
						file,
						scenario === "prose" ? fixture.jsonl : largeTextFixture(cwd, scenario).jsonl,
						{ flag: "wx", mode: 0o600 },
					);
					const fileArg = JSON.stringify(file);
					const idArg = JSON.stringify(sessionId);
					for (let index = 0; index < config.warmup + config.rounds; index++) {
						signal?.throwIfAborted();
						if (scenario !== "prose")
							await main.eval(
								`(()=>{let last=performance.now();const sample=globalThis.__reopen={lag:0};sample.timer=setInterval(()=>{const now=performance.now();sample.lag=Math.max(sample.lag,now-last-10);last=now},10);return true})()`,
							);
						await renderer.eval(`(()=>{
      window.__perfLargeOpen=null;
						(async()=>{
							const m=window.__perfLargeText;
							m.diagSessions.getState().activateNewSessionDraft();
							await ${TWO_FRAMES};
							const t=performance.now();
							const opened=await m.diagSessions.getState().openFromHistory(${fileArg});
							const navigation=performance.now()-t;
							if(!opened?.ok)throw new Error('History open failed');
							if(!opened.latest)throw new Error('openFromHistory superseded');
							const {sessionId:id,sessionFile}=opened.meta;
							while(true){
								if(performance.now()-t>15000)throw new Error('History and editable composer not ready');
								const page=document.querySelector('[data-session-page]');
								const editor=page?.querySelector('.composer-editor[contenteditable="true"]');
								if(m.diagHistoryReady(id)&&page?.dataset.sessionId===id&&
									page.querySelector('[data-chat-column]')&&editor?.isContentEditable)break;
								await new Promise(r=>setTimeout(r,20));
							}
							const ready=performance.now()-t;
							await ${TWO_FRAMES};
							return {id,sessionFile,navigation,ready,firstPaint:performance.now()-t,elements:document.querySelectorAll('*').length};
						})().then(value=>window.__perfLargeOpen={value},error=>window.__perfLargeOpen={error:error?.message||String(error)});
						return true;
					})()`);
						let opened;
						const openingDeadline = Date.now() + 20000;
						while (Date.now() < openingDeadline) {
							signal?.throwIfAborted();
							opened = await renderer.eval("window.__perfLargeOpen");
							if (opened) break;
							// Only this empty, owned project is in the fixture. Decline its trust request.
							await renderer.eval(
								"(()=>{const b=[...document.querySelectorAll('[role=dialog][aria-modal=true] button:enabled')].find(b=>/^(不信任|Do not trust)$/.test(b.textContent?.trim()??''));b?.click();return !!b})()",
							);
							await pause(50);
						}
						assert(opened, "Opening the isolated history timed out");
						assert(!opened.error, opened.error);
						const { sessionFile, ...row } = opened.value;
						signal?.throwIfAborted();
						if (stopped) throw new Error("Collection stopped");
						current = { ...row, scenario, warmup: index < config.warmup, status: "validating" };
						records.push(current);
						await save("running");
						assert.equal(row.id, sessionId, "Unexpected session opened");
						assert.equal(sessionFile, file, "History did not open the managed fixture");
						if (scenario !== "prose") {
							current.mainLag = await main.eval("clearInterval(__reopen.timer);__reopen.lag");
							const valid = await main.eval(
								`(async()=>{const rows=await __perfBackend().getSessionMessages(${idArg},{imageMode:'references'});const groups=rows.filter(x=>x.role==='subagent');return groups.length===20&&groups.every(x=>x.runs.length===4&&x.runs.every(r=>r.status==='done'&&r.tokens===1000))})()`,
							);
							assert(valid, "All terminal delegation snapshots must survive reopening");
						} else {
							const persisted = await main.eval(
								`globalThis.__perfBackend().getSessionMessages(${idArg},{imageMode:'references'})`,
							);
							const text = persisted.find((message) => message.role === "assistant")?.text;
							assert.equal(text?.length, fixture.body.length, "Full stored text must remain available");
							current.storedBodyHash = sha(text);
							assert.equal(current.storedBodyHash, fixture.bodyHash, "Stored text changed while rendering");
							const visual = await renderer.eval(`(()=>{
						const page=document.querySelector('[data-session-page]');
						if(page?.dataset.sessionId!==${idArg})return null;
						const bodies=page.querySelectorAll('[data-chat-column] [data-chat-row-key] .markdown-body');
						if(bodies.length!==1)return null;
						const e=bodies[0],s=getComputedStyle(e),r=e.getBoundingClientRect();
						return {text:e.textContent,visible:s.display!=='none'&&s.visibility==='visible'&&r.width>0&&r.height>0,
							unclipped:e.scrollHeight<=e.clientHeight+2&&e.scrollWidth<=e.clientWidth+2};
					})()`);
							assert(
								visual?.visible && visual.unclipped,
								"Full visible body must not be replaced by a clipped preview",
							);
							// The Markdown paragraph drops the fixture's final space; no other normalization is allowed.
							current.renderedBodyCharacters = visual.text.length;
							current.renderedBodyHash = sha(visual.text);
							assert.equal(
								current.renderedBodyCharacters,
								renderedBody.length,
								"Rendered body must retain the full original text",
							);
							assert.equal(
								current.renderedBodyHash,
								renderedBodyHash,
								"Rendered body must retain the full original text",
							);
						}
						current.viewsBeforeGc = (await host.backendStats()).views;
						assert.equal(current.viewsBeforeGc, 1, "Expected the fixture to hold a source view before GC");
						current.rendererReleased = await renderer.eval(`(async()=>{
						const m=window.__perfLargeText;
						m.diagSessions.getState().activateNewSessionDraft();
						await ${TWO_FRAMES};
						const id=${idArg},state=m.diagSessions.getState();
						if(state.activeSessionId!==null||!(await state.unloadSession(id)).closed)throw new Error('GC refused');
						return !m.diagHistoryReady(id)&&!m.diagSessions.getState().sessions.some(s=>s.sessionId===id)&&
							!(id in m.diagTranscripts.getState().bySession);
					})()`);
						assert(current.rendererReleased, "GC retained renderer session");
						const until = Date.now() + 15000;
						do {
							signal?.throwIfAborted();
							current.views = (await host.backendStats()).views;
							if (current.views === 0) break;
							assert(Date.now() < until, "GC retained views");
							await pause(20);
						} while (Date.now() < until);
						assert.equal(current.views, 0, "GC retained views");
						current.loadedAfterGc = await main.eval(`${loadedSessions}.length`);
						assert.equal(current.loadedAfterGc, 0, "GC retained the backend session");
						// SDK may append configuration entries; the fixture's stored assistant content must be exact.
						if (scenario === "prose") {
							const jsonl = await readFile(file, "utf8");
							const assistant = jsonl
								.trimEnd()
								.split("\n")
								.map(JSON.parse)
								.find(
									(entry) =>
										entry.type === "message" && entry.id === "e1" && entry.message.role === "assistant",
								);
							const diskBody = assistant?.message.content[0]?.text;
							assert.equal(diskBody?.length, fixture.body.length, "Full stored text must remain available");
							current.diskBodyHash = sha(diskBody);
							assert.equal(current.diskBodyHash, fixture.bodyHash, "Stored text changed while rendering");
						}
						signal?.throwIfAborted();
						if (stopped) throw new Error("Collection stopped");
						current.status = "passed";
						current = undefined;
						await save("running");
					}
				}
			},
		);
		await save("passed");
	} catch (error) {
		stopped = true;
		if (current)
			Object.assign(current, {
				status: signal?.aborted ? "interrupted" : "failed",
				error: safeErrorMessage(error),
			});
		await save(signal?.aborted ? "interrupted" : "failed", error);
		throw error;
	}
	const measured = records.filter((record) => !record.warmup && record.status === "passed");
	const metrics = [];
	for (const scenario of ["prose", "sparse", "dense"]) {
		for (const key of scenario === "prose"
			? ["navigation", "firstPaint", "ready"]
			: ["firstPaint", "mainLag"]) {
			const values = measured
				.filter((row) => row.scenario === scenario)
				.map((record) => record[key])
				.sort((a, b) => a - b);
			for (const [name, p] of [
				["median", 0.5],
				["p95", 0.95],
			])
				metrics.push({
					name: `${scenario === "prose" ? "" : `${scenario}.`}${key}.${name}`,
					value: values[Math.min(values.length - 1, Math.floor(values.length * p))],
					unit: "ms",
					lowerIsBetter: true,
				});
		}
	}
	metrics.push({
		name: "maxElements",
		value: Math.max(...measured.filter((r) => r.scenario === "prose").map((record) => record.elements)),
		unit: "count",
		lowerIsBetter: true,
	});
	return {
		status: "passed",
		contract: {
			version: 3,
			mode: "built-renderer",
			fixtureHash: fixture.fixtureHash,
			measurementHash: sha(await readFile(new URL(import.meta.url))),
			parameters: { ...config, bodyCharacters: BODY_SIZE, lifecycle: "newDraft-gc-close-zero-views-reopen" },
			viewport,
		},
		metrics,
		rawFiles: [relative(runDir, rawFile)],
		notes: [
			"Sparse/dense use 20 vs 7224 synthetic delegation snapshots. mainLag is peak excess delay of a 10 ms main process timer per open.",
			"Unprofiled timings through authoritative history, mounted page, editable composer and two rAFs; not OS presentation. All warmups retained. Small-sample p95 is the maximum, not a tail-latency guarantee. Full managed JSONL, backend history and rendered paragraph hashes are verified outside timing; each sample releases the renderer session, backend session and source view.",
		],
	};
}

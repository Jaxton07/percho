#!/usr/bin/env node
// Isolated dev/built-renderer collector; it never launches or owns Electron (see --help).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { streamFixture, writeFixtures } from "./fixtures/conversation-minimap.mjs";
import { createCheckpoint, safeErrorMessage } from "./performance/checkpoint.mjs";
import { validateNoSymlinks, validateWorkPath } from "./performance/paths.mjs";
import { connect } from "./session-rendering-cdp.mjs";

const help = `Dev-only collector, NOT a packaged-build or final acceptance test.
Start your own isolated dev Electron with a unique MINIMAP_OWNER token in its environment,
PERCHO_AGENT_DIR=<task>/agent, --user-data-dir=<task>/user-data, and distinct
--remote-debugging-port and --inspect ports. Stop that process yourself afterwards.
Use a dedicated existing <task> in this checkout's .local/tmp (or owned performance
work directory) with no real projects or extensions. The app must be ready and idle.
node scripts/check-conversation-minimap.mjs --task=<task> --owner=<token>
  [--source=<checkout>] [--cdp=9224] [--inspect=9225]
  [--rounds=3] [--switches=30] [--turns=20,120,1000] [--module=<diagnostic JS>]
The source's packages/desktop must match the Electron cwd. Complete storage setup for
this private instance first (never copy legacy data). Output is <task>/minimap-results.json.
--module uses a copied, built renderer inside <task>/host, never release artifacts; it must
export diagSessions/diagTranscripts/diagReload/diagPrefs/diagUi. The copied host must own
the running file:// page. Omit it for the source dev server.
Run once per independent launch; compare same machine, window and build mode.
The collector opens synthetic histories and rejects extension trust, modifies the isolated
app state, and sends synthetic events. It does not terminate the externally owned app.
`;
if (process.argv.includes("--help")) {
	console.log(help);
	process.exit(0);
}

export function parseOptions(args) {
	const allowed = new Set([
		"task",
		"owner",
		"source",
		"cdp",
		"inspect",
		"rounds",
		"switches",
		"turns",
		"module",
	]);
	const values = {};
	for (const arg of args) {
		const match = /^--([a-z]+)=(.+)$/.exec(arg);
		if (!match || !allowed.has(match[1]) || values[match[1]] !== undefined) throw new Error("Invalid option");
		values[match[1]] = match[2];
	}
	const integer = (value, min, max) => {
		if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max)
			throw new Error("Invalid numeric option");
		return Number(value);
	};
	if (!values.task || !values.owner || values.owner.length < 16)
		throw new Error("Task and owner token required");
	const turns = (values.turns ?? "20,120,1000").split(",").map((v) => integer(v, 1, 10000));
	if (new Set(turns).size !== turns.length || turns.length < 2)
		throw new Error("Specify distinct turn counts");
	const cdp = integer(values.cdp ?? "9224", 1024, 65535),
		inspect = integer(values.inspect ?? "9225", 1024, 65535);
	if (cdp === inspect) throw new Error("Ports must differ");
	return {
		...values,
		cdp,
		inspect,
		turns,
		rounds: integer(values.rounds ?? "3", 1, 100),
		switches: integer(values.switches ?? "30", 1, 1000),
	};
}

async function run() {
	const options = parseOptions(process.argv.slice(2));
	const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const task = await realpath(options.task);
	if (!task.startsWith(join(root, ".local/tmp") + sep)) validateWorkPath(root, resolve(options.task));
	assert.equal(task, resolve(options.task), "Task must not contain symlinks");
	const source = await realpath(options.source ?? root);
	const moduleFile = options.module ? validateNoSymlinks(resolve(options.module)) : null;
	const host = moduleFile ? join(task, "host") : join(source, "packages/desktop");
	if (moduleFile) {
		assert.equal(dirname(moduleFile), join(host, "out/renderer/assets"));
		assert.match(moduleFile.split(sep).at(-1), /^workbench-.+\.js$/);
	}
	const project = join(task, "project"),
		fixtures = join(task, "fixtures");
	let renderer,
		main,
		verified = false;
	const samples = [];
	let phase = "connect",
		stopped = false,
		finalWrite;
	const checkpoint = createCheckpoint(join(task, "minimap-checkpoint.json"));
	const save = (status, error) =>
		checkpoint.save({
			status,
			phase,
			mode: moduleFile ? "built-renderer" : "dev",
			rounds: options.rounds,
			switchesPerDirection: options.switches,
			turns: options.turns,
			samples,
			...(error ? { error: safeErrorMessage(error) } : {}),
		});
	await save("running");
	const pause = (ms) => new Promise((r) => setTimeout(r, ms));
	const wait = async (fn, timeout = 30000) => {
		const end = Date.now() + timeout;
		while (Date.now() < end) {
			if (await fn()) return;
			await pause(50);
		}
		throw new Error(`Timed out waiting for isolated app: ${phase}`);
	};
	const frame = (expression = "true") =>
		renderer.eval(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(${expression}))))`);
	const cleanup = async () => {
		if (verified) {
			await main
				.eval(
					"(()=>{const s=globalThis.__minimapStream;if(s){clearInterval(s.timer);delete globalThis.__minimapStream}return true})()",
				)
				.catch(() => {});
			await renderer
				.eval(
					"(()=>{const d=window.__minimap;if(d){d.stopStreamObservation?.();cancelAnimationFrame(d.raf);d.observer?.disconnect();delete window.__minimap}return true})()",
				)
				.catch(() => {});
		}
		renderer?.close();
		main?.close();
	};
	const stop = () => {
		if (stopped) return;
		stopped = true;
		void (async () => {
			try {
				await save("interrupted");
				await finalWrite;
				await checkpoint.flush();
			} catch (error) {
				console.error("Checkpoint failed:", safeErrorMessage(error));
			} finally {
				await cleanup();
				process.exit(130);
			}
		})();
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		main = await connect(options.inspect);
		const identity = await main.eval(
			`(()=>{const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');const windows=e.BrowserWindow.getAllWindows();return {owner:process.env.MINIMAP_OWNER,agent:process.env.PI_CODING_AGENT_DIR,configuredAgent:process.env.PERCHO_AGENT_DIR,userData:e.app.getPath('userData'),dataArg:e.app.commandLine.getSwitchValue('user-data-dir'),rendererUrl:process.env.ELECTRON_RENDERER_URL,page:windows[0]?.webContents.getURL(),appPath:e.app.getAppPath(),cwd:process.cwd(),packaged:e.app.isPackaged,args:process.argv,windows:windows.length}})()`,
		);
		assert.equal(identity.owner, options.owner);
		assert.equal(identity.configuredAgent, join(task, "agent"));
		assert.equal(identity.agent, identity.configuredAgent);
		assert.equal(identity.dataArg, join(task, "user-data"));
		assert.equal(identity.userData, `${identity.dataArg}-dev`);
		assert.equal(await realpath(identity.agent), identity.agent);
		assert.equal(await realpath(identity.userData), identity.userData);
		for (const section of ["sessions", "sessions-subagents"])
			validateNoSymlinks(join(identity.agent, section));
		assert.equal(identity.cwd, join(source, "packages/desktop"));
		assert.equal(identity.packaged, false);
		assert.equal(identity.appPath, host);
		assert(identity.args.some((a) => a === `--remote-debugging-port=${options.cdp}`));
		assert.equal(identity.windows, 1);
		const page = new URL(identity.page);
		if (moduleFile) {
			assert(!identity.rendererUrl, "Built renderer must not use a dev server");
			assert.equal(fileURLToPath(page), join(host, "out/renderer/index.html"));
		} else {
			const dev = new URL(identity.rendererUrl);
			assert(dev.protocol === "http:" && ["localhost", "127.0.0.1"].includes(dev.hostname));
			assert.equal(page.origin, dev.origin);
			assert.equal(page.pathname, dev.pathname);
		}
		renderer = await connect(options.cdp, {
			select: (target) => target.type === "page" && target.url === page.href,
		});
		assert.equal(await renderer.eval("location.href"), page.href);
		const evaluate = renderer.eval.bind(renderer);
		renderer.eval = (expression) =>
			evaluate(`(window.__minimapPending=Promise.resolve().then(()=>(${expression})))`);
		const nonce = randomBytes(24).toString("hex");
		await main.eval(
			`process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron').BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(`window.__minimapIdentity=${JSON.stringify(nonce)}`)})`,
		);
		assert.equal(await renderer.eval("window.__minimapIdentity"), nonce);
		verified = true;
		phase = "startup";
		await renderer.send("Emulation.setFocusEmulationEnabled", { enabled: true });
		await wait(async () => {
			const ready = await renderer.eval(
				`location.href===${JSON.stringify(page.href)} && document.documentElement.dataset.appReady==='true'&&!document.querySelector('#splash')`,
			);
			if (ready) return true;
			const startup = await renderer.eval("window.pi?.storageStartupGet()");
			if (["choice", "existing", "review", "error"].includes(startup?.phase))
				throw new Error(`Isolated storage setup is not complete (${startup.phase})`);
			return false;
		});
		const storage = await renderer.eval("window.pi.storageStartupGet()");
		assert.equal(storage.target, identity.agent, "Backend must use this instance's agent root");
		// Refuse pre-existing project or fixture paths, including symlinks and extensions.
		await mkdir(project, { mode: 0o700 });
		await mkdir(fixtures, { mode: 0o700 });
		await writeFixtures(fixtures, project, options.turns);
		phase = "renderer-probe";
		await renderer.eval(
			moduleFile
				? `(async()=>{const m=await import(${JSON.stringify(pathToFileURL(moduleFile).href)});window.__minimap={s:m.diagSessions,t:m.diagTranscripts,reload:m.diagReload,p:m.diagPrefs,u:m.diagUi};return true})()`
				: `(async()=>{const [{useSessionsStore:s,reloadSessionHistory:reload},{useTranscriptStore:t},{useUiPreferencesStore:p},{useUiStore:u}]=await Promise.all([import('/src/stores/sessions.ts'),import('/src/stores/transcript.ts'),import('/src/stores/ui-preferences.ts'),import('/src/stores/ui.ts')]);window.__minimap={s,t,reload,p,u};return true})()`,
		);
		await renderer.eval(
			"(()=>{const {p,u}=__minimap;p.setState({sidebarCollapsed:true});u.getState().setDiffSidebarOpen(false);window.resizeTo(1440,960);return true})()",
		);
		await renderer.eval(
			`(()=>{const d=__minimap;d.start=()=>{d.frames=[];d.tasks=[];d.last=0;d.observer=new PerformanceObserver(l=>d.tasks.push(...l.getEntries().map(x=>x.duration)));d.observer.observe({entryTypes:['longtask']});const tick=t=>{if(d.last)d.frames.push(t-d.last);d.last=t;d.raf=requestAnimationFrame(tick)};d.raf=requestAnimationFrame(tick)};d.finish=()=>{cancelAnimationFrame(d.raf);d.tasks.push(...d.observer.takeRecords().map(x=>x.duration));d.observer.disconnect();return {frames:d.frames,longTasks:d.tasks,rows:document.querySelectorAll('[data-chat-column] > [data-chat-row-key]').length,railMounted:document.querySelectorAll('[data-message-rail] [data-rail-index]').length}};return true})()`,
		);
		const measure = async (name, turns, fn) => {
			await renderer.eval("__minimap.start()");
			const start = performance.now();
			const value = await fn();
			await frame();
			const sample = {
				name,
				elapsedMs: performance.now() - start,
				...(await renderer.eval("__minimap.finish()")),
				...value,
			};
			assert(sample.frames.length > 0 && sample.rows > 0, "No visible conversation frames sampled");
			// MessageRail starts at four user turns and needs room beside the chat column.
			if (turns >= 4)
				assert(sample.railMounted > 0, "Conversation minimap not mounted in the sampling viewport");
			if (stopped) throw new Error("Collection stopped");
			samples.push(sample);
			await save("running");
		};
		const switchTo = async (n, requireDifferent = false) => {
			await renderer.eval(`(()=>{
				const d=__minimap, sid='review-${n}', state=d.s.getState();
				if(!state.sessions.some(meta=>meta.sessionId===sid) || !d.t.getState().bySession[sid]?.baselineRevision ||
					(${requireDifferent} && state.activeSessionId===sid)) throw new Error('Expected a hot session switch');
				state.switchSession(sid);
			})()`);
			await frame();
			assert.equal(await renderer.eval("__minimap.s.getState().activeSessionId"), `review-${n}`);
		};
		for (const n of options.turns) {
			phase = `open-${n}`;
			console.log(phase);
			const file = join(fixtures, `${n}.jsonl`);
			assert.equal(await realpath(file), file);
			await renderer.eval(
				`(()=>{const d=__minimap;d.openResult=null;d.s.getState().openFromHistory(${JSON.stringify(file)}).then(r=>{d.openResult=r.ok ? {ok:true,latest:r.latest,sessionId:r.meta.sessionId,file:r.meta.sessionFile,cwd:r.meta.cwd,readOnly:r.meta.readOnly===true} : {ok:false}},()=>{d.openResult={ok:false}});return true})()`,
			);
			await wait(async () => {
				const result = await renderer.eval("__minimap.openResult");
				if (result) {
					assert(result.ok, "History open failed");
					assert.deepEqual(result, {
						ok: true,
						latest: true,
						sessionId: `review-${n}`,
						file,
						cwd: project,
						readOnly: false,
					});
					return true;
				}
				const box = await renderer.eval(`(()=>{
					const dialog=[...document.querySelectorAll('[role=dialog][aria-modal=true]')].find(
						d=>['信任此项目文件夹？','Trust this project folder?'].includes(d.querySelector('h3')?.textContent?.trim()) &&
							d.querySelector('p')?.textContent===${JSON.stringify(project)});
					const b=[...(dialog?.querySelectorAll('button:enabled')??[])].find(
						x=>['不信任','Do not trust'].includes(x.textContent?.trim()));
					if(!b)return null;
					const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
					return b.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
				})()`);
				if (box) {
					await renderer.send("Input.dispatchMouseEvent", {
						type: "mousePressed",
						...box,
						button: "left",
						clickCount: 1,
					});
					await renderer.send("Input.dispatchMouseEvent", {
						type: "mouseReleased",
						...box,
						button: "left",
						clickCount: 1,
					});
				}
				return false;
			});
			await wait(() =>
				renderer.eval(`(()=>{
				const entry=__minimap.t.getState().bySession['review-${n}'];
				if(entry?.historyLoadError)throw new Error('History baseline failed');
				return entry?.history?.hasOlder===${n > 4} && entry.messages.length===${2 * Math.min(n, 4)};
			})()`),
			);
		}
		const reloadFull = async (n) => {
			// diagReload and the dev import target the sessions loader, not its lower-level paging helper.
			await renderer.eval(`(async()=>{
				const d=__minimap, sid='review-${n}';
				const revision=d.t.getState().bySession[sid]?.baselineRevision ?? 0;
				await d.reload(sid,true);
				const entry=d.t.getState().bySession[sid];
				if(entry?.historyLoadError || !(entry?.baselineRevision>revision) || entry.history?.hasOlder || entry.messages.length!==${n * 2} || entry.agentActive)
					throw new Error('Full history baseline was not installed');
				return true;
			})()`);
		};
		for (const full of [false, true]) {
			phase = `switch-${full ? "full" : "tail"}`;
			console.log(phase);
			if (full)
				for (const n of options.turns) {
					await switchTo(n);
					await reloadFull(n);
				}
			for (let r = 0; r < options.rounds; r++)
				for (let i = 0; i < options.switches * 2; i++) {
					const n = i % 2 ? options.turns.at(-1) : options.turns[0];
					await measure(`switch-${full ? "full" : "tail"}-${n}`, n, () => switchTo(n, true));
				}
		}
		const stream = streamFixture();
		for (const n of options.turns)
			for (let r = 0; r < options.rounds; r++) {
				phase = `stream-${n}-${r}`;
				console.log(phase);
				await switchTo(n);
				await reloadFull(n);
				const entry = `__minimap.t.getState().bySession['review-${n}']`;
				const composer = `document.querySelector('.composer-editor[contenteditable="true"]')`;
				const draft = await renderer.eval(`(()=>{
					const e=${composer};
					e?.focus();
					if(!e || document.activeElement!==e) throw new Error('Editable conversation composer not focused');
					const d=__minimap;
					d.streamMax=0;
					d.stopStreamObservation=d.t.subscribe(state=>{
						const text=state.bySession['review-${n}']?.streaming?.text;
						if(text) d.streamMax=Math.max(d.streamMax,text.length);
					});
					return e.textContent;
				})()`);
				await measure(`stream-${n}`, n, async () => {
					// Local legacy observer envelopes intentionally have no sequence: this is not an SDK run.
					// Omit the final message_end snapshot so missing deltas cannot be hidden by it.
					await main.eval(`(()=>{
						const w=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron').BrowserWindow.getAllWindows()[0];
						const send=event=>w.webContents.send('pi:event',{sessionId:'review-${n}',event});
						const f=${JSON.stringify(stream)};
						send({type:'agent_start'});
						send({type:'turn_start'});
						send({type:'message_start',message:f.user});
						send({type:'message_start',message:f.start});
						const s=globalThis.__minimapStream={count:0,done:false};
						s.timer=setInterval(()=>{
							send({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:f.delta}});
							if(++s.count===f.increments){
								clearInterval(s.timer);
								send({type:'turn_end',message:f.final,toolResults:[]});
								send({type:'agent_end',messages:[f.user,f.final]});
								s.done=true;
							}
						},f.intervalMs);
						return true;
					})()`);
					await wait(() => renderer.eval(`!!(${entry}?.agentActive && ${entry}.streaming?.text)`), 15000);
					const inputs = [];
					for (let i = 0; i < 8; i++) {
						const start = performance.now();
						await renderer.send("Input.insertText", { text: "x" });
						const result = await frame(`{text:${composer}?.textContent,active:${entry}?.agentActive===true}`);
						const ms = performance.now() - start;
						assert.equal(
							result.text,
							draft + "x".repeat(i + 1),
							"Input did not reach the conversation composer",
						);
						const done = await main.eval("__minimapStream.done");
						inputs.push({ ms, duringStream: result.active && !done });
						await pause(50);
					}
					await wait(() => main.eval("__minimapStream.done"), 15000);
					await wait(() => renderer.eval(`${entry}?.agentActive===false`));
					const increments = await main.eval("__minimapStream.count");
					const applied = await renderer.eval(`(()=>{
						const d=__minimap, transcript=${entry};
						d.stopStreamObservation();
						delete d.stopStreamObservation;
						const user=transcript.messages.at(-2), assistant=transcript.messages.at(-1);
						return d.streamMax===${stream.final.content[0].text.length} && transcript.streaming===null &&
							transcript.messages.length===${n * 2 + 2} && user?.kind==='user' &&
							user.text===${JSON.stringify(stream.user.content[0].text)} && assistant?.kind==='assistant' &&
							assistant.text===${JSON.stringify(stream.final.content[0].text)};
					})()`);
					assert.equal(increments, stream.increments, "Synthetic sender ended early");
					assert(applied, "Renderer did not apply and finalize all synthetic deltas");
					assert(
						inputs.some((input) => input.duringStream),
						"No composer inputs sampled during the live stream",
					);
					return { inputs, increments };
				});
			}
		if (stopped) throw new Error("Collection stopped");
		await save("passed");
		const window = await renderer.eval("({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})");
		if (stopped) throw new Error("Collection stopped");
		finalWrite = writeFile(
			join(task, "minimap-results.json"),
			JSON.stringify(
				{
					mode: moduleFile ? "built-renderer" : "dev",
					rounds: options.rounds,
					switchesPerDirection: options.switches,
					turns: options.turns,
					window,
					samples,
				},
				null,
				2,
			),
			{ mode: 0o600, flag: "wx" },
		);
		await finalWrite;
		console.log("Collection complete; synthetic timings saved to isolated task directory.");
	} catch (error) {
		if (!stopped) await save("failed", error);
		throw error;
	} finally {
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
		if (!stopped) await cleanup();
	}
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	run().catch((error) => {
		console.error("Collection failed:", error.name, error.message.split("\n")[0]);
		console.error(error.stack?.split("\n").find((line) => line.includes("check-conversation-minimap.mjs:")));
		process.exitCode = 1;
	});

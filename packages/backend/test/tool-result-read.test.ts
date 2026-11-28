import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionEvent } from "@percho/shared";
import { expect, test, vi } from "vitest";
import { sanitizeSessionEvent, sanitizeSessionMessage } from "../src/lan/sanitize";
import { PiBackend } from "../src/pi-backend";
import { callReply, lastUserIndex, latch, reply, textReply, workflow } from "./helpers/subagent-workflow";

async function readerWorkflow(
	configure?: (app: Awaited<ReturnType<typeof workflow>>) => Promise<void>,
	permissionGates = false,
) {
	let command = { name: "read", args: {} as object, id: "initial" };
	let receipt: ToolResultMessage | undefined;
	const app = await workflow(
		(context) => {
			if (
				context.messages.some(
					(message) =>
						message.role === "system" &&
						JSON.stringify(message.content).includes("context summarization assistant"),
				)
			)
				return textReply("Actual summary; original saved output remains in the SDK session tree.");
			const result = context.messages
				.slice(lastUserIndex(context) + 1)
				.find((message) => message.role === "toolResult" && message.toolCallId === command.id) as
				| ToolResultMessage
				| undefined;
			if (!result) return callReply(command.name, command.args, command.id);
			receipt = result;
			return textReply(`Use only the actual saved result ${command.id}`);
		},
		{ permissionGates },
	);
	let session: Awaited<ReturnType<typeof app.create>>;
	try {
		await configure?.(app);
		session = await app.create();
	} catch (error) {
		await app.close();
		throw error;
	}
	let next = 0;
	let backend = app.backend;
	return {
		...app,
		get backend() {
			return backend;
		},
		session,
		async restart() {
			await backend.shutdown();
			backend = new PiBackend({ projectTrust: false, permissionGates: false, subagentPreferBuiltin: true });
			await backend.openSession(session.sessionFile as string);
		},
		async close() {
			if (backend !== app.backend) await backend.shutdown();
			await app.close();
		},
		async invoke(name: string, args: object, callId?: string, target = session.sessionId) {
			const step = ++next;
			command = { name, args, id: callId ?? `reader-call-${step}` };
			receipt = undefined;
			const before = app.requests.length;
			await backend.prompt(target, `Perform reader step ${step}`);
			await expect.poll(() => backend.getSessionBaseline(target).transcript.agentActive).toBe(false);
			expect(app.requests.length - before).toBe(2);
			expect(receipt).toBeDefined();
			return receipt as ToolResultMessage;
		},
	};
}

test("the registered reader discovers real saved sources and reads bounded Unicode without running the original tool", async () => {
	const app = await readerWorkflow();
	try {
		const original = "甲🙂\nsecond line\n末尾";
		await writeFile(join(app.cwd, "original.txt"), original);
		const source = await app.invoke("read", { path: "original.txt" });
		await writeFile(join(app.cwd, "original.txt"), "Changed after the original read");
		const listing = await app.invoke("tool_result_read", {});
		expect(listing.isError).toBe(false);
		const refs = (
			listing.details as { results: { entryId: string; toolCallId: string; textChars: number }[] }
		).results;
		const ref = refs.find((result) => result.toolCallId === source.toolCallId);
		expect(ref).toMatchObject({ textChars: 17 });
		const actual = (await readFile(app.session.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(actual.find((entry) => entry.id === ref?.entryId)?.message.toolCallId).toBe(source.toolCallId);
		const result = await app.invoke("tool_result_read", { entryId: ref?.entryId, offset: 1, length: 4 });
		expect(result.isError).toBe(false);
		expect(result.details).toMatchObject({
			source: {
				entryId: ref?.entryId,
				toolCallId: source.toolCallId,
				toolName: "read",
				originalIsError: false,
			},
			text: "🙂\nse",
			range: { offset: 1, end: 5, total: 17, hasMore: true },
			completeness: { savedText: "complete", originalOutput: "unknown" },
		});
		const end = await app.invoke("tool_result_read", {
			toolCallId: source.toolCallId,
			offset: 17,
			length: 0,
		});
		expect(end.details).toMatchObject({ text: "", range: { offset: 17, end: 17, hasMore: false } });
		const saved = (await readFile(app.session.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(
			saved
				.filter((entry) => entry.type === "message" && entry.message.role === "assistant")
				.flatMap((entry) => entry.message.content)
				.filter((block) => block.type === "toolCall" && block.name === "read"),
		).toHaveLength(1);
	} finally {
		await app.close();
	}
});

test("duplicate real call ids report actual candidates and require the saved entry to disambiguate", async () => {
	const app = await readerWorkflow();
	try {
		await writeFile(join(app.cwd, "same.txt"), "First saved result");
		await app.invoke("read", { path: "same.txt" }, "same-provider-call-id");
		await writeFile(join(app.cwd, "same.txt"), "Second saved result");
		await app.invoke("read", { path: "same.txt" }, "same-provider-call-id");
		const listing = await app.invoke("tool_result_read", {});
		const candidates = (
			listing.details as { results: { entryId: string; toolCallId: string }[] }
		).results.filter((source) => source.toolCallId === "same-provider-call-id");
		expect(candidates).toHaveLength(2);
		const ambiguous = await app.invoke("tool_result_read", { toolCallId: "same-provider-call-id" });
		expect(ambiguous.isError).toBe(true);
		for (const candidate of candidates)
			expect(JSON.stringify(ambiguous.content)).toContain(candidate.entryId);
		const first = await app.invoke("tool_result_read", {
			entryId: candidates[0]?.entryId,
			toolCallId: "same-provider-call-id",
		});
		expect(first.details).toMatchObject({ text: "First saved result" });
		const second = await app.invoke("tool_result_read", { entryId: candidates[1]?.entryId });
		expect(second.details).toMatchObject({ text: "Second saved result" });
	} finally {
		await app.close();
	}
});

test("discovery paginates more than fifty actual tool executions without dropping saved sources", async () => {
	let phase = "seed";
	let listing: ToolResultMessage | undefined;
	const app = await workflow((context) => {
		const results = context.messages
			.slice(lastUserIndex(context) + 1)
			.filter((message) => message.role === "toolResult");
		if (results.length) {
			listing = results[0];
			return textReply("Actual batch saved");
		}
		if (phase === "seed")
			return reply(
				Array.from({ length: 52 }, (_, n) => ({
					type: "toolCall" as const,
					id: `batch-read-${n}`,
					name: "read",
					arguments: { path: "tiny.txt" },
				})),
			);
		return callReply("tool_result_read", phase === "first" ? {} : { cursor: 50 }, `discovery-${phase}`);
	});
	try {
		await writeFile(join(app.cwd, "tiny.txt"), "saved");
		const session = await app.create();
		await app.run(session.sessionId, "Save actual batch results");
		phase = "first";
		await app.run(session.sessionId, "Discover first page");
		const first = listing?.details as {
			results: { toolCallId: string; toolName: string }[];
			nextCursor: number;
		};
		expect(first.results).toHaveLength(50);
		expect(first.nextCursor).toBe(50);
		phase = "next";
		await app.run(session.sessionId, "Discover remaining page");
		const second = listing?.details as {
			results: { toolCallId: string; toolName: string }[];
			nextCursor: number | null;
		};
		const all = [...first.results, ...second.results].filter((source) => source.toolName === "read");
		expect(new Set(all.map((source) => source.toolCallId)).size).toBe(52);
		expect(second.nextCursor).toBeNull();
		expect(app.requests).toHaveLength(6);
	} finally {
		await app.close();
	}
});

test("default and maximum ranges remain bounded even when the saved result is longer", async () => {
	const app = await readerWorkflow();
	try {
		await writeFile(join(app.cwd, "long.txt"), "x".repeat(18000));
		const source = await app.invoke("read", { path: "long.txt" });
		const first = await app.invoke("tool_result_read", { toolCallId: source.toolCallId });
		expect(first.details).toMatchObject({
			text: "x".repeat(8000),
			range: { offset: 0, end: 8000, total: 18000, hasMore: true },
		});
		const maximum = await app.invoke("tool_result_read", { toolCallId: source.toolCallId, length: 16000 });
		expect(maximum.details).toMatchObject({ text: "x".repeat(16000), range: { end: 16000, hasMore: true } });
		const rest = await app.invoke("tool_result_read", { toolCallId: source.toolCallId, offset: 16000 });
		expect(rest.details).toMatchObject({ text: "x".repeat(2000), range: { end: 18000, hasMore: false } });
	} finally {
		await app.close();
	}
});

test("a legacy saved result with omitted content remains discoverable after unloading and reopening", async () => {
	const app = await readerWorkflow();
	try {
		await writeFile(join(app.cwd, "legacy.txt"), "An older saved fact");
		const original = await app.invoke("read", { path: "legacy.txt" });
		await expect.poll(() => app.backend.closeSession(app.session.sessionId, "gc")).toEqual({ closed: true });
		// Simulate an older SDK file shape explicitly tolerated by SDK session projection.
		const lines = (await readFile(app.session.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const result = lines.find(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.toolCallId === original.toolCallId,
		);
		result.message.content = null;
		result.message.details = { futureVersion: 99 };
		await writeFile(
			app.session.sessionFile as string,
			`${lines.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
		);
		const before = app.requests.length;
		await app.backend.openSession(app.session.sessionFile as string);
		expect(app.requests).toHaveLength(before);
		const listing = await app.invoke("tool_result_read", {});
		expect(listing.isError).toBe(false);
		expect(listing.details).toMatchObject({
			results: [expect.objectContaining({ toolCallId: original.toolCallId, textChars: 0 })],
		});
		const read = await app.invoke("tool_result_read", { toolCallId: original.toolCallId });
		expect(read.details).toMatchObject({
			text: "",
			blockCount: 0,
			range: { total: 0, hasMore: false },
			completeness: { savedText: "missing", originalOutput: "unknown" },
		});
	} finally {
		await app.close();
	}
});

test("saved output survives paging, actual compaction, unload and a new backend without rewriting or rerunning", async () => {
	const app = await readerWorkflow(async (app) => {
		const path = join(app.agentDir, "settings.json");
		const settings = JSON.parse(await readFile(path, "utf8"));
		settings.compaction = { enabled: false, keepRecentTokens: 100, reserveTokens: 1024 };
		await writeFile(path, JSON.stringify(settings));
	});
	try {
		const original = Array.from({ length: 160 }, (_, n) => `Saved ${n}: long Unicode evidence 甲🙂`).join(
			"\n",
		);
		await writeFile(join(app.cwd, "history.txt"), original);
		const source = await app.invoke("read", { path: "history.txt" });
		const before = await readFile(app.session.sessionFile as string, "utf8");
		await writeFile(join(app.cwd, "history.txt"), "Later contents must not replace saved facts");
		for (let n = 0; n < 7; n++) await app.invoke("read", { path: "history.txt" });
		const tail = app.backend.getSessionBaseline(app.session.sessionId, { historyTurns: 2 });
		expect(JSON.stringify(tail.transcript.messages)).not.toContain("Saved 0:");
		expect(tail.transcript.history?.hasOlder).toBe(true);
		let history = tail.transcript.history;
		const paged = [...tail.transcript.messages];
		while (history?.hasOlder) {
			const page = app.backend.getSessionHistoryPage(app.session.sessionId, history.cursor as string);
			paged.unshift(...page.messages);
			history = page.history;
		}
		expect(JSON.stringify(paged)).toContain("Saved 0:");
		const read = await app.invoke("tool_result_read", {
			toolCallId: source.toolCallId,
			offset: 5,
			length: 30,
		});
		expect(read.details).toMatchObject({ text: " 0: long Unicode evidence 甲🙂\nS" });
		await app.backend.compact(app.session.sessionId);
		const compacted = await readFile(app.session.sessionFile as string, "utf8");
		expect(compacted).toContain('"type":"compaction"');
		expect(compacted.startsWith(before)).toBe(true);
		const requests = app.requests.length;
		await expect.poll(() => app.backend.closeSession(app.session.sessionId, "gc")).toEqual({ closed: true });
		await app.backend.openSession(app.session.sessionFile as string);
		expect(app.requests).toHaveLength(requests);
		const reopened = await app.invoke("tool_result_read", {
			toolCallId: source.toolCallId,
			offset: 5,
			length: 30,
		});
		expect(reopened.details).toEqual(read.details);
		const restartCount = app.requests.length;
		await app.restart();
		expect(app.requests).toHaveLength(restartCount);
		const restarted = await app.invoke("tool_result_read", {
			toolCallId: source.toolCallId,
			offset: 5,
			length: 30,
		});
		expect(restarted.details).toEqual(read.details);
		expect((await readFile(app.session.sessionFile as string, "utf8")).startsWith(compacted)).toBe(true);
	} finally {
		await app.close();
	}
});

test("recall, fork and unrelated main sessions only read facts on their current branch", async () => {
	const app = await readerWorkflow();
	try {
		await writeFile(join(app.cwd, "branch.txt"), "Before branch");
		await app.invoke("read", { path: "branch.txt" });
		await writeFile(join(app.cwd, "branch.txt"), "Only original branch result");
		const later = await app.invoke("read", { path: "branch.txt" });
		const listing = await app.invoke("tool_result_read", {});
		const ref = (
			listing.details as { results: { entryId: string; callEntryId: string; toolCallId: string }[] }
		).results.find((source) => source.toolCallId === later.toolCallId);
		const unrelated = await app.create();
		expect(
			(await app.invoke("tool_result_read", { entryId: ref?.entryId }, undefined, unrelated.sessionId))
				.isError,
		).toBe(true);
		const fork = await app.backend.forkSession(app.session.sessionId, {
			text: "Use only the actual saved result reader-call-1",
		});
		expect(
			(await app.invoke("tool_result_read", { entryId: ref?.entryId }, undefined, fork.sessionId)).isError,
		).toBe(true);
		await app.backend.recallMessage(app.session.sessionId, { text: "Perform reader step 2" });
		expect((await app.invoke("tool_result_read", { toolCallId: later.toolCallId })).isError).toBe(true);
		const disk = await readFile(app.session.sessionFile as string, "utf8");
		expect(disk).toContain("Only original branch result");
	} finally {
		await app.close();
	}
});

test("a real truncated native artifact uses ordinary read permissions after reopen and never reruns on expiry", async () => {
	const app = await readerWorkflow(async (app) => {
		const tmp = join(app.agentDir, "tmp");
		await mkdir(tmp);
		vi.stubEnv("TMPDIR", tmp);
		await writeFile(
			join(app.agentDir, "permissions.json"),
			JSON.stringify({ rules: { bash: "allow", read: "allow" } }),
		);
		await writeFile(
			join(app.cwd, "emit.mjs"),
			`import {appendFileSync} from 'node:fs';appendFileSync(new URL('./executions.txt',import.meta.url),'once\\n');process.stdout.write(Array.from({length:3000},(_,n)=>'Original artifact line '+n+' '+ 'evidence '.repeat(12)).join('\\n'));`,
		);
	}, true);
	try {
		const original = await app.invoke("bash", { command: "node ./emit.mjs" });
		expect(original.isError).toBe(false);
		const artifact = (original.details as { fullOutputPath: string }).fullOutputPath;
		expect(artifact.startsWith(join(app.agentDir, "tmp"))).toBe(true);
		const saved = await app.invoke("tool_result_read", { toolCallId: original.toolCallId, length: 100 });
		expect(saved.details).toMatchObject({ completeness: { originalOutput: "tool-truncated" } });
		await expect.poll(() => app.backend.closeSession(app.session.sessionId, "gc")).toEqual({ closed: true });
		await app.backend.openSession(app.session.sessionFile as string);
		const full = await app.invoke("read", { path: artifact, offset: 1, limit: 1 });
		expect(full.isError).toBe(false);
		expect(JSON.stringify(full.content)).toContain("Original artifact line 0 ");
		await writeFile(join(app.agentDir, "permissions.json"), JSON.stringify({ rules: { read: "deny" } }));
		expect((await app.invoke("read", { path: artifact, offset: 1, limit: 1 })).isError).toBe(true);
		await writeFile(join(app.agentDir, "permissions.json"), JSON.stringify({ rules: { read: "allow" } }));
		await rm(artifact);
		expect((await app.invoke("read", { path: artifact, offset: 1, limit: 1 })).isError).toBe(true);
		expect(
			(await app.invoke("tool_result_read", { toolCallId: original.toolCallId, length: 100 })).details,
		).toEqual(saved.details);
		expect(await readFile(join(app.cwd, "executions.txt"), "utf8")).toBe("once\n");
	} finally {
		await app.close();
	}
});

test("a real codemode summary does not become a fabricated full nested result", async () => {
	const app = await readerWorkflow(async (app) => {
		await writeFile(join(app.agentDir, "codemode.json"), JSON.stringify({ enabled: true, only: false }));
	});
	try {
		await writeFile(join(app.cwd, "nested.txt"), "NESTED_FULL_TEXT_NOT_EMITTED");
		const outer = await app.invoke("codemode", {
			code: "await tools.read({path:'nested.txt'});text('Outer summary only');",
		});
		expect(outer.isError).toBe(false);
		const nested = (outer.details as { calls: { id: string; name: string }[] }).calls[0];
		expect(nested?.name).toBe("read");
		const read = await app.invoke("tool_result_read", { toolCallId: outer.toolCallId });
		expect(read.details).toMatchObject({ completeness: { originalOutput: "outer-result-only" } });
		expect(JSON.stringify(read)).toContain("Outer summary only");
		expect(JSON.stringify(read)).not.toContain("NESTED_FULL_TEXT_NOT_EMITTED");
		expect((await app.invoke("tool_result_read", { toolCallId: nested?.id })).isError).toBe(true);
	} finally {
		await app.close();
	}
});

test("inherited readers use each child's own SDK branch and cannot inspect parent or sibling results", async () => {
	const bothRead = latch();
	const seen = new Set<string>();
	const childReceipts = new Map<string, ToolResultMessage[]>();
	let phase = "seed",
		parentReceipt: ToolResultMessage | undefined;
	const app = await workflow(async (context) => {
		const task = context.messages.find(
			(message) => message.role === "user" && /CHILD_SCOPED_[AB]/.test(JSON.stringify(message.content)),
		);
		const child = task ? JSON.stringify(task.content).match(/CHILD_SCOPED_([AB])/)?.[1] : undefined;
		const results = context.messages.filter((message) => message.role === "toolResult");
		if (child) {
			if (!results.some((result) => result.toolCallId === `child-${child}-only`))
				return callReply("read", { path: `${child}.txt` }, `child-${child}-only`);
			seen.add(child);
			if (seen.size === 2) bothRead.resolve();
			await bothRead.promise;
			if (!results.some((result) => result.toolCallId === "lookup-own"))
				return callReply("tool_result_read", { toolCallId: `child-${child}-only` }, "lookup-own");
			if (!results.some((result) => result.toolCallId === "lookup-parent"))
				return callReply("tool_result_read", { toolCallId: "parent-only" }, "lookup-parent");
			if (!results.some((result) => result.toolCallId === "lookup-sibling"))
				return callReply(
					"tool_result_read",
					{ toolCallId: `child-${child === "A" ? "B" : "A"}-only` },
					"lookup-sibling",
				);
			childReceipts.set(child, results);
			return textReply(`Child ${child} finished its own reads`);
		}
		const current = context.messages
			.slice(lastUserIndex(context) + 1)
			.filter((message) => message.role === "toolResult");
		if (current.length) {
			parentReceipt = current[0];
			return textReply("Parent free");
		}
		if (phase === "seed") return callReply("read", { path: "parent.txt" }, "parent-only");
		if (phase === "inspect")
			return callReply("tool_result_read", { toolCallId: "child-A-only" }, "parent-child-query");
		return callReply("subagent", {
			tasks: ["A", "B"].map((child) => ({ title: `Reader ${child}`, task: `CHILD_SCOPED_${child}` })),
		});
	});
	try {
		for (const name of ["A", "B", "parent"])
			await writeFile(join(app.cwd, `${name}.txt`), `${name} private saved facts`);
		const parent = await app.create();
		await app.run(parent.sessionId, "Save parent facts");
		phase = "delegate";
		await app.run(parent.sessionId, "Delegate isolated readers");
		await expect.poll(() => childReceipts.size).toBe(2);
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
			.toBe(false);
		for (const child of ["A", "B"]) {
			const results = childReceipts.get(child);
			expect(results?.find((result) => result.toolCallId === "lookup-own")?.details).toMatchObject({
				text: `${child} private saved facts`,
			});
			expect(results?.find((result) => result.toolCallId === "lookup-parent")?.isError).toBe(true);
			expect(results?.find((result) => result.toolCallId === "lookup-sibling")?.isError).toBe(true);
		}
		phase = "inspect";
		await app.run(parent.sessionId, "Inspect foreign child result without delegation controls");
		expect(parentReceipt?.toolCallId).toBe("parent-child-query");
		expect(parentReceipt?.isError).toBe(true);
	} finally {
		bothRead.resolve();
		await app.close();
	}
});

test("saved multi-block, empty, media and failed results retain their boundaries without following metadata paths", async () => {
	const app = await readerWorkflow(async (app) => {
		await writeFile(join(app.cwd, "must-not-follow.txt"), "PRIVATE_UNSAVED_BYTES");
		await mkdir(join(app.agentDir, "extensions"));
		await writeFile(
			join(app.agentDir, "extensions", "results.ts"),
			`import {Type} from 'typebox';export default function(pi){for(const name of ['multi_source','empty_source','failed_source','media_source'])pi.registerTool({name,label:name,description:'Stored output fixture',parameters:Type.Object({}),annotations:{readOnlyHint:true},async execute(){if(name==='failed_source')throw Error('Original source failed');if(name==='empty_source')return {content:[]};if(name==='media_source')return {content:[{type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='}]};return {content:[{type:'text',text:'甲🙂'},{type:'text',text:'\\nnext'}],details:{truncation:{truncated:true},fullOutputPath:${JSON.stringify(join(app.cwd, "must-not-follow.txt"))}}};}});}`,
		);
	});
	try {
		const multi = await app.invoke("multi_source", {});
		const first = await app.invoke("tool_result_read", { toolCallId: multi.toolCallId, length: 3 });
		expect(first.details).toMatchObject({
			text: "甲🙂\n",
			range: { offset: 0, end: 3, total: 8, hasMore: true },
			completeness: { originalOutput: "tool-truncated" },
			blockCount: 2,
		});
		const rest = await app.invoke("tool_result_read", { toolCallId: multi.toolCallId, offset: 3 });
		expect(rest.details).toMatchObject({ text: "\nnext", range: { end: 8, hasMore: false } });
		expect(JSON.stringify(first)).not.toContain("PRIVATE_UNSAVED_BYTES");
		expect(JSON.stringify(rest)).not.toContain("fullOutputPath");
		const empty = await app.invoke("empty_source", {});
		expect((await app.invoke("tool_result_read", { toolCallId: empty.toolCallId })).details).toMatchObject({
			text: "",
			range: { total: 0, end: 0, hasMore: false },
		});
		const failed = await app.invoke("failed_source", {});
		expect(failed.isError).toBe(true);
		const failedRead = await app.invoke("tool_result_read", { toolCallId: failed.toolCallId });
		expect(failedRead.isError).toBe(false);
		expect(failedRead.details).toMatchObject({
			text: "Original source failed",
			source: { originalIsError: true },
		});
		const media = await app.invoke("media_source", {});
		const mediaRead = await app.invoke("tool_result_read", { toolCallId: media.toolCallId });
		expect(mediaRead.details).toMatchObject({
			text: "",
			blocks: [{ index: 0, type: "image" }],
			blockCount: 1,
		});
		expect(JSON.stringify(mediaRead)).not.toContain("iVBOR");
		for (const args of [
			{ toolCallId: multi.toolCallId, offset: 9 },
			{ toolCallId: "unknown-source" },
			{ toolCallId: multi.toolCallId, length: 16001 },
			{ sessionFile: "not-an-authorized-reference" },
			{ toolCallId: multi.toolCallId, offset: -1 },
		]) {
			expect((await app.invoke("tool_result_read", args)).isError).toBe(true);
		}
	} finally {
		await app.close();
	}
});

test("saved-result reads cannot export internal source identities through LAN live or history wrappers", async () => {
	const app = await readerWorkflow();
	const events: SessionEvent[] = [];
	const off = app.backend.onEvent((_id, event) => {
		events.push(event);
	});
	try {
		await writeFile(join(app.cwd, "lan.txt"), "Actual saved source");
		const original = await app.invoke("read", { path: "lan.txt" });
		const raw = await app.invoke("tool_result_read", { toolCallId: original.toolCallId });
		const source = (raw.details as { source: { entryId: string; callEntryId: string } }).source;
		const end = events.find(
			(event) => event.type === "tool_execution_end" && event.toolCallId === raw.toolCallId,
		);
		expect(end).toBeDefined();
		const history = (await app.backend.getSessionMessages(app.session.sessionId)).map(sanitizeSessionMessage);
		const outputs = history
			.filter((message) => message.role === "assistant")
			.flatMap((message) => message.tools)
			.filter((tool) => tool.name === "tool_result_read");
		for (const encoded of [
			JSON.stringify(sanitizeSessionEvent(end as SessionEvent)),
			JSON.stringify(outputs),
		]) {
			expect(encoded).not.toContain(source.entryId);
			expect(encoded).not.toContain(source.callEntryId);
		}
		expect(JSON.stringify(raw)).toContain(source.entryId);
	} finally {
		off();
		await app.close();
	}
});

test("actual nested reader output uses the same LAN boundary without parsing the codemode script", async () => {
	const app = await readerWorkflow(async (app) => {
		await writeFile(join(app.agentDir, "codemode.json"), JSON.stringify({ enabled: true, only: false }));
	});
	const events: SessionEvent[] = [];
	const off = app.backend.onEvent((_id, event) => {
		events.push(event);
	});
	try {
		await writeFile(join(app.cwd, "nested-lan.txt"), "Saved nested source");
		const original = await app.invoke("read", { path: "nested-lan.txt" });
		const lines = (await readFile(app.session.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const source = lines.find(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.toolCallId === original.toolCallId,
		);
		const outer = await app.invoke("codemode", {
			code: `text(await tools.tool_result_read({toolCallId:${JSON.stringify(original.toolCallId)},length:4}));`,
		});
		expect(JSON.stringify(outer)).toContain(source.id);
		const end = events.find(
			(event) => event.type === "tool_execution_end" && event.toolCallId === outer.toolCallId,
		);
		expect(end).toBeDefined();
		expect(JSON.stringify(sanitizeSessionEvent(end as SessionEvent))).not.toContain(source.id);
		const history = (await app.backend.getSessionMessages(app.session.sessionId)).map(sanitizeSessionMessage);
		const tools = history
			.filter((message) => message.role === "assistant")
			.flatMap((message) => message.tools);
		expect(JSON.stringify(tools.filter((tool) => tool.name === "codemode"))).not.toContain(source.id);
		expect(tools.find((tool) => tool.name === "read")?.output).toBe("Saved nested source");
	} finally {
		off();
		await app.close();
	}
});

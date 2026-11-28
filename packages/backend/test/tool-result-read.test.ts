import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { callReply, lastUserIndex, reply, textReply, workflow } from "./helpers/subagent-workflow";

async function readerWorkflow(configure?: (app: Awaited<ReturnType<typeof workflow>>) => Promise<void>) {
	let command = { name: "read", args: {} as object, id: "initial" };
	let receipt: ToolResultMessage | undefined;
	const app = await workflow((context) => {
		const result = context.messages
			.slice(lastUserIndex(context) + 1)
			.find((message) => message.role === "toolResult" && message.toolCallId === command.id) as
			| ToolResultMessage
			| undefined;
		if (!result) return callReply(command.name, command.args, command.id);
		receipt = result;
		return textReply("Use only the actual saved result");
	});
	let session: Awaited<ReturnType<typeof app.create>>;
	try {
		await configure?.(app);
		session = await app.create();
	} catch (error) {
		await app.close();
		throw error;
	}
	let next = 0;
	return {
		...app,
		session,
		async invoke(name: string, args: object, callId?: string) {
			const step = ++next;
			command = { name, args, id: callId ?? `reader-call-${step}` };
			receipt = undefined;
			const before = app.requests.length;
			await app.run(session.sessionId, `Perform reader step ${step}`);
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

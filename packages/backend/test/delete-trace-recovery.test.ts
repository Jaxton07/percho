import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { PiBackend } from "../src/pi-backend";
import { SessionMediaStore } from "../src/session/media-store";
import { traceIO } from "../src/session/trace-io";
import { SessionTraces } from "../src/session/traces";
import { ChannelService } from "../src/tools/channels/service";
import { lifecycleRoot } from "./helpers/lifecycle-root";

function deletePhase(agent: string): string {
	const db = new DatabaseSync(join(agent, "channels", "channels.sqlite"), { readOnly: true });
	try {
		return String(db.prepare("SELECT state FROM fences").get()?.state);
	} finally {
		db.close();
	}
}

async function fixture(archived = false) {
	const f = await lifecycleRoot();
	f.session.appendMessage({ role: "user", content: "fixture", timestamp: Date.now() });
	const source = f.session.getSessionFile();
	if (!source) throw new Error("Expected a saved fixture source");
	const id = f.session.getSessionId();
	const original = await readFile(source);
	const traces = join(dirname(source), "traces");
	const childTraces = join(f.agent, "sessions-subagents", "other-project", "traces");
	await mkdir(traces, { recursive: true });
	await mkdir(childTraces, { recursive: true });
	const main = `trace-${id}.jsonl`;
	const segment = `trace-${id}.old-segment.jsonl`;
	const neighbor = `trace-${id}-other.jsonl`;
	for (const name of [main, segment, neighbor]) await writeFile(join(traces, name), "{}\n");
	await writeFile(join(childTraces, main), "independent child\n");
	const archive = join(f.agent, "session-archive.json");
	if (archived) {
		await writeFile(join(f.agent, "session-archive-initialized.json"), JSON.stringify({ version: 1 }));
		await writeFile(
			archive,
			JSON.stringify({
				version: 1,
				records: [
					{ file: source, id, revision: 1, opId: "archive-op", archivedAt: Date.now(), phase: "archived" },
				],
			}),
		);
	}
	const media = new SessionMediaStore(join(f.agent, "media"));
	return { ...f, source, id, traces, childTraces, main, segment, neighbor, archive, original, media };
}

it.each(["source", "media", "archive", "timeout"] as const)(
	"resumes permanent deletion interrupted at %s without removing neighboring traces",
	async (stage) => {
		const f = await fixture(stage === "archive");
		const unlink = traceIO.unlink;
		const complete = ChannelService.prototype.completeMaintenance;
		const fail =
			stage === "source" || stage === "archive"
				? vi.spyOn(f.media, "deleteOwner").mockRejectedValueOnce(new Error("interrupted after source"))
				: stage === "media"
					? vi.spyOn(ChannelService.prototype, "completeMaintenance").mockImplementation(function (
							this: ChannelService,
							id,
							op,
							outcome,
						) {
							if (outcome === "deleted-traces-pending") throw new Error("interrupted after media");
							return complete.call(this, id, op, outcome);
						})
					: vi.spyOn(traceIO, "unlink").mockImplementation(async (file) => {
							if ([join(f.traces, f.main), join(f.traces, f.segment)].includes(String(file)))
								throw Object.assign(new Error("trace file busy"), { code: "EBUSY" });
							return unlink(file);
						});
		try {
			const first = new PiBackend({ sessionMediaStore: f.media });
			try {
				const deletion = first.deleteSession(f.id, f.source);
				if (stage === "timeout") await expect(deletion).resolves.toBeUndefined();
				else await expect(deletion).rejects.toThrow(/interrupted after/);
				await expect(readFile(f.source)).rejects.toMatchObject({ code: "ENOENT" });
				expect(await readdir(f.traces)).toEqual(expect.arrayContaining([f.main, f.segment, f.neighbor]));
				expect(deletePhase(f.agent)).toBe(stage === "timeout" ? "deleted-traces-pending" : "delete");
			} finally {
				await first.shutdown();
				fail.mockRestore();
			}
			if (stage === "timeout") {
				// Simulate a new instance restoring the same source name and ID before recovery.
				await writeFile(f.source, f.original);
				const replacement = new PiBackend({ sessionMediaStore: f.media });
				try {
					await replacement.init();
					await expect(replacement.deleteSession(f.id, f.source)).rejects.toThrow(/identity changed/);
					expect(deletePhase(f.agent)).toBe("deleted-traces-pending");
					expect(await readdir(f.traces)).toEqual(expect.arrayContaining([f.main, f.segment, f.neighbor]));
				} finally {
					await replacement.shutdown();
				}
				// Removing only the fixture's restored copy lets the original responsibility settle.
				await rm(f.source);
			}
			const recovered = Promise.withResolvers<void>();
			const observeCommit = vi
				.spyOn(ChannelService.prototype, "completeMaintenance")
				.mockImplementation(async function (this: ChannelService, id, op, outcome) {
					try {
						await complete.call(this, id, op, outcome);
						if (id === f.id && outcome === "deleted") recovered.resolve();
					} catch (error) {
						recovered.reject(error);
						throw error;
					}
				});
			void recovered.promise.catch(() => {});
			const second = new PiBackend({ sessionMediaStore: f.media });
			try {
				if (stage === "archive") {
					const original = await readFile(f.archive, "utf8");
					await writeFile(f.archive, original.replace("archive-op", "another-op"));
					await second.init();
					await expect(second.querySessionCatalog({ limit: 10 })).rejects.toThrow();
					expect(await readdir(f.traces)).toEqual(expect.arrayContaining([f.main, f.segment, f.neighbor]));
					await writeFile(f.archive, original);
					await second.querySessionCatalog({ limit: 10 });
					expect(JSON.parse(await readFile(f.archive, "utf8")).records).toEqual([]);
				} else await second.init();
				await recovered.promise;
				expect(deletePhase(f.agent)).toBe("deleted");
				expect(await readdir(f.traces)).toEqual([f.neighbor]);
				expect(await readFile(join(f.childTraces, f.main), "utf8")).toBe("independent child\n");
			} finally {
				observeCommit.mockRestore();
				await second.shutdown();
			}
			// A stale, completed operation must not remove diagnostics published at the same path later.
			await writeFile(f.source, f.original);
			await writeFile(join(f.traces, f.main), "replacement\n");
			const third = new PiBackend({ sessionMediaStore: f.media });
			try {
				await third.init();
				await expect(third.deleteSession(f.id, f.source)).rejects.toThrow(/identity changed/);
				expect(await readFile(join(f.traces, f.main), "utf8")).toBe("replacement\n");
			} finally {
				await third.shutdown();
			}
		} finally {
			fail.mockRestore();
			await f.dispose();
		}
	},
	40_000,
);

it("waits for an in-flight append before unlink, without admitting stale owner callbacks", async () => {
	const f = await lifecycleRoot();
	const directory = f.session.getSessionDir();
	const file = join(directory, "source.jsonl");
	const trace = join(directory, "traces", "trace-session.jsonl");
	const writing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const unlinked = Promise.withResolvers<void>();
	const newWritten = Promise.withResolvers<void>();
	const traces = new SessionTraces({
		agentDir: f.agent,
		limits: { closeTimeoutMs: 30 },
		io: {
			async append(path, data) {
				writing.resolve();
				await release.promise;
				await traceIO.append(path, data);
				if (data.includes('"kind":"replacement"')) newWritten.resolve();
			},
			async unlink(path) {
				await traceIO.unlink(path);
				if (path === trace) unlinked.resolve();
			},
		},
	});
	const owner = {};
	try {
		await traces.start("session", directory, owner);
		traces.recordCustom("session", "original", {}, owner);
		await writing.promise;
		expect(await traces.remove("session", file)).toBe(false);
		expect(traces.snapshot().pendingDeletions).toBe(1);
		traces.recordCustom("session", "stale", {}, owner);
		const replacement = {};
		await traces.start("session", directory, replacement);
		await traces.stop("session", owner);
		traces.recordCustom("session", "stale", {}, owner);
		traces.recordCustom("session", "replacement", {}, replacement);
		release.resolve();
		await unlinked.promise;
		await newWritten.promise;
		await traces.stop("session", replacement);
		expect(await readFile(trace, "utf8")).toContain("replacement");
		expect(await readFile(trace, "utf8")).not.toMatch(/original|stale/);
	} finally {
		release.resolve();
		await traces.disposeAll();
		await f.dispose();
	}
}, 15_000);

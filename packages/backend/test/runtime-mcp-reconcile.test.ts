import type { FileHandle } from "node:fs/promises";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { PiBackend } from "../src/pi-backend";
import { RemoteMutationUnknownError, RuntimeClient } from "../src/runtime/client";
import { startRuntimeServer } from "../src/runtime/server";
import { lifecycleRoot } from "./helpers/lifecycle-root";

const disk = vi.hoisted(() => ({
	write: undefined as undefined | ((target: string) => Promise<void>),
	owner: undefined as FileHandle | undefined,
}));

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		async rename(source: string, target: string) {
			await disk.write?.(target);
			return fs.rename(source, target);
		},
	};
});

// Only the Linux-only lifetime lock needs a substitute on the test host. The server still
// verifies the lock identity and communicates with actual clients over a private Unix socket.
vi.mock("../src/runtime/paths", async (original) => {
	const module = await original<typeof import("../src/runtime/paths")>();
	const { open } = await import("node:fs/promises");
	return {
		...module,
		async acquireOwner(paths: import("../src/runtime/paths").RuntimePaths) {
			disk.owner = await open(paths.lock, "wx", 0o600);
			return disk.owner;
		},
	};
});

type ClientWrite = (client: RuntimeClient, cwd: string) => Promise<unknown>;
const changes: Array<{ method: string; send: ClientWrite; names: string[]; fails?: boolean }> = [
	{
		method: "edit",
		send: (client, cwd) =>
			client.invoke("mcpConfigUpsert", { scope: "user", name: "old", enabled: false, cwd }),
		names: ["old"],
	},
	{
		method: "import",
		send: (client, cwd) => client.invoke("mcpConfigImport", { cwd, json: '{"new":{"command":"offline"}}' }),
		names: ["new", "old"],
	},
	{
		method: "delete",
		send: (client, cwd) => client.invoke("mcpConfigRemove", { scope: "user", name: "old", cwd }),
		names: [],
	},
	{
		method: "failed delete",
		send: (client, cwd) => client.invoke("mcpConfigRemove", { scope: "user", name: "old", cwd }),
		names: ["old"],
		fails: true,
	},
];

it.each(changes)(
	"reconciles $method after the runtime attachment changes",
	async ({ method, send, names, fails }) => {
		const f = await lifecycleRoot();
		const file = join(f.agent, "mcp.json");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const otherEntered = Promise.withResolvers<void>();
		const otherRelease = Promise.withResolvers<void>();
		let writes = 0;
		let prev: RuntimeClient | undefined;
		let next: RuntimeClient | undefined;
		let server: Awaited<ReturnType<typeof startRuntimeServer>> | undefined;
		try {
			await writeFile(file, '{"mcpServers":{"old":{"command":"offline"}}}');
			disk.write = async (target) => {
				if (target === join(f.agent, "model-prefs.json")) {
					otherEntered.resolve();
					await otherRelease.promise;
				}
				if (target !== file) return;
				writes++;
				entered.resolve();
				await release.promise;
				if (fails) throw new Error("injected write failure");
			};
			const socket = join(f.root, "s");
			server = await startRuntimeServer(
				{
					root: f.root,
					agent: f.agent,
					run: f.root,
					logs: f.root,
					socket,
					lock: join(f.root, "owner.lock"),
				},
				() => undefined as never,
			);
			prev = await RuntimeClient.connect(socket);
			const first = await prev.attach("old-attachment");
			await prev.invoke("getLoadedSessions");
			await prev.invoke("getPendingInteractions");
			const write = send(prev, f.cwd).catch((error: unknown) => error);
			await Promise.race([
				entered.promise,
				write.then((result) => {
					throw new Error("MCP write settled before reaching the disk gate", { cause: result });
				}),
			]);
			prev.close();
			const unknown = await write;
			if (!(unknown instanceof RemoteMutationUnknownError)) throw new Error("Expected a lost write receipt");
			// Retry attachment only when the server has recorded the old socket's close.
			const attachedClient = await RuntimeClient.connect(socket);
			next = attachedClient;
			const second = await vi.waitFor(() => attachedClient.attach("new-attachment"));
			expect(second.epoch).toBeGreaterThan(first.epoch);
			let returned = false;
			const list = next.invoke("mcpConfigList", { cwd: f.cwd }).then((value) => {
				returned = true;
				return value;
			});
			void list.catch(() => {});
			await expect(next.invoke("getLoadedSessions")).resolves.toEqual([]);
			await expect(next.invoke("getPendingInteractions")).resolves.toBeDefined();
			const preferences = next.invoke("setModelHidden", {
				provider: "fixture",
				modelId: "offline",
				hidden: true,
			});
			void preferences.catch(() => {});
			await Promise.race([
				otherEntered.promise,
				preferences.then(() => {
					throw new Error("Preferences settled before reaching the disk gate");
				}),
			]);
			expect(await next.queryReceipt(unknown.operation)).toEqual({ state: "pending" });
			expect(returned).toBe(false);
			release.resolve();
			await vi.waitFor(() => expect(returned).toBe(true), { timeout: 10_000 });
			const config = await list;
			otherRelease.resolve();
			await preferences;
			expect(config.global.map((server) => server.name).sort()).toEqual(names);
			if (method === "edit") expect(config.global[0]?.enabled).toBe(false);
			expect(config.restartRequired).toBe(!fails);
			expect(config.contextCwd).toBe(f.cwd);
			expect(config.runtime?.instances).toEqual([]);
			expect((await next.queryReceipt(unknown.operation)).state).toBe(fails ? "failed" : "succeeded");
			expect(writes).toBe(1);
		} finally {
			release.resolve();
			otherRelease.resolve();
			prev?.close();
			next?.close();
			try {
				await server?.stop();
				await disk.owner?.close();
			} finally {
				disk.owner = undefined;
				disk.write = undefined;
				await f.dispose();
			}
		}
	},
	25_000,
);

it.each(["edit", "delete"])("rechecks trust for a queued project %s before touching disk", async (method) => {
	const f = await lifecycleRoot();
	const backend = new PiBackend({ projectTrust: false, permissionGates: false });
	const persist = new ProjectTrustStore(f.agent);
	const folder = join(f.cwd, ".pi");
	const file = join(folder, "mcp.json");
	const original = '{"mcpServers":{"server":{"command":"offline"}}}';
	try {
		await mkdir(folder);
		await writeFile(file, original);
		persist.set(f.cwd, true);
		const input = { scope: "project" as const, cwd: f.cwd, name: "server" };
		const write =
			method === "delete"
				? backend.removeMcpServer(input)
				: backend.upsertMcpServer({ ...input, enabled: false });
		persist.set(f.cwd, false);
		await expect(write).rejects.toThrow(/trust/i);
		expect(await readFile(file, "utf8")).toBe(original);
		expect((await backend.getMcpConfig({ cwd: f.cwd })).restartRequired).toBe(false);
	} finally {
		await backend.shutdown();
		await f.dispose();
	}
});

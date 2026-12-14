import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PiBackend } from "@percho/backend";
import { environmentEntityKey } from "@percho/shared";
import type { IpcMainInvokeEvent } from "electron";
import { expect, it, vi } from "vitest";
import { forgetMedia, mediaHandlers, registerMediaProtocol } from "./chat-media";
import { environmentRouter } from "./environment-router";

const host = vi.hoisted(() => ({ root: "", serve: vi.fn(), save: vi.fn(), open: vi.fn(), reveal: vi.fn() }));
vi.mock("electron", () => ({
	app: { getPath: () => host.root, on: vi.fn() },
	session: { defaultSession: { webRequest: { onBeforeRequest: vi.fn() } } },
	shell: { showItemInFolder: host.reveal },
	protocol: {
		handle: (_: string, handler: typeof host.serve) => {
			host.serve = handler;
		},
	},
	dialog: { showSaveDialog: host.save, showOpenDialog: host.open },
}));
function sender(id: number) {
	const mainFrame = {};
	return {
		senderFrame: mainFrame,
		sender: { id, mainFrame, isDestroyed: () => false },
	} as unknown as IpcMainInvokeEvent;
}
it("requires explicit remote loading, retries after interruption, isolates windows and checks the version before saving", async () => {
	const dir = resolve("../../.local/tmp/chat-media/bridge");
	await mkdir(dir, { recursive: true });
	host.root = await mkdtemp(join(dir, "run-"));
	const backend = { mediaDirectory: () => host.root } as unknown as PiBackend;
	registerMediaProtocol(() => backend);
	const { prepareMedia, mediaAction } = mediaHandlers(backend);
	const env = { kind: "ssh", connectionId: "test", environmentId: "private" } as const;
	const sessionId = environmentEntityKey(env, "one");
	const owner = sender(1);
	let offline = true,
		version = "a".repeat(64),
		reads = 0;
	const detach = environmentRouter.attach(
		env,
		{
			invoke(method, input) {
				expect(method).toBe("readSessionMedia");
				const args = input as { offset?: number; sessionId: string };
				expect(args.sessionId).toBe("one");
				const info = { version, size: 4, mime: "video/mp4" };
				if (args.offset === undefined) return info;
				reads++;
				if (offline) throw Error("disconnected");
				return { ...info, data: Buffer.from("demo").toString("base64") };
			},
		},
		{ epoch: "test", generation: 1 },
	);
	try {
		const ticket = await prepareMedia({ sessionId, target: "demo.mp4" }, owner);
		if (!ticket || "problem" in ticket) throw Error("No media");
		const { url } = ticket;
		expect(reads).toBe(0);
		expect(await mediaAction({ url, action: "load" }, sender(2))).toBeNull();
		await mediaAction({ url, action: "load" }, owner);
		await vi.waitFor(async () =>
			expect((await mediaAction({ url, action: "status" }, owner))?.failed).toBe(true),
		);
		offline = false;
		await mediaAction({ url, action: "load" }, owner);
		await vi.waitFor(async () =>
			expect(await mediaAction({ url, action: "status" }, owner)).toMatchObject({
				ready: true,
				failed: false,
			}),
		);
		expect(await (await host.serve(new Request(url))).text()).toBe("demo");
		const filePath = join(host.root, "copy.mp4");
		host.save.mockResolvedValue({ filePath });
		await mediaAction({ url, action: "save" }, owner);
		expect(await readFile(filePath, "utf8")).toBe("demo");
		host.save.mockImplementationOnce(() => {
			version = "b".repeat(64);
			return { filePath: join(host.root, "stale.mp4") };
		});
		await expect(mediaAction({ url, action: "save" }, owner)).rejects.toThrow();
		await expect(readFile(join(host.root, "stale.mp4"))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(mediaAction({ url, action: "save" }, owner)).rejects.toThrow();
		expect(host.save).toHaveBeenCalledTimes(2);
		forgetMedia(sessionId);
		expect((await host.serve(new Request(url))).status).toBe(404);
		const selected = join(host.root, "replacement.mp4");
		await writeFile(selected, "0000ftypisom12345678");
		host.open.mockResolvedValue({ filePaths: [selected] });
		const local = await prepareMedia({ sessionId: "local", target: "old.mp4", choose: true }, owner);
		if (!local || "problem" in local) throw Error("Missing selection");
		expect(local.name).toBe("replacement.mp4");
		await mediaAction({ url: local.url, action: "reveal" }, owner);
		expect(host.reveal).toHaveBeenCalledWith(selected);
	} finally {
		detach();
		forgetMedia(sessionId);
		forgetMedia("local");
		await rm(host.root, { recursive: true, force: true });
	}
});

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
	root: "",
	watch: vi.fn(),
	open: vi.fn(),
	confirm: vi.fn(),
	trash: vi.fn(),
	openPath: vi.fn<(path: string) => Promise<string>>(),
	send: vi.fn(),
	sendToWindow: vi.fn(),
	handlers: {} as Record<string, (args: unknown, event?: IpcMainInvokeEvent) => Promise<unknown>>,
}));
vi.mock("node:fs", async (original) => ({
	...(await original<typeof import("node:fs")>()),
	watch: host.watch,
}));
vi.mock("electron", () => ({
	app: { getPath: () => host.root, getLocale: () => "en" },
	dialog: { showOpenDialog: host.open, showMessageBox: host.confirm },
	shell: { trashItem: host.trash, openPath: host.openPath },
}));
vi.mock("./invoke", () => ({
	registerInvokeHandlers: (_: unknown, handlers: typeof host.handlers) =>
		Object.assign(host.handlers, handlers),
}));
vi.mock("./send", () => ({ sendToRenderer: host.send, sendToWindow: host.sendToWindow }));
vi.mock("../ui-plugins/seeder", () => ({
	pluginsDir: () => join(host.root, "ui-plugins"),
	builtinPluginsDir: () => join(host.root, "builtin"),
}));

import { loadUiPluginsConfig, updateUiPluginsConfig } from "../ui-plugins/config";
import { UiPluginManager } from "../ui-plugins/manager";
import { UiWorkbenchTrust } from "../ui-plugins/workbench-trust";
import { registerWorkbenchWindow } from "../workbench-window";
import { registerUiPluginManagementIpc, registerUiPluginsIpc } from "./ui-plugins";

const fixtures = fileURLToPath(new URL("../../../../../.local/tmp/plugin-register/", import.meta.url));
let manager: UiPluginManager;
let trust: UiWorkbenchTrust;
let window: EventEmitter;
let workbench: IpcMainInvokeEvent;
const trustPrompt = vi.fn(async () => true);
const managed = (name: string) => join(host.root, "ui-plugins", name);
const invoke = (method: string, args?: unknown, event = workbench) => host.handlers[method]?.(args, event);
const register = () => invoke("uiPluginsRegister");
const remove = (name: string) => invoke("uiPluginsRemove", { name });
const slot = "chat.todo-panel";

async function plugin(dir: string, name = "demo", main = "src/index.ts") {
	await mkdir(join(dir, "src"), { recursive: true });
	await writeFile(join(dir, "plugin.json"), JSON.stringify({ name, main, perchoUi: 1, headless: true }));
	await writeFile(join(dir, "src/index.ts"), "export const demo = true;\n");
	return dir;
}
function choose(path: string) {
	host.open.mockResolvedValue({ canceled: false, filePaths: [path] });
}

beforeEach(async () => {
	vi.resetAllMocks();
	host.watch.mockImplementation((await vi.importActual<typeof import("node:fs")>("node:fs")).watch);
	trustPrompt.mockResolvedValue(true);
	await mkdir(fixtures, { recursive: true });
	host.root = await mkdtemp(join(fixtures, "desktop-"));
	await mkdir(join(host.root, "ui-plugins"));
	await mkdir(join(host.root, "trash"));
	await plugin(join(host.root, "builtin", "system"), "system");
	await plugin(managed("system"), "system");
	host.confirm.mockResolvedValue({ response: 1 });
	host.trash.mockImplementation((path: string) => rename(path, join(host.root, "trash", "copy")));
	host.openPath.mockResolvedValue("");
	window = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		webContents: Object.assign(new EventEmitter(), { mainFrame: {} }),
	});
	const owner = window as unknown as BrowserWindow;
	workbench = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame } as IpcMainInvokeEvent;
	registerWorkbenchWindow(owner);
	manager = new UiPluginManager();
	await manager.scanAll();
	trust = new UiWorkbenchTrust(
		loadUiPluginsConfig,
		(names) => manager.updateConfig({ kind: "trust-workbench", names }),
		trustPrompt,
		(name) => manager.info(name)?.builtin === true,
	);
	registerUiPluginsIpc(manager, trust);
	registerUiPluginManagementIpc(manager, trust);
});

it("recovers the single source watcher and discards stale notifications", async () => {
	vi.useFakeTimers();
	try {
		const listeners: Array<(event: string, path: string) => void> = [];
		const watchers: Array<EventEmitter & { close: ReturnType<typeof vi.fn> }> = [];
		host.watch
			.mockImplementationOnce(() => {
				throw new Error("startup");
			})
			.mockImplementation((_root, _options, listener) => {
				const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
				watchers.push(watcher);
				listeners.push(listener);
				return watcher;
			});
		const notify = vi.fn();
		manager.startWatcher(notify);
		await vi.advanceTimersByTimeAsync(1000);
		expect(watchers).toHaveLength(1);
		watchers[0]?.emit("error", new Error("lost"));
		watchers[0]?.emit("close");
		await vi.advanceTimersByTimeAsync(2000);
		expect(watchers).toHaveLength(2);
		watchers[1]?.emit("close");
		await vi.advanceTimersByTimeAsync(4000);
		manager.startWatcher(notify);
		expect(watchers).toHaveLength(3);
		const scan = vi.spyOn(manager, "scanAll").mockRejectedValueOnce(new Error("scan")).mockResolvedValue([]);
		listeners[0]?.("change", "stale/src/index.ts");
		const change = () => listeners[2]?.("change", "demo/src/index.ts");
		change();
		await vi.advanceTimersByTimeAsync(310);
		expect(notify).not.toHaveBeenCalled();
		change();
		change();
		await vi.advanceTimersByTimeAsync(310);
		expect(notify).toHaveBeenCalledExactlyOnceWith("demo");
		let finish!: () => void;
		scan.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = () => resolve([]);
			}),
		);
		change();
		await vi.advanceTimersByTimeAsync(310);
		manager.disposeWatcher();
		finish();
		await vi.advanceTimersByTimeAsync(10000);
		expect(notify).toHaveBeenCalledOnce();
		expect(watchers[2]?.close).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});
afterEach(async () => {
	window.emit("closed");
	manager.disposeWatcher();
	await manager.pluginState.shutdown();
	await rm(host.root, { recursive: true, force: true });
});

it("keeps the feed directory through disable and restart but never gives a new installation its old feed", async () => {
	const source = await plugin(join(host.root, "external-feed"));
	await writeFile(
		join(source, "plugin.json"),
		JSON.stringify({
			name: "demo",
			main: "src/index.ts",
			perchoUi: 1,
			slots: { [slot]: "demo" },
			feeds: ["build"],
		}),
	);
	choose(source);
	await expect(register()).resolves.toBe("demo");
	await expect(invoke("uiPluginsOpenFeedDir", { name: "demo" })).resolves.toBe(false);
	await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: true });
	const openFeed = async () => {
		await expect(invoke("uiPluginsOpenFeedDir", { name: "demo" })).resolves.toBe(true);
		return host.openPath.mock.lastCall?.[0] ?? "";
	};
	const watch = async (feed = "build") => {
		const subscriptionId = randomUUID();
		await invoke("uiPluginsWatchFeed", { name: "demo", feed, subscriptionId });
		return subscriptionId;
	};
	const waitFor = (subscriptionId: string, snapshot: object) =>
		expect
			.poll(() => host.sendToWindow.mock.calls.map((call) => call[2]))
			.toContainEqual({
				subscriptionId,
				snapshot: expect.objectContaining(snapshot),
			});
	const original = await openFeed();
	const file = join(original, "feed-build.json");
	await writeFile(file, JSON.stringify({ task: "original" }));
	const initial = await watch();
	await waitFor(initial, { status: "ready", data: { task: "original" } });
	await waitFor(await watch("missing"), { status: "unavailable", reason: "undeclared" });
	await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: false });
	await waitFor(initial, { status: "unavailable", reason: "inactive" });
	await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: true });
	expect(await openFeed()).toBe(original);
	const restarted = new UiPluginManager();
	await restarted.scanAll();
	registerUiPluginsIpc(restarted, trust);
	expect(await openFeed()).toBe(original);
	registerUiPluginsIpc(manager, trust);
	await expect(remove("demo")).resolves.toBe(true);
	await expect(register()).resolves.toBe("demo");
	await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: true });
	const next = await openFeed();
	expect(next).not.toBe(original);
	expect(await readFile(file, "utf8")).toContain("original");
	await waitFor(await watch(), { status: "waiting" });
});

it("recovers an initial feed directory failure without remounting the plugin", async () => {
	const dir = await plugin(managed("demo"));
	await writeFile(
		join(dir, "plugin.json"),
		JSON.stringify({
			name: "demo",
			main: "src/index.ts",
			perchoUi: 1,
			slots: { [slot]: "demo" },
			feeds: ["build"],
		}),
	);
	await manager.scanAll();
	await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: true });
	const blocker = join(host.root, "ui-plugin-feeds");
	await writeFile(blocker, "not a directory");
	const subscriptionId = randomUUID();
	await invoke("uiPluginsWatchFeed", { name: "demo", feed: "build", subscriptionId });
	const latest = () => host.sendToWindow.mock.lastCall?.[2];
	await expect
		.poll(latest)
		.toEqual({ subscriptionId, snapshot: { status: "unavailable", reason: "watchUnavailable" } });
	await unlink(blocker);
	await expect.poll(latest).toEqual({ subscriptionId, snapshot: { status: "waiting" } });
});

it.each([{ value: null }, { value: [] }, { value: { demo: "broken" } }])(
	"preserves a malformed feed directory record instead of assigning a new directory: $value",
	async ({ value: feedInstallations }) => {
		const dir = await plugin(managed("demo"));
		await writeFile(
			join(dir, "plugin.json"),
			JSON.stringify({
				name: "demo",
				main: "src/index.ts",
				perchoUi: 1,
				slots: { [slot]: "demo" },
				feeds: ["build"],
			}),
		);
		await manager.scanAll();
		await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: true });
		const config = join(host.root, "ui-plugins.json");
		const stored = JSON.parse(await readFile(config, "utf8"));
		const original = JSON.stringify({ ...stored, feedInstallations });
		await writeFile(config, original);

		await expect(invoke("uiPluginsOpenFeedDir", { name: "demo" })).resolves.toBe(false);
		expect(await readFile(config, "utf8")).toBe(original);
		await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: false });
		expect(JSON.parse(await readFile(config, "utf8")).feedInstallations).toEqual(feedInstallations);
	},
);

it("runs only bundled code without prompting, including when remote content is exposed", async () => {
	await writeFile(join(managed("system"), "src/index.ts"), "export const replaced = true;");
	await mkdir(join(managed("system"), "dist"));
	await writeFile(join(managed("system"), "dist/index.js"), "export const forged = true;");
	await invoke("uiPluginsSetPluginEnabled", { name: "system", enabled: true });
	await trust.authorizeRemote();
	const result = await invoke("uiPluginsReadCode", { name: "system" });
	expect(result).toMatchObject({ code: expect.stringContaining("demo") });
	expect(JSON.stringify(result)).not.toMatch(/forged|replaced/);
	expect(trustPrompt).not.toHaveBeenCalled();
	expect((await loadUiPluginsConfig()).plugins.system?.workbenchTrusted).toBeUndefined();
});

it("excludes only bundled code from legacy remote consent", async () => {
	await plugin(managed("external"), "external");
	for (const name of ["system", "external"])
		await updateUiPluginsConfig({ kind: "set-plugin-enabled", name, enabled: true });
	await manager.scanAll();
	await trust.authorizeRemote();
	expect(trustPrompt).toHaveBeenCalledExactlyOnceWith(["external"]);
	expect((await loadUiPluginsConfig()).plugins.system?.workbenchTrusted).toBeUndefined();
});

it("enables the bundled voice alerts manifest by default but preserves an explicit disable", async () => {
	const manifest = await readFile(
		fileURLToPath(new URL("../../../resources/ui-plugins/builtin/voice-alerts/plugin.json", import.meta.url)),
		"utf8",
	);
	const dir = await plugin(join(host.root, "builtin", "voice-alerts"), "voice-alerts");
	await writeFile(join(dir, "plugin.json"), manifest);
	// A fresh manager discovers the newly installed bundled plugin.
	manager = new UiPluginManager();
	await manager.scanAll();
	expect(manager.info("voice-alerts")).toMatchObject({ builtin: true, enabled: true });
	await updateUiPluginsConfig({ kind: "set-plugin-enabled", name: "voice-alerts", enabled: false });
	await manager.scanAll();
	expect(manager.info("voice-alerts")).toMatchObject({ builtin: true, enabled: false });
});

it("honors bundled defaults until explicitly disabled, never third-party defaults", async () => {
	const external = await plugin(managed("custom"), "custom");
	for (const [name, dir] of [
		["system", join(host.root, "builtin", "system")],
		["custom", external],
	] as const) {
		await writeFile(
			join(dir, "plugin.json"),
			JSON.stringify({ name, main: "src/index.ts", perchoUi: 1, headless: true, defaultEnabled: true }),
		);
	}
	await manager.scanAll();
	expect(manager.canUseState("system")).toBe(true);
	expect(manager.canUseState("custom")).toBe(false);
	await invoke("uiPluginsSetPluginEnabled", { name: "system", enabled: false });
	await manager.scanAll();
	expect(manager.canUseState("system")).toBe(false);
	await invoke("uiPluginsSetPluginEnabled", { name: "custom", enabled: true });
	expect(trustPrompt).toHaveBeenCalledExactlyOnceWith(["custom"]);
});

it("registers under the manifest name without importing dist or carrying over stale trust/assignments", async () => {
	const source = await plugin(join(host.root, "download-main"));
	await mkdir(join(source, "dist"));
	await writeFile(join(source, "dist/index.js"), "old prebuilt code");
	choose(source);
	await updateUiPluginsConfig({ kind: "set-plugin-enabled", name: "demo", enabled: true });
	await updateUiPluginsConfig({ kind: "trust-workbench", names: ["demo"] });
	await updateUiPluginsConfig({ kind: "assign-slot", slot, pluginName: "demo" });
	await expect(register()).resolves.toBe("demo");
	expect(host.open).toHaveBeenCalledWith(
		window,
		expect.objectContaining({ properties: expect.arrayContaining(["openDirectory"]) }),
	);
	expect(manager.info("demo")).toMatchObject({ enabled: false, trusted: false, built: false });
	const config = await loadUiPluginsConfig();
	expect(config.plugins.demo).toBeUndefined();
	expect(config.assignments[slot]).toBeUndefined();
	expect(await readFile(join(managed("demo"), "src/index.ts"), "utf-8")).toBe("export const demo = true;\n");
	await expect(lstat(join(managed("demo"), "dist"))).rejects.toMatchObject({ code: "ENOENT" });
	expect(await readFile(join(source, "dist/index.js"), "utf-8")).toBe("old prebuilt code");
	expect(host.send).toHaveBeenCalledWith("uiPlugins:event", { kind: "config" });
});

it("rejects duplicate, built-in, unsafe main and linked inputs without overwriting or leaking a staging directory", async () => {
	const source = await plugin(join(host.root, "source"));
	await mkdir(managed("demo")); // even an empty directory must not be overwritten
	choose(source);
	await expect(register()).rejects.toThrow("同名");
	expect(await readdir(managed("demo"))).toEqual([]);
	choose(await plugin(join(host.root, "builtin-source"), "system"));
	await expect(register()).rejects.toThrow("内置");
	for (const main of ["../outside.ts", "/absolute/index.ts", "C:\\absolute\\index.ts", "src/missing.ts"]) {
		choose(await plugin(join(host.root, "invalid"), "invalid", main));
		await expect(register()).rejects.toThrow("main");
	}
	const aliased = join(host.root, "linked-source");
	await symlink(source, aliased, "junction");
	choose(aliased);
	await expect(register()).rejects.toThrow("符号链接");
	await symlink(join(source, "src/index.ts"), join(source, "linked.ts"));
	choose(source);
	await expect(register()).rejects.toThrow("符号链接");
	choose(host.root);
	await expect(register()).rejects.toThrow("插件管理目录之外");
	expect((await readdir(join(host.root, "ui-plugins"))).sort()).toEqual(["demo", "system"]);
	expect(host.send).not.toHaveBeenCalled();
});

it("trashes only the confirmed managed copy, clears configuration, and requires fresh trust after re-registering", async () => {
	const source = await plugin(join(host.root, "source"));
	choose(source);
	await register();
	await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: true });
	await invoke("uiPluginsAssignSlot", { slot, pluginName: "demo" });
	await expect(
		invoke("uiPluginsWriteState", {
			name: "demo",
			changes: [{ key: "keep", json: "true" }],
		}),
	).resolves.toEqual({ ok: true });
	expect(trustPrompt).toHaveBeenCalledTimes(1);
	host.confirm.mockResolvedValueOnce({ response: 0 });
	await expect(remove("demo")).resolves.toBe(false);
	expect(host.trash).not.toHaveBeenCalled();
	expect(manager.info("demo")).toMatchObject({ enabled: true, trusted: true });
	host.send.mockClear();
	await expect(remove("demo")).resolves.toBe(true);
	expect(host.trash).toHaveBeenCalledWith(managed("demo"));
	expect(await readFile(join(source, "src/index.ts"), "utf-8")).toContain("export const demo");
	expect(manager.info("demo")).toBeNull();
	const config = await loadUiPluginsConfig();
	expect(config.plugins.demo).toBeUndefined();
	expect(config.assignments[slot]).toBeUndefined();
	expect(host.send).toHaveBeenCalledWith("uiPlugins:event", { kind: "config", deactivated: "demo" });
	await register();
	await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: true });
	expect(trustPrompt).toHaveBeenCalledTimes(2);
	await expect(invoke("uiPluginsReadState", { name: "demo" })).resolves.toEqual({ keep: true });
});

it("can stop a plugin whose manifest became invalid, but cannot enable it again", async () => {
	choose(await plugin(join(host.root, "source")));
	await register();
	await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: true });
	await writeFile(join(managed("demo"), "plugin.json"), "broken json");
	await manager.scanAll();
	expect(manager.info("demo")).toMatchObject({ enabled: true, invalidReason: expect.anything() });
	await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: false });
	await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: true });
	expect(manager.info("demo")?.enabled).toBe(false);
});

it("refuses to trash a different directory substituted while the native dialog is open", async () => {
	choose(await plugin(join(host.root, "source")));
	await register();
	host.confirm.mockImplementationOnce(async () => {
		await rename(managed("demo"), join(host.root, "original"));
		await mkdir(managed("demo"));
		return { response: 1 };
	});
	await expect(remove("demo")).rejects.toThrow("确认期间已变动");
	expect(host.trash).not.toHaveBeenCalled();
	expect(await readdir(managed("demo"))).toEqual([]);
});

it("rejects non-workbench senders, protects built-ins and traversal, and preserves a plugin if trash fails", async () => {
	const frame = { ...workbench, senderFrame: {} } as IpcMainInvokeEvent;
	await expect(invoke("uiPluginsRegister", undefined, frame)).rejects.toThrow("工作台");
	await expect(invoke("uiPluginsRemove", { name: "system" }, frame)).rejects.toThrow("工作台");
	expect(host.open).not.toHaveBeenCalled();
	await expect(remove("system")).rejects.toThrow("内置");
	await expect(remove("../outside")).rejects.toThrow("名称非法");
	await expect(remove("unknown")).rejects.toThrow("不存在");
	expect(host.confirm).not.toHaveBeenCalled();
	host.open.mockResolvedValueOnce({ canceled: true, filePaths: [] });
	await expect(register()).resolves.toBeNull();
	choose(await plugin(join(host.root, "source")));
	await register();
	await invoke("uiPluginsSetPluginEnabled", { name: "demo", enabled: true });
	host.send.mockClear();
	host.trash.mockRejectedValueOnce(new Error("trash unavailable"));
	await expect(remove("demo")).rejects.toThrow("trash unavailable");
	expect(manager.info("demo")).toMatchObject({ enabled: true, trusted: true });
	expect(host.send).not.toHaveBeenCalled();
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	directory: "",
	handlers: {} as Record<string, (args?: unknown) => unknown>,
}));
vi.mock("electron", () => ({ app: { getPath: () => fixture.directory, isPackaged: false }, shell: {} }));
vi.mock("./invoke", () => ({
	registerInvokeHandlers: (_: unknown, handlers: typeof fixture.handlers) => {
		fixture.handlers = handlers;
	},
}));
vi.mock("./send", () => ({ sendToRenderer: vi.fn() }));

import { UiPluginManager } from "../ui-plugins/manager";
import { registerUiPluginsIpc } from "./ui-plugins";

let manager: UiPluginManager;
function invoke(method: string, args?: unknown) {
	const handler = fixture.handlers[method];
	if (!handler) throw new Error(`Unregistered handler: ${method}`);
	return handler(args);
}
const read = (args?: unknown) => invoke("uiPluginsReadState", args);
const write = (args?: unknown) => invoke("uiPluginsWriteState", args);
const name = "demo";
const patch = { name, changes: [{ key: "offset", json: '{"x":30,"y":5}' }] };

beforeEach(async () => {
	fixture.directory = await mkdtemp(join(tmpdir(), "percho-ui-plugin-ipc-"));
	await mkdir(join(fixture.directory, "ui-plugins", name), { recursive: true });
	await writeFile(
		join(fixture.directory, "ui-plugins", name, "plugin.json"),
		JSON.stringify({ name, perchoUi: 1, main: "src/index.ts", headless: true }),
	);
	await registerManager();
});

async function registerManager(safeMode = false) {
	manager = new UiPluginManager(safeMode);
	await manager.scanAll();
	registerUiPluginsIpc(manager, {
		configurePlugin: async (_name, _enabled, apply) => {
			await apply();
			return true;
		},
		serve: (_name, readCode) => readCode(),
	});
}

afterEach(async () => {
	try {
		await manager.pluginState.shutdown();
	} finally {
		await rm(fixture.directory, { recursive: true, force: true });
	}
});

it("只在目标插件启用且可信时接收状态，并能立即读到已接收的值", async () => {
	await expect(write(patch)).resolves.toMatchObject({ ok: false });
	await invoke("uiPluginsSetPluginEnabled", { name, enabled: true });
	await expect(write(patch)).resolves.toEqual({ ok: true });
	await expect(read({ name })).resolves.toEqual({ offset: { x: 30, y: 5 } });

	await invoke("uiPluginsSetPluginEnabled", { name, enabled: false });
	await expect(read({ name })).resolves.toEqual({});
	await expect(write({ name, changes: [{ key: "offset" }] })).resolves.toMatchObject({ ok: false });
	await invoke("uiPluginsSetPluginEnabled", { name, enabled: true });
	await expect(read({ name })).resolves.toEqual({ offset: { x: 30, y: 5 } });
});

it("安全模式禁止读取代码、重建和访问插件状态，但仍可停用插件", async () => {
	await registerManager(true);
	await invoke("uiPluginsSetPluginEnabled", { name, enabled: true });
	expect(manager.info(name)).toMatchObject({ enabled: true, trusted: true });
	await expect(invoke("uiPluginsReadCode", { name })).resolves.toHaveProperty("error");
	await expect(invoke("uiPluginsRebuild", { name })).resolves.toMatchObject({ ok: false });
	await expect(read({ name })).resolves.toEqual({});
	await expect(write(patch)).resolves.toMatchObject({ ok: false });
	await invoke("uiPluginsSetPluginEnabled", { name, enabled: false });
	expect(manager.info(name)).toMatchObject({ enabled: false, trusted: true });
});

it("列表透出停用插件的有效 settings，但不透出无效清单字段", async () => {
	const settings = [{ key: "animate", label: "Animate", type: "toggle", default: true }];
	const manifestPath = join(fixture.directory, "ui-plugins", name, "plugin.json");
	const manifest = { name, perchoUi: 1, main: "src/index.ts", headless: true };
	await writeFile(manifestPath, JSON.stringify({ ...manifest, settings }));
	await manager.scanAll();
	expect(invoke("uiPluginsList")).toMatchObject([{ name, settings, enabled: false }]);

	await writeFile(manifestPath, JSON.stringify({ ...manifest, settings: [{}] }));
	await manager.scanAll();
	expect(invoke("uiPluginsList")).toMatchObject([
		{ name, invalidReason: expect.stringMatching(/^settings/) },
	]);
	expect(manager.info(name)?.settings).toBeUndefined();
});

it("空请求和非法 patch 不会让写入部分生效", async () => {
	await expect(read(null)).resolves.toEqual({});
	await expect(write()).resolves.toMatchObject({ ok: false });
	await invoke("uiPluginsSetPluginEnabled", { name, enabled: true });
	await expect(write({ name })).resolves.toMatchObject({ ok: false });
	await expect(
		write({ name, changes: [...patch.changes, { key: "broken", json: "{" }] }),
	).resolves.toMatchObject({
		ok: false,
	});
	await expect(read({ name })).resolves.toEqual({});
});

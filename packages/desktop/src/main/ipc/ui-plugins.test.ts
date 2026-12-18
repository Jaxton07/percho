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
	manager = new UiPluginManager();
	await manager.scanAll();
	registerUiPluginsIpc(manager, {
		configurePlugin: async (_name, _enabled, apply) => {
			await apply();
			return true;
		},
		serve: (_name, readCode) => readCode(),
	});
});

afterEach(async () => {
	try {
		await manager.pluginState.shutdown();
	} finally {
		await rm(fixture.directory, { recursive: true, force: true });
	}
});

it("只在全局和目标插件均启用时接收状态，并能立即读到已接收的值", async () => {
	await invoke("uiPluginsSetEnabled", { enabled: true });
	await expect(write(patch)).resolves.toMatchObject({ ok: false });
	await invoke("uiPluginsSetPluginEnabled", { name, enabled: true });
	await expect(write(patch)).resolves.toEqual({ ok: true });
	await expect(read({ name })).resolves.toEqual({ offset: { x: 30, y: 5 } });

	await invoke("uiPluginsSetEnabled", { enabled: false });
	await expect(read({ name })).resolves.toEqual({});
	await expect(write({ name, changes: [{ key: "offset" }] })).resolves.toMatchObject({ ok: false });
	await invoke("uiPluginsSetEnabled", { enabled: true });
	await expect(read({ name })).resolves.toEqual({ offset: { x: 30, y: 5 } });
});

it("空请求和非法 patch 不会让写入部分生效", async () => {
	await expect(read(null)).resolves.toEqual({});
	await expect(write()).resolves.toMatchObject({ ok: false });
	await invoke("uiPluginsSetEnabled", { enabled: true });
	await invoke("uiPluginsSetPluginEnabled", { name, enabled: true });
	await expect(write({ name })).resolves.toMatchObject({ ok: false });
	await expect(
		write({ name, changes: [...patch.changes, { key: "broken", json: "{" }] }),
	).resolves.toMatchObject({
		ok: false,
	});
	await expect(read({ name })).resolves.toEqual({});
});

import { EventEmitter } from "node:events";
import { type BrowserWindow as NativeWindow, screen } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UiPluginManager } from "./manager";
import { closeDisabledPets, petCommand, petPopup } from "./pet-windows";

const desktop = vi.hoisted(() => ({
	cursor: { x: 600, y: 400 },
	windows: [] as (NativeWindow & { options: unknown })[],
}));
vi.mock("electron", async () => {
	const { EventEmitter } = await import("node:events");
	const area = { id: 1, workArea: { x: 0, y: 0, width: 1200, height: 800 } };
	return {
		app: { commandLine: { getSwitchValue: () => "x11" } },
		screen: Object.assign(new EventEmitter(), {
			getAllDisplays: () => [area],
			getPrimaryDisplay: () => area,
			getDisplayMatching: () => area,
			getCursorScreenPoint: () => desktop.cursor,
		}),
		BrowserWindow: class extends EventEmitter {
			webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
			setIgnoreMouseEvents = vi.fn();
			showInactive = vi.fn();
			setBounds = vi.fn();
			constructor(readonly options: unknown) {
				super();
				desktop.windows.push(this as unknown as NativeWindow & { options: unknown });
			}
			destroy = vi.fn(() => this.emit("closed"));
			isDestroyed = () => false;
		},
	};
});

let allowed = true;
const owner = {
	webContents: new EventEmitter(),
	isDestroyed: () => false,
	getContentBounds: () => ({ x: 10, y: 10, width: 800, height: 600 }),
} as unknown as NativeWindow;
let state: Record<string, unknown> = {};
const apply = vi.fn(async (_name: string, changes: { key: string; json: string }[]) => {
	for (const { key, json } of changes) state[key] = JSON.parse(json);
});
const manager = {
	canUseState: () => allowed,
	info: () => ({
		contributions: [
			{
				region: "desktop.pet",
				id: "pet",
				pet: { width: 100, height: 200, padding: 10, hitArea: "0% 0%,100% 0%,100% 100%" },
			},
		],
	}),
	pluginState: { read: async () => state, apply },
} as unknown as UiPluginManager;
const prepare = { kind: "prepare", name: "demo", id: "pet", percent: 100 } as const;
beforeEach(() => {
	state = {};
	allowed = true;
	apply.mockClear();
	desktop.cursor = { x: 600, y: 400 };
});
afterEach(() => {
	owner.webContents.emit("did-start-loading");
	desktop.windows.length = 0;
});

async function open(name = "demo", percent = 100) {
	const token = await petCommand(owner, manager, { ...prepare, name, percent });
	if (!token) throw new Error("Missing pet token");
	expect(petPopup(owner, "https://example.org", token)).toBeUndefined();
	const response = petPopup(owner, "about:blank", token);
	expect(response?.action).toBe("allow");
	response?.createWindow?.({});
	expect(petPopup(owner, "about:blank", token)).toBeUndefined();
	const win = desktop.windows.at(-1);
	if (!win) throw new Error("Missing pet window");
	await petCommand(owner, manager, { kind: "show", token });
	return { win, token };
}

it("仅许可授权的桌宠创建一次空白窗，拖放持久化，关闭后旧令牌失效", async () => {
	allowed = false;
	expect(await petCommand(owner, manager, prepare)).toBeNull();
	allowed = true;
	const { token, win } = await open();
	expect(win.options).toMatchObject({ transparent: true, focusable: false, show: false });
	expect(win.showInactive).toHaveBeenCalledOnce();
	apply.mockClear();
	await petCommand(owner, manager, { kind: "start", token, x: 600, y: 400 });
	await petCommand(owner, manager, { kind: "move", token, x: 540, y: 230 });
	expect(apply).not.toHaveBeenCalled();
	await petCommand(owner, manager, { kind: "drop", token, x: 500, y: 200 });
	expect(apply).toHaveBeenCalledOnce();
	expect(win.setBounds).toHaveBeenLastCalledWith({ x: 970, y: 370, width: 120, height: 220 });
	await petCommand(owner, manager, { kind: "close", token });
	expect(win.destroy).toHaveBeenCalledOnce();
	await petCommand(owner, manager, { kind: "show", token });
	expect(win.showInactive).toHaveBeenCalledOnce();
});

it("迁移旧锚点，预览取消不写盘，重新加载后优先使用确认过的位置", async () => {
	state.offset = { x: -80, y: -10 };
	const { token, win } = await open("ds-whale-maid");
	expect(win.setBounds).toHaveBeenLastCalledWith({ x: 600, y: 370, width: 120, height: 220 });
	apply.mockClear();
	await petCommand(owner, manager, { kind: "resize", token, percent: 150, commit: false });
	expect(win.setBounds).toHaveBeenLastCalledWith({ x: 570, y: 265, width: 180, height: 330 });
	screen.emit("display-metrics-changed");
	await petCommand(owner, manager, { kind: "resize", token, percent: 100, commit: true });
	expect(win.setBounds).toHaveBeenLastCalledWith({ x: 600, y: 370, width: 120, height: 220 });
	expect(apply).not.toHaveBeenCalled();
	await petCommand(owner, manager, { kind: "resize", token, percent: 150, commit: true });
	expect(apply).toHaveBeenCalledOnce();
	state.offset = { x: 0, y: 0 };
	const next = await open("ds-whale-maid", 150);
	expect(win.destroy).toHaveBeenCalledOnce();
	expect(next.win.setBounds).toHaveBeenLastCalledWith({ x: 570, y: 265, width: 180, height: 330 });
	allowed = false;
	closeDisabledPets();
	expect(next.win.destroy).toHaveBeenCalledOnce();
});
it("桌宠渲染进程异常及工作台销毁均清理原生窗", async () => {
	const { win } = await open();
	win.webContents.emit("render-process-gone");
	expect(win.destroy).toHaveBeenCalledOnce();
	const next = await open();
	owner.webContents.emit("destroyed");
	expect(next.win.destroy).toHaveBeenCalledOnce();
});

it("拖动中保持命中，取消回到原位，工作台重载回收所有窗口", async () => {
	const { win, token } = await open();
	await petCommand(owner, manager, { kind: "hit", token, active: true });
	await petCommand(owner, manager, { kind: "start", token, x: 600, y: 400 });
	await petCommand(owner, manager, { kind: "move", token, x: 10, y: 10 });
	await petCommand(owner, manager, { kind: "hit", token, active: false });
	expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
	await petCommand(owner, manager, { kind: "cancel", token });
	expect(win.setBounds).toHaveBeenLastCalledWith({ x: 1070, y: 570, width: 120, height: 220 });
	owner.webContents.emit("did-start-loading");
	expect(win.destroy).toHaveBeenCalledOnce();
});

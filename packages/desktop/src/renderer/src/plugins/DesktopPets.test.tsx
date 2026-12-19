// @vitest-environment happy-dom

import { type DesktopPetCommand, emptyTranscript } from "@percho/shared";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const commands = vi.hoisted(() =>
	vi.fn(
		async (command: DesktopPetCommand): Promise<string | null> =>
			command.kind === "prepare" ? "pet-test" : null,
	),
);
vi.mock("../api", () => ({
	getPi: () => ({ uiPluginsPet: commands, uiPluginsReadState: async () => ({}) }),
}));
vi.mock("../stores/sessions", async () => ({
	useSessionsStore: (await import("zustand")).create(() => ({ activeSessionId: "session" })),
}));
vi.mock("../stores/transcript", async () => ({
	useTranscriptStore: (await import("zustand")).create(() => ({ bySession: {} })),
}));

import { useSessionsStore } from "../stores/sessions";
import { useTranscriptStore } from "../stores/transcript";
import { useUiPluginsStore } from "../stores/ui-plugins";
import { DesktopPets } from "./DesktopPets";
import { resetPluginStateForTests } from "./plugin-state";
import { useUiPluginRegistry } from "./registry";

const plugin = {
	name: "demo",
	perchoUi: 1,
	main: "index.tsx",
	enabled: true,
	trusted: true,
	built: true,
	slots: {},
	contributions: [
		{
			id: "main",
			region: "desktop.pet",
			export: "Pet",
			pet: { width: 120, height: 160, padding: 10, hitArea: "50% 0%,100% 100%,0% 100%" },
		},
	],
};
let root: Root;
let doc: Document;
beforeEach(() => {
	useSessionsStore.setState({ activeSessionId: "session" });
	useTranscriptStore.setState({
		bySession: {
			session: { ...emptyTranscript(), agentActive: true, pendingDialogs: [], pendingPermissions: [] },
		},
	});
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	resetPluginStateForTests();
	commands.mockClear();
	doc = document.implementation.createHTMLDocument();
	vi.spyOn(window, "open").mockReturnValue(
		Object.assign(new EventTarget(), {
			document: doc,
			innerWidth: 140,
			innerHeight: 180,
		}) as unknown as Window,
	);
	useUiPluginsStore.setState({ plugins: [plugin] });
	root = createRoot(document.createElement("div"));
});
afterEach(async () => {
	vi.useRealTimers();
	await act(async () => root.unmount());
	useUiPluginRegistry.getState().removePlugin(plugin.name);

	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});
it("在角色内部归一化指针和轻点位置，右键只执行选中动作", async () => {
	const run = vi.fn();
	function Interactive({
		cursor,
		lastClick,
		setMenu,
	}: {
		cursor?: { x: number };
		lastClick?: { y: number };
		setMenu: (items: { label: string; run: () => void }[]) => void;
	}) {
		useEffect(() => setMenu([{ label: "tea", run }]), [setMenu]);
		return (
			<span>
				{cursor?.x},{lastClick?.y}
			</span>
		);
	}
	useUiPluginRegistry.getState().applyPlugin(plugin, { Pet: Interactive }, []);
	await act(async () => root.render(<DesktopPets />));
	const button = doc.querySelector("button");
	if (!button) throw new Error("Missing pet button");
	button.setPointerCapture = vi.fn();
	button.getBoundingClientRect = () => new DOMRect(20, 30, 180, 240);
	doc.elementFromPoint = () => button;
	for (const type of ["pointermove", "pointerdown", "pointerup"]) {
		await act(async () => {
			button.dispatchEvent(
				new PointerEvent(type, { bubbles: true, pointerId: 2, button: 0, clientX: 65, clientY: 210 }),
			);
		});
	}
	expect(doc.body.textContent).toBe("0.25,0.75");
	commands.mockResolvedValueOnce("0");
	await act(async () => {
		button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
	});
	expect(commands).toHaveBeenCalledWith(expect.objectContaining({ kind: "menu", labels: ["tea"] }));
	expect(run).toHaveBeenCalledOnce();
});
it("等待优先于工作，只对同一会话刚结束的回合短暂提示", async () => {
	vi.useFakeTimers();
	const entry = { ...emptyTranscript(), agentActive: true, pendingDialogs: [], pendingPermissions: [] };
	const finished = {
		...entry,
		agentActive: false,
		runEndedAt: 123,
		messages: [{ kind: "assistant" as const, text: "ok", thinking: "", tools: [], timestamp: 123, id: "a" }],
	};
	function Activity({ activity }: { activity: string }) {
		return <span>{activity}</span>;
	}
	useUiPluginRegistry.getState().applyPlugin(plugin, { Pet: Activity }, []);
	await act(async () => root.render(<DesktopPets />));
	expect(doc.body.textContent).toBe("typing");
	await act(async () =>
		useTranscriptStore.setState({ bySession: { session: { ...entry, phase: "awaiting_permission" } } }),
	);
	expect(doc.body.textContent).toBe("waiting");
	await act(async () => useTranscriptStore.setState({ bySession: { session: finished } }));
	expect(doc.body.textContent).toBe("done");
	await act(async () => {
		vi.advanceTimersByTime(2500);
	});
	expect(doc.body.textContent).toBe("idle");
	await act(async () => useTranscriptStore.setState({ bySession: { session: entry, other: finished } }));
	await act(async () => useSessionsStore.setState({ activeSessionId: "other" }));
	expect(doc.body.textContent).toBe("idle");
});
function Pet({ working, clickCount, dragging }: { working: boolean; clickCount: number; dragging: boolean }) {
	return <span>{`${working ? "working" : "idle"}:${clickCount}:${dragging ? "drag" : "rest"}`}</span>;
}
it("角色渲染失败后清理已创建的原生窗，热重载可重新显示", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const Broken = () => {
		throw new Error("broken pet");
	};
	useUiPluginRegistry.getState().applyPlugin(plugin, { Pet: Broken }, []);
	await act(async () => root.render(<DesktopPets />));
	expect(error).toHaveBeenCalled();
	expect(commands).toHaveBeenCalledWith({ kind: "close", token: "pet-test" });
	expect(doc.body.querySelector("button")).toBeNull();
	await act(async () => {
		useUiPluginRegistry.getState().removePlugin(plugin.name);
		useUiPluginRegistry.getState().applyPlugin(plugin, { Pet }, []);
	});
	expect(doc.body.textContent).toBe("working:0:rest");
	expect(window.open).toHaveBeenCalledTimes(2);
});

it("在桌宠窗展示当前会话状态，区分轻点、拖回原点和失去抓取，停用时释放窗口", async () => {
	useUiPluginRegistry.getState().applyPlugin(plugin, { Pet }, []);
	await act(async () => root.render(<DesktopPets />));
	expect(window.open).toHaveBeenCalledWith("about:blank", "pet-test");
	const button = doc.querySelector("button");
	if (!button || !doc) throw new Error("missing pet");
	button.setPointerCapture = vi.fn();
	doc.elementFromPoint = () => button;
	const pointer = async (type: string, x: number) =>
		act(async () => {
			button.dispatchEvent(
				new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, screenX: x, screenY: 10 }),
			);
		});
	expect(doc.body.textContent).toBe("working:0:rest");
	await pointer("pointerdown", 10);
	await pointer("pointerup", 14);
	expect(doc.body.textContent).toBe("working:1:rest");
	await pointer("pointerdown", 10);
	await pointer("pointermove", 15);
	expect(doc.body.textContent).toBe("working:1:drag");
	await pointer("pointerup", 10);
	expect(doc.body.textContent).toBe("working:1:rest");
	expect(commands).toHaveBeenCalledWith({ kind: "drop", token: "pet-test", x: 10, y: 10 });
	await pointer("pointerdown", 10);
	await pointer("pointermove", 50);
	commands.mockClear();
	await pointer("lostpointercapture", 50);
	expect(doc.body.textContent).toBe("working:1:rest");
	expect(commands).toHaveBeenCalledWith({ kind: "cancel", token: "pet-test" });
	expect(commands).toHaveBeenCalledWith({ kind: "hit", token: "pet-test", active: false });
	await act(async () => useUiPluginsStore.setState({ plugins: [{ ...plugin, enabled: false }] }));
	expect(commands).toHaveBeenLastCalledWith({ kind: "close", token: "pet-test" });
	expect(doc.body.textContent).toBe("");
});

// @vitest-environment happy-dom
import type { SessionMeta } from "@percho/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Translate } from "../../i18n";
import { useChannelSubscriptionsStore } from "../../stores/channel-subscriptions";
import { useToastsStore } from "../../stores/toasts";
import {
	canOpenSessionMenu,
	copySessionId,
	copySessionTitle,
	sessionMenuItems,
	sidebarMenuKind,
} from "./session-menu";

function meta(overrides: Partial<SessionMeta>): SessionMeta {
	return { sessionId: "s1", cwd: "/proj/demo", active: true, messageCount: 0, createdAt: 1, ...overrides };
}

describe("archive menu", () => {
	it("shows media and archive icons while preserving disabled archive behavior", () => {
		const items = sessionMenuItems(((key: string) => key) as Translate, {
			sessionId: "s1",
			session: meta({ readOnly: true }),
			pinned: false,
			onRename: () => {},
			onMediaMaintenance: () => {},
		});
		expect(items.find((item) => item.key === "media-maintenance")?.icon).toBeTruthy();
		expect(items.find((item) => item.key === "archive")).toMatchObject({
			disabled: true,
			icon: expect.anything(),
		});
	});

	it("appears before delete and explains active subscriptions", () => {
		useChannelSubscriptionsStore.setState({
			bySession: { s1: { topics: ["news"], revision: 1, generation: 1 } },
		});
		const items = sessionMenuItems(((key: string) => key) as Translate, {
			sessionId: "s1",
			session: meta({ sessionFile: "/a", messageCount: 1 }),
			pinned: false,
			onRename: () => {},
			onDelete: () => {},
		});
		expect(items.map((item) => item.key).slice(-2)).toEqual(["archive", "delete"]);
		expect(items.find((item) => item.key === "archive")).toMatchObject({
			disabled: false,
			tooltip: "sessionArchive.subscriptions",
		});
		useChannelSubscriptionsStore.setState({ bySession: {} });
	});
});

describe("canOpenSessionMenu", () => {
	it("普通会话给菜单", () => {
		expect(canOpenSessionMenu(meta({}))).toBe(true);
	});

	it("只读子会话（后端拒绝写）不给菜单", () => {
		expect(canOpenSessionMenu(meta({ readOnly: true }))).toBe(false);
	});

	it("找不到会话（已关闭）不给菜单", () => {
		expect(canOpenSessionMenu(undefined)).toBe(false);
	});
});

describe("sidebarMenuKind（左栏行右键菜单的形态判定）", () => {
	it("普通会话 → 完整菜单；只读子会话 / 找不到 → 无菜单", () => {
		expect(sidebarMenuKind(meta({}))).toBe("session");
		expect(sidebarMenuKind(meta({ readOnly: true }))).toBe("none");
		expect(sidebarMenuKind(undefined)).toBe("none");
	});
});

const translate = ((key: string) => key) as Translate;

describe("copy session id / title（issue #283）", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		useToastsStore.setState({ toasts: [], overflowCount: 0 });
	});

	it("左栏菜单把两个日常复制项排在诊断信息之前，诊断信息单独分组", () => {
		const items = sessionMenuItems(translate, {
			sessionId: "s1",
			session: meta({}),
			pinned: false,
			onRename: () => {},
			onCopyId: () => {},
			onCopyTitle: () => {},
			onCopyDiagnostics: () => {},
		});
		expect(items.map((item) => item.key).slice(2, 5)).toEqual(["copy-id", "copy-title", "copy"]);
		expect(items.find((item) => item.key === "copy")?.separatorBefore).toBe(true);
	});

	it("没传处理器就不出现（顶栏胶囊菜单仍只有重命名 / 置顶）", () => {
		const items = sessionMenuItems(translate, {
			sessionId: "s1",
			session: meta({}),
			pinned: false,
			onRename: () => {},
		});
		expect(items.map((item) => item.key)).not.toContain("copy-id");
		expect(items.map((item) => item.key)).not.toContain("copy-title");
	});

	it("复制 ID 只写 ID 本身，并给轻提示", async () => {
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		await copySessionId("s1");
		expect(writeText).toHaveBeenCalledExactlyOnceWith("s1");
		expect(useToastsStore.getState().toasts).toMatchObject([
			{ severity: "info", titleKey: "sessionMenu.copyIdDone" },
		]);
	});

	it("复制标题：有名称复制名称", async () => {
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		await copySessionTitle(meta({ name: "重构权限模块" }), translate);
		expect(writeText).toHaveBeenCalledExactlyOnceWith("重构权限模块");
	});

	it("复制标题：没有名称时复制侧栏兜底文本（项目目录末级）", async () => {
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		await copySessionTitle(meta({ cwd: "/work/code/ai/percho" }), translate);
		expect(writeText).toHaveBeenCalledExactlyOnceWith("percho");
	});

	it("剪贴板不可用时明确报错（不是静默）", async () => {
		vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
		await copySessionId("s1");
		expect(useToastsStore.getState().toasts).toMatchObject([
			{ severity: "error", titleKey: "sessionMenu.copyFailed" },
		]);
	});
});

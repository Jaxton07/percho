// @vitest-environment happy-dom
import { environmentEntityKey, type SessionMeta } from "@percho/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Translate, translate } from "../../i18n";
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

const keys = ((key: string) => key) as Translate;
const zh: Translate = (key, params) => translate("zh", key, params);

describe("copy session id / title（issue #302）", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		useToastsStore.setState({ toasts: [], overflowCount: 0 });
	});

	it("左栏复制子菜单只包含独立的 ID、标题和诊断信息", () => {
		const id = vi.fn();
		const title = vi.fn();
		const diagnostics = vi.fn();
		const items = sessionMenuItems(zh, {
			sessionId: "s1",
			session: meta({}),
			pinned: false,
			onRename: () => {},
			copy: { id, title, diagnostics },
		});
		expect(items.map((item) => item.key)).toEqual(["rename", "pin", "copy", "archive"]);
		const children = items.find((item) => item.key === "copy")?.submenu;
		expect(children).toMatchObject([
			{ key: "copy-id", label: "复制会话 ID", onSelect: id },
			{ key: "copy-title", label: "复制会话标题", onSelect: title },
			{ key: "copy-diagnostics", onSelect: diagnostics, separatorBefore: true },
		]);
	});

	it("顶栏胶囊菜单没有复制入口", () => {
		const items = sessionMenuItems(keys, {
			sessionId: "s1",
			session: meta({}),
			pinned: false,
			onRename: () => {},
		});
		expect(items.map((item) => item.key)).not.toContain("copy");
	});

	it("复制会话 ID：只写原始 ID 并给轻提示", async () => {
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		await copySessionId(meta({ name: "官网改版发布前验收清单与上线回归记录" }));
		expect(writeText).toHaveBeenCalledExactlyOnceWith("s1");
		expect(useToastsStore.getState().toasts).toMatchObject([
			{ severity: "info", titleKey: "sessionMenu.copyIdDone" },
		]);
	});

	it("复制会话 ID：SSH 会话去掉环境前缀只写原始 ID", async () => {
		const remote = { kind: "ssh", connectionId: "connection-a", environmentId: "server-a" } as const;
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		await copySessionId(
			meta({
				sessionId: environmentEntityKey(remote, "remote-id"),
				cwd: environmentEntityKey(remote, "/srv/demo"),
				name: "Release review",
			}),
		);
		expect(writeText).toHaveBeenCalledExactlyOnceWith("remote-id");
	});

	it("复制会话标题：只写完整的显示标题并给轻提示", async () => {
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		await copySessionTitle(meta({ name: "官网改版发布前验收清单与上线回归记录" }), zh);
		expect(writeText).toHaveBeenCalledExactlyOnceWith("官网改版发布前验收清单与上线回归记录");
		expect(useToastsStore.getState().toasts).toMatchObject([
			{ severity: "info", titleKey: "sessionMenu.copyTitleDone" },
		]);
	});

	it("复制会话标题：无名称时只写侧栏兜底文本，不修改会话名", async () => {
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		const session = meta({ cwd: "/work/code/ai/percho" });
		await copySessionTitle(session, zh);
		expect(writeText).toHaveBeenCalledExactlyOnceWith("percho");
		expect(session.name).toBeUndefined();
	});

	it("复制 ID / 标题时剪贴板拒绝写入提示失败", async () => {
		vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
		await copySessionId(meta({}));
		expect(useToastsStore.getState().toasts).toMatchObject([
			{ severity: "error", titleKey: "sessionMenu.copyFailed" },
		]);
		useToastsStore.setState({ toasts: [], overflowCount: 0 });
		await copySessionTitle(meta({}), zh);
		expect(useToastsStore.getState().toasts).toMatchObject([
			{ severity: "error", titleKey: "sessionMenu.copyFailed" },
		]);
	});
});

// @vitest-environment happy-dom
import { environmentEntityKey, type SessionMeta } from "@percho/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Translate, translate } from "../../i18n";
import { useChannelSubscriptionsStore } from "../../stores/channel-subscriptions";
import { useToastsStore } from "../../stores/toasts";
import { canOpenSessionMenu, copySessionIdentity, sessionMenuItems, sidebarMenuKind } from "./session-menu";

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

describe("copy session id / title（issue #283）", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		useToastsStore.setState({ toasts: [], overflowCount: 0 });
	});

	it("左栏只露出一个复制入口，子菜单包含会话信息和诊断信息", () => {
		const identity = vi.fn();
		const diagnostics = vi.fn();
		const items = sessionMenuItems(keys, {
			sessionId: "s1",
			session: meta({}),
			pinned: false,
			onRename: () => {},
			copy: { identity, diagnostics },
		});
		expect(items.map((item) => item.key)).toEqual(["rename", "pin", "copy", "archive"]);
		const children = items.find((item) => item.key === "copy")?.submenu;
		expect(children?.map((item) => item.key)).toEqual(["copy-identity", "copy-diagnostics"]);
		expect(children?.[0]?.onSelect).toBe(identity);
		expect(children?.[1]?.onSelect).toBe(diagnostics);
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

	it("把 ID 和完整标题一次写入剪贴板，并给轻提示", async () => {
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		await copySessionIdentity(
			meta({ name: "官网改版发布前验收清单与上线回归记录", sessionFile: "/private/demo.jsonl" }),
			zh,
		);
		expect(writeText).toHaveBeenCalledExactlyOnceWith(
			"会话 ID：s1\n会话标题：官网改版发布前验收清单与上线回归记录",
		);
		expect(useToastsStore.getState().toasts).toMatchObject([
			{ severity: "info", titleKey: "sessionMenu.copyIdentityDone" },
		]);
	});

	it("复制 SSH 会话在搜索中使用的原始 ID 和完整标题", async () => {
		const remote = { kind: "ssh", connectionId: "connection-a", environmentId: "server-a" } as const;
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		await copySessionIdentity(
			meta({
				sessionId: environmentEntityKey(remote, "remote-id"),
				cwd: environmentEntityKey(remote, "/srv/demo"),
				name: "Release review",
			}),
			(key, params) => translate("en", key, params),
		);
		expect(writeText).toHaveBeenCalledExactlyOnceWith("Session ID: remote-id\nSession title: Release review");
	});

	it("复制标题：没有名称时复制侧栏兜底文本（项目目录末级）", async () => {
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		const session = meta({ cwd: "/work/code/ai/percho" });
		await copySessionIdentity(session, zh);
		expect(writeText).toHaveBeenCalledExactlyOnceWith("会话 ID：s1\n会话标题：percho");
		expect(session.name).toBeUndefined();
	});

	it("剪贴板拒绝写入时提示失败", async () => {
		vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
		await copySessionIdentity(meta({}), zh);
		expect(useToastsStore.getState().toasts).toMatchObject([
			{ severity: "error", titleKey: "sessionMenu.copyFailed" },
		]);
	});
});

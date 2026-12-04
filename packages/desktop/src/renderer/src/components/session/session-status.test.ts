import type { SessionMeta } from "@percho/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { sessionAvatarTone, sessionLetter, sessionProjectDir, sessionTitle } from "./session-status";

function meta(overrides: Partial<SessionMeta>): SessionMeta {
	return { sessionId: "s1", cwd: "/proj/demo", active: true, messageCount: 0, createdAt: 1, ...overrides };
}

beforeAll(async () => {
	const daily = await import("../../lib/daily");
	daily.rememberDailyDirectory("/x/daily");
});

it.each(["C:\\Users\\test\\percho", "D:\\代码\\percho\\", "C:/Users/test/percho/"])(
	"Windows 路径的默认标题、项目名和头像均取目录末级：%s",
	(cwd) => {
		const session = meta({ cwd });
		expect(sessionTitle(session, "Untitled")).toBe("percho");
		expect(sessionProjectDir(session)).toBe("percho");
		expect(sessionLetter(session)).toBe("p");
	},
);

describe("sessionTitle", () => {
	it("优先用户/自动命名", () => {
		expect(sessionTitle(meta({ name: "重构权限模块" }), "未命名会话")).toBe("重构权限模块");
	});

	it("无标题回落项目目录末级", () => {
		expect(sessionTitle(meta({ cwd: "/work/code/ai/percho" }), "未命名会话")).toBe("percho");
	});

	it("无目录时回落未命名占位", () => {
		expect(sessionTitle(meta({ cwd: "/" }), "Untitled")).toBe("Untitled");
	});
});

describe("sessionProjectDir", () => {
	it("取 cwd 末级", () => {
		expect(sessionProjectDir(meta({ cwd: "/a/b/c" }))).toBe("c");
		expect(sessionProjectDir(meta({ cwd: "/" }))).toBe("");
	});
});

describe("sessionLetter", () => {
	it("项目名首字母，无则 P", () => {
		expect(sessionLetter(meta({ cwd: "/work/ai-ops" }))).toBe("a");
		expect(sessionLetter(meta({ cwd: "/" }))).toBe("P");
	});
});

// 顶栏胶囊 / 左侧轨道共用这一份文字色：沿用原底色语义，只是搬到字母上
describe("sessionAvatarTone", () => {
	it("只读子代理 accent 优先于一切状态", () => {
		expect(sessionAvatarTone(meta({ readOnly: true }), "working", true)).toBe("text-accent");
	});

	it("审批琥珀优先于当前与日常", () => {
		expect(sessionAvatarTone(meta({ cwd: "/x/daily" }), "attention", true)).toBe("text-amber-500");
	});

	it("当前会话墨色", () => {
		expect(sessionAvatarTone(meta({ cwd: "/x/daily" }), "idle", true)).toBe("text-ink");
	});

	it("日常空间非当前也是墨色（原白底黑字）", () => {
		expect(sessionAvatarTone(meta({ cwd: "/x/daily" }), "idle", false)).toBe("text-ink");
	});

	it("其余状态浅灰（与原浅灰底一致）", () => {
		expect(sessionAvatarTone(meta({ cwd: "/work/percho" }), "idle", false)).toBe("text-ink-faint");
		expect(sessionAvatarTone(meta({ cwd: "/work/percho" }), "done", false)).toBe("text-ink-faint");
	});
});

import type { SessionMeta } from "@percho/shared";
import { beforeAll, describe, expect, it } from "vitest";
import {
	projectToneIndex,
	sessionAvatarTone,
	sessionLetter,
	sessionProjectDir,
	sessionTitle,
} from "./session-status";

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

// 顶栏胶囊 / 左侧轨道共用这一份色板：优先级写错就是两处视觉不一致
describe("projectToneIndex", () => {
	it("同一目录名无论放在哪都是同一档", () => {
		expect(projectToneIndex(meta({ cwd: "/a/percho" }))).toBe(projectToneIndex(meta({ cwd: "/b/c/percho" })));
	});

	it("无目录名固定第一档", () => {
		expect(projectToneIndex(meta({ cwd: "/" }))).toBe(1);
	});
});

describe("sessionAvatarTone", () => {
	it("只读子代理 accent 优先于一切状态", () => {
		expect(sessionAvatarTone(meta({ readOnly: true }), "working", true).className).toBe("text-accent");
	});

	it("审批琥珀优先于当前与日常", () => {
		expect(sessionAvatarTone(meta({ cwd: "/x/daily" }), "attention", true).className).toBe("text-amber-500");
	});

	it("当前会话墨色", () => {
		expect(sessionAvatarTone(meta({ cwd: "/x/daily" }), "idle", true).className).toBe("text-ink");
	});

	it("日常空间非当前 = 灰", () => {
		expect(sessionAvatarTone(meta({ cwd: "/x/daily" }), "idle", false).className).toBe("text-ink-dim");
	});

	it("其余项目用项目色并略淡", () => {
		const tone = sessionAvatarTone(meta({ cwd: "/work/percho" }), "idle", false);
		expect(tone.className).toBe("opacity-80");
		expect(tone.style?.color).toBe(`var(--project-tone-${projectToneIndex(meta({ cwd: "/work/percho" }))})`);
	});
});

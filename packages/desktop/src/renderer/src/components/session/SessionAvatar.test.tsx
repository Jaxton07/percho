// @vitest-environment happy-dom
import type { SessionMeta } from "@percho/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SessionAvatar } from "./SessionAvatar";

vi.mock("thinking-orbs", () => ({ ThinkingOrb: () => <canvas data-orb="" /> }));

const session = {
	sessionId: "s",
	sessionFile: "/s.jsonl",
	cwd: "/project/percho",
	name: "会话",
} as SessionMeta;

it("工作中用粒子替代字母", () => {
	const html = renderToStaticMarkup(<SessionAvatar session={session} status="working" isActive={false} />);
	expect(html).toContain("data-orb");
	expect(html).not.toContain(">P<");
});

it("其余状态是无框字母：不带方块底色，用项目色", () => {
	const html = renderToStaticMarkup(<SessionAvatar session={session} status="idle" isActive={false} />);
	expect(html).toContain(">P<");
	expect(html).not.toContain("bg-ink-faint");
	expect(html).toContain("--project-tone-");
});

it("审批态用琥珀字母", () => {
	const html = renderToStaticMarkup(<SessionAvatar session={session} status="attention" isActive={false} />);
	expect(html).toContain("text-amber-500");
	expect(html).toContain(">P<");
});

it("当前会话墨色字母", () => {
	const html = renderToStaticMarkup(<SessionAvatar session={session} status="idle" isActive />);
	expect(html).toContain("text-ink");
	expect(html).not.toContain("bg-ink");
});

it("完成未读保留项目色字母与绿点", () => {
	const html = renderToStaticMarkup(<SessionAvatar session={session} status="done" isActive={false} />);
	expect(html).toContain("bg-green-500");
	expect(html).toContain(">P<");
});

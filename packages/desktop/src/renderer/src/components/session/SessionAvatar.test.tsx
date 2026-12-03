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

it("审批态保留琥珀字母", () => {
	const html = renderToStaticMarkup(<SessionAvatar session={session} status="attention" isActive={false} />);
	expect(html).toContain("bg-amber-500");
	expect(html).toContain(">P<");
});

it("完成未读保留项目色字母与绿点", () => {
	const html = renderToStaticMarkup(<SessionAvatar session={session} status="done" isActive={false} />);
	expect(html).toContain("bg-green-500");
	expect(html).toContain(">P<");
});

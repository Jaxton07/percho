import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { en } from "../../i18n/en";
import { zh } from "../../i18n/zh";

const fixture = vi.hoisted(() => ({ language: "zh" }));
vi.mock("../../i18n", () => ({
	useT: () => (key: string, params: { topics: string }) => {
		let value: unknown = fixture.language === "zh" ? zh : en;
		for (const part of key.split(".")) value = (value as Record<string, unknown>)[part];
		return (value as string).replace("{topics}", params.topics);
	},
}));

import { SystemMessage } from "./SystemMessage";

afterEach(() => vi.unstubAllGlobals());
describe("channel wake note", () => {
	it.each(["zh", "en"] as const)("localizes channel sources in %s", (language) => {
		vi.stubGlobal("React", React);
		fixture.language = language;
		const html = renderToStaticMarkup(
			<SystemMessage
				message={{
					kind: "system",
					id: "wake",
					text: "",
					timestamp: 1,
					channelWake: { topics: ["work", "team"] },
				}}
			/>,
		);
		expect(html).toContain(
			language === "zh"
				? "因频道 work, team 新消息自动继续"
				: "Automatically continued due to new messages in channel work, team",
		);
		expect(html).toMatch(/^<div class="[^"]*text-left[^"]*">[^<]+<\/div>$/);
		expect(html).toContain("font-mono text-ui-13 font-semibold");
		expect(html).toContain("text-ink-dim");
		expect(html).not.toContain("bg-border");
		expect(html).not.toContain("button");
	});
});

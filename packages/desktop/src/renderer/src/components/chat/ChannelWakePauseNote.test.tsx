import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { en } from "../../i18n/en";
import { zh } from "../../i18n/zh";

const fixture = vi.hoisted(() => ({ language: "zh" }));
vi.mock("../../i18n", () => ({
	useT: () => (key: string) => {
		let value: unknown = fixture.language === "zh" ? zh : en;
		for (const part of key.split(".")) value = (value as Record<string, unknown>)[part];
		return value as string;
	},
}));

import { ChannelWakePauseNote } from "./ChannelWakePauseNote";

afterEach(() => vi.unstubAllGlobals());
describe("channel wake pause feedback", () => {
	it.each(["zh", "en"] as const)("explains failure and recovery in %s", (language) => {
		vi.stubGlobal("React", React);
		fixture.language = language;
		const html = renderToStaticMarkup(
			<ChannelWakePauseNote pause={{ reason: "failed", message: "offline", timestamp: 1 }} />,
		);
		expect(html).toContain(language === "zh" ? "发送消息" : "send a message");
		expect(html).toContain("offline");
		expect(html).not.toContain("<button");
	});
});

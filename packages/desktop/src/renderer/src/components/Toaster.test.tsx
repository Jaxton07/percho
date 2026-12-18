import { REMOTE_DAILY_UNAVAILABLE } from "@percho/shared";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "../i18n/en";
import { zh } from "../i18n/zh";
import { useToastsStore } from "../stores/toasts";

vi.mock("../stores/toasts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../stores/toasts")>();
	return {
		...actual,
		useToastsStore: Object.assign(
			(selector: (state: ReturnType<typeof actual.useToastsStore.getState>) => unknown) =>
				selector(actual.useToastsStore.getState()),
			actual.useToastsStore,
		),
	};
});

const fixture = vi.hoisted(() => ({ language: "zh" }));
vi.mock("../i18n", () => ({
	useT: () => (key: string) => {
		let value: unknown = fixture.language === "zh" ? zh : en;
		for (const part of key.split(".")) value = (value as Record<string, unknown>)[part];
		return value as string;
	},
}));

import { Toaster } from "./Toaster";

beforeEach(() => {
	vi.stubGlobal("React", React);
	vi.useFakeTimers();
	useToastsStore.setState({ toasts: [], overflowCount: 0 });
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("Toast error details", () => {
	it.each(["toast.sessionCreateFailed", "toast.sessionOpenFailed", "toast.forkFailed"] as const)(
		"localizes the remote daily error for %s in both languages",
		(title) => {
			useToastsStore
				.getState()
				.push(
					"warning",
					title,
					`Error invoking IPC: ${REMOTE_DAILY_UNAVAILABLE}: Remote daily sessions are unavailable`,
				);
			for (const [language, expected] of [
				["zh", "日常聊天仅可在本机使用，请选择远端项目"],
				["en", "Daily chat is only available locally. Please select a remote project."],
			] as const) {
				fixture.language = language;
				const html = renderToStaticMarkup(<Toaster />);
				expect(html).toContain(expected);
				expect(html).not.toContain(REMOTE_DAILY_UNAVAILABLE);
				expect(html).not.toContain("Remote daily sessions are unavailable");
			}
		},
	);

	it("preserves unrelated error details", () => {
		fixture.language = "en";
		useToastsStore.getState().push("warning", "toast.sessionOpenFailed", "Unrelated failure: disk full");
		expect(renderToStaticMarkup(<Toaster />)).toContain("Unrelated failure: disk full");
	});
});

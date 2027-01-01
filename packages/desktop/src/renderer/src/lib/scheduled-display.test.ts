// @vitest-environment happy-dom
import { scheduleIssue } from "@percho/shared";
import { expect, it } from "vitest";
import { type Translate, translate } from "../i18n";
import { scheduleDiagnostic } from "./scheduled-display";

it("translates scheduler diagnostics in both locales, including IPC-wrapped errors, not arbitrary provider text", () => {
	const zh: Translate = (key, params) => translate("zh", key, params);
	const en: Translate = (key, params) => translate("en", key, params);
	expect(scheduleDiagnostic(zh, scheduleIssue("replaced"))).toBe("项目目录已被替换。");
	const issue = scheduleIssue("directoryChanged");
	expect(scheduleDiagnostic(zh, issue)).toBe("项目目录不再指向任务保存时的路径。");
	expect(scheduleDiagnostic(en, `Error invoking remote method 'schedule:command': Error: ${issue}`)).toBe(
		"The project directory no longer resolves to the path saved for this task.",
	);
	for (const text of ["CI failed", `Upstream returned ${issue}`, "SCHEDULE:custom"])
		expect(scheduleDiagnostic(zh, text)).toBe(text);
});

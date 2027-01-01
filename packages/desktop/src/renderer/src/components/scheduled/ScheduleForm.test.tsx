// @vitest-environment happy-dom

import type { AvailableModel, ScheduleDraft, ScheduledPlan, ScheduleProposal } from "@percho/shared";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { DatePicker } from "./DatePicker";
import { ScheduleForm } from "./ScheduleForm";

const { pickDirectory } = vi.hoisted(() => ({ pickDirectory: vi.fn<() => Promise<string | null>>() }));
vi.mock("../../api", () => ({ getPi: () => ({ pickDirectory }) }));

// happy-dom doesn't implement Chromium's top layer, which lets a picker
// remain visible outside the dialog's scrolling body.
Object.defineProperties(HTMLElement.prototype, {
	showPopover: { configurable: true, value: vi.fn() },
	hidePopover: { configurable: true, value: vi.fn() },
});

const model: AvailableModel = {
	provider: "test",
	providerName: "Test",
	id: "brief",
	label: "Brief",
	authed: true,
};
const project = "/isolated/project";
const defaults = {
	defaultCwd: project,
	projects: [project],
	models: [model],
	defaultModel: { provider: "test", modelId: "brief" },
	onClose: vi.fn(),
};
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	pickDirectory.mockReset();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "en" });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Expected the control to be present");
	return value;
}

function button(text: string) {
	return required(
		[...document.querySelectorAll<HTMLButtonElement>("dialog button")].find(
			(node) => node.textContent?.trim() === text,
		),
	);
}

function instructions(text: string) {
	const textarea = required(document.querySelector("dialog textarea"));
	const setValue = required(Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set);
	act(() => {
		setValue.call(textarea, text);
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

it("saves a daily task from only the instructions when its project and default model are available", async () => {
	const onSave = vi.fn<(draft: ScheduleDraft) => Promise<void>>().mockResolvedValue(undefined);
	act(() => root.render(<ScheduleForm {...defaults} onSave={onSave} />));
	instructions("Write the daily brief");
	await act(async () => button("Create task").click());
	expect(onSave).toHaveBeenCalledExactlyOnceWith({
		prompt: "Write the daily brief",
		cwd: project,
		timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		rule: { type: "daily", time: "09:00" },
		mode: "dedicated",
		notify: true,
		settings: { provider: "test", modelId: "brief", permission: "default" },
	});
});

function openAdvanced() {
	act(() => required(document.querySelector<HTMLElement>("dialog .sf-advanced > summary")).click());
}

function picker(label: string) {
	return required(
		[...document.querySelectorAll<HTMLButtonElement>("dialog button[aria-haspopup='listbox']")].find(
			(node) => node.getAttribute("aria-label") === label && !node.closest("details:not([open])"),
		),
	);
}

it("opens notification choices directly on the settings row and returns focus after selection", async () => {
	const onSave = vi.fn<(draft: ScheduleDraft) => Promise<void>>().mockResolvedValue(undefined);
	act(() => root.render(<ScheduleForm {...defaults} onSave={onSave} />));
	instructions("Write the daily brief");
	openAdvanced();
	const trigger = picker("Notifications");
	expect(trigger.textContent).toContain("When each run ends");
	act(() => trigger.click());
	expect(document.activeElement?.textContent).toBe("When each run ends");
	act(() => button("No end notification").click());
	expect(trigger.textContent).toContain("No end notification");
	expect(document.activeElement).toBe(trigger);
	expect(document.querySelector("[role='listbox']")).toBeNull();
	await act(async () => button("Create task").click());
	expect(onSave.mock.lastCall?.[0].notify).toBe(false);
});

it("selects the repeat rule directly and shows weekday inputs only for a weekly task", async () => {
	const onSave = vi.fn<(draft: ScheduleDraft) => Promise<void>>().mockResolvedValue(undefined);
	act(() => root.render(<ScheduleForm {...defaults} onSave={onSave} />));
	instructions("Plan the week");
	expect(document.querySelector("fieldset")).toBeNull();
	act(() => picker("Repeat").click());
	act(() => button("Weekly / weekdays").click());
	const saturday = required(document.querySelector<HTMLInputElement>("input[aria-label='Sat']"));
	act(() => saturday.click());
	expect(saturday.checked).toBe(true);
	act(() => picker("Repeat").click());
	act(() => button("Every day").click());
	expect(document.querySelector("fieldset")).toBeNull();
	act(() => picker("Repeat").click());
	act(() => button("Weekly / weekdays").click());
	await act(async () => button("Create task").click());
	expect(onSave.mock.lastCall?.[0].rule).toEqual({ type: "weekly", days: [1, 2, 3, 4, 5, 6], time: "09:00" });
});

it("shows session and permission consequences in the menu before the user chooses", async () => {
	const onSave = vi.fn<(draft: ScheduleDraft) => Promise<void>>().mockResolvedValue(undefined);
	act(() => root.render(<ScheduleForm {...defaults} onSave={onSave} />));
	instructions("Summarize changes");
	openAdvanced();
	act(() => picker("Session").click());
	const choice = (text: string) =>
		required(
			[...document.querySelectorAll<HTMLButtonElement>("[role='option']")].find((item) =>
				item.textContent?.startsWith(text),
			),
		);
	expect(choice("New chat each run").textContent).toContain("without bringing in previous context");
	act(() => choice("New chat each run").click());
	act(() => picker("Permissions").click());
	expect(choice("Full access").textContent).toContain("without tool approval");
	act(() => choice("Full access").click());
	expect(picker("Permissions").textContent).toContain("Full access");
	await act(async () => button("Create task").click());
	expect(onSave.mock.lastCall?.[0]).toMatchObject({ mode: "fresh", settings: { permission: "fullAccess" } });
});

it("can change project, model and effort on their rows without opening another section", async () => {
	const onSave = vi.fn<(draft: ScheduleDraft) => Promise<void>>().mockResolvedValue(undefined);
	const other = { ...model, id: "second", label: "Second" };
	pickDirectory.mockResolvedValue("/isolated/another");
	act(() => root.render(<ScheduleForm {...defaults} models={[model, other]} onSave={onSave} />));
	instructions("Summarize changes");
	openAdvanced();
	act(() => picker("Project directory").click());
	expect(button(project).getAttribute("aria-selected")).toBe("true");
	await act(async () => button("Choose local folder…").click());
	expect(picker("Project directory").textContent).toContain("another");
	act(() => picker("Task model").click());
	act(() => button("Second · Test").click());
	act(() => picker("Reasoning effort").click());
	act(() => button("High").click());
	await act(async () => button("Create task").click());
	expect(onSave.mock.lastCall?.[0]).toMatchObject({
		cwd: "/isolated/another",
		settings: { provider: "test", modelId: "second", thinkingLevel: "high" },
	});
});

it("does not silently use another model or invent a project when defaults are missing", async () => {
	const onSave = vi.fn<(draft: ScheduleDraft) => Promise<void>>().mockResolvedValue(undefined);
	act(() =>
		root.render(
			<ScheduleForm
				{...defaults}
				defaultCwd={undefined}
				defaultModel={{ provider: "test", modelId: "unavailable" }}
				onSave={onSave}
			/>,
		),
	);
	instructions("Write the daily brief");
	await act(async () => button("Create task").click());
	expect(onSave).not.toHaveBeenCalled();
	expect(document.activeElement?.getAttribute("aria-label")).toBe("Project directory");
	act(() => (document.activeElement as HTMLButtonElement).click());
	act(() => button(project).click());
	await act(async () => button("Create task").click());
	expect(onSave).not.toHaveBeenCalled();
	expect(document.activeElement?.getAttribute("aria-label")).toBe("Task model");
	act(() => (document.activeElement as HTMLButtonElement).click());
	act(() => button("Brief · Test").click());
	await act(async () => button("Create task").click());
	expect(onSave).toHaveBeenCalledOnce();
});

it("can choose a local folder without a previously added project", async () => {
	const onSave = vi.fn<(draft: ScheduleDraft) => Promise<void>>().mockResolvedValue(undefined);
	pickDirectory.mockResolvedValue(project);
	act(() => root.render(<ScheduleForm {...defaults} defaultCwd={undefined} projects={[]} onSave={onSave} />));
	instructions("Write the daily brief");
	const choose = required(
		document.querySelector<HTMLButtonElement>("button[aria-label='Project directory']"),
	);
	expect(choose.textContent).toContain("Choose local folder…");
	await act(async () => choose.click());
	expect(pickDirectory).toHaveBeenCalledOnce();
	expect(onSave).not.toHaveBeenCalled();
	await act(async () => button("Create task").click());
	expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ cwd: project }));
});

it("reviews a wake draft with its original stop condition and chat settings, without sending either as overrides", async () => {
	const proposal: ScheduleProposal = {
		id: "draft",
		source: { sessionId: "chat", sessionFile: "/isolated/chat.jsonl" },
		draft: {
			mode: "wake",
			cwd: project,
			prompt: "Remind me to check the report",
			stopCondition: "The final report is published",
			notify: true,
			timeZone: "Asia/Shanghai",
			rule: { type: "daily", time: "09:00" },
		},
		currentSettings: { provider: "test", modelId: "brief", thinkingLevel: "high", permission: "fullAccess" },
	};
	const onSave = vi.fn<(draft: ScheduleDraft) => Promise<void>>().mockResolvedValue(undefined);
	act(() => root.render(<ScheduleForm {...defaults} proposal={proposal} onSave={onSave} />));
	const { stopCondition, ...draft } = proposal.draft;
	const receipt = required(document.querySelector("article"));
	expect(receipt.textContent).toContain("Allow the task to end itself once this condition is met:");
	expect(receipt.textContent).toContain(stopCondition);
	expect(receipt.textContent).not.toContain("Without a report");
	expect(receipt.textContent).toContain("Asia/Shanghai");
	expect(receipt.textContent).toContain("Wake this chat");
	expect(receipt.textContent).toContain("Full access");
	expect(receipt.textContent).not.toContain("Brief");
	const details = required(document.querySelector<HTMLDetailsElement>("dialog details.sf-advanced"));
	expect(details.open).toBe(false);
	const summary = required(details.querySelector("summary"));
	expect(summary.textContent).toContain("Run settings");
	act(() => summary.click());
	expect(details.open).toBe(true);
	expect(details.textContent).toContain("Brief");
	expect(details.textContent).toContain("High");
	act(() => button("Edit").click());
	instructions("Remind me about the report and send a short summary");
	await act(async () => button("Review changes").click());
	expect(onSave).not.toHaveBeenCalled();
	expect(document.querySelector("article .sf-stop-condition")?.textContent).toContain(stopCondition);
	expect(document.querySelector<HTMLDetailsElement>("dialog details.sf-advanced")?.open).toBe(false);
	await act(async () => button("Confirm and enable").click());
	expect(onSave).toHaveBeenCalledExactlyOnceWith({
		...draft,
		prompt: "Remind me about the report and send a short summary",
	});
});

it("explains the result requirement in the check draft confirmation and preserves it through edits", async () => {
	const proposal: ScheduleProposal = {
		id: "check-draft",
		source: { sessionId: "chat", sessionFile: "/isolated/chat.jsonl" },
		draft: {
			mode: "wake",
			cwd: project,
			prompt: "Check the report",
			requireResult: true,
			notify: true,
			timeZone: "UTC",
			rule: { type: "daily", time: "09:00" },
		},
	};
	const onSave = vi.fn<(draft: ScheduleDraft) => Promise<void>>().mockResolvedValue(undefined);
	act(() => root.render(<ScheduleForm {...defaults} proposal={proposal} onSave={onSave} />));
	const note =
		"Report the result whether the check completes or cannot be completed. Without a report, it does not count as complete.";
	expect(required(document.querySelector("article")).textContent).toContain(note);
	act(() => button("Edit").click());
	instructions("Check the latest report");
	await act(async () => button("Review changes").click());
	expect(required(document.querySelector("article")).textContent).toContain(note);
	expect(onSave).not.toHaveBeenCalled();
	await act(async () => button("Confirm and enable").click());
	expect(onSave).toHaveBeenCalledExactlyOnceWith({ ...proposal.draft, prompt: "Check the latest report" });
});

it("lets an existing task clear its explicit reasoning override with Model default", async () => {
	const plan: ScheduledPlan = {
		id: "plan",
		name: "Daily brief",
		status: "paused",
		anchorAt: Date.now(),
		version: 1,
		mode: "dedicated",
		cwd: project,
		prompt: "Write the daily brief",
		stopCondition: "The project has shipped",
		requireResult: false,
		notify: true,
		timeZone: "UTC",
		rule: { type: "daily", time: "09:00" },
		settings: { provider: "test", modelId: "brief", thinkingLevel: "high", permission: "default" },
	};
	const onSave = vi.fn<(draft: ScheduleDraft) => Promise<void>>().mockResolvedValue(undefined);
	act(() => root.render(<ScheduleForm {...defaults} plan={plan} onSave={onSave} />));
	const condition = required(document.querySelector(".sf-stop-condition"));
	expect(condition.textContent).toContain(plan.stopCondition);
	expect(condition.querySelector("input, textarea, [contenteditable]")).toBeNull();
	openAdvanced();
	act(() => picker("Reasoning effort").click());
	act(() => button("Model default").click());
	await act(async () => button("Save changes").click());
	expect(onSave).toHaveBeenCalledWith(
		expect.objectContaining({
			requireResult: false,
			settings: { provider: "test", modelId: "brief", permission: "default" },
		}),
	);
	expect(onSave.mock.lastCall?.[0].settings).not.toHaveProperty("thinkingLevel");
	expect(onSave.mock.lastCall?.[0]).not.toHaveProperty("stopCondition");
});

it("filters history with a month grid and clears with an empty date, without a time selector", () => {
	function PickerHarness() {
		const [value, change] = useState("");
		return (
			<>
				<DatePicker
					value={value}
					onChange={change}
					allowed={["2026-03-31", "2026-04-01"]}
					placeholder="Filter by date"
				/>
				<output>{value}</output>
			</>
		);
	}
	act(() => root.render(<PickerHarness />));
	const trigger = required(host.querySelector<HTMLButtonElement>("[aria-label='Filter by date']"));
	act(() => trigger.click());
	expect(host.querySelector("[role='grid']")?.getAttribute("aria-label")).toBe("April 2026");
	expect(host.querySelector("[role='listbox'], input, select")).toBeNull();
	const date = (label: string) =>
		required(host.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`));
	act(() => date("Thursday, April 2, 2026").click());
	expect(host.querySelector("output")?.textContent).toBe("");
	act(() => date("Previous month").click());
	act(() => date("Tuesday, March 31, 2026").click());
	expect(host.querySelector("output")?.textContent).toBe("2026-03-31");
	act(() => trigger.click());
	act(() =>
		required([...host.querySelectorAll("button")].find((node) => node.textContent === "Clear date")).click(),
	);
	expect(host.querySelector("output")?.textContent).toBe("");
});

// @vitest-environment happy-dom
import { emptyTranscript, type SessionGoal } from "@percho/shared";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { getExecutionApi, startGoal, setSessionGoal } = vi.hoisted(() => ({
	getExecutionApi: vi.fn(),
	startGoal: vi.fn(),
	setSessionGoal: vi.fn(),
}));
vi.mock("../composer/goal-start", () => ({ startGoal }));
vi.mock("../../environment-api", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../environment-api")>()),
	getExecutionApi,
}));

import { useI18nStore } from "../../i18n";
import { moveGoalDraft, openGoal, useGoalDraftStore } from "../../stores/goal";
import { installSessionBaseline } from "../../stores/session-baseline-install";
import { beginSessionBaseline } from "../../stores/session-event-boundary";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { GoalPanel } from "./GoalPanel";
import { SystemMessage } from "./SystemMessage";
import { UserMessage } from "./UserMessage";

const goal = {
	id: "goal-id",
	status: "active" as const,
	text: "Finish CI\nDo not merge",
	elapsedMs: 19_432_000,
};
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function view(id?: string, submissions: string[] = []) {
	await act(() =>
		root.render(
			<>
				<GoalPanel key={id} sessionId={id} />
				{submissions.map((submissionId) => (
					<div key={submissionId} data-submission={submissionId}>
						<UserMessage
							sessionId={id}
							message={{
								kind: "user",
								id: submissionId,
								goalSubmissionId: submissionId,
								text: goal.text,
								images: [],
								timestamp: 1,
							}}
						/>
					</div>
				))}
			</>,
		),
	);
}
function publish(sessionId: string, goal: SessionGoal | null) {
	return act(() => useTranscriptStore.getState().applyEvent(sessionId, { type: "goal_update", goal }));
}
function snapshot(sessionId: string, goal: SessionGoal, sequence: number) {
	return act(() => {
		const token = beginSessionBaseline(sessionId);
		installSessionBaseline(sessionId, token, {
			sequence,
			hydrationToken: `goal:${sessionId}`,
			meta: {
				sessionId,
				cwd: "/project",
				sessionFile: "/project/session.jsonl",
				active: true,
				messageCount: 0,
				createdAt: 1,
				name: "Goal test",
			},
			permissionMode: "default",
			transcript: { ...emptyTranscript(), goal },
		});
	});
}
function button(label: string) {
	const result = [...container.querySelectorAll("button")].find(
		(b) => (b.getAttribute("aria-label") ?? b.textContent) === label,
	);
	if (!result) throw new Error(`Missing button: ${label}`);
	return result;
}
async function click(label: string) {
	await act(async () => button(label).click());
}
function target(submissionId: string) {
	const result = container.querySelector<HTMLButtonElement>(`[data-submission="${submissionId}"] button`);
	if (!result) throw new Error(`Missing goal message action: ${submissionId}`);
	return result;
}
function escapeEditor() {
	return act(() => {
		const editor = container.querySelector("textarea");
		editor?.focus();
		editor?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	});
}
async function edit(value: string) {
	const editor = container.querySelector("textarea");
	if (!editor) throw new Error("Missing editor");
	await act(() => {
		Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(editor, value);
		editor.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

beforeEach(() => {
	vi.stubGlobal("React", React);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	getExecutionApi.mockClear().mockReturnValue({ setSessionGoal });
	useI18nStore.setState({ language: "en" });
	startGoal.mockReset();
	setSessionGoal.mockReset();
	useGoalDraftStore.setState({ panels: {} });
	useTranscriptStore.setState({ bySession: {} });
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(() => root.unmount());
	container.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("links the focusable message action and the capsule header to one disclosure, by submission ID", async () => {
	await publish("message", { ...goal, submissionId: "latest" });
	await view("message", ["older", "latest"]);
	const latest = target("latest");
	const older = target("older");
	const disclosure = button("Expand goal");
	const controls = disclosure.getAttribute("aria-controls");
	expect(controls).toBeTruthy();
	expect(latest.getAttribute("aria-controls")).toBe(controls);
	expect(latest.getAttribute("aria-expanded")).toBe("false");
	expect(older.getAttribute("aria-disabled")).toBe("true");
	await act(() => older.click());
	expect(disclosure.getAttribute("aria-expanded")).toBe("false");

	// Native focusable button: mouse and keyboard activation share the click handler.
	expect(latest.type).toBe("button");
	latest.focus();
	expect(document.activeElement).toBe(latest);
	await act(() => latest.click());
	expect(document.activeElement).toBe(latest);
	expect(latest.getAttribute("aria-expanded")).toBe("true");
	expect(disclosure.getAttribute("aria-expanded")).toBe("true");
	await publish("message", { ...goal, status: "paused", text: "Revised goal", submissionId: "latest" });
	expect(container.querySelector("textarea")?.value).toBe("Revised goal");
	await escapeEditor();
	expect(document.activeElement).toBe(disclosure);
	expect(latest.getAttribute("aria-expanded")).toBe("false");
	await click("Expand goal");
	expect(latest.getAttribute("aria-expanded")).toBe("true");
	latest.focus();
	await act(() => latest.click());
	expect(document.activeElement).toBe(latest);
	expect(disclosure.getAttribute("aria-expanded")).toBe("false");
	expect(setSessionGoal).not.toHaveBeenCalled();
});

it("only opens a completed capsule on explicit activation and never opens a replacement or deleted goal", async () => {
	const completed = {
		...goal,
		status: "completed" as const,
		text: "Finished after an edit",
		submissionId: "done",
	};
	await publish("completed", completed);
	await view("completed", ["done"]);
	const done = target("done");
	expect(container.querySelector("section")).toBeNull();
	expect(done.getAttribute("aria-expanded")).toBe("false");
	done.focus();
	await act(() => done.click());
	expect(document.activeElement).toBe(done);
	expect(done.getAttribute("aria-expanded")).toBe("true");
	const header = button("Collapse goal");
	expect(done.getAttribute("aria-controls")).toBe(header.getAttribute("aria-controls"));
	const editor = container.querySelector("textarea");
	expect(editor?.value).toBe(completed.text);
	expect(editor?.readOnly).toBe(true);
	expect(container.querySelector("section")?.querySelectorAll("button")).toHaveLength(1);
	await act(() =>
		editor?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })),
	);
	expect(setSessionGoal).not.toHaveBeenCalled();
	expect(startGoal).not.toHaveBeenCalled();
	await escapeEditor();
	expect(container.querySelector("section")).toBeNull();
	expect(done.getAttribute("aria-expanded")).toBe("false");
	await act(() => done.click());
	await click("Collapse goal");
	expect(done.getAttribute("aria-expanded")).toBe("false");

	await act(() => done.click());
	await act(() => {
		useTranscriptStore.getState().applyEvent("completed", {
			type: "goal_update",
			goal: { ...goal, id: "new-goal", submissionId: "new" },
		});
		// The enabled DOM can outlast the authoritative update until React commits.
		done.click();
	});
	expect(done.getAttribute("aria-disabled")).toBe("true");
	await act(() => done.click());
	expect(button("Expand goal").getAttribute("aria-expanded")).toBe("false");
	await publish("completed", null);
	await act(() => done.click());
	expect(container.querySelector("section")).toBeNull();
});

it("restores the unsent replacement after inspecting the completed goal from its message", async () => {
	const submittedGoal = { ...goal, submissionId: "original" };
	await publish("replacement", submittedGoal);
	await view("replacement", ["original"]);
	await click("Expand goal");
	await edit("Keep this replacement");
	await publish("replacement", { ...submittedGoal, status: "completed" });
	const original = target("original");
	await act(() => original.click());
	expect(container.querySelector("textarea")?.value).toBe(goal.text);
	await escapeEditor();
	expect(original.getAttribute("aria-expanded")).toBe("false");
	expect(container.querySelector("textarea")?.readOnly).toBe(false);
	expect(container.querySelector("textarea")?.value).toBe("Keep this replacement");
	expect(button("Start goal").disabled).toBe(false);
});

it("opens an existing goal without work, preserves unsaved text, and updates only on submit", async () => {
	await publish("edit", goal);
	setSessionGoal.mockResolvedValue(undefined);
	await view("edit");
	expect(container.querySelector("time")?.textContent).toBe("5h 23m 52s");
	await click("Expand goal");
	await edit("Update CI\n\nDo not merge");
	await click("Collapse goal");
	await view("other");
	expect(container.querySelector("textarea")).toBeNull();
	await view("edit");
	await click("Expand goal");
	expect(container.querySelector("textarea")?.value).toBe("Update CI\n\nDo not merge");
	expect(setSessionGoal).not.toHaveBeenCalled();
	await act(async () =>
		container
			.querySelector("textarea")
			?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })),
	);
	expect(setSessionGoal).toHaveBeenCalledExactlyOnceWith({
		sessionId: "edit",
		goalId: goal.id,
		action: "update",
		text: "Update CI\n\nDo not merge",
	});
});

it("keeps unsent edits as a new draft when the goal finishes during editing", async () => {
	await publish("edit", goal);
	await view("edit");
	await click("Expand goal");
	await edit("Check the other branch");
	await click("Collapse goal");
	await publish("edit", { ...goal, status: "completed" });
	await act(() => openGoal("edit"));
	expect(container.querySelector("textarea")?.value).toBe("Check the other branch");
	expect(startGoal).not.toHaveBeenCalled();
	await click("Start goal");
	expect(startGoal).toHaveBeenCalledExactlyOnceWith("edit", "Check the other branch");
	expect(setSessionGoal).not.toHaveBeenCalled();
});
it("keeps the original creation input after rejection and never starts on open", async () => {
	await view("create");
	await act(() => openGoal("create"));
	expect(button("Start goal").disabled).toBe(true);
	await edit("  Original\nLimits  ");
	expect(startGoal).not.toHaveBeenCalled();
	startGoal.mockRejectedValue(new Error("connection refused"));
	await click("Start goal");
	expect(startGoal).toHaveBeenCalledExactlyOnceWith("create", "  Original\nLimits  ");
	expect(container.querySelector("textarea")?.value).toBe("  Original\nLimits  ");
	expect(container.querySelector('[role="status"]')?.textContent).toContain(
		"Could not apply the goal change",
	);
});

it("does not report a lost stop as paused or resend before an authoritative reconnect snapshot", async () => {
	await snapshot("remote", goal, 1);
	await view("remote");
	setSessionGoal.mockRejectedValue(new Error("[PERCHO_REMOTE_OUTCOME_UNKNOWN] lost"));
	await click("Pause goal");
	expect(getExecutionApi).toHaveBeenCalledWith("remote");
	expect(button("Pause goal").disabled).toBe(true);
	expect(container.textContent).toContain("Check the session state");
	await act(() => useTranscriptStore.getState().loadHistory("remote", []));
	expect(button("Pause goal").disabled).toBe(true);
	await click("Pause goal");
	expect(setSessionGoal).toHaveBeenCalledTimes(1);
	await snapshot("remote", { ...goal, status: "paused", pauseReason: "limit" }, 2);
	expect(button("Resume goal").disabled).toBe(false);
	expect(container.textContent).toContain("50");
	await publish("remote", { ...goal, status: "completed" });
	expect(container.querySelector("time")).toBeNull();
	const receipt = useTranscriptStore
		.getState()
		.bySession.remote?.messages.find((message) => message.kind === "system" && message.goalCompleted);
	if (receipt?.kind !== "system") throw new Error("Missing goal history");
	await act(() => root.render(<SystemMessage message={receipt} />));
	expect(container.querySelector("summary")?.textContent).toBe("Goal completed");
	expect(container.querySelector("details p")?.textContent).toBe(goal.text);
});

it("ticks during review, preserves edits while paused, and waits for the confirmed deletion state", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	vi.setSystemTime(10_000);
	await publish("controls", { ...goal, phase: "reviewing", elapsedMs: 12_000, runningSince: Date.now() });
	await view("controls");
	await click("Expand goal");
	expect(container.textContent).toContain("Reviewing");
	await act(() => vi.advanceTimersByTime(2_000));
	expect(container.querySelector("time")?.textContent).toBe("0h 0m 14s");
	await edit("Unsaved change");
	setSessionGoal.mockResolvedValue(undefined);
	await click("Pause goal");
	expect(setSessionGoal).toHaveBeenLastCalledWith({
		sessionId: "controls",
		action: "pause",
		goalId: goal.id,
	});
	await publish("controls", { ...goal, status: "paused", elapsedMs: 14_000 });
	await act(() => vi.advanceTimersByTime(5_000));
	expect(container.querySelector("time")?.textContent).toBe("0h 0m 14s");
	expect(container.querySelector("textarea")?.value).toBe("Unsaved change");
	await click("Resume goal");
	expect(setSessionGoal).toHaveBeenLastCalledWith({
		sessionId: "controls",
		action: "resume",
		goalId: goal.id,
	});
	await click("Delete goal");
	expect(setSessionGoal).toHaveBeenLastCalledWith({
		sessionId: "controls",
		action: "clear",
		goalId: goal.id,
	});
	expect(container.querySelector("time")).not.toBeNull();
	await publish("controls", null);
	expect(container.querySelector("time")).toBeNull();
});

it.each([
	["execution", "执行失败，目标已暂停。"],
	["review", "核验失败，目标已暂停。"],
	["report", "子代理结果回报失败，目标已暂停。"],
	["storage", "无法保存目标状态，目标已暂停。"],
] as const)("shows the localized %s failure instead of the generic error", async (failure, reason) => {
	useI18nStore.setState({ language: "zh" });
	await publish("failure", { ...goal, status: "paused", pauseReason: "error", failure });
	await view("failure");
	expect(container.querySelector("time")?.textContent).toBe("5h 23m 52s");
	expect(button("展开目标").title).toContain(reason);
	await click("展开目标");
	expect(container.querySelector(".goal-note")?.textContent).toBe(reason);
});

it("keeps a failed new draft in the promoted session without leaking it across views", async () => {
	const initial = useSessionsStore.getState().newSessionDraft;
	if (!initial) throw new Error("Missing initial draft");
	await view();
	await act(() => openGoal(undefined, initial.generation));
	await edit("Keep the complete original");
	let reject: (error: Error) => void = () => {};
	startGoal.mockImplementation(
		() =>
			new Promise<void>((_, fail) => {
				reject = fail;
			}),
	);
	await click("Start goal");
	await act(() => moveGoalDraft(initial.generation, "promoted"));
	await view("promoted");
	await act(async () => reject(new Error("[PERCHO_REMOTE_METHOD_UNSUPPORTED] outdated")));
	expect(container.querySelector("textarea")?.value).toBe("Keep the complete original");
	expect(container.textContent).toContain("does not support session goals");
	await view();
	expect(container.querySelector("textarea")).toBeNull();
});

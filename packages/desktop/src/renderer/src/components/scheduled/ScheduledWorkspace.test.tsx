// @vitest-environment happy-dom
import type { ScheduleProposal } from "@percho/shared";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { EMPTY_SCHEDULE, useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { useSessionsStore } from "../../stores/sessions";
import { ScheduledWorkspace } from "./ScheduledWorkspace";

const { scheduleCommand, ensureProjectTrust } = vi.hoisted(() => ({
	scheduleCommand: vi.fn(),
	ensureProjectTrust: vi.fn(async () => true),
}));
vi.mock("../../environment-api", async (original) => ({
	...(await original<typeof import("../../environment-api")>()),
	getExecutionApi: () => ({ scheduleCommand, ensureProjectTrust }),
}));

function draft(id: string, sessionId = "chat"): ScheduleProposal {
	return {
		id,
		source: { sessionId, sessionFile: `/fixture/${sessionId}.jsonl` },
		draft: {
			name: id,
			prompt: "Write a short brief",
			cwd: "/fixture",
			mode: "dedicated",
			timeZone: "UTC",
			rule: { type: "daily", time: "09:00" },
			notify: true,
		},
	};
}
const publish = (...proposals: ScheduleProposal[]) =>
	act(() => useScheduledTasksStore.setState({ ready: true, snapshot: { ...EMPTY_SCHEDULE, proposals } }));
const activeChat = (id: string) => act(() => useSessionsStore.setState({ activeSessionId: id }));
const dialog = () => document.querySelector<HTMLDialogElement>("dialog.sf-dialog[open]");
const pill = () => document.querySelector<HTMLButtonElement>(".schedule-proposal-pill");
const initialSchedule = useScheduledTasksStore.getState();
const initialSession = useSessionsStore.getState().activeSessionId;
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const getAnimations = vi.fn();
const animationDescriptor = Object.getOwnPropertyDescriptor(HTMLButtonElement.prototype, "getAnimations");

function simulateEntrance() {
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	getAnimations.mockReturnValue([{ animationName: "schedule-proposal-slide-in", finished }]);
	return () => act(async () => finish());
}

function mount() {
	act(() =>
		root.render(
			<StrictMode>
				<ScheduledWorkspace>{(aboveInput) => <>{aboveInput}</>}</ScheduledWorkspace>
			</StrictMode>,
		),
	);
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	getAnimations.mockReset().mockReturnValue([]);
	Object.defineProperty(HTMLButtonElement.prototype, "getAnimations", {
		configurable: true,
		value: getAnimations,
	});
	useI18nStore.setState({ language: "en" });
	useScheduledTasksStore.setState(initialSchedule);
	useSessionsStore.setState({ activeSessionId: "chat" });
	scheduleCommand.mockReset().mockResolvedValue(EMPTY_SCHEDULE);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	useScheduledTasksStore.setState(initialSchedule);
	useSessionsStore.setState({ activeSessionId: initialSession });
	if (animationDescriptor)
		Object.defineProperty(HTMLButtonElement.prototype, "getAnimations", animationDescriptor);
	else Reflect.deleteProperty(HTMLButtonElement.prototype, "getAnimations");
	vi.unstubAllGlobals();
});

it("shows the new pill first, opens review once, and does not discard when Escape dismisses it", async () => {
	mount();
	publish();
	const proposal = draft("Morning brief");
	const finishEntrance = simulateEntrance();
	publish(proposal);
	expect(pill()?.textContent).toContain("Morning brief");
	expect(dialog()).toBeNull();
	await finishEntrance();
	expect(dialog()?.textContent).toContain("Review scheduled task");
	expect(scheduleCommand).not.toHaveBeenCalled();

	act(() => dialog()?.dispatchEvent(new Event("cancel", { cancelable: true })));
	expect(dialog()).toBeNull();
	expect(pill()).not.toBeNull();
	publish({ ...proposal });
	expect(getAnimations).toHaveBeenCalledOnce();
	expect(dialog()).toBeNull();
	expect(scheduleCommand).not.toHaveBeenCalled();

	act(() => pill()?.click());
	expect(dialog()).not.toBeNull();
	const discard = [...document.querySelectorAll("dialog button")].find(
		(button) => button.textContent === "Discard draft",
	);
	assert(discard instanceof HTMLButtonElement);
	await act(async () => discard.click());
	expect(scheduleCommand).toHaveBeenCalledExactlyOnceWith({
		command: { action: "reject", proposalId: proposal.id },
	});
	expect(pill()).toBeNull();
});

it.each([
	["Confirm and enable", "save"],
	["Discard draft", "reject"],
])("%s removes only the handled pill after success, not on error", async (label, action) => {
	mount();
	publish();
	const proposal = draft("First draft");
	proposal.draft.mode = "wake";
	const other = draft("Other draft");
	publish(proposal, other);
	const button = [...document.querySelectorAll("dialog button")].find((item) => item.textContent === label);
	assert(button instanceof HTMLButtonElement && !button.disabled);

	scheduleCommand.mockRejectedValueOnce(new Error("backend unreachable"));
	await act(async () => button.click());
	expect(dialog()?.querySelector('[role="alert"]')).not.toBeNull();
	expect(document.querySelectorAll(".schedule-proposal-pill")).toHaveLength(2);

	scheduleCommand.mockResolvedValueOnce({ ...EMPTY_SCHEDULE, proposals: [other] });
	await act(async () => button.click());
	expect(scheduleCommand).toHaveBeenLastCalledWith({
		command: expect.objectContaining({ action, proposalId: proposal.id }),
	});
	expect(dialog()).toBeNull();
	expect(document.querySelectorAll(".schedule-proposal-pill")).toHaveLength(1);
	expect(pill()?.textContent).toContain(other.id);
});

it("keeps restored and other-chat drafts manual, and cancels auto-open if you switch chats mid-entry", async () => {
	const stored = draft("Stored");
	const elsewhere = draft("Elsewhere", "other");
	mount();
	publish(stored);
	expect(pill()?.textContent).toContain(stored.id);
	expect(dialog()).toBeNull();

	const finishEntrance = simulateEntrance();
	publish(stored, elsewhere, draft("New here"));
	activeChat("other");
	await finishEntrance();
	expect(pill()?.textContent).toContain(elsewhere.id);
	expect(dialog()).toBeNull();
	activeChat("chat");
	expect(getAnimations).toHaveBeenCalledOnce();
	expect(document.querySelectorAll(".schedule-proposal-pill")).toHaveLength(2);
	expect(dialog()).toBeNull();
});

it("opens immediately without an entrance animation and does not interrupt an already open review", () => {
	mount();
	publish();
	const first = draft("First draft");
	publish(first);
	expect(dialog()?.querySelector("h3")?.textContent).toBe(first.id);
	publish(first, draft("Second draft"));
	expect(dialog()?.querySelector("h3")?.textContent).toBe(first.id);
	expect(document.querySelectorAll(".schedule-proposal-pill")).toHaveLength(2);
});

// @vitest-environment happy-dom
import type { ScheduledPlan, ScheduleProposal, ScheduleSnapshot } from "@percho/shared";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { EMPTY_SCHEDULE, refreshScheduledTasks, useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { useSessionsStore } from "../../stores/sessions";
import { ScheduledWorkspace } from "./ScheduledWorkspace";

const { scheduleCommand, ensureProjectTrust, getSchedule } = vi.hoisted(() => ({
	scheduleCommand: vi.fn(),
	ensureProjectTrust: vi.fn(async () => true),
	getSchedule: vi.fn(),
}));
vi.mock("../../environment-api", async (original) => ({
	...(await original<typeof import("../../environment-api")>()),
	getExecutionApi: () => ({ scheduleCommand, ensureProjectTrust, getSchedule }),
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
function planFor(draft: ScheduleProposal["draft"], id: string): ScheduledPlan {
	return { ...draft, id, name: draft.name ?? id, status: "active", version: 1, anchorAt: 0 };
}

const publish = (...proposals: ScheduleProposal[]) =>
	act(() => useScheduledTasksStore.setState({ ready: true, snapshot: { ...EMPTY_SCHEDULE, proposals } }));
const activeChat = (id: string) => act(() => useSessionsStore.setState({ activeSessionId: id }));
const dialog = () => document.querySelector<HTMLDialogElement>("dialog.sf-dialog[open]");
const pill = () => document.querySelector<HTMLButtonElement>("button.schedule-proposal-pill");
const confirmedPill = () => host.querySelector(".schedule-proposal-pill:has(.schedule-success-mark)");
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
				<ScheduledWorkspace>
					{(aboveInput) => (
						<>
							{aboveInput}
							<div data-composer-surface="" />
						</>
					)}
				</ScheduledWorkspace>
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
	ensureProjectTrust.mockClear();
	getSchedule.mockReset();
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
	vi.useRealTimers();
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
	expect(confirmedPill()).toBeNull();
	expect(document.querySelectorAll(".schedule-proposal-pill")).toHaveLength(1);
	expect(pill()?.textContent).toContain(other.id);
});

it("keeps the confirmed capsule in place, shows a check, then retracts it without removing other drafts", async () => {
	vi.useFakeTimers();
	mount();
	publish();
	const other = draft("Other draft");
	const proposal = draft("Morning brief");
	proposal.draft.mode = "wake";
	// Only the first new pill auto-opens. Open the draft in the second slot manually.
	publish(other, proposal);
	act(() => dialog()?.dispatchEvent(new Event("cancel", { cancelable: true })));
	const pending = [...host.querySelectorAll<HTMLButtonElement>("button.schedule-proposal-pill")];
	const label = pending[1]?.textContent;
	act(() => pending[1]?.click());
	const confirm = dialog()?.querySelector<HTMLButtonElement>("button[type=submit]");
	assert(confirm);
	const plan = planFor(proposal.draft, "created-plan");
	scheduleCommand.mockResolvedValueOnce({
		...EMPTY_SCHEDULE,
		plans: [plan],
		proposals: [other],
		applied: { proposalId: proposal.id, planId: plan.id },
	});
	await act(async () => confirm.click());

	expect(dialog()).toBeNull();
	const receipt = confirmedPill();
	expect(receipt).toBe(pending[1]);
	expect([...host.querySelectorAll(".schedule-proposal-pill")]).toEqual(pending);
	expect(receipt?.textContent).toBe(label);
	expect(host.querySelector('[role="status"]')?.textContent).toBe("Task enabled · Morning brief");
	act(() => vi.advanceTimersByTime(600));
	expect(confirmedPill()).toBeNull();
	expect(pill()).toBe(pending[0]);
});

it("holds the original capsule when a schedule refresh arrives ahead of the successful save receipt", async () => {
	mount();
	publish();
	const proposal = draft("Morning brief");
	proposal.draft.mode = "wake";
	const created = {
		...planFor(proposal.draft, "created-plan"),
		name: "Saved morning brief",
		nextAt: Date.UTC(2032, 0, 3, 9),
	};
	const other = { ...created, id: "other-plan", rule: { type: "daily" as const, time: "10:00" } };
	const after = { ...EMPTY_SCHEDULE, plans: [created, other] };
	let finish!: (value: ScheduleSnapshot) => void;
	scheduleCommand.mockReturnValueOnce(
		new Promise<ScheduleSnapshot>((resolve) => {
			finish = resolve;
		}),
	);
	publish(proposal);
	const original = pill();
	const confirm = dialog()?.querySelector<HTMLButtonElement>("button[type=submit]");
	assert(confirm && original);
	await act(async () => confirm.click());
	expect(confirmedPill()).toBeNull();
	const newerProjection = { ...after, plans: [other] };
	getSchedule.mockResolvedValueOnce(newerProjection);
	await act(async () => refreshScheduledTasks());
	expect(pill()).toBe(original);
	expect(dialog()).not.toBeNull();
	await act(async () => finish({ ...after, applied: { proposalId: proposal.id, planId: created.id } }));
	expect(useScheduledTasksStore.getState().snapshot).toBe(newerProjection);
	expect(dialog()).toBeNull();
	expect(confirmedPill()).toBe(original);
	expect(original.textContent).toContain("Morning brief");
	expect(original.textContent).not.toContain("Saved morning brief");
	expect(host.querySelector('[role="status"]')?.textContent).toBe("Task enabled · Saved morning brief");
	expect(useScheduledTasksStore.getState().destination).toBeNull();
});

it.each([
	[true, "Not required", "Required"],
	[false, "Required", "Not required"],
])("reviews exact changes and keeps the draft on error (%s)", async (requireResult, previous, proposed) => {
	const proposal = draft("update-proposal");
	const before = planFor(
		{ ...proposal.draft, name: "Morning brief", requireResult: !requireResult },
		"existing-task",
	);
	const patch = {
		requireResult,
		name: "Afternoon brief",
		prompt: "Summarize the afternoon results",
		rule: { type: "weekly" as const, days: [1, 3], time: "14:30" },
		timeZone: "America/New_York",
	};
	mount();
	publish();
	const other = draft("Other proposal");
	publish(
		{
			...proposal,
			draft: { ...proposal.draft, ...patch },
			change: {
				planId: before.id,
				before,
				intent: { action: "update", patch },
				previewNextAt: Date.UTC(2032, 0, 5, 19, 30),
			},
		},
		other,
	);
	const review = dialog();
	const original = pill();
	assert(review && original);
	expect(original.textContent).toContain("Task change draft · Morning brief");
	expect(review.textContent).toContain("Review scheduled task change");
	expect(review.textContent).toContain("/fixture");
	const differences = review.querySelector(".sf-change-differences")?.textContent;
	expect(differences).toContain(`Result reportingBefore${previous}After${proposed}`);
	expect(review.textContent?.includes("Without a report")).toBe(requireResult);
	expect(differences).toContain("BeforeMorning briefAfterAfternoon brief");
	expect(differences).toContain("BeforeWrite a short briefAfterSummarize the afternoon results");
	expect(review.textContent).toContain("14:30");
	expect(review.textContent).toContain("America/New_York");
	const estimated = [...review.querySelectorAll("p")].find((p) =>
		p.textContent?.startsWith("Estimated next run:"),
	);
	expect(estimated?.textContent).toContain("14:30 · America/New_York");
	expect(review.textContent).toContain("These changes apply to future runs");
	expect(review.querySelector("textarea, input, [contenteditable]")).toBeNull();
	expect([...review.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Edit");
	const confirm = review.querySelector<HTMLButtonElement>("button[type=submit]");
	assert(confirm && !confirm.disabled);

	scheduleCommand.mockRejectedValueOnce(new Error("backend unreachable"));
	await act(async () => confirm.click());
	expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("backend unreachable");
	expect(document.querySelectorAll(".schedule-proposal-pill")).toHaveLength(2);

	const saved = { ...before, ...patch };
	scheduleCommand.mockResolvedValueOnce({
		...EMPTY_SCHEDULE,
		plans: [saved],
		proposals: [other],
		applied: { proposalId: proposal.id, planId: saved.id },
	});
	await act(async () => confirm.click());
	expect(scheduleCommand.mock.calls).toEqual([
		[{ command: { action: "confirmChange", proposalId: proposal.id } }],
		[{ command: { action: "confirmChange", proposalId: proposal.id } }],
	]);
	expect(ensureProjectTrust).not.toHaveBeenCalled();
	expect(dialog()).toBeNull();
	expect(confirmedPill()).toBe(original);
	expect(original.textContent).toContain("Task change draft · Morning brief");
	expect(host.querySelector('[role="status"]')?.textContent).toBe("Task updated · Afternoon brief");
	expect(document.querySelectorAll(".schedule-proposal-pill")).toHaveLength(2);
});

it.each([
	["pause", "active", "Paused", "No new runs will be scheduled"],
	["resume", "paused", "Enabled if there is a future run", "Scheduling resumes at the next eligible time"],
	["end", "active", "Ended", "Future scheduled runs will stop"],
] as const)(
	"reviews %s and keeps it on close until explicitly discarded",
	async (action, status, after, impact) => {
		const proposal = draft("Morning brief");
		const before = { ...planFor(proposal.draft, "existing-task"), status };
		mount();
		publish();
		publish({
			...proposal,
			change: {
				planId: before.id,
				before,
				intent: { action },
				previewNextAt: action === "resume" ? null : undefined,
			},
		});
		expect(dialog()?.querySelector(".sf-change-differences")?.textContent).toContain(`After${after}`);
		if (action === "resume") expect(dialog()?.textContent).toContain("Estimated next run: No upcoming run");
		else expect(dialog()?.textContent).not.toContain("Estimated next run:");
		expect(dialog()?.textContent).toContain(impact);
		act(() => dialog()?.dispatchEvent(new Event("cancel", { cancelable: true })));
		expect(dialog()).toBeNull();
		expect(pill()).not.toBeNull();
		expect(scheduleCommand).not.toHaveBeenCalled();
		act(() => pill()?.click());
		const discard = [...(dialog()?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === "Discard draft",
		);
		assert(discard);
		await act(async () => discard.click());
		expect(scheduleCommand).toHaveBeenCalledExactlyOnceWith({
			command: { action: "reject", proposalId: proposal.id },
		});
		expect(pill()).toBeNull();
	},
);

it("shows feedback only on the saved task card after a successful list edit", async () => {
	vi.useFakeTimers();
	const plan = planFor({ ...draft("Morning brief").draft, mode: "wake" }, "first");
	const other = { ...plan, id: "second", name: "Other" };
	const before = { ...EMPTY_SCHEDULE, plans: [plan, other] };
	mount();
	act(() =>
		useScheduledTasksStore.setState({ ready: true, snapshot: before, destination: { page: "plans" } }),
	);
	const card = host.querySelector('article[aria-label="Morning brief"]');
	const more = card?.querySelector<HTMLButtonElement>('button[aria-label="More"]');
	assert(card && more);
	act(() => more.click());
	const edit = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
		(item) => item.textContent === "Edit",
	);
	assert(edit);
	act(() => edit.click());
	const save = dialog()?.querySelector<HTMLButtonElement>("button[type=submit]");
	assert(save);
	scheduleCommand.mockRejectedValueOnce(new Error("unavailable"));
	await act(async () => save.click());
	expect(card.querySelector(".schedule-success-mark")).toBeNull();
	expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("unavailable");
	scheduleCommand.mockResolvedValueOnce(before);
	await act(async () => save.click());
	expect(dialog()).toBeNull();
	expect(host.querySelector(".schedule-success-mark")?.closest("article")).toBe(card);
	expect(confirmedPill()).toBeNull();
	act(() => vi.advanceTimersByTime(800));
	expect(host.querySelector(".schedule-success-mark")).toBeNull();
	expect(more.isConnected).toBe(true);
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

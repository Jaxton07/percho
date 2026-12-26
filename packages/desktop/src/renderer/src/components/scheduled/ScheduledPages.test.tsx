// @vitest-environment happy-dom
import { type ScheduledPlan, type ScheduleRun, scheduleIssue } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, assert, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import {
	openScheduledPlanChat,
	openScheduledPlans,
	openScheduledRun,
	useScheduledTasksStore,
	verifyScheduledSessions,
} from "../../stores/scheduled-tasks";
import { useSessionsStore } from "../../stores/sessions";
import { RunHistory } from "./RunHistory";
import { PlanCards, targetForPlan } from "./ScheduledPages";

const plan: ScheduledPlan = {
	id: "brief",
	version: 1,
	name: "Morning brief",
	prompt: "Summarize updates",
	cwd: "/test-project",
	status: "active",
	anchorAt: Date.UTC(2026, 6, 24),
	nextAt: Date.UTC(2026, 6, 25, 1),
	timeZone: "Asia/Shanghai",
	rule: { type: "daily", time: "09:00" },
	mode: "dedicated",
	notify: true,
};

// happy-dom has no native popover layer; the real shared calendar still handles all date interactions.
Object.defineProperties(HTMLElement.prototype, {
	showPopover: { configurable: true, value: vi.fn() },
	hidePopover: { configurable: true, value: vi.fn() },
});
afterEach(() => vi.unstubAllGlobals());

const execution = vi.hoisted(() => ({ verifySessionCatalog: vi.fn(), scheduleCommand: vi.fn() }));
vi.mock("../../environment-api", async (original) => ({
	...(await original<typeof import("../../environment-api")>()),
	getExecutionApi: () => execution,
}));

it("keeps an unreported check reply as a readable history link without marking it complete or failed", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "en" });
	const run: ScheduleRun = {
		id: "unreported-check",
		planId: plan.id,
		version: 1,
		trigger: "scheduled",
		dueAt: plan.anchorAt,
		status: "unreported",
		// Even a reply resembling an internal diagnostic is a verbatim excerpt.
		summary: scheduleIssue("trustRequired"),
		session: { sessionId: "chat", sessionFile: "/fixture.jsonl" },
		entryId: "turn",
	};
	const onRun = vi.fn();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(() =>
			root.render(
				<RunHistory plan={{ ...plan, requireResult: true }} now={plan.anchorAt} runs={[run]} onRun={onRun} />,
			),
		);
		const link = host.querySelector<HTMLButtonElement>(".scheduled-run-row");
		assert(link);
		expect(link.textContent).toContain(run.summary);
		expect(link.querySelector('[data-status="unreported"]')?.textContent).toBe(
			"Replied · Result not reported",
		);
		expect(
			link.querySelector('[data-status="done"], [data-status="failed"], [data-status="unknown"]'),
		).toBeNull();
		act(() => link.click());
		expect(onRun).toHaveBeenCalledExactlyOnceWith(plan.id, run.id, link);
	} finally {
		await act(() => root.unmount());
		host.remove();
	}
});

it("shows and reviews the exact failed run even without a turn or a recent history row", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "en" });
	const session = { sessionId: "chat", sessionFile: "/fixture.jsonl" };
	const run: ScheduleRun = {
		id: "failed-before-delivery",
		planId: plan.id,
		version: 1,
		trigger: "manual",
		dueAt: plan.anchorAt,
		status: "failed",
		needsReview: true,
		summary: "Could not deliver report",
		session,
	};
	const queued: ScheduleRun = { ...run, id: "queued", status: "queued", summary: "Waiting for this chat" };
	const previous = useScheduledTasksStore.getState();
	const previousOpen = useSessionsStore.getState().openFromHistory;
	const openChat = vi.fn(async () => ({ ok: false as const }));
	execution.verifySessionCatalog.mockResolvedValue([
		{ reference: session, status: "present", meta: session },
	]);
	useSessionsStore.setState({ openFromHistory: openChat });
	useScheduledTasksStore.setState({ snapshot: { plans: [plan], runs: [run, queued], proposals: [] } });
	execution.scheduleCommand.mockClear().mockResolvedValue({
		plans: [plan],
		runs: [{ ...run, needsReview: undefined }, queued],
		proposals: [],
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(() =>
			root.render(<RunHistory plan={plan} now={plan.anchorAt} runs={[run, queued]} onRun={vi.fn()} />),
		);
		expect(host.textContent).toContain("This run’s message could not be located.");
		const labels = [...host.querySelectorAll("button")].map((button) => button.textContent);
		expect(labels.some((label) => label?.includes("Could not deliver report"))).toBe(true);
		expect(labels.some((label) => label?.includes("Waiting for this chat"))).toBe(true);
		await openScheduledRun(plan.id, run.id);
		expect(openChat).not.toHaveBeenCalled();
		expect(execution.scheduleCommand).not.toHaveBeenCalled();
		expect(useScheduledTasksStore.getState()).toMatchObject({
			destination: { page: "history", planId: plan.id, failureRunId: run.id },
			unavailable: null,
		});
		await act(() =>
			root.render(
				<RunHistory
					plan={plan}
					now={plan.anchorAt + 40 * 86_400_000}
					runs={[run, queued]}
					failureRunId={run.id}
					onRun={vi.fn()}
				/>,
			),
		);
		const details = host.querySelector(`[data-scheduled-failure-details="${run.id}"]`);
		expect(details?.textContent).toContain("Could not deliver report");
		expect(details?.querySelector("button")).toBeNull();
		expect(execution.scheduleCommand).toHaveBeenCalledExactlyOnceWith({
			command: { action: "reviewFailure", planId: plan.id, runId: run.id },
		});
	} finally {
		await act(() => root.unmount());
		host.remove();
		useScheduledTasksStore.setState(previous);
		useSessionsStore.setState({ openFromHistory: previousOpen });
	}
});

it("reaches pending first-chat prompts from history and cards without opening a missing file or stealing focus later", async () => {
	const previous = useScheduledTasksStore.getState();
	const previousOpen = useSessionsStore.getState().openFromHistory;
	const openChat = vi.fn(async () => ({ ok: true as const, latest: true as const }));
	const session = { sessionId: "starting", sessionFile: "/starting.jsonl" };
	const pending = { ...session, preparingRunId: "first-run" };
	const run: ScheduleRun = {
		id: "first-run",
		planId: plan.id,
		version: 1,
		trigger: "manual",
		dueAt: plan.anchorAt,
		status: "approval",
		session: pending,
	};
	const showPending = () =>
		useScheduledTasksStore.setState({
			snapshot: { plans: [{ ...plan, target: pending }], runs: [run], proposals: [] },
		});
	const publish = () =>
		useScheduledTasksStore.setState({
			snapshot: {
				plans: [{ ...plan, target: session }],
				runs: [{ ...run, status: "running", entryId: "turn", session }],
				proposals: [],
			},
		});
	execution.verifySessionCatalog.mockReset().mockResolvedValue([{ reference: session, status: "missing" }]);
	useSessionsStore.setState({ openFromHistory: openChat as unknown as typeof previousOpen });
	const button = document.createElement("button");
	try {
		showPending();
		expect((await verifyScheduledSessions([pending])).get(session.sessionId)).toBeNull();
		await openScheduledPlanChat(plan.id, pending, button);
		expect(useScheduledTasksStore.getState().destination).toMatchObject({
			page: "chat",
			sessionId: session.sessionId,
			preparingRunId: run.id,
			from: { page: "plans" },
		});
		openScheduledPlans();
		publish();
		await Promise.resolve();
		expect(openChat).not.toHaveBeenCalled();
		expect(useScheduledTasksStore.getState().destination).toEqual({ page: "plans" });

		showPending();
		await openScheduledRun(plan.id, run.id, button);
		expect(useScheduledTasksStore.getState().destination).toMatchObject({
			page: "chat",
			sessionId: session.sessionId,
			preparingRunId: run.id,
			from: { page: "history" },
		});
		expect(execution.verifySessionCatalog).not.toHaveBeenCalled();
		expect(openChat).not.toHaveBeenCalled();
		execution.verifySessionCatalog.mockResolvedValue([
			{ reference: session, status: "present", meta: session },
		]);
		publish();
		await vi.waitFor(() =>
			expect(openChat).toHaveBeenCalledExactlyOnceWith(session.sessionFile, expect.any(Function)),
		);
		expect(useScheduledTasksStore.getState().destination).toMatchObject({
			page: "chat",
			sessionId: session.sessionId,
			runId: run.id,
			from: { page: "history" },
		});
		expect(useScheduledTasksStore.getState().destination).not.toHaveProperty("preparingRunId");
		// React can still have the previous card callback when the IPC snapshot just changed.
		openScheduledPlans();
		openChat.mockClear();
		await openScheduledPlanChat(plan.id, pending, button);
		await vi.waitFor(() =>
			expect(openChat).toHaveBeenCalledExactlyOnceWith(session.sessionFile, expect.any(Function)),
		);
	} finally {
		useScheduledTasksStore.setState(previous);
		useSessionsStore.setState({ openFromHistory: previousOpen });
	}
});

it("a fresh task opens its last real chat, not a planned path left by a pre-delivery failure", () => {
	const fresh = { ...plan, mode: "fresh" as const };
	const run: ScheduleRun = {
		id: "prior",
		planId: plan.id,
		version: 1,
		trigger: "manual",
		dueAt: plan.anchorAt,
		session: { sessionId: "prior", sessionFile: "/prior.jsonl" },
		status: "done",
		entryId: "message",
	};
	const failed: ScheduleRun = {
		...run,
		id: "later",
		dueAt: plan.anchorAt + 1000,
		session: { sessionId: "empty", sessionFile: "/empty.jsonl" },
		entryId: undefined,
		status: "failed",
	};
	expect(targetForPlan(fresh, [run, failed])).toEqual(run.session);
	expect(targetForPlan(fresh, [failed])).toBeUndefined();
	const pending: ScheduleRun = {
		...failed,
		status: "approval",
		session: { sessionId: "new", sessionFile: "/new.jsonl", preparingRunId: failed.id },
	};
	expect(targetForPlan(fresh, [run, pending])).toEqual(pending.session);
});

it("a never-run task offers history but cannot open or create an empty chat", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "en" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const openChat = vi.fn();
	const openHistory = vi.fn();
	try {
		await act(() =>
			root.render(
				<PlanCards
					plans={[plan]}
					runs={[]}
					onAdd={vi.fn()}
					onEdit={vi.fn()}
					onChat={openChat}
					onHistory={openHistory}
					onCommand={vi.fn()}
				/>,
			),
		);
		const button = (label: string) => {
			const match = [...host.querySelectorAll("button")].find(
				(element) => element.textContent?.trim() === label,
			);
			assert(match, label);
			return match;
		};
		expect(host.textContent).toContain("Morning brief");
		expect(button("Open chat").disabled).toBe(true);
		await act(() => button("Open chat").click());
		await act(() => button("Run history").click());
		expect(openChat).not.toHaveBeenCalled();
		expect(openHistory).toHaveBeenCalledWith(plan.id, expect.any(HTMLElement));
	} finally {
		await act(() => root.unmount());
		host.remove();
	}
});

it("an open history expires its oldest date at the plan's midnight after a DST change", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	// March 8 in Los Angeles runs from 08:00 UTC to 07:00 UTC the next day.
	vi.setSystemTime(Date.UTC(2026, 2, 8, 8));
	useI18nStore.setState({ language: "en" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const oldest: ScheduleRun = {
		id: "oldest",
		planId: plan.id,
		version: 1,
		trigger: "manual",
		status: "done",
		dueAt: Date.UTC(2026, 1, 7, 20),
		summary: "Oldest report",
	};
	try {
		await act(() =>
			root.render(
				<RunHistory
					plan={{ ...plan, timeZone: "America/Los_Angeles" }}
					runs={[
						oldest,
						{ ...oldest, id: "recent", dueAt: Date.UTC(2026, 2, 7, 20), summary: "Recent report" },
					]}
					onRun={vi.fn()}
				/>,
			),
		);
		const button = (label: string) => {
			const match = host.querySelector<HTMLButtonElement>(`button[aria-label*="${label}"]`);
			assert(match, label);
			return match;
		};
		await act(() => button("Filter by date").click());
		await act(() => button("Previous month").click());
		await act(() => button("February 7, 2026").click());
		expect(host.textContent).toContain("Oldest report");
		expect(host.textContent).not.toContain("Recent report");

		await act(() => vi.advanceTimersByTime(23 * 60 * 60 * 1000 - 1));
		expect(host.textContent).toContain("Oldest report");
		await act(() => vi.advanceTimersByTime(1));
		expect(host.textContent).not.toContain("Oldest report");
		expect(host.textContent).toContain("Recent report");
		await act(() => button("Filter by date").click());
		expect(button("March 9, 2026").getAttribute("aria-current")).toBe("date");
		await act(() => button("Previous month").click());
		expect(button("February 7, 2026").getAttribute("aria-disabled")).toBe("true");
	} finally {
		await act(() => root.unmount());
		host.remove();
		vi.useRealTimers();
	}
});

it("history groups runs by the plan's original date and omits the 31st calendar day", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "en" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const onRun = vi.fn();
	try {
		await act(() =>
			root.render(
				<RunHistory
					plan={plan}
					now={Date.UTC(2026, 6, 24, 16)}
					runs={[
						{
							id: "retained",
							planId: plan.id,
							version: 1,
							trigger: "scheduled",
							status: "done",
							dueAt: Date.UTC(2026, 5, 26, 15, 59),
							startedAt: Date.UTC(2026, 5, 26, 16, 1),
							entryId: "scheduled-user-entry",
							summary: "Cross-midnight report",
							session: { sessionId: "chat", sessionFile: "/fixture.jsonl" },
						},
						{
							id: "expired",
							planId: plan.id,
							version: 1,
							trigger: "manual",
							status: "done",
							dueAt: Date.UTC(2026, 5, 25, 15, 59),
							summary: "31st day report",
						},
						{
							id: "archived",
							planId: plan.id,
							version: 1,
							trigger: "manual",
							status: "done",
							dueAt: Date.UTC(2026, 6, 22),
							summary: "Archived report",
							session: { sessionId: "archived-chat", sessionFile: "/fixture-archived.jsonl" },
						},
					]}
					availability={new Map([["archived-chat", "archived"]])}
					onRun={onRun}
				/>,
			),
		);
		const row = [...host.querySelectorAll("button")].find((el) =>
			el.textContent?.includes("Cross-midnight report"),
		);
		assert(row);
		expect(row.closest("section")?.querySelector("h2")?.textContent).toContain("June 26");
		expect(row.textContent).toContain("Started Jun 27");
		expect(host.textContent).not.toContain("31st day report");
		expect(host.textContent).toContain("The execution chat was archived.");
		expect(
			[...host.querySelectorAll("button")].some((el) => el.textContent?.includes("Archived report")),
		).toBe(false);
		const picker = host.querySelector<HTMLButtonElement>('button[aria-label="Filter by date"]');
		assert(picker);
		await act(() => picker.click());
		for (const label of ["Previous month", "June 26, 2026"]) {
			const button = host.querySelector<HTMLButtonElement>(`button[aria-label*="${label}"]`);
			assert(button, label);
			await act(() => button.click());
		}
		expect(host.textContent).not.toContain("Archived report");
		await act(() => row.click());
		expect(onRun).toHaveBeenCalledWith(plan.id, "retained", row);
		await act(() => picker.click());
		const clear = [...host.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Clear date");
		assert(clear);
		await act(() => clear.click());
		expect(host.textContent).toContain("Archived report");
	} finally {
		await act(() => root.unmount());
		host.remove();
	}
});

// @vitest-environment happy-dom
import type { ScheduledPlan, ScheduleRun } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, assert, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { openScheduledRun, useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { useSessionsStore } from "../../stores/sessions";
import { RunHistory } from "./RunHistory";
import { PlanCards } from "./ScheduledPages";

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

const execution = vi.hoisted(() => ({ verifySessionCatalog: vi.fn() }));
vi.mock("../../environment-api", async (original) => ({
	...(await original<typeof import("../../environment-api")>()),
	getExecutionApi: () => execution,
}));

it("pre-delivery failures explain the missing turn without opening a chat from history or notifications", async () => {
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
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(() =>
			root.render(<RunHistory plan={plan} now={plan.anchorAt} runs={[run, queued]} onRun={vi.fn()} />),
		);
		expect(host.textContent).toContain("This run’s message could not be located.");
		const labels = [...host.querySelectorAll("button")].map((button) => button.textContent);
		expect(labels.some((label) => label?.includes("Could not deliver report"))).toBe(false);
		expect(labels.some((label) => label?.includes("Waiting for this chat"))).toBe(true);
		await openScheduledRun(plan.id, run.id);
		expect(openChat).not.toHaveBeenCalled();
		expect(useScheduledTasksStore.getState()).toMatchObject({
			destination: { page: "history", planId: plan.id },
			unavailable: { runId: run.id, reason: "noTurn" },
		});
	} finally {
		await act(() => root.unmount());
		host.remove();
		useScheduledTasksStore.setState(previous);
		useSessionsStore.setState({ openFromHistory: previousOpen });
	}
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

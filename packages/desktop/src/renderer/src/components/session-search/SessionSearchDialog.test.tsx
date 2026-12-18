// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useNavigationPersistenceStatus } from "../../stores/navigation-persistence-status";
import { useProjectVisibilityStore } from "../../stores/project-visibility";
import { SessionSearchDialog } from "./SessionSearchDialog";

const fake = vi.hoisted(() => ({
	open: vi.fn(),
	close: vi.fn(),
	retry: vi.fn(),
	more: vi.fn(),
	data: { items: [] as any[], loading: false, partial: false, hasMore: false },
}));
const searches = vi.hoisted(() => vi.fn());
vi.mock("./use-session-search", () => ({
	useSessionSearch: (search: string) => {
		searches(search);
		return { ...fake.data, retry: fake.retry, loadMore: fake.more };
	},
}));
vi.mock("../../stores/projects", () => ({
	useProjectsStore: { getState: () => ({ openSession: fake.open }) },
}));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
const item = (id: string, offline = false) => ({
	session: { sessionId: id, name: id, cwd: "/project", active: false, messageCount: 1, createdAt: 1 },
	environment: { kind: "local" },
	offline,
});
let host: HTMLDivElement, root: ReturnType<typeof createRoot>, trigger: HTMLButtonElement;
const render = async () => {
	await act(async () => root.render(<SessionSearchDialog onClose={fake.close} />));
};
const key = async (key: string, extra: KeyboardEventInit = {}) => {
	await act(async () =>
		document.activeElement?.dispatchEvent(
			new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }),
		),
	);
};
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.clearAllMocks();
	useNavigationPersistenceStatus.setState({ read: "ready", saveError: false });
	useProjectVisibilityStore.setState({ hiddenProjects: [] });
	fake.data = {
		items: [item("one"), item("offline", true), item("two")],
		loading: false,
		partial: false,
		hasMore: false,
	};
	trigger = document.createElement("button");
	document.body.append(trigger);
	trigger.focus();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	trigger.remove();
	vi.unstubAllGlobals();
});
it("blocks results and keyboard opening when navigation could not be read", async () => {
	useNavigationPersistenceStatus.setState({ read: "error" });
	await render();
	expect(document.querySelectorAll('[role="option"]')).toHaveLength(0);
	expect(document.body.textContent).toContain("navigationPersistence.readError");
	expect(document.body.textContent).toContain("navigationPersistence.retry");
	await key("Enter");
	expect(fake.open).not.toHaveBeenCalled();
});

it("uses a frosted compact panel without footer keyboard hints", async () => {
	await render();
	const panel = document.querySelector('[role="dialog"]');
	expect(panel?.className).toContain("bg-surface/30");
	expect(panel?.className).toContain("ring-[100vmax]");
	expect(panel?.className).toContain("ring-overlay/35");
	expect(document.querySelector("[data-session-search-backdrop]")?.className).not.toContain("bg-overlay");
	expect(panel?.className).toContain("backdrop-blur-xl");
	expect(panel?.className).toContain("max-h-[min(47vh,400px)]");
	expect(panel?.textContent).not.toContain("sessionSearch.navigate");
	expect(panel?.textContent).not.toContain("sessionSearch.open");
	expect(panel?.querySelector('[aria-label="sessionSearch.close"]')).not.toBeNull();
});

it("uses decorative outline chat bubbles and keeps project and environment text", async () => {
	await render();
	const options = document.querySelectorAll('[role="option"]');
	expect(options).toHaveLength(3);
	for (const option of options) {
		const icon = option.querySelector(":scope > svg");
		expect(icon?.getAttribute("fill")).toBe("none");
		expect(icon?.getAttribute("aria-hidden")).toBe("true");
		expect(option.textContent).toContain("project · sessionSearch.local");
	}
	expect(options[0]?.textContent).toBe("oneproject · sessionSearch.local");
});

it("yields keyboard and focus when a higher modal marks this dialog inert", async () => {
	await render();
	const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
	if (!dialog) throw new Error("Missing search dialog");
	dialog.inert = true;
	const higher = document.createElement("div"),
		otherInput = document.createElement("input");
	higher.setAttribute("role", "dialog");
	higher.append(otherInput);
	document.body.append(higher);
	const handler = vi.fn();
	document.addEventListener("keydown", handler, true);
	try {
		otherInput.focus();
		expect(document.activeElement).toBe(otherInput);
		await key("Escape");
		expect(fake.close).not.toHaveBeenCalled();
		expect(handler).toHaveBeenCalled();
	} finally {
		document.removeEventListener("keydown", handler, true);
		higher.remove();
	}
});

it("returns cancel focus to the search trigger even when pointer activation did not focus it", async () => {
	const editor = document.createElement("input");
	document.body.append(editor);
	editor.focus();
	await act(async () =>
		root.render(<SessionSearchDialog onClose={fake.close} returnFocusRef={{ current: trigger }} />),
	);
	await key("Escape");
	await act(async () => root.render(null));
	expect(document.activeElement).toBe(trigger);
	editor.remove();
});

it("commits IME text even if no intermediate input change was delivered", async () => {
	await render();
	const input = document.querySelector("input") as HTMLInputElement;
	await act(async () => {
		input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
	});
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "中文");
	await act(async () => {
		input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
	});
	expect(input.value).toBe("中文");
	expect(searches.mock.calls.at(-1)?.[0]).toBe("中文");
});

it("does not query partial IME text before composition ends", async () => {
	await render();
	const input = document.querySelector("input") as HTMLInputElement;
	await act(async () => {
		input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
	});
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "会话");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	expect(searches.mock.calls.at(-1)?.[0]).toBe("");
	await act(async () => {
		input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
	});
	expect(searches.mock.calls.at(-1)?.[0]).toBe("会话");
});
it("preserves the selected session when newer results are inserted", async () => {
	await render();
	await key("ArrowDown");
	fake.data = { ...fake.data, items: [item("newer"), ...fake.data.items] };
	await render();
	await key("Enter");
	expect(fake.open).toHaveBeenCalledWith(item("two").session);
});
it("only lists sessions, focuses input and skips offline items with keyboard", async () => {
	await render();
	expect(document.activeElement?.tagName).toBe("INPUT");
	expect(document.querySelectorAll('[role="option"]')).toHaveLength(3);
	expect(document.querySelector('[aria-disabled="true"]')?.textContent).toContain("sessionSearch.offline");
	await act(async () => (document.querySelector('[aria-disabled="true"]') as HTMLElement).click());
	expect(fake.open).not.toHaveBeenCalled();
	await key("ArrowDown");
	await key("Enter");
	expect(fake.close).toHaveBeenCalled();
	expect(fake.open).toHaveBeenCalledWith(fake.data.items[2].session);
	await act(async () => root.unmount());
	expect(document.activeElement).not.toBe(trigger);
});
it("ignores composition, traps tab and restores focus on escape", async () => {
	await render();
	expect(trigger.inert).toBe(true);
	const underlying = vi.fn();
	document.addEventListener("keydown", underlying);
	await key("Enter", { isComposing: true });
	await key("Escape", { isComposing: true });
	expect(fake.open).not.toHaveBeenCalled();
	expect(fake.close).not.toHaveBeenCalled();
	await key("Tab", { shiftKey: true });
	expect(document.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(true);
	await key("Escape");
	expect(fake.close).toHaveBeenCalled();
	expect(underlying).not.toHaveBeenCalled();
	document.removeEventListener("keydown", underlying);
	await act(async () => root.unmount());
	expect(document.activeElement).toBe(trigger);
	expect(trigger.inert).toBe(false);
});
it("checks visibility again before opening a stale option", async () => {
	await render();
	const option = document.querySelector<HTMLButtonElement>('[role="option"]');
	useProjectVisibilityStore.setState({ hiddenProjects: ["/project"] });
	await act(async () => option?.click());
	await key("Enter");
	expect(fake.open).not.toHaveBeenCalled();
	expect(fake.close).not.toHaveBeenCalled();
});

it("moves selection and active descendant when the selected result disappears", async () => {
	await render();
	await key("ArrowDown");
	fake.data.items = [item("one")];
	await render();
	const input = document.querySelector<HTMLInputElement>("input");
	const active = document.getElementById(input?.getAttribute("aria-activedescendant") ?? "");
	expect(active?.textContent).toContain("one");
	await key("Enter");
	expect(fake.open).toHaveBeenCalledWith(item("one").session);
});

it("shows a neutral empty page when more results exist", async () => {
	fake.data.items = [];
	fake.data.hasMore = true;
	await render();
	expect(document.body.textContent).toContain("sessionSearch.emptyPage");
	expect(document.body.textContent).not.toContain("sessionSearch.noResults");
	expect(document.body.textContent).toContain("sessionSearch.loadMore");
});

it("shows empty and loading states", async () => {
	fake.data.items = [];
	fake.data.loading = true;
	await render();
	expect(document.body.textContent).toContain("sessionSearch.loading");
	fake.data.loading = false;
	await render();
	expect(document.body.textContent).toContain("sessionSearch.empty");
});
it("closes outside and exposes retry and pagination", async () => {
	fake.data.partial = true;
	fake.data.hasMore = true;
	await render();
	const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
	await act(async () => buttons.find((b) => b.textContent?.includes("sessionSearch.retry"))?.click());
	await act(async () => buttons.find((b) => b.textContent?.includes("sessionSearch.loadMore"))?.click());
	expect(fake.retry).toHaveBeenCalled();
	expect(fake.more).toHaveBeenCalled();
	await act(async () =>
		(document.querySelector("[data-session-search-backdrop]") as HTMLElement).dispatchEvent(
			new MouseEvent("mousedown", { bubbles: true }),
		),
	);
	expect(fake.close).toHaveBeenCalled();
});

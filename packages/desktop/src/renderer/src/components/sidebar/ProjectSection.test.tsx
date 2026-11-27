// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ProjectSection } from "./ProjectSection";

const api = vi.hoisted(() => ({ preview: vi.fn() }));
vi.mock("../../environment-api", () => ({
	getExecutionApi: () => ({ previewSessionProjectDeletion: api.preview }),
}));
vi.mock("../../i18n", () => ({
	useT: () => (key: string, values?: Record<string, unknown>) => `${key} ${JSON.stringify(values ?? {})}`,
}));
vi.mock("./SidebarGroup", () => ({
	SidebarGroup: ({ onRemove }: { onRemove: () => void }) => (
		<button type="button" onClick={onRemove}>
			remove
		</button>
	),
}));

it("confirms the clicked identity without a preview, and permits retry after save failure", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const remove = vi.fn().mockRejectedValueOnce(new Error("save failed")).mockResolvedValue(true);
	const props = {
		projects: [{ cwd: "/p", label: "P", pinned: false, totalSessions: 99 }],
		activeSessionId: null,
		batching: {} as never,
		onTogglePin: vi.fn(),
		onRemoveProject: remove,
	} as unknown as Parameters<typeof ProjectSection>[0];
	await act(() => root.render(<ProjectSection {...props} />));
	await act(() => [...container.querySelectorAll("button")].find((b) => b.textContent === "remove")?.click());
	const dialog = document.querySelector('[role="dialog"]');
	if (!dialog) throw new Error("missing confirmation");
	expect(dialog.textContent).toContain('"name":"P"');
	expect(dialog.textContent).not.toContain("99");
	expect(api.preview).not.toHaveBeenCalled();
	await act(async () =>
		[...dialog.querySelectorAll("button")]
			.find((b) => b.textContent?.includes("sidebar.removeProject "))
			?.click(),
	);
	expect(remove).toHaveBeenCalledWith("/p");
	expect(container.textContent).toContain("sidebar.removeProjectRetry");
	await act(() =>
		[...container.querySelectorAll("button")]
			.find((b) => b.textContent?.includes("sidebar.removeProjectRetry"))
			?.click(),
	);
	const retryDialog = document.querySelector('[role="dialog"]');
	if (!retryDialog) throw new Error("missing retry confirmation");
	await act(async () =>
		[...retryDialog.querySelectorAll("button")]
			.find((b) => b.textContent?.includes("sidebar.removeProject "))
			?.click(),
	);
	expect(remove).toHaveBeenCalledTimes(2);
	await act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

it("shows a retry when a save fails after the row disappears optimistically", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	let reject!: (error: Error) => void;
	const remove = vi.fn(
		() =>
			new Promise<void>((_, fail) => {
				reject = fail;
			}),
	);
	const props = {
		projects: [{ cwd: "/p", label: "P", pinned: false }],
		activeSessionId: null,
		batching: {} as never,
		onTogglePin: vi.fn(),
		onRemoveProject: remove,
	} as unknown as Parameters<typeof ProjectSection>[0];
	await act(() => root.render(<ProjectSection {...props} />));
	await act(() => [...container.querySelectorAll("button")].find((b) => b.textContent === "remove")?.click());
	const dialog = document.querySelector('[role="dialog"]');
	if (!dialog) throw new Error("missing confirmation");
	await act(() =>
		[...dialog.querySelectorAll("button")]
			.find((b) => b.textContent?.includes("sidebar.removeProject "))
			?.click(),
	);
	await act(() => root.render(<ProjectSection {...props} projects={[]} />));
	await act(async () => reject(new Error("save failed")));
	expect(container.textContent).toContain("sidebar.removeProjectRetry");
	await act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

it("invalidates confirmation when navigation changes", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const props = {
		projects: [{ cwd: "/p", label: "P", pinned: false }],
		activeSessionId: "one",
		batching: {} as never,
		onTogglePin: vi.fn(),
		onRemoveProject: vi.fn(),
	} as unknown as Parameters<typeof ProjectSection>[0];
	await act(() => root.render(<ProjectSection {...props} />));
	await act(() => [...container.querySelectorAll("button")].find((b) => b.textContent === "remove")?.click());
	expect(document.querySelector('[role="dialog"]')).not.toBeNull();
	await act(() => root.render(<ProjectSection {...props} activeSessionId="two" />));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(props.onRemoveProject).not.toHaveBeenCalled();
	await act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

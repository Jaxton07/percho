// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { SidebarStatusIndicator } from "./SidebarStatusIndicator";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onClick = vi.fn();
const props = {
	icon: <span>icon</span>,
	label: "Status label",
	title: "Status title",
	description: "Impact",
	details: "Raw diagnostic error",
	action: { label: "Retry", onClick },
};

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	onClick.mockReset();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it("shows only the icon until activated and exposes diagnostics on demand", async () => {
	await act(() => root.render(<SidebarStatusIndicator {...props} />));
	const trigger = host.querySelector<HTMLButtonElement>("[data-sidebar-status]");
	assert.ok(trigger);
	expect(trigger.getAttribute("aria-label")).toBe("Status label");
	expect(trigger.getAttribute("aria-expanded")).toBe("false");
	expect(document.body.textContent).not.toContain("Raw diagnostic error");
	await act(() => trigger.click());
	const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
	assert.ok(dialog);
	expect(dialog.textContent).toContain("Impact");
	expect(dialog.textContent).toContain("Retry");
	const diagnostic = dialog.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
	assert.ok(diagnostic);
	expect(dialog.querySelector("pre")).toBeNull();
	await act(() => diagnostic.click());
	expect(diagnostic.getAttribute("aria-expanded")).toBe("true");
	expect(dialog.querySelector("pre")?.textContent).toBe("Raw diagnostic error");
	const action = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Retry");
	assert.ok(action);
	await act(() => action.click());
	expect(onClick).toHaveBeenCalledOnce();
});

it("pairs the trailing diagnostic arrow and reload in one row", async () => {
	await act(() => root.render(<SidebarStatusIndicator {...props} />));
	const trigger = host.querySelector<HTMLButtonElement>("[data-sidebar-status]");
	assert.ok(trigger);
	await act(() => trigger.click());
	const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
	assert.ok(dialog);
	const diagnostic = dialog.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
	assert.ok(diagnostic);
	expect(diagnostic.textContent).toBe("sidebarFeedback.technicalDetails");
	expect(diagnostic.lastElementChild?.tagName.toLowerCase()).toBe("svg");
	const reload = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Retry");
	assert.ok(reload);
	expect(reload.parentElement).toBe(diagnostic.parentElement);
	expect(document.querySelector("pre")).toBeNull();
	await act(() => diagnostic.click());
	expect(diagnostic.getAttribute("aria-expanded")).toBe("true");
	expect(dialog.querySelector("pre")?.textContent).toBe("Raw diagnostic error");
	await act(() => reload.click());
	expect(onClick).toHaveBeenCalledOnce();
});

it("disables action and restores focus on Escape", async () => {
	await act(() =>
		root.render(<SidebarStatusIndicator {...props} action={{ ...props.action, disabled: true }} />),
	);
	const trigger = host.querySelector<HTMLButtonElement>("[data-sidebar-status]");
	assert.ok(trigger);
	await act(() => trigger.click());
	const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
	assert.ok(dialog);
	expect(dialog.contains(document.activeElement)).toBe(true);
	const action = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Retry");
	assert.ok(action);
	expect(action.disabled).toBe(true);
	await act(() => action.click());
	expect(onClick).not.toHaveBeenCalled();
	await act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(document.activeElement).toBe(trigger);
});

it("closes on outside pointer and deactivation without stealing focus", async () => {
	await act(() => root.render(<SidebarStatusIndicator {...props} />));
	const trigger = host.querySelector<HTMLButtonElement>("[data-sidebar-status]");
	assert.ok(trigger);
	await act(() => trigger.click());
	await act(() => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	await act(() => trigger.click());
	await act(() => root.render(<SidebarStatusIndicator {...props} active={false} />));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(document.activeElement).not.toBe(trigger);
});

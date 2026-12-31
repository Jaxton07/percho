// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ContextMenu } from "./ContextMenu";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

async function setup() {
	const copy = vi.fn();
	function Fixture() {
		const [open, setOpen] = useState(false);
		return (
			<>
				<button type="button" onClick={() => setOpen(true)}>
					Open
				</button>
				{open && (
					<ContextMenu
						anchor={{ left: 100, top: 100, width: 0, height: 0 }}
						keyboard
						onClose={() => setOpen(false)}
						items={[
							{
								key: "copy",
								label: "Copy",
								submenu: [
									{ key: "identity", label: "Copy session ID and title", onSelect: copy },
									{ key: "diagnostics", label: "Copy diagnostics", onSelect: () => {} },
								],
							},
							{ key: "pin", label: "Pin", onSelect: () => {} },
						]}
					/>
				)}
			</>
		);
	}
	await act(() => root.render(<Fixture />));
	const opener = host.querySelector("button");
	if (!opener) throw new Error("Missing menu opener");
	opener.focus();
	await act(() => opener.click());
	return { copy, opener };
}

function menuItem(title: string): HTMLButtonElement {
	const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
		(button) => button.textContent === title,
	);
	if (!item) throw new Error(`Missing menu item: ${title}`);
	return item;
}

async function press(key: string) {
	await act(() =>
		document.activeElement?.dispatchEvent(
			new KeyboardEvent("keydown", {
				key,
				bubbles: true,
				cancelable: true,
			}),
		),
	);
}

it("keeps keyboard navigation within each level and restores focus when backing out", async () => {
	const { opener } = await setup();
	const parent = menuItem("Copy");
	expect(document.activeElement).toBe(parent);
	await press("ArrowRight");
	expect(parent.getAttribute("aria-expanded")).toBe("true");
	expect(document.activeElement).toBe(menuItem("Copy session ID and title"));
	await press("ArrowDown");
	expect(document.activeElement).toBe(menuItem("Copy diagnostics"));
	await press("ArrowDown");
	expect(document.activeElement).toBe(menuItem("Copy session ID and title"));
	await press("ArrowLeft");
	expect(parent.getAttribute("aria-expanded")).toBe("false");
	expect(document.activeElement).toBe(parent);
	await press("ArrowRight");
	await press("Escape");
	expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
	expect(document.activeElement).toBe(parent);
	await press("Escape");
	expect(document.querySelector('[role="menu"]')).toBeNull();
	expect(document.activeElement).toBe(opener);
});

it("stays open when the pointer crosses a neighboring row into the submenu edge", async () => {
	const { copy, opener } = await setup();
	vi.useFakeTimers();
	const parent = menuItem("Copy");
	const hover = (item: HTMLElement) =>
		act(() => item.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
	await hover(parent);
	expect(parent.getAttribute("aria-expanded")).toBe("true");
	const identity = menuItem("Copy session ID and title");
	const submenu = identity.closest<HTMLElement>('[role="menu"]');
	if (!submenu) throw new Error("Missing submenu");
	await hover(menuItem("Pin"));
	await hover(submenu);
	await act(() => vi.advanceTimersByTime(200));
	await act(() => identity.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
	expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
	await act(() => identity.click());
	expect(copy).toHaveBeenCalledOnce();
	expect(document.querySelector('[role="menu"]')).toBeNull();
	expect(document.activeElement).toBe(opener);
});

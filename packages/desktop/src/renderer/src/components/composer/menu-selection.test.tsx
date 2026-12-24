// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AtMenu } from "./AtMenu";
import { SlashMenu } from "./SlashMenu";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
it.each(["files", "commands"])("keeps the selected %s row visible without moving the page", async (kind) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	const items = ["one", "two", "three"];
	const hover = vi.fn();
	const render = (selectedIndex: number) =>
		act(async () => {
			const props = { selectedIndex, onPick: vi.fn(), onSelectedIndexChange: hover };
			root.render(
				kind === "files" ? (
					<AtMenu files={items} {...props} />
				) : (
					<SlashMenu
						commands={items.map((name) => ({ name, description: name, source: "template", supported: true }))}
						query=""
						{...props}
					/>
				),
			);
		});
	try {
		await render(0);
		const list = host.firstElementChild;
		const rows = host.querySelectorAll<HTMLElement>("[data-index]");
		if (!list || !rows[0] || !rows[2]) throw new Error("Missing menu rows");
		vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 20, 100, 40));
		vi.spyOn(rows[2], "getBoundingClientRect").mockReturnValue(new DOMRect(0, 60, 100, 20));
		vi.spyOn(rows[0], "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 20));
		await render(2);
		expect(list.scrollTop).toBe(20);
		await act(() => {
			rows.item(0).dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
		});
		expect(hover).toHaveBeenCalledWith(0);
		await render(0);
		expect(list.scrollTop).toBe(0);
	} finally {
		await act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});

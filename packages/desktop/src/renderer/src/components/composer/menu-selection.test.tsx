// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AtMenu } from "./AtMenu";
import { SlashMenu } from "./SlashMenu";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));

it("shows skill names without the command prefix and picks the original skill", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	const skill = {
		name: "skill:percho-design",
		source: "skill",
		skillId: "design-id",
		description: "Design",
		supported: true,
	} as const;
	const pick = vi.fn();
	try {
		await act(() =>
			root.render(
				<SlashMenu
					commands={[{ name: "goal", source: "builtin", description: "Goal", supported: true }, skill]}
					query=""
					selectedIndex={0}
					onPick={pick}
					onSelectedIndexChange={vi.fn()}
				/>,
			),
		);
		const [command, row] = host.querySelectorAll("button");
		if (!command || !row) throw new Error("Missing slash commands");
		expect(row.textContent).toContain("percho-design");
		expect(row.textContent).not.toContain("skill:");
		expect(row.textContent).not.toContain("/percho-design");
		expect(host.querySelectorAll('button svg[aria-hidden="true"]')).toHaveLength(2);
		await act(() => row.click());
		expect(pick).toHaveBeenCalledWith(skill);
	} finally {
		await act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});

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
		const rows = host.querySelectorAll<HTMLElement>("[data-index]");
		const list = rows[0]?.parentElement;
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

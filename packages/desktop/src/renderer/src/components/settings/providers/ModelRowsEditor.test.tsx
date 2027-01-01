// @vitest-environment happy-dom
import { act, type ReactElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../../i18n";
import { type ModelRowDraft, ModelRowsEditor } from "./ModelRowsEditor";
import { EMPTY_MODEL_ROW, type ModelRow } from "./model-rows";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	// 菜单文案走英文，断言里直接写可见标签
	useI18nStore.setState({ language: "en" });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const row = (id: string, extra: Partial<ModelRow> = {}): ModelRow => ({ ...EMPTY_MODEL_ROW, id, ...extra });

const render = async (element: ReactElement) => {
	await act(() => root.render(element));
};

const click = async (element: HTMLElement) => {
	await act(() => element.click());
};

/** 受控组件：行写回 state，模拟服务商表单（编辑器只受 props 驱动） */
function Harness({ initial, onRows }: { initial: ModelRow[]; onRows: (rows: ModelRow[]) => void }) {
	const [rows, setRows] = useState<ModelRowDraft[]>(() => initial.map((model, key) => ({ ...model, key })));
	return (
		<ModelRowsEditor
			rows={rows}
			reorderable
			onChange={(next) => {
				setRows(next);
				onRows(next.map(({ key: _key, ...model }) => model));
			}}
		/>
	);
}

/** 每张模型卡（外层带 space-y-2 的那层） */
const cards = () => [...host.querySelectorAll<HTMLElement>(".space-y-2")];
const ids = () => cards().map((card) => card.querySelector("input")?.value ?? "");
const cardOf = (id: string) => cards().find((card) => card.querySelector("input")?.value === id);
const button = (card: HTMLElement | undefined, label: string) => {
	const found = card?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
	if (!found) throw new Error(`Missing button: ${label}`);
	return found;
};

describe("ModelRowsEditor 行重排（issue #280）", () => {
	it("上下移把行挪到目标位置，首末行的方向按钮禁用", async () => {
		const changed = vi.fn();
		await render(<Harness initial={[row("a"), row("b"), row("c")]} onRows={changed} />);
		expect(ids()).toEqual(["a", "b", "c"]);

		expect(button(cardOf("a"), "Move up").disabled).toBe(true);
		expect(button(cardOf("c"), "Move down").disabled).toBe(true);

		await click(button(cardOf("b"), "Move up"));
		expect(ids()).toEqual(["b", "a", "c"]);

		await click(button(cardOf("b"), "Move down"));
		expect(ids()).toEqual(["a", "b", "c"]);
	});

	it("按模型 ID 自然排序：gpt-4 < gpt-5 < gpt-10，空行留在末尾", async () => {
		const changed = vi.fn();
		await render(<Harness initial={[row("gpt-5"), row("gpt-10"), row("gpt-4"), row("")]} onRows={changed} />);

		await click(findSortButton());

		expect(ids()).toEqual(["gpt-4", "gpt-5", "gpt-10", ""]);
		expect(changed).toHaveBeenLastCalledWith([row("gpt-4"), row("gpt-5"), row("gpt-10"), row("")]);
	});

	it("重排后思考档位的展开态跟着行走（行标识稳定）", async () => {
		const reasoning = { reasoning: true };
		await render(<Harness initial={[row("a", reasoning), row("b", reasoning)]} onRows={() => {}} />);

		const expanded = (id: string) =>
			cardOf(id)?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.getAttribute("aria-expanded");
		expect(expanded("a")).toBe("false");

		const toggle = cardOf("b")?.querySelector<HTMLButtonElement>("button[aria-expanded]");
		if (!toggle) throw new Error("Missing thinking settings toggle");
		await click(toggle);
		expect(expanded("b")).toBe("true");

		await click(button(cardOf("b"), "Move up"));
		expect(ids()).toEqual(["b", "a"]);
		expect(expanded("b")).toBe("true");
		expect(expanded("a")).toBe("false");
	});
});

function findSortButton(): HTMLButtonElement {
	const found = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
		(item) => item.textContent?.trim() === "Sort by model ID",
	);
	if (!found) throw new Error("Missing sort button");
	return found;
}

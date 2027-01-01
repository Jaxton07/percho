// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useAtCompletion } from "./use-at-completion";

vi.mock("../../environment-api", () => ({
	getExecutionApi: () => ({ listProjectFiles: async () => ["README.md", "package.json"] }),
}));

function key(name: string) {
	return {
		key: name,
		shiftKey: false,
		nativeEvent: { isComposing: false },
		preventDefault: () => {},
	} as unknown as React.KeyboardEvent<HTMLDivElement>;
}

it("wraps @ menu arrow navigation so Enter picks a real file", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const insertReference = vi.fn();
	let actions!: ReturnType<typeof useAtCompletion>;
	function Probe() {
		actions = useAtCompletion({
			cwd: "/project",
			text: "@",
			draftKey: "session",
			slashOpen: false,
			editorRef: {
				current: {
					insertReference,
					replaceText: vi.fn(),
					selectionRange: () => ({ start: 0, end: 0 }),
					insertReferences: vi.fn(),
					focus: vi.fn(),
				},
			},
		});
		return null;
	}
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => root.render(<Probe />));
		await act(async () => actions.updateToken("@", 1));
		expect(actions.atOpen).toBe(true);
		await act(async () => actions.handleKeyDown(key("ArrowUp")));
		expect(actions.atSelected).toBe(1);
		await act(async () => actions.handleKeyDown(key("ArrowDown")));
		expect(actions.atSelected).toBe(0);
		await act(async () => actions.handleKeyDown(key("ArrowUp")));
		await act(async () => actions.handleKeyDown(key("Enter")));
		expect(insertReference).toHaveBeenCalledWith(0, 1, expect.objectContaining({ label: "package.json" }));
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
	}
});

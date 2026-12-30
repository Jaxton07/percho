// @vitest-environment happy-dom
import { environmentEntityKey } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { rememberDailyDirectory } from "../../lib/daily";
import { GoalPanel } from "../chat/GoalPanel";
import type { ComposerEditorHandle } from "./ComposerEditor";
import { useSlashMenu } from "./use-slash-menu";

const fixture = vi.hoisted(() => ({
	list: vi.fn(async () => [
		{ name: "compact", description: "compact", source: "builtin" as const, supported: true },
	]),
}));
vi.mock("../../environment-api", () => ({
	getExecutionApi: () => ({ listSlashCommands: fixture.list, listSlashCommandsForCwd: fixture.list }),
}));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));

it("keeps slash input when its remote daily target is retired before command selection", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const remote = { kind: "ssh", connectionId: "slash-retired", environmentId: "runtime" } as const;
	const cwd = environmentEntityKey(remote, "/agent/daily");
	const setText = vi.fn(),
		setError = vi.fn(),
		ensureSession = vi.fn(async () => "session"),
		runSlashCommand = vi.fn(async () => true);
	let actions!: ReturnType<typeof useSlashMenu>;
	function Probe() {
		actions = useSlashMenu({
			activeSessionId: environmentEntityKey(remote, "session"),
			cwd,
			trustVersion: 0,
			text: "/compact",
			slashCommand: null,
			setText,
			setSlashCommand: vi.fn(),
			editorRef: { current: null },
			ensureSession,
			runSlashCommand,
			handleSend: vi.fn(async () => {}),
			showFeedback: vi.fn(),
			setError,
		});
		return null;
	}
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => root.render(<Probe />));
		await act(async () => actions.updateToken("/compact", 8));
		expect(actions.slashOpen).toBe(true);
		rememberDailyDirectory(cwd);
		await act(async () => actions.handleSlashPickByIndex(0));
		expect(setText).not.toHaveBeenCalled();
		expect(ensureSession).not.toHaveBeenCalled();
		expect(runSlashCommand).not.toHaveBeenCalled();
		expect(setError).toHaveBeenCalledWith("toast.remoteDailyUnavailable");
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
	}
});

function key(name: string) {
	return {
		key: name,
		shiftKey: false,
		nativeEvent: { isComposing: false },
		preventDefault: () => {},
	} as unknown as React.KeyboardEvent<HTMLDivElement>;
}

it.each(["Enter", "Tab", "click"])(
	"choosing /goal via %s leaves a command pill in the draft without opening the panel or sending",
	async (method) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		fixture.list.mockResolvedValueOnce([
			{ name: "goal", description: "Goal", source: "builtin", supported: true },
		]);
		const ensureSession = vi.fn(async () => "unexpected-session");
		const handleSend = vi.fn(async () => {});
		const setSlashCommand = vi.fn();
		const replaceText = vi.fn();
		let actions!: ReturnType<typeof useSlashMenu>;
		function Probe() {
			actions = useSlashMenu({
				activeSessionId: null,
				cwd: "/synthetic/project",
				trustVersion: 0,
				text: "keep /go",
				slashCommand: null,
				setText: vi.fn(),
				setSlashCommand,
				editorRef: { current: { replaceText, focus: vi.fn() } as unknown as ComposerEditorHandle },
				ensureSession,
				runSlashCommand: vi.fn(async () => true),
				handleSend,
				showFeedback: vi.fn(),
				setError: vi.fn(),
			});
			return <GoalPanel />;
		}
		const host = document.createElement("div");
		const root = createRoot(host);
		try {
			await act(async () => root.render(<Probe />));
			await act(async () => actions.updateToken("keep /go", 8));
			const [goal] = actions.slashCommands;
			if (!goal) throw new Error("Goal command is missing");
			await act(async () => {
				if (method === "click") await actions.handleSlashPick(goal);
				else actions.handleKeyDown(key(method));
			});
			expect(host.querySelector('[aria-label="goal.content"]')).toBeNull();
			expect(ensureSession).not.toHaveBeenCalled();
			expect(handleSend).not.toHaveBeenCalled();
			expect(setSlashCommand).toHaveBeenCalledExactlyOnceWith("goal");
			expect(replaceText).toHaveBeenCalledExactlyOnceWith(5, 8, "");
		} finally {
			await act(async () => root.unmount());
			vi.unstubAllGlobals();
		}
	},
);

it("wraps slash menu arrow navigation instead of leaving the selection outside the list", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixture.list.mockResolvedValueOnce([
		{ name: "name", description: "name", source: "builtin", supported: true },
		{ name: "model", description: "model", source: "builtin", supported: true },
	]);
	const setSlashCommand = vi.fn();
	const handleSend = vi.fn(async () => {});
	let actions!: ReturnType<typeof useSlashMenu>;
	function Probe() {
		actions = useSlashMenu({
			activeSessionId: "session",
			cwd: "/project",
			trustVersion: 0,
			text: "/",
			slashCommand: null,
			setText: vi.fn(),
			setSlashCommand,
			editorRef: { current: null },
			ensureSession: vi.fn(async () => "session"),
			runSlashCommand: vi.fn(async () => true),
			handleSend,
			showFeedback: vi.fn(),
			setError: vi.fn(),
		});
		return null;
	}
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => root.render(<Probe />));
		await act(async () => actions.updateToken("/", 1));
		expect(actions.slashOpen).toBe(true);
		await act(async () => actions.handleKeyDown(key("ArrowUp")));
		expect(actions.slashSelected).toBe(1);
		await act(async () => actions.handleKeyDown(key("ArrowDown")));
		expect(actions.slashSelected).toBe(0);
		await act(async () => actions.handleKeyDown(key("ArrowUp")));
		await act(async () => actions.handleKeyDown(key("Enter")));
		expect(handleSend).not.toHaveBeenCalled();
		expect(setSlashCommand).toHaveBeenCalledWith("model");
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
	}
});

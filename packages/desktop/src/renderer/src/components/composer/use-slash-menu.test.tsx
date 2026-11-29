// @vitest-environment happy-dom
import { environmentEntityKey } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { rememberDailyDirectory } from "../../lib/daily";
import { useSlashMenu } from "./use-slash-menu";

const fixture = vi.hoisted(() => ({
	list: vi.fn(async () => [
		{ name: "compact", description: "compact", source: "builtin" as const, supported: true },
	]),
}));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => ({ listSlashCommands: fixture.list }) }));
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

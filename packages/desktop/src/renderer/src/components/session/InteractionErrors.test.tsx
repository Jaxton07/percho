// @vitest-environment happy-dom
import { emptyTranscript, environmentEntityKey } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useInteractionStore } from "../../stores/interactions";
import { useTranscriptStore } from "../../stores/transcript";
import { ApprovalDock } from "./ApprovalDock";
import { InteractionDock } from "./InteractionDock";

const api = vi.hoisted(() => ({ respondPermission: vi.fn(), respondExtensionDialog: vi.fn() }));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	api.respondPermission.mockReset();
	api.respondExtensionDialog.mockReset();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});
it("扩展输入提交失败保留输入，手动再次提交成功", async () => {
	useTranscriptStore.setState({
		bySession: {
			fixture: {
				...emptyTranscript(),
				pendingPermissions: [],
				pendingDialogs: [
					{ id: "dialog", sessionId: "fixture", title: "question", kind: "input", requestedAt: 0 },
				],
			},
		},
	});
	api.respondExtensionDialog
		.mockRejectedValueOnce(new Error("dialog failure"))
		.mockResolvedValueOnce(undefined);
	await act(() => root.render(<InteractionDock sessionId="fixture" />));
	const input = container.querySelector("input") as HTMLInputElement;
	input.value = "my answer";
	const submit = () =>
		[...container.querySelectorAll("button")].find(
			(button) => button.textContent === "interaction.submit",
		) as HTMLButtonElement;
	await act(async () => {
		submit().click();
	});
	expect(api.respondExtensionDialog).toHaveBeenCalledTimes(1);
	expect(input.value).toBe("my answer");
	expect(useTranscriptStore.getState().bySession.fixture?.pendingDialogs).toHaveLength(1);
	expect(container.querySelector("details.error-note pre")?.textContent).toBe("dialog failure");
	await act(async () => {
		submit().click();
	});
	expect(api.respondExtensionDialog).toHaveBeenLastCalledWith({
		requestId: "dialog",
		answer: { value: "my answer" },
	});
	expect(useTranscriptStore.getState().bySession.fixture?.pendingDialogs).toHaveLength(0);
});
it.each([
	{ kind: "confirm" as const, label: "interaction.yes", answer: { confirmed: true } },
	{ kind: "select" as const, label: "choice B", answer: { value: "choice B" } },
])("扩展 $kind 应答失败保留请求和按钮，手动再次应答成功", async ({ kind, label, answer }) => {
	useTranscriptStore.setState({
		bySession: {
			fixture: {
				...emptyTranscript(),
				pendingPermissions: [],
				pendingDialogs: [
					{
						id: "dialog",
						sessionId: "fixture",
						title: "question",
						kind,
						options: ["choice A", "choice B"],
						requestedAt: 0,
					},
				],
			},
		},
	});
	api.respondExtensionDialog
		.mockRejectedValueOnce(new Error("response failed"))
		.mockResolvedValueOnce(undefined);
	await act(() => root.render(<InteractionDock sessionId="fixture" />));
	const answerButton = () =>
		[...container.querySelectorAll("button")].find((button) =>
			button.textContent?.includes(label),
		) as HTMLButtonElement;
	await act(async () => {
		answerButton().click();
	});
	expect(api.respondExtensionDialog).toHaveBeenCalledTimes(1);
	expect(api.respondExtensionDialog).toHaveBeenCalledWith({ requestId: "dialog", answer });
	expect(useTranscriptStore.getState().bySession.fixture?.pendingDialogs).toHaveLength(1);
	expect(container.querySelector("details.error-note pre")?.textContent).toBe("response failed");
	await act(async () => {
		answerButton().click();
	});
	expect(api.respondExtensionDialog).toHaveBeenCalledTimes(2);
	expect(useTranscriptStore.getState().bySession.fixture?.pendingDialogs).toHaveLength(0);
});
it("远端等待连接时不能应答", async () => {
	const remote = { kind: "ssh", connectionId: "test", environmentId: "runtime" } as const;
	const id = environmentEntityKey(remote, "approval");
	useInteractionStore.setState({ ready: {} });
	useTranscriptStore.setState({
		bySession: {
			fixture: {
				...emptyTranscript(),
				pendingPermissions: [
					{ id, sessionId: "fixture", title: "permission", message: "risk", kind: "other" },
				],
				pendingDialogs: [],
			},
		},
	});
	await act(() => root.render(<ApprovalDock sessionId="fixture" />));
	const allow = [...container.querySelectorAll("button")].find(
		(button) => button.textContent === "permission.allowOnce",
	) as HTMLButtonElement;
	expect(allow.closest("fieldset")?.disabled).toBe(true);
	await act(async () => {
		allow.click();
	});
	expect(api.respondPermission).not.toHaveBeenCalled();
	expect(container.textContent).toContain("remote.waitingForConnection");
});
it("浏览任务列表或历史时，屏幕外的审批卡不能响应快捷键；回到聊天后才能应答", async () => {
	useTranscriptStore.setState({
		bySession: {
			fixture: {
				...emptyTranscript(),
				pendingPermissions: [
					{ id: "approval", sessionId: "fixture", title: "permission", message: "risk", kind: "other" },
				],
				pendingDialogs: [],
			},
		},
	});
	const show = (hidden: boolean) =>
		act(() =>
			root.render(
				<div inert={hidden}>
					<ApprovalDock sessionId="fixture" />
				</div>,
			),
		);
	const key = (key: string) =>
		act(async () => {
			document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
		});
	await show(false);
	await show(true);
	await key("a");
	await key("Enter");
	await key("Escape");
	expect(api.respondPermission).not.toHaveBeenCalled();
	await show(false);
	const dialog = document.createElement("dialog");
	document.body.append(dialog);
	try {
		dialog.showModal();
		await key("a");
		await key("Escape");
		expect(api.respondPermission).not.toHaveBeenCalled();
	} finally {
		dialog.close();
		dialog.remove();
	}
	await key("Enter");
	expect(api.respondPermission).toHaveBeenCalledExactlyOnceWith({ requestId: "approval", answer: "allow" });
});

it("审批提交失败保留请求和原按钮，成功才移除", async () => {
	useTranscriptStore.setState({
		bySession: {
			fixture: {
				...emptyTranscript(),
				pendingPermissions: [
					{ id: "approval", sessionId: "fixture", title: "permission", message: "risk", kind: "other" },
				],
				pendingDialogs: [],
			},
		},
	});
	api.respondPermission.mockRejectedValueOnce(new Error("approval failure")).mockResolvedValueOnce(undefined);
	await act(() => root.render(<ApprovalDock sessionId="fixture" />));
	const allow = () =>
		[...container.querySelectorAll("button")].find(
			(button) => button.textContent === "permission.allowOnce",
		) as HTMLButtonElement;
	await act(async () => {
		allow().click();
	});
	expect(api.respondPermission).toHaveBeenCalledTimes(1);
	expect(useTranscriptStore.getState().bySession.fixture?.pendingPermissions).toHaveLength(1);
	expect(container.querySelector("details.error-note pre")?.textContent).toBe("approval failure");
	const summary = container.querySelector("details.error-note summary") as HTMLElement;
	await act(() => summary.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
	expect(api.respondPermission).toHaveBeenCalledTimes(1);
	const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
	const copy = [...container.querySelectorAll("button")].find(
		(button) => button.textContent === "error.action.copyDetail",
	) as HTMLButtonElement;
	await act(async () => {
		copy.click();
	});
	expect(writeText).toHaveBeenCalledWith("approval failure");
	writeText.mockRestore();
	await act(async () => {
		allow().click();
	});
	expect(api.respondPermission).toHaveBeenCalledTimes(2);
	expect(useTranscriptStore.getState().bySession.fixture?.pendingPermissions).toHaveLength(0);
});

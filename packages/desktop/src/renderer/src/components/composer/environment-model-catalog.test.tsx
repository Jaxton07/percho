// @vitest-environment happy-dom

import {
	type AvailableModel,
	composerDocumentFromText,
	emptyTranscript,
	environmentEntityKey,
	LOCAL_ENVIRONMENT,
	type PermissionRequest,
} from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EMPTY_DRAFT, useDraftStore } from "../../stores/drafts";
import { clearSessionHistory, finishSessionHistory } from "../../stores/session-history";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { DockSlot } from "../session/DockSlot";
import { releaseComposerEditor } from "./editor-host";

const fixture = vi.hoisted(() => {
	const execution = () => ({
		listModels: vi.fn<() => Promise<AvailableModel[]>>(),
		ensureProjectTrust: vi.fn(async () => true),
		createSession: vi.fn(),
		getSessionBaseline: vi.fn(),
		setModel: vi.fn(async () => {}),
		setThinkingLevel: vi.fn(async () => {}),
		prompt: vi.fn(async () => {}),
		listSlashCommands: async () => [],
		listSlashCommandsForCwd: async () => [],
		getContextUsage: async () => null,
		onEvent: () => () => {},
	});
	const remote = execution();
	const local = {
		...execution(),
		loadUiState: vi.fn(),
		saveUiState: vi.fn(async () => {}),
		cancelComposerEditMenu: async () => {},
		forEnvironment: (owner: { kind: string }) => (owner.kind === "local" ? local : remote),
	};
	return { local, remote };
});
vi.mock("../../api", () => ({ getPi: () => fixture.local }));
// Keep plugin registrations and their external providers outside this dock fixture.
vi.mock("../../plugins/RegionHost", () => ({ RegionHost: () => null }));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));

const remote = { kind: "ssh", connectionId: "simulated", environmentId: "test-runtime" } as const;
const project = "/simulated/isolated-project";
const modelRef = { provider: "test-provider", modelId: "same-id" };
const localModel: AvailableModel = {
	provider: modelRef.provider,
	id: modelRef.modelId,
	providerName: "Simulated",
	label: "Local catalog model",
	authed: true,
	imageInput: true,
	thinkingLevels: ["off", "low", "high"],
};
const remoteModel: AvailableModel = {
	...localModel,
	label: "Remote catalog model",
	imageInput: false,
	thinkingLevels: ["off"],
};
function meta(sessionId: string) {
	return {
		sessionId,
		cwd: project,
		sessionFile: `${project}/${sessionId}.jsonl`,
		model: modelRef,
		thinkingLevel: "high",
		createdAt: 0,
		active: true,
		messageCount: 0,
	};
}
const remoteSession = environmentEntityKey(remote, "remote-session");
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function ActiveDock() {
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	return <DockSlot sessionId={sessionId} hideComposer={false} />;
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useSessionsStore.setState(useSessionsStore.getInitialState(), true);
	useDraftStore.setState({ bySession: {}, pendingBySession: {}, errorsBySession: {}, failedBySession: {} });
	useTranscriptStore.setState({ bySession: {} });
	fixture.local.listModels.mockReset().mockResolvedValue([localModel]);
	fixture.local.loadUiState.mockReset().mockResolvedValue({
		lastUsedModel: modelRef,
		lastUsedThinkingLevel: "high",
	});
	fixture.remote.listModels.mockReset().mockResolvedValue([remoteModel]);
	fixture.remote.createSession.mockReset().mockResolvedValue(meta("remote-session"));
	fixture.remote.getSessionBaseline.mockImplementation(async () => ({
		meta: meta("remote-session"),
		transcript: emptyTranscript(),
		sequence: 1,
		permissionMode: "default",
	}));
	fixture.local.prompt.mockClear();
	fixture.local.setThinkingLevel.mockReset().mockResolvedValue(undefined);
	fixture.local.setModel.mockReset().mockResolvedValue(undefined);
	fixture.local.saveUiState.mockClear();
	fixture.remote.prompt.mockClear();
	fixture.remote.setModel.mockClear();
	fixture.remote.setThinkingLevel.mockClear();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	releaseComposerEditor("local-session");
	releaseComposerEditor(remoteSession);
	clearSessionHistory(remoteSession);
	for (const key of Object.keys(useDraftStore.getState().bySession)) releaseComposerEditor(key);
	vi.unstubAllGlobals();
});

it("uses the target's already-cached model and thinking when promoting a draft without mounting the composer", async () => {
	const sessions = useSessionsStore.getState();
	await sessions.loadModels(LOCAL_ENVIRONMENT);
	await sessions.loadModels(remote);
	sessions.activateNewSessionDraftForCwd(environmentEntityKey(remote, project));
	await sessions.createSession();
	expect(fixture.remote.createSession).toHaveBeenCalledWith({
		options: { cwd: project, ...modelRef, thinkingLevel: "off" },
	});
});

function pendingRejection() {
	let fail!: (error: Error) => void;
	const response = new Promise<void>((_, reject) => {
		fail = reject;
	});
	return { fail, response };
}

it("a failed earlier thinking choice cannot undo a later identical choice in another session", async () => {
	const sessions = useSessionsStore.getState();
	const a = { ...meta("local-a"), thinkingLevel: "low" };
	const b = { ...meta("local-b"), thinkingLevel: "low" };
	const c = { ...meta("local-c"), thinkingLevel: null };
	const entry = { ...emptyTranscript(), pendingPermissions: [], pendingDialogs: [] };
	useTranscriptStore.setState({
		bySession: { [a.sessionId]: entry, [b.sessionId]: entry, [c.sessionId]: entry },
	});
	useSessionsStore.setState({ activeSessionId: a.sessionId, sessions: [a, b, c], newSessionDraft: null });
	fixture.local.loadUiState.mockResolvedValue({ lastUsedModel: modelRef, lastUsedThinkingLevel: "low" });
	await sessions.loadModels(LOCAL_ENVIRONMENT);

	const { fail, response } = pendingRejection();
	fixture.local.setThinkingLevel.mockReturnValueOnce(response);
	const earlier = sessions.setThinkingLevel("high");
	sessions.switchSession(b.sessionId);
	await sessions.setThinkingLevel("high");
	vi.spyOn(console, "error").mockImplementationOnce(() => {});
	fail(new Error("simulated failure"));
	await earlier;
	vi.mocked(console.error).mockRestore();

	expect(fixture.local.saveUiState).toHaveBeenLastCalledWith({ state: { lastUsedThinkingLevel: "high" } });
	sessions.switchSession(c.sessionId);
	sessions.activateNewSessionDraft();
	expect(useSessionsStore.getState().newSessionDraft?.thinkingLevel).toBe("high");
});

it("an earlier model rejection cannot reset a later model or a later thinking choice in the same session", async () => {
	const sessions = useSessionsStore.getState();
	const initial = { ...meta("local-session"), thinkingLevel: "low" };
	useSessionsStore.setState({ activeSessionId: initial.sessionId, sessions: [initial] });
	fixture.local.listModels.mockResolvedValue([
		localModel,
		{ ...localModel, id: "other" },
		{ ...localModel, id: "latest" },
	]);
	await sessions.loadModels(LOCAL_ENVIRONMENT);

	const { fail, response } = pendingRejection();
	fixture.local.setModel.mockReturnValueOnce(response);
	const earlier = sessions.setCurrentModel(modelRef.provider, "other");
	await sessions.setCurrentModel(modelRef.provider, "latest");
	await sessions.setThinkingLevel("high");
	vi.spyOn(console, "error").mockImplementationOnce(() => {});
	fail(new Error("simulated failure"));
	await earlier;
	vi.mocked(console.error).mockRestore();

	sessions.activateNewSessionDraft();
	expect(useSessionsStore.getState().newSessionDraft).toMatchObject({
		model: { provider: modelRef.provider, modelId: "latest" },
		thinkingLevel: "high",
	});
});

it("plugin reads follow the current environment, and only local follow-up preferences are persisted", async () => {
	const sessions = useSessionsStore.getState();
	const remoteOnly = { ...remoteModel, id: "remote-only" };
	fixture.remote.listModels.mockResolvedValue([remoteOnly]);
	await sessions.loadModels(LOCAL_ENVIRONMENT);
	await sessions.loadModels(remote);
	const remoteCwd = environmentEntityKey(remote, project);
	sessions.activateNewSessionDraftForCwd(remoteCwd);
	expect(useSessionsStore.getState()).toMatchObject({
		models: [remoteOnly],
		lastUsedModel: { provider: modelRef.provider, modelId: "remote-only" },
		lastUsedThinkingLevel: "off",
	});
	await sessions.setThinkingLevel("off");
	expect(fixture.local.saveUiState).not.toHaveBeenCalled();
	sessions.setDraftCwd(project);
	expect(useSessionsStore.getState()).toMatchObject({
		models: [localModel],
		lastUsedModel: modelRef,
		lastUsedThinkingLevel: "high",
	});
	await sessions.setThinkingLevel("low");
	expect(fixture.local.saveUiState).toHaveBeenCalledExactlyOnceWith({
		state: { lastUsedThinkingLevel: "low" },
	});
});

function holdModels() {
	let resolve!: (models: AvailableModel[]) => void;
	const response = new Promise<AvailableModel[]>((complete) => {
		resolve = complete;
	});
	return { response, resolve };
}

const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const picker = () =>
	[...host.querySelectorAll<HTMLButtonElement>("button")].find((element) =>
		/(?:catalog model|composer\.modelDefault)/.test(element.textContent ?? ""),
	);
const rows = () => [...host.querySelectorAll("[data-model-key]")].map((row) => row.textContent);

it("switches same-id capabilities across an approval dock, then blocks an incompatible image instead of sending it", async () => {
	const localId = "local-session";
	const request: PermissionRequest = {
		id: environmentEntityKey(remote, "remote-approval"),
		sessionId: remoteSession,
		title: "Remote approval",
		message: "Simulated",
		kind: "other",
	};
	const entry = { ...emptyTranscript(), pendingPermissions: [], pendingDialogs: [] };
	const transcript = useTranscriptStore.getState();
	useSessionsStore.setState({
		activeSessionId: localId,
		sessions: [meta(localId), { ...meta(remoteSession), cwd: environmentEntityKey(remote, project) }],
	});
	useTranscriptStore.setState({ bySession: { [localId]: entry, [remoteSession]: entry } });
	transcript.addPermission(remoteSession, request);
	// This fixture represents an already-hydrated remote conversation, not an SSH connection.
	finishSessionHistory(remoteSession);
	const sessions = useSessionsStore.getState();
	await sessions.loadModels(LOCAL_ENVIRONMENT);
	await act(async () => root.render(<ActiveDock />));
	expect(button("composer.addImage")?.disabled).toBe(false);
	await act(() => picker()?.click());
	expect(rows()).toEqual(["Local catalog model"]);
	expect(host.querySelector("input[type=range]")?.getAttribute("max")).toBe("2");

	const old = holdModels();
	fixture.local.listModels.mockReturnValueOnce(old.response);
	const oldLoad = sessions.loadModels(LOCAL_ENVIRONMENT);
	await act(async () => sessions.switchSession(remoteSession));
	expect(host.textContent).toContain("Remote approval");
	expect(useSessionsStore.getState().models).toEqual([]);
	expect(button("composer.addImage")).toBeNull();

	// Clear the card once while the target is still uncached, then present another request.
	await act(async () => transcript.resolvePermission(remoteSession, request.id));
	await act(() => picker()?.click());
	expect(rows()).toEqual([]);
	expect(host.textContent).not.toContain("Local catalog model");
	const secondRequest = { ...request, id: environmentEntityKey(remote, "second-approval") };
	await act(() => transcript.addPermission(remoteSession, secondRequest));
	expect(button("composer.addImage")).toBeNull();
	await act(() => sessions.loadModels(remote));
	expect(useSessionsStore.getState().models).toEqual([remoteModel]);
	await act(() => sessions.setCurrentModel(modelRef.provider, modelRef.modelId));
	await act(() => sessions.setThinkingLevel("high"));
	expect(fixture.remote.setModel).toHaveBeenCalledWith({ sessionId: "remote-session", ...modelRef });
	expect(fixture.remote.setThinkingLevel).toHaveBeenCalledWith({ sessionId: "remote-session", level: "off" });
	await act(async () => {
		old.resolve([{ ...localModel, label: "Late local catalog" }]);
		await oldLoad;
	});
	expect(useSessionsStore.getState().models).toEqual([remoteModel]);

	await act(async () => transcript.resolvePermission(remoteSession, secondRequest.id));
	expect(button("composer.addImage")?.disabled).toBe(true);
	await act(() => picker()?.click());
	expect(rows()).toEqual(["Remote catalog model"]);
	expect(host.querySelector("input[type=range]")).toBeNull();
	expect(picker()?.textContent).toContain("thinkingLevels.off");

	const draft = {
		...EMPTY_DRAFT,
		document: composerDocumentFromText("remote message"),
		images: [{ data: "AQID", mimeType: "image/png" }],
	};
	await act(() => useDraftStore.getState().updateDraft(remoteSession, () => draft));
	await act(async () => button("composer.send")?.click());
	expect(fixture.remote.prompt).not.toHaveBeenCalled();
	await act(() =>
		useDraftStore.getState().updateDraft(remoteSession, (current) => ({ ...current, images: [] })),
	);
	await act(async () => button("composer.send")?.click());
	expect(fixture.remote.prompt).toHaveBeenCalledExactlyOnceWith({
		sessionId: "remote-session",
		text: "remote message",
		images: undefined,
		document: undefined,
	});

	await act(async () => sessions.switchSession(localId));
	expect(button("composer.addImage")?.disabled).toBe(false);
	expect(host.textContent).toContain("Late local catalog");
	await act(() =>
		useDraftStore.getState().updateDraft(localId, () => ({
			...draft,
			document: composerDocumentFromText("local message"),
		})),
	);
	await act(async () => button("composer.send")?.click());
	expect(fixture.local.prompt).toHaveBeenCalledExactlyOnceWith({
		sessionId: localId,
		text: "local message",
		images: draft.images,
		document: undefined,
	});
});

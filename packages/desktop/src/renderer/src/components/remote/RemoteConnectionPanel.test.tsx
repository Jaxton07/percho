// @vitest-environment happy-dom
import { type EnvironmentRef, environmentEntityKey, environmentKey } from "@percho/shared";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, assert, expect, it, vi } from "vitest";

const setStartupAutoConnect = vi.fn();
const remoteAdd = vi.fn();
const remoteGetCatalog = vi.fn();
const discover = vi.fn(async () => ({ aliases: ["new-host"], incomplete: false }));
const execution = {
	getLoadedSessions: vi.fn(async () => []),
	getPermissionConfig: async () => ({ enabled: true }),
	listProjectDirectories: vi.fn(async (_request: { path?: string }) => ({
		path: "/home/remote",
		directories: [] as { name: string; path: string }[],
		truncated: false,
	})),
	validateProjectDirectory: vi.fn(),
	ensureProjectTrust: vi.fn(),
	respondTrust: vi.fn(),
	getPendingInteractions: vi.fn(),
};
const forEnvironment = vi.fn((_environment: EnvironmentRef) => execution);
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../api", () => ({
	getPi: () => ({
		remoteListSshAliases: discover,
		remoteAdd,
		remoteGetCatalog,
		remoteSetStartupAutoConnect: setStartupAutoConnect,
		forEnvironment,
		saveUiState: async () => {},
	}),
}));

import { synchronizeInteractions, useInteractionStore } from "../../stores/interactions";
import {
	configureProjectVisibilityPersistence,
	useProjectVisibilityStore,
} from "../../stores/project-visibility";
import { useProjectsStore } from "../../stores/projects";
import { statusForConnection, useRemoteConnectionStore } from "../../stores/remote-connection";
import { finishSessionHistory } from "../../stores/session-history";
import { useSessionsStore } from "../../stores/sessions";
import { useLocalSettingsStore } from "../../stores/settings";
import { useTranscriptStore } from "../../stores/transcript";
import { ProjectBranchPicker } from "../session/ProjectBranchPicker";
import { TrustDialog } from "../session/TrustDialog";
import { AddProjectDialog } from "../sidebar/AddProjectDialog";
import { ProjectSection } from "../sidebar/ProjectSection";
import { useSidebarBatching } from "../sidebar/useSidebarBatching";
import { RemoteAttentionBanner } from "./RemoteAttentionBanner";
import { RemoteConnectionPanel } from "./RemoteConnectionPanel";
import { RemoteEnvironmentIndicator } from "./RemoteEnvironmentIndicator";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
let cleanup: (() => Promise<void>) | undefined;
const connectedEnvironment = { kind: "ssh", connectionId: "a", environmentId: "env-a" } as const;
const secondEnvironment = { kind: "ssh", connectionId: "b", environmentId: "env-b" } as const;
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
	useLocalSettingsStore.getState().setOpen(false);
	useInteractionStore.setState({
		trustRequests: [],
		selectedTrustId: null,
		foregroundTrustTarget: null,
		projectTrustRequestIds: new Set(),
		ready: {},
	});
	useProjectsStore.setState({ addedProjects: [], selectedCwd: null });
	useSessionsStore.setState({ sessions: [], activeSessionId: null, newSessionDraft: null });
	vi.clearAllMocks();
});

async function mount(connected = false) {
	const capture = vi.fn((connectionId = "a") => ({
		epoch: "run",
		generation: statusForConnection(useRemoteConnectionStore.getState().status, connectionId).generation ?? 1,
		connectionId,
	}));
	const forget = vi.fn(async () => {});
	const connect = vi.fn(async () => {});
	useLocalSettingsStore.setState({ open: true, category: "remote", remoteManagement: null });
	useRemoteConnectionStore.setState({
		lastChecks: {},
		sessionRecovery: null,
		status: {
			epoch: "run",
			generation: 1,
			revision: 1,
			state: connected ? "connected" : "disconnected",
			connectionId: connected ? "a" : undefined,
			environment: connected ? connectedEnvironment : undefined,
			instanceId: connected ? "instance-1" : undefined,
		},
		catalog: {
			epoch: "run",
			revision: 1,
			records: [
				{ connectionId: "a", alias: "first", revision: 3 },
				{ connectionId: "b", alias: "second", revision: 4 },
			],
			lastSuccessfulConnectionId: null,
		},
		capture,
		forget,
		connect,
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	await act(async () => root.render(<RemoteConnectionPanel />));
	cleanup = async () => {
		await act(async () => root.unmount());
		container.remove();
	};
	return { capture, forget, connect, root };
}
async function click(element: Element | null) {
	expect(element).not.toBeNull();
	await act(async () => {
		(element as HTMLElement).click();
	});
}
function button(text: string) {
	return [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === text) ?? null;
}

it("does not reopen A's pending dialog or take focus from B after A reconnects", async () => {
	const { root } = await mount(true);
	const { status } = useRemoteConnectionStore.getState();
	const a = { ...status, alias: "first" };
	const b = { ...status, alias: "second", connectionId: "b", environment: secondEnvironment };
	const sessionId = environmentEntityKey(connectedEnvironment, "pending-session");
	const request = {
		sessionId,
		id: environmentEntityKey(connectedEnvironment, "pending-dialog"),
		cwd: environmentEntityKey(connectedEnvironment, "/work"),
		kind: "input" as const,
		title: "Input on A",
		requestedAt: 1,
	};
	await act(async () => {
		useRemoteConnectionStore.setState({ status: { ...b, connections: { a, b } } });
		useTranscriptStore.getState().addExtensionDialog(sessionId, request);
		root.render(
			<>
				<input aria-label="Draft on B" />
				<RemoteAttentionBanner />
			</>,
		);
	});
	try {
		expect(document.querySelector('[role="status"]')?.textContent).toContain("first");
		await click(button("remote.review"));
		expect(document.querySelector('[role="dialog"]')).not.toBeNull();
		await act(() =>
			useRemoteConnectionStore.setState({
				status: {
					...b,
					revision: 2,
					connections: { a: { ...a, generation: 2, state: "reconnecting" }, b },
				},
			}),
		);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		const bDraft = document.querySelector<HTMLInputElement>('[aria-label="Draft on B"]');
		assert(bDraft);
		bDraft.focus();
		await act(() =>
			useRemoteConnectionStore.setState({
				status: {
					...b,
					revision: 3,
					connections: { a: { ...a, generation: 3 }, b },
				},
			}),
		);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(document.querySelector('[role="status"]')?.textContent).toContain("first");
		expect(document.activeElement).toBe(bDraft);
	} finally {
		await act(() => useTranscriptStore.getState().resolveExtensionDialog(sessionId, request.id));
	}
});

it("does not offer 已检查 for a guarded GC receipt, but allows checking it and dismissing unrelated operations", async () => {
	await mount(true);
	const checkOperation = vi.fn(async () => {});
	const dismissOperation = vi.fn(async () => {});
	const guarded = {
		id: "gc",
		environment: connectedEnvironment,
		operation: { instanceId: "instance-1", epoch: 1, sequence: 1 },
		createdAt: 0,
		gcSessionId: "session-1",
	};
	const legacy = { ...guarded, id: "legacy", gcSessionId: undefined };
	const status = { ...useRemoteConnectionStore.getState().status };
	await act(async () => {
		useRemoteConnectionStore.setState({
			checkOperation,
			dismissOperation,
			status: { ...status, operations: [guarded, legacy] },
		});
	});
	await click(button("remote.ux.operations"));
	const actions = (label: string) =>
		[...document.querySelectorAll("button")].filter((item) => item.textContent?.trim() === label);
	const [guardedDismiss, legacyDismiss] = actions("remote.checked");
	expect(guardedDismiss?.disabled).toBe(true);
	await click(guardedDismiss ?? null);
	expect(dismissOperation).not.toHaveBeenCalled();
	await click(actions("remote.check")[0] ?? null);
	expect(checkOperation).toHaveBeenCalledWith("gc");
	await click(legacyDismiss ?? null);
	expect(dismissOperation).toHaveBeenCalledWith("legacy");

	await act(async () => {
		useRemoteConnectionStore.setState({
			status: {
				...status,
				operations: [{ ...guarded, gcSessionId: undefined, receipt: { state: "succeeded" } }],
			},
		});
	});
	expect(actions("remote.checked")[0]?.disabled).toBe(false);
});

it("preserves the requested environment when StrictMode mounts the real panel", async () => {
	const { root, connect } = await mount();
	await act(async () => root.render(null));
	const environment = { kind: "ssh" as const, connectionId: "b", environmentId: "env-b" };
	await act(async () => {
		const catalog = useRemoteConnectionStore.getState().catalog;
		useRemoteConnectionStore.setState({
			catalog: {
				...catalog,
				records: catalog.records.map((record) =>
					record.connectionId === "b"
						? { ...record, binding: { environmentId: "env-b", uid: 1, canonicalAgentDir: "/b" } }
						: record,
				),
			},
		});
		useLocalSettingsStore.getState().openRemoteManagement(environment);
		root.render(
			<React.StrictMode>
				<RemoteConnectionPanel />
			</React.StrictMode>,
		);
	});
	await act(async () => root.render(null));
	await act(async () => root.render(<RemoteConnectionPanel />));
	expect(document.querySelector('[data-connection-id="b"]')?.getAttribute("aria-current")).toBe("location");
	expect(document.querySelector('[data-connection-id="a"]')?.hasAttribute("aria-current")).toBe(false);
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(connect).not.toHaveBeenCalled();
});

it("distinguishes waiting to retry from an unreachable host and retains its DNS details while another target is checking", async () => {
	await mount();
	const failure = { error: "ssh: Could not resolve hostname dev.local", errorKind: "network" as const };
	await act(() =>
		useRemoteConnectionStore.setState({
			status: {
				state: "reconnecting",
				revision: 2,
				connectionId: "a",
				retryAt: Date.now() + 1000,
				failures: { a: failure },
			},
		}),
	);
	const first = document.querySelector('[data-connection-id="a"]');
	expect(first?.querySelector('[role="status"]')?.textContent).toContain("remote.reconnecting");
	expect(first?.textContent).toContain("remote.availability.dnsHint");
	await act(() =>
		useRemoteConnectionStore.setState({
			status: {
				state: "checking",
				revision: 3,
				connectionId: "b",
				phase: "checkingVersion",
				failures: { a: failure },
			},
		}),
	);
	expect(first?.querySelector('[role="status"]')?.textContent).toContain("remote.availability.unreachable");
	expect(document.querySelector('[data-connection-id="b"]')?.textContent).not.toContain(
		"remote.availability.dnsHint",
	);
	await click(button("remote.ux.details"));
	expect(document.querySelector('[role="dialog"] pre')?.textContent).toBe(failure.error);
});

it("keeps session recovery details on the connected host until its sessions are ready", async () => {
	await mount(true);
	await act(() =>
		useRemoteConnectionStore.setState({
			sessionRecovery: {
				state: "failed",
				environment: connectedEnvironment,
				error: "summary unavailable",
			},
		}),
	);
	const first = document.querySelector('[data-connection-id="a"]');
	const second = document.querySelector('[data-connection-id="b"]');
	expect(first?.querySelector('[role="status"]')?.textContent).toContain("remote.availability.syncFailed");
	expect(second?.querySelector('[role="status"]')?.textContent).toContain("remote.disconnected");
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	await click(first?.querySelector(".remote-error-line button") ?? null);
	expect(document.querySelector('[role="dialog"] pre')?.textContent).toBe("summary unavailable");
	await act(() =>
		useRemoteConnectionStore.setState({
			sessionRecovery: {
				state: "recovering",
				environment: connectedEnvironment,
				error: "summary unavailable",
			},
		}),
	);
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("remote.availability.syncing");
	await act(() =>
		useRemoteConnectionStore.setState({
			sessionRecovery: { state: "ready", environment: connectedEnvironment },
		}),
	);
	expect(first?.querySelector('[role="status"]')?.textContent).toContain("remote.connected");
	expect(document.querySelector('[role="dialog"] pre')).toBeNull();
});

it("shows actual update progress and retained failures without installation confirmation", async () => {
	await mount();
	await act(async () =>
		useRemoteConnectionStore.setState({
			status: {
				epoch: "run",
				generation: 2,
				revision: 2,
				state: "connecting",
				connectionId: "a",
				phase: "downloading",
				runtimeUpdate: { fromReleaseId: "0.6", toReleaseId: "0.7" },
				failures: { b: { error: "upload broke", failedPhase: "uploading" } },
			},
		}),
	);
	const rows = document.querySelectorAll(".remote-row");
	expect(rows[0]?.textContent).toContain("remote.phase.downloading");
	expect(rows[0]?.querySelector('[aria-busy="true"]')).not.toBeNull();
	expect(rows[1]?.textContent).toContain("remote.phase.uploading");
	expect(rows[1]?.textContent).not.toContain("upload broke");
	expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("retains version failure details for its host", async () => {
	await mount();
	await act(async () =>
		useRemoteConnectionStore.getState().accept({
			epoch: "run",
			generation: 2,
			revision: 2,
			state: "error",
			connectionId: "a",
			error: "newer server",
			errorKind: "newerRuntime",
			failedPhase: "checkingVersion",
			runtimeUpdate: { fromReleaseId: "0.9", toReleaseId: "0.7" },
			failures: {
				a: {
					error: "newer server",
					errorKind: "newerRuntime",
					failedPhase: "checkingVersion",
					runtimeUpdate: { fromReleaseId: "0.9", toReleaseId: "0.7" },
				},
			},
		}),
	);
	expect(document.querySelector('[data-connection-id="a"]')?.textContent).toContain(
		"remote.ux.failure.newerRuntime",
	);
	expect(document.querySelector('[data-connection-id="a"]')?.textContent).not.toContain("newer server");
	await act(async () =>
		useRemoteConnectionStore.getState().accept({
			epoch: "run",
			generation: 3,
			revision: 3,
			state: "disconnected",
			connectionId: "b",
			failures: {
				a: {
					error: "newer server",
					errorKind: "newerRuntime",
					failedPhase: "checkingVersion",
					runtimeUpdate: { fromReleaseId: "0.9", toReleaseId: "0.7" },
				},
			},
		}),
	);
	const first = document.querySelector('[data-connection-id="a"]');
	expect(first?.textContent).toContain("remote.ux.failure.newerRuntime");
	expect(first?.textContent).not.toContain("remote.ux.retry");
	await click(first?.querySelector('[aria-label="remote.ux.more first"]') ?? null);
	await click(button("remote.ux.details"));
	expect(document.body.textContent).toContain("0.9 → 0.7");
	expect(document.body.textContent).toContain("remote.phase.checkingVersion");
	expect(document.body.textContent).toContain("newer server");
	expect(document.body.textContent).toContain("remote.ux.lastChecked");
	expect(button("remote.prepareUpdate")).toBeNull();
});

it("shows the read-only detection result without claiming a known service state and permits connection", async () => {
	const { connect } = await mount();
	await act(async () =>
		useRemoteConnectionStore.setState({
			status: {
				epoch: "run",
				generation: 2,
				revision: 2,
				state: "disconnected",
				connectionId: "a",
				nodePreparationNeeded: true,
				detectedTarget: { hostname: "host.example", user: "dev", port: "22" },
				detectedPlatform: { platform: "linux", arch: "arm64", glibc: "2.35" },
			},
		}),
	);
	const row = document.querySelector('[data-connection-id="a"]');
	expect(row?.textContent).toContain("remote.ux.nodePreparationNeeded");
	await click(row?.querySelector('[aria-label="remote.ux.more first"]') ?? null);
	await click(button("remote.ux.details"));
	expect(document.body.textContent).toContain("remote.ux.nodePreparationNeeded");
	expect(document.body.textContent).toContain("dev@host.example:22");
	expect(document.body.textContent).toContain("linux arm64 · glibc 2.35 · Node remote.ux.unknown");
	const service = [...document.querySelectorAll(".remote-detail")].find((item) =>
		item.textContent?.includes("remote.ux.service"),
	);
	expect(service?.textContent).toContain("remote.ux.unknown");
	await click(button("remote.connect"));
	expect(connect).toHaveBeenCalledWith("a");
});

it.each([
	["preparingNode", "prepare"],
	["downloadingNode", "download"],
	["uploadingNode", "transfer"],
	["installingNode", "install"],
] as const)(
	"shows localized %s failure advice with collapsed diagnostics and retry",
	async (phase, advice) => {
		const { connect } = await mount();
		await act(async () =>
			useRemoteConnectionStore.setState({
				status: {
					epoch: "run",
					generation: 2,
					revision: 2,
					state: "error",
					connectionId: "a",
					error: "specific raw diagnostic",
					errorKind: "other",
					failedPhase: phase,
				},
			}),
		);
		const row = document.querySelector('[data-connection-id="a"]');
		expect(row?.textContent).toContain(`remote.ux.nodeFailure.${advice}`);
		expect(row?.textContent).not.toContain("specific raw diagnostic");
		await click(row?.querySelector(".remote-error-line button") ?? null);
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain(`remote.ux.nodeFailure.${advice}`);
		const details = [...(dialog?.querySelectorAll("details") ?? [])].find((item) =>
			item.textContent?.includes("specific raw diagnostic"),
		);
		expect(details?.open).toBe(false);
		await click(button("remote.ux.retry"));
		expect(connect).toHaveBeenCalledWith("a");
	},
);

it.each([
	"preparingNode",
	"downloadingNode",
	"uploadingNode",
	"installingNode",
	"checkingVersion",
	"preparing",
	"downloading",
	"stoppingService",
	"uploading",
	"installing",
	"starting",
	"attaching",
	"cancelling",
] as const)("renders the real %s phase with accessible activity", async (phase) => {
	await mount();
	await act(async () =>
		useRemoteConnectionStore.setState({
			status: {
				epoch: "run",
				generation: 2,
				revision: 2,
				state: "connecting",
				connectionId: "a",
				phase,
			},
		}),
	);
	const row = document.querySelector('[data-connection-id="a"]');
	expect(row?.querySelector('[role="status"]')?.textContent).toContain(`remote.phase.${phase}`);
	expect(row?.querySelector('[role="status"]')?.getAttribute("aria-busy")).toBe("true");
	expect(row?.querySelector(".remote-spinner")).not.toBeNull();
	expect(row?.textContent).not.toMatch(/\d+%/);
	if (phase === "cancelling")
		expect(row?.querySelector<HTMLButtonElement>(".remote-actions button")?.disabled).toBe(true);
});

it("keeps updating with settings closed and shows the current phase immediately on reopening", async () => {
	const { root } = await mount();
	const disconnect = vi.fn();
	await act(async () => useRemoteConnectionStore.setState({ disconnect }));
	await act(async () =>
		useRemoteConnectionStore.getState().accept({
			epoch: "run",
			generation: 2,
			revision: 2,
			state: "connecting",
			connectionId: "a",
			phase: "downloading",
		}),
	);
	await act(async () => {
		useLocalSettingsStore.getState().setOpen(false);
		root.render(null);
	});
	await act(async () =>
		useRemoteConnectionStore.getState().accept({
			epoch: "run",
			generation: 2,
			revision: 3,
			state: "connecting",
			connectionId: "a",
			phase: "stoppingService",
		}),
	);
	expect(disconnect).not.toHaveBeenCalled();
	await act(async () => root.render(<RemoteConnectionPanel />));
	expect(document.querySelector('[data-connection-id="a"]')?.textContent).toContain(
		"remote.phase.stoppingService",
	);
	expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("reflects update and retained error in the existing workbench indicator", async () => {
	const { root } = await mount();
	const environment = { kind: "ssh" as const, connectionId: "a", environmentId: "env-a" };
	await act(async () => {
		useRemoteConnectionStore.setState({
			catalog: {
				epoch: "run",
				revision: 1,
				lastSuccessfulConnectionId: null,
				records: [
					{
						connectionId: "a",
						alias: "first",
						revision: 1,
						binding: {
							environmentId: "env-a",
							uid: 1,
							canonicalAgentDir: "/a",
							node: "/node",
							target: { hostname: "host", user: "user", port: "22" },
						},
					},
				],
			},
			status: {
				epoch: "run",
				generation: 2,
				revision: 2,
				state: "connecting",
				connectionId: "a",
				phase: "uploading",
			},
		});
		root.render(<RemoteEnvironmentIndicator environment={environment} />);
	});
	const indicator = () => document.querySelector("[data-remote-indicator]");
	expect(indicator()?.getAttribute("aria-label")).toContain("remote.phase.uploading");
	expect(indicator()?.classList.contains("text-err")).toBe(false);
	await act(async () =>
		useRemoteConnectionStore.setState({
			status: {
				epoch: "run",
				generation: 3,
				revision: 3,
				state: "disconnected",
				connectionId: "b",
				failures: { a: { error: "upload failed", failedPhase: "uploading" } },
			},
		}),
	);
	expect(indicator()?.getAttribute("aria-label")).toContain("remote.error");
	expect(indicator()?.classList.contains("text-err")).toBe(true);
});

it("does not hide an unrelated action failure behind a retained connection error", async () => {
	await mount();
	const connect = vi.fn(async () => {
		throw new Error("request rejected");
	});
	await act(async () =>
		useRemoteConnectionStore.setState({
			connect,
			status: {
				epoch: "run",
				generation: 2,
				revision: 2,
				state: "error",
				connectionId: "a",
				error: "old failure",
				failures: { a: { error: "old failure" } },
			},
		}),
	);
	await click(document.querySelector('[role="switch"][aria-label="remote.connect second"]'));
	expect(connect).toHaveBeenCalledWith("b");
	expect(document.body.textContent).toContain("request rejected");
	await click(document.querySelector('[data-connection-id="a"] .remote-error-line button'));
	expect(document.body.textContent).toContain("old failure");
});

it("does not duplicate an action rejection already reported in the connection row", async () => {
	await mount();
	const connect = vi.fn(async () => {
		useRemoteConnectionStore.getState().accept({
			epoch: "run",
			generation: 2,
			revision: 2,
			state: "error",
			connectionId: "b",
			error: "download failed",
			failures: { b: { error: "download failed", failedPhase: "downloading" } },
		});
		throw new Error("Error invoking remote: download failed");
	});
	await act(async () => useRemoteConnectionStore.setState({ connect }));
	await click(document.querySelector('[role="switch"][aria-label="remote.connect second"]'));
	expect(document.querySelector('[data-connection-id="b"]')?.textContent).toContain(
		"remote.phase.downloading",
	);
	expect(document.querySelector(".remote-panel")?.textContent).not.toContain("Error invoking remote");
	await click(document.querySelector('[data-connection-id="b"] .remote-error-line button'));
	expect(document.body.textContent).toContain("download failed");
});

it("still requests first target identity confirmation", async () => {
	const { capture } = await mount();
	const confirmTarget = vi.fn(async () => {});
	await act(async () => useRemoteConnectionStore.setState({ confirmTarget }));
	await act(async () =>
		useRemoteConnectionStore.setState({
			status: {
				epoch: "run",
				generation: 2,
				revision: 2,
				state: "connecting",
				connectionId: "a",
				targetConfirmation: {
					token: "target-first",
					target: { hostname: "example", user: "alice", port: "22" },
				},
			},
		}),
	);
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("alice@example:22");
	await click(button("remote.ux.confirmTarget"));
	expect(capture).toHaveBeenCalledWith("a");
	expect(confirmTarget).toHaveBeenCalledWith(
		expect.objectContaining({ connectionId: "a", token: "target-first" }),
	);
});

it("keeps the parent settings open when Escape closes the portal menu", async () => {
	await mount();
	const panel = document.querySelector(".remote-panel") as HTMLElement;
	const settings = panel.parentElement as HTMLElement;
	settings.setAttribute("role", "dialog");
	const closeSettings = vi.fn();
	const key = (event: KeyboardEvent) => {
		if (event.key === "Escape" && !event.defaultPrevented) closeSettings();
	};
	document.addEventListener("keydown", key);
	try {
		const trigger = document.querySelector<HTMLElement>('[aria-label="remote.ux.more first"]');
		trigger?.focus();
		await click(trigger ?? null);
		const menu = document.querySelector('[role="menu"]');
		expect(menu).not.toBeNull();
		expect(settings.contains(menu)).toBe(false);
		expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
		await act(async () =>
			document.activeElement?.dispatchEvent(
				new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
			),
		);
		expect(document.activeElement?.textContent).toBe("remote.connect");
		await act(async () =>
			document.activeElement?.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
			),
		);
		expect(document.activeElement?.textContent).toBe("remote.forget");
		await act(async () =>
			document.activeElement?.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
			),
		);
		expect(document.querySelector('[role="menu"]')).toBeNull();
		expect(closeSettings).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(trigger);
	} finally {
		document.removeEventListener("keydown", key);
	}
});

it("focuses the first menu item only after the popup becomes visible", async () => {
	const originalFocus = HTMLElement.prototype.focus;
	const focus = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
		this: HTMLElement,
		options,
	) {
		if (this.closest<HTMLElement>('[role="menu"]')?.style.visibility === "hidden") return;
		originalFocus.call(this, options);
	});
	try {
		await mount();
		await click(document.querySelector('[aria-label="remote.ux.more second"]'));
		expect(document.activeElement).toBe(document.querySelector('[role="menuitem"]'));
	} finally {
		focus.mockRestore();
	}
});

it.each(["mouse", "keyboard"])("restores the more button after opening details with %s", async (method) => {
	await mount();
	const trigger = document.querySelector<HTMLElement>('[aria-label="remote.ux.more first"]');
	trigger?.focus();
	await click(trigger ?? null);
	const details = document.querySelector<HTMLElement>('[role="menuitem"]');
	expect(document.activeElement).toBe(details);
	if (method === "mouse") {
		await act(async () => {
			details?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			details?.focus();
			details?.click();
		});
	} else {
		await act(async () => {
			details?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			// happy-dom does not synthesize the browser's click for Enter.
			details?.click();
		});
	}
	expect(document.querySelector('[role="menu"]')).toBeNull();
	await click(document.querySelector('[role="dialog"] [aria-label="common.cancel"]'));
	expect(document.activeElement).toBe(trigger);
});

it("falls back to the list entry when the details trigger disappears", async () => {
	await mount();
	const trigger = document.querySelector<HTMLElement>('[aria-label="remote.ux.more first"]');
	await click(trigger);
	await click(button("remote.ux.details"));
	await act(async () => {
		const catalog = useRemoteConnectionStore.getState().catalog;
		useRemoteConnectionStore.setState({ catalog: { ...catalog, records: catalog.records.slice(1) } });
	});
	await click(document.querySelector('[role="dialog"] [aria-label="common.cancel"]'));
	expect(document.activeElement).toBe(button("remote.ux.add"));
});

it("uses a fade rule for the menu separator", async () => {
	await mount();
	await click(document.querySelector('[aria-label="remote.ux.more first"]'));
	const remove = button("remote.forget");
	expect(remove?.previousElementSibling?.classList.contains("fade-rule")).toBe(true);
});

it("provides a tooltip for refresh but not for the close button", async () => {
	await mount();
	await click(button("remote.ux.add"));
	const refresh = document.querySelector('[aria-label="remote.refreshAliases"]');
	const close = document.querySelector('[role="dialog"] [aria-label="common.cancel"]');
	assert(refresh);
	await act(async () => {
		refresh.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
	});
	const tooltip = [...document.querySelectorAll<HTMLElement>('[role="tooltip"]')].find(
		(item) => item.textContent === "remote.refreshAliases",
	);
	assert(tooltip);
	expect(tooltip.textContent).toBe("remote.refreshAliases");
	expect(tooltip.closest('[role="dialog"]')).toBeNull();
	expect(Number(tooltip.style.zIndex)).toBeGreaterThan(80);
	expect(close?.hasAttribute("title")).toBe(false);
	expect(close?.parentElement?.querySelector('[role="tooltip"]')).toBeNull();
});

it("returns focus to the list when the menu trigger becomes disabled during reconnect", async () => {
	const originalFocus = HTMLElement.prototype.focus;
	const focus = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
		this: HTMLElement,
		options,
	) {
		if (!this.matches(":disabled")) originalFocus.call(this, options);
	});
	try {
		await mount();
		await click(document.querySelector('[aria-label="remote.ux.more first"]'));
		await act(async () =>
			useRemoteConnectionStore.setState({
				status: { ...useRemoteConnectionStore.getState().status, connectionId: "a", state: "reconnecting" },
			}),
		);
		await act(async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(document.querySelector('[role="menu"]')).toBeNull();
		expect(document.activeElement).toBe(button("remote.ux.add"));
	} finally {
		focus.mockRestore();
	}
});

it("shows only the selected record's fresh or cached diagnostics", async () => {
	await mount();
	await act(async () =>
		useRemoteConnectionStore.setState({
			catalog: {
				epoch: "run",
				revision: 2,
				lastSuccessfulConnectionId: null,
				records: [
					{
						connectionId: "a",
						alias: "first",
						revision: 1,
						binding: {
							environmentId: "env-a",
							uid: 42,
							canonicalAgentDir: "/cached/a",
							node: "/cached/node",
							releaseId: "old-a",
							target: { hostname: "a.host", user: "alice", port: "22" },
						},
					},
					{ connectionId: "b", alias: "second", revision: 1 },
				],
			},
			status: {
				epoch: "run",
				generation: 2,
				revision: 2,
				state: "disconnected",
				connectionId: "b",
				preflight: {
					alias: "second",
					target: { hostname: "fresh.host", user: "bob", port: "2222" },
					uid: 99,
					home: "/home/b",
					node: "/fresh/node",
					nodeVersion: "v22",
					platform: "linux",
					arch: "arm64",
					glibc: "2",
					commands: {},
					installed: true,
					installedReleaseId: "fresh-release",
					agentDir: "/fresh/b",
				},
			},
		}),
	);
	await click(document.querySelector('[aria-label="remote.ux.more second"]'));
	await click(button("remote.ux.details"));
	expect(document.body.textContent).toContain("bob@fresh.host:2222");
	expect(document.body.textContent).toContain("fresh-release");
	const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
	await click(button("remote.ux.copyDiagnostics"));
	expect(writeText).toHaveBeenCalledWith(expect.stringContaining("fresh.host"));
	expect(writeText.mock.calls[0]?.[0]).not.toContain("token");
	writeText.mockRestore();
	await click(button("common.cancel"));
	await click(document.querySelector('[aria-label="remote.ux.more first"]'));
	await click(button("remote.ux.details"));
	expect(document.body.textContent).toContain("/cached/node");
	expect(document.body.textContent).toContain("/cached/a");
	expect(document.body.textContent).toContain("42");
	expect(document.body.textContent).not.toContain("fresh.host");
	expect(document.body.textContent).not.toContain("fresh-release");
	await click(button("common.cancel"));
	const originalPreflight = useRemoteConnectionStore.getState().status.preflight;
	assert(originalPreflight);
	const checkA = {
		...originalPreflight,
		alias: "first",
		environmentId: "env-a",
		uid: 42,
		target: { hostname: "a.host", user: "alice", port: "22" },
		agentDir: "/cached/a",
		node: "/upgraded/a/node",
		installedReleaseId: "new-a",
	};
	await act(async () => {
		useRemoteConnectionStore.getState().accept({
			epoch: "run",
			generation: 3,
			revision: 3,
			state: "disconnected",
			connectionId: "a",
			preflight: checkA,
		});
		useRemoteConnectionStore
			.getState()
			.accept({ epoch: "run", generation: 4, revision: 4, state: "disconnected", connectionId: "b" });
	});
	await click(document.querySelector('[aria-label="remote.ux.more first"]'));
	await click(button("remote.ux.details"));
	expect(document.body.textContent).toContain("/upgraded/a/node");
	expect(document.body.textContent).toContain("new-a");
	expect(document.body.textContent).not.toContain("fresh.host");
});

it("discovers hosts without connecting when the user selects a candidate", async () => {
	const { connect } = await mount();
	await click(button("remote.ux.add"));
	expect(discover).toHaveBeenCalled();
	const radio = document.querySelector<HTMLInputElement>('input[value="new-host"]');
	await click(radio);
	expect(connect).not.toHaveBeenCalled();
	expect((button("remote.ux.addConnect") as HTMLButtonElement).disabled).toBe(false);
	await click(button("remote.ux.back") ?? document.querySelector('[aria-label="common.cancel"]'));
	expect(connect).not.toHaveBeenCalled();
});

it("connects a second host directly while the first remains online", async () => {
	const { connect } = await mount(true);
	const { status: first } = useRemoteConnectionStore.getState();
	const second = { ...first, connectionId: "b", environment: secondEnvironment, generation: 4 };
	connect.mockImplementationOnce(async () => {
		useRemoteConnectionStore.setState({ status: { ...second, connections: { a: first, b: second } } });
	});
	await click(document.querySelector('[role="switch"][aria-label="remote.connect second"]'));
	expect(connect).toHaveBeenCalledExactlyOnceWith("b");
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	for (const alias of ["first", "second"]) {
		expect(
			document.querySelector(`[aria-label="remote.disconnect ${alias}"]`)?.getAttribute("aria-checked"),
		).toBe("true");
	}
});

it("checks B while A is online and cancels only B while A remains usable", async () => {
	await mount(true);
	const { status: first } = useRemoteConnectionStore.getState();
	const preflight = vi.fn(async () => {});
	const disconnect = vi.fn(async () => {});
	const second = {
		revision: 1,
		epoch: "run",
		generation: 4,
		connectionId: "b",
		state: "disconnected",
	} as const;
	await act(async () =>
		useRemoteConnectionStore.setState({
			preflight,
			disconnect,
			status: { ...first, connections: { a: first, b: second } },
		}),
	);
	await click(document.querySelector('[aria-label="remote.ux.more second"]'));
	await click(button("remote.ux.details"));
	await click(button("remote.preflight"));
	expect(preflight).toHaveBeenCalledExactlyOnceWith({ epoch: "run", generation: 4, connectionId: "b" });
	await act(async () =>
		useRemoteConnectionStore.setState({
			status: { ...first, connections: { a: first, b: { ...second, state: "checking" } } },
		}),
	);
	expect(document.querySelector<HTMLButtonElement>('[aria-label="remote.disconnect first"]')?.disabled).toBe(
		false,
	);
	await click(button("common.cancel"));
	expect(disconnect).toHaveBeenCalledExactlyOnceWith({ epoch: "run", generation: 4, connectionId: "b" });
});

it("confirms stopping B by name and does not disconnect healthy A", async () => {
	await mount(true);
	const { status: first } = useRemoteConnectionStore.getState();
	const second = { ...first, connectionId: "b", environment: secondEnvironment, generation: 4 };
	const stopService = vi.fn(async () => {});
	const disconnect = vi.fn(async () => {});
	await act(async () =>
		useRemoteConnectionStore.setState({
			stopService,
			disconnect,
			status: { ...first, connections: { a: first, b: second } },
		}),
	);
	await click(document.querySelector('[aria-label="remote.ux.more second"]'));
	await click(button("remote.stopService"));
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("second: remote.stopHint");
	expect(stopService).not.toHaveBeenCalled();
	await click(button("remote.confirmStop"));
	expect(stopService).toHaveBeenCalledExactlyOnceWith({ epoch: "run", generation: 4, connectionId: "b" });
	expect(disconnect).not.toHaveBeenCalled();
});

it("keeps both pending identities on their own rows when one dialog is closed", async () => {
	const { capture } = await mount();
	const confirmTarget = vi.fn(async () => {});
	const disconnect = vi.fn(async () => {});
	const { status: initial } = useRemoteConnectionStore.getState();
	const pending = (connectionId: string, generation: number) => ({
		...initial,
		connectionId,
		generation,
		state: "connecting" as const,
		targetConfirmation: {
			token: `token-${connectionId}`,
			target: { hostname: `${connectionId}.host`, port: "22", user: "alice" },
		},
	});
	const first = pending("a", 3);
	const second = pending("b", 4);
	await act(async () =>
		useRemoteConnectionStore.setState({
			confirmTarget,
			disconnect,
			status: { ...first, connections: { a: first, b: second } },
		}),
	);
	const dialog = () => document.querySelector('[role="dialog"]');
	expect(dialog()?.textContent).toContain("alice@a.host:22");
	await click(button("common.close"));
	expect(dialog()).toBeNull();
	expect(disconnect).not.toHaveBeenCalled();
	expect(confirmTarget).not.toHaveBeenCalled();
	for (const id of ["b", "a"]) {
		const row = document.querySelector(`[data-connection-id="${id}"]`);
		await click(
			[...(row?.querySelectorAll("button") ?? [])].find(
				(entry) => entry.textContent === "remote.ux.continueTarget",
			) ?? null,
		);
		expect(dialog()?.textContent).toContain(`alice@${id}.host:22`);
		await click(button("remote.ux.confirmTarget"));
	}
	expect(capture).toHaveBeenCalledWith("b");
	expect(confirmTarget.mock.calls).toEqual([
		[{ epoch: "run", generation: 4, connectionId: "b", token: "token-b" }],
		[{ epoch: "run", generation: 3, connectionId: "a", token: "token-a" }],
	]);
});

it.each(["recovering", "failed"] as const)(
	"only offers the ready host while another is %s",
	async (state) => {
		const { root } = await mount(true);
		const { status: first } = useRemoteConnectionStore.getState();
		const second = {
			...first,
			connectionId: "b",
			environment: secondEnvironment,
			alias: "second",
			generation: 4,
		};
		await act(async () =>
			useRemoteConnectionStore.setState({
				status: { ...first, connections: { a: first, b: second } },
				sessionRecoveries: new Map([
					[
						environmentKey(connectedEnvironment),
						{ environment: connectedEnvironment, state, error: "summary pending" },
					],
					[environmentKey(secondEnvironment), { environment: secondEnvironment, state: "ready" }],
				]),
			}),
		);
		const addAction = (id: string) =>
			document.querySelector(`[data-connection-id="${id}"] [aria-label="remote.ux.addProject"]`);
		expect(addAction("a")).toBeNull();
		expect(addAction("b")).not.toBeNull();
		await act(async () =>
			root.render(<AddProjectDialog onClose={vi.fn()} returnFocusRef={{ current: null }} />),
		);
		await click(button("remote.remoteProject"));
		expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe(
			"remote.directory.title",
		);
		expect(forEnvironment).toHaveBeenCalledExactlyOnceWith(secondEnvironment);
	},
);

it.each(["disconnects", "starts recovering"] as const)(
	"asks which ready host to browse and does not fall back if that host %s during validation",
	async (loss) => {
		const { root } = await mount(true);
		const { status: first } = useRemoteConnectionStore.getState();
		const second = {
			...first,
			connectionId: "b",
			environment: secondEnvironment,
			alias: "second",
			generation: 4,
		};
		const close = vi.fn();
		await act(async () => {
			useRemoteConnectionStore.setState({
				status: { ...first, connections: { a: first, b: second } },
				sessionRecoveries: new Map([
					[environmentKey(connectedEnvironment), { environment: connectedEnvironment, state: "ready" }],
					[environmentKey(secondEnvironment), { environment: secondEnvironment, state: "ready" }],
				]),
			});
			root.render(<AddProjectDialog onClose={close} returnFocusRef={{ current: null }} />);
		});
		await click(button("remote.remoteProject"));
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("remote.directory.chooseHost");
		expect(execution.listProjectDirectories).not.toHaveBeenCalled();
		await click(button("second"));
		expect(forEnvironment).toHaveBeenCalledWith(secondEnvironment);
		expect(forEnvironment).not.toHaveBeenCalledWith(connectedEnvironment);
		expect(execution.listProjectDirectories).toHaveBeenCalledExactlyOnceWith({});
		let finishValidation: (path: string) => void = () => {};
		execution.validateProjectDirectory.mockReturnValueOnce(
			new Promise<string>((resolve) => {
				finishValidation = resolve;
			}),
		);
		await click(button("remote.directory.select"));
		expect(execution.validateProjectDirectory).toHaveBeenCalledExactlyOnceWith({ path: "/home/remote" });
		await act(async () => {
			if (loss === "disconnects") {
				useRemoteConnectionStore.setState({ status: { ...first, connections: { a: first } } });
			} else {
				const sessionRecoveries = new Map(useRemoteConnectionStore.getState().sessionRecoveries);
				sessionRecoveries.set(environmentKey(secondEnvironment), {
					environment: secondEnvironment,
					state: "recovering",
				});
				useRemoteConnectionStore.setState({ sessionRecoveries });
			}
			finishValidation("/home/remote");
		});
		expect(execution.ensureProjectTrust).not.toHaveBeenCalled();
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			loss === "disconnects" ? "remote.directory.disconnected" : "remote.availability.syncingHint",
		);
		expect(button("remote.directory.select")?.disabled).toBe(true);
		expect(forEnvironment).not.toHaveBeenCalledWith(connectedEnvironment);
		expect(close).not.toHaveBeenCalled();
	},
);

it("shows the confirmed startup preference per connection, including after a failed save", async () => {
	const { connect } = await mount(true);
	await click(document.querySelector('[aria-label="remote.ux.more first"]'));
	await click(button("remote.ux.details"));
	const dialog = document.querySelector('[role="dialog"]');
	const preference =
		dialog?.querySelector<HTMLButtonElement>(
			'[role="switch"][aria-label="remote.startupAutoConnect.label"]',
		) ?? null;
	expect(preference?.getAttribute("aria-checked")).toBe("true");
	expect(dialog?.textContent).toContain("remote.startupAutoConnect.description");
	setStartupAutoConnect.mockRejectedValueOnce(new Error("write failed"));
	await click(preference);
	expect(preference?.getAttribute("aria-checked")).toBe("true");
	expect(dialog?.querySelector('[role="alert"]')?.textContent).toContain(
		"remote.startupAutoConnect.saveFailed",
	);
	const { catalog } = useRemoteConnectionStore.getState();
	setStartupAutoConnect.mockResolvedValueOnce({
		...catalog,
		revision: 2,
		records: [{ ...catalog.records[0], revision: 4, startupAutoConnect: false }, catalog.records[1]],
	});
	await click(preference);
	expect(setStartupAutoConnect).toHaveBeenLastCalledWith({
		epoch: "run",
		connectionId: "a",
		recordRevision: 3,
		startupAutoConnect: false,
	});
	expect(preference?.getAttribute("aria-checked")).toBe("false");
	expect(dialog?.querySelector('[role="alert"]')).toBeNull();
	expect(connect).not.toHaveBeenCalled();
	expect(document.querySelector('[aria-label="remote.disconnect first"]')?.getAttribute("aria-checked")).toBe(
		"true",
	);
});

it("captures the record revision when removal is confirmed", async () => {
	const { forget } = await mount();
	await click(document.querySelector('[aria-label="remote.ux.more second"]'));
	await click(button("remote.forget"));
	expect(forget).not.toHaveBeenCalled();
	await act(async () =>
		useRemoteConnectionStore.setState({
			catalog: {
				...useRemoteConnectionStore.getState().catalog,
				records: [{ connectionId: "b", alias: "second", revision: 9 }],
			},
		}),
	);
	await click(button("remote.confirmForget"));
	expect(forget).toHaveBeenCalledWith({ epoch: "run", generation: 1, connectionId: "b", recordRevision: 4 });
});

it("does not start a connection from an add dialog belonging to an earlier visit", async () => {
	const { connect } = await mount(true);
	const { catalog } = useRemoteConnectionStore.getState();
	let finish!: () => void;
	remoteAdd.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = () =>
					resolve({
						connectionId: "added",
						catalog: {
							...catalog,
							revision: catalog.revision + 1,
							records: [...catalog.records, { connectionId: "added", alias: "new-host", revision: 1 }],
						},
					});
			}),
	);
	await click(button("remote.ux.add"));
	await click(document.querySelector('input[value="new-host"]'));
	await click(button("remote.ux.addConnect"));
	await act(async () => {
		useLocalSettingsStore
			.getState()
			.openRemoteManagement({ kind: "ssh", connectionId: "b", environmentId: "env-b" });
	});
	await click(button("remote.ux.add"));
	await act(async () => finish());
	expect(connect).not.toHaveBeenCalled();
	expect(document.querySelector('[role="dialog"]')).not.toBeNull();
});
it("uses the latest catalog on submit and retry, and locks the add dialog while saving", async () => {
	const { connect } = await mount(true);
	const { catalog, status } = useRemoteConnectionStore.getState();
	const refreshed = { ...catalog, revision: 3 };
	const saved = {
		...refreshed,
		revision: 4,
		records: [...catalog.records, { connectionId: "added", alias: "new-host", revision: 1 }],
	};
	let release = () => {};
	remoteGetCatalog.mockResolvedValueOnce(refreshed);
	remoteAdd.mockRejectedValueOnce(new Error("SSH catalog changed")).mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				release = () => resolve({ connectionId: "added", catalog: saved });
			}),
	);
	await click(button("remote.ux.add"));
	await click(document.querySelector('input[value="new-host"]'));
	// Another host connected while the dialog was open, changing the shared catalog.
	await act(async () =>
		useRemoteConnectionStore.setState({
			catalog: { ...catalog, revision: 2, lastSuccessfulConnectionId: "b" },
			status: { ...status, generation: 2 },
		}),
	);
	await click(button("remote.ux.addConnect"));
	expect(remoteAdd).toHaveBeenNthCalledWith(1, {
		alias: "new-host",
		epoch: "run",
		generation: 2,
		catalogRevision: 2,
	});
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("SSH catalog changed");
	await click(button("remote.ux.addConnect"));
	try {
		expect(remoteAdd).toHaveBeenNthCalledWith(2, {
			alias: "new-host",
			epoch: "run",
			generation: 2,
			catalogRevision: 3,
		});
		expect(document.querySelector<HTMLButtonElement>('[aria-label="remote.refreshAliases"]')?.disabled).toBe(
			true,
		);
		expect((button("remote.ux.manual") as HTMLButtonElement).disabled).toBe(true);
	} finally {
		await act(async () => release());
	}
	expect(connect).toHaveBeenCalledExactlyOnceWith("added");
});

it("browses the connected server and loads the selected directory without another path confirmation", async () => {
	await mount(true);
	const project = "/home/remote/例子 %2F ";
	execution.listProjectDirectories
		.mockResolvedValueOnce({
			path: "/home/remote",
			directories: [{ name: "例子 %2F ", path: project }],
			truncated: false,
		})
		.mockResolvedValueOnce({ path: project, directories: [], truncated: false });
	execution.validateProjectDirectory.mockResolvedValueOnce(project);
	execution.ensureProjectTrust.mockResolvedValueOnce(true);
	configureProjectVisibilityPersistence({
		save: async () => ({ hiddenProjects: useProjectVisibilityStore.getState().hiddenProjects }),
		confirmed: () => [],
	});
	await click(button("remote.ux.addProject"));
	expect(document.querySelector('[aria-label="remote.directory.title"]')?.textContent).toContain("first");
	await click(button("例子 %2F"));
	expect(button("remote.directory.select")).not.toBeNull();
	expect(execution.ensureProjectTrust).not.toHaveBeenCalled();
	await click(button("remote.directory.select"));
	const cwd = environmentEntityKey(connectedEnvironment, project);
	expect(useProjectsStore.getState().addedProjects).toContain(cwd);
	expect(useSessionsStore.getState().newSessionDraft?.cwd).toBe(cwd);
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(forEnvironment).toHaveBeenCalledWith(connectedEnvironment);
});

it("does not offer a stale directory list after navigating back or changing connections", async () => {
	await mount(true);
	const home = {
		path: "/home/remote",
		directories: [{ name: "projects", path: "/home/remote/projects" }],
		truncated: false,
	};
	let finish!: (listing: typeof home) => void;
	execution.listProjectDirectories
		.mockResolvedValueOnce(home)
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		)
		.mockResolvedValueOnce(home);
	await click(button("remote.ux.addProject"));
	await click(button("projects"));
	expect((button("remote.directory.select") as HTMLButtonElement).disabled).toBe(true);
	await click(document.querySelector('[aria-label="remote.directory.parent"]'));
	await act(async () =>
		finish({
			path: "/home/remote/projects",
			directories: [{ name: "late", path: "/home/remote/projects/late" }],
			truncated: false,
		}),
	);
	expect(button("late")).toBeNull();
	expect(button("projects")).not.toBeNull();
	await act(async () => {
		const status = useRemoteConnectionStore.getState().status;
		useRemoteConnectionStore.setState({ status: { ...status, generation: 2 } });
	});
	expect(document.querySelector('[role="alert"]')?.textContent).toBe("remote.directory.disconnected");
	await click(button("remote.directory.select"));
	expect(execution.validateProjectDirectory).not.toHaveBeenCalled();
});

it("keeps literal path entry available on a runtime that cannot list directories", async () => {
	await mount(true);
	const path = "/path/.hidden %2F ";
	const cwd = environmentEntityKey(connectedEnvironment, path);
	execution.listProjectDirectories.mockRejectedValueOnce(new Error("Unknown or desktop-only method"));
	execution.validateProjectDirectory.mockResolvedValueOnce(path);
	execution.ensureProjectTrust.mockResolvedValueOnce(true);
	configureProjectVisibilityPersistence({
		save: async () => ({ hiddenProjects: useProjectVisibilityStore.getState().hiddenProjects }),
		confirmed: () => [],
	});
	await click(button("remote.ux.addProject"));
	expect(document.querySelector('[role="alert"]')?.textContent).toContain("remote.directory.readFailed");
	expect(document.body.textContent).not.toContain("remote.directory.empty");
	await click(button("remote.directory.enterPath"));
	await enterProjectPath(path);
	await click(button("remote.directory.select"));
	expect(execution.validateProjectDirectory).toHaveBeenCalledWith({ path });
	expect(useSessionsStore.getState().newSessionDraft?.cwd).toBe(cwd);
});

it("requires a new selection when validation resolves the browsed directory to another location", async () => {
	await mount(true);
	execution.validateProjectDirectory.mockResolvedValueOnce("/different");
	await click(button("remote.ux.addProject"));
	await click(button("remote.directory.select"));
	expect(document.querySelector('[role="alert"]')?.textContent).toContain("remote.directory.changed");
	expect((button("remote.directory.select") as HTMLButtonElement).disabled).toBe(true);
	expect(execution.ensureProjectTrust).not.toHaveBeenCalled();
	expect(useProjectsStore.getState().addedProjects).toEqual([]);
});

function ProjectSidebarEntry() {
	const batching = useSidebarBatching({ search: "", defaults: [] });
	return (
		<ProjectSection
			projects={[]}
			activeSessionId={null}
			batching={batching}
			onTogglePin={() => {}}
			onRemoveProject={async () => {}}
		/>
	);
}

it.each(["sidebar", "new session"])(
	"opens the remote picker from %s without opening SSH settings",
	async (surface) => {
		const { root } = await mount(true);
		await act(async () => {
			useLocalSettingsStore.getState().setOpen(false);
			root.render(surface === "sidebar" ? <ProjectSidebarEntry /> : <ProjectBranchPicker />);
		});
		const trigger = document.querySelector(
			surface === "sidebar" ? '[aria-label="sidebar.addProject"]' : "button:has([data-project-picker])",
		);
		await click(trigger);
		if (surface === "new session") await click(button("projects.selectProject…"));
		await click(button("remote.remoteProject"));
		const dialog = document.querySelector<HTMLElement>('[aria-label="remote.directory.title"]');
		expect(dialog).not.toBeNull();
		expect(dialog?.inert).toBe(false);
		expect(useLocalSettingsStore.getState().open).toBe(false);
		await click(dialog?.querySelector('[aria-label="common.close"]') ?? null);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(document.activeElement).toBe(trigger);
	},
);

it("returns focus to a workbench control if the draft project trigger is removed", async () => {
	const { root } = await mount(true);
	await act(async () => {
		useLocalSettingsStore.getState().setOpen(false);
		root.render(
			<>
				<button type="button" data-sidebar-toggle="">
					Toggle projects
				</button>
				<ProjectBranchPicker />
			</>,
		);
	});
	await click(document.querySelector("button:has([data-project-picker])"));
	await click(button("projects.selectProject…"));
	await click(button("remote.remoteProject"));
	await act(async () => useSessionsStore.setState({ activeSessionId: "opened-session" }));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(document.activeElement).toBe(button("Toggle projects"));
});

it("opens SSH management instead of browsing when the workbench has no online remote", async () => {
	const { root, connect } = await mount();
	await act(async () => {
		useLocalSettingsStore.getState().setOpen(false);
		root.render(<ProjectSidebarEntry />);
	});
	await click(document.querySelector('[aria-label="sidebar.addProject"]'));
	await click(button("remote.remoteProject"));
	expect(useLocalSettingsStore.getState()).toMatchObject({ open: true, category: "remote" });
	expect(execution.listProjectDirectories).not.toHaveBeenCalled();
	expect(connect).not.toHaveBeenCalled();
});

async function enterProjectPath(path: string) {
	const input = document.querySelector<HTMLInputElement>("#remote-project-path");
	assert(input);
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, path);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

async function submitProject() {
	await click(button("remote.ux.addProject"));
	await click(button("remote.directory.enterPath"));
	await enterProjectPath("/remote/project");
	await click(document.querySelector(".remote-modal-footer .remote-primary"));
}

function switchToTestSession(sessionId: string, cwd: string) {
	useSessionsStore.setState((state) => ({
		sessions: [...state.sessions, { sessionId, cwd, active: true, messageCount: 0, createdAt: 0 }],
	}));
	useTranscriptStore.getState().loadHistory(sessionId, []);
	finishSessionHistory(sessionId);
	useSessionsStore.getState().switchSession(sessionId);
	expect(useSessionsStore.getState().activeSessionId).toBe(sessionId);
}

it.each([
	"accept",
	"deny",
	"replace instance",
	"change target",
	"switch session",
	"switch within cwd",
	"late within cwd",
	"snapshot within cwd",
] as const)(
	"hands the validated directory to trust; %s only acts on a still-current project",
	async (decision) => {
		const { root } = await mount(true);
		const cwd = environmentEntityKey(connectedEnvironment, "/canonical/project");
		const id = environmentEntityKey(connectedEnvironment, "trust-1");
		let validate!: (path: string) => void;
		let finish!: (accepted: boolean) => void;
		const publish = () =>
			useInteractionStore.getState().addTrust({ id, cwd, options: [{ key: "trust" }, { key: "deny" }] });
		const late = decision === "late within cwd" || decision === "snapshot within cwd";
		const sameCwd = decision === "switch within cwd" || late;
		execution.validateProjectDirectory.mockImplementationOnce(
			() =>
				new Promise<string>((resolve) => {
					validate = resolve;
				}),
		);
		execution.ensureProjectTrust
			.mockImplementationOnce(() => {
				if (!late) publish();
				return new Promise<boolean>((resolve) => {
					finish = resolve;
				});
			})
			.mockResolvedValue(true);
		execution.respondTrust.mockImplementation(async ({ answer }) => finish(answer === 0));
		configureProjectVisibilityPersistence({
			save: async () => ({ hiddenProjects: useProjectVisibilityStore.getState().hiddenProjects }),
			confirmed: () => [],
		});
		await act(async () => {
			useLocalSettingsStore.getState().openRemoteManagement(connectedEnvironment);
			useInteractionStore.setState({ ready: { [environmentKey(connectedEnvironment)]: true } });
			if (sameCwd) switchToTestSession(environmentEntityKey(connectedEnvironment, "initial-session"), cwd);
			root.render(
				<>
					<RemoteConnectionPanel />
					<TrustDialog />
					<RemoteAttentionBanner />
				</>,
			);
		});
		await submitProject();
		expect(execution.validateProjectDirectory).toHaveBeenCalledWith({ path: "/remote/project" });
		expect(document.querySelector(".remote-modal")).not.toBeNull();
		expect(execution.ensureProjectTrust).not.toHaveBeenCalled();
		await act(async () => validate("/canonical/project"));
		expect(document.querySelector(".remote-modal")).toBeNull();
		expect(execution.ensureProjectTrust).toHaveBeenCalledWith({ cwd: "/canonical/project" });
		await act(async () => {
			const { status, accept } = useRemoteConnectionStore.getState();
			accept({ ...status, revision: status.revision + 1 });
		});
		if (late) expect(document.querySelector('[role="dialog"]')).toBeNull();
		else expect(document.querySelector('[role="dialog"]')?.textContent).toContain("/canonical/project");
		if (decision !== "accept" && decision !== "deny") {
			await act(async () => {
				if (decision === "switch session" || sameCwd) {
					if (!late) {
						const accept = button("trust.trust");
						assert(accept);
						// The dialog defers its response to a microtask. Navigation wins before IPC dispatch.
						accept.click();
					}
					switchToTestSession(
						sameCwd ? environmentEntityKey(connectedEnvironment, "another-session") : "another-session",
						sameCwd ? cwd : "/another-project",
					);
				} else if (decision === "replace instance") {
					const { status } = useRemoteConnectionStore.getState();
					useRemoteConnectionStore.setState({ status: { ...status, instanceId: "instance-2" } });
				} else
					useLocalSettingsStore
						.getState()
						.openRemoteManagement({ ...connectedEnvironment, connectionId: "b" });
			});
			if (decision === "snapshot within cwd") {
				execution.getPendingInteractions.mockResolvedValueOnce({
					revision: 1,
					permissions: [],
					dialogs: [],
					trust: [{ id: "trust-1", cwd: "/canonical/project", options: [{ key: "trust" }] }],
				});
				await act(async () => synchronizeInteractions(connectedEnvironment));
			} else if (late) await act(async () => publish());
			expect(document.querySelector('[role="dialog"]')).toBeNull();
			expect(execution.respondTrust).not.toHaveBeenCalled();
			if (sameCwd) {
				await click(button("remote.review"));
				expect(document.querySelector('[role="dialog"]')?.textContent).toContain("/canonical/project");
				await click(button("trust.trust"));
				expect(execution.respondTrust).toHaveBeenCalledExactlyOnceWith({ requestId: "trust-1", answer: 0 });
			} else {
				// An already-accepted response may still arrive, but it cannot restore or focus the project.
				await act(async () => finish(true));
			}
		} else {
			await click(button(decision === "accept" ? "trust.trust" : "trust.deny"));
			expect(execution.respondTrust).toHaveBeenCalledWith({
				requestId: "trust-1",
				answer: decision === "accept" ? 0 : 1,
			});
		}
		if (decision === "accept") {
			expect(useProjectsStore.getState().addedProjects).toContain(cwd);
			expect(useSessionsStore.getState().newSessionDraft?.cwd).toBe(cwd);
		} else {
			expect(useProjectsStore.getState().addedProjects).not.toContain(cwd);
			expect(useSessionsStore.getState().newSessionDraft).toBeNull();
		}
	},
);

it("keeps a pre-existing session trust request actionable when a project handoff shares it", async () => {
	const { root } = await mount(true);
	const canonical = "/canonical/project";
	const cwd = environmentEntityKey(connectedEnvironment, canonical);
	const id = environmentEntityKey(connectedEnvironment, "session-trust");
	let finish!: (accepted: boolean) => void;
	execution.validateProjectDirectory.mockResolvedValueOnce(canonical);
	execution.ensureProjectTrust.mockImplementationOnce(
		() =>
			new Promise<boolean>((resolve) => {
				finish = resolve;
			}),
	);
	execution.respondTrust.mockImplementationOnce(async () => finish(true));
	await act(async () => {
		const interaction = useInteractionStore.getState();
		useInteractionStore.setState({ ready: { [environmentKey(connectedEnvironment)]: true } });
		interaction.addTrust({ id, cwd, options: [{ key: "trust" }] });
		root.render(
			<>
				<RemoteConnectionPanel />
				<TrustDialog />
			</>,
		);
	});
	await submitProject();
	expect(execution.ensureProjectTrust).toHaveBeenCalledOnce();
	await act(async () => switchToTestSession(environmentEntityKey(connectedEnvironment, "session"), cwd));
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain(canonical);
	await click(button("trust.trust"));
	expect(execution.respondTrust).toHaveBeenCalledExactlyOnceWith({ requestId: "session-trust", answer: 0 });
	expect(useProjectsStore.getState().addedProjects).not.toContain(cwd);
});

it("keeps ordinary local trust and explicitly reviewed remote trust independently actionable", async () => {
	const { root } = await mount(true);
	const remoteId = environmentEntityKey(connectedEnvironment, "ordinary-remote");
	const options = [{ key: "trust" }] as const;
	execution.respondTrust.mockResolvedValue(undefined);
	await act(async () => {
		useInteractionStore.setState({ ready: { [environmentKey(connectedEnvironment)]: true } });
		const { addTrust } = useInteractionStore.getState();
		addTrust({
			id: remoteId,
			cwd: environmentEntityKey(connectedEnvironment, "/background"),
			options: [...options],
		});
		addTrust({ id: "ordinary-local", cwd: "/local", options: [...options] });
		root.render(<TrustDialog />);
	});
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("/local");
	await click(button("trust.trust"));
	expect(execution.respondTrust).toHaveBeenLastCalledWith({ requestId: "ordinary-local", answer: 0 });
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	await act(async () => useInteractionStore.getState().selectTrust(remoteId));
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("/background");
	await click(button("trust.trust"));
	expect(execution.respondTrust).toHaveBeenLastCalledWith({ requestId: "ordinary-remote", answer: 0 });
});

it("cancels only pending project validation and restores the opening button's focus", async () => {
	await mount(true);
	let validate!: (path: string) => void;
	execution.validateProjectDirectory.mockImplementationOnce(
		() =>
			new Promise<string>((resolve) => {
				validate = resolve;
			}),
	);
	const trigger = button("remote.ux.addProject") as HTMLElement;
	trigger.focus();
	await submitProject();
	await click(document.querySelector('.remote-modal [aria-label="common.close"]'));
	expect(document.activeElement).toBe(trigger);
	await act(async () => validate("/canonical/project"));
	expect(execution.ensureProjectTrust).not.toHaveBeenCalled();
	expect(document.querySelector('[role="dialog"]')).toBeNull();
});

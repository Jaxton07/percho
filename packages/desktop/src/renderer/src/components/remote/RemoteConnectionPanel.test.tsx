// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, assert, expect, it, vi } from "vitest";

const discover = vi.fn(async () => ({ aliases: ["new-host"], incomplete: false }));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../api", () => ({ getPi: () => ({ remoteListSshAliases: discover }) }));

import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { RemoteConnectionPanel } from "./RemoteConnectionDialog";
import { RemoteEnvironmentIndicator } from "./RemoteEnvironmentIndicator";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
	vi.clearAllMocks();
});

async function mount(connected = false) {
	const capture = vi.fn((connectionId = "a") => ({ epoch: "run", generation: 1, connectionId }));
	const switchConnection = vi.fn(async () => {});
	const forget = vi.fn(async () => {});
	const connect = vi.fn(async () => {});
	useRemoteConnectionStore.setState({
		open: false,
		targetEnvironment: null,
		lastChecks: {},
		status: {
			epoch: "run",
			generation: 1,
			revision: 1,
			state: connected ? "connected" : "disconnected",
			connectionId: connected ? "a" : undefined,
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
		switchConnection,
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
	return { capture, switchConnection, forget, connect, root };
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
		useRemoteConnectionStore.getState().setOpen(true, environment);
		root.render(
			<React.StrictMode>
				<RemoteConnectionPanel />
			</React.StrictMode>,
		);
	});
	expect(useRemoteConnectionStore.getState().open).toBe(true);
	expect(useRemoteConnectionStore.getState().targetEnvironment).toEqual(environment);
	expect(document.querySelector('[data-connection-id="b"]')?.getAttribute("aria-current")).toBe("location");
	expect(document.querySelector('[data-connection-id="a"]')?.hasAttribute("aria-current")).toBe(false);
	expect(connect).not.toHaveBeenCalled();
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

it("retains version failure details on the original connection after switching", async () => {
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

it.each([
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
	await act(async () => root.render(null));
	expect(useRemoteConnectionStore.getState().open).toBe(false);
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
				status: { ...useRemoteConnectionStore.getState().status, state: "reconnecting" },
			}),
		);
		await act(async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(document.querySelector('[role="menu"]')).toBeNull();
		expect(document.activeElement).toBe(document.querySelector(".remote-row button:not(:disabled)"));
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

it("captures a switch confirmation and only switches after approval", async () => {
	const { capture, switchConnection } = await mount(true);
	await click(document.querySelector('[role="switch"][aria-label="remote.connect second"]'));
	expect(capture).toHaveBeenCalledWith("b");
	expect(switchConnection).not.toHaveBeenCalled();
	await click(button("remote.ux.switchAction"));
	expect(switchConnection).toHaveBeenCalledWith({
		epoch: "run",
		generation: 1,
		connectionId: "b",
		currentConnectionId: "a",
	});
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

it("captures the add observation and locks all discovery controls while saving", async () => {
	await mount();
	let release!: (id: string) => void;
	const add = vi.fn(
		() =>
			new Promise<string>((resolve) => {
				release = resolve;
			}),
	);
	await act(async () => useRemoteConnectionStore.setState({ add }));
	await click(button("remote.ux.add"));
	await click(document.querySelector('input[value="new-host"]'));
	await click(button("remote.ux.addConnect"));
	try {
		expect(add).toHaveBeenCalledWith("new-host", { epoch: "run", generation: 1, catalogRevision: 1 });
		expect(document.querySelector<HTMLButtonElement>('[aria-label="remote.refreshAliases"]')?.disabled).toBe(
			true,
		);
		expect((button("remote.ux.manual") as HTMLButtonElement).disabled).toBe(true);
	} finally {
		await act(async () => release("added"));
	}
});

it("removes the project child when validation hands over to the real trust layer", async () => {
	await mount(true);
	let release!: () => void;
	const openProject = vi.fn(() => {
		useRemoteConnectionStore.setState({ open: false });
		return new Promise<void>((resolve) => {
			release = resolve;
		});
	});
	await act(async () => useRemoteConnectionStore.setState({ openProject }));
	await click(
		document.querySelector('[aria-label="remote.ux.addProject first"]') ?? button("remote.ux.addProject"),
	);
	// Submit the actual form through its controlled input.
	const input = document.querySelector<HTMLInputElement>("#remote-project-path");
	expect(input).not.toBeNull();
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "/remote/project");
		input?.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await click(document.querySelector(".remote-modal-footer .remote-primary"));
	try {
		expect(document.querySelector(".remote-modal")).toBeNull();
	} finally {
		if (release) await act(async () => release());
	}
});

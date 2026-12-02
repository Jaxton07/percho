// @vitest-environment happy-dom
import type { ConfiguredPackageInfo, LoadedExtension } from "@percho/shared";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	extensions: [] as LoadedExtension[],
	extensionErrors: [],
	configuredPackages: [] as ConfiguredPackageInfo[],
	configuredSessionId: null as string | null,
	packageUpdates: {} as Record<string, { latest: string; checkedAt: number }>,
	removingSources: {},
	packageUpdateStates: {} as Record<string, PackageUpdateState>,
	updateConfiguredPackage: vi.fn(),
	updatePackages: vi.fn(),
	updatingBatch: false,
}));
vi.mock("../../../stores/catalog", () => ({
	useCatalogStore: (select: (value: typeof state) => unknown) => select(state),
}));
vi.mock("../../../stores/settings", () => ({
	useSettingsStore: (select: (value: typeof state) => unknown) => select(state),
}));
vi.mock("../../../i18n", () => ({
	useT: () => (key: string, args?: { version?: string; count?: number }) =>
		`${key} ${args?.version ?? args?.count ?? ""}`,
}));

import { type PackageUpdateState, packageUpdateKey } from "../../../lib/package-updates";
import { LoadedSection } from "./LoadedSection";

beforeEach(() => {
	vi.stubGlobal("React", React);
	state.packageUpdates = {};
	state.packageUpdateStates = {};
	state.configuredSessionId = null;
	state.updateConfiguredPackage.mockClear();
	state.updatePackages.mockClear();
	state.updatingBatch = false;
	state.configuredPackages = [
		{ source: "npm:demo", scope: "user", installedVersion: "1.0.0" },
		{ source: "npm:demo", scope: "project", installedVersion: "2.0.0" },
	];
	state.extensions = state.configuredPackages.map((p) => ({
		name: p.scope,
		source: p.source,
		scope: p.scope,
		path: `/${p.scope}/demo/index.ts`,
		hidden: false,
		toolsCount: 0,
		tools: [],
		commands: [],
		flagsCount: 0,
		shortcutsCount: 0,
	}));
});
afterEach(() => vi.unstubAllGlobals());

it("updates the unique eligible installations represented by this list", async () => {
	state.configuredSessionId = "a";
	state.packageUpdates = {
		demo: { latest: "3.0.0", checkedAt: 0 },
		other: { latest: "2.0.0", checkedAt: 0 },
	};
	state.configuredPackages.push({ source: "npm:other", scope: "user", installedVersion: "1.0.0" });
	const first = state.extensions[0];
	if (!first) throw new Error("missing fixture");
	state.extensions.push({ ...first, path: "/duplicate" });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	await React.act(() => root.render(<LoadedSection sessionId="a" />));
	const batch = [...host.querySelectorAll("button")].find((button) =>
		button.textContent?.includes("settings.extensions.updateList"),
	);
	expect(batch?.textContent).toContain("2");
	await React.act(() => batch?.click());
	expect(state.updatePackages).toHaveBeenCalledWith([
		{ source: "npm:demo", scope: "user", targetVersion: "3.0.0" },
		{ source: "npm:demo", scope: "project", targetVersion: "3.0.0" },
	]);
	state.updatingBatch = true;
	state.packageUpdateStates[packageUpdateKey({ source: "npm:demo", scope: "project" }, "a")] = {
		status: "waiting",
	};
	await React.act(() => root.render(<LoadedSection sessionId="a" />));
	expect(
		[...host.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("settings.extensions.updateList"),
		)?.disabled,
	).toBe(true);
	expect(host.textContent).toContain("settings.extensions.updateWaiting");
	await React.act(() => root.unmount());
});

it("excludes busy targets without blocking unrelated packages and hides stale project lists", () => {
	state.configuredSessionId = "a";
	state.packageUpdates = { demo: { latest: "3.0.0", checkedAt: 0 } };
	state.packageUpdateStates[packageUpdateKey({ source: "npm:demo", scope: "project" }, "a")] = {
		status: "waiting",
	};
	const host = document.createElement("div");
	host.innerHTML = renderToStaticMarkup(<LoadedSection sessionId="a" />);
	const batch = [...host.querySelectorAll("button")].find((button) =>
		button.textContent?.includes("settings.extensions.updateList"),
	);
	expect(batch?.textContent).toContain("1");
	expect(batch?.disabled).toBe(false);
	expect(renderToStaticMarkup(<LoadedSection sessionId="b" />)).not.toContain(
		"settings.extensions.updateList",
	);
});

it("updates the selected scope to the displayed version", async () => {
	state.packageUpdates = { demo: { latest: "3.0.0", checkedAt: Date.now() } };
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	await React.act(() => root.render(<LoadedSection />));
	const buttons = [...host.querySelectorAll("button")].filter((b) =>
		b.textContent?.includes("settings.extensions.update "),
	);
	expect(buttons).toHaveLength(2);
	await React.act(() => buttons[1]?.click());
	expect(state.updateConfiguredPackage).toHaveBeenCalledWith("npm:demo", "project", "3.0.0");
	await React.act(() => root.unmount());
});

it("isolates project results by session and scope", () => {
	state.configuredSessionId = "a";
	state.packageUpdates = { demo: { latest: "3.0.0", checkedAt: 0 } };
	state.packageUpdateStates[packageUpdateKey({ source: "npm:demo", scope: "project" }, "a")] = {
		status: "finished",
		result: { status: "updated", from: "2.0.0", to: "3.0.0", reload: { reloaded: 0, busy: 1, failed: 2 } },
	};
	const a = renderToStaticMarkup(<LoadedSection sessionId="a" />);
	const rows = a.match(/<li\b[^>]*>[\s\S]*?<\/li>/g);
	expect(rows?.[0]).not.toContain("settings.extensions.updatedTo");
	expect(rows?.[1]).toContain("settings.extensions.updatedTo 3.0.0");
	expect(rows?.[1]).toContain("settings.extensions.updateReloadBusy");
	expect(rows?.[1]).toContain("settings.extensions.updateReloadFailed");
	state.configuredSessionId = "b";
	expect(renderToStaticMarkup(<LoadedSection sessionId="b" />)).not.toContain(
		"settings.extensions.updatedTo",
	);
});

it("disables update and uninstall only for the pending scope", () => {
	state.packageUpdates = { demo: { latest: "3.0.0", checkedAt: 0 } };
	state.packageUpdateStates[packageUpdateKey({ source: "npm:demo", scope: "project" }, null)] = {
		status: "updating",
	};
	const host = document.createElement("div");
	host.innerHTML = renderToStaticMarkup(<LoadedSection />);
	const rows = host.querySelectorAll("li");
	expect(
		rows[0]?.querySelector('button[aria-label^="settings.extensions.uninstall"]')?.hasAttribute("disabled"),
	).toBe(false);
	expect(
		rows[1]?.querySelector('button[aria-label^="settings.extensions.uninstall"]')?.hasAttribute("disabled"),
	).toBe(true);
	expect(rows[1]?.textContent).toContain("settings.extensions.updating");
});

it("shows unknown and failed results without claiming success", () => {
	const user = packageUpdateKey({ source: "npm:demo", scope: "user" }, null);
	state.packageUpdateStates[user] = { status: "unknown", error: "disconnected" };
	expect(renderToStaticMarkup(<LoadedSection />)).toContain("settings.extensions.updateUnknown");
	state.packageUpdateStates[user] = {
		status: "finished",
		result: { status: "failed", stage: "install", error: "disk failure" },
	};
	const html = renderToStaticMarkup(<LoadedSection />);
	expect(html).toContain("disk failure");
	expect(html).not.toContain("settings.extensions.updatedTo");
});

it("does not offer one-click updates for pinned sources", () => {
	state.configuredPackages = [{ source: "npm:demo@1.0.0", scope: "user", installedVersion: "1.0.0" }];
	state.extensions = state.extensions
		.slice(0, 1)
		.map((extension) => ({ ...extension, source: "npm:demo@1.0.0" }));
	state.packageUpdates = { demo: { latest: "2.0.0", checkedAt: 0 } };
	const html = renderToStaticMarkup(<LoadedSection />);
	expect(html).toContain("settings.extensions.updateAvailable");
	expect(html).not.toContain("settings.extensions.update </button>");
});

it("renders both local versions before registry results exist", () => {
	const html = renderToStaticMarkup(React.createElement(LoadedSection));
	expect(html).toContain("settings.extensions.version 1.0.0");
	expect(html).toContain("settings.extensions.version 2.0.0");
	expect(html).not.toContain("settings.extensions.updateAvailable");
});

it("compares the cached npm version against each scope's own installed version", () => {
	state.packageUpdates = {
		demo: { latest: "2.0.0", checkedAt: Date.now() },
	};
	const html = renderToStaticMarkup(React.createElement(LoadedSection));
	const rows = html.match(/<li\b[^>]*>[\s\S]*?<\/li>/g);
	expect(rows?.[0]).toContain("settings.extensions.updateAvailable 2.0.0");
	expect(rows?.[1]).not.toContain("settings.extensions.updateAvailable");
});

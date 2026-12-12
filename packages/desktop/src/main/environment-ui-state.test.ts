import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { environmentEntityKey } from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ root: "" }));
vi.mock("electron", () => ({
	app: {
		getPath: (name: string) => {
			if (name !== "userData" || !fixture.root) throw new Error("Expected isolated navigation userData");
			return fixture.root;
		},
	},
}));
vi.mock("@percho/backend", async () => ({
	JsonStore: (await import("../../../backend/src/json-store")).JsonStore,
}));

import {
	loadEnvironmentUiState,
	saveEnvironmentUiState,
	setEnvironmentUiAuthorization,
} from "./environment-ui-state";

const env = { kind: "ssh", connectionId: "fixture", environmentId: "remote" } as const;
const state = () => ({
	version: 1,
	projects: [environmentEntityKey(env, "/private/project")],
	dailyDirs: [],
	pinnedSessions: [],
	pinnedProjects: [],
	expandedGroups: [],
	expandedGroupsTouched: true,
	lastCwd: null,
	workspace: { members: [], activeFile: null, recentFile: null },
	catalog: [],
});
beforeEach(async () => {
	const parent = resolve("../../.local/tmp/environment-ui-state-tests");
	await mkdir(parent, { recursive: true });
	fixture.root = await mkdtemp(join(parent, "case-"));
});
afterEach(async () => {
	await rm(fixture.root, { recursive: true, force: true });
});
it("saves navigation preferences after more than 10,000 lifetime project joins", async () => {
	const projectOrder = Array.from({ length: 10_001 }, (_, index) => `/project-${index}`);
	const snapshot = { ...state(), projects: [], projectOrder, expandedGroups: ["/project-10000"] };
	await saveEnvironmentUiState(snapshot);
	await saveEnvironmentUiState({ ...snapshot, hiddenProjects: ["/project-10000"] });
	expect(await loadEnvironmentUiState()).toMatchObject({
		projectOrder,
		expandedGroups: ["/project-10000"],
		hiddenProjects: ["/project-10000"],
	});
});

describe("remote navigation data exposure", () => {
	it("persists a remote location remembered only for ordering, with the same authorization as visible locations", async () => {
		const remote = environmentEntityKey(env, "/renamed/project");
		const ordered = { ...state(), projects: [], projectOrder: [remote, "/project", remote] };
		const authorize = vi.fn(async () => {});
		setEnvironmentUiAuthorization(authorize);
		await saveEnvironmentUiState(ordered);
		expect(JSON.parse(await readFile(join(fixture.root, "environment-ui-state.json"), "utf8"))).toMatchObject(
			{
				projects: [],
				projectOrder: [remote, "/project"],
			},
		);
		expect(await loadEnvironmentUiState()).toMatchObject({ projectOrder: [remote, "/project"] });
		expect(authorize).toHaveBeenCalledTimes(2);
		const path = join(fixture.root, "environment-ui-state.json");
		const original = await readFile(path, "utf8");
		authorize.mockRejectedValue(new Error("declined"));
		await expect(loadEnvironmentUiState()).rejects.toThrow("declined");
		await expect(saveEnvironmentUiState({ ...ordered, projectOrder: ["/project"] })).rejects.toThrow(
			"declined",
		);
		expect(await readFile(path, "utf8")).toBe(original);
	});
	it("requires authorization for a record containing only a hidden remote identity, without overwriting it on refusal", async () => {
		const path = join(fixture.root, "environment-ui-state.json");
		const hidden = {
			...state(),
			projects: [],
			hiddenProjects: [environmentEntityKey(env, "/private/project")],
		};
		const original = JSON.stringify(hidden);
		await writeFile(path, original);
		const authorize = vi.fn(async () => {
			throw new Error("declined");
		});
		setEnvironmentUiAuthorization(authorize);
		await expect(loadEnvironmentUiState()).rejects.toThrow("declined");
		await expect(saveEnvironmentUiState({ ...hidden, hiddenProjects: [] })).rejects.toThrow("declined");
		expect(authorize).toHaveBeenCalledTimes(2);
		expect(await readFile(path, "utf8")).toBe(original);
		setEnvironmentUiAuthorization(async () => {});
		expect((await loadEnvironmentUiState())?.hiddenProjects).toEqual(hidden.hiddenProjects);
		await writeFile(path, JSON.stringify({ ...hidden, hiddenProjects: [] }));
		setEnvironmentUiAuthorization(authorize);
		await expect(saveEnvironmentUiState(hidden)).rejects.toThrow("declined");
		expect(JSON.parse(await readFile(path, "utf8")).hiddenProjects).toEqual([]);
	});
	it("distinguishes missing navigation from malformed JSON and invalid records without overwriting them", async () => {
		setEnvironmentUiAuthorization(async () => {});
		const path = join(fixture.root, "environment-ui-state.json");
		expect(await loadEnvironmentUiState()).toBeNull();
		for (const original of [
			"{broken",
			JSON.stringify({ version: 2 }),
			"null",
			JSON.stringify({ ...state(), hiddenProjects: null }),
		]) {
			await writeFile(path, original);
			await expect(loadEnvironmentUiState()).rejects.toThrow();
			await expect(saveEnvironmentUiState(state())).rejects.toThrow();
			expect(await readFile(path, "utf8")).toBe(original);
		}
	});
	it("propagates read I/O errors instead of treating them as missing", async () => {
		await mkdir(join(fixture.root, "environment-ui-state.json"));
		await expect(loadEnvironmentUiState()).rejects.toThrow();
		await expect(saveEnvironmentUiState(state())).rejects.toThrow();
	});
	it("does not return cached remote data before workbench approval", async () => {
		await writeFile(join(fixture.root, "environment-ui-state.json"), JSON.stringify(state()));
		let release!: () => void,
			settled = false;
		const authorize = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		setEnvironmentUiAuthorization(authorize);
		const loading = loadEnvironmentUiState().then((value) => {
			settled = true;
			return value;
		});
		await vi.waitFor(() => expect(authorize).toHaveBeenCalledOnce());
		expect(settled).toBe(false);
		release();
		expect((await loading)?.projects).toEqual(state().projects);
	});
	it("refusal cannot overwrite retained remote navigation with a local-only fallback", async () => {
		const path = join(fixture.root, "environment-ui-state.json"),
			original = JSON.stringify(state());
		await writeFile(path, original);
		setEnvironmentUiAuthorization(async () => {
			throw new Error("declined");
		});
		await expect(loadEnvironmentUiState()).rejects.toThrow("declined");
		await expect(saveEnvironmentUiState({ ...state(), projects: ["/local"] })).rejects.toThrow("declined");
		expect(await readFile(path, "utf8")).toBe(original);
	});
});

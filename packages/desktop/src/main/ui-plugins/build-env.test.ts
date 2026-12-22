// @vitest-environment node
import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	packaged: true,
	importEsbuild: vi.fn(() => ({ build: vi.fn(), binaryPath: process.env.ESBUILD_BINARY_PATH })),
}));

vi.mock("electron", () => ({
	app: {
		get isPackaged() {
			return fixture.packaged;
		},
	},
}));
vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:fs")>()),
	accessSync: vi.fn(),
}));
beforeEach(() => {
	vi.resetModules();
	vi.doMock("esbuild", () => fixture.importEsbuild());
	vi.stubEnv("ESBUILD_BINARY_PATH", undefined);
	vi.stubGlobal("process", Object.create(process, { resourcesPath: { value: "/fake/Resources" } }));
	fixture.packaged = true;
});

afterEach(() => {
	vi.doUnmock("esbuild");
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

async function load() {
	return (await import("./build")).loadEsbuild();
}

function binaryAtImport() {
	return fixture.importEsbuild.mock.results.at(-1)?.value?.binaryPath;
}

describe("loadEsbuild", () => {
	it.each([
		["darwin", "esbuild"],
		["win32", "esbuild.exe"],
		["linux", "esbuild"],
	])("%s loads only the compiler staged for the package", async (platform, filename) => {
		vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
		const binary = join("/fake/Resources", "ui-plugin-compiler", filename);
		await load();
		expect(accessSync).toHaveBeenCalledWith(binary, platform === "win32" ? constants.R_OK : constants.X_OK);
		expect(binaryAtImport()).toBe(binary);
		expect(process.env.ESBUILD_BINARY_PATH).toBeUndefined();
	});

	it("restores a user override after esbuild captures the packaged path", async () => {
		vi.stubEnv("ESBUILD_BINARY_PATH", "/user/own/esbuild");
		await load();
		expect(binaryAtImport()).not.toBe("/user/own/esbuild");
		expect(process.env.ESBUILD_BINARY_PATH).toBe("/user/own/esbuild");
	});

	it("restores a user override if the esbuild module fails while importing", async () => {
		vi.stubEnv("ESBUILD_BINARY_PATH", "/user/own/esbuild");
		let duringImport: string | undefined;
		fixture.importEsbuild.mockImplementationOnce(() => {
			duringImport = process.env.ESBUILD_BINARY_PATH;
			throw new Error("Invalid esbuild module");
		});
		await expect(load()).rejects.toThrow();
		expect(duringImport).toContain("ui-plugin-compiler");
		expect(process.env.ESBUILD_BINARY_PATH).toBe("/user/own/esbuild");
	});

	it("reports a missing packaged compiler without falling back to the host dependency tree", async () => {
		const missing = Object.assign(new Error("Missing fixture binary"), { code: "ENOENT" });
		vi.mocked(accessSync).mockImplementationOnce(() => {
			throw missing;
		});
		await expect(load()).rejects.toBe(missing);
		expect(fixture.importEsbuild).not.toHaveBeenCalled();
	});

	it("leaves normal dev resolution and user overrides alone", async () => {
		fixture.packaged = false;
		vi.stubEnv("ESBUILD_BINARY_PATH", "/user/own/esbuild");
		await load();
		expect(accessSync).not.toHaveBeenCalled();
		expect(binaryAtImport()).toBe("/user/own/esbuild");
		expect(process.env.ESBUILD_BINARY_PATH).toBe("/user/own/esbuild");
	});
});

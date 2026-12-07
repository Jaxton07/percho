import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { SshPreflight } from "@percho/shared";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), preflight: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs", () => ({ createReadStream: () => new PassThrough() }));
vi.mock("node:stream/promises", () => ({ pipeline: () => new Promise(() => {}) }));
vi.mock("../src/runtime/ssh-preflight", () => ({
	preflightSsh: mocks.preflight,
	checkSshRequirements: () => {},
	shellQuote: (value: string) => value,
}));

import { installSshRuntime } from "../src/runtime/install";

it("rejects an oversized unterminated installation response", async () => {
	const child = Object.assign(new EventEmitter(), {
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		stdin: new PassThrough(),
		kill: vi.fn(),
	});
	mocks.spawn.mockReturnValue(child);
	const probe = { alias: "host", serviceState: "stopped" } as SshPreflight;
	mocks.preflight.mockResolvedValue(probe);
	const result = installSshRuntime(
		probe,
		"unused",
		{ releaseId: "v1.0.0", arch: "x64", bytes: 1, sha256: "hash", protocol: 3 },
		new AbortController().signal,
	);
	const rejection = expect(result).rejects.toThrow("response exceeds limit");
	await new Promise((resolve) => setImmediate(resolve));
	child.stdout.write("x".repeat(16385));
	child.emit("close", null);
	await rejection;
});

it("reports installation only after the remote confirms receipt", async () => {
	const child = Object.assign(new EventEmitter(), {
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		stdin: new PassThrough(),
		kill: vi.fn(),
	});
	mocks.spawn.mockReturnValue(child);
	const probe = { alias: "host", serviceState: "stopped" } as SshPreflight;
	mocks.preflight.mockResolvedValue(probe);
	const phases: string[] = [];
	const result = installSshRuntime(
		probe,
		"unused",
		{
			releaseId: "v1.0.0",
			arch: "x64",
			bytes: 1,
			sha256: "hash",
			protocol: 3,
		},
		new AbortController().signal,
		(phase) => phases.push(phase),
	).catch(() => {});
	await new Promise((resolve) => setImmediate(resolve));
	expect(phases).toEqual(["uploading"]);
	child.stdout.write('{"phase":"inst');
	expect(phases).toEqual(["uploading"]);
	child.stdout.write('alling"}\n');
	expect(phases).toEqual(["uploading", "installing"]);
	child.emit("error", new Error("interrupted"));
	child.emit("close", null);
	await result;
});

it("waits for the installation child to close after an error", async () => {
	const child = Object.assign(new EventEmitter(), {
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		stdin: new PassThrough(),
		kill: vi.fn(),
	});
	mocks.spawn.mockReturnValue(child);
	const probe = { alias: "host", serviceState: "stopped" } as SshPreflight;
	mocks.preflight.mockResolvedValue(probe);
	const error = new Error("installation failed");
	let settled = false;
	const result = installSshRuntime(
		probe,
		"unused",
		{
			releaseId: "v1",
			arch: "x64",
			bytes: 1,
			sha256: "hash",
			protocol: 1,
		},
		new AbortController().signal,
	).catch((cause: unknown) => {
		settled = true;
		return cause;
	});
	await new Promise((resolve) => setImmediate(resolve));
	child.emit("error", error);
	await new Promise((resolve) => setImmediate(resolve));
	expect(settled).toBe(false);
	expect(child.kill).toHaveBeenCalledWith("SIGTERM");
	child.emit("close", null);
	expect(await result).toBe(error);
});

it("refuses to install over an unreachable service whose owner lock is still held", async () => {
	mocks.spawn.mockClear();
	const probe = { alias: "host", serviceState: "unreachable", ownerReleased: false } as SshPreflight;
	mocks.preflight.mockResolvedValue(probe);
	await expect(
		installSshRuntime(
			probe,
			"unused",
			{ releaseId: "v1.0.0", arch: "x64", bytes: 1, sha256: "hash", protocol: 3 },
			new AbortController().signal,
		),
	).rejects.toThrow("Explicitly stop the remote service");
	expect(mocks.spawn).not.toHaveBeenCalled();
});

it("installs over a stale socket once the owner lock is released", async () => {
	mocks.spawn.mockClear();
	const child = Object.assign(new EventEmitter(), {
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		stdin: new PassThrough(),
		kill: vi.fn(),
	});
	mocks.spawn.mockReturnValue(child);
	const probe = { alias: "host", serviceState: "unreachable", ownerReleased: true } as SshPreflight;
	mocks.preflight.mockResolvedValue(probe);
	const result = installSshRuntime(
		probe,
		"unused",
		{ releaseId: "v1.0.0", arch: "x64", bytes: 1, sha256: "hash", protocol: 3 },
		new AbortController().signal,
	).catch((error: unknown) => error);
	await new Promise((resolve) => setImmediate(resolve));
	expect(mocks.spawn).toHaveBeenCalled();
	child.emit("error", new Error("interrupted"));
	child.emit("close", null);
	expect(await result).toMatchObject({ message: "interrupted" });
});

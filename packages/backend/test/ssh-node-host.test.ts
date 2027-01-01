import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ runSsh: vi.fn(), resolveSshTarget: vi.fn() }));
vi.mock("../src/runtime/ssh-preflight", async (load) => ({
	...(await load<typeof import("../src/runtime/ssh-preflight")>()),
	...mocks,
}));

import {
	probeSshBootstrapHost,
	resolveSshNode,
	type SshBootstrapHost,
	sshBootstrapIdentityGuard,
	sshManagedNodeVerification,
} from "../src/runtime/ssh-node-host";

const target = { hostname: "host", user: "user", port: "22" };
const host: SshBootstrapHost = {
	alias: "dev",
	target,
	uid: 1000,
	home: "/home/user",
	root: "/home/user/.percho",
	agentDir: "/home/user/.percho/agent",
	agentDataExists: false,
	arch: "x64",
	glibc: "2.35",
};
const artifact = {
	version: "24.1.0",
	arch: "x64" as const,
	bytes: 10,
	sha256: "a".repeat(64),
	executableSha256: "b".repeat(64),
};
const signal = new AbortController().signal;
const b64 = (s: string) => Buffer.from(s).toString("base64");

beforeEach(() => {
	vi.resetAllMocks();
	mocks.resolveSshTarget.mockResolvedValue(target);
});
describe("SSH Node host", () => {
	it("reads bounded identity without Node and rejects missing identity", async () => {
		const prefix = ["1000", "x64", "glibc 2.35", b64(host.home), b64(host.root), b64(host.agentDir)];
		mocks.runSsh.mockResolvedValueOnce([...prefix, "present", b64('{"environmentId":"abc"}')].join("\n"));
		const result = await probeSshBootstrapHost("dev", signal);
		expect(result.environmentId).toBe("abc");
		expect(result.identitySha256).toHaveLength(64);
		expect(mocks.runSsh.mock.calls[0][0].at(-1)).not.toContain("node -");
		mocks.runSsh.mockResolvedValueOnce([...prefix, "present", b64("{}")].join("\n"));
		await expect(probeSshBootstrapHost("dev", signal)).rejects.toThrow("identity unavailable");
	});
	it("uses PATH first and does not inspect managed candidate", async () => {
		mocks.runSsh.mockResolvedValueOnce('["24.1.0","linux","x64"]\n/usr/bin/node\n');
		expect(await resolveSshNode(host, signal, artifact)).toBe("/usr/bin/node");
		expect(mocks.runSsh).toHaveBeenCalledTimes(1);
	});
	it("checks managed candidate after old PATH Node and propagates transport errors", async () => {
		mocks.runSsh
			.mockResolvedValueOnce('["18.0.0","linux","x64"]\n/usr/bin/node\n')
			.mockResolvedValueOnce("yes\n");
		expect(await resolveSshNode(host, signal, artifact)).toBe(
			`${host.root}/node-runtimes/24.1.0-x64-${artifact.executableSha256}/node`,
		);
		mocks.runSsh.mockRejectedValueOnce(new Error("network broken"));
		await expect(resolveSshNode(host, signal, artifact)).rejects.toThrow("network broken");
	});
	it("fails on changed SSH target", async () => {
		mocks.resolveSshTarget.mockResolvedValueOnce({ ...target, hostname: "other" });
		await expect(resolveSshNode(host, signal)).rejects.toThrow("identity changed");
		expect(mocks.runSsh).not.toHaveBeenCalled();
	});
	it("generates guards for absent agent and verified private chain", () => {
		expect(sshBootstrapIdentityGuard(host)).toContain("! -e '/home/user/.percho/agent'");
		const verifier = sshManagedNodeVerification(host, artifact);
		expect(verifier).toContain('! -L "$d"');
		expect(verifier.indexOf('sha256sum < "$p"')).toBeLessThan(verifier.indexOf('"$p" --version'));
		expect(() => sshManagedNodeVerification(host, { ...artifact, version: "../bad" })).toThrow();
	});
});

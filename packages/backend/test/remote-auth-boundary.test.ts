import { describe, expect, it, vi } from "vitest";
import { createExecutionHandlers } from "../src/execution-handlers";
import type { PiBackend } from "../src/pi-backend";
import { remoteAuthGuide } from "../src/runtime/ssh";

describe("remote authentication boundary", () => {
	it("本机与远端共用登录受理、应答和取消入口，不过滤登录方式", async () => {
		const startLogin = vi.fn(async () => {});
		const respond = vi.fn();
		const cancel = vi.fn();
		const backend = { login: { startLogin, respond, cancel } } as unknown as PiBackend;
		const handlers = createExecutionHandlers(backend);
		await expect(
			handlers.startProviderLogin({ loginId: "remote", providerId: "provider" }),
		).resolves.toBeUndefined();
		handlers.respondProviderLogin({ loginId: "remote", promptId: "prompt", value: "device_code" });
		handlers.cancelProviderLogin({ loginId: "remote" });
		expect(startLogin).toHaveBeenCalledWith("remote", "provider");
		expect(respond).toHaveBeenCalledWith("remote", "prompt", "device_code");
		expect(cancel).toHaveBeenCalledWith("remote");
	});
	it("uses the original installed release and quotes the remote executable literally", () => {
		const guide = remoteAuthGuide("company-dev", "/home/a'b/node", "0.6.5-linux-arm64");
		expect(guide.sshCommand).toContain("-oStrictHostKeyChecking=yes");
		expect(guide.authCommand).toContain("'/home/a'\\''b/node'");
		expect(guide.authCommand).toContain('/0.6.5-linux-arm64/entry.mjs" auth');
		expect(() => remoteAuthGuide("dev", "/bin/node", "../other")).toThrow();
	});
});

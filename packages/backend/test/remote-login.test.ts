import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AuthInteraction, Credential } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { LoginEventPayload } from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimePaths } from "../src/runtime/paths";
import { createRuntimeExecution } from "../src/runtime/server";
import { runtimeLoopback } from "./helpers/runtime-loopback";

let directory: string;
let runtime: ModelRuntime;
let execution: ReturnType<typeof createRuntimeExecution>;
let bridge: ReturnType<typeof runtimeLoopback>;
let implementation: (interaction: AuthInteraction) => Promise<Credential>;
const providerId = "ssh-login-fixture";
const credential: Credential = {
	type: "oauth",
	access: "synthetic",
	refresh: "synthetic",
	expires: 9999999999999,
};

beforeEach(async () => {
	const root = resolve(import.meta.dirname, "../../../.local/tmp/remote-provider-login");
	await mkdir(root, { recursive: true });
	directory = await mkdtemp(join(root, "remote-login-"));
	const remoteAgent = join(directory, "remote-agent");
	await mkdir(join(remoteAgent, "sessions"), { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", remoteAgent);
	runtime = await ModelRuntime.create({
		authPath: join(remoteAgent, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const base = runtime.getProvider("openai-codex");
	if (!base?.auth.oauth) throw Error("Missing SDK OAuth provider");
	runtime.registerNativeProvider({
		...base,
		id: providerId,
		getModels: () => [],
		getAllModels: () => [],
		auth: {
			oauth: {
				...base.auth.oauth,
				login: (interaction) => implementation(interaction),
			},
		},
	});
	execution = createRuntimeExecution({ root: directory, agent: remoteAgent } as RuntimePaths);
	// 保留真实远端装配、登录服务和 SDK；只将模型运行时替换为本用例的无网络合成服务商。
	vi.spyOn(
		execution.backend as unknown as { getModelRuntime: () => Promise<ModelRuntime> },
		"getModelRuntime",
	).mockResolvedValue(runtime);
	bridge = runtimeLoopback(execution.backend, remoteAgent);
});

afterEach(async () => {
	vi.useRealTimers();
	bridge?.close();
	await execution?.backend.shutdown();
	await runtime?.settleCredentialWrites();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	if (directory) await rm(directory, { recursive: true, force: true });
});

function events(): LoginEventPayload[] {
	return bridge.events
		.filter((event) => event.method === "onProviderLoginEvent")
		.map((event) => event.payload as LoginEventPayload);
}

function results() {
	return events().filter((event) => event.kind === "result");
}

async function respond(loginId: string, value: string) {
	await vi.waitFor(() =>
		expect(events().some((event) => event.kind === "prompt" && event.loginId === loginId)).toBe(true),
	);
	const prompt = events().find((event) => event.kind === "prompt" && event.loginId === loginId);
	if (prompt?.kind !== "prompt") throw Error("Missing prompt");
	await bridge.client.invoke("respondProviderLogin", { loginId, promptId: prompt.promptId, value });
}

describe("remote provider login through real SDK and framed execution calls", () => {
	it("设备码等待超过一分钟仍保持连接；受理不等授权，凭据仅写远端指定文件", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		await bridge.client.attach("login-test");
		let complete!: () => void;
		const authorized = new Promise<void>((done) => {
			complete = done;
		});
		implementation = async (interaction) => {
			expect(
				await interaction.prompt({
					type: "select",
					message: "Choose login",
					options: [{ id: "device_code", label: "Device code" }],
				}),
			).toBe("device_code");
			interaction.notify({
				type: "device_code",
				userCode: "TEST-CODE",
				verificationUri: "https://example.test/device",
				expiresInSeconds: 900,
				intervalSeconds: 5,
			});
			await authorized;
			return credential;
		};
		await expect(
			bridge.client.invoke("startProviderLogin", { loginId: "device", providerId }),
		).resolves.toBeUndefined();
		await respond("device", "device_code");
		await vi.waitFor(() => expect(events().some((event) => event.kind === "event")).toBe(true));
		expect(events()).toContainEqual({
			loginId: "device",
			kind: "event",
			event: {
				type: "device_code",
				userCode: "TEST-CODE",
				verificationUri: "https://example.test/device",
				expiresInSeconds: 900,
				intervalSeconds: 5,
			},
		});
		for (let tick = 0; tick < 13; tick++) {
			bridge.heartbeat(String(tick));
			await vi.advanceTimersByTimeAsync(5000);
		}
		expect(results()).toEqual([]);
		vi.useRealTimers();
		complete();
		await vi.waitFor(() =>
			expect(results()).toEqual([{ loginId: "device", kind: "result", result: { ok: true } }]),
		);
		expect(runtime.hasConfiguredAuth(providerId)).toBe(true);
		const saved = JSON.parse(await readFile(join(directory, "remote-agent/auth.json"), "utf8"));
		expect(saved[providerId]).toEqual(credential);
		await expect(readFile(join(directory, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("替换流程及应答/取消可以并发进入；SDK 串行清理旧登录后允许新登录成功", async () => {
		await bridge.client.attach("login-test");
		let count = 0;
		implementation = async (interaction) => {
			const value = await interaction.prompt({ type: "manual_code", message: `flow ${++count}` });
			expect(value).toBe("synthetic-callback");
			return credential;
		};
		await bridge.client.invoke("startProviderLogin", { loginId: "old", providerId });
		await vi.waitFor(() => expect(events().some((event) => event.kind === "prompt")).toBe(true));
		await bridge.client.invoke("startProviderLogin", { loginId: "new", providerId });
		await respond("new", "synthetic-callback");
		await vi.waitFor(() => expect(results()).toHaveLength(2));
		expect(results()).toContainEqual({
			loginId: "old",
			kind: "result",
			result: expect.objectContaining({ ok: false, cancelled: true }),
		});
		expect(results()).toContainEqual({ loginId: "new", kind: "result", result: { ok: true } });
		await bridge.client.invoke("startProviderLogin", { loginId: "cancel", providerId });
		await bridge.client.invoke("cancelProviderLogin", { loginId: "cancel" });
		await vi.waitFor(() => expect(results()).toHaveLength(3));
		expect(results()[2].result).toMatchObject({ ok: false, cancelled: true });
	});

	it("立即可知失败保留请求拒绝；SDK 授权失败只推送终态，连接继续可用", async () => {
		await bridge.client.attach("login-test");
		await expect(
			bridge.client.invoke("startProviderLogin", { loginId: "unknown", providerId: "missing" }),
		).rejects.toThrow("未知 provider");
		expect(events()).toEqual([]);
		implementation = async () => {
			throw Error("device authorization denied");
		};
		await expect(
			bridge.client.invoke("startProviderLogin", { loginId: "failed", providerId }),
		).resolves.toBeUndefined();
		await vi.waitFor(() =>
			expect(results()).toEqual([
				{
					loginId: "failed",
					kind: "result",
					result: { ok: false, cancelled: false, error: "device authorization denied" },
				},
			]),
		);
		await expect(bridge.client.invoke("cancelProviderLogin", { loginId: "failed" })).resolves.toBeUndefined();
	});
});

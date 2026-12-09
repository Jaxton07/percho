import { createHash, randomUUID } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginCallbackReceiver, parseLoginCallback } from "./login-callback";

const receivers: LoginCallbackReceiver[] = [];
const servers: Server[] = [];
afterEach(async () => {
	await Promise.all(receivers.splice(0).map((receiver) => receiver.dispose()));
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				}),
		),
	);
});
async function listen(port = 0, host = "127.0.0.1") {
	const server = createServer();
	servers.push(server);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen({ port, host, ipv6Only: true, exclusive: true }, resolve);
	});
	return server;
}
async function freePort() {
	const server = await listen();
	const port = (server.address() as { port: number }).port;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}
const verifier = "a".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
function auth(providerId = "openrouter", port = 49123, host = "127.0.0.1") {
	const redirect = `http://${host}:${port}${providerId === "openrouter" ? `/oauth/callback/${randomUUID()}` : providerId === "anthropic" ? "/callback" : "/auth/callback"}`;
	const url = new URL(
		providerId === "openrouter"
			? "https://openrouter.ai/auth"
			: providerId === "anthropic"
				? "https://claude.ai/oauth/authorize"
				: providerId === "openai"
					? "https://auth.openai.com/api/accounts/authorize"
					: "https://auth.openai.com/oauth/authorize",
	);
	url.searchParams.set(providerId === "openrouter" ? "callback_url" : "redirect_uri", redirect);
	url.searchParams.set("code_challenge", challenge);
	url.searchParams.set("code_challenge_method", "S256");
	if (providerId !== "openrouter") {
		url.searchParams.set(
			"state",
			providerId === "anthropic" ? verifier : providerId === "openai" ? "b".repeat(43) : "b".repeat(32),
		);
		url.searchParams.set("response_type", "code");
		url.searchParams.set(
			"client_id",
			providerId === "anthropic"
				? "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
				: providerId === "openai"
					? "dynamic_agent_client"
					: "app_EMoamEEZ73f0CkXaXp7hrann",
		);
	}
	if (providerId === "openai") {
		url.searchParams.set("resource", "https://api.openai.com/v1");
		url.searchParams.set("nonce", "c".repeat(43));
		url.searchParams.set("ext_agent_host_id", `urn:uuid:${randomUUID()}`);
	}
	return { loginId: randomUUID(), providerId, url: url.href, redirect };
}
function get(url: string, options: { method?: string; host?: string; path?: string; address?: string } = {}) {
	const target = new URL(url);
	return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>(
		(resolve, reject) => {
			const req = request(
				{
					host: options.address ?? "127.0.0.1",
					port: target.port,
					method: options.method ?? "GET",
					path: options.path ?? target.pathname + target.search,
					headers: { host: options.host ?? target.host },
					agent: false,
				},
				(response) => {
					let body = "";
					response.setEncoding("utf8");
					response.on("data", (chunk) => {
						body += chunk;
					});
					response.on("end", () =>
						resolve({ status: response.statusCode ?? 0, body, headers: response.headers }),
					);
				},
			);
			req.on("error", reject);
			req.end();
		},
	);
}
function receiver(timeoutMs?: number, language: "zh" | "en" = "en") {
	const delivered = vi.fn();
	const value = new LoginCallbackReceiver(delivered, () => language, timeoutMs);
	receivers.push(value);
	return { value, delivered };
}

describe("verified SDK authorization URLs", () => {
	it.each(["openrouter", "anthropic", "openai-codex", "openai"])(
		"recognizes %s actual SDK parameter names",
		(provider) => {
			const request = auth(
				provider,
				provider.startsWith("openai") ? 1455 : 49123,
				provider === "anthropic" || provider === "openai-codex" ? "localhost" : "127.0.0.1",
			);
			expect(parseLoginCallback(request)).not.toBeNull();
		},
	);
	it.each([
		(url: URL) => {
			url.hostname = "login.example.com";
		},
		(url: URL) => {
			url.hostname = "openrouter.ai.evil.test";
		},
		(url: URL) => {
			url.username = "user";
		},
		(url: URL) => {
			url.protocol = "http:";
		},
		(url: URL) => {
			url.port = "8443";
		},
		(url: URL) => {
			url.pathname = "/other";
		},
		(url: URL) => {
			url.searchParams.set("callback_url", "http://192.168.1.2:49123/callback");
		},
		(url: URL) => {
			url.searchParams.set("callback_url", "https://127.0.0.1:49123/callback");
		},
		(url: URL) => {
			url.searchParams.set("callback_url", "http://127.0.0.1:49123/callback");
		},
		(url: URL) => {
			url.searchParams.set("callback_url", `http://127.0.0.1:22/oauth/callback/${randomUUID()}`);
		},
		(url: URL) => {
			url.searchParams.append("callback_url", "http://localhost:49123/other");
		},
		(url: URL) => {
			url.searchParams.delete("code_challenge");
		},
	])("refuses unverified domain/redirect/challenge %#", (mutate) => {
		const request = auth();
		const url = new URL(request.url);
		mutate(url);
		expect(parseLoginCallback({ ...request, url: url.href })).toBeNull();
	});
	it("does not capture arbitrary Codex ports, providers or absent/mismatched state", () => {
		expect(parseLoginCallback(auth("openai-codex", 49123, "localhost"))).toBeNull();
		const request = auth("anthropic", 49123, "localhost");
		const url = new URL(request.url);
		url.searchParams.delete("state");
		expect(parseLoginCallback({ ...request, url: url.href })).toBeNull();
		url.searchParams.set("state", "z".repeat(43));
		expect(parseLoginCallback({ ...request, url: url.href })).toBeNull();
		expect(parseLoginCallback({ ...auth(), providerId: "custom" })).toBeNull();
	});
});

it("is bound before ready, emits the complete callback once, closes the port and never exposes the code in HTML", async () => {
	const request = auth("openrouter", await freePort());
	const { value, delivered } = receiver();
	expect(await value.start(request)).toEqual({ ready: true });
	expect(await value.start(request)).toEqual({ ready: true });
	const callback = `${request.redirect}?code=secret-code`;
	const response = await get(callback);
	expect(response.status).toBe(200);
	expect(response.body).toContain('<html lang="en">');
	expect(response.body).toContain("Return to Percho");
	expect(response.body).toContain("Check Percho for the sign-in result");
	expect(response.body).toContain('<svg viewBox="0 0 1024 1024"');
	expect(response.body).toContain("background: #18181b");
	const style = response.body.match(/<style>([\s\S]*?)<\/style>/)?.[1];
	expect(style).toBeDefined();
	const hash = createHash("sha256")
		.update(style ?? "")
		.digest("base64");
	expect(response.headers["content-security-policy"]).toBe(
		`default-src 'none'; style-src 'sha256-${hash}'; frame-ancestors 'none'`,
	);
	expect(response.body).not.toContain("secret-code");
	expect(response.body).not.toMatch(/signed in|authentication completed/i);
	expect(response.headers["cache-control"]).toBe("no-store");
	expect(delivered).toHaveBeenCalledExactlyOnceWith({ loginId: request.loginId, url: callback });
	expect(await value.start(request)).toEqual({ ready: false });
	await expect(get(callback)).rejects.toThrow();
	await listen(Number(new URL(request.redirect).port));
});

it("rejects wrong path, method, host, duplicate/empty code and absolute-form requests without consuming the flow", async () => {
	const request = auth("openrouter", await freePort());
	const { value, delivered } = receiver();
	await value.start(request);
	const callback = `${request.redirect}?code=secret`;
	for (const [url, options] of [
		[request.redirect, {}],
		[`${request.redirect}?code=`, {}],
		[`${request.redirect}?code=one&code=two`, {}],
		[`${request.redirect}?code=one&error=denied`, {}],
		[callback, { method: "POST" }],
		[callback, { host: "evil.test" }],
		[callback, { path: "/wrong?code=secret" }],
		[callback, { path: callback }],
	] as const)
		expect((await get(url, options)).status).toBe(404);
	expect(delivered).not.toHaveBeenCalled();
	expect((await get(callback)).status).toBe(200);
	expect(delivered).toHaveBeenCalledOnce();
});

it("checks Anthropic state before accepting errors, works over both localhost address families", async () => {
	const request = auth("anthropic", await freePort(), "localhost");
	const { value, delivered } = receiver(undefined, "zh");
	expect(await value.start(request)).toEqual({ ready: true });
	for (const state of ["wrong", "", `${verifier}&state=wrong`]) {
		expect(
			(await get(`${request.redirect}?error=access_denied&state=${state}`, { address: "::1" })).status,
		).toBe(404);
	}
	expect(delivered).not.toHaveBeenCalled();
	const callback = `${request.redirect}?error=access_denied&state=${verifier}`;
	const response = await get(callback);
	expect(response.body).toContain('<html lang="zh-CN">');
	expect(response.body).toContain("已返回 Percho");
	expect(response.body).toContain("请在 Percho 中查看登录结果");
	expect(response.body).not.toMatch(/登录成功|认证成功|access_denied/);
	expect(response.body).not.toContain(verifier);
	expect(delivered).toHaveBeenCalledExactlyOnceWith({ loginId: request.loginId, url: callback });
});

it("falls back when either localhost family is occupied and releases partially bound listeners", async () => {
	const occupied = await listen(0, "::1");
	const port = (occupied.address() as { port: number }).port;
	const { value, delivered } = receiver();
	expect(await value.start(auth("anthropic", port, "localhost"))).toEqual({ ready: false });
	await listen(port);
	expect(delivered).not.toHaveBeenCalled();
});

it("falls back on an occupied port or unsafe URL without capturing another flow", async () => {
	const occupied = await listen();
	const request = auth("openrouter", (occupied.address() as { port: number }).port);
	const { value, delivered } = receiver();
	expect(await value.start(request)).toEqual({ ready: false });
	expect(
		await value.start({
			...request,
			loginId: "other",
			url: "https://example.com/?redirect_uri=http://localhost:1455/auth/callback",
		}),
	).toEqual({ ready: false });
	expect(delivered).not.toHaveBeenCalled();
});

it("cancels a pending bind, ignores another login's cancellation and releases on dispose", async () => {
	const request = auth("openrouter", await freePort());
	const { value, delivered } = receiver();
	const starting = value.start(request);
	await Promise.resolve(); // Enter listen() before cancelling its still-pending bind.
	await value.cancel(request.loginId);
	expect(await starting).toEqual({ ready: false });
	await listen(Number(new URL(request.redirect).port));
	const second = auth("openrouter", await freePort());
	await value.start(second);
	await value.cancel("different-login");
	expect((await get(`${second.redirect}?code=ok`)).status).toBe(200);
	const third = auth("openrouter", await freePort());
	await value.start(third);
	await value.dispose();
	await listen(Number(new URL(third.redirect).port));
	expect(await value.start(auth("openrouter", await freePort()))).toEqual({ ready: false });
	expect(delivered).toHaveBeenCalledOnce();
});

it("destroys browser spare connections and allows immediate same-port reuse after cancellation", async () => {
	const request = auth("openrouter", await freePort());
	const { value, delivered } = receiver();
	await value.start(request);
	const port = Number(new URL(request.redirect).port);
	const socket = connect(port, "127.0.0.1");
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
	const cancelling = value.cancel(request.loginId);
	const second = auth("openrouter", port);
	expect(await value.start(second)).toEqual({ ready: true });
	await cancelling;
	await closed;
	expect(socket.destroyed).toBe(true);
	expect((await get(`${request.redirect}?code=old-flow`)).status).toBe(404);
	expect((await get(`${second.redirect}?code=only-new-flow`)).status).toBe(200);
	expect(delivered).toHaveBeenCalledExactlyOnceWith({
		loginId: second.loginId,
		url: `${second.redirect}?code=only-new-flow`,
	});
});

it("a different flow supersedes old listeners without late delivery", async () => {
	const { value, delivered } = receiver();
	const first = auth("openrouter", await freePort());
	await value.start(first);
	const second = auth("openrouter", await freePort());
	await value.start(second);
	await expect(get(`${first.redirect}?code=late`)).rejects.toThrow();
	await value.cancel(second.loginId);
	await listen(Number(new URL(second.redirect).port));
	expect(delivered).not.toHaveBeenCalled();
});

it("times out a stalled HTTP connection without expiring the SDK-owned login", async () => {
	const request = auth("openrouter", await freePort());
	const { value, delivered } = receiver(20);
	await value.start(request);
	const socket = connect(Number(new URL(request.redirect).port), "127.0.0.1");
	await new Promise<void>((resolve, reject) => {
		socket.once("error", reject);
		socket.once("close", () => resolve());
	});
	expect(socket.destroyed).toBe(true);
	expect((await get(`${request.redirect}?code=still-valid`)).status).toBe(200);
	expect(delivered).toHaveBeenCalledOnce();
});

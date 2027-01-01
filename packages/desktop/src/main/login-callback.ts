import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Socket } from "node:net";
import type { ChannelTable, SubscriptionPayload } from "@percho/shared";

export type LoginCallbackRequest = ChannelTable["startLoginCallback"]["args"];
export type LoginCallbackPayload = SubscriptionPayload<"loginCallback:received">;
type Target = { redirect: URL; state: string | null };
const PKCE = /^[A-Za-z0-9_-]{43}$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

const CALLBACK_STYLE = `
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #18181b; color: #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; text-align: center; }
main { max-width: 440px; }
svg { width: 88px; height: 88px; }
h1 { margin: 24px 0 12px; font-size: 24px; font-weight: 600; }
p { margin: 0; color: #a1a1aa; font-size: 15px; line-height: 1.6; }
`;
const CALLBACK_STYLE_HASH = createHash("sha256").update(CALLBACK_STYLE).digest("base64");

export function callbackPage(language: "zh" | "en"): string {
	const title = language === "zh" ? "已返回 Percho" : "Return to Percho";
	const description =
		language === "zh"
			? "请在 Percho 中查看登录结果。现在可以关闭此页面。"
			: "Check Percho for the sign-in result. You can close this page now.";
	return `<!doctype html><html lang="${language === "zh" ? "zh-CN" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Percho</title><style>${CALLBACK_STYLE}</style></head><body><main>
<svg viewBox="0 0 1024 1024" aria-label="Percho" role="img"><rect x="64" y="64" width="896" height="896" rx="220" fill="#fff"/><g fill="none" stroke="#b9bac1" stroke-width="5" stroke-dasharray="10 12" stroke-linecap="round" stroke-linejoin="round"><path d="M512 503.835L285.726 634.474M512 503.835L738.274 634.474M512 258.886L512 503.835"/></g><g fill="none" stroke="#73737b" stroke-width="16" stroke-linecap="round" stroke-linejoin="round"><path d="M512 258.886L285.726 634.474L512 765.114M512 258.886L738.274 634.474L512 765.114"/><path d="M512 258.886L512 765.114"/></g></svg>
<h1>${title}</h1><p>${description}</p></main></body></html>`;
}

function uniqueParams(params: URLSearchParams): boolean {
	return new Set(params.keys()).size === [...params.keys()].length;
}

/** Callbacks supported by Percho's loopback listener. Unknown flows must use manual input.
 * OpenRouter uses callback_url, no state, and a random UUID path as its challenge.
 * PKCE alone is NOT a callback correlation token; never accept a fixed path without state.
 */
export function parseLoginCallback(request: LoginCallbackRequest): Target | null {
	try {
		if (typeof request.url !== "string" || request.url.length > 8192) return null;
		const auth = new URL(request.url);
		if (auth.protocol !== "https:" || auth.username || auth.password || auth.port || auth.hash) return null;
		const params = auth.searchParams;
		if (
			!uniqueParams(params) ||
			params.get("code_challenge_method") !== "S256" ||
			!PKCE.test(params.get("code_challenge") ?? "")
		)
			return null;
		let callback: string | null;
		const state = params.get("state");
		switch (request.providerId) {
			case "openrouter":
				if (auth.origin !== "https://openrouter.ai" || auth.pathname !== "/auth" || state !== null)
					return null;
				callback = params.get("callback_url");
				break;
			case "anthropic":
				if (
					auth.origin !== "https://claude.ai" ||
					auth.pathname !== "/oauth/authorize" ||
					params.get("client_id") !== "9d1c250a-e61b-44d9-88ed-5944d1962f5e" ||
					!PKCE.test(state ?? "") ||
					createHash("sha256")
						.update(state ?? "")
						.digest("base64url") !== params.get("code_challenge")
				)
					return null;
				callback = params.get("redirect_uri");
				break;
			case "openai-codex":
				if (
					auth.origin !== "https://auth.openai.com" ||
					auth.pathname !== "/oauth/authorize" ||
					params.get("client_id") !== "app_EMoamEEZ73f0CkXaXp7hrann" ||
					!/^[0-9a-f]{32}$/.test(state ?? "")
				)
					return null;
				callback = params.get("redirect_uri");
				if (callback !== "http://localhost:1455/auth/callback") return null;
				break;
			case "openai":
				if (
					auth.origin !== "https://auth.openai.com" ||
					auth.pathname !== "/api/accounts/authorize" ||
					params.get("client_id") !== "dynamic_agent_client" ||
					params.get("resource") !== "https://api.openai.com/v1" ||
					!PKCE.test(state ?? "") ||
					!PKCE.test(params.get("nonce") ?? "") ||
					!new RegExp(`^urn:uuid:${UUID}$`, "i").test(params.get("ext_agent_host_id") ?? "")
				)
					return null;
				callback = params.get("redirect_uri");
				if (callback !== "http://127.0.0.1:1455/auth/callback") return null;
				break;
			default:
				return null;
		}
		if (!callback || (request.providerId !== "openrouter" && params.get("response_type") !== "code"))
			return null;
		const redirect = new URL(callback);
		if (
			redirect.protocol !== "http:" ||
			!["localhost", "127.0.0.1"].includes(redirect.hostname) ||
			redirect.username ||
			redirect.password ||
			redirect.search ||
			redirect.hash ||
			!redirect.port ||
			Number(redirect.port) < 1024
		)
			return null;
		if (
			request.providerId === "anthropic" &&
			(redirect.hostname !== "localhost" || redirect.pathname !== "/callback")
		)
			return null;
		if (
			request.providerId === "openrouter" &&
			!new RegExp(`^/oauth/callback/${UUID}$`, "i").test(redirect.pathname)
		)
			return null;
		return { redirect, state };
	} catch {
		// Do not expose URL parsing errors: they can contain authorization material.
		return null;
	}
}

type Listener = { server: Server; bound: Promise<void>; sockets: Set<Socket> };
type Flow = {
	request: LoginCallbackRequest;
	target: Target;
	active: boolean;
	listening: boolean;
	listeners: Listener[];
	ready: Promise<{ ready: boolean }>;
	closing?: Promise<void>;
};

/** One window/document owns one flow. No SDK, credentials, persistence or logging. */
export class LoginCallbackReceiver {
	private flow?: Flow;
	// Keep only a non-sensitive identifier to prevent rearming a consumed/cancelled flow.
	private lastLoginId?: string;
	private disposed = false;
	private closing: Promise<void> = Promise.resolve();
	constructor(
		private readonly deliver: (payload: LoginCallbackPayload) => void,
		private readonly language: () => "zh" | "en",
		private readonly requestTimeoutMs = 10_000,
	) {}

	start(request: LoginCallbackRequest): Promise<{ ready: boolean }> {
		if (this.disposed) return Promise.resolve({ ready: false });
		const previous = this.flow;
		if (this.lastLoginId === request.loginId) {
			return previous?.active &&
				previous.request.url === request.url &&
				previous.request.providerId === request.providerId
				? previous.ready
				: Promise.resolve({ ready: false });
		}
		this.lastLoginId = request.loginId;
		const target = parseLoginCallback(request);
		const closing = previous ? this.stop(previous) : this.closing;
		if (!target) return closing.then(() => ({ ready: false }));
		const flow: Flow = {
			request,
			target,
			active: true,
			listening: false,
			listeners: [],
			ready: Promise.resolve({ ready: false }),
		};
		this.flow = flow;
		flow.ready = closing.then(() => this.bind(flow));
		return flow.ready;
	}

	async cancel(loginId: string): Promise<void> {
		if (this.flow?.request.loginId === loginId) await this.stop(this.flow);
		if (this.lastLoginId === loginId) await this.closing;
	}
	async dispose(): Promise<void> {
		this.disposed = true;
		if (this.flow) await this.stop(this.flow);
		await this.closing;
	}

	private async bind(flow: Flow): Promise<{ ready: boolean }> {
		const hosts = flow.target.redirect.hostname === "localhost" ? ["127.0.0.1", "::1"] : ["127.0.0.1"];
		try {
			for (const host of hosts) {
				if (!flow.active) return { ready: false };
				const server = createServer({ maxHeaderSize: 16384 }, (request, response) => {
					const url = this.callback(flow, request);
					const accepted = flow.active && flow.listening && url !== null;
					response.writeHead(accepted ? 200 : 404, {
						"content-type": "text/html; charset=utf-8",
						"cache-control": "no-store",
						"referrer-policy": "no-referrer",
						"content-security-policy": `default-src 'none'; style-src 'sha256-${CALLBACK_STYLE_HASH}'; frame-ancestors 'none'`,
						"x-content-type-options": "nosniff",
						connection: "close",
					});
					response.end(accepted ? callbackPage(this.language()) : "Not found");
					if (accepted) {
						void this.stop(flow, request.socket);
						this.deliver({ loginId: flow.request.loginId, url });
					}
				});
				server.requestTimeout = this.requestTimeoutMs;
				server.headersTimeout = this.requestTimeoutMs;
				server.setTimeout(this.requestTimeoutMs, (socket) => socket.destroy());
				const sockets = new Set<Socket>();
				server.on("connection", (socket) => {
					if (!flow.active) {
						socket.destroy();
						return;
					}
					sockets.add(socket);
					socket.once("close", () => sockets.delete(socket));
				});
				const bound = new Promise<void>((resolve, reject) => {
					server.once("error", reject);
					server.listen(
						{ host, port: Number(flow.target.redirect.port), ipv6Only: true, exclusive: true },
						() => {
							server.off("error", reject);
							resolve();
						},
					);
				});
				flow.listeners.push({ server, bound, sockets });
				server.on("error", () => {
					void this.stop(flow);
				});
				await bound;
			}
			if (!flow.active) return { ready: false };
			// The SDK owns the login deadline; its result/cancel event closes this receiver.
			// Expiring this listener independently would silently lose a still-valid browser callback.
			flow.listening = true;
			return { ready: true };
		} catch {
			await this.stop(flow);
			return { ready: false };
		}
	}

	private callback(flow: Flow, request: IncomingMessage): string | null {
		const raw = request.url ?? "";
		if (
			request.method !== "GET" ||
			!raw.startsWith("/") ||
			raw.startsWith("//") ||
			raw.length > 16384 ||
			request.headers.host !== flow.target.redirect.host
		)
			return null;
		try {
			const url = new URL(raw, flow.target.redirect.origin);
			const params = url.searchParams;
			if (
				url.origin !== flow.target.redirect.origin ||
				url.pathname !== flow.target.redirect.pathname ||
				url.hash ||
				!uniqueParams(params) ||
				(flow.target.state !== null && params.get("state") !== flow.target.state)
			)
				return null;
			const code = params.get("code"),
				error = params.get("error");
			if ((!code && !error) || (params.has("code") && params.has("error"))) return null;
			return flow.target.redirect.origin + raw;
		} catch {
			return null;
		}
	}

	private stop(flow: Flow, preserve?: Socket): Promise<void> {
		flow.active = false;
		if (this.flow === flow) this.flow = undefined;
		if (flow.closing) return flow.closing;
		flow.closing = Promise.all(
			flow.listeners.map(async ({ server, bound, sockets }) => {
				await bound.catch(() => undefined);
				await new Promise<void>((resolve) => {
					server.close(() => resolve());
					for (const socket of sockets) if (socket !== preserve) socket.destroy();
				});
			}),
		).then(() => undefined);
		this.closing = Promise.all([this.closing, flow.closing]).then(() => undefined);
		return flow.closing;
	}
}

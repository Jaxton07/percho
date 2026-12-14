import { lookup } from "node:dns/promises";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { isIP } from "node:net";
import { environmentEntityRef, environmentKey, type WebPreview } from "@percho/shared";
import ipaddr from "ipaddr.js";
import { type DefaultTreeAdapterMap, parse } from "parse5";

async function addresses(host: string) {
	return (await lookup(host, { all: true })).map((row) => row.address);
}
// Keep the URL host for TLS and Host, but connect only to the checked address.
function fetchPinned(url: URL, address: string, signal: AbortSignal, max: number) {
	return new Promise<Response>((resolve, reject) => {
		const send = url.protocol === "https:" ? https : http;
		const req = send(
			url,
			{
				agent: false,
				signal,
				family: isIP(address),
				lookup: (_host, _opts, done) => done(null, address, isIP(address)),
				headers: { "accept-encoding": "identity" },
			},
			(res) => {
				const status = res.statusCode ?? 500;
				if (status !== 200) {
					res.destroy();
					resolve(new Response(null, { status, headers: { location: res.headers.location ?? "" } }));
					return;
				}
				const buffers: Buffer[] = [];
				let size = 0;
				res.on("error", reject);
				res.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > max) {
						res.destroy(Error("Too large"));
						return;
					}
					buffers.push(chunk);
				});
				res.on("end", () =>
					resolve(
						new Response(Buffer.concat(buffers), {
							headers: { "content-type": res.headers["content-type"] ?? "" },
						}),
					),
				);
			},
		);
		req.on("error", reject);
		req.end();
	});
}
function metadata(html: string) {
	const values = new Map<string, string>();
	const nodes: DefaultTreeAdapterMap["node"][] = [parse(html)];
	while (nodes.length) {
		const node = nodes.pop();
		if (!node || !("childNodes" in node)) continue;
		if (node.nodeName === "title") {
			const text = node.childNodes[0];
			if (text && "value" in text) values.set("title", text.value);
		}
		if (node.nodeName === "meta" && "attrs" in node) {
			const attrs = new Map(node.attrs.map((attr) => [attr.name, attr.value]));
			const name = attrs.get("property") ?? attrs.get("name");
			if (name && attrs.get("content")) values.set(name.toLowerCase(), attrs.get("content") ?? "");
		}
		for (const child of node.childNodes) nodes.push(child);
	}
	return {
		title: (values.get("og:title") || values.get("title"))?.trim().slice(0, 160),
		description: (values.get("og:description") || values.get("description"))?.trim().slice(0, 360),
		cover: values.get("og:image"),
	};
}
export class WebPreviews {
	private cache = new Map<string, { value: WebPreview; expires: number }>();
	private pending = new Map<string, Promise<WebPreview>>();
	constructor(
		private resolve = addresses,
		private get = fetchPinned,
	) {}
	private async fetch(url: URL, signal: AbortSignal, max: number) {
		for (let i = 0; i <= 3; i++) {
			if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port)
				throw Error("Invalid target");
			const host = url.hostname.replace(/^\[|\]$/g, "");
			const ips = isIP(host) ? [host] : await this.resolve(host);
			if (!ips[0] || ips.some((ip) => ipaddr.process(ip).range() !== "unicast")) throw Error("Not public");
			signal.throwIfAborted();
			const response = await this.get(url, ips[0], signal, max);
			if (response.status === 200) return { response, url };
			const next = response.headers.get("location");
			if (!next || ![301, 302, 303, 307, 308].includes(response.status)) throw Error("Unavailable");
			url = new URL(next, url);
		}
		throw Error("Too many redirects");
	}
	private async load(url: URL) {
		const signal = AbortSignal.timeout(8000);
		const page = await this.fetch(url, signal, 768 * 1024);
		if (!/^text\/html\b/i.test(page.response.headers.get("content-type") ?? "")) throw Error("Not HTML");
		const { title, description, cover } = metadata(await page.response.text());
		const value: WebPreview = { title, description };
		if (cover) {
			try {
				const { response } = await this.fetch(new URL(cover, page.url), signal, 512 * 1024);
				const type = response.headers.get("content-type")?.split(";")[0];
				if (type && /^image\/(png|jpeg|webp)$/.test(type))
					value.image = `data:${type};base64,${Buffer.from(await response.arrayBuffer()).toString("base64")}`;
			} catch {
				/* A rejected or unavailable cover must not hide usable text. */
			}
		}
		if (!title && !description && !value.image) throw Error("No preview");
		return value;
	}
	async preview({ sessionId, url, load }: { sessionId: string; url: string; load: boolean }) {
		const key = JSON.stringify([environmentKey(environmentEntityRef(sessionId).environment), url]);
		const cached = this.cache.get(key);
		if (cached && cached.expires > Date.now()) return cached.value;
		if (load !== true) return null;
		const existing = this.pending.get(key);
		if (existing) return existing;
		if (this.pending.size >= 4 || typeof url !== "string" || url.length > 8192)
			throw Error("Preview unavailable");
		const task = this.load(new URL(url));
		this.pending.set(key, task);
		try {
			const value = await task;
			if (this.cache.size >= 48) this.cache.delete(this.cache.keys().next().value ?? "");
			this.cache.set(key, { value, expires: Date.now() + 30 * 60000 });
			return value;
		} finally {
			this.pending.delete(key);
		}
	}
}

import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { mediaBytes, type PiBackend } from "@percho/backend";
import {
	CHANNEL_TABLE,
	environmentEntityRef,
	environmentInvocation,
	type MediaInfo,
	type MediaTicket,
} from "@percho/shared";
import { app, dialog, type IpcMainInvokeEvent, protocol, session } from "electron";
import { environmentRouter } from "./environment-router";
import { mediaResponse } from "./media";
import { RemoteMediaCache, type Transfer } from "./remote-media";

type Resource = {
	owner: number;
	sessionId: string;
	target: string;
	info: MediaInfo;
	selected: boolean;
	remote: boolean;
	key: string;
	transfer?: Transfer;
	failed?: boolean;
};
const resources = new Map<string, Resource>();
let cache: RemoteMediaCache;
function release(url: string, r: Resource) {
	if (!resources.delete(url)) return;
	if (r.transfer) cache.release(r.key);
}
export function forgetMedia(sessionId: string) {
	for (const [url, r] of resources) if (r.sessionId === sessionId) release(url, r);
	cache?.purge(`${sessionId}\0`);
}
function ticket(url: string, r: Resource): MediaTicket {
	return {
		...r.info,
		url,
		ready: !r.remote || !!r.transfer?.complete,
		received: r.transfer?.received ?? 0,
		failed: r.failed,
	};
}
async function remoteRead(sessionId: string, target: string, version?: string, offset?: number) {
	const ref = environmentEntityRef(sessionId);
	const result = (await environmentRouter.invoke(
		CHANNEL_TABLE.readSessionMedia.channel,
		environmentInvocation(ref.environment, { sessionId: ref.id, target, version, offset }),
	)) as MediaInfo & { data?: string };
	if (
		!result ||
		!Number.isSafeInteger(result.size) ||
		result.size < 1 ||
		!result.version ||
		!/^((audio|video|image)\/[a-z0-9.+-]+)$/.test(result.mime) ||
		(version && result.version !== version)
	)
		throw Error("Invalid media");
	return result;
}
function owner(event?: IpcMainInvokeEvent) {
	if (!event || event.senderFrame !== event.sender.mainFrame) throw Error("Denied");
	return event.sender.id;
}
export function mediaHandlers(backend: PiBackend) {
	return {
		async prepareMedia(
			{ sessionId, target, choose }: { sessionId: string; target: string; choose?: boolean },
			event?: IpcMainInvokeEvent,
		) {
			const webId = owner(event);
			const { environment, id } = environmentEntityRef(sessionId);
			const remote = environment.kind === "ssh";
			if (choose) {
				if (remote) throw Error("Denied");
				const { filePaths } = await dialog.showOpenDialog({ properties: ["openFile"] });
				if (!filePaths[0]) return null;
				target = filePaths[0];
			}
			const cwd = remote ? null : backend.mediaDirectory(id, choose);
			const { size, mime, version } = remote
				? await remoteRead(sessionId, target)
				: (await mediaBytes(choose ? null : cwd, { target })).info;
			if (!event || event.sender.isDestroyed()) return null;
			const url = `percho-media://resource/${randomUUID()}`;
			const r = {
				owner: webId,
				sessionId,
				target,
				info: { size, mime, version },
				remote,
				selected: !!choose,
				key: `${sessionId}\0${version}`,
			};
			resources.set(url, r);
			return ticket(url, r);
		},
		async mediaAction({ url, action }: { url: string; action: string }, event?: IpcMainInvokeEvent) {
			const r = resources.get(url);
			if (!r || r.owner !== owner(event)) return null;
			if (action === "release") {
				release(url, r);
				return null;
			}
			const { sessionId, target, info } = r;
			if (action === "load" && r.remote && !r.transfer) {
				await remoteRead(sessionId, target, info.version);
				if (!resources.has(url) || r.transfer) return ticket(url, r);
				r.transfer = cache.acquire(r.key, info.size, async (offset) => {
					const part = await remoteRead(sessionId, target, info.version, offset);
					return Buffer.from(part.data ?? "", "base64");
				});
				r.transfer.done.catch(() => {
					r.failed = true;
					r.transfer = undefined;
				});
			}
			if (action === "save") {
				if (!ticket(url, r).ready) throw Error("Not ready");
				const result = await dialog.showSaveDialog({ defaultPath: basename(target) });
				if (!result.filePath || result.canceled) return null;
				const part = `${result.filePath}.${randomUUID()}.part`;
				const file = await open(part, "wx", 0o600);
				try {
					try {
						for (let pos = 0; pos < info.size; ) {
							const bytes = await read(backend, url, r, pos, Math.min(info.size - 1, pos + 512 * 1024 - 1));
							if (!bytes.length) throw Error("Truncated");
							await file.writeFile(bytes);
							pos += bytes.length;
						}
					} finally {
						await file.close();
					}
					await rename(part, result.filePath);
				} finally {
					await rm(part, { force: true });
				}
			}
			return ticket(url, r);
		},
	};
}
async function read(backend: PiBackend, url: string, r: Resource, start: number, end: number) {
	if (!resources.has(url)) throw Error("Expired");
	const length = end - start + 1;
	if (r.remote) {
		if (!r.transfer?.complete) throw Error("Not ready");
		const file = await open(r.transfer.path, "r");
		try {
			const buf = Buffer.alloc(length);
			const { bytesRead } = await file.read(buf, 0, length, start);
			return buf.subarray(0, bytesRead);
		} finally {
			await file.close();
		}
	}
	const cwd = backend.mediaDirectory(environmentEntityRef(r.sessionId).id, r.selected);
	const { bytes } = await mediaBytes(
		r.selected ? null : cwd,
		{ target: r.target, version: r.info.version, offset: start },
		length,
	);
	if (!bytes) throw Error("Unavailable");
	return bytes;
}
export function registerMediaProtocol(getBackend: () => PiBackend) {
	const root = join(app.getPath("userData"), "chat-media-cache");
	cache = new RemoteMediaCache(root);
	app.on("web-contents-created", (_, sender) => {
		const id = sender.id;
		const clean = () => {
			for (const [url, r] of resources) if (r.owner === id) release(url, r);
		};
		sender.on("destroyed", clean);
		sender.on("render-process-gone", clean);
		sender.on("did-navigate", clean);
	});
	session.defaultSession.webRequest.onBeforeRequest({ urls: ["percho-media://*/*"] }, (details, callback) => {
		const resource = resources.get(details.url);
		callback({ cancel: !resource || resource.owner !== details.webContentsId });
	});
	protocol.handle("percho-media", async (request) => {
		const r = resources.get(request.url);
		if (!r || !["GET", "HEAD"].includes(request.method) || !ticket(request.url, r).ready)
			return new Response(null, { status: 404 });
		try {
			if (r.remote) await remoteRead(r.sessionId, r.target, r.info.version);
			return mediaResponse(request, r.info, (start, end) => read(getBackend(), request.url, r, start, end));
		} catch {
			return new Response(null, { status: 410 });
		}
	});
}

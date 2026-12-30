import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { mediaBytes, type PiBackend, resolvePathTarget } from "@percho/backend";
import {
	CHANNEL_TABLE,
	environmentEntityRef,
	environmentInvocation,
	type MediaChunk,
	type MediaInfo,
	type MediaProblem,
	type MediaTicket,
	mediaType,
} from "@percho/shared";
import { app, dialog, type IpcMainInvokeEvent, protocol, session, shell } from "electron";
import { environmentRouter } from "./environment-router";
import { mediaResponse } from "./media";
import { RemoteMediaCache } from "./remote-media";

type Resource = {
	owner: number;
	sessionId: string;
	target: string;
	info: MediaInfo;
	selected: boolean;
	remote: boolean;
	key: string;
	asset?: string;
	thumbnail?: string;
};
const resources = new Map<string, Resource>();
const cache = new RemoteMediaCache();
export function forgetMedia(sessionId: string) {
	for (const [url, r] of resources) if (r.sessionId === sessionId) resources.delete(url);
	cache.purge(`${sessionId}\0`);
}
function displayName(target: string) {
	const name = target.split(/[\\/]/).pop() || "media";
	try {
		return basename(decodeURIComponent(name)).replace(/[\\/]/g, "_");
	} catch {
		return name;
	}
}
function ticket(url: string, r: Resource): MediaTicket {
	return {
		...r.info,
		name: r.selected ? basename(r.target) : displayName(r.target),
		url,
		...(r.thumbnail ? { thumbnail: r.thumbnail } : {}),
	};
}
async function remoteRead(
	{ sessionId, target, asset }: Pick<Resource, "sessionId" | "target" | "asset">,
	version?: string,
	offset?: number,
) {
	const thumbnail = version === undefined && mediaType(target)?.startsWith("image/");
	const ref = environmentEntityRef(sessionId);
	const result = (await environmentRouter.invoke(
		CHANNEL_TABLE.readSessionMedia.channel,
		environmentInvocation(ref.environment, {
			sessionId: ref.id,
			target,
			version,
			offset,
			...(asset ? { asset } : {}),
			...(thumbnail ? { thumbnail } : {}),
		}),
	)) as MediaChunk;
	if (
		!result ||
		(result.thumbnail !== undefined &&
			(!thumbnail ||
				typeof result.thumbnail !== "string" ||
				result.thumbnail.length > 262180 ||
				!/^data:image\/(png|jpeg|gif|webp|bmp);base64,[A-Za-z0-9+/]+=*$/.test(result.thumbnail))) ||
		!Number.isSafeInteger(result.size) ||
		result.size < 1 ||
		typeof result.version !== "string" ||
		!/^[a-f0-9]{64}$/.test(result.version) ||
		typeof result.mime !== "string" ||
		result.mime !== mediaType(target) ||
		(offset === undefined
			? result.data !== undefined
			: typeof result.data !== "string" ||
				result.data.length > 699052 ||
				!result.data.length ||
				offset >= result.size) ||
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
			{
				sessionId,
				target,
				choose,
				asset,
			}: { sessionId: string; target: string; choose?: boolean; asset?: string },
			event?: IpcMainInvokeEvent,
		) {
			try {
				const webId = owner(event);
				if (typeof sessionId !== "string" || !sessionId || typeof target !== "string" || !mediaType(target))
					throw Error("Unsupported");
				const { environment, id } = environmentEntityRef(sessionId);
				const remote = environment.kind === "ssh";
				if (
					asset !== undefined &&
					(choose ||
						typeof asset !== "string" ||
						!/^[a-f0-9]{64}$/.test(asset) ||
						(!mediaType(target)?.startsWith("image/") &&
							(remote || (!mediaType(target)?.startsWith("audio/") && mediaType(target) !== "video/webm"))))
				)
					throw Error("Denied");
				if (choose) {
					if (remote) throw Error("Denied");
					const { filePaths } = await dialog.showOpenDialog({ properties: ["openFile"] });
					if (!filePaths[0]) return null;
					if (mediaType(target)?.split("/")[0] !== mediaType(filePaths[0])?.split("/")[0])
						throw Error("Unsupported");
					target = filePaths[0];
				}
				const info: MediaChunk = remote
					? await remoteRead({ sessionId, target, asset })
					: asset
						? await backend.readSessionMedia(id, {
								target,
								asset,
								thumbnail: mediaType(target) !== "image/gif",
							})
						: (await mediaBytes(choose ? null : backend.mediaDirectory(id), { target })).info;
				const { size, mime, version, thumbnail } = info;
				if (!event || event.sender.isDestroyed()) return null;
				const url = `percho-media://resource/${randomUUID()}`;
				const r = {
					owner: webId,
					sessionId,
					target,
					info: { size, mime, version },
					asset,
					thumbnail,
					remote,
					selected: !!choose,
					key: `${sessionId}\0${version}`,
				};
				resources.set(url, r);
				return ticket(url, r);
			} catch (error) {
				const message = error instanceof Error ? error.message : "";
				const code = (error as NodeJS.ErrnoException)?.code;
				const problem: MediaProblem =
					code === "ENOENT" || /^(?:Error: )?ENOENT:/.test(message)
						? "missing"
						: code === "EACCES" || code === "EPERM" || message === "Denied"
							? "denied"
							: message === "Unsupported"
								? "unsupported"
								: "failed";
				return { problem };
			}
		},
		async mediaAction({ url, action }: { url: string; action: string }, event?: IpcMainInvokeEvent) {
			const r = resources.get(url);
			if (!r || r.owner !== owner(event)) return null;
			if (action === "release") {
				resources.delete(url);
				return null;
			}
			const { sessionId, target, info } = r;
			if ((action === "open" || action === "reveal") && !r.remote && !r.asset) {
				const cwd = backend.mediaDirectory(environmentEntityRef(sessionId).id, r.selected);
				await mediaBytes(r.selected ? null : cwd, { target, version: info.version });
				const path = r.selected ? target : resolvePathTarget(target, cwd);
				if (action === "reveal") shell.showItemInFolder(path);
				else if (await shell.openPath(path)) throw Error("Unavailable");
			}
			if (action === "save") {
				if (r.asset && !r.remote) backend.mediaDirectory(environmentEntityRef(sessionId).id);
				if (r.remote) await remoteRead(r, info.version);
				const result = await dialog.showSaveDialog({ defaultPath: ticket(url, r).name });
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
					if (r.remote) await remoteRead(r, info.version);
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
	if (r.remote || r.asset) {
		const result = await cache.read(r.key, r.info.size, start, end, async (offset) => {
			const part = r.remote
				? await remoteRead(r, r.info.version, offset)
				: await backend.readSessionMedia(environmentEntityRef(r.sessionId).id, {
						target: r.target,
						asset: r.asset,
						version: r.info.version,
						offset,
					});
			if (
				!part.data ||
				part.size !== r.info.size ||
				part.mime !== r.info.mime ||
				part.version !== r.info.version
			)
				throw Error("Invalid transfer");
			const bytes = Buffer.from(part.data, "base64");
			if (bytes.toString("base64") !== part.data) throw Error("Invalid media chunk");
			return bytes;
		});
		if (!resources.has(url)) throw Error("Expired");
		return result;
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
	// A crashed process may leave unindexed private files. Never touch user-saved copies.
	try {
		if (lstatSync(root).isDirectory())
			for (const entry of readdirSync(root, { withFileTypes: true }))
				if (entry.isFile() && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(entry.name))
					unlinkSync(join(root, entry.name));
	} catch {
		/* The cache may not exist yet. */
	}

	app.on("will-quit", () => cache.purge(""));
	app.on("web-contents-created", (_, sender) => {
		const id = sender.id;
		const clean = () => {
			for (const [url, r] of resources) if (r.owner === id) resources.delete(url);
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
		if (!r || !["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 404 });
		try {
			if (r.remote) await remoteRead(r, r.info.version);
			else if (r.asset) getBackend().mediaDirectory(environmentEntityRef(r.sessionId).id);
			return mediaResponse(request, r.info, (start, end) => read(getBackend(), request.url, r, start, end));
		} catch {
			return new Response(null, { status: 410 });
		}
	});
}

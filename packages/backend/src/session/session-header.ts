import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import type { SessionMeta } from "@percho/shared";
// @ts-expect-error Node requires the extension for source workers.
import { catalogFingerprint } from "./catalog-summary.ts";

/** Synchronous append boundaries must check the real source without loading or migrating its history. */
export function readSessionIdentitySync(path: string) {
	const file = openSync(path, "r");
	try {
		const before = fstatSync(file, { bigint: true });
		const buffer = Buffer.alloc(64 * 1024);
		let length = 0,
			end = -1;
		while (length < buffer.length && end < 0) {
			const count = readSync(file, buffer, length, Math.min(4096, buffer.length - length), length);
			if (!count) break;
			length += count;
			end = buffer.subarray(0, length).indexOf(10);
		}
		if (end < 0) throw new Error("Session source header is incomplete");
		const header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, end)));
		if (header?.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string")
			throw new Error("Session source header is invalid");
		const after = fstatSync(file, { bigint: true }),
			current = statSync(path, { bigint: true });
		if (
			before.size !== after.size ||
			before.mtimeNs !== after.mtimeNs ||
			after.dev !== current.dev ||
			after.ino !== current.ino
		)
			throw new Error("Session source changed during identity check");
		return { sessionId: header.id as string, cwd: header.cwd as string, dev: after.dev, ino: after.ino };
	} finally {
		closeSync(file);
	}
}

export function readSessionHeader(path: string, onRead?: (bytes: number) => void) {
	return readHeader(path, onRead, false);
}

// Navigation can identify a live child even if it appends after the first read. It never indexes it.
export function readAppendableSessionHeader(path: string, onRead?: (bytes: number) => void) {
	return readHeader(path, onRead, true);
}

async function readHeader(
	path: string,
	onRead: ((bytes: number) => void) | undefined,
	allowAppend: boolean,
): Promise<
	| {
			status: "valid";
			meta: Omit<SessionMeta, "messageCount"> & { messageCount?: number };
			fingerprint: string;
	  }
	| { status: "unknown" | "ambiguous"; reason: string }
> {
	let file: Awaited<ReturnType<typeof open>> | undefined;
	try {
		file = await open(path, "r");
		const before = await file.stat();
		const buffer = Buffer.alloc(64 * 1024);
		let length = 0;
		let end = -1;
		while (length < buffer.length && end < 0) {
			const { bytesRead } = await file.read(buffer, length, Math.min(4096, buffer.length - length), length);
			onRead?.(bytesRead);
			if (!bytesRead) break;
			end = buffer.indexOf(10, length);
			length += bytesRead;
		}
		const fingerprint = catalogFingerprint(before);
		const after = await file.stat();
		const current = await stat(path);
		if (fingerprint !== catalogFingerprint(after) || fingerprint !== catalogFingerprint(current)) {
			const changed = { status: "unknown", reason: "changed during header read" } as const;
			if (
				!allowAppend ||
				end < 0 ||
				after.size < before.size ||
				current.size < after.size ||
				current.size === before.size ||
				current.dev !== before.dev ||
				current.ino !== before.ino
			)
				return changed;
			const prefix = Buffer.alloc(end + 1);
			const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
			onRead?.(bytesRead);
			const latest = await stat(path);
			if (
				bytesRead !== prefix.length ||
				!prefix.equals(buffer.subarray(0, prefix.length)) ||
				latest.size < current.size ||
				latest.dev !== before.dev ||
				latest.ino !== before.ino
			)
				return changed;
		}
		if (end < 0 && length < before.size)
			return { status: "ambiguous", reason: "session header exceeds limit" };
		let header: unknown;
		try {
			header = JSON.parse(buffer.subarray(0, end < 0 ? length : end).toString("utf8"));
		} catch {
			return { status: "ambiguous", reason: "invalid session header" };
		}
		if (!header || typeof header !== "object" || Array.isArray(header))
			return { status: "ambiguous", reason: "invalid session header" };
		const h = header as Record<string, unknown>;
		const createdAt = typeof h.timestamp === "string" ? new Date(h.timestamp).getTime() : NaN;
		if (h.type !== "session" || typeof h.id !== "string" || !h.id || !Number.isFinite(createdAt))
			return { status: "ambiguous", reason: "invalid session header" };
		if (typeof h.cwd !== "string" || !h.cwd.trim()) return { status: "ambiguous", reason: "Missing cwd" };
		return {
			status: "valid",
			fingerprint,
			meta: { sessionId: h.id, sessionFile: path, cwd: h.cwd, active: false, createdAt },
		};
	} catch (error) {
		return {
			status: "unknown",
			reason: error instanceof Error ? ("code" in error ? String(error.code) : error.message) : String(error),
		};
	} finally {
		await file?.close();
	}
}

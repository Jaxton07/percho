import { join, resolve } from "node:path";
import type { ChannelWakePause, PermissionMode } from "@percho/shared";
import { JsonStore } from "../json-store";

type RecordValue = { file?: string; permissionMode: PermissionMode; pause?: ChannelWakePause | null };
type State = { version: 1; sessions: Record<string, RecordValue> };

function validPause(value: unknown): value is ChannelWakePause {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const pause = value as Record<string, unknown>;
	return (
		(pause.reason === "stopped" ||
			pause.reason === "protection" ||
			pause.reason === "failed" ||
			pause.reason === "unavailable") &&
		typeof pause.timestamp === "number" &&
		Number.isFinite(pause.timestamp) &&
		pause.timestamp >= 0 &&
		(pause.message === undefined || typeof pause.message === "string")
	);
}

function parse(raw: string): State {
	const state: unknown = JSON.parse(raw);
	if (!state || typeof state !== "object" || Array.isArray(state))
		throw new Error("Invalid session controls");
	const value = state as Record<string, unknown>;
	if (
		value.version !== 1 ||
		!value.sessions ||
		typeof value.sessions !== "object" ||
		Array.isArray(value.sessions)
	)
		throw new Error("Invalid session controls");
	for (const item of Object.values(value.sessions)) {
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid session control");
		const record = item as Record<string, unknown>;
		if (
			(record.file !== undefined && (typeof record.file !== "string" || !record.file)) ||
			(record.permissionMode !== "default" && record.permissionMode !== "fullAccess") ||
			(record.pause !== undefined && record.pause !== null && !validPause(record.pause)) ||
			(record.file === undefined &&
				(record.permissionMode !== "default" ||
					!validPause(record.pause) ||
					record.pause.reason !== "unavailable"))
		)
			throw new Error("Invalid session control");
	}
	return state as State;
}

function entryFor(state: State, id: string, file?: string): RecordValue | undefined {
	const entry = Object.hasOwn(state.sessions, id) ? state.sessions[id] : undefined;
	if (file !== undefined && !file) throw new Error("Invalid session control file");
	if (entry?.file && file !== undefined && entry.file !== resolve(file))
		throw new Error("Session control identity mismatch");
	return entry;
}

export class SessionControlStore {
	private readonly store: JsonStore<State>;
	constructor(agentDir: string) {
		this.store = new JsonStore({
			path: join(agentDir, "session-controls.json"),
			defaultValue: () => ({ version: 1, sessions: {} }),
			parse,
			durable: true,
		});
	}
	async read(
		id: string,
		file?: string,
	): Promise<{ file?: string; permissionMode: PermissionMode; pause: ChannelWakePause | null }> {
		const entry = entryFor(await this.store.readStrict(), id, file);
		return {
			...(entry?.file ? { file: entry.file } : {}),
			permissionMode: entry?.permissionMode ?? "default",
			pause: entry?.pause ?? null,
		};
	}
	async pauseForFile(file: string): Promise<ChannelWakePause | null> {
		const records = (await this.store.readStrict()).sessions;
		return Object.values(records).find((record) => record.file === resolve(file))?.pause ?? null;
	}

	async permission(id: string, file: string): Promise<PermissionMode> {
		return (await this.read(id, file)).permissionMode;
	}
	async setPermission(id: string, file: string, mode: PermissionMode): Promise<void> {
		if (mode !== "default" && mode !== "fullAccess") throw new Error("Invalid permission mode");
		await this.store.update((state) => {
			const existing = entryFor(state, id, file);
			Object.defineProperty(state.sessions, id, {
				value: { ...existing, file: resolve(file), permissionMode: mode },
				enumerable: true,
				writable: true,
				configurable: true,
			});
		});
	}
	/** Clear only existing grants, including unloaded chats. Never recreate a deleted
	 * control record or change its automatic-wake pause. */
	async revokePermissions(files: ReadonlyMap<string, string>): Promise<void> {
		if (!files.size) return;
		await this.store.update((state) => {
			for (const [id, file] of files) {
				const control = entryFor(state, id, file);
				if (control) control.permissionMode = "default";
			}
		});
	}
	async setPause(id: string, file: string | undefined, pause: ChannelWakePause | null): Promise<void> {
		if (pause !== null && !validPause(pause)) throw new Error("Invalid session pause");
		const savedPause = pause === null ? null : { ...pause };
		await this.store.update((state) => {
			const existing = entryFor(state, id, file);
			const boundFile = existing?.file ?? (file === undefined ? undefined : resolve(file));
			if (!boundFile && savedPause === null) {
				delete state.sessions[id];
				return;
			}
			if (!boundFile && savedPause?.reason !== "unavailable")
				throw new Error("Session control requires file");
			Object.defineProperty(state.sessions, id, {
				value: {
					...(boundFile ? { file: boundFile } : {}),
					permissionMode: existing?.permissionMode ?? "default",
					pause: savedPause,
				},
				enumerable: true,
				writable: true,
				configurable: true,
			});
		});
	}
	// Caller must authorize deletion using existing durable deletion credentials and source identity.
	async remove(id: string, file: string): Promise<void> {
		await this.store.update((state) => {
			entryFor(state, id, file);
			delete state.sessions[id];
		});
	}
}

import { join } from "node:path";
import { createLogger, JsonStore, JsonStoreCorruptedError } from "@percho/backend";
import { isValidUiPluginStateKey, type UiPluginStateChange } from "@percho/shared";
import { NAME_RE } from "./manifest";

export const PLUGIN_STATE_MAX_BYTES = 64 * 1024;
const MAX_KEYS = 64;
const WRITE_DELAY_MS = 300;
const EMPTY = "{}";
const log = createLogger("ui-plugin-state");

type State = Record<string, unknown>;
type Patch = { key: string; value?: unknown }[];
type Entry = {
	store: JsonStore<string>;
	// Keep the same compact snapshot for quota, reloads and atomic writes.
	current: string;
	saved?: string;
	dirty?: boolean;
	timer?: NodeJS.Timeout;
	due?: boolean;
	writing?: Promise<void>;
};

function parsePatch(changes: unknown): Patch {
	if (!Array.isArray(changes)) throw new Error("Invalid state patch");
	const patch: Patch = [];
	for (const change of changes) {
		if (!change || typeof change !== "object" || Array.isArray(change))
			throw new Error("Invalid state change");
		const { key, json } = change as Partial<UiPluginStateChange>;
		if (!isValidUiPluginStateKey(key)) throw new Error("Invalid state key");
		if (!Object.hasOwn(change, "json")) {
			patch.push({ key });
			continue;
		}
		if (typeof json !== "string") throw new Error("Invalid state JSON");
		try {
			patch.push({ key, value: JSON.parse(json) });
		} catch {
			throw new Error("Invalid state JSON");
		}
	}
	return patch;
}

export class PluginStateStore {
	private readonly entries = new Map<string, Promise<Entry>>();
	private readonly pending = new Set<Promise<void>>();
	private closing?: Promise<void>;

	constructor(private readonly directory: string) {}

	async read(name: string): Promise<State> {
		if (this.closing) throw new Error("Plugin state store is shutting down");
		if (typeof name !== "string" || !NAME_RE.test(name)) return {};
		return JSON.parse((await this.getEntry(name)).current);
	}

	async apply(name: string, changes: unknown): Promise<void> {
		if (this.closing) throw new Error("Plugin state store is shutting down");
		if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error("Invalid plugin name");
		const patch = parsePatch(changes);
		const operation = this.applyPatch(name, patch);
		this.pending.add(operation);
		try {
			await operation;
		} finally {
			this.pending.delete(operation);
		}
	}

	shutdown(): Promise<void> {
		this.closing ??= this.finishShutdown();
		return this.closing;
	}

	private getEntry(name: string): Promise<Entry> {
		let entry = this.entries.get(name);
		if (!entry) {
			entry = this.load(name).catch((error) => {
				// Share the first load across callers, but let the next request retry an IO failure.
				this.entries.delete(name);
				throw error;
			});
			this.entries.set(name, entry);
		}
		return entry;
	}

	private async load(name: string): Promise<Entry> {
		const store = new JsonStore<string>({
			path: join(this.directory, `${name}.json`),
			defaultValue: () => EMPTY,
			parse: (raw) => {
				const value: unknown = JSON.parse(raw);
				if (!value || typeof value !== "object" || Array.isArray(value))
					throw new Error("Expected state object");
				return JSON.stringify(
					Object.fromEntries(Object.entries(value).filter(([key]) => isValidUiPluginStateKey(key))),
				);
			},
			stringify: (snapshot) => snapshot,
		});
		try {
			const snapshot = await store.readStrict();
			return { store, current: snapshot, saved: snapshot };
		} catch (error) {
			if (!(error instanceof JsonStoreCorruptedError)) throw error;
			return { store, current: EMPTY };
		}
	}

	private async applyPatch(name: string, patch: Patch): Promise<void> {
		const entry = await this.getEntry(name);
		// No await between reading the current snapshot and publishing the validated patch.
		const next: State = JSON.parse(entry.current);
		for (const { key, value } of patch) {
			if (value === undefined) delete next[key];
			else next[key] = value;
		}
		if (Object.keys(next).length > MAX_KEYS) throw new Error(`Too many state keys (max ${MAX_KEYS})`);
		const snapshot = JSON.stringify(next);
		if (Buffer.byteLength(snapshot, "utf8") > PLUGIN_STATE_MAX_BYTES)
			throw new Error(`Plugin state exceeds ${PLUGIN_STATE_MAX_BYTES} bytes`);
		entry.current = snapshot;
		entry.dirty = snapshot !== entry.saved;
		if (this.closing) return;
		clearTimeout(entry.timer);
		entry.timer = undefined;
		entry.due = false;
		if (!entry.dirty && !entry.writing) return;
		entry.timer = setTimeout(() => {
			entry.timer = undefined;
			entry.due = true;
			this.flushBackground(name, entry);
		}, WRITE_DELAY_MS).unref();
	}

	private flushBackground(name: string, entry: Entry): void {
		if (this.closing || !entry.due || entry.writing) return;
		entry.due = false;
		if (!entry.dirty) return;
		void this.write(entry)
			.catch((error) => log.warn(`Cannot persist plugin state for ${name}`, error))
			.then(() => this.flushBackground(name, entry));
	}

	private write(entry: Entry): Promise<void> {
		const snapshot = entry.current;
		entry.writing = entry.store
			.write(snapshot)
			.then(() => {
				entry.saved = snapshot;
				entry.dirty = entry.current !== snapshot;
			})
			.finally(() => {
				entry.writing = undefined;
			});
		return entry.writing;
	}

	private async finishShutdown(): Promise<void> {
		await Promise.allSettled(this.pending);
		const results = await Promise.allSettled(
			Array.from(this.entries, async ([name, loaded]) => {
				// A failed strict load was already reported to its caller; it produced no dirty data.
				const entry = await loaded.catch(() => undefined);
				if (!entry) return;
				clearTimeout(entry.timer);
				await entry.writing?.catch(() => undefined);
				if (entry.dirty) {
					try {
						await this.write(entry);
					} catch (error) {
						throw new Error(`Cannot persist plugin state for ${name}: ${error}`, { cause: error });
					}
				}
			}),
		);
		const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
		if (errors.length > 0) throw new AggregateError(errors, errors.map((error) => error.message).join("; "));
	}
}

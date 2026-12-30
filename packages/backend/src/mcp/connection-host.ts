import { createHash } from "node:crypto";
import type {
	McpConnectionCatalog,
	McpConnectionLease,
	McpConnectionObserver,
	McpServerEntry,
	McpConnectionHost as SdkConnectionHost,
} from "@earendil-works/pi-coding-agent";

type Connection = McpConnectionLease["connection"];

function shareKey(entry: McpServerEntry, cwd: string, projectTrusted: boolean): string | undefined {
	const { config } = entry;
	if (
		entry.scope === "extension" ||
		"url" in config ||
		config.protocol !== "2026-07-28" ||
		Object.values(config.env ?? {}).some((value) => value.startsWith("!"))
	) {
		return undefined;
	}
	// The SDK resolves launch cwd and roots against the session cwd. The full effective
	// config and inherited environment keep overrides, credentials and profiles isolated.
	return createHash("sha256")
		.update(JSON.stringify([entry, cwd, projectTrusted, process.env]))
		.digest("hex");
}

/** A single pool per execution backend. Leases belong to a session; their transports do not. */
export class McpConnectionHost implements SdkConnectionHost {
	private readonly live = new Map<
		string,
		{ connection: Connection; observers: Set<McpConnectionObserver> }
	>();
	private readonly closing = new Map<string, Promise<void>>();
	private readonly catalogs = new Map<string, McpConnectionCatalog>();

	onDemand(entry: McpServerEntry): boolean {
		return !("url" in entry.config) && entry.scope !== "extension";
	}

	catalog(entry: McpServerEntry, cwd: string, projectTrusted: boolean): McpConnectionCatalog | undefined {
		return this.catalogs.get(shareKey(entry, cwd, projectTrusted) ?? "");
	}

	async acquire(
		entry: McpServerEntry,
		cwd: string,
		projectTrusted: boolean,
		create: (observer: McpConnectionObserver) => Connection,
		observer: McpConnectionObserver,
	): Promise<McpConnectionLease | undefined> {
		const key = shareKey(entry, cwd, projectTrusted);
		if (!key) return undefined;
		while (this.closing.has(key)) await this.closing.get(key);
		let slot = this.live.get(key);
		if (!slot) {
			const observers = new Set<McpConnectionObserver>();
			const notify = (event: keyof McpConnectionObserver, current: Connection) => {
				for (const listener of observers) {
					try {
						listener[event](current);
					} catch {
						// A session's observer cannot interrupt the shared connection or other sessions.
					}
				}
			};
			const connection = create({
				onTools: (current) => {
					this.catalogs.delete(key);
					this.catalogs.set(key, {
						tools: current.tools,
						timeoutMs: current.timeoutMs,
						instructions: current.instructions,
						hasResources: current.hasResources,
					});
					// Bound memory retained by closed sessions and configurations that no longer exist.
					const oldest = this.catalogs.keys().next();
					if (this.catalogs.size > 64 && !oldest.done) this.catalogs.delete(oldest.value);
					notify("onTools", current);
				},
				onChange: (current) => notify("onChange", current),
			});
			slot = { connection, observers };
			this.live.set(key, slot);
		}
		const { connection, observers } = slot;
		observers.add(observer);
		return {
			connection,
			release: async () => {
				if (!observers.delete(observer) || observers.size > 0) return;
				this.live.delete(key);
				const closing = connection.close().finally(() => this.closing.delete(key));
				this.closing.set(key, closing);
				await closing;
			},
		};
	}
}

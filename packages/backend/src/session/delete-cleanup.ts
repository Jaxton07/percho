import { lstat } from "node:fs/promises";
import { createLogger } from "../log";
import type { ChannelBackendHost } from "../tools/channels/backend-host";
import type { ChannelService } from "../tools/channels/service";
import type { SessionFileOperations } from "./file-operations";
import type { SessionTraces } from "./traces";

const log = createLogger("session-delete");
const RETRY_MS = 5000;
const unfinished = (state: string) => state === "delete" || state === "deleted-traces-pending";

export async function sourceExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function missingSource(file: string): () => Promise<boolean> {
	return async () => !(await sourceExists(file));
}

/** The channel deletion fence already durably identifies an authorized operation and exact source. */
export class SessionDeletionCleanup {
	private retry?: ReturnType<typeof setTimeout>;
	private recovery?: Promise<void>;
	private stopping = false;

	constructor(
		private readonly deps: {
			host: () => Pick<ChannelBackendHost, "fences" | "find">;
			recoverArchives: () => Promise<unknown>;
			files: Pick<SessionFileOperations, "run">;
			traces: Pick<SessionTraces, "remove">;
			hasOwner: (id: string) => boolean;
			deleteMedia: (id: string) => Promise<unknown>;
			deleteControls: (id: string, file: string) => Promise<unknown>;
			clearChannelState: (id: string) => void;
		},
	) {}

	stop(): void {
		this.stopping = true;
		clearTimeout(this.retry);
		this.retry = undefined;
	}

	recover(): Promise<void> {
		this.recovery ??= this.recoverPending().finally(() => {
			this.recovery = undefined;
		});
		return this.recovery;
	}

	private async recoverPending(): Promise<void> {
		if (this.stopping) return;
		const host = this.deps.host();
		for (const { fence } of await host.fences()) {
			if (this.stopping) return;
			if (!unfinished(fence.state) || (await sourceExists(fence.source))) continue;
			// If an archive record still exists, it must confirm this operation before
			// generic missing-source recovery can act. Do not hold the source lease here.
			await this.deps.recoverArchives();
			if (this.stopping) return;
			await this.deps.files.run([fence.source], "delete", async () => {
				const current = await host.find(fence.sessionId, fence.source);
				if (!current || current.fence.opId !== fence.opId || !unfinished(current.fence.state)) return;
				await this.finish(
					current.service,
					fence.sessionId,
					fence.source,
					fence.opId,
					current.fence.state === "deleted-traces-pending",
				);
			});
		}
	}

	defer(error?: unknown): void {
		if (this.stopping) return;
		if (error) log.warn("Session deletion recovery postponed", error);
		if (this.retry) return;
		this.retry = setTimeout(() => {
			this.retry = undefined;
			void this.recover().catch((error) => this.defer(error));
		}, RETRY_MS);
		this.retry.unref();
	}

	async finish(
		service: Pick<ChannelService, "completeMaintenance">,
		id: string,
		file: string,
		op: string,
		tracesOnly = false,
	): Promise<boolean> {
		const sourceMissing = missingSource(file);
		const canFinish = async () => !this.stopping && (await sourceMissing()) && !this.deps.hasOwner(id);
		if (!(await canFinish())) return false;
		try {
			if (!tracesOnly) {
				await this.deps.deleteMedia(id);
				if (!(await canFinish())) return false;
				await this.deps.deleteControls(id, file);
				// Commit business cleanup, but preserve the durable todo before admitting
				// diagnostic I/O that may outlive this call or process.
				await service.completeMaintenance(id, op, "deleted-traces-pending");
				this.deps.clearChannelState(id);
			}
			if (!(await canFinish())) return false;
			if (await this.deps.traces.remove(id, file, sourceMissing)) {
				if (!this.stopping) await service.completeMaintenance(id, op, "deleted");
			} else {
				log.warn("Session deleted; diagnostic cleanup pending", id);
				this.defer();
			}
			return true;
		} catch (error) {
			this.defer();
			throw error;
		}
	}
}

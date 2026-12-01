import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { UiResultProjection } from "@percho/shared";

type Source = Pick<SessionManager, "getLeafId" | "getEntry" | "getBranch">;

/** Current-branch facts only; the owning SDK instance remains authoritative. */
export class CurrentUiResults {
	private source?: Source;
	private leaf: string | null = null;
	private leafEntry?: SessionEntry;
	private projection = new UiResultProjection();

	read(source: Source) {
		this.synchronize(source);
		return this.projection.values();
	}

	hasSource(source: Source, entryId: string): boolean {
		this.synchronize(source);
		return this.projection.hasSource(entryId);
	}

	clear(): void {
		this.source = undefined;
		this.leaf = null;
		this.leafEntry = undefined;
		this.projection = new UiResultProjection();
	}

	private synchronize(source: Source): void {
		const leaf = source.getLeafId();
		const leafEntry = leaf ? source.getEntry(leaf) : undefined;
		if (this.source === source && this.leaf === leaf && this.leafEntry === leafEntry) return;
		const appended: SessionEntry[] = [];
		let entry = leafEntry;
		if (this.source === source) {
			while (entry && entry.id !== this.leaf) {
				appended.push(entry);
				entry = entry.parentId ? source.getEntry(entry.parentId) : undefined;
			}
		}
		const continuous = this.source === source && (this.leaf === null || entry === this.leafEntry);
		if (!continuous) this.projection = new UiResultProjection();
		for (const next of continuous ? appended.reverse() : source.getBranch()) this.projection.append(next);
		this.source = source;
		this.leaf = leaf;
		this.leafEntry = leafEntry;
	}
}

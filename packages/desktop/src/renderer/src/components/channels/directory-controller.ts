import type { ChannelDataChange, ChannelDirectoryEntry, ChannelDirectoryPage } from "@percho/shared";

export function createDirectoryController(options: {
	query: (cursor?: string) => Promise<ChannelDirectoryPage>;
	publish: (value: { entries: ChannelDirectoryEntry[]; cursor?: string; error?: string }) => void;
	current: () => boolean;
	loading?: (value: boolean) => void;
}) {
	let entries: ChannelDirectoryEntry[] = [];
	let cursor: string | undefined;
	let busy = false;
	let disposed = false;
	let dirty = 0;
	let generation = 0;
	let structural = true;
	let hasPage = false;
	let pendingMore = false;
	let pendingRefresh = false;
	const key = (entry: ChannelDirectoryEntry) =>
		JSON.stringify([entry.databaseId, entry.projectRoot, entry.topic]);
	const valid = () => !disposed && options.current();
	const run = async (more = false) => {
		if (!valid() || busy || (more && !cursor)) return;
		busy = true;
		if (!more) options.loading?.(true);
		const seq = dirty;
		const version = generation;
		const replace = structural;
		try {
			const page = await options.query(more ? cursor : undefined);
			if (!valid() || version !== generation) return;
			if (more) {
				entries = [...entries, ...page.channels];
				cursor = page.nextCursor;
			} else if (replace) {
				entries = page.channels;
				cursor = page.nextCursor;
				structural = false;
			} else {
				const remaining = new Set(entries.map(key));
				const updates = new Map<string, ChannelDirectoryEntry>();
				const collect = (channels: ChannelDirectoryEntry[]) => {
					for (const entry of channels) {
						const id = key(entry);
						if (remaining.delete(id)) updates.set(id, entry);
					}
				};
				collect(page.channels);
				let next = page.nextCursor;
				const seen = new Set<string>();
				while (remaining.size && next && !seen.has(next)) {
					seen.add(next);
					const following = await options.query(next);
					if (!valid() || version !== generation) return;
					collect(following.channels);
					next = following.nextCursor;
				}
				entries = entries.map((entry) => updates.get(key(entry)) ?? entry);
			}
			hasPage = true;
			options.publish({ entries, cursor, error: undefined });
		} catch (error) {
			if (valid() && version === generation) options.publish({ entries, cursor, error: String(error) });
		} finally {
			busy = false;
			if (!more && valid()) options.loading?.(false);
			if (dirty !== seq || version !== generation) pendingRefresh = true;
			if (valid() && pendingMore && cursor && !structural) {
				pendingMore = false;
				void run(true);
			} else if (valid() && pendingRefresh) {
				pendingMore = false;
				pendingRefresh = false;
				void run();
			}
		}
	};
	return {
		refresh: () => {
			dirty++;
			void run();
		},
		changed: (kind: ChannelDataChange["kind"]) => {
			dirty++;
			if (kind !== "messages") {
				generation++;
				structural = true;
				cursor = undefined;
				if (valid() && hasPage) options.publish({ entries, cursor });
			}
			void run();
		},
		more: () => {
			if (busy && cursor && !structural) pendingMore = true;
			else void run(true);
		},
		dispose: () => {
			disposed = true;
		},
	};
}

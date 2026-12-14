import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";

const ttl = 15 * 60_000;
export interface Transfer {
	path: string;
	received: number;
	size: number;
	done: Promise<void>;
	users: number;
	last: number;
	complete: boolean;
}
export class RemoteMediaCache {
	private items = new Map<string, Transfer>();
	constructor(private root: string) {}
	acquire(key: string, size: number, read: (offset: number) => Promise<Buffer>) {
		const existing = this.items.get(key);
		if (existing && !existing.users && Date.now() - existing.last >= ttl) this.remove(key);
		else if (existing) {
			existing.users++;
			return existing;
		}
		let available = 2 * 1024 ** 3;
		for (const item of this.items.values()) available -= item.size;
		for (const [k, v] of [...this.items].sort((a, b) => a[1].last - b[1].last)) {
			if (!v.users && (Date.now() - v.last > ttl || available < size)) {
				this.remove(k);
				available += v.size;
			}
		}
		if (!Number.isSafeInteger(size) || size < 1 || size > available) throw Error("Media cache full");
		const item: Transfer = {
			path: join(this.root, randomUUID()),
			size,
			received: 0,
			done: Promise.resolve(),
			users: 1,
			last: Date.now(),
			complete: false,
		};
		this.items.set(key, item);
		item.done = this.download(item, read).catch(async (err) => {
			if (this.items.get(key) === item) this.items.delete(key);
			await rm(item.path, { force: true });
			throw err;
		});
		return item;
	}
	release(key: string) {
		const item = this.items.get(key);
		if (!item) return;
		item.last = Date.now();
		if (--item.users > 0) return;
		if (!item.complete) {
			this.remove(key);
			return;
		}
		setTimeout(() => {
			if (this.items.get(key) === item && !item.users && Date.now() - item.last >= ttl) this.remove(key);
		}, ttl).unref();
	}
	purge(prefix: string) {
		for (const key of this.items.keys()) if (key.startsWith(prefix)) this.remove(key);
	}
	private remove(key: string) {
		const item = this.items.get(key);
		if (!item) return;
		this.items.delete(key);
		item.users = 0;
		if (item.complete) void rm(item.path, { force: true }).catch(() => {});
	}
	private async download(item: Transfer, read: (offset: number) => Promise<Buffer>) {
		await mkdir(this.root, { recursive: true, mode: 0o700 });
		if (!(await lstat(this.root)).isDirectory()) throw Error("Invalid cache directory");
		const file = await open(item.path, "wx", 0o600);
		try {
			while (item.received < item.size) {
				if (!item.users) throw Error("Cancelled");
				const chunk = await read(item.received);
				if (!item.users || !chunk.length || item.received + chunk.length > item.size)
					throw Error("Invalid transfer");
				await file.writeFile(chunk);
				item.received += chunk.length;
			}
		} finally {
			await file.close();
		}
		if (!item.users) throw Error("Cancelled");
		item.complete = true;
	}
}

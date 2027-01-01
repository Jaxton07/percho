// A bounded pool of aligned chunks. Concurrent seeks and playback share the same in-flight read.
const BLOCK = 512 * 1024;
export class RemoteMediaCache {
	private blocks = new Map<string, Promise<Buffer>>();
	async read(
		key: string,
		size: number,
		start: number,
		end: number,
		load: (offset: number) => Promise<Buffer>,
	) {
		const base = Math.floor(start / BLOCK) * BLOCK;
		const id = `${key}\0${base}`;
		let block = this.blocks.get(id);
		if (!block) {
			block = load(base).then((bytes) => {
				if (bytes.length !== Math.min(BLOCK, size - base)) throw Error("Truncated media");
				return bytes;
			});
			block.catch(() => {
				if (this.blocks.get(id) === block) this.blocks.delete(id);
			});
		}
		this.blocks.delete(id);
		this.blocks.set(id, block);
		const first = this.blocks.keys().next().value;
		if (this.blocks.size > 64 && first !== undefined) this.blocks.delete(first);
		return (await block).subarray(start - base, end - base + 1);
	}
	purge(prefix: string) {
		for (const key of this.blocks.keys()) if (key.startsWith(prefix)) this.blocks.delete(key);
	}
}

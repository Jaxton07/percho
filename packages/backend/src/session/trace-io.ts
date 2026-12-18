import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, rename, unlink } from "node:fs/promises";

/** File operations are the only substitution point for slow/failing disk verification. */
export const traceIO = {
	async append(file: string, data: Buffer): Promise<void> {
		const handle = await open(
			file,
			constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			await handle.writeFile(data);
		} finally {
			await handle.close();
		}
	},
	async mkdir(directory: string): Promise<void> {
		await mkdir(directory, { recursive: true });
	},
	async *entries(directory: string) {
		const handle = await opendir(directory);
		for await (const entry of handle) yield entry;
	},
	stat: lstat,
	rename,
	unlink,
	async head(file: string): Promise<string> {
		const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const buffer = Buffer.alloc(4096);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
			return buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0] ?? "";
		} finally {
			await handle.close();
		}
	},
};

export type TraceIO = typeof traceIO;

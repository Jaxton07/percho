import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { pipeline } from "node:stream/promises";
import { NAME_RE, readManifest, validateManifest } from "./manifest";

function insideOrEqual(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Resolve system aliases above the directory, but never accept a symlink as the directory itself. */
export async function physicalDirectory(path: string): Promise<string> {
	if (!(await lstat(path)).isDirectory()) throw new Error("插件目录必须是真实目录，不能是符号链接");
	return realpath(path);
}

export async function directoryIdentity(path: string) {
	const entry = await lstat(path, { bigint: true });
	if (!entry.isDirectory() || (await realpath(path)) !== path) {
		throw new Error("插件目录已变动，或是符号链接");
	}
	return entry;
}

/** Copy into fresh, private staging; copy neither links nor special files. */
async function copyEntries(source: string, target: string, root = true): Promise<void> {
	await directoryIdentity(source);
	for (const name of await readdir(source)) {
		const from = join(source, name);
		const to = join(target, name);
		const entry = await lstat(from, { bigint: true });
		if ((!entry.isDirectory() && !entry.isFile()) || (await realpath(from)) !== from) {
			throw new Error(`插件内含符号链接或不支持的文件：${name}`);
		}
		// dist is generated locally, never imported as executable code.
		if (root && name.toLowerCase() === "dist") continue;
		if (entry.isDirectory()) {
			await mkdir(to);
			await copyEntries(from, to, false);
		} else {
			const file = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const opened = await file.stat({ bigint: true });
				if (
					!opened.isFile() ||
					opened.dev !== entry.dev ||
					opened.ino !== entry.ino ||
					(await realpath(from)) !== from
				) {
					throw new Error(`复制期间插件文件已变动：${name}`);
				}
				await pipeline(file.createReadStream({ autoClose: false }), createWriteStream(to, { flags: "wx" }));
			} finally {
				await file.close();
			}
		}
	}
}

/** Validate exactly the snapshot that will be published, not another read of the source. */
export async function registerLocalDirectory(
	sourcePath: string,
	root: string,
	builtin: (name: string) => boolean,
	resetConfig: (name: string) => Promise<void>,
): Promise<string> {
	const source = await physicalDirectory(resolve(sourcePath));
	if (insideOrEqual(root, source) || insideOrEqual(source, root)) {
		throw new Error("请选择插件管理目录之外的独立插件目录");
	}
	const staging = await mkdtemp(join(root, ".register-"));
	try {
		await copyEntries(source, staging);
		const manifest = await readManifest(staging);
		if (!manifest) throw new Error("plugin.json 缺失或损坏");
		const name = manifest.name;
		if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error("plugin.json 的 name 非法");
		if (builtin(name)) throw new Error(`不能注册与内置插件同名的插件：${name}`);
		const target = join(root, name);
		const issue = validateManifest(name, manifest);
		if (issue) {
			throw new Error(typeof issue === "string" ? issue : `桌宠 ${issue.id} 的 ${issue.field} 非法`);
		}
		// The shared manifest validator also serves older on-disk plugins. Require a real,
		// portable relative entry path for imports, regardless of the host platform.
		const main = manifest.main as string;
		if (isAbsolute(main) || win32.isAbsolute(main) || /[:\\]/.test(main)) {
			throw new Error("main 必须是插件目录内的相对路径");
		}
		const entry = await lstat(join(staging, main)).catch((error) => {
			if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
			throw error;
		});
		if (!entry?.isFile()) throw new Error("main 指向的插件入口文件不存在");

		// An exclusive mkdir reserves the final name. A directory rename on POSIX could
		// otherwise replace an existing empty directory between the check and the publish.
		await directoryIdentity(root);
		await mkdir(target).catch((error) => {
			if (error.code === "EEXIST") throw new Error(`同名插件目录已存在：${name}`);
			throw error;
		});
		try {
			await resetConfig(name);
			for (const file of await readdir(staging)) {
				if (file !== "plugin.json") await rename(join(staging, file), join(target, file));
			}
			// Publish the validated manifest last; partial copies are never loadable.
			await rename(join(staging, "plugin.json"), join(target, "plugin.json"));
		} catch (error) {
			await rm(target, { recursive: true, force: true });
			throw error;
		}
		return name;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

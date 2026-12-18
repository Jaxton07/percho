import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { DefaultPackageManager, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
	type CatalogPackageType,
	type InstalledPackageInfo,
	isExactPackageVersion,
	npmSourceToPackageName,
	type PackageInventory,
} from "@percho/shared";
import hostedGitInfo from "hosted-git-info";
import ignore from "ignore";

function normalizedGitIdentity(host: string, path: string): string | undefined {
	path = path.replace(/\.git$/, "").replace(/^\/+/, "");
	if (!host || !path || path.split("/").length < 2) return undefined;
	for (const [part, allowSlash] of [
		[host, false],
		[path, true],
	] as const) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(part);
		} catch {
			return undefined;
		}
		if (
			[part, decoded].some(
				(value) =>
					value.includes("\0") ||
					value.includes("\\") ||
					value.startsWith("/") ||
					(!allowSlash && value.includes("/")) ||
					value.split("/").includes(".."),
			)
		)
			return undefined;
	}
	return `git:${host}/${path}`;
}

function gitIdentity(source: string): string | undefined {
	const prefixed = source.startsWith("git:");
	const input = (prefixed ? source.slice(4) : source).trim();
	if (!prefixed && !/^(https?|ssh|git):\/\//i.test(input)) return undefined;
	let repo = input;
	let ref: string | undefined;
	const scp = /^git@([^:]+):(.+)$/.exec(input);
	if (scp) {
		const path = scp[2] ?? "";
		const at = path.indexOf("@");
		if (at > 0 && at < path.length - 1) {
			repo = `git@${scp[1]}:${path.slice(0, at)}`;
			ref = path.slice(at + 1);
		}
	} else if (input.includes("://")) {
		try {
			const url = new URL(input);
			const at = url.pathname.indexOf("@");
			if (at > 0 && at < url.pathname.length - 1) {
				ref = url.pathname.slice(at + 1);
				url.pathname = url.pathname.slice(0, at);
				repo = url.toString().replace(/\/$/, "");
			}
		} catch {
			return undefined;
		}
	} else {
		const slash = input.indexOf("/");
		const at = slash < 0 ? -1 : input.indexOf("@", slash + 1);
		if (at > slash + 1 && at < input.length - 1) {
			repo = input.slice(0, at);
			ref = input.slice(at + 1);
		}
	}
	for (const candidate of [
		ref ? `${repo}#${ref}` : undefined,
		input,
		ref ? `https://${repo}#${ref}` : undefined,
		`https://${input}`,
	]) {
		if (!candidate) continue;
		const info = hostedGitInfo.fromUrl(candidate);
		if (info && !(ref && info.project?.includes("@")) && info.domain && info.user && info.project) {
			return normalizedGitIdentity(info.domain, `${info.user}/${info.project}`);
		}
	}
	let host: string;
	let path: string;
	const gitScp = /^git@([^:]+):(.+)$/.exec(repo);
	if (gitScp) {
		host = gitScp[1] ?? "";
		path = gitScp[2] ?? "";
	} else if (/^(https?|ssh|git):\/\//i.test(repo)) {
		try {
			const url = new URL(repo);
			host = url.hostname;
			path = url.pathname.replace(/^\/+/, "");
		} catch {
			return undefined;
		}
	} else {
		const slash = repo.indexOf("/");
		if (slash < 0) return undefined;
		host = repo.slice(0, slash);
		path = repo.slice(slash + 1);
		if (!host.includes(".") && host !== "localhost") return undefined;
	}
	return normalizedGitIdentity(host, path);
}

function sourceIdentity(source: string, base: string): string {
	const npm = npmSourceToPackageName(source);
	if (npm) return `npm:${npm}`;
	const git = gitIdentity(source);
	if (git) return git;
	return `local:${source.startsWith("~/") ? join(homedir(), source.slice(2)) : resolve(base, source)}`;
}

async function extensionEntries(dir: string): Promise<string[]> {
	try {
		const manifest = JSON.parse(
			(await readFile(join(dir, "package.json"), "utf8")).replace(/^\uFEFF/, ""),
		) as {
			pi?: { extensions?: unknown };
		} | null;
		if (
			Array.isArray(manifest?.pi?.extensions) &&
			manifest.pi.extensions.every((entry: unknown) => typeof entry === "string")
		) {
			const paths = await Promise.all(
				manifest.pi.extensions.map(async (entry) => {
					const path = resolve(dir, entry);
					try {
						await stat(path);
						return path;
					} catch {
						return undefined;
					}
				}),
			);
			const existing = paths.filter((path): path is string => Boolean(path));
			if (existing.length) return existing;
		}
	} catch (err) {
		if (
			!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "") &&
			!(err instanceof SyntaxError)
		)
			throw err;
	}
	for (const name of ["index.ts", "index.js"]) {
		try {
			await stat(join(dir, name));
			return [join(dir, name)];
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
	}
	return [];
}

export async function readPackageInventory(cwd?: string): Promise<PackageInventory> {
	const agentDir = getAgentDir();
	const projectBase = join(cwd ?? agentDir, ".pi");
	const readSettings = async (path: string): Promise<{ value?: string; error?: string }> => {
		try {
			const raw = await readFile(path, "utf8");
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
			} catch {
				return { value: raw };
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { value: raw };
			const obj = parsed as Record<string, unknown>;
			let error: string | undefined;
			if (obj.packages !== undefined) {
				if (!Array.isArray(obj.packages)) {
					obj.packages = [];
					error = "Invalid package declarations";
				} else {
					const valid = obj.packages.filter(
						(p: unknown) =>
							typeof p === "string" ||
							(p !== null && typeof p === "object" && typeof (p as { source?: unknown }).source === "string"),
					);
					if (valid.length !== obj.packages.length) {
						error = "Invalid package declaration";
						obj.packages = valid;
					}
				}
			}
			if (obj.extensions !== undefined) {
				if (!Array.isArray(obj.extensions)) {
					obj.extensions = [];
					error ??= "Invalid extension declarations";
				} else {
					const valid = obj.extensions.filter((p: unknown) => typeof p === "string");
					if (valid.length !== obj.extensions.length) {
						error ??= "Invalid extension declaration";
						obj.extensions = valid;
					}
				}
			}
			return { value: JSON.stringify(obj), ...(error ? { error } : {}) };
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
			return { error: err instanceof Error ? err.message : String(err) };
		}
	};
	const globalFile = await readSettings(join(agentDir, "settings.json"));
	const projectFile: { value?: string; error?: string } = cwd
		? await readSettings(join(cwd, ".pi", "settings.json"))
		: {};
	const settings = SettingsManager.fromStorage(
		{
			withLock: (scope, fn) => {
				fn(scope === "global" ? globalFile.value : projectFile.value);
			},
		},
		{ projectTrusted: Boolean(cwd) },
	);
	const errors = settings.drainErrors();
	const declarations = [
		...(settings.getGlobalSettings().packages ?? []).map((declaration) => ({
			scope: "user" as const,
			declaration,
		})),
		...(settings.getProjectSettings().packages ?? []).map((declaration) => ({
			scope: "project" as const,
			declaration,
		})),
	];
	const packages: InstalledPackageInfo[] = [];
	for (const { scope, declaration } of declarations) {
		const source = typeof declaration === "string" ? declaration : declaration.source;
		const entrySettings = SettingsManager.fromStorage(
			{
				withLock: (settingScope, fn) => {
					fn(
						settingScope === (scope === "user" ? "global" : "project")
							? JSON.stringify({ packages: [declaration] })
							: undefined,
					);
				},
			},
			{ projectTrusted: Boolean(cwd) },
		);
		const manager = new DefaultPackageManager({
			cwd: cwd ?? agentDir,
			agentDir,
			settingsManager: entrySettings,
		});
		let entry: { source: string; scope: "user" | "project"; installedPath?: string };
		let entryError: string | undefined;
		try {
			if (
				source.startsWith("npm:") &&
				!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(npmSourceToPackageName(source) ?? "")
			) {
				throw new Error("Invalid npm package name");
			}
			const [configured] = manager.listConfiguredPackages();
			if (!configured) throw new Error("Invalid package declaration");
			entry = configured;
		} catch (err) {
			entry = { source, scope };
			entryError = err instanceof Error ? err.message : String(err);
		}
		if (entry.scope === "project") {
			const delta = typeof declaration !== "string" && declaration.autoload === false;
			const identity = sourceIdentity(entry.source, projectBase);
			const base = packages.find(
				(p) => p.scope === "user" && sourceIdentity(p.source, agentDir) === identity,
			);
			if (delta && base) {
				base.projectOverrides ??= [];
				base.projectOverrides.push(JSON.stringify(declaration));
				continue;
			}
		}
		let manifest: { name?: string; description?: string; version?: string; pi?: Record<string, unknown> } =
			{};
		let status: InstalledPackageInfo["status"] = entryError
			? "unreadable"
			: entry.installedPath
				? "installed"
				: "missing";
		let error = entryError;
		if (entry.installedPath) {
			try {
				const parsed: unknown = JSON.parse(await readFile(join(entry.installedPath, "package.json"), "utf8"));
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
					throw new Error("Invalid package manifest");
				manifest = parsed;
				if (
					entry.source.startsWith("npm:") &&
					(typeof manifest.version !== "string" || !isExactPackageVersion(manifest.version))
				)
					throw new Error("Invalid or missing package version");
			} catch (err) {
				if (
					entry.source.startsWith("npm:") ||
					!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")
				) {
					status = "unreadable";
					error = err instanceof Error ? err.message : String(err);
				}
			}
		}
		const types: CatalogPackageType[] = [];
		const resourceTypes = [
			["extensions", "extension"],
			["skills", "skill"],
			["prompts", "prompt"],
			["themes", "theme"],
		] as const;
		if (entry.installedPath && /\.(ts|js)$/.test(entry.installedPath)) {
			try {
				if ((await stat(entry.installedPath)).isFile()) types.push("extension");
			} catch (err) {
				status = "unreadable";
				error = err instanceof Error ? err.message : String(err);
			}
		}
		const hasManifestResources = resourceTypes.some(([key]) => Array.isArray(manifest.pi?.[key]));
		for (const [key, type] of resourceTypes) {
			if (Array.isArray(manifest.pi?.[key]) && (manifest.pi[key] as unknown[]).length > 0) types.push(type);
			else if (!hasManifestResources && entry.installedPath) {
				try {
					if ((await stat(join(entry.installedPath, key))).isDirectory()) types.push(type);
				} catch (err) {
					if (!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) {
						status = "unreadable";
						error = err instanceof Error ? err.message : String(err);
					}
				}
			}
		}
		const baseDir = entry.scope === "project" ? projectBase : agentDir;
		const sourceKey = sourceIdentity(entry.source, baseDir);
		const missingPath =
			!entryError && sourceKey.startsWith("npm:")
				? join(baseDir, "npm", "node_modules", sourceKey.slice(4))
				: !entryError && sourceKey.startsWith("git:")
					? join(baseDir, "git", sourceKey.slice(4))
					: sourceKey.startsWith("local:")
						? sourceKey.slice(6)
						: sourceKey;
		let identity = missingPath;
		if (entry.installedPath) {
			try {
				identity = await realpath(entry.installedPath);
			} catch (err) {
				status = "unreadable";
				error = err instanceof Error ? err.message : String(err);
			}
		}
		const id = JSON.stringify([entry.scope, entry.scope === "project" ? cwd : agentDir, identity]);
		const existing = packages.find((item) => item.id === id);
		if (existing) {
			existing.declarations.push(entry.source);
			existing.status = "conflict";
			existing.error = "Multiple declarations refer to the same installation";
			continue;
		}
		packages.push({
			id,
			source: entry.source,
			scope: entry.scope,
			name: typeof manifest.name === "string" ? manifest.name : entry.source,
			description: typeof manifest.description === "string" ? manifest.description : "",
			installedVersion: typeof manifest.version === "string" ? manifest.version : undefined,
			installedPath: entry.installedPath,
			types,
			kind: "package",
			status,
			...(error ? { error } : {}),
			declarations: [entry.source],
		});
	}
	for (const [scope, base, entries] of [
		["user", agentDir, settings.getGlobalSettings().extensions ?? []],
		...(cwd ? [["project", join(cwd, ".pi"), settings.getProjectSettings().extensions ?? []] as const] : []),
	] as const) {
		const paths = new Map<string, string>();
		const explicitFiles = new Set<string>();
		for (const source of entries) {
			if (/^[+!-]/.test(source) || source.startsWith("builtin:")) continue;
			const path = source.startsWith("~/")
				? join(homedir(), source.slice(2))
				: isAbsolute(source)
					? source
					: resolve(base, source);
			paths.set(path, source);
			try {
				if ((await stat(path)).isDirectory()) {
					for (const file of await extensionEntries(path)) explicitFiles.add(file);
				} else explicitFiles.add(path);
			} catch {
				// The explicit entry itself remains visible with its read error below.
			}
		}
		try {
			const dir = join(base, "extensions");
			const rootEntries = await extensionEntries(dir);
			if (rootEntries.length) {
				const remaining = rootEntries.filter((path) => !paths.has(path) && !explicitFiles.has(path));
				if (remaining.length > 1) paths.set(dir, dir);
				else for (const path of remaining) paths.set(path, path);
			} else {
				const ignored = ignore();
				for (const name of [".gitignore", ".ignore", ".fdignore"]) {
					try {
						ignored.add(await readFile(join(dir, name), "utf8"));
					} catch (err) {
						if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
					}
				}
				for (const entry of await readdir(dir, { withFileTypes: true })) {
					if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
					const path = join(dir, entry.name);
					let info: { isDirectory(): boolean; isFile(): boolean } = entry;
					if (entry.isSymbolicLink()) {
						try {
							info = await stat(path);
						} catch {
							continue;
						}
					}
					if (ignored.ignores(info.isDirectory() ? `${entry.name}/` : entry.name)) continue;
					const found = info.isDirectory()
						? await extensionEntries(path)
						: info.isFile() && /\.(ts|js)$/.test(entry.name)
							? [path]
							: [];
					const remaining = found.filter((file) => !paths.has(file) && !explicitFiles.has(file));
					if (remaining.length > 1) paths.set(path, path);
					else for (const file of remaining) paths.set(file, file);
				}
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
				const message = err instanceof Error ? err.message : String(err);
				if (scope === "user") globalFile.error ??= message;
				else projectFile.error ??= message;
			}
		}
		for (const [path, source] of paths) {
			let status: InstalledPackageInfo["status"] = "installed";
			let error: string | undefined;
			try {
				await stat(path);
			} catch (err) {
				status = (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
				error = err instanceof Error ? err.message : String(err);
			}
			packages.push({
				id: JSON.stringify([scope, scope === "project" ? cwd : agentDir, "local-extension", path]),
				source,
				scope,
				name: basename(path),
				description: "",
				types: ["extension"],
				kind: "local",
				installedPath: path,
				status,
				...(error ? { error } : {}),
				declarations: [source],
			});
		}
	}
	const userError = globalFile.error ?? errors.find((e) => e.scope === "global")?.error.message;
	const projectError = projectFile.error ?? errors.find((e) => e.scope === "project")?.error.message;
	return {
		packages,
		...(userError ? { userError } : {}),
		...(cwd ? { project: { path: cwd, ...(projectError ? { error: projectError } : {}) } } : {}),
	};
}

import { join, posix } from "node:path";
import nodePolicy from "../../packages/shared/src/runtime-node-policy.json" with { type: "json" };

import { PI_SDK_PACKAGES, PI_SDK_VERSION } from "../pi-sdk-version.mjs";

export const RUNTIME_NPM_REGISTRY = "https://registry.npmjs.org";

/** Select exact installed lock entries, without introducing another dependency/version solver. */
export function runtimeBuildLock(lock, version) {
	const dependencies = {
		"@earendil-works/pi-coding-agent": PI_SDK_VERSION,
		"@earendil-works/pi-ai": PI_SDK_VERSION,
		ignore: "7.0.8",
		"music-metadata": "11.16.1",
		"proper-lockfile": "4.1.2",
	};
	// pi-coding-agent 自带的 CJS 依赖提升到顶层：backend 直接 import hosted-git-info，而 esbuild 无法把
	// CJS 的 require("node:…") 内联进 ESM 输出（会变成不可执行的动态 require），所以必须作为运行时依赖。
	const promoted = { "hosted-git-info": "9.0.3", "lru-cache": "11.4.0" };
	const devDependencies = { esbuild: "0.25.12", "patch-package": "8.0.1" };
	const packages = {};
	const production = new Set();
	const locate = (parent, name, optional = false) => {
		let current = parent;
		for (;;) {
			const candidate = posix.join(current, "node_modules", name);
			if (lock.packages[candidate] && !lock.packages[candidate].link) return candidate;
			if (!current || current === ".") break;
			current = posix.dirname(current);
		}
		if (optional) return null;
		throw new Error(`Runtime dependency missing from committed lock: ${parent} -> ${name}`);
	};
	const visit = (key, runtime) => {
		if (runtime && production.has(key)) return;
		if (!runtime && packages[key]) return;
		const source = lock.packages[key];
		packages[key] = { ...source };
		delete packages[key].devOptional;
		if (runtime) {
			production.add(key);
			delete packages[key].dev;
		} else packages[key].dev = true;
		for (const name of new Set([
			...Object.keys(source.dependencies ?? {}),
			...Object.keys(source.optionalDependencies ?? {}),
			...Object.keys(source.peerDependencies ?? {}),
		])) {
			const optional =
				name in (source.optionalDependencies ?? {}) || source.peerDependenciesMeta?.[name]?.optional;
			const child = locate(key, name, optional);
			if (child) visit(child, runtime);
		}
	};
	for (const name of Object.keys(dependencies)) visit(locate("", name), true);
	for (const name of Object.keys(devDependencies)) visit(locate("", name), false);
	for (const [name, expected] of Object.entries(promoted)) {
		const nested = `node_modules/@earendil-works/pi-coding-agent/node_modules/${name}`;
		if (packages[nested]?.version !== expected)
			throw new Error(`Runtime ${name} copy changed; update the explicit runtime promotion`);
		packages[`node_modules/${name}`] = packages[nested];
		delete packages[nested];
	}
	for (const [name, expected] of Object.entries({
		...dependencies,
		...devDependencies,
		// Patches, worker and aliases resolve these transitive copies from the isolated package.
		...Object.fromEntries(PI_SDK_PACKAGES.map((name) => [`@earendil-works/${name}`, PI_SDK_VERSION])),
	})) {
		if (packages[`node_modules/${name}`]?.version !== expected)
			throw new Error(`Runtime lock mismatch for ${name}`);
	}
	const typebox =
		lock.packages["packages/backend/node_modules/typebox"] ?? lock.packages["node_modules/typebox"];
	if (typebox?.version !== "1.3.7" || Object.keys(typebox.dependencies ?? {}).length)
		throw new Error("Backend TypeBox build dependency changed; update the explicit runtime build alias");
	devDependencies["percho-typebox-build"] = "npm:typebox@1.3.7";
	packages["node_modules/percho-typebox-build"] = { ...typebox, name: "typebox", dev: true };
	const semver = lock.packages[locate("packages/shared", "semver")];
	if (Object.keys(semver.dependencies ?? {}).length || Object.keys(semver.optionalDependencies ?? {}).length)
		throw new Error("Shared semver build dependency changed; update the explicit runtime build alias");
	devDependencies["percho-semver-build"] = `npm:semver@${semver.version}`;
	packages["node_modules/percho-semver-build"] = { ...semver, name: "semver", dev: true };
	const marked = lock.packages[locate("packages/backend", "marked")];
	devDependencies["percho-marked-build"] = `npm:marked@${marked.version}`;
	packages["node_modules/percho-marked-build"] = { ...marked, name: "marked", dev: true };
	const jsonc = lock.packages[locate("packages/backend", "jsonc-parser")];
	if (Object.keys(jsonc.dependencies ?? {}).length || Object.keys(jsonc.optionalDependencies ?? {}).length)
		throw new Error("Backend jsonc-parser build dependency changed; update the explicit runtime build alias");
	devDependencies["percho-jsonc-parser-build"] = `npm:jsonc-parser@${jsonc.version}`;
	packages["node_modules/percho-jsonc-parser-build"] = { ...jsonc, name: "jsonc-parser", dev: true };
	// The isolated build has no warm checkout cache. Avoid a regional mirror/CDN dependency,
	// while preserving the committed versions and integrity checks (and never mutating that lock).
	const mirror = "https://registry.npmmirror.com/";
	for (const entry of Object.values(packages)) {
		if (entry.resolved?.startsWith(mirror))
			entry.resolved = `${RUNTIME_NPM_REGISTRY}/${entry.resolved.slice(mirror.length)}`;
	}
	const manifest = {
		name: "percho-remote-runtime",
		version,
		private: true,
		type: "module",
		license: "MIT",
		engines: { node: nodePolicy.node },
		dependencies: { ...dependencies, ...promoted },
		devDependencies,
	};
	return {
		manifest,
		lock: {
			name: manifest.name,
			version,
			lockfileVersion: 3,
			requires: true,
			packages: { "": manifest, ...packages },
		},
	};
}

/** Workspace imports must resolve against the isolated install, never checkout node_modules. */
export function runtimeBuildAliases(repo, stage) {
	return {
		"@percho/shared": join(repo, "packages/shared/src/index.ts"),
		"@earendil-works/pi-mcp": join(stage, "node_modules/@earendil-works/pi-mcp"),
		typebox: join(stage, "node_modules/percho-typebox-build"),
		marked: join(stage, "node_modules/percho-marked-build"),
		semver: join(stage, "node_modules/percho-semver-build"),
		// main 指向 UMD 版，其动态 require 在 ESM 输出里不可执行；直接指向 ESM 入口。
		"jsonc-parser": join(stage, "node_modules/percho-jsonc-parser-build/lib/esm/main.js"),
	};
}

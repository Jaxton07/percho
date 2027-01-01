import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { agentDocs, readAgentDocs, stageAgentDocs } from "../agent-docs.mjs";
import { PI_SDK_PACKAGES, PI_SDK_VERSION } from "../pi-sdk-version.mjs";
import { runtimeBuildAliases, runtimeBuildLock } from "../remote-runtime/production-lock.mjs";
import { root } from "./plan.mjs";

const lock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
const sharedRequire = createRequire(join(root, "packages/shared/package.json"));
const semverPath = sharedRequire.resolve("semver/package.json");
const semver = JSON.parse(await readFile(semverPath, "utf8"));
const backendRequire = createRequire(join(root, "packages/backend/package.json"));
const jsoncPath = dirname(backendRequire.resolve("jsonc-parser/package.json"));
const markedPath = dirname(backendRequire.resolve("marked/package.json"));

test("runtime build lock retains production MCP and channel locks with build-only shared semver", () => {
	const selected = runtimeBuildLock(lock, "0.0.0-test");
	assert.equal(selected.manifest.devDependencies["percho-semver-build"], `npm:semver@${semver.version}`);
	assert.equal(selected.lock.packages["node_modules/percho-semver-build"].version, semver.version);
	assert.equal(selected.lock.packages["node_modules/percho-semver-build"].dev, true);
	assert.equal(selected.manifest.dependencies["percho-semver-build"], undefined);
	assert.equal(selected.lock.packages["node_modules/percho-jsonc-parser-build"].name, "jsonc-parser");
	assert.equal(selected.lock.packages["node_modules/percho-jsonc-parser-build"].dev, true);
	assert.equal(selected.manifest.dependencies["percho-jsonc-parser-build"], undefined);
	assert.equal(selected.lock.packages["node_modules/percho-marked-build"].name, "marked");
	assert.equal(selected.lock.packages["node_modules/percho-marked-build"].dev, true);
	assert.equal(selected.manifest.dependencies["percho-marked-build"], undefined);
	for (const name of PI_SDK_PACKAGES) {
		const entry = selected.lock.packages[`node_modules/@earendil-works/${name}`];
		assert.equal(entry.version, PI_SDK_VERSION, name);
		assert.notEqual(entry.dev, true, name);
	}
	assert.equal(selected.manifest.dependencies["proper-lockfile"], "4.1.2");
	assert.equal(selected.lock.packages["node_modules/proper-lockfile"].version, "4.1.2");
	assert.notEqual(selected.lock.packages["node_modules/proper-lockfile"].dev, true);
	assert.equal(selected.manifest.dependencies.ignore, "7.0.8");
	assert.equal(selected.lock.packages["node_modules/ignore"].version, "7.0.8");
	assert.notEqual(selected.lock.packages["node_modules/ignore"].dev, true);
});

test("isolated runtime retains the backend audio parser and its production dependencies", () => {
	const { manifest, lock: selected } = runtimeBuildLock(lock, "0.0.0-test");
	const key = "node_modules/music-metadata";
	assert.equal(manifest.dependencies["music-metadata"], lock.packages[key].version);
	assert.equal(selected.packages[key].integrity, lock.packages[key].integrity);
	assert.notEqual(selected.packages[key].dev, true);
	for (const name of Object.keys(lock.packages[key].dependencies)) {
		const entry =
			selected.packages[`${key}/node_modules/${name}`] ?? selected.packages[`node_modules/${name}`];
		assert.ok(entry && !entry.dev, name);
	}
});

test("runtime lock rejects an unexpected transitive agent-core version", () => {
	const source = structuredClone(lock);
	source.packages["node_modules/@earendil-works/pi-agent-core"].version = "1.7.0";
	assert.throws(
		() => runtimeBuildLock(source, "0.0.0-test"),
		/Runtime lock mismatch for @earendil-works\/pi-agent-core/,
	);
});

test("runtime install uses the official tarball source without changing versions, integrity or the checkout lock", () => {
	const source = structuredClone(lock);
	const key = "node_modules/@earendil-works/pi-ai";
	source.packages[key].resolved =
		`https://registry.npmmirror.com/@earendil-works/pi-ai/-/pi-ai-${PI_SDK_VERSION}.tgz`;
	const original = structuredClone(source);
	const selected = runtimeBuildLock(source, "0.0.0-test");
	assert.equal(
		selected.lock.packages[key].resolved,
		`https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-${PI_SDK_VERSION}.tgz`,
	);
	const origins = {
		"node_modules/hosted-git-info":
			"node_modules/@earendil-works/pi-coding-agent/node_modules/hosted-git-info",
		"node_modules/lru-cache": "node_modules/@earendil-works/pi-coding-agent/node_modules/lru-cache",
		"node_modules/percho-typebox-build": source.packages["packages/backend/node_modules/typebox"]
			? "packages/backend/node_modules/typebox"
			: "node_modules/typebox",
		"node_modules/percho-semver-build": relative(root, dirname(semverPath)).replaceAll("\\", "/"),
		"node_modules/percho-jsonc-parser-build": relative(root, jsoncPath).replaceAll("\\", "/"),
		"node_modules/percho-marked-build": relative(root, markedPath).replaceAll("\\", "/"),
	};
	for (const [path, entry] of Object.entries(selected.lock.packages)) {
		if (!path) continue;
		assert.equal(entry.resolved?.startsWith("https://registry.npmmirror.com/"), false);
		const originalEntry = source.packages[origins[path] ?? path];
		assert.ok(originalEntry, `Missing source lock entry for ${path}`);
		assert.equal(entry.version, originalEntry.version);
		assert.equal(entry.integrity, originalEntry.integrity);
	}
	assert.deepEqual(source, original);
});

test("runtime install preserves official and unrelated tarball hosts", () => {
	const source = structuredClone(lock);
	const key = "node_modules/@earendil-works/pi-ai";
	for (const resolved of [
		`https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-${PI_SDK_VERSION}.tgz`,
		"https://registry.npmmirror.com.example.test/package.tgz",
	]) {
		source.packages[key].resolved = resolved;
		assert.equal(runtimeBuildLock(source, "0.0.0-test").lock.packages[key].resolved, resolved);
	}
});

async function agentDocsFixture(t) {
	const parent = join(root, ".local/tmp/runtime-build-tests");
	await mkdir(parent, { recursive: true });
	const directory = await mkdtemp(join(parent, "手册 包-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const source = join(directory, "source");
	const stage = join(directory, "package");
	for (const name of agentDocs) {
		const file = join(source, name);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, `# 运行包手册测试\n\n${name}\n`);
	}
	return { directory, source, stage };
}

test("runtime archives all 16 manuals as regular files, with no unrelated checkout files", async (t) => {
	const { directory, source, stage } = await agentDocsFixture(t);
	await writeFile(join(source, "unrelated.txt"), "not part of the runtime manual");
	await stageAgentDocs(source, stage);
	const archive = join(directory, "runtime.tar.gz");
	const unpacked = join(directory, "release");
	await mkdir(unpacked);
	execFileSync("tar", ["--format=ustar", "-czf", archive, "-C", stage, "."]);
	execFileSync("tar", ["-xzf", archive, "-C", unpacked]);
	await assert.rejects(readFile(join(unpacked, "agent-docs/unrelated.txt")), { code: "ENOENT" });
	const docs = await readAgentDocs(join(unpacked, "agent-docs"));
	assert.equal(docs.size, 16);
	assert.equal(docs.get("overview.md"), "# 运行包手册测试\n\noverview.md\n");
	assert.equal(docs.get("tools/channels.md"), "# 运行包手册测试\n\ntools/channels.md\n");
	assert.deepEqual(docs, await readAgentDocs(source));
});

test("runtime packaging rejects empty handbooks and the artifact check detects missing topics", async (t) => {
	const { source, stage } = await agentDocsFixture(t);
	await stageAgentDocs(source, stage);
	await rm(join(stage, "agent-docs/tools/channels.md"));
	await assert.rejects(readAgentDocs(join(stage, "agent-docs")), /tools\/channels\.md/);
	await writeFile(join(source, "app/remote.md"), " \n");
	await assert.rejects(stageAgentDocs(source, stage), /app\/remote\.md/);
});

test("runtime bundle resolves isolated helpers and loads channel locks without checkout dependencies", async (t) => {
	const parent = join(root, ".local/tmp/runtime-build-tests");
	await mkdir(parent, { recursive: true });
	const directory = await mkdtemp(join(parent, "case-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const source = join(directory, "source");
	const stage = join(directory, "package");
	const shared = join(source, "packages/shared/src");
	await mkdir(shared, { recursive: true });
	await cp(join(root, "packages/shared/src/packages.ts"), join(shared, "packages.ts"));
	const aliases = runtimeBuildAliases(source, stage);
	const selected = runtimeBuildLock(lock, "0.0.0-test");
	assert.equal(selected.manifest.dependencies["hosted-git-info"], "9.0.3");
	assert.equal(selected.lock.packages["node_modules/hosted-git-info"].version, "9.0.3");
	assert.equal(selected.lock.packages["node_modules/lru-cache"].version, "11.4.0");
	assert.equal(
		selected.lock.packages["node_modules/@earendil-works/pi-coding-agent/node_modules/hosted-git-info"],
		undefined,
	);
	for (const key of Object.keys(selected.lock.packages)) {
		if (/^node_modules\/(proper-lockfile|graceful-fs|retry|signal-exit)(\/|$)/.test(key))
			await cp(join(root, key), join(stage, key), { recursive: true });
	}
	await cp(dirname(semverPath), aliases.semver, { recursive: true });
	await cp(markedPath, aliases.marked, { recursive: true });
	await cp(jsoncPath, join(stage, "node_modules/percho-jsonc-parser-build"), { recursive: true });
	const typeboxKey = lock.packages["packages/backend/node_modules/typebox"]
		? "packages/backend/node_modules/typebox"
		: "node_modules/typebox";
	await cp(join(root, typeboxKey), aliases.typebox, { recursive: true });
	await cp(
		join(root, "node_modules/@earendil-works/pi-mcp"),
		join(stage, "node_modules/@earendil-works/pi-mcp"),
		{ recursive: true },
	);
	await writeFile(
		join(source, "entry.ts"),
		`
		import { isNewerVersion } from "./packages/shared/src/packages";
		import { Type } from "typebox";
		import { parse as parseJsonc } from "jsonc-parser";
		import { marked } from "marked";
		export const media = marked.lexer("![cover](./cover.png)")[0].tokens[0];
		import lockfile from "proper-lockfile";
		export const canLock = typeof lockfile.lock === "function";
		export const acquire = lockfile.lock;
		import { isMcpServerOverride, mcpNamespace } from "@earendil-works/pi-mcp";
		export const namespace = mcpNamespace("my-server");
		export const override = isMcpServerOverride({ enabled: false });
		export const newer = isNewerVersion("1.2.0", "1.2.0-beta.1");
		export const schema = Type.Object({ version: Type.String() });
		export const jsonc = parseJsonc('{ "accept": "*/*", /* comment */ }', [], { allowTrailingComma: true });
	`,
	);
	const outfile = join(stage, "check.mjs");
	const options = {
		absWorkingDir: source,
		entryPoints: ["entry.ts"],
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		outfile,
		external: Object.keys(selected.manifest.dependencies),
		logLevel: "silent",
		plugins: [
			{
				name: "no-checkout-dependencies",
				setup(builder) {
					// CI masks checkout node_modules. Do not let local ancestor installs hide a missing alias.
					builder.onResolve(
						{ filter: /^(semver|typebox|jsonc-parser|marked|proper-lockfile|@earendil-works\/pi-mcp)(\/|$)/ },
						async (args) => {
							if (args.pluginData?.checked) return;
							const resolved = await builder.resolve(args.path, {
								resolveDir: args.resolveDir,
								kind: args.kind,
								pluginData: { checked: true },
							});
							if (
								!resolved.external &&
								!resolved.errors.length &&
								relative(stage, resolved.path).startsWith("..")
							) {
								return { errors: [{ text: `Outside isolated install: ${args.path}` }] };
							}
							return resolved;
						},
					);
				},
			},
		],
	};
	for (const name of ["semver", "jsonc-parser", "marked"]) {
		const incomplete = { ...aliases };
		delete incomplete[name];
		await assert.rejects(
			build({ ...options, alias: incomplete }),
			/Could not resolve|Outside isolated install/,
		);
	}
	await assert.rejects(
		build({
			...options,
			alias: aliases,
			external: options.external.filter((name) => name !== "proper-lockfile"),
		}),
		/Could not resolve|Outside isolated install/,
	);
	await build({ ...options, alias: aliases });
	// CommonJS lockfile stays a runtime dependency; build-only aliases must still be removable.
	for (const name of [
		"@earendil-works/pi-mcp",
		"percho-semver-build",
		"percho-typebox-build",
		"percho-jsonc-parser-build",
		"percho-marked-build",
	])
		await rm(join(stage, "node_modules", name), { recursive: true, force: true });
	const runtimeRequire = createRequire(outfile);
	assert.equal(relative(stage, runtimeRequire.resolve("proper-lockfile")).startsWith(".."), false);
	const result = await import(pathToFileURL(outfile).href);
	assert.equal(result.canLock, true);
	const release = await result.acquire(join(stage, "channel.json"), { realpath: false });
	await release();
	assert.equal(result.newer, true);
	assert.equal(result.schema.type, "object");
	assert.equal(result.namespace, "mcp__my_server");
	assert.equal(result.override, true);
	assert.deepEqual(result.jsonc, { accept: "*/*" });
	assert.equal(result.media.type, "image");
	assert.equal(result.media.href, "./cover.png");
});

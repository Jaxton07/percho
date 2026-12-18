// Loaded through the isolated native Electron main inspector. All SDK imports must
// point into its app.asar, not the verification runner's workspace dependencies.
const assert = require("node:assert/strict");
const { mkdir, readFile, realpath, rm, writeFile } = require("node:fs/promises");
const { createRequire, syncBuiltinESMExports } = require("node:module");
const { homedir, tmpdir } = require("node:os");
const { join, sep } = require("node:path");
const { pathToFileURL, fileURLToPath } = require("node:url");
const { app } = require("electron");

let session, mcpFile;
const errors = [];
const load = (path) => import(pathToFileURL(path).href);
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

async function verifyEnvironment({ paths, sdkVersion }) {
	assert.ok(app.isPackaged);
	assert.equal(await realpath(homedir()), paths.home, "Effective HOME");
	assert.equal(await realpath(tmpdir()), paths.tmp, "Effective TMPDIR");
	assert.equal(await realpath(app.getPath("userData")), paths.profile, "Effective desktop userData");
	const archive = join(process.resourcesPath, "app.asar");
	assert.equal(app.getAppPath(), archive);
	const sdkRoot = join(archive, "node_modules/@earendil-works/pi-coding-agent");
	const resources = join(process.resourcesPath, "pi-package");
	const metadata = await readJson(join(sdkRoot, "package.json"));
	assert.equal(metadata.version, sdkVersion, "Actually loaded SDK version");
	assert.equal(process.env.PI_PACKAGE_DIR, resources, "SDK resource override");
	assert.equal((await readJson(join(resources, "package.json"))).version, sdkVersion, "SDK resource version");
	const config = await load(join(sdkRoot, "dist/config.js"));
	assert.equal(await realpath(config.getAgentDir()), paths.agent, "Effective SDK agent root");
	assert.equal(config.getSessionsDir(), join(paths.agent, "sessions"), "Effective SDK sessions root");
	return { archive, sdkRoot, config };
}

async function start({ paths, sdkVersion, node, server }) {
	const { archive, sdkRoot, config } = await verifyEnvironment({ paths, sdkVersion });
	const entry = join(sdkRoot, "dist/index.js");
	const sdk = await load(entry);
	const ai = await load(join(archive, "node_modules/@earendil-works/pi-ai/dist/index.js"));
	const sdkRequire = createRequire(entry);
	for (const artifact of ["quickjs-wasi/quickjs.wasm", "@silvia-odwyer/photon-node/photon_rs_bg.wasm"]) {
		const wasm = sdkRequire.resolve(artifact);
		assert.ok(wasm.startsWith(`${archive}${sep}`), `Unpackaged dependency: ${wasm}`);
		assert.equal((await readFile(wasm)).subarray(0, 4).toString("hex"), "0061736d");
	}
	const threads = require("node:worker_threads");
	const Worker = threads.Worker;
	const workers = [];
	let imageReplies = 0;
	threads.Worker = class extends Worker {
		constructor(specifier, ...options) {
			super(specifier, ...options);
			workers.push(specifier instanceof URL ? fileURLToPath(specifier) : specifier);
			this.on("message", (value) => {
				if (value?.type === "pi:image-resize-response" && !value.error) imageReplies++;
			});
		}
	};
	syncBuiltinESMExports();
	try {
		await mkdir(config.getSessionsDir(), { mode: 0o700, recursive: true });
		const sessionManager = sdk.SessionManager.create(paths.project, config.getSessionsDir());
		assert.equal(await realpath(sessionManager.getSessionDir()), join(paths.agent, "sessions"));
		mcpFile = join(paths.agent, "mcp.json");
		await writeFile(
			mcpFile,
			JSON.stringify({
				mcpServers: { fixture: { command: node, args: [server], exposure: "codemode" } },
			}),
			{ flag: "wx", mode: 0o600 },
		);
		const settingsManager = sdk.SettingsManager.inMemory({
			cacheWarming: "off",
			compaction: { enabled: false },
		});
		const resourceLoader = new sdk.DefaultResourceLoader({
			cwd: paths.project,
			agentDir: paths.agent,
			settingsManager,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			extensionFactories: [
				{ name: "mcp", factory: sdk.createMcpExtension() },
				{ name: "codemode", factory: sdk.createCodemodeExtension() },
			],
		});
		await resourceLoader.reload();
		assert.deepEqual(resourceLoader.getExtensions().errors, []);
		const model = {
			id: "fixture",
			name: "Packaged smoke",
			provider: "fixture",
			api: "openai-completions",
			baseUrl: "http://127.0.0.1:1",
			input: ["text"],
			reasoning: false,
			contextWindow: 128000,
			maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		({ session } = await sdk.createAgentSession({
			cwd: paths.project,
			agentDir: paths.agent,
			model,
			settingsManager,
			resourceLoader,
			sessionManager,
			modelRuntime: {
				getModel: () => model,
				hasConfiguredAuth: () => true,
				checkAuth: async () => ({ type: "api_key", key: "isolated-fixture" }),
				getAuth: async () => undefined,
			},
		}));
		await session.bindExtensions({ mode: "sdk", onError: (error) => errors.push(error) });
		let call = true;
		session.agent.streamFunction = () => {
			const stream = ai.createAssistantMessageEventStream();
			const message = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				stopReason: call ? "toolUse" : "stop",
				content: call
					? [
							{
								type: "toolCall",
								id: "packaged-mcp-call",
								name: "codemode",
								arguments: {
									code: 'text((await tools.mcp__fixture__echo({text:"PACKAGED_MCP"})).content[0].text);',
								},
							},
						]
					: [{ type: "text", text: "done" }],
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			call = false;
			stream.push({ type: "done", reason: message.stopReason, message });
			return stream;
		};
		await session.prompt("Call the packaged SDK's isolated MCP fixture");
		const result = session.messages.findLast((message) => message.role === "toolResult");
		assert.equal(result?.toolName, "codemode", JSON.stringify(session.messages));
		assert.equal(result.isError, false, JSON.stringify(result.content));
		assert.match(JSON.stringify(result.content), /ok:.*PACKAGED_MCP/);
		assert.ok(
			workers.includes(join(archive, "node_modules/@earendil-works/pi-codemode/dist/runtime/worker.js")),
			`Missing packaged codemode worker: ${workers.join(", ")}`,
		);
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGNgrPsPRwzEcQBdMhfh6HhcMAAAAABJRU5ErkJggg==",
			"base64",
		);
		const resized = await sdk.resizeImage(png, "image/png", { maxWidth: 2, maxHeight: 2 });
		assert.equal(resized?.width, 2);
		assert.equal(resized?.height, 2);
		assert.equal(imageReplies, 1, "Photon work must complete in the worker, not fall back");
		assert.ok(workers.includes(join(sdkRoot, "dist/utils/image-resize-worker.js")));
		assert.deepEqual(errors, []);
		return { sdkVersion, codemodeWorkerWasm: true, mcpStdio: true, photonWorkerWasm: true };
	} finally {
		threads.Worker = Worker;
		syncBuiltinESMExports();
	}
}

async function shutdown() {
	const start = performance.now();
	try {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		assert.deepEqual(
			errors.filter((error) => error.event === "session_shutdown"),
			[],
		);
		return performance.now() - start;
	} finally {
		session.dispose();
		session = undefined;
		await rm(mcpFile);
	}
}
module.exports = {
	start,
	shutdown,
	verifyEnvironment: async (args) => {
		await verifyEnvironment(args);
		return true;
	},
};

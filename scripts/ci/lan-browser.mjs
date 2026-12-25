import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runProcess } from "../performance/process.mjs";
import { connect } from "../session-rendering-cdp.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const root = join(repo, ".local/tmp/general-optimization/delivery");
const suites = ["ChatView", "FloatingComposer", "SessionDrawer"].map((name) => `${name}.browser.test.mjs`);

export async function isolatedBrowserRun() {
	const agent = process.env.PI_CODING_AGENT_DIR;
	assert(agent && isAbsolute(agent), "Run the LAN browser suites with npm run test:lan-browser");
	const instance = dirname(agent);
	assert.equal(await realpath(root), root);
	assert.equal(dirname(instance), root);
	assert.match(basename(instance), /^lan-browser-/);
	assert.equal(agent, join(instance, "agent"));
	assert.equal(await realpath(agent), agent);
	const { getAgentDir, getSessionsDir } = await import(
		/* @vite-ignore */ new URL(
			"../../node_modules/@earendil-works/pi-coding-agent/dist/config.js",
			import.meta.url,
		).href
	);
	assert.equal(await realpath(getAgentDir()), agent);
	assert.equal(await realpath(getSessionsDir()), join(agent, "sessions"));
	return instance;
}

// Restrict real LAN HTTP/SSE fixtures to loopback without changing production listeners.
export function loopbackHttp(http) {
	return {
		...http,
		createServer(...args) {
			const server = http.createServer(...args);
			const listen = server.listen.bind(server);
			server.listen = (port, host) => {
				assert.equal(host, "0.0.0.0");
				return listen(port, "127.0.0.1");
			};
			return server;
		},
	};
}

export const isolatedChromeFlags = [
	"--headless=new",
	"--enable-automation",
	"--no-first-run",
	"--disable-background-networking",
	"--disable-component-update",
	"--disable-sync",
	"--disable-breakpad",
	// This test-only switch crashes Chrome's Linux network service (net::ERR_ABORTED).
	...(process.platform === "darwin" ? ["--disable-crashpad-for-testing"] : []),
	"--use-mock-keychain",
	"--no-proxy-server",
	"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
	"--remote-debugging-port=0",
];

export async function connectLanPage(browser, profile) {
	// The first cold launch on a hosted runner can take longer than a page interaction.
	const deadline = Date.now() + 20_000;
	const portFile = join(profile, "DevToolsActivePort");
	let port;
	while (!port) {
		if (browser.exitCode !== null || browser.signalCode !== null)
			throw new Error(`Chrome exited before DevTools was ready: ${browser.signalCode ?? browser.exitCode}`);
		if (Date.now() >= deadline) throw new Error("Chrome did not expose its DevTools port within 20s");
		try {
			const content = await readFile(portFile, "utf8");
			port = Number(content.match(/^(\d+)\n/)?.[1]);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		if (!port) await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return connect(port, {
		select: (target) => target.type === "page" && target.url === "about:blank",
		timeoutMs: 4000,
	});
}

export async function navigateLanPage(cdp, origin, token) {
	// CDP resolves even when Chrome replaces the document with a network error page.
	const { errorText } = await cdp.send("Page.navigate", { url: `${origin}/?t=${encodeURIComponent(token)}` });
	if (errorText) throw new Error(`LAN navigation failed: ${errorText}`);
	// A successful navigation response can precede the renderer committing the new document.
	const deadline = Date.now() + 4000;
	while ((await cdp.eval("location.origin")) !== origin) {
		if (Date.now() >= deadline) {
			const { frameTree } = await cdp.send("Page.getFrameTree");
			throw new Error(
				`LAN page did not commit: ${new URL(frameTree.frame.url).protocol} (expected ${origin})`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	// The fixture is the first page of a visit. A horizontal swipe must not go back to about:blank.
	await cdp.send("Page.resetNavigationHistory");
}

export function verifyBrowserReport(report) {
	const results = report.testResults ?? [];
	const counts = { passed: 0, skipped: 0, failed: 0 };
	for (const result of results) {
		for (const test of result.assertionResults) {
			if (test.status === "passed") counts.passed++;
			else if (["pending", "skipped", "todo", "disabled"].includes(test.status)) counts.skipped++;
			else counts.failed++;
		}
	}
	console.log(
		`LAN browser cases: ${counts.passed} passed, ${counts.skipped} skipped, ${counts.failed} failed`,
	);
	assert.equal(report.success, true, "Browser test run was not successful");
	assert.deepEqual(results.map(({ name }) => basename(name)).sort(), suites.toSorted());
	for (const result of results) {
		assert(
			result.assertionResults.some(({ status }) => status === "passed"),
			`${result.name} ran no cases`,
		);
	}
	assert.equal(counts.skipped + counts.failed, 0, "Every selected browser case must pass");
	return counts;
}

async function main() {
	assert(
		["linux", "darwin"].includes(process.platform),
		"The isolated LAN browser launcher needs Linux or macOS",
	);
	const chrome = process.env.PERCHO_LAN_CHROME;
	assert(chrome && isAbsolute(chrome), "Set PERCHO_LAN_CHROME to the absolute path of a Chrome executable");
	await access(chrome, constants.X_OK);
	const vitest = join(repo, "node_modules/vitest/vitest.mjs");
	await access(vitest, constants.R_OK);
	await mkdir(root, { recursive: true, mode: 0o700 });
	assert.equal(
		await realpath(root),
		root,
		"LAN browser scratch root must not resolve outside the repository",
	);
	const dir = await mkdtemp(join(root, "lan-browser-"));
	const logFile = join(dir, "vitest.log");
	const reportFile = join(dir, "vitest.json");
	const agent = join(dir, "agent");
	const abort = new AbortController();
	const interrupt = () => abort.abort(new Error("LAN browser check interrupted"));
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	let cleanupFailed = false;
	try {
		await mkdir(join(agent, "sessions"), { recursive: true, mode: 0o700 });
		let executionError;
		try {
			await runProcess({
				cwd: join(repo, "packages/desktop"),
				args: [
					vitest,
					"run",
					...suites,
					"--maxWorkers=1",
					"--reporter=default",
					"--reporter=json",
					`--outputFile.json=${reportFile}`,
				],
				env: {
					...process.env,
					PI_CODING_AGENT_DIR: agent,
					PERCHO_LAN_CHROME: chrome,
					// Linux Crashpad stores reports under XDG config, outside --user-data-dir.
					XDG_CONFIG_HOME: join(dir, "config"),
				},
				logFile,
				signal: abort.signal,
				timeoutMs: 240_000,
			});
		} catch (error) {
			executionError = error;
			cleanupFailed = error.cleanupResult?.completed === false;
		}
		try {
			verifyBrowserReport(JSON.parse(await readFile(reportFile, "utf8")));
		} catch (error) {
			throw executionError ?? error;
		}
		if (executionError) throw executionError;
	} catch (error) {
		const log = await readFile(logFile, "utf8").catch(() => "");
		if (log) console.error(log);
		throw error;
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
		// Remove all profiles only after runProcess has reaped the browser process group.
		if (!cleanupFailed) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	await main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const script = resolve("scripts/ci/pr-route.mjs");
const tempRoot = resolve(".local/tmp/general-optimization/delivery/ci-policy");
mkdirSync(tempRoot, { recursive: true });

function fixture(run) {
	const dir = mkdtempSync(join(tempRoot, "git-"));
	const env = {
		...process.env,
		HOME: dir,
		XDG_CONFIG_HOME: dir,
		GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env }).trim();
	const put = (path, content = "content") => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	};
	try {
		git("init", "-q", "--template=");
		git("config", "user.email", "test@example.invalid");
		git("config", "user.name", "Test");
		put("seed", "base");
		git("add", ".");
		git("commit", "-qm", "base");
		const base = git("rev-parse", "HEAD");
		run({ dir, env, git, put, base });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
function route(f, event = {}, eventName = "pull_request") {
	const head = f.git("rev-parse", "HEAD");
	const eventPath = join(f.dir, "event.json"),
		output = join(f.dir, "output"),
		summary = join(f.dir, "summary");
	writeFileSync(
		eventPath,
		JSON.stringify({ pull_request: { base: { sha: f.base }, head: { sha: head }, labels: [], ...event } }),
	);
	const result = spawnSync(process.execPath, [script], {
		cwd: f.dir,
		encoding: "utf8",
		env: {
			...f.env,
			GITHUB_EVENT_NAME: eventName,
			GITHUB_EVENT_PATH: eventPath,
			GITHUB_OUTPUT: output,
			GITHUB_STEP_SUMMARY: summary,
			GITHUB_SHA: head,
		},
	});
	return { ...result, output: readFileSync(output, "utf8"), summary: readFileSync(summary, "utf8"), head };
}

for (const path of [
	"new-area/readme.md",
	"docs/new-guide.md",
	"docs/assets/img/unknown.png",
	"packages/desktop/src/renderer/src/components/new-area/view.tsx",
	"package-lock.json",
	"packages/desktop/package.json",
	"packages/desktop/test/other-sdk-contract.test.ts",
	"packages/desktop/src/renderer/src/components/settings/providers/LoginDialog.tsx",
	"packages/desktop/resources/ui-plugins/SPEC.md",
	"packages/desktop/src/renderer/src/components/session/UpdateButton.tsx",
	"packages/desktop/src/renderer/src/styles/startup.css",
	"services/usage-worker/wrangler.toml",
	"packages/shared/src/remote-runtime.ts",
	"LICENSE",
	"packages/backend/src/tools/channels/worker.ts",
	"packages/shared/src/transcript/index.ts",
	"packages/backend/src/json-store.ts",
	"packages/backend/src/session-registry.ts",
	"packages/shared/src/index.ts",
	".github/workflows/ci.yml",
	"scripts/ci/pr-route.mjs",
]) {
	test(`unknown or risky ${path} forces full even mixed with docs`, () =>
		fixture((f) => {
			f.put("README.md");
			f.put(path);
			f.git("add", ".");
			f.git("commit", "-qm", "mixed");
			const result = route(f);
			assert.equal(result.status, 0, result.stderr);
			assert.match(result.output, /^route=full$/m);
		}));
}

// Replay the changed paths from #233 and #236 without requiring their commits in the checkout.
const providers = "packages/desktop/src/renderer/src/components/settings/providers";
const modelContract = "packages/desktop/test/model-thinking-sdk-contract.test.ts";
for (const [name, paths, expectedRoute, desktopBuild, lanBrowser = false] of [
	[
		"model thinking editor (#233)",
		[
			`${providers}/CustomProviderForm.test.tsx`,
			`${providers}/ModelRowsEditor.tsx`,
			`${providers}/ThinkingLevelsEditor.tsx`,
			`${providers}/model-rows.test.ts`,
			`${providers}/model-rows.ts`,
			"packages/desktop/src/renderer/src/i18n/en.ts",
			"packages/desktop/src/renderer/src/i18n/zh.ts",
			modelContract,
		],
		"standard",
		true,
	],
	["model contract test alone", [modelContract], "standard", false],
	[
		"renderer dependency change (#236)",
		["docs/build-release.md", "package-lock.json", "packages/desktop/package.json"],
		"full",
		true,
		true,
	],
]) {
	test(`${name}: ${expectedRoute}, desktop_build=${desktopBuild}`, () =>
		fixture((f) => {
			for (const path of paths) f.put(path);
			f.git("add", ".");
			f.git("commit", "-qm", name);
			const result = route(f);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(
				result.output.trim(),
				`route=${expectedRoute}\ndesktop_build=${desktopBuild}\nlan_browser=${lanBrowser}`,
			);
		}));
}

test("session interaction layout changes use standard with desktop build", () =>
	fixture((f) => {
		for (const path of [
			"packages/desktop/src/renderer/src/components/session/AskUserCard.test.tsx",
			"packages/desktop/src/renderer/src/components/session/AskUserCard.tsx",
			"packages/desktop/src/renderer/src/components/session/InteractionDock.tsx",
		])
			f.put(path);
		f.git("add", ".");
		f.git("commit", "-qm", "session UI");
		const result = route(f);
		assert.match(result.output, /^route=standard$/m);
		assert.match(result.output, /^desktop_build=true$/m);
	}));

for (const path of [
	"packages/desktop/src/renderer/src/components/channels/ChannelView.tsx",
	"packages/desktop/src/renderer/src/components/session-search/SessionSearchDialog.tsx",
	"packages/desktop/src/renderer/src/styles/globals.css",
	"packages/desktop/src/renderer/src/styles/typography.css",
]) {
	test(`ordinary UI ${path} builds desktop`, () =>
		fixture((f) => {
			f.put(path);
			f.git("add", ".");
			f.git("commit", "-qm", "UI");
			const result = route(f);
			assert.match(result.output, /^route=standard$/m);
			assert.match(result.output, /^desktop_build=true$/m);
		}));
}

for (const path of ["services/usage-worker/src/index.js", "services/usage-worker/index.test.mjs"]) {
	test(`independent usage worker ${path} does not build desktop`, () =>
		fixture((f) => {
			f.put(path);
			f.git("add", ".");
			f.git("commit", "-qm", "worker");
			const result = route(f);
			assert.match(result.output, /^route=standard$/m);
			assert.match(result.output, /^desktop_build=false$/m);
		}));
}

const lanWeb = "packages/desktop/src/lan-web";
const lanChat = `${lanWeb}/src/components/ChatView.tsx`;
for (const path of [
	lanChat,
	`${lanWeb}/src/components/chat.css`,
	`${lanWeb}/index.html`,
	"packages/desktop/src/chat-presentation/use-activity-status-playback.ts",
	"packages/desktop/src/chat-presentation/subagent-avatar/SubagentAvatar.tsx",
	"packages/desktop/src/renderer/src/components/settings/SkillsPanel.tsx",
]) {
	test(`audited UI ${path} uses standard with a desktop build`, () =>
		fixture((f) => {
			f.put(path);
			f.git("add", ".");
			f.git("commit", "-qm", "UI");
			assert.equal(
				route(f).output.trim(),
				`route=standard\ndesktop_build=true\nlan_browser=${!path.includes("SkillsPanel")}`,
			);
		}));
}

test("known LAN browser and component tests do not require a desktop build", () =>
	fixture((f) => {
		f.put(`${lanWeb}/src/components/ChatView.browser.test.mjs`);
		f.put(`${lanWeb}/src/components/ChatView.reading.test.tsx`);
		f.git("add", ".");
		f.git("commit", "-qm", "LAN tests");
		assert.equal(route(f).output.trim(), "route=standard\ndesktop_build=false\nlan_browser=true");
	}));

for (const risky of [
	"packages/backend/src/lan/server.ts",
	"packages/shared/src/lan.ts",
	"package-lock.json",
	"packages/desktop/electron-builder.yml",
	"scripts/build-remote-runtime.mjs",
	`${lanWeb}/vite.config.ts`,
	`${lanWeb}/public/manifest.webmanifest`,
	`${lanWeb}/src/components/Unreviewed.tsx`,
]) {
	test(`LAN UI mixed with ${risky} still uses full validation`, () =>
		fixture((f) => {
			f.put(lanChat);
			f.put(risky);
			f.git("add", ".");
			f.git("commit", "-qm", "mixed LAN changes");
			assert.equal(route(f).output.trim(), "route=full\ndesktop_build=true\nlan_browser=true");
		}));
}

test("ordinary test-only change does not require desktop build", () =>
	fixture((f) => {
		f.put("packages/desktop/src/renderer/src/components/chat/corner-stack-layout.test.ts");
		f.git("add", ".");
		f.git("commit", "-qm", "test");
		const result = route(f);
		assert.match(result.output, /^route=standard$/m);
		assert.match(result.output, /^desktop_build=false$/m);
	}));

test("shared IPC contract requires full validation", () =>
	fixture((f) => {
		f.put("packages/shared/src/ipc-channels.ts");
		f.git("add", ".");
		f.git("commit", "-qm", "contract");
		assert.match(route(f).output, /^route=full$/m);
	}));

test("all commits are classified, not only the last", () =>
	fixture((f) => {
		f.put("packages/desktop/src/renderer/src/components/chat/Layout.tsx");
		f.git("add", ".");
		f.git("commit", "-qm", "UI");
		f.put("README.md");
		f.git("add", ".");
		f.git("commit", "-qm", "docs");
		assert.match(route(f).output, /^route=standard$/m);
	}));

test("fork PR uses the same ordinary route", () =>
	fixture((f) => {
		f.put("packages/desktop/src/renderer/src/components/chat/Layout.tsx");
		f.git("add", ".");
		f.git("commit", "-qm", "UI");
		const result = route(f, { head: { sha: f.git("rev-parse", "HEAD"), repo: { fork: true } } });
		assert.match(result.output, /^route=standard$/m);
	}));

test("main push always selects full", () =>
	fixture((f) => {
		f.put("README.md");
		f.git("add", ".");
		f.git("commit", "-qm", "docs");
		assert.equal(route(f, {}, "push").output.trim(), "route=full\ndesktop_build=true\nlan_browser=true");
	}));

test("full label upgrades a fork PR and appears in the summary", () =>
	fixture((f) => {
		f.put("README.md");
		f.git("add", ".");
		f.git("commit", "-qm", "docs");
		const result = route(f, {
			labels: [{ name: "ci:full" }],
			head: { sha: f.git("rev-parse", "HEAD"), repo: { fork: true } },
		});
		assert.match(result.output, /^route=full$/m);
		assert.match(result.summary, /ci:full/);
	}));

test("missing base falls back to full", () =>
	fixture((f) => {
		f.put("README.md");
		f.git("add", ".");
		f.git("commit", "-qm", "docs");
		assert.match(route(f, { base: { sha: "f".repeat(40) } }).output, /^route=full$/m);
	}));

test("empty diff falls back to full", () =>
	fixture((f) => {
		assert.match(route(f).output, /^route=full$/m);
	}));

test("deleted packaged resource is full", () =>
	fixture((f) => {
		f.put("packages/desktop/resources/icon.png");
		f.git("add", ".");
		f.git("commit", "-qm", "resource");
		f.base = f.git("rev-parse", "HEAD");
		f.git("rm", "-q", "packages/desktop/resources/icon.png");
		f.git("commit", "-qm", "delete");
		assert.match(route(f).output, /^route=full$/m);
	}));

test("rename from packaged resource to docs examines both paths", () =>
	fixture((f) => {
		f.put("packages/desktop/resources/icon.png");
		f.git("add", ".");
		f.git("commit", "-qm", "resource");
		f.base = f.git("rev-parse", "HEAD");
		f.git("mv", "packages/desktop/resources/icon.png", "README.md");
		f.git("commit", "-qm", "rename");
		assert.match(route(f).output, /^route=full$/m);
	}));

test("known documentation routes as docs", () =>
	fixture((f) => {
		f.put("docs/architecture.md");
		f.git("add", ".");
		f.git("commit", "-qm", "docs");
		assert.match(route(f).output, /^route=docs$/m);
	}));

test("renderer layout change uses standard with desktop build", () =>
	fixture((f) => {
		f.put("packages/desktop/src/renderer/src/components/chat/Layout.tsx");
		f.git("add", ".");
		f.git("commit", "-qm", "UI");
		const result = route(f);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.output, /^route=standard$/m);
		assert.match(result.output, /^desktop_build=true$/m);
	}));

test("README community image follows the docs route", () =>
	fixture((f) => {
		f.put("docs/assets/img/percho-wechat-group.jpg");
		f.git("add", ".");
		f.git("commit", "-qm", "docs");
		const result = route(f);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.output.trim(), "route=docs\ndesktop_build=false\nlan_browser=false");
		assert.match(result.summary, new RegExp(result.head));
	}));

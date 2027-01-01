import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const git = (...args) =>
	execFileSync("git", args, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
const docs = new Set([
	"README.md",
	"README.zh.md",
	"CONTRIBUTING.md",
	"GLOSSARY.md",
	"SECURITY.md",
	"docs/INDEX.md",
	"docs/PITFALLS.md",
	"docs/WINDOWS-UPDATES.md",
	"docs/architecture.md",
	"docs/build-release.md",
	"docs/extension-ui.md",
	"docs/local-agent-storage.md",
	"docs/performance-testing.md",
	"docs/release.md",
	"docs/sdk.md",
	"docs/session-images.md",
	"docs/ssh-remote.md",
	"docs/ui-debugging.md",
	"docs/ui.md",
	"docs/agents/domain.md",
	"docs/agents/issue-tracker.md",
	"docs/agents/triage-labels.md",
	"docs/assets/img/percho-wechat-group.jpg",
]);
const standardDirs = new Set([
	"packages/desktop/src/renderer/src/components/channels",
	"packages/desktop/src/renderer/src/components/session-search",
	"packages/desktop/src/renderer/src/components/chat",
	"packages/desktop/src/renderer/src/components/chat/chart",
	"packages/desktop/src/renderer/src/components/chat/subagent-avatar",
	"packages/desktop/src/chat-presentation/subagent-avatar",
	"packages/desktop/src/renderer/src/components/composer",
	"packages/desktop/src/renderer/src/components/diff",
	"packages/desktop/src/renderer/src/components/icons",
	"packages/desktop/src/renderer/src/components/ui",
	"packages/desktop/src/renderer/src/i18n",
]);
// The LAN Vite entry produces the single HTML inlined by desktop main. Keep this
// list explicit: build configs, public assets, and generated files still go full.
const lanWebFiles = [
	"index.html",
	"src/App.test.tsx",
	"src/App.tsx",
	"src/NewSessionDraft.test.tsx",
	"src/drafts.ts",
	"src/empty-stub.ts",
	"src/i18n.ts",
	"src/lan-navigation.ts",
	"src/main.tsx",
	"src/navigation-i18n.ts",
	"src/shell.css",
	"src/store-pure.test.ts",
	"src/store-pure.ts",
	"src/store.ts",
	"src/styles.css",
	"src/subagent-stream.ts",
	"src/components/BackToLatestButton.tsx",
	"src/components/ChatProgress.tsx",
	"src/components/ChatView.browser.test.mjs",
	"src/components/ChatView.reading.test.tsx",
	"src/components/ChatView.tsx",
	"src/components/Composer.tsx",
	"src/components/FloatingComposer.browser.test.mjs",
	"src/components/GoalPanel.tsx",
	"src/components/ImageTiles.test.tsx",
	"src/components/ImageTiles.tsx",
	"src/components/Markdown.tsx",
	"src/components/MessageItem.tsx",
	"src/components/MetaGroup.test.tsx",
	"src/components/MetaGroup.tsx",
	"src/components/NewSessionDraft.tsx",
	"src/components/PermissionCard.tsx",
	"src/components/SessionDrawer.browser.test.mjs",
	"src/components/SessionDrawer.tsx",
	"src/components/SessionList.test.tsx",
	"src/components/SessionList.tsx",
	"src/components/SubagentCard.test.tsx",
	"src/components/SubagentCard.tsx",
	"src/components/SubagentInspection.test.tsx",
	"src/components/SubagentInspection.tsx",
	"src/components/TodoPanel.tsx",
	"src/components/TokenGate.tsx",
	"src/components/ToolCard.tsx",
	"src/components/chat-copy.ts",
	"src/components/chat-progress.css",
	"src/components/chat.css",
	"src/components/icons.tsx",
	"src/components/image-tiles.css",
	"src/components/meta-status.css",
	"src/components/new-session-copy.ts",
	"src/components/new-session-draft.css",
	"src/components/session-drawer.css",
	"src/components/session-navigation.css",
	"src/components/subagent-copy.ts",
	"src/components/subagents.css",
	"src/components/use-chat-reading.ts",
	"src/components/use-composer-input-size.ts",
	"src/components/use-lan-subagent-inspection.tsx",
	"src/components/use-session-drawer-swipe.ts",
	"src/components/use-shown-working.ts",
].map((path) => `packages/desktop/src/lan-web/${path}`);
const standardFiles = new Set([
	...lanWebFiles,
	// Presentation reused by the LAN and desktop renderers, not the runtime packages.
	"packages/desktop/src/chat-presentation/activity-status.ts",
	"packages/desktop/src/chat-presentation/ComposeIcon.tsx",
	"packages/desktop/src/chat-presentation/labels.ts",
	"packages/desktop/src/chat-presentation/messages.ts",
	"packages/desktop/src/chat-presentation/use-activity-status-playback.ts",
	"packages/desktop/src/renderer/src/components/session/AskUserCard.tsx",
	"packages/desktop/src/renderer/src/components/session/AskUserCard.test.tsx",
	"packages/desktop/src/renderer/src/components/session/InteractionDock.tsx",
	"packages/desktop/src/renderer/src/components/settings/SkillsPanel.test.tsx",
	"packages/desktop/src/renderer/src/components/settings/SkillsPanel.tsx",
	"packages/desktop/src/renderer/src/components/settings/providers/CustomProviderForm.test.tsx",
	"packages/desktop/src/renderer/src/components/settings/providers/ModelRowsEditor.tsx",
	"packages/desktop/src/renderer/src/components/settings/providers/ThinkingLevelsEditor.tsx",
	"packages/desktop/src/renderer/src/components/settings/providers/model-rows.test.ts",
	"packages/desktop/src/renderer/src/components/settings/providers/model-rows.ts",
	"packages/desktop/test/model-thinking-sdk-contract.test.ts",
	"packages/desktop/src/renderer/src/styles/globals.css",
	"packages/desktop/src/renderer/src/styles/typography.css",
	"packages/desktop/src/renderer/src/styles/typography.test.ts",
	"services/usage-worker/src/index.js",
	"services/usage-worker/index.test.mjs",
]);
function isStandard(path) {
	const slash = path.lastIndexOf("/");
	const dir = path.slice(0, slash),
		name = path.slice(slash + 1);
	return standardFiles.has(path) || (standardDirs.has(dir) && /\.(?:ts|tsx|css)$/.test(name));
}
function touchesLanBrowser(path) {
	return (
		/^(?:packages\/desktop\/src\/(?:lan-web|chat-presentation)\/|packages\/backend\/(?:src\/lan\/|test\/lan-)|packages\/shared\/)/.test(
			path,
		) ||
		/^(?:scripts\/ci\/lan-browser(?:\.test)?\.mjs|scripts\/session-rendering-cdp\.mjs|scripts\/performance\/process\.mjs|\.github\/workflows\/(?:ci|source-validation)\.yml|packages\/desktop\/package\.json|package(?:-lock)?\.json)$/.test(
			path,
		)
	);
}
let route = "full",
	desktopBuild = true,
	lanBrowser = true,
	reason = "Non-PR runs always use full validation.";
let head = process.env.GITHUB_SHA || "unknown";
try {
	if (process.env.GITHUB_EVENT_NAME === "pull_request") {
		const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
		const pr = event.pull_request;
		head = pr.head.sha;
		const base = pr.base.sha;
		if (!/^[0-9a-f]{40,64}$/.test(base) || !/^[0-9a-f]{40,64}$/.test(head))
			throw new Error("Invalid PR base or head SHA");
		if (git("rev-parse", "--is-shallow-repository").trim() !== "false") throw new Error("Shallow history");
		const mergeBase = git("merge-base", base, head).trim();
		const raw = git("diff", "--no-ext-diff", "--name-status", "-z", "-M", mergeBase, head);
		if (!raw.endsWith("\0")) throw new Error("Empty or incomplete diff");
		const entries = raw.slice(0, -1).split("\0");
		const paths = [];
		for (let i = 0; i < entries.length; ) {
			const status = entries[i++];
			if (!/^(?:[AMDT]|R\d{1,3})$/.test(status)) throw new Error("Unknown diff status");
			const count = status.startsWith("R") ? 2 : 1;
			for (let j = 0; j < count; j++) {
				if (!entries[i]) throw new Error("Incomplete diff entry");
				paths.push(entries[i++]);
			}
		}
		lanBrowser = paths.some(touchesLanBrowser);
		if (pr.labels.some((label) => label.name === "ci:full"))
			reason = "The ci:full label requires full validation.";
		else if (paths.every((path) => docs.has(path))) {
			route = "docs";
			desktopBuild = false;
			reason = "All changed paths are verified documentation.";
		} else if (paths.every((path) => docs.has(path) || isStandard(path))) {
			route = "standard";
			desktopBuild = paths.some(
				(path) => path.startsWith("packages/desktop/") && !/\.(?:test|spec)\.[^.]+$/.test(path),
			);
			reason = "All changed paths are verified documentation or ordinary source/tests.";
		} else
			reason = `Requires full validation or is not recognized: ${JSON.stringify(paths.find((path) => !docs.has(path) && !isStandard(path)))}`;
	}
} catch (error) {
	route = "full";
	desktopBuild = true;
	lanBrowser = true;
	reason = `Could not reliably classify the change: ${error.message}`;
}
const plans = {
	docs: "Selected: lightweight change validation and check. Omitted: source tests, native checks, desktop build and installers. No installers expected.",
	standard:
		"Selected: source tests, performance, process cleanup, download service and native storage checks; desktop production build when needed. Omitted: runtime packages and installers. No installers expected.",
	full: "Selected: source and native checks, remote runtime validation, desktop packages and Beta bundle verification. Installers are expected only if full validation succeeds.",
};
if (!process.env.GITHUB_OUTPUT || !process.env.GITHUB_STEP_SUMMARY)
	throw new Error("Missing Actions output or summary file");
appendFileSync(
	process.env.GITHUB_OUTPUT,
	`route=${route}\ndesktop_build=${desktopBuild}\nlan_browser=${lanBrowser}\n`,
);
appendFileSync(
	process.env.GITHUB_STEP_SUMMARY,
	`## PR CI plan\n\n- PR head: ${head}\n- Workflow commit: ${process.env.GITHUB_SHA || "unknown"}\n- Route: **${route}**\n- Reason: ${reason}\n- Desktop production build: ${desktopBuild ? "yes" : "no"}\n- LAN browser regression: ${lanBrowser ? "yes" : "no"}\n\n${plans[route]}\n`,
);

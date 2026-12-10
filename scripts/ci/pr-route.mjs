import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const docs = new Set(['README.md', 'README.zh.md', 'CONTRIBUTING.md', 'GLOSSARY.md', 'SECURITY.md', 'LICENSE', 'docs/INDEX.md', 'docs/PITFALLS.md', 'docs/WINDOWS-UPDATES.md', 'docs/architecture.md', 'docs/build-release.md', 'docs/extension-ui.md', 'docs/local-agent-storage.md', 'docs/performance-testing.md', 'docs/release.md', 'docs/sdk.md', 'docs/session-images.md', 'docs/ssh-remote.md', 'docs/ui-debugging.md', 'docs/ui.md', 'docs/agents/domain.md', 'docs/agents/issue-tracker.md', 'docs/agents/triage-labels.md', 'docs/assets/img/percho-wechat-group.jpg']);
const standardDirs = new Set([
  'packages/backend/src', 'packages/backend/src/lan', 'packages/backend/src/mcp', 'packages/backend/src/packages', 'packages/backend/src/permissions', 'packages/backend/src/project', 'packages/backend/src/session', 'packages/backend/src/settings', 'packages/backend/src/tools', 'packages/backend/src/tools/channel-watch', 'packages/backend/src/tools/channels', 'packages/backend/src/tools/compaction-guard', 'packages/backend/src/tools/context-evaporation', 'packages/backend/src/tools/subagent', 'packages/backend/src/tools/webfetch', 'packages/backend/src/tools/websearch', 'packages/backend/test', 'packages/backend/test/fixtures', 'packages/backend/test/helpers',
  'packages/desktop/src/lan-web', 'packages/desktop/src/lan-web/src', 'packages/desktop/src/lan-web/src/components', 'packages/desktop/src/renderer', 'packages/desktop/src/renderer/src', 'packages/desktop/src/renderer/src/components', 'packages/desktop/src/renderer/src/components/channels', 'packages/desktop/src/renderer/src/components/chat', 'packages/desktop/src/renderer/src/components/chat/chart', 'packages/desktop/src/renderer/src/components/chat/history-image', 'packages/desktop/src/renderer/src/components/chat/subagent-avatar', 'packages/desktop/src/renderer/src/components/composer', 'packages/desktop/src/renderer/src/components/diff', 'packages/desktop/src/renderer/src/components/icons', 'packages/desktop/src/renderer/src/components/navigation', 'packages/desktop/src/renderer/src/components/remote', 'packages/desktop/src/renderer/src/components/session', 'packages/desktop/src/renderer/src/components/session-search', 'packages/desktop/src/renderer/src/components/settings', 'packages/desktop/src/renderer/src/components/settings/extensions', 'packages/desktop/src/renderer/src/components/settings/mcp', 'packages/desktop/src/renderer/src/components/settings/providers', 'packages/desktop/src/renderer/src/components/sidebar', 'packages/desktop/src/renderer/src/components/startup', 'packages/desktop/src/renderer/src/components/ui', 'packages/desktop/src/renderer/src/hooks', 'packages/desktop/src/renderer/src/i18n', 'packages/desktop/src/renderer/src/lib', 'packages/desktop/src/renderer/src/plugins', 'packages/desktop/src/renderer/src/stores', 'packages/desktop/src/renderer/src/styles',
  'packages/shared/src', 'packages/shared/src/transcript', 'services/usage-worker/src', 'services/usage-worker',
]);
function isStandard(path) {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash), name = path.slice(slash + 1);
  return standardDirs.has(dir) && /\.(?:ts|tsx|js|mjs|css|html)$/.test(name)
    && !/(?:remote|runtime|ssh|storage|sqlite|database|startup|updat|protocol|install|release|native|^ipc)/i.test(name);
}
let route = 'full', desktopBuild = true, reason = 'Non-PR runs always use full validation.';
let head = process.env.GITHUB_SHA || 'unknown';
try {
  if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const pr = event.pull_request;
    head = pr.head.sha;
    const base = pr.base.sha;
    if (!/^[0-9a-f]{40,64}$/.test(base) || !/^[0-9a-f]{40,64}$/.test(head)) throw new Error('Invalid PR base or head SHA');
    if (git('rev-parse', '--is-shallow-repository').trim() !== 'false') throw new Error('Shallow history');
    const mergeBase = git('merge-base', base, head).trim();
    const raw = git('diff', '--no-ext-diff', '--name-status', '-z', '-M', mergeBase, head);
    if (!raw || !raw.endsWith('\0')) throw new Error('Empty or incomplete diff');
    const entries = raw.slice(0, -1).split('\0');
    const paths = [];
    for (let i = 0; i < entries.length;) {
      const status = entries[i++];
      if (!/^(?:[AMDT]|R\d{1,3})$/.test(status)) throw new Error('Unknown diff status');
      const count = status.startsWith('R') ? 2 : 1;
      for (let j = 0; j < count; j++) {
        if (!entries[i]) throw new Error('Incomplete diff entry');
        paths.push(entries[i++]);
      }
    }
    if (pr.labels.some((label) => label.name === 'ci:full')) reason = 'The ci:full label requires full validation.';
    else if (paths.every((path) => docs.has(path))) { route = 'docs'; desktopBuild = false; reason = 'All changed paths are verified documentation.'; }
    else if (paths.every((path) => docs.has(path) || isStandard(path))) {
      route = 'standard';
      desktopBuild = paths.some((path) => path.startsWith('packages/') && !path.startsWith('packages/backend/test/') && !/\.(?:test|spec)\.[^.]+$/.test(path));
      reason = 'All changed paths are verified documentation or ordinary source/tests.';
    } else reason = `Requires full validation or is not recognized: ${JSON.stringify(paths.find((path) => !docs.has(path) && !isStandard(path)))}`;
  }
} catch (error) { route = 'full'; desktopBuild = true; reason = `Could not reliably classify the change: ${error.message}`; }
const plans = {
  docs: 'Selected: lightweight change validation and check. Omitted: source tests, native checks, desktop build and installers. No installers expected.',
  standard: 'Selected: source tests, performance, process cleanup, download service and native storage checks; desktop production build when needed. Omitted: runtime packages and installers. No installers expected.',
  full: 'Selected: source and native checks, remote runtime validation, desktop packages and Beta bundle verification. Installers are expected only if full validation succeeds.',
};
if (!process.env.GITHUB_OUTPUT || !process.env.GITHUB_STEP_SUMMARY) throw new Error('Missing Actions output or summary file');
appendFileSync(process.env.GITHUB_OUTPUT, `route=${route}\ndesktop_build=${desktopBuild}\n`);
appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## PR CI plan\n\n- PR head: ${head}\n- Workflow commit: ${process.env.GITHUB_SHA || 'unknown'}\n- Route: **${route}**\n- Reason: ${reason}\n- Desktop production build: ${desktopBuild ? 'yes' : 'no'}\n\n${plans[route]}\n`);

# Contributing

Thanks for your interest in contributing! This document covers the development workflow and the conventions that keep this project maintainable.

## Getting started

1. Fork the repository and clone your fork.
2. Install **Node.js >= 22.19**.
3. Install dependencies and start the app:

```bash
npm install
npm run dev
```

If you are in China and the Electron binary download stalls, set `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` first.

## Pull request workflow

1. Create a branch from `main` (`feat/...`, `fix/...`).
2. Make your changes.
3. Before opening the PR, make sure all of these pass locally:

```bash
npm run lint
npm run typecheck
test_root="$(pwd)/.local/tmp/contributing/$(date +%s)-$$"
export PI_CODING_AGENT_DIR="$test_root/agent"
mkdir -p "$PI_CODING_AGENT_DIR/sessions"
node --input-type=module -e '
  import { getAgentDir, getSessionsDir } from "./node_modules/@earendil-works/pi-coding-agent/dist/config.js";
  import { realpathSync } from "node:fs";
  const root = process.env.PI_CODING_AGENT_DIR;
  if (realpathSync(getAgentDir()) !== root || realpathSync(getSessionsDir()) !== root + "/sessions") process.exit(1);
' && npm run test
```

4. Open a PR against `main`. CI selects docs, standard, or full validation based on the complete diff; consult the run summary and ensure the workflow is green before merge. Docs-only PRs use lightweight checks, standard PRs run the source and native checks (and a desktop build when needed), and full PRs also verify installable Beta packages. A maintainer can request full validation by adding the `ci:full` label; maintainers must first create this label in the repository if it does not exist. Keeping the label applies full validation to later commits too.
5. PRs are merged with squash merge, so don't worry about a messy local history — but do write a clear PR title, since it becomes the commit message.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/): `feat: ...`, `fix: ...`, `refactor: ...`, `docs: ...`, `test: ...`, `chore: ...`.

## Project conventions

These are hard-won lessons — please follow them:

- **Formatting** is enforced by Biome: tabs, double quotes, line width 110. Run `npm run lint` instead of hand-formatting.
- **Renderer never imports Pi packages.** It only talks to the main process through `window.pi` (preload contextBridge). Invoke and subscription definitions live in `packages/shared/src/ipc-channels.ts`.
- **Production Pi SDK integration belongs in `packages/backend`.** Keep SDK lifecycle in `PiBackend`; domain modules import the types they need directly. Shared contracts may use type-only imports, never SDK runtime code. SDK versions are pinned — don't upgrade casually.
- **i18n**: all user-facing strings go through `useT()` and must be added to **both** the `zh` and `en` dictionaries in `packages/desktop/src/renderer/src/i18n/`.
- **Zustand selectors must return stable references** (module-level constants for empty values). Inline `?? []` creates a new array every call and causes infinite render loops.
- **Never commit API keys or secrets.** `models.json` uses environment variable references (`$AI_OPS_API_KEY`); keys live in your shell environment only.

## Architecture pointers

- Multi-session support: `SessionRegistry` (`packages/backend/src/session/registry.ts`) holds multiple `AgentSession` instances.
- Permission prompts are injected via `session.bindExtensions(...)` — only modify the `confirm` handler in `makeUiContext`, don't rewrite the whole UI context.
- The preload bundle must stay CJS (`format: "cjs"`, `index.cjs`) or sandboxed renderers won't load it.

## Releasing

Releases are built by GitHub Actions and published to GitHub Releases (macOS arm64/x64 dmg+zip, Windows x64 nsis+zip, Linux x64 AppImage):

1. Bump `version` in `packages/desktop/package.json` and commit.
2. `git tag vX.Y.Z && git push --tags`
3. The Release workflow builds both platforms and uploads the installers.

## Reporting bugs

Open an issue with the bug report template. Include your OS, app version, and steps to reproduce. Never paste API keys, session files, or `auth.json` contents into issues.

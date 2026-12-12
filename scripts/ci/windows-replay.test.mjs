import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("windows-replay.mjs", import.meta.url));
const sourceHead = "a".repeat(40);
const script = "b".repeat(40);
const currentBase = "c".repeat(40);
const repository = "example/project";
const created = "2026-01-02T00:00:30Z";
const candidate = {
	id: 401,
	name: "windows-candidate-123-2",
	expired: false,
	expires_at: "2099-01-02T00:00:30Z",
	digest: `sha256:${"d".repeat(64)}`,
	created_at: created,
};

function records() {
	const repo = { full_name: repository };
	const pr = { number: 42, base: { repo, sha: currentBase }, head: { repo, sha: script, ref: "fix" } };
	return {
		"pulls/42": pr,
		"actions/runs/123/attempts/2": {
			id: 123,
			run_attempt: 2,
			repository: repo,
			head_repository: repo,
			head_branch: "fix",
			event: "pull_request",
			path: ".github/workflows/ci.yml",
			status: "completed",
			conclusion: "failure",
			head_sha: sourceHead,
			pull_requests: [pr],
		},
		"actions/runs/123/attempts/2/jobs?per_page=100&page=1": {
			total_count: 1,
			jobs: [
				{
					name: "desktop / windows-build",
					steps: [
						{
							name: "Upload immutable candidate before acceptance",
							conclusion: "success",
							started_at: "2026-01-02T00:00:15Z",
							completed_at: "2026-01-02T00:00:45Z",
						},
					],
				},
			],
		},
		"actions/runs/123/artifacts?name=windows-candidate-123-2&per_page=100": {
			total_count: 1,
			artifacts: [structuredClone(candidate)],
		},
	};
}

function resolveSource(fixture) {
	// Mock only the GitHub transport; every request must be scoped to this repository.
	const preload = `globalThis.fetch = async (url) => {
		const records = ${JSON.stringify(fixture)};
		const prefix = "https://api.github.com/repos/${repository}/";
		if (!String(url).startsWith(prefix) || !(String(url).slice(prefix.length) in records)) {
			throw new Error("Unexpected GitHub API request: " + url);
		}
		return Response.json(records[String(url).slice(prefix.length)]);
	};`;
	return spawnSync(
		process.execPath,
		["--import", `data:text/javascript,${encodeURIComponent(preload)}`, cli, "resolve"],
		{
			encoding: "utf8",
			env: {
				GITHUB_REPOSITORY: repository,
				GITHUB_API_URL: "https://api.github.com",
				GH_TOKEN: "synthetic-token",
				REPLAY_PR: "42",
				REPLAY_RUN_ID: "123",
				REPLAY_RUN_ATTEMPT: "2",
				REPLAY_SCRIPT_SHA: script,
			},
		},
	);
}

test("a failed CI attempt resolves only its successfully captured immutable artifact", () => {
	const result = resolveSource(records());
	assert.equal(result.status, 0, result.stderr);
	const source = JSON.parse(result.stdout);
	assert.equal(source.artifactId, "401");
	assert.equal(source.artifactDigest, `sha256:${"d".repeat(64)}`);
	assert.equal(source.sourceHead, sourceHead);
	assert.equal(source.currentBase, currentBase);
	assert.equal(source.scriptSha, script);
});

test("expired, mismatched and non-PR artifacts cannot be silently replaced", () => {
	const path = "actions/runs/123/artifacts?name=windows-candidate-123-2&per_page=100";
	const attempt = "actions/runs/123/attempts/2";
	for (const [change, expected] of [
		[
			(fixture) => {
				fixture[path].artifacts[0].expired = true;
			},
			/expired/,
		],
		[
			(fixture) => {
				fixture[path].artifacts[0].created_at = "2026-01-01T00:00:00Z";
			},
			/timestamp/,
		],
		[
			(fixture) => {
				fixture[path].artifacts[0].name = "windows-candidate-123-1";
			},
			/missing, expired or ambiguous/,
		],
		[
			(fixture) => {
				fixture[attempt].event = "push";
			},
			/not the requested PR CI/,
		],
		[
			(fixture) => {
				fixture[attempt].pull_requests[0].number = 41;
			},
			/different PR/,
		],
	]) {
		const fixture = records();
		change(fixture);
		const result = resolveSource(fixture);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, expected);
		assert.equal(result.stdout, "");
	}
});

const fixtureRoot = fileURLToPath(new URL("../../.local/tmp/windows-replay-test/", import.meta.url));
const verifyFixture = (t) => {
	mkdirSync(fixtureRoot, { recursive: true });
	const cwd = mkdtempSync(join(fixtureRoot, "case-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(cwd, "no-config") };
	const git = (...args) =>
		execFileSync("git", args, {
			cwd,
			env: gitEnv,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	const write = (path, data) => writeFileSync(join(cwd, path), data);
	const commit = (message) => {
		git("add", "--all");
		git("commit", "-m", message);
		return git("rev-parse", "HEAD");
	};
	git("init", "-b", "main");
	write(".git/info/exclude", "/download/\n");
	git("config", "user.name", "Replay fixture");
	git("config", "user.email", "fixture@example.invalid");
	mkdirSync(join(cwd, "scripts/release"), { recursive: true });
	write("package-lock.json", "base lock");
	write("scripts/release/verify-app.mjs", "original assertion");
	commit("common ancestor");
	git("checkout", "-b", "pr");
	write("application.js", "application from original PR");
	const head = commit("source PR head");
	git("checkout", "main");
	write("base-application.js", "application originally only on the CI base");
	const base = commit("update the base before source CI builds");
	git("merge", "--no-ff", "pr", "-m", "source CI merge");
	const built = git("rev-parse", "HEAD");
	git("checkout", "pr");
	write("scripts/release/verify-app.mjs", "fixed assertion");
	const scriptSha = commit("fix only the external verifier");
	const source = {
		repository,
		pr: "42",
		runId: "123",
		runAttempt: "2",
		artifactId: "401",
		artifactDigest: candidate.digest,
		sourceHead: head,
		currentBase: base,
		currentHead: scriptSha,
		scriptSha,
	};
	const bytes = Buffer.from("frozen synthetic candidate, never extracted");
	const digest = createHash("sha256").update(bytes).digest("hex");
	const metadata = {
		schemaVersion: 1,
		repository,
		pr: 42,
		runId: "123",
		runAttempt: "2",
		headSha: head,
		baseSha: base,
		sourceCommit: built,
		platform: "win32",
		arch: "x64",
		sdkVersion: "1.10.0",
		package: { file: "candidate.tar", bytes: bytes.length, sha256: digest },
	};
	const dir = join(cwd, "download");
	mkdirSync(dir);
	writeFileSync(join(dir, "candidate.tar"), bytes);
	return {
		git,
		write,
		commit,
		source,
		metadata,
		digest,
		verify() {
			writeFileSync(join(dir, "candidate.json"), JSON.stringify(metadata));
			return spawnSync(process.execPath, [cli, "verify", dir], {
				cwd,
				encoding: "utf8",
				env: {
					...gitEnv,
					GITHUB_OUTPUT: "",
					GITHUB_STEP_SUMMARY: "",
					GH_TOKEN: "",
					REPLAY_SOURCE: JSON.stringify(source),
				},
			});
		},
	};
};

test("the same package is accepted for a script-only PR update after comparing the actual CI merge", (t) => {
	const fixture = verifyFixture(t);
	const result = fixture.verify();
	assert.equal(result.status, 0, result.stderr);
	const identity = JSON.parse(result.stdout);
	assert.equal(identity.packageSha256, fixture.digest);
	assert.equal(identity.buildSha, fixture.metadata.sourceCommit);
	assert.equal(identity.scriptSha, fixture.source.scriptSha);
	assert.notEqual(identity.buildSha, identity.scriptSha);
	assert.equal(fixture.git("show", `${identity.replayTree}:application.js`), "application from original PR");
	assert.equal(
		fixture.git("show", `${identity.replayTree}:base-application.js`),
		"application originally only on the CI base",
	);
	assert.equal(
		fixture.git("show", `${identity.replayTree}:scripts/release/verify-app.mjs`),
		"fixed assertion",
	);
});

test("lock file changes on the PR and later build input changes on the base each require rebuilding", (t) => {
	const fixture = verifyFixture(t);
	fixture.write("package-lock.json", "changed lock");
	fixture.source.scriptSha = fixture.source.currentHead = fixture.commit("update lock file on PR");
	const headResult = fixture.verify();
	assert.equal(headResult.status, 1, headResult.stderr);
	assert.match(headResult.stderr, /package-lock\.json.*fresh full build/);
	fixture.git("checkout", "pr~1");
	fixture.source.scriptSha = fixture.source.currentHead = fixture.git("rev-parse", "HEAD");
	fixture.git("checkout", "-b", "advanced-base", fixture.metadata.baseSha);
	fixture.write("packages-version.json", "new base build input");
	fixture.source.currentBase = fixture.commit("advance base separately");
	const baseResult = fixture.verify();
	assert.equal(baseResult.status, 1, baseResult.stderr);
	assert.match(baseResult.stderr, /packages-version\.json.*fresh full build/);
});

test("a same-size archive replacement and a foreign candidate are rejected before script selection", (t) => {
	const fixture = verifyFixture(t);
	fixture.write("download/candidate.tar", Buffer.alloc(fixture.metadata.package.bytes));
	const corrupt = fixture.verify();
	assert.equal(corrupt.status, 1, corrupt.stderr);
	assert.match(corrupt.stderr, /SHA-256/);
	assert.equal(corrupt.stdout, "");
	fixture.metadata.pr = 43;
	const foreign = fixture.verify();
	assert.equal(foreign.status, 1, foreign.stderr);
	assert.match(foreign.stderr, /does not match GitHub source records/);
});

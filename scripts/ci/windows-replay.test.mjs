import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("windows-replay.mjs", import.meta.url));
const checkoutLogPath = "actions/jobs/321/steps/2/logs";
const uploadLogPath = "actions/jobs/321/steps/8/logs";
const checkoutUrl = "https://logs.example.invalid/checkout";
const uploadUrl = "https://logs.example.invalid/upload";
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

function records({ sourceHead, buildSha, scriptSha: script, currentBase }) {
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
			referenced_workflows: [
				{ path: `${repository}/.github/workflows/desktop-package.yml@refs/pull/42/merge`, sha: buildSha },
			],
		},
		"actions/runs/123/attempts/2/jobs?per_page=100&page=1": {
			total_count: 1,
			jobs: [
				{
					name: "desktop / windows-build",
					id: 321,
					run_id: 123,
					steps: [
						{ name: "Run actions/checkout@v7", conclusion: "success", number: 2 },
						{
							name: "Upload immutable candidate before acceptance",
							number: 8,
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
			artifacts: [{ ...candidate, workflow_run: { id: 123, head_sha: sourceHead } }],
		},
		[checkoutLogPath]: { redirect: checkoutUrl },
		[uploadLogPath]: { redirect: uploadUrl },
		[checkoutUrl]: [
			`2026-01-02T00:00:10.1000000Z [command]"C:\\Program Files\\Git\\bin\\git.exe" -c protocol.version=2 fetch --depth=1 origin +${buildSha}:refs/remotes/pull/42/merge`,
			'2026-01-02T00:00:10.1000001Z [command]"C:\\Program Files\\Git\\bin\\git.exe" log -1 --format=%H',
			`2026-01-02T00:00:10.1000002Z ${buildSha}`,
		].join("\n"),
		[uploadUrl]: [
			`SHA256 digest of uploaded artifact is ${candidate.digest.slice(7)}`,
			`Artifact ${candidate.name} has been successfully uploaded! Final size is 1024 bytes. Artifact ID is ${candidate.id}`,
		].join("\n"),
	};
}

function resolveSource(gitFixture, fixture = records(gitFixture.source)) {
	// Mock only the GitHub transport; every request must be scoped to this repository.
	const preload = `globalThis.fetch = async (url, options) => {
		const records = ${JSON.stringify(fixture)};
		const prefix = "https://api.github.com/repos/${repository}/";
		const key = String(url).replace(prefix, "");
		if (!(key in records)) throw new Error("Unexpected GitHub API request");
		const entry = records[key];
		if (String(url).startsWith(prefix)) {
			if (!options.headers.Authorization) throw new Error("Missing API authentication");
			if (entry.redirect) return Response.redirect(entry.redirect, 302);
			if (typeof entry.status === "number") return new Response(null, { status: entry.status });
			return Response.json(entry);
		}
		if (options.headers?.Authorization) throw new Error("Leaked API authentication to storage");
		return new Response(entry);
	};`;
	return spawnSync(
		process.execPath,
		["--import", `data:text/javascript,${encodeURIComponent(preload)}`, cli, "resolve"],
		{
			cwd: gitFixture.cwd,
			encoding: "utf8",
			env: {
				...gitFixture.gitEnv,
				GITHUB_OUTPUT: "",
				GITHUB_STEP_SUMMARY: "",
				GITHUB_SHA: gitFixture.source.scriptSha,
				GITHUB_REPOSITORY: repository,
				GITHUB_API_URL: "https://api.github.com",
				GH_TOKEN: "synthetic-token",
				REPLAY_PR: "42",
				REPLAY_RUN_ID: "123",
				REPLAY_RUN_ATTEMPT: "2",
				REPLAY_SCRIPT_SHA: gitFixture.source.scriptSha,
			},
		},
	);
}

test("a failed CI attempt resolves only its logged checkout and successfully uploaded immutable artifact", (t) => {
	const fixture = verifyFixture(t);
	const result = resolveSource(fixture);
	assert.equal(result.status, 0, result.stderr);
	const source = JSON.parse(result.stdout);
	assert.equal(source.artifactId, "401");
	assert.equal(source.artifactDigest, `sha256:${"d".repeat(64)}`);
	for (const key of ["sourceHead", "buildSha", "baseSha", "currentBase", "scriptSha"])
		assert.equal(source[key], fixture.source[key]);
});

test("expired, mismatched and non-PR artifacts cannot be silently replaced", (t) => {
	const gitFixture = verifyFixture(t);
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
				delete fixture[path].artifacts[0].digest;
			},
			/no immutable ID or Actions SHA-256 digest/,
		],
		[
			(fixture) => {
				fixture[path].artifacts[0].workflow_run.id = 120;
			},
			/does not match the source run\/head/,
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
		const fixture = records(gitFixture.source);
		change(fixture);
		const result = resolveSource(gitFixture, fixture);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, expected);
		assert.equal(result.stdout, "");
	}
});

test("missing or mismatched service evidence cannot be substituted by candidate metadata", (t) => {
	const fixture = verifyFixture(t);
	for (const [key, mutate, expected] of [
		[checkoutLogPath, () => ({ status: 404 }), /checkout.*unavailable/],
		[checkoutUrl, (log) => log.replace("pull/42/", "pull/43/"), /actual merge checkout/],
		[uploadUrl, (log) => log.replace("401", "402"), /upload log does not match/],
		[
			uploadUrl,
			(log) => log.replace(candidate.digest.slice(7), "e".repeat(64)),
			/upload log does not match.*SHA-256/,
		],
		[
			"actions/runs/123/attempts/2",
			(run) => ({ ...run, referenced_workflows: [] }),
			/reusable desktop workflow commit/,
		],
	]) {
		const evidence = records(fixture.source);
		evidence[key] = mutate(evidence[key]);
		const result = resolveSource(fixture, evidence);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, expected);
		assert.equal(result.stdout, "");
	}
});

test("the source caller and reusable workflow must match the pinned trusted definitions", (t) => {
	for (const file of ["ci.yml", "desktop-package.yml", "remote-runtime.yml", "windows-preflight.yml"]) {
		const fixture = verifyFixture(t, file);
		const result = resolveSource(fixture);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /differs from the trusted default branch/);
		assert.ok(result.stderr.includes(file));
	}
});

const fixtureRoot = fileURLToPath(new URL("../../.local/tmp/windows-replay-test/", import.meta.url));
const verifyFixture = (t, changedWorkflow) => {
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
	mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
	for (const file of ["ci.yml", "desktop-package.yml", "remote-runtime.yml", "windows-preflight.yml"])
		write(`.github/workflows/${file}`, "trusted workflow fixture");
	write("package-lock.json", "base lock");
	write("scripts/release/verify-app.mjs", "original assertion");
	commit("common ancestor");
	git("checkout", "-b", "pr");
	write("application.js", "application from original PR");
	const head = commit("source PR head");
	git("checkout", "main");
	if (changedWorkflow) write(`.github/workflows/${changedWorkflow}`, "changed workflow fixture");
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
		buildSha: built,
		baseSha: base,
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
		cwd,
		gitEnv,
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

test("a different real merge with identical base/head parents cannot replace the logged checkout", (t) => {
	const fixture = verifyFixture(t);
	const original = fixture.metadata.sourceCommit;
	fixture.metadata.sourceCommit = fixture.git(
		"commit-tree",
		`${original}^{tree}`,
		"-p",
		fixture.metadata.baseSha,
		"-p",
		fixture.source.sourceHead,
		"-m",
		"a different merge",
	);
	const result = fixture.verify();
	assert.notEqual(fixture.metadata.sourceCommit, original);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /does not match the recorded checkout/);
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

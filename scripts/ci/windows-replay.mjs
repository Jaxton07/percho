// The trusted dispatch checkout runs this before any selected PR script.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "../release/run.mjs";

const sha = /^[0-9a-f]{40}$/;
const positiveInteger = /^[1-9][0-9]{0,15}$/;
const packageDigest = /^[0-9a-f]{64}$/;
const ciWorkflow = ".github/workflows/ci.yml";
const captureJob = "desktop / windows-build";
const uploadStep = "Upload immutable candidate before acceptance";
const env = process.env;

function requireEvidence(condition, message) {
	if (!condition) throw new Error(message);
}

async function resolveSource() {
	const {
		GITHUB_REPOSITORY: repository,
		REPLAY_PR: pr,
		REPLAY_RUN_ID: runId,
		REPLAY_RUN_ATTEMPT: runAttempt,
		REPLAY_SCRIPT_SHA: scriptSha,
	} = env;
	requireEvidence(/^[\w.-]+\/[\w.-]+$/.test(repository), "Invalid Actions repository");
	for (const [input, value] of Object.entries({ pr, run_id: runId, run_attempt: runAttempt }))
		requireEvidence(
			positiveInteger.test(value) && Number.isSafeInteger(Number(value)),
			`Invalid ${input}: use a positive numeric ID`,
		);
	requireEvidence(sha.test(scriptSha), "Invalid script_sha: use a full lowercase commit SHA");
	requireEvidence(env.GH_TOKEN, "Missing read-only Actions token");
	const api = `${env.GITHUB_API_URL}/repos/${repository}/`;
	const runPath = `actions/runs/${runId}`;
	const attemptPath = `${runPath}/attempts/${runAttempt}`;
	const artifactName = `windows-candidate-${runId}-${runAttempt}`;
	async function get(endpoint) {
		const response = await fetch(`${api}${endpoint}`, {
			headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${env.GH_TOKEN}` },
			redirect: "error",
			signal: AbortSignal.timeout(30_000),
		});
		requireEvidence(response.ok, `GitHub could not read ${endpoint} (HTTP ${response.status})`);
		return response.json();
	}
	const [run, pull] = await Promise.all([get(attemptPath), get(`pulls/${pr}`)]);
	requireEvidence(
		String(run.id) === runId &&
			String(run.run_attempt) === runAttempt &&
			run.repository?.full_name === repository &&
			run.event === "pull_request" &&
			run.path === ciWorkflow,
		"Source is not the requested PR CI workflow attempt in this repository",
	);
	requireEvidence(run.status === "completed", "Source attempt has not completed");
	// Actions may omit PR associations (e.g. forks). In that case verification still
	// requires the original PR number from the identified upload and its commit ancestry.
	requireEvidence(
		String(pull.number) === pr &&
			pull.base?.repo?.full_name === repository &&
			pull.head?.repo?.full_name &&
			pull.head.repo.full_name === run.head_repository?.full_name &&
			pull.head.ref === run.head_branch &&
			(!run.pull_requests?.length ||
				run.pull_requests.some(
					(item) => String(item.number) === pr && item.base?.repo?.full_name === repository,
				)),
		"Source attempt belongs to a different PR",
	);
	requireEvidence(
		sha.test(run.head_sha) && sha.test(pull.head.sha) && sha.test(pull.base.sha),
		"GitHub did not provide valid source/PR commit identities",
	);

	const jobs = [];
	for (let page = 1; ; page++) {
		const response = await get(`${attemptPath}/jobs?per_page=100&page=${page}`);
		jobs.push(...response.jobs);
		if (response.jobs.length < 100 || jobs.length >= response.total_count) break;
	}
	const builds = jobs.filter((job) => job.name === captureJob);
	const uploads = builds[0]?.steps?.filter(
		(step) => step.name === uploadStep && step.conclusion === "success",
	);
	requireEvidence(
		builds.length === 1 && uploads?.length === 1,
		"Source attempt did not successfully upload a Windows candidate",
	);
	const [upload] = uploads;
	const { artifacts, total_count: count } = await get(
		`${runPath}/artifacts?name=${artifactName}&per_page=100`,
	);
	requireEvidence(
		count === 1 && artifacts.length === 1 && artifacts[0].name === artifactName,
		`Exact source artifact ${artifactName} is missing, expired or ambiguous`,
	);
	const [artifact] = artifacts;
	requireEvidence(
		artifact.expired === false && Date.parse(artifact.expires_at) > Date.now(),
		`Source artifact ${artifactName} expired`,
	);
	const created = Date.parse(artifact.created_at);
	requireEvidence(
		created >= Date.parse(upload.started_at) && created <= Date.parse(upload.completed_at),
		"Artifact creation timestamp does not match this attempt's candidate upload",
	);
	requireEvidence(
		Number.isSafeInteger(artifact.id) &&
			artifact.id > 0 &&
			artifact.digest?.startsWith("sha256:") &&
			packageDigest.test(artifact.digest.slice(7)),
		"Source artifact has no immutable ID or Actions SHA-256 digest",
	);
	return {
		repository,
		pr,
		runId,
		runAttempt,
		artifactName,
		artifactId: String(artifact.id),
		artifactDigest: artifact.digest,
		sourceHead: run.head_sha,
		currentBase: pull.base.sha,
		currentHead: pull.head.sha,
		scriptSha,
	};
}

// These exact checkout files are used only by the external Windows acceptance.
// Package drivers, SDK versioning, build inputs, and workflow files are not on this list.
const externalAcceptance = new Set([
	"scripts/check-local-storage-startup.mjs",
	"scripts/ci/windows-summary.mjs",
	"scripts/ci/windows-timeline.mjs",
	"scripts/fixtures/packaged-electron-cleanup.ps1",
	"scripts/fixtures/packaged-mcp-identity.ps1",
	"scripts/fixtures/packaged-mcp-wrapper.mjs",
	"scripts/fixtures/packaged-sdk.cjs",
	"scripts/release/asar-dependency.mjs",
	"scripts/release/native-exit.mjs",
	"scripts/release/packaged-sdk-smoke.mjs",
	"scripts/release/verify-app.mjs",
	"scripts/session-rendering-cdp.mjs",
]);

function git(args, overrides = {}) {
	return execFileSync("git", args, {
		env: { ...env, ...overrides },
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function ensureCommit(oid, label) {
	try {
		git(["cat-file", "-e", `${oid}^{commit}`]);
		return;
	} catch {
		// The old refs/pull/*/merge object may no longer be a named ref. Fetch exactly its SHA.
	}
	if (env.GH_TOKEN) {
		try {
			const auth = Buffer.from(`x-access-token:${env.GH_TOKEN}`).toString("base64");
			git(["fetch", "--no-tags", "origin", oid], {
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: `http.${env.GITHUB_SERVER_URL}/.extraheader`,
				GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
				GIT_TERMINAL_PROMPT: "0",
			});
			git(["cat-file", "-e", `${oid}^{commit}`]);
			return;
		} catch {
			// Never substitute a newer merge ref or log Git's auth-related diagnostics.
		}
	}
	throw new Error(`${label} ${oid} is unavailable; run a fresh full build`);
}

function requireAncestor(ancestor, descendant, message) {
	try {
		git(["merge-base", "--is-ancestor", ancestor, descendant]);
	} catch {
		throw new Error(message);
	}
}

async function verifyCandidate(dir) {
	const source = JSON.parse(env.REPLAY_SOURCE);
	const { repository, pr, runId, runAttempt, sourceHead, currentHead, currentBase, scriptSha } = source;
	const entries = await readdir(dir, { withFileTypes: true });
	requireEvidence(
		entries.length === 2 &&
			entries.every((entry) => entry.isFile() && ["candidate.json", "candidate.tar"].includes(entry.name)),
		"Candidate artifact must contain only candidate.json and candidate.tar",
	);
	let metadata;
	try {
		metadata = JSON.parse(await readFile(join(dir, "candidate.json"), "utf8"));
	} catch {
		throw new Error("Candidate metadata is unreadable or not valid JSON");
	}
	requireEvidence(
		metadata?.schemaVersion === 1 && metadata.platform === "win32" && metadata.arch === "x64",
		"Unsupported candidate format or platform (expected Windows x64)",
	);
	requireEvidence(
		metadata.repository === repository &&
			metadata.pr === Number(pr) &&
			metadata.runId === runId &&
			metadata.runAttempt === runAttempt &&
			metadata.headSha === sourceHead,
		"Candidate repository, PR, run, attempt or head does not match GitHub source records",
	);
	const { sourceCommit: buildSha, baseSha, package: info } = metadata;
	for (const oid of [buildSha, baseSha, sourceHead, currentHead, currentBase, scriptSha])
		requireEvidence(sha.test(oid), "Candidate or replay has invalid commit identities");
	const archive = join(dir, "candidate.tar");
	requireEvidence(
		info?.file === "candidate.tar" &&
			packageDigest.test(info.sha256) &&
			Number.isSafeInteger(info.bytes) &&
			info.bytes > 0 &&
			(await lstat(archive)).size === info.bytes &&
			(await sha256(archive)) === info.sha256,
		"Candidate package size or SHA-256 does not match the frozen archive",
	);

	for (const [oid, label] of [
		[buildSha, "Original build commit"],
		[currentBase, "Current PR base"],
		[currentHead, "Current PR head"],
		[scriptSha, "Selected scripts commit"],
	])
		ensureCommit(oid, label);
	const parents = git(["show", "--no-patch", "--format=%P", buildSha]).trim();
	requireEvidence(
		parents === `${baseSha} ${sourceHead}`,
		"Build commit is not the recorded source PR merge (base/head parents differ)",
	);
	requireAncestor(scriptSha, currentHead, "Selected scripts commit is not in the current PR head history");
	requireAncestor(
		sourceHead,
		scriptSha,
		"Selected scripts commit does not descend from the source PR head; run a fresh full build",
	);

	let replayTree;
	try {
		replayTree = git(["merge-tree", "--write-tree", currentBase, scriptSha]).trim();
	} catch {
		throw new Error(
			"Could not merge the selected scripts commit with the current PR base; run a fresh full build",
		);
	}
	requireEvidence(sha.test(replayTree), "Could not identify the current PR merge tree");
	const changes = git(["diff", "--raw", "-z", "--no-ext-diff", "--no-renames", buildSha, replayTree]).split(
		"\0",
	);
	for (let i = 0; i < changes.length - 1; i += 2) {
		const path = changes[i + 1];
		const modes = /^:(000000|100644|100755) (000000|100644|100755) [0-9a-f]+ [0-9a-f]+ [AMD]$/.test(
			changes[i],
		);
		requireEvidence(
			modes && externalAcceptance.has(path),
			`Changed build input or unknown path ${JSON.stringify(path)}; run a fresh full build`,
		);
	}
	if (env.GITHUB_STEP_SUMMARY) {
		appendFileSync(
			env.GITHUB_STEP_SUMMARY,
			`## Same-package provenance (diagnostic only)\n\n` +
				`- Source PR: #${pr}; CI run/attempt: ${runId}/${runAttempt}; artifact ID: ${source.artifactId}\n` +
				`- Actions archive digest: \`${source.artifactDigest}\`\n` +
				`- Frozen package SHA-256: \`${info.sha256}\`; build SHA: \`${buildSha}\`\n` +
				`- Selected script SHA: \`${scriptSha}\`; pinned PR base SHA: \`${currentBase}\`\n` +
				`- Input compatibility verified; acceptance must still run. This is not a full CI or release result.\n`,
		);
	}
	return { buildSha, packageSha256: info.sha256, scriptSha, replayTree, currentBase };
}

function report(data) {
	if (env.GITHUB_OUTPUT)
		appendFileSync(
			env.GITHUB_OUTPUT,
			Object.entries(data)
				.map(([key, value]) => `${key}=${value}\n`)
				.join(""),
		);
	console.log(JSON.stringify(data));
}

try {
	const [mode, dir, ...extra] = process.argv.slice(2);
	if (mode === "resolve" && !dir) report(await resolveSource());
	else if (mode === "verify" && dir && !extra.length) report(await verifyCandidate(dir));
	else throw new Error("Usage: windows-replay.mjs resolve | verify <candidate-directory>");
} catch (error) {
	const reason = `Windows replay refused: ${error.message}`;
	console.error(reason);
	if (env.GITHUB_STEP_SUMMARY) {
		const escaped = reason
			.slice(0, 1000)
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;");
		appendFileSync(env.GITHUB_STEP_SUMMARY, `## Replay did not reach acceptance\n\n<pre>${escaped}</pre>\n`);
	}
	process.exitCode = 1;
}

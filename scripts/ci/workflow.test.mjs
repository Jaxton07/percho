import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { devNull } from "node:os";
import { test } from "node:test";

// Parse the actual Actions workflow; Ruby's standard YAML parser needs no npm install.
function readWorkflow(path) {
	return JSON.parse(
		execFileSync("ruby", ["-rjson", "-ryaml", "-e", "puts JSON.generate(YAML.load_file(ARGV[0]))", path], {
			encoding: "utf8",
		}),
	);
}

const workflow = readWorkflow(".github/workflows/ci.yml");

// Evaluate the workflow's actual expressions against representative Actions contexts.
function evaluate(template, github) {
	const expression = template.match(/^\$\{\{\s*((?:(?!\}\})[\s\S])*?)\s*\}\}$/);
	const run = (source) => Function("github", "always", `return (${source})`)(github, () => true);
	if (expression) return run(expression[1]);
	return template.replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_, source) => run(source));
}

function context(action, { label = "other", base = false, run = 1 } = {}) {
	return {
		workflow: "CI",
		ref: "refs/pull/42/merge",
		run_id: run,
		event_name: "pull_request",
		event: { action, label: { name: label }, changes: { base: base ? {} : null } },
	};
}

test("relevant PR events share cancellation; ignored edits and labels cannot cancel or report check", () => {
	const types = (workflow.on ?? workflow.true).pull_request.types;
	for (const type of ["opened", "synchronize", "reopened", "labeled", "edited"])
		assert.ok(types.includes(type));
	const { route, check, "ci-summary": summary } = workflow.jobs;
	const opened = context("opened");
	const group = evaluate(workflow.concurrency.group, opened);
	assert.equal(workflow.concurrency["cancel-in-progress"], true);
	for (const event of [
		context("synchronize", { run: 2 }),
		context("labeled", { label: "ci:full", run: 3 }),
		context("edited", { base: true, run: 4 }),
	]) {
		assert.equal(evaluate(workflow.concurrency.group, event), group);
		assert.ok(evaluate(route.if, event));
		assert.equal(evaluate(check.name, event), "check");
		assert.ok(evaluate(summary.if, event));
	}
	for (const event of [context("labeled", { run: 5 }), context("edited", { run: 6 })]) {
		assert.notEqual(evaluate(workflow.concurrency.group, event), group);
		assert.equal(Boolean(evaluate(route.if, event)), false);
		assert.notEqual(evaluate(check.name, event), "check");
		assert.equal(Boolean(evaluate(check.if, event)), false);
		assert.equal(Boolean(evaluate(summary.if, event)), false);
	}
	assert.ok(evaluate(check.if, opened), "classification failure must still produce check");
	const push = { ...context(""), event_name: "push", ref: "refs/heads/main" };
	assert.ok(evaluate(route.if, push));
	assert.ok(evaluate(check.if, push));
	assert.equal(evaluate(check.name, push), "check");
	assert.ok(evaluate(summary.if, push));
});

test("routing failure produces a failed check, while docs still get a real check", () => {
	const { route, check } = workflow.jobs;
	assert.ok(route.steps.some((step) => step.run?.includes("node scripts/ci/pr-route.mjs")));
	assert.ok(route.steps.some((step) => step.run?.includes("scripts/ci/windows-replay.test.mjs")));
	assert.equal(route.steps.find((step) => step.uses?.startsWith("actions/checkout")).with["fetch-depth"], 0);
	assert.match(check.if, /always\(\)/);
	assert.ok(check.needs.includes("route"));
	assert.ok(
		check.steps.some(
			(step) => step.if?.includes("needs.route.result != 'success'") && step.run?.includes("exit 1"),
		),
	);
	assert.ok(
		check.steps.some(
			(step) => step.if?.includes("needs.route.outputs.route != 'docs'") && step.run === "npm run test",
		),
	);
});

test("the run reports actual artifact verification and job results even on failure", () => {
	const summary = workflow.jobs["ci-summary"];
	assert.match(summary.if, /always\(\)/);
	assert.ok(summary.needs.includes("release-bundle"));
	assert.ok(summary.needs.includes("desktop-build"));
	const step = summary.steps.find((item) => item.run?.includes("GITHUB_STEP_SUMMARY"));
	assert.match(step.run, /verified/);
	assert.match(step.run, /not requested/);
	assert.match(step.run, /not verified/);
	assert.equal(step.env.BUNDLE_RESULT, ["$", "{{ needs.release-bundle.result }}"].join(""));
});

test("selected routes retain native checks, desktop build and complete full packaging", () => {
	const jobs = workflow.jobs;
	for (const name of ["download-server", "local-storage"]) {
		assert.ok(jobs[name].needs.includes("route"));
		assert.match(jobs[name].if, /route != 'docs'/);
	}
	assert.ok(jobs["desktop-build"].needs.includes("route"));
	assert.match(jobs["desktop-build"].if, /route == 'standard'/);
	assert.match(jobs["desktop-build"].if, /desktop_build == 'true'/);
	assert.ok(jobs["desktop-build"].steps.some((step) => step.run === "npm run build"));
	for (const name of ["prepare", "runtime", "desktop", "release-bundle"]) {
		assert.ok(jobs[name].needs.includes("route"));
		assert.match(jobs[name].if, /route == 'full'/);
	}
});

test("Windows freezes its package before acceptance and only the accepted package enters the bundle", () => {
	const { jobs } = readWorkflow(".github/workflows/desktop-package.yml");
	const build = jobs["windows-build"];
	const accept = jobs["windows-accept"];
	assert.equal(build["runs-on"], "windows-latest");
	assert.equal(accept["runs-on"], "windows-latest");
	const capture = build.steps.findIndex((step) => step.run?.includes("--phase capture"));
	const upload = build.steps.findIndex((step) => step.with?.name?.startsWith("windows-candidate-"));
	assert.ok(capture >= 0 && upload > capture);
	assert.equal(build.steps[upload].with["retention-days"], 14);
	const early = workflow.jobs["windows-preflight"];
	assert.equal(early.needs, "route");
	assert.match(early.if, /route == 'full'/);
	assert.ok(workflow.jobs.desktop.needs.includes("windows-preflight"));
	assert.match(
		workflow.jobs.desktop.with.windows_preflight_passed,
		/needs\.windows-preflight\.result == 'success'/,
	);
	const fallback = jobs["windows-preflight"];
	assert.equal(fallback.uses, early.uses);
	assert.match(fallback.if, /!inputs\.windows_preflight_passed/);
	assert.equal(build.needs, "windows-preflight");
	assert.match(build.if, /needs\.windows-preflight\.result == 'success'/);
	assert.match(build.if, /inputs\.windows_preflight_passed && needs\.windows-preflight\.result == 'skipped'/);
	const release = readWorkflow(".github/workflows/release.yml");
	assert.equal(release.jobs.build.uses, workflow.jobs.desktop.uses);
	assert.equal(release.jobs.build.with.windows_preflight_passed, undefined);
	const native = readWorkflow(early.uses).jobs.preflight;
	assert.equal(native["runs-on"], "windows-latest");
	assert.ok(
		native.steps.some((step) => step.run === "node --test scripts/release/windows-preflight.test.mjs"),
	);
	assert.ok(!build.steps.some((step) => step.run?.includes("windows-preflight")));
	assert.equal(accept.needs, "windows-build");
	assert.ok(
		accept.steps.some((step) =>
			step.with?.["artifact-ids"]?.includes("needs.windows-build.outputs.artifact_id"),
		),
	);
	const verify = accept.steps.findIndex((step) => step.run?.includes("--phase accept"));
	const publish = accept.steps.findIndex((step) => step.with?.name === "desktop-Windows");
	assert.ok(verify >= 0 && publish > verify);
	assert.ok(!accept.steps[publish].if);
	const uploadEvidence = accept.steps.findIndex((step) => step.id === "timeline");
	const summary = accept.steps.findIndex((step) => step.run === "node scripts/ci/windows-summary.mjs");
	assert.ok(verify < uploadEvidence && uploadEvidence < summary);
	assert.equal(accept.steps[uploadEvidence].if, "always()");
	assert.match(accept.steps[summary].if, /always\(\)/);
	const setupFailure = accept.steps.find((step) => step.name === "Report acceptance setup failure");
	assert.match(setupFailure.if, /steps\.dependencies\.outcome == 'failure'/);
	assert.match(setupFailure.env.FAILED_STEP, /Download frozen Windows candidate/);
	assert.match(
		accept.steps[summary].env.PERCHO_WINDOWS_TIMELINE_URL,
		/steps\.timeline\.outputs\.artifact-url/,
	);
	assert.ok(!build.steps.some((step) => step.with?.name?.startsWith("desktop-")));
	assert.deepEqual(
		jobs["build-and-verify"].strategy.matrix.include.map(({ os }) => os),
		["macos-latest", "ubuntu-latest"],
	);
	assert.ok(workflow.jobs["release-bundle"].needs.includes("desktop"));
});

test("the full CI summary requires the ordinary same-run package matrix and complete bundle", () => {
	const summary = workflow.jobs["ci-summary"].steps[0];
	const allPassed = Object.fromEntries(Object.keys(summary.env).map((key) => [key, "success"]));
	const report = (overrides) =>
		spawnSync("bash", ["-e", "-c", summary.run], {
			env: { ...allPassed, GITHUB_STEP_SUMMARY: devNull, ROUTE: "full", ...overrides },
		}).status;
	assert.equal(report({}), 0);
	assert.equal(report({ DESKTOP_RESULT: "failure", BUNDLE_RESULT: "skipped" }), 1);
	assert.equal(report({ RUNTIME_RESULT: "failure", DESKTOP_RESULT: "skipped", BUNDLE_RESULT: "skipped" }), 1);
	assert.equal(report({ PREFLIGHT_RESULT: "failure" }), 1);
	assert.equal(report({ ROUTE: "standard", DESKTOP_RESULT: "skipped", BUNDLE_RESULT: "skipped" }), 0);
});

test("manual replay only verifies a pinned candidate on Windows and cannot provide full CI or publish", () => {
	const replay = readWorkflow(".github/workflows/windows-replay.yml");
	const events = replay.on ?? replay.true;
	assert.deepEqual(Object.keys(events), ["workflow_dispatch"]);
	assert.deepEqual(Object.keys(events.workflow_dispatch.inputs).sort(), [
		"pr",
		"run_attempt",
		"run_id",
		"script_sha",
	]);
	assert.deepEqual(replay.permissions, { actions: "read", contents: "read", "pull-requests": "read" });
	assert.deepEqual(Object.keys(replay.jobs), ["windows-replay"]);
	const job = replay.jobs["windows-replay"];
	assert.equal(job["runs-on"], "windows-latest");
	assert.match(job.if, /default_branch/);
	assert.equal(job.permissions, undefined);
	assert.equal(job.environment, undefined);
	const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout"));
	assert.equal(checkout.with["persist-credentials"], false);
	const download = job.steps.find((step) => step.uses?.startsWith("actions/download-artifact"));
	assert.match(download.with["artifact-ids"], /steps\.source\.outputs\.artifactId/);
	assert.match(download.with["run-id"], /steps\.source\.outputs\.runId/);
	assert.equal(download.with["digest-mismatch"], "error");
	const gate = job.steps.find((step) => step.run?.includes("windows-replay.mjs verify"));
	const run = job.steps.find((step) => step.run?.includes("--phase verify"));
	assert.ok(job.steps.indexOf(download) < job.steps.indexOf(gate));
	assert.ok(job.steps.indexOf(gate) < job.steps.indexOf(run));
	assert.equal(run.if, undefined, "a failed gate must block acceptance");
	const setupFailure = job.steps.find((step) => step.name === "Report replay setup failure");
	assert.match(
		setupFailure.if,
		/steps\.download\.outcome == 'failure'.*steps\.dependencies\.outcome == 'failure'/,
	);
	assert.match(setupFailure.run, /No runtime timeline was produced/);
	assert.equal(job.env.PERCHO_WINDOWS_REPORT_KIND, "pr");
	assert.doesNotMatch(
		JSON.stringify(replay),
		/secrets\.|publish-release|--phase (?:accept|capture)|remote-runtime\.yml/,
	);
	assert.equal(workflow.jobs.desktop.uses, "./.github/workflows/desktop-package.yml");
	assert.equal(workflow.jobs.runtime.uses, "./.github/workflows/remote-runtime.yml");
	assert.ok(workflow.jobs["ci-summary"].needs.includes("release-bundle"));
	assert.doesNotMatch(JSON.stringify(workflow), /windows-replay\.yml/);
});

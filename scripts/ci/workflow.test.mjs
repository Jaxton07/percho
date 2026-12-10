import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

// Parse the actual Actions workflow; Ruby's standard YAML parser needs no npm install.
const workflow = JSON.parse(
	execFileSync(
		"ruby",
		["-rjson", "-ryaml", "-e", "puts JSON.generate(YAML.load_file(ARGV[0]))", ".github/workflows/ci.yml"],
		{ encoding: "utf8" },
	),
);

test("every label event runs independently and cannot cancel existing full validation", () => {
	const events = workflow.on ?? workflow.true;
	assert.deepEqual(events.pull_request.types, ["opened", "synchronize", "reopened", "labeled"]);
	assert.match(workflow.concurrency.group, /github\.event\.action == 'labeled'.*github\.run_id/);
	assert.equal(workflow.concurrency["cancel-in-progress"], true);
});

test("routing failure produces a failed check, while docs still get a real check", () => {
	const { route, check } = workflow.jobs;
	assert.ok(route.steps.some((step) => step.run?.includes("node scripts/ci/pr-route.mjs")));
	assert.equal(route.steps.find((step) => step.uses?.startsWith("actions/checkout")).with["fetch-depth"], 0);
	assert.match(check.if, /always\(\)/);
	assert.ok(check.needs.includes("route"));
	assert.ok(
		check.steps.some((step) => step.if?.includes("needs.route.result != 'success'") && step.run?.includes("exit 1")),
	);
	assert.ok(
		check.steps.some((step) => step.if?.includes("needs.route.outputs.route != 'docs'") && step.run === "npm run test"),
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
	assert.equal(step.env.BUNDLE_RESULT, "${{ needs.release-bundle.result }}");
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

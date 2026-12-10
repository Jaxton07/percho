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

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
function evaluate(template, github, { inputs = {}, needs = {} } = {}) {
	const expression = template.match(/^\$\{\{\s*((?:(?!\}\})[\s\S])*?)\s*\}\}$/);
	const run = (source) =>
		Function("github", "inputs", "needs", "always", `return (${source})`)(github, inputs, needs, () => true);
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
		assert.equal(evaluate(summary.name, event), "ci-summary");
	}
	for (const event of [context("labeled", { run: 5 }), context("edited", { run: 6 })]) {
		assert.notEqual(evaluate(workflow.concurrency.group, event), group);
		assert.equal(Boolean(evaluate(route.if, event)), false);
		assert.notEqual(evaluate(check.name, event), "check");
		assert.equal(Boolean(evaluate(check.if, event)), false);
		assert.equal(Boolean(evaluate(summary.if, event)), false);
		assert.notEqual(evaluate(summary.name, event), "ci-summary");
	}
	assert.ok(evaluate(check.if, opened), "classification failure must still produce check");
	assert.equal(evaluate(summary.name, opened), "ci-summary");
	const push = { ...context(""), event_name: "push", ref: "refs/heads/main" };
	assert.ok(evaluate(route.if, push));
	assert.ok(evaluate(check.if, push));
	assert.equal(evaluate(check.name, push), "check");
	assert.ok(evaluate(summary.if, push));
	assert.equal(evaluate(summary.name, push), "ci-summary");
});

test("routing failure produces a failed check, while docs still get a real check", () => {
	const { route, check, source } = workflow.jobs;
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
	assert.ok(check.needs.includes("source"));
	const requireSource = check.steps.find(
		(step) => step.name === "Require source validation for code changes",
	);
	assert.equal(requireSource.run, "exit 1");
	for (const classified of ["docs", "standard", "full"]) {
		for (const result of ["success", "failure", "cancelled", "skipped"]) {
			const needs = { route: { outputs: { route: classified } }, source: { result } };
			assert.equal(evaluate(source.if, {}, { needs }), classified !== "docs");
			assert.equal(evaluate(requireSource.if, {}, { needs }), classified !== "docs" && result !== "success");
		}
	}
});

test("CI and direct releases use the same tools, source checks and required LAN gate", () => {
	const ciSource = workflow.jobs.source;
	const release = readWorkflow(".github/workflows/release.yml");
	assert.equal(ciSource.uses, release.jobs.check.uses);
	assert.equal(release.jobs.check.with.lan_browser, true);
	assert.ok(release.jobs.build.needs.includes("check"));
	assert.ok(workflow.jobs.desktop.needs.includes("check"));
	for (const value of ["true", "false"]) {
		const needs = { route: { outputs: { lan_browser: value } } };
		assert.equal(evaluate(ciSource.with.lan_browser, {}, { needs }), value === "true");
	}
	const source = readWorkflow(ciSource.uses);
	assert.deepEqual(source.permissions, { contents: "read" });
	const { steps } = source.jobs.validate;
	for (const command of [
		"npm ci",
		"npm run lint",
		"npm run typecheck",
		"npm run test",
		"npm run test:perf",
	]) {
		const checks = steps.filter(({ run }) => run?.split("\n").includes(command));
		assert.equal(checks.length, 1, command);
		assert.equal(checks[0].if, undefined, command);
	}
	assert.ok(steps.some(({ run }) => /apt-get install .*fd-find ripgrep ffmpeg/.test(run ?? "")));
	const browser = steps.find((step) => step.run?.includes("npm run test:lan-browser"));
	assert.equal(browser.if, "inputs.lan_browser");
	assert.equal(browser["continue-on-error"], undefined);
	assert.match(browser.run, /command -v google-chrome[\s\S]*exit 1[\s\S]*export PERCHO_LAN_CHROME/);
});

test("preview stays read-only; direct release and CI each verify the same bundle exactly once", () => {
	const release = readWorkflow(".github/workflows/release.yml");
	const { preview, publish } = release.jobs;
	const ciBundle = workflow.jobs["release-bundle"];
	assert.deepEqual(release.permissions, { contents: "read" });
	assert.deepEqual(preview.permissions, { contents: "read" });
	assert.deepEqual(publish.permissions, { contents: "write" });
	assert.equal(ciBundle.permissions, undefined);
	for (const task of [preview, publish]) {
		assert.deepEqual(task.needs, ["prepare", "build"]);
		assert.equal(task.uses, ciBundle.uses);
	}
	for (const [eventName, requested, shouldPublish] of [
		["workflow_dispatch", false, false],
		["workflow_dispatch", true, true],
		["push", undefined, true],
	]) {
		const github = { event_name: eventName };
		const context = { inputs: { publish: requested } };
		assert.equal(evaluate(preview.if, github, context), !shouldPublish);
		assert.equal(evaluate(`\${{ ${publish.if} }}`, github, context), shouldPublish);
	}
	const bundle = readWorkflow(ciBundle.uses);
	const inputs = (bundle.on ?? bundle.true).workflow_call.inputs;
	const { steps } = bundle.jobs.bundle;
	const downloads = steps.filter(({ uses }) => uses?.startsWith("actions/download-artifact"));
	assert.deepEqual(
		downloads.map(({ with: options }) => options.pattern),
		["remote-runtime-*", "desktop-*"],
	);
	assert.ok(downloads.every(({ with: options }) => options["digest-mismatch"] === "error"));
	for (const [task, shouldPublish] of [
		[ciBundle, false],
		[preview, false],
		[publish, true],
	]) {
		const context = { inputs: { publish: task.with.publish ?? inputs.publish.default } };
		const selected = steps.filter(
			({ if: when, run }) =>
				run?.includes("scripts/publish-release.mjs") &&
				(!when || evaluate(when.startsWith("${{") ? when : `\${{ ${when} }}`, {}, context)),
		);
		assert.equal(selected.length, 1);
		assert.equal(selected[0].run.endsWith("--publish"), shouldPublish);
		assert.equal(Boolean(selected[0].env?.GH_TOKEN), shouldPublish);
		assert.ok(downloads.every((step) => steps.indexOf(step) < steps.indexOf(selected[0])));
	}
	for (const name of ["website", "download-mirror"]) assert.ok(release.jobs[name].needs.includes("publish"));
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
	for (const name of ["prepare", "runtime", "runtime-current", "desktop", "release-bundle"]) {
		assert.ok(jobs[name].needs.includes("route"));
		assert.match(jobs[name].if, /route == 'full'/);
	}
});

test("desktop packages use one pinned catalog artifact instead of downloading it on each runner", () => {
	const { jobs } = readWorkflow(".github/workflows/desktop-package.yml");
	const producer = jobs["catalog-seed"];
	assert.equal(producer?.["runs-on"], "ubuntu-latest");
	const prepare = producer.steps.findIndex((step) => step.run === "node scripts/prepare-package-catalog.mjs");
	const upload = producer.steps.findIndex((step) => step.uses?.startsWith("actions/upload-artifact"));
	assert.ok(prepare >= 0 && upload > prepare);
	const artifact = producer.steps[upload];
	assert.equal(artifact.with.path, "packages/desktop/resources/package-catalog/catalog-v1.json");
	assert.equal(artifact.with["if-no-files-found"], "error");
	assert.match(producer.outputs.artifact_id, new RegExp(`steps\\.${artifact.id}\\.outputs\\.artifact-id`));
	for (const job of [jobs["build-and-verify"], jobs["windows-build"]]) {
		assert.ok(job.needs.includes("catalog-seed"));
		const download = job.steps.findIndex((step) =>
			step.with?.["artifact-ids"]?.includes("needs.catalog-seed.outputs.artifact_id"),
		);
		assert.ok(download >= 0);
		const from = job.steps[download].with;
		assert.equal(from["digest-mismatch"], "error");
		const stage = job.steps.findIndex(
			(step) => step.run === `node scripts/prepare-package-catalog.mjs ${from.path}/catalog-v1.json`,
		);
		const packageStep = job.steps.findIndex((step) => step.run?.includes("npm run package:release"));
		assert.ok(download < stage && stage < packageStep);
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
	assert.deepEqual(build.needs, ["catalog-seed", "windows-preflight"]);
	assert.match(build.if, /needs\.catalog-seed\.result == 'success'/);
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

test("ci-summary fails unless every job required for the classified route passed", () => {
	const summary = workflow.jobs["ci-summary"].steps[0];
	const cases = [
		["docs", "false", []],
		["standard", "false", ["DOWNLOAD_RESULT", "STORAGE_RESULT"]],
		["standard", "true", ["DOWNLOAD_RESULT", "STORAGE_RESULT", "BUILD_RESULT"]],
		[
			"full",
			"true",
			[
				"DOWNLOAD_RESULT",
				"STORAGE_RESULT",
				"PREPARE_RESULT",
				"RUNTIME_RESULT",
				"RUNTIME_CURRENT_RESULT",
				"PREFLIGHT_RESULT",
				"DESKTOP_RESULT",
				"BUNDLE_RESULT",
			],
		],
	];
	for (const [route, desktopBuild, required] of cases) {
		const expectedToPass = new Set(["ROUTE_RESULT", "CHECK_RESULT", ...required]);
		const results = Object.fromEntries(
			Object.keys(summary.env)
				.filter((key) => key.endsWith("_RESULT"))
				.map((key) => [key, expectedToPass.has(key) ? "success" : "skipped"]),
		);
		const report = (overrides) =>
			spawnSync("bash", ["-eu", "-c", summary.run], {
				env: {
					...results,
					GITHUB_STEP_SUMMARY: devNull,
					ROUTE: route,
					DESKTOP_BUILD: desktopBuild,
					...overrides,
				},
			});
		const passed = report({});
		assert.equal(passed.status, 0, `${route}:${desktopBuild}\n${passed.stderr}`);
		for (const job of expectedToPass) {
			assert.ok(job in results, `${job} is missing from ci-summary`);
			for (const result of ["failure", "cancelled", "skipped", ""]) {
				const failed = report({ [job]: result });
				assert.equal(failed.status, 1, `${route}:${desktopBuild} must reject ${job}=${result}`);
			}
		}
		for (const job of Object.keys(results).filter((key) => !expectedToPass.has(key))) {
			assert.equal(
				report({ [job]: "failure" }).status,
				1,
				`${route} must not hide an unexpected ${job} failure`,
			);
		}
		assert.equal(report({ ROUTE: "unknown" }).status, 1);
		assert.equal(report({ DESKTOP_BUILD: "" }).status, 1);
	}
});

test("desktop packaging and Node Current validation can start from the same verified runtime", () => {
	const {
		runtime,
		"runtime-current": current,
		desktop,
		"release-bundle": bundle,
		"ci-summary": summary,
	} = workflow.jobs;
	assert.equal(runtime.with.phase, "build");
	assert.equal(current.uses, runtime.uses);
	assert.equal(current.with.phase, "node-current");
	assert.equal(current.with.release_tag, runtime.with.release_tag);
	assert.ok(current.needs.includes("runtime"));
	assert.ok(!current.needs.includes("desktop"));
	assert.ok(desktop.needs.includes("runtime"));
	assert.ok(!desktop.needs.includes("runtime-current"));
	for (const job of ["runtime-current", "desktop"]) {
		assert.ok(bundle.needs.includes(job));
		assert.ok(summary.needs.includes(job));
	}
	assert.equal(readWorkflow(".github/workflows/release.yml").jobs.runtime.with.phase, undefined);
});

test("runtime phases verify the same-run artifacts without using the Docker cache for packages", () => {
	const runtime = readWorkflow(".github/workflows/remote-runtime.yml");
	assert.equal((runtime.on ?? runtime.true).workflow_call.inputs.phase.default, "full");
	const steps = runtime.jobs["build-and-verify"].steps;
	const inPhase = (step, phase, outcome = "success") =>
		!step.if ||
		Function("inputs", "steps", `return (${step.if})`)({ phase }, { cached_environment: { outcome } });
	const phases = ["full", "build", "node-current"];
	const runsIn = (step) => phases.filter((phase) => inPhase(step, phase));
	const defaultChecks = steps.filter(
		(step) => step.run?.includes("percho-runtime-build") && step.run.includes("--network none"),
	);
	assert.equal(defaultChecks.length, 2);
	for (const check of defaultChecks) assert.deepEqual(runsIn(check), ["full", "build"]);
	const compatibility = steps.find((step) => step.name === "Verify the same archive with Node Current");
	assert.deepEqual(runsIn(compatibility), ["full", "node-current"]);
	assert.match(compatibility.run, /--network none[\s\S]*check-artifact\.sh/);
	assert.match(compatibility.run, /--network none[\s\S]*verify-remote-runtime-install\.mjs/);

	const downloads = steps.filter((step) => step.uses?.startsWith("actions/download-artifact"));
	assert.equal(downloads.length, 2);
	for (const download of downloads) {
		assert.deepEqual(runsIn(download), ["node-current"]);
		assert.equal(download.with["digest-mismatch"], "error");
		assert.equal(download.with["run-id"], undefined);
		assert.equal(download.with["github-token"], undefined);
		assert.ok(steps.indexOf(download) < steps.indexOf(compatibility));
	}
	const uploads = steps.filter((step) => step.uses?.startsWith("actions/upload-artifact"));
	assert.deepEqual(
		uploads.map((step) => step.with.name).sort(),
		downloads.map((step) => step.with.name).sort(),
	);
	assert.equal(uploads.filter((step) => step.with.name.startsWith("remote-runtime-")).length, 1);
	const helpers = uploads.find((step) => !step.with.name.startsWith("remote-runtime-"));
	assert.deepEqual(
		helpers.with.path
			.trim()
			.split("\n")
			.map((path) => path.split("/").at(-1))
			.sort(),
		["installer-bootstrap.mjs", "recovery-projection.mjs"],
		"ship both bundled helpers used by the isolated installer and reconnect checks",
	);
	assert.ok(!inPhase(helpers, "full"));
	for (const upload of uploads) {
		assert.equal(upload.with["if-no-files-found"], "error");
		assert.ok(inPhase(upload, "build"));
		assert.ok(!inPhase(upload, "node-current"));
		assert.ok(defaultChecks.every((check) => steps.indexOf(check) < steps.indexOf(upload)));
	}

	const cache = steps.find((step) => step.id === "cached_environment");
	assert.deepEqual(runsIn(cache), ["build", "node-current"]);
	assert.equal(cache.with.context, "scripts/remote-runtime");
	assert.equal(cache.with.file, "scripts/remote-runtime/Dockerfile");
	for (const direction of ["cache-from", "cache-to"]) {
		assert.match(cache.with[direction], /type=gha/);
		assert.match(cache.with[direction], /matrix\.arch/);
		assert.match(cache.with[direction], /NODE_VERSION/);
	}
	const fallbacks = steps.filter((step) => step.run?.startsWith("docker buildx build --load "));
	assert.equal(fallbacks.length, 2);
	for (const phase of ["build", "node-current"]) {
		assert.equal(fallbacks.filter((step) => inPhase(step, phase, "success")).length, 0);
		assert.equal(fallbacks.filter((step) => inPhase(step, phase, "failure")).length, 1);
	}
	assert.deepEqual(
		steps.filter((step) => step["continue-on-error"]),
		[cache],
	);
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

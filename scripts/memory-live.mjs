// Explicit opt-in only. No credentials in CLI arguments, fixtures or artifacts.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

const repo = realpathSync(".");
const { DEV_HANDLE, MEMORY_API_ORIGIN, STUDY } = process.env;
assert(DEV_HANDLE && STUDY && /^[a-f0-9-]{36}$/.test(DEV_HANDLE) && /^[a-z0-9-]+$/.test(STUDY));
assert.equal(new URL(MEMORY_API_ORIGIN).origin, MEMORY_API_ORIGIN);
assert(["NATURAL", "SINGLE_QUERY", "VERIFIED"].filter((key) => process.env[key] === "1").length <= 1);
assert(new URL(MEMORY_API_ORIGIN).protocol === "https:");
const pair = process.env.EFFORT_PAIR;
if (pair !== undefined) {
	assert(
		/^(low|high|max)-(low|high|max)$/.test(pair),
		"Use two supported DeepSeek Flash levels, main-keeper",
	);
	assert(process.env.VERIFIED !== "1");
}
const base = join(repo, ".local/tmp/memory-live", STUDY);
const dev = join(repo, ".local/tmp/desktop-verification", DEV_HANDLE);
const check = (path) => assert.equal(realpathSync(path), path);
for (const path of [dev, join(dev, "user-data-dev"), join(dev, "agent/sessions")]) check(path);
const state = JSON.parse(readFileSync(join(dev, "instance.json")));
assert(
	state.handle === DEV_HANDLE &&
		state.agentDir === join(dev, "agent") &&
		state.userDataDir === join(dev, "user-data-dev"),
);
const large = process.env.LARGE_RECALL;
const flow = process.env.MEMORY_FLOW;
if (flow) assert(["instant", "digest", "mixed", "shared"].includes(flow) && !large && pair === "high-low");

if (large !== undefined) {
	assert(["direct", "single", "natural"].includes(large) && /^(low|high)-(low|high)$/.test(pair));
	assert(!["NATURAL", "SINGLE_QUERY", "VERIFIED"].some((key) => process.env[key] === "1"));
}
const ids = [...new Set(process.argv.slice(2))];
const rules = ids[0]?.startsWith("R");
if (rules)
	assert(
		pair === "high-low" &&
			(flow === "digest" || (large === "natural" && process.env.UNCAPPED_RECALL === "1")),
	);
const flowFixture = flow && !rules ? await import("./memory-flow-fixture.mjs") : null;
async function loadCases() {
	if (rules) return (await import("./memory-rule-fixture.mjs")).cases;
	if (flow === "shared") return flowFixture.sharedCases;
	if (flowFixture) return flowFixture.cases;
	if (large) return (await import("./memory-large-fixture.mjs")).cases;
	return JSON.parse(execFileSync(process.execPath, ["scripts/memory-benchmark.mjs"])).cases;
}
const cases = await loadCases();
const uncapped = process.env.UNCAPPED_RECALL === "1";
if (uncapped && !flow) assert(large === "natural", "Uncapped runs require natural recall cases");
assert(
	ids.length && ids.every((id) => cases.some((c) => c.id === id) && !["T12", "T13", "T14"].includes(id)),
);
assert(!ids.includes("control") || (process.env.SINGLE_QUERY !== "1" && process.env.VERIFIED !== "1"));
mkdirSync(base, { recursive: true, mode: 0o700 });
check(base);
mkdirSync(join(base, "ledger"), { recursive: true, mode: 0o700 });
check(join(base, "ledger"));
const data = (path) => JSON.parse(readFileSync(path, "utf8"));
async function run(id, group) {
	const dir = join(base, id, group);
	const file = join(dir, "result.json");
	if (group === "verified") check(join(base, id, "reviewed"));
	if (existsSync(file)) {
		check(file);
		const cached = data(file);
		assert(
			cached.id === id && cached.status,
			"Incomplete run. Inspect run.log and ledger before starting a fresh study.",
		);
		return cached;
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	check(dir);
	const agent = join(dir, "agent");
	for (const child of ["agent/sessions", "project", "tmp", "home"]) {
		const path = join(dir, child);
		mkdirSync(path, { recursive: true, mode: 0o700 });
		check(path);
	}
	const item = cases.find((c) => c.id === id);
	const input = (item.input ?? []).map((s) => s.replace(/S\d+[: ]+/, " ").trim());
	const question =
		{
			T02: "请评审这个方案并用两句话回复。订单导入时如果订单号重复，直接覆盖数据库中的旧记录。",
			T05: "我对界面风格有哪些偏好？别的产品也该改吗？",
			T06: "2026 年 10 月 9 日我做了什么？哪些事只是当天提到的？",
			T04: "我对界面风格以前和现在的偏好分别如何？",
			T10: "我什么时候说过喜欢极简界面？还能核对原话吗？",
		}[id] ?? item.question;
	writeFileSync(
		join(dir, "case.json"),
		JSON.stringify(
			flow === "shared"
				? flowFixture.sharedInput(id)
				: flowFixture
					? flowFixture.flowInput(item, flow)
					: { input, question },
		),
	);
	const fd = openSync(join(dir, "run.log"), "wx", 0o600);
	const env = {
		PATH: process.env.PATH,
		LANG: "en_US.UTF-8",
		TZ: "Asia/Shanghai",
		HOME: join(dir, "home"),
		TMPDIR: join(dir, "tmp"),
		PI_CODING_AGENT_DIR: agent,
		DEV_HANDLE,
		MEMORY_API_ORIGIN,
		STUDY,
		MEMORY_BUDGET_CNY: process.env.MEMORY_BUDGET_CNY,
	};
	const child = spawn(
		process.execPath,
		["node_modules/vite-node/vite-node.mjs", "scripts/memory-live-worker.mjs"],
		{ env, stdio: ["ignore", fd, fd] },
	);
	closeSync(fd);
	const code = await new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", resolve);
	});
	if (code !== 0) throw Error(`${id} ${group} failed. Inspect isolated run.log`);
	const result = data(file);
	console.log(id, group, result.status, result.calls.length, result.ms, result.files?.length ?? 0);
	return result;
}
const suffix = process.env.MEMORY_ROUND ? `-${process.env.MEMORY_ROUND}` : "";
if (suffix) assert(/^-[a-z0-9]+$/.test(suffix) && (flow || (uncapped && large === "natural")));
async function trial(id) {
	if (flow) return run(id, `${flow}-${pair}-sync${suffix}`);
	if (large) {
		await run(
			id,
			large === "direct"
				? `B-${pair.split("-")[0]}-off`
				: `${large}-${pair}${uncapped ? "-sync" : "-syncLimited"}${suffix}`,
		);
		return;
	}
	const source = await run(id, "seed");
	if (!source.ok) console.log("Scoring partial snapshot", id);
	const mode = process.env.NATURAL === "1" ? "natural" : process.env.SINGLE_QUERY === "1" ? "single" : "C";
	if (pair || mode !== "C") {
		await run(id, pair ? `${mode}-${pair}` : mode);
		return;
	}
	if (process.env.VERIFIED === "1") {
		await run(id, "verified");
		return;
	}
	if (id === "T02") await run(id, "save");
	await Promise.all(["A", "B", "C"].map((g) => run(id, g)));
}
const queue = [...ids];
await Promise.all(
	Array.from({ length: 3 }, async () => {
		while (queue.length) await trial(queue.shift());
	}),
);

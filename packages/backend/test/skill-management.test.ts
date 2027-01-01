import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getAgentDir, ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createExecutionHandlers } from "../src/execution-handlers";
import { PiBackend, type PiBackendOptions } from "../src/pi-backend";

const taskRoot = resolve(import.meta.dirname, "../../../.local/tmp/skill-mcp-toggles/resources");
let agent: string;
let root: string | undefined;
let backend: PiBackend | undefined;

function isInside(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return !!path && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

beforeEach(() => {
	mkdirSync(taskRoot, { recursive: true });
	root = mkdtempSync(join(realpathSync(taskRoot), "case-"));
	agent = join(root, "agent");
	const home = join(root, "home");
	const tmp = join(root, "tmp");
	for (const dir of [join(agent, "sessions"), home, tmp]) mkdirSync(dir, { recursive: true });
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("TMPDIR", tmp);
	vi.stubEnv("TMP", tmp);
	vi.stubEnv("TEMP", tmp);
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", undefined);
	expect(realpathSync(homedir())).toBe(home);
	expect(realpathSync(tmpdir())).toBe(tmp);
	expect(realpathSync(getAgentDir())).toBe(agent);
	expect(realpathSync(join(agent, "sessions"))).toBe(join(agent, "sessions"));
});

afterEach(async () => {
	await backend?.shutdown();
	backend = undefined;
	vi.unstubAllEnvs();
	if (root) rmSync(root, { recursive: true, force: true });
	root = undefined;
});

function project(name: string): string {
	assert(root);
	const cwd = join(root, name);
	// Bound SDK ancestor discovery so the application's own workspace skills don't enter the fixture.
	mkdirSync(join(cwd, ".git"), { recursive: true });
	return cwd;
}

function createSkill(base: string, name: string, manual = false): string {
	const dir = join(base, name);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "SKILL.md");
	writeFileSync(
		file,
		`---\nname: ${name}\ndescription: Fixture ${name}\n${manual ? "disable-model-invocation: true\n" : ""}---\n# Fixture\n`,
	);
	return file;
}

function start(options: PiBackendOptions = {}) {
	backend = new PiBackend({ projectTrust: false, permissionGates: false, ...options });
	return createExecutionHandlers(backend);
}

type Api = ReturnType<typeof start>;

async function open(api: Api, cwd: string): Promise<string> {
	// New SDK managers do not write until a session is used. Check the actual destination first.
	const probe = SessionManager.create(cwd);
	const dir = probe.getSessionDir();
	expect(isInside(join(agent, "sessions"), dir)).toBe(true);
	const { sessionId, sessionFile } = await api.createSession({ options: { cwd } });
	expect(sessionFile && dirname(sessionFile)).toBe(dir);
	return sessionId;
}

const builtinSkillsDir = resolve(import.meta.dirname, "../skills");
const desktopSkillsDir = resolve(import.meta.dirname, "../../desktop/resources/ui-plugins/skills");

it("hides only host-packaged skills from the management list, leaving them in the command menu", async () => {
	const cwd = project("with-user-skill");
	const userSkill = createSkill(join(cwd, ".pi", "skills"), "video-creation", true);
	const api = start({
		builtinSkillsDir,
		desktopIntegration: { additionalSkillPaths: [desktopSkillsDir], appendSystemPrompt: [] },
	});
	const sessionId = await open(api, cwd);
	const resources = await api.getLoadedResources({ sessionId });
	expect(resources.skills).toEqual([
		expect.objectContaining({
			id: expect.any(String),
			name: "video-creation",
			description: "Fixture video-creation",
			path: userSkill,
			scope: "project",
			source: expect.any(String),
			disableModelInvocation: true,
			enabled: true,
		}),
	]);
	expect(resources.skillDiagnostics).toContainEqual(
		expect.objectContaining({
			type: "collision",
			path: join(builtinSkillsDir, "video-creation", "SKILL.md"),
		}),
	);
	expect(await api.listSlashCommands({ sessionId })).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ name: "skill:video-creation" }),
			expect.objectContaining({ name: "skill:video-understanding" }),
			expect.objectContaining({ name: "skill:percho-ui-plugin" }),
		]),
	);
});

async function entries(api: Api, sessionId: string) {
	return (await api.getLoadedResources({ sessionId })).skills;
}

async function commands(api: Api, sessionId: string) {
	return (await api.listSlashCommands({ sessionId })).map(({ name }) => name);
}

it("does not silently reactivate optional skills if the saved selection is corrupt", async () => {
	const cwd = project("corrupt");
	createSkill(join(cwd, ".pi", "skills"), "optional");
	writeFileSync(join(agent, "disabled-skills.json"), "{broken");
	const api = start({ builtinSkillsDir });
	const id = await open(api, cwd);
	expect(await commands(api, id)).not.toContain("skill:optional");
	expect(await commands(api, id)).toContain("skill:video-creation");
	expect((await api.getLoadedResources({ sessionId: id })).skillDiagnostics).toContainEqual(
		expect.objectContaining({ message: expect.stringContaining("disabled-skills.json") }),
	);
});

it("protects packaged skill IDs and refuses IDs outside an untrusted session's resource list", async () => {
	const trusted = project("trusted");
	const untrusted = project("untrusted");
	createSkill(join(trusted, ".pi", "skills"), "trusted-only");
	createSkill(join(untrusted, ".pi", "skills"), "untrusted-only");
	const trust = new ProjectTrustStore(agent);
	trust.set(trusted, true);
	trust.set(untrusted, false);
	const api = start({ builtinSkillsDir, projectTrust: true });
	const trustedId = await open(api, trusted);
	const untrustedId = await open(api, untrusted);
	const [local] = await entries(api, trustedId);
	expect(local?.name).toBe("trusted-only");
	expect(await entries(api, untrustedId)).toEqual([]);
	const packaged = (await api.listSlashCommands({ sessionId: untrustedId })).find(
		({ name }) => name === "skill:video-creation",
	);
	assert(packaged?.skillId && local?.id);
	for (const skillId of [packaged.skillId, local.id, local.path]) {
		await expect(api.setSkillEnabled({ sessionId: untrustedId, skillId, enabled: false })).rejects.toThrow();
	}
	expect(await commands(api, untrustedId)).toContain("skill:video-creation");
	trust.set(trusted, false);
	await expect(
		api.setSkillEnabled({ sessionId: trustedId, skillId: local.id, enabled: false }),
	).rejects.toThrow();
	trust.set(trusted, true);
	expect((await entries(api, await open(api, trusted)))[0]?.enabled).toBe(true);
});

it("shares state across projects using the same file and backend restarts, without enabling shadowed copies", async () => {
	const first = project("first");
	const second = project("linked");
	const different = project("different");
	const source = createSkill(join(first, ".pi", "skills"), "video-creation", true);
	const aliasDir = join(second, ".pi", "skills");
	mkdirSync(aliasDir, { recursive: true });
	symlinkSync(dirname(source), join(aliasDir, "video-creation"), "junction");
	const unrelated = createSkill(join(different, ".pi", "skills"), "video-creation");
	const original = readFileSync(source, "utf8");
	let api = start({ builtinSkillsDir });
	const firstId = await open(api, first);
	const secondId = await open(api, second);
	const unrelatedId = await open(api, different);
	const [winner] = await entries(api, firstId);
	const [link] = await entries(api, secondId);
	const [other] = await entries(api, unrelatedId);
	assert(winner?.id && backend);
	const skillId = winner.id;
	expect(link?.id).toBe(skillId);
	expect(other?.id).not.toBe(skillId);
	expect(other?.path).toBe(unrelated);

	const disabled = await api.setSkillEnabled({ sessionId: firstId, skillId, enabled: false });
	expect(disabled).toMatchObject({ skills: [{ id: skillId, enabled: false }], pending: [], failed: [] });
	expect((await entries(api, secondId))[0]).toMatchObject({ id: skillId, enabled: false });
	expect((await entries(api, unrelatedId))[0]?.enabled).toBe(true);
	await backend.shutdown();

	api = start({ builtinSkillsDir });
	const reopened = await open(api, second);
	expect((await entries(api, reopened))[0]).toMatchObject({
		id: skillId,
		enabled: false,
		disableModelInvocation: true,
	});
	expect(await commands(api, reopened)).not.toContain("skill:video-creation");
	const enabled = await api.setSkillEnabled({ sessionId: reopened, skillId, enabled: true });
	expect(enabled.skills[0]).toMatchObject({ id: skillId, enabled: true, disableModelInvocation: true });
	expect(await commands(api, await open(api, first))).toContain("skill:video-creation");
	expect(readFileSync(source, "utf8")).toBe(original);
});

it("refuses a stale selection after a skill link changes targets", async () => {
	const cwd = project("retargeted");
	const before = createSkill(join(dirname(cwd), "original"), "replaceable");
	const after = createSkill(join(dirname(cwd), "replacement"), "replaceable");
	const dir = join(cwd, ".pi", "skills", "replaceable");
	mkdirSync(dirname(dir), { recursive: true });
	symlinkSync(dirname(before), dir, "junction");
	const api = start();
	const sessionId = await open(api, cwd);
	const [original] = await entries(api, sessionId);
	assert(original?.id);
	rmSync(dir);
	symlinkSync(dirname(after), dir, "junction");
	await expect(api.setSkillEnabled({ sessionId, skillId: original.id, enabled: false })).rejects.toThrow();
	expect(await entries(api, sessionId)).toEqual([]);
	const fresh = await open(api, cwd);
	const [replacement] = await entries(api, fresh);
	expect(replacement?.id).not.toBe(original.id);
	expect(replacement?.enabled).toBe(true);
});

it("persists concurrent choices and remembers a disabled skill that returns at the same path", async () => {
	const cwd = project("concurrent");
	const dir = join(cwd, ".pi", "skills");
	const firstFile = createSkill(dir, "alpha");
	createSkill(dir, "beta");
	let api = start();
	const sessionId = await open(api, cwd);
	const ids = new Map((await entries(api, sessionId)).map((skill) => [skill.name, skill.id]));
	const firstId = ids.get("alpha");
	const secondId = ids.get("beta");
	assert(firstId && secondId && backend);
	await Promise.all([
		api.setSkillEnabled({ sessionId, skillId: firstId, enabled: false }),
		api.setSkillEnabled({ sessionId, skillId: secondId, enabled: false }),
	]);
	rmSync(firstFile);
	expect(await entries(api, sessionId)).toMatchObject([{ id: secondId, enabled: false }]);
	await backend.shutdown();

	createSkill(dir, "alpha");
	api = start();
	const restartedId = await open(api, cwd);
	expect(await entries(api, restartedId)).toEqual([
		expect.objectContaining({ id: firstId, enabled: false }),
		expect.objectContaining({ id: secondId, enabled: false }),
	]);
});

it("keeps the schedule manual available and ignores old disable records for newly packaged files", async () => {
	const cwd = project("host-package");
	assert(root);
	const bundled = join(root, "bundled");
	const video = createSkill(bundled, "video-creation");
	createSkill(bundled, "percho-schedule");
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ skills: [video] }));
	let api = start();
	const sessionId = await open(api, cwd);
	const [skill] = await entries(api, sessionId);
	assert(skill?.id && backend);
	await api.setSkillEnabled({ sessionId, skillId: skill.id, enabled: false });
	await backend.shutdown();

	api = start({ builtinSkillsDir: bundled });
	await backend.startSchedules();
	const desktopId = await open(api, cwd);
	expect(await entries(api, desktopId)).toEqual([]);
	await expect(
		api.setSkillEnabled({ sessionId: desktopId, skillId: skill.id, enabled: true }),
	).rejects.toThrow();
	expect(await commands(api, desktopId)).toEqual(
		expect.arrayContaining(["skill:video-creation", "skill:percho-schedule"]),
	);
});

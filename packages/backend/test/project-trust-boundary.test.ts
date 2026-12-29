import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveProjectTrust } from "../src/project/trust";

function fixture(withResources = false) {
	const base = resolve(import.meta.dirname, "../../../.local/tmp/project-trust-boundary");
	mkdirSync(base, { recursive: true });
	const root = mkdtempSync(join(realpathSync(base), "case-"));

	// Pi walks ancestor skill directories. Keep probes inside the fixture and its trust store real.
	const externalSkills = new Set<string>();
	let directory = root;
	while (dirname(directory) !== directory) {
		directory = dirname(directory);
		externalSkills.add(join(directory, ".agents", "skills"));
	}
	const existsSync = fs.existsSync;
	const access = vi
		.spyOn(fs, "existsSync")
		.mockImplementation(
			(path) => (typeof path !== "string" || !externalSkills.has(path)) && existsSync(path),
		);
	onTestFinished(() => {
		access.mockRestore();
		syncBuiltinESMExports();
		rmSync(root, { recursive: true, force: true });
	});
	syncBuiltinESMExports();

	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	if (withResources) {
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	}
	return { root, cwd, trustStore: new ProjectTrustStore(agentDir) };
}

describe("resolveProjectTrust with a real trust store", () => {
	it.each([
		{ decision: false, expected: false },
		{ decision: true, expected: true },
		{ decision: null, expected: true },
	])("honors $decision for an empty project without asking", async ({ decision, expected }) => {
		const { cwd, trustStore } = fixture();
		expect(hasTrustRequiringProjectResources(cwd)).toBe(false);
		if (decision !== null) trustStore.set(cwd, decision);
		const askUser = vi.fn(async () => 0);
		await expect(resolveProjectTrust({ cwd, trustStore, defaultProjectTrust: "ask", askUser })).resolves.toBe(
			expected,
		);
		expect(askUser).not.toHaveBeenCalled();
		expect(trustStore.get(cwd)).toBe(decision);
	});

	it("asks about skills in a parent directory inside the fixture", async () => {
		const { root, cwd, trustStore } = fixture();
		mkdirSync(join(root, ".agents", "skills"), { recursive: true });
		const askUser = vi.fn(async () => 1);
		await expect(resolveProjectTrust({ cwd, trustStore, defaultProjectTrust: "ask", askUser })).resolves.toBe(
			false,
		);
		expect(askUser).toHaveBeenCalledExactlyOnceWith(cwd, expect.any(Array));
		expect(trustStore.get(cwd)).toBe(false);
	});

	it.each([
		{ defaultProjectTrust: "always" as const, expected: true },
		{ defaultProjectTrust: "never" as const, expected: false },
	])(
		"preserves $defaultProjectTrust for projects with resources",
		async ({ defaultProjectTrust, expected }) => {
			const { cwd, trustStore } = fixture(true);
			expect(hasTrustRequiringProjectResources(cwd)).toBe(true);
			const askUser = vi.fn(async () => 0);
			await expect(resolveProjectTrust({ cwd, trustStore, defaultProjectTrust, askUser })).resolves.toBe(
				expected,
			);
			expect(askUser).not.toHaveBeenCalled();
		},
	);
});

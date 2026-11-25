import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveProjectTrust } from "../src/project/trust";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(withResources = false) {
	const root = mkdtempSync(join(tmpdir(), "percho-project-trust-test-"));
	roots.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	if (withResources) {
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	}
	return { cwd, trustStore: new ProjectTrustStore(agentDir) };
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

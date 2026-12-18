import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { createExecutionHandlers } from "../src/execution-handlers";
import { PiBackend } from "../src/pi-backend";

it("lists builtin capabilities without creating a session", async () => {
	const base = resolve(".local/tmp/extensions-card-ui/fixtures");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "builtin-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", root);
	const backend = new PiBackend({ defaultCwd: root });
	try {
		const capabilities = await createExecutionHandlers(backend).getBuiltinCapabilities({});
		expect(capabilities).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "codemode", available: true }),
				expect.objectContaining({ id: "tool-search", available: true }),
				expect.objectContaining({ id: "mcp", available: true }),
				expect.objectContaining({ id: "llama.cpp", available: false, reason: expect.any(String) }),
			]),
		);
	} finally {
		await backend.shutdown();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	}
});

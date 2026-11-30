import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { textReply, workflow } from "./helpers/subagent-workflow";

it("模型配置告警经公开查询和会话基线可读，修复后清除且不阻断有效模型", async () => {
	const f = await workflow(() => textReply("ok"));
	try {
		const path = join(f.agentDir, "models.json");
		const original = await readFile(path, "utf8");
		const broken = JSON.parse(original);
		broken.providers["async-fixture"].models[0].contextWindow = "32000";
		await writeFile(path, JSON.stringify(broken));
		await f.backend.settings.listProviders();
		const warning = await f.backend.settings.getModelDiagnostics();
		expect(warning).toContain("contextWindow");
		expect(warning).not.toContain("private-fixture");
		const meta = await f.backend.createSession({ cwd: f.cwd });
		expect(f.backend.getSessionBaseline(meta.sessionId).meta.modelDiagnostic).toBe(warning);
		await writeFile(path, '{"apiKey":UNQUOTED_TEST_CREDENTIAL}');
		await f.backend.settings.listProviders();
		const syntaxWarning = await f.backend.settings.getModelDiagnostics();
		expect(syntaxWarning).toContain("Failed to parse models.json");
		expect(syntaxWarning).not.toContain("UNQUOTED");
		expect(f.backend.getSessionBaseline(meta.sessionId).meta.modelDiagnostic).toBe(syntaxWarning);
		await writeFile(path, original);
		await f.backend.settings.listProviders();
		expect(await f.backend.settings.getModelDiagnostics()).toBeNull();
		expect(f.backend.getSessionBaseline(meta.sessionId).meta.modelDiagnostic).toBeNull();
		const valid = await f.create();
		expect((await f.run(valid.sessionId, "hello")).transcript.messages).toEqual(
			expect.arrayContaining([expect.objectContaining({ kind: "assistant", text: "ok" })]),
		);
	} finally {
		await f.close();
	}
});

it("保存模型已不可用时回退提示保留到会话快照，明确选模型后清除", async () => {
	const f = await workflow(() => textReply("ok"));
	try {
		const original = await f.create();
		await f.run(original.sessionId, "hello");
		const file = original.sessionFile as string;
		await f.backend.closeSession(original.sessionId);
		SessionManager.open(file).appendModelChange("retired-provider", "retired-model");
		const restored = await f.backend.openSession(file);
		expect(restored.modelFallbackMessage).toContain("retired-model");
		expect(f.backend.getSessionBaseline(restored.sessionId).meta.modelFallbackMessage).toBe(
			restored.modelFallbackMessage,
		);
		await f.backend.setModel(restored.sessionId, "async-fixture", "fixture");
		expect(f.backend.getSessionBaseline(restored.sessionId).meta.modelFallbackMessage).toBeUndefined();
	} finally {
		await f.close();
	}
});

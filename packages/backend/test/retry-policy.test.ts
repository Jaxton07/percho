import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { latch, textReply, workflow } from "./helpers/subagent-workflow";

test.each(["request", "summary"] as const)(
	"%s retries five times with exponential backoff, then stops",
	async (kind) => {
		const started = latch();
		let attempts = 0;
		const app = await workflow(
			(context) => {
				const summary = JSON.stringify(context.messages[0]).includes("context summarization assistant");
				if ((kind === "summary") !== summary) return textReply("history response");
				if (++attempts === 1) vi.useFakeTimers();
				started.resolve();
				return { ...textReply(""), stopReason: "error", errorMessage: "503 Service Unavailable" };
			},
			{ retry: { enabled: true } },
		);
		const delays: number[] = [];
		const off = app.backend.onEvent((_id, event) => {
			if (kind === "request" && event.type === "auto_retry_start") delays.push(event.delayMs);
			if (kind === "summary" && event.type === "summarization_retry_scheduled") delays.push(event.delayMs);
		});
		try {
			const path = join(app.agentDir, "settings.json");
			const settings = JSON.parse(await readFile(path, "utf8"));
			await writeFile(
				path,
				JSON.stringify({ ...settings, compaction: { enabled: false, keepRecentTokens: 50 } }),
			);
			const session = await app.create();
			if (kind === "summary") {
				for (let i = 0; i < 3; i++) await app.run(session.sessionId, `history ${i} ${"old ".repeat(100)}`);
			}
			const request =
				kind === "request" ? app.run(session.sessionId, "hello") : app.backend.compact(session.sessionId);
			const outcome =
				kind === "summary" ? expect(request).rejects.toThrow("503 Service Unavailable") : request;
			await started.promise;
			await vi.advanceTimersByTimeAsync(65000);
			vi.useRealTimers();
			await outcome;
			expect(attempts).toBe(6);
			expect(delays).toEqual([2000, 4000, 8000, 16000, 32000]);
			const saved = await readFile(session.sessionFile as string, "utf8");
			expect(saved).not.toContain('"type":"compaction"');
			if (kind === "summary") expect(saved).toContain("history 0");
			else expect(saved).toContain("503 Service Unavailable");
		} finally {
			off();
			vi.useRealTimers();
			await app.close();
		}
	},
	30000,
);

test("preserves explicit SDK retry settings", () => {
	expect(SettingsManager.inMemory().getRetrySettings().maxRetries).toBe(5);
	expect(SettingsManager.inMemory({ retry: { maxRetries: 2 } }).getRetrySettings().maxRetries).toBe(2);
});

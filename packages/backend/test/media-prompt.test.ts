import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { SessionMeta } from "@percho/shared";
import { emptyTranscript, reduceEvent } from "@percho/shared";
import { expect, test, vi } from "vitest";
import { MEDIA_PRESENTATION_PROMPT } from "../src/media-prompt";
import { runtimeLoopback } from "./helpers/runtime-loopback";
import { textReply, workflow } from "./helpers/subagent-workflow";

test.each(["desktop", "ssh"] as const)(
	"%s sends media guidance once in the actual SDK system message",
	async (host) => {
		const app = await workflow(() => textReply("ok"), {
			agentDocsDir: resolve(import.meta.dirname, "../agent-docs"),
			desktopIntegration:
				host === "desktop" ? { appendSystemPrompt: ["DESKTOP_ONLY"], additionalSkillPaths: [] } : undefined,
		});
		const remote = host === "ssh" ? runtimeLoopback(app.backend, app.agentDir) : undefined;
		try {
			if (remote) {
				await remote.client.attach("media-guidance");
				const { sessionId } = (await remote.client.invoke("createSession", {
					options: { cwd: app.cwd, provider: "async-fixture", modelId: "fixture" },
				})) as SessionMeta;
				await remote.client.invoke("prompt", { sessionId, text: "Deliver the video" });
				await vi.waitFor(() =>
					expect(remote.events).toContainEqual(
						expect.objectContaining({
							method: "onEvent",
							payload: expect.objectContaining({
								sessionId,
								event: expect.objectContaining({ type: "agent_settled" }),
							}),
						}),
					),
				);
			} else {
				const { sessionId } = await app.create();
				await app.run(sessionId, "Deliver the video");
			}
			const system = app.requests[0].messages
				.filter((m) => m.role === "system")
				.flatMap((m) => [m.content, ...Object.values(m.sections ?? {})])
				.join("\n");
			expect(system.split(MEDIA_PRESENTATION_PROMPT)).toHaveLength(2);
			expect(system.includes("DESKTOP_ONLY")).toBe(host === "desktop");
			expect(system).toContain("Percho docs:");
		} finally {
			remote?.close();
			await app.close();
		}
	},
);

test("live Markdown pictures keep their saved version when the source changes", async () => {
	const app = await workflow(() => textReply("![cover](./cover.png)"));
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWP4z8DwHwAFAAH/e+m+7wAAAABJRU5ErkJggg==",
		"base64",
	);
	try {
		app.trustProject();
		await writeFile(resolve(app.cwd, "cover.png"), png);
		const { sessionId } = await app.create();
		let transcript = emptyTranscript();
		const off = app.backend.onEvent((id, event) => {
			if (id === sessionId) transcript = reduceEvent(transcript, event);
		});
		try {
			await app.run(sessionId, "Show cover");
		} finally {
			off();
		}
		const reply = transcript.messages.findLast((m) => m.kind === "assistant" && m.text);
		if (reply?.kind !== "assistant") throw Error("Missing reply");
		const snapshot = reply.markdownImages?.[0];
		expect(snapshot?.path).toBe("./cover.png");
		await writeFile(resolve(app.cwd, "cover.png"), "replaced");
		const data = await app.backend.readSessionMedia(sessionId, {
			target: "./cover.png",
			asset: snapshot?.asset,
			version: snapshot?.asset,
			offset: 0,
		});
		expect(data.data).toEqual(png.toString("base64"));
	} finally {
		await app.close();
	}
});

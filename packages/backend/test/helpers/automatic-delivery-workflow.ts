import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/pi-ai";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import { callReply, isParentReport, latch, textReply, workflow } from "./subagent-workflow";

/** Both real sources target one real parent; only its external model responses are held. */
export async function automaticDeliveryWorkflow() {
	const childStarted = latch(),
		releaseChild = latch(),
		parentStarted = latch(),
		releaseParent = latch();
	const parentRequests: Context[] = [];
	let ready = false,
		held = false,
		active = 0,
		peak = 0,
		failNext = false;
	const app = await workflow(
		async (context) => {
			const summary = context.messages.some(
				(m) => m.role === "system" && JSON.stringify(m.content).includes("context summarization assistant"),
			);
			if (
				!summary &&
				context.messages.some(
					(m) =>
						m.role === "user" &&
						!isParentReport(m) &&
						JSON.stringify(m.content).includes("CHILD_SHARED_DELIVERY"),
				)
			) {
				if (!context.messages.some((m) => m.role === "toolResult"))
					return callReply("read", { path: "shared.txt" });
				childStarted.resolve();
				await releaseChild.promise;
				return textReply("CHILD_SHARED_REPORT");
			}
			parentRequests.push(structuredClone(context));
			peak = Math.max(peak, ++active);
			try {
				if (!ready) {
					const results = context.messages.filter((m) => m.role === "toolResult");
					if (!results.some((m) => m.toolName === "channel_manage"))
						return callReply("channel_manage", { action: "create", topic: "delivery" });
					if (!results.some((m) => m.toolName === "subagent"))
						return callReply("subagent", { title: "Shared delivery", task: "CHILD_SHARED_DELIVERY" });
					if (!results.some((m) => m.toolName === "bash"))
						return callReply("bash", { command: "printf 'once\\n' >> parent-effect.txt" });
					ready = true;
					return textReply("Parent naturally idle with two independent sources. ".repeat(50));
				}
				if (!held) {
					held = true;
					parentStarted.resolve();
					await releaseParent.promise;
				}
				if (failNext) {
					failNext = false;
					return {
						...textReply(""),
						stopReason: "error",
						errorMessage: "Controlled automatic request failure",
					};
				}
				if (summary)
					return textReply(
						"The parent is subscribed to delivery and has one delegated child awaiting its report.",
					);
				const assistant = context.messages.findLastIndex((message) => message.role === "assistant");
				const last = context.messages
					.slice(assistant + 1)
					.findLast((message) => message.role === "toolResult");
				return last?.toolName === "channel_read"
					? textReply("Parent handled current channel contents and delegated reports.")
					: callReply("channel_read", { topic: "delivery" }, `read-${parentRequests.length}`);
			} finally {
				active--;
			}
		},
		{ channelWatchEnabled: true },
	);
	try {
		await promisify(execFile)("git", ["init", "-q", app.cwd], {
			env: {
				PATH: process.env.PATH,
				HOME: app.agentDir,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			},
		});
		await writeFile(join(app.cwd, "shared.txt"), "Saved original child evidence");
		await writeFile(
			join(app.agentDir, "settings.json"),
			JSON.stringify({
				cacheWarming: "off",
				retry: { enabled: false },
				channelWatchEnabled: true,
				compaction: { enabled: false, keepRecentTokens: 128, reserveTokens: 1024 },
			}),
		);
		new ProjectTrustStore(app.agentDir).set(app.cwd, true);
		const parent = await app.create();
		await app.run(parent.sessionId, "SETUP_AUTO_DELIVERY");
		await childStarted.promise;
		const databaseId = (await app.backend.getChannelDirectory()).databaseId;
		if (!databaseId) throw new Error("Missing actual channel database");
		return {
			...app,
			parent,
			parentRequests,
			releaseChild,
			releaseParent,
			parentStarted,
			peak: () => peak,
			failNextParent: () => {
				failNext = true;
			},
			post: async (number: number) => {
				const result = await app.backend.postChannelMessage({
					databaseId,
					projectRoot: app.cwd,
					topic: "delivery",
					requestId: `delivery-${number}`,
					body: `CHANNEL_SHARED_${number}`,
				});
				expect(result.message?.body).toBe(`CHANNEL_SHARED_${number}`);
				return result;
			},
			async settled() {
				await expect
					.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
					.toBe(false);
			},
			async close() {
				releaseChild.resolve();
				releaseParent.resolve();
				await app.close();
			},
		};
	} catch (error) {
		releaseChild.resolve();
		releaseParent.resolve();
		await app.close();
		throw error;
	}
}

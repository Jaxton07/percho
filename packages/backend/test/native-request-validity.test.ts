import type { Model } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import type { SessionRegistry } from "../src/session/registry";
import { latch, textReply, workflow } from "./helpers/subagent-workflow";

test.each(["model", "branch", "ui-state"] as const)(
	"a %s change during routing follows the SDK request lifecycle",
	async (change) => {
		const app = await workflow(() => textReply("completed"));
		try {
			const { sessionId } = await app.create();
			await app.run(sessionId, "prior request");
			app.requests.length = 0;
			const entry = (app.backend as unknown as { registry: SessionRegistry }).registry.get(sessionId);
			if (!entry || entry.readOnly) throw new Error("missing writable session");
			const session = entry.session;
			const physical = session.model;
			if (!physical) throw new Error("missing model");
			const virtual = {
				...physical,
				id: "router",
				api: "pi-virtual",
				contextWindow: 0,
			} as Model<"pi-virtual">;
			const entered = latch();
			const release = latch();
			const settled = latch();
			session.subscribe((event) => {
				if (event.type === "agent_settled") settled.resolve();
			});
			session.modelRuntime.resolveModel = async () => {
				entered.resolve();
				await release.promise;
				return { model: physical, thinkingLevel: "off" };
			};
			session.setAutoCompactionEnabled(true);
			await session.setModel(virtual);
			await app.backend.prompt(sessionId, "accepted routing input");
			await entered.promise;
			if (change === "model") await session.setModel(physical);
			else if (change === "branch") {
				const target = session.sessionManager
					.getBranch()
					.find((item) => item.type === "message" && item.message.role === "user");
				if (!target) throw new Error("missing prior user entry");
				session.sessionManager.branch(target.id);
				session.refreshContext();
			} else session.sessionManager.appendCustomEntry("fixture-ui-state", { marker: "ui-only" });
			release.resolve();
			await settled.promise;
			expect(app.requests).toHaveLength(1);
			expect(JSON.stringify(app.requests[0].messages)).toContain("accepted routing input");
			expect(app.requests[0].messages).toContainEqual(
				expect.objectContaining({
					role: "assistant",
					content: [{ type: "text", text: "completed" }],
				}),
			);
			expect(JSON.stringify(app.requests[0].messages)).not.toContain("ui-only");
		} finally {
			await app.close();
		}
	},
	30000,
);

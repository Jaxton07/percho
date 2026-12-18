import assert from "node:assert/strict";
import { test } from "node:test";
import { subagentModel } from "./subagent-model.mjs";

test("the loopback model delegates from both supported user content representations", async () => {
	const model = await subagentModel();
	try {
		model.configure(25);
		for (const content of ["PERF_START", [{ type: "text", text: "PERF_START" }]]) {
			const response = await fetch(`${model.url}/chat/completions`, {
				method: "POST",
				body: JSON.stringify({ messages: [{ role: "user", content }] }),
			});
			const text = await response.text();
			assert(text.includes('"name":"subagent"'), "Parent must actually delegate");
			assert(text.includes("PERF_CHILD 5"));
		}
		model.check();
	} finally {
		await model.close();
	}
});

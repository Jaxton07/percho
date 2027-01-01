import type { SessionEventEnvelope, SessionGoal } from "@percho/shared";
import { expect, it, vi } from "vitest";
import type { PiBackend } from "../src/pi-backend";
import { runtimeLoopback } from "./helpers/runtime-loopback";

it("settles SSH goal snapshots and events on the execution clock without mutating the source", async () => {
	const goal: SessionGoal = {
		id: "goal",
		text: "Check progress",
		status: "active",
		phase: "working",
		elapsedMs: 2_000,
		runningSince: 100_000,
	};
	const stopped: SessionGoal = { ...goal, status: "paused", runningSince: undefined };
	const baseline = { goal };
	const summaries = [baseline, { goal: stopped }, { goal: null }, {}];
	let emit: Parameters<PiBackend["onEvent"]>[0] | undefined;
	const backend = new Proxy(
		{
			getLoadedSessions: () => summaries,
			getSessionBaseline: () => baseline,
			onEvent: (handler: Parameters<PiBackend["onEvent"]>[0]) => {
				emit = handler;
				return () => {};
			},
		},
		{
			get: (target, key, receiver) =>
				Reflect.has(target, key)
					? Reflect.get(target, key, receiver)
					: typeof key === "string" && key.startsWith("on")
						? () => () => {}
						: undefined,
		},
	) as unknown as PiBackend;
	const bridge = runtimeLoopback(backend, "/unused-test-agent");
	const clock = vi.spyOn(Date, "now").mockReturnValue(105_000);
	try {
		await bridge.client.attach("desktop");
		const projected = { ...goal, elapsedMs: 7_000, runningSince: 105_000 };
		expect(await bridge.client.invoke("getSessionBaseline", { sessionId: "session" })).toEqual({
			goal: projected,
		});
		expect(await bridge.client.invoke("getLoadedSessions")).toEqual([
			{ goal: projected },
			{ goal: stopped },
			{ goal: null },
			{},
		]);

		if (!emit) throw new Error("Runtime event subscription missing");
		clock.mockReturnValue(106_000);
		emit("session", { type: "goal_update", goal }, 11);
		emit("session", { type: "goal_update", goal: null }, 12);
		await vi.waitFor(() => expect(bridge.events).toHaveLength(2));
		const envelopes = bridge.events.map(({ payload }) => payload as SessionEventEnvelope);
		expect(envelopes).toMatchObject([
			{
				sessionId: "session",
				sequence: 11,
				event: { type: "goal_update", goal: { ...goal, elapsedMs: 8_000, runningSince: 106_000 } },
			},
			{ sessionId: "session", sequence: 12, event: { type: "goal_update", goal: null } },
		]);
		expect(goal).toMatchObject({ elapsedMs: 2_000, runningSince: 100_000 });
	} finally {
		clock.mockRestore();
		bridge.close();
	}
});

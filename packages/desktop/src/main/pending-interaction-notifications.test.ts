import { LOCAL_ENVIRONMENT } from "@percho/shared";
import { describe, expect, it, vi } from "vitest";
import { PendingInteractionNotifications } from "./pending-interaction-notifications";

const target = {
	environment: LOCAL_ENVIRONMENT,
	sessionId: "s",
	interaction: { id: "r", kind: "permission" as const },
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("live pending interaction notifications", () => {
	it("sends once, and invalidates clicks on resolution", async () => {
		const send = vi.fn();
		const observer = new PendingInteractionNotifications({
			enabled: () => true,
			background: () => true,
			ready: async () => {},
			send,
		});
		observer.request(target);
		observer.request(target);
		await tick();
		expect(send).toHaveBeenCalledTimes(1);
		const valid = send.mock.calls[0]?.[1] as () => boolean;
		expect(valid()).toBe(true);
		observer.resolve(target);
		expect(valid()).toBe(false);
	});
	it("checks readiness, preference, background and detach without replay", async () => {
		let ready!: () => void;
		let background = true;
		const wait = new Promise<void>((resolve) => {
			ready = resolve;
		});
		const send = vi.fn();
		const observer = new PendingInteractionNotifications({
			enabled: () => true,
			background: () => background,
			ready: () => wait,
			send,
		});
		observer.request(target);
		observer.detach(LOCAL_ENVIRONMENT);
		ready();
		await tick();
		expect(send).not.toHaveBeenCalled();
		background = false;
		observer.request(target);
		background = true;
		observer.request(target);
		await tick();
		expect(send).not.toHaveBeenCalled();
	});
});

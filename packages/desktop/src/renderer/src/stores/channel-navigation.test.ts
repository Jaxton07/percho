import { LOCAL_ENVIRONMENT } from "@percho/shared";
import { describe, expect, it } from "vitest";
import { useChannelNavigation } from "./channel-navigation";
import { currentNavigationToken, currentUserIntentToken } from "./session-navigation";

describe("channel navigation", () => {
	it("keeps sidebar and content independent and invalidates older navigation only on channel selection", () => {
		const store = useChannelNavigation.getState();
		const intent = currentUserIntentToken();
		const activation = currentNavigationToken();
		store.setSidebarMode("channels");
		expect(currentUserIntentToken()).toBe(intent);
		expect(currentNavigationToken()).toBe(activation);
		const target = {
			environment: LOCAL_ENVIRONMENT,
			databaseId: "db",
			projectRoot: "/project",
			topic: "topic",
		};
		store.openChannel(target);
		expect(currentUserIntentToken()).toBe(intent + 1);
		expect(currentNavigationToken()).toBe(activation + 1);
		expect(useChannelNavigation.getState()).toMatchObject({
			target,
			content: "channel",
			sidebarMode: "channels",
		});
		store.setSidebarMode("sessions");
		expect(useChannelNavigation.getState().content).toBe("channel");
		store.showConversation();
		expect(useChannelNavigation.getState()).toMatchObject({
			target,
			content: "conversation",
			sidebarMode: "sessions",
		});
	});
});

import { type ChannelHistoryPage, type ChannelObservedMessage, LOCAL_ENVIRONMENT } from "@percho/shared";
import { expect, it } from "vitest";
import {
	getChannelHistorySnapshot,
	mergeChannelHistoryPage,
	mergeConfirmedChannelMessage,
} from "../../stores/channel-history-cache";

it("keeps acknowledged IDs separate from the queried frontier and sorts large IDs exactly", () => {
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "frontier-test",
		projectRoot: "/p",
		topic: "t",
	};
	const message = (id: string): ChannelObservedMessage => ({
		id,
		topic: "t",
		sender: "s",
		authorKind: "human",
		handle: null,
		name: "n",
		at: "2026-01-01",
		body: id,
	});
	mergeChannelHistoryPage(target, {
		...target,
		messages: [message("9007199254740993"), message("2")],
		subscriberCount: 1,
		archived: false,
		upper: "9007199254740993",
		coveredThrough: "3",
		hasMore: true,
		direction: "newer",
	} satisfies ChannelHistoryPage);
	mergeConfirmedChannelMessage(target, message("9007199254740994"));
	mergeConfirmedChannelMessage(target, message("2"));
	const snapshot = getChannelHistorySnapshot(target);
	expect(snapshot.messages.map((entry) => entry.id)).toEqual(["2", "9007199254740993", "9007199254740994"]);
	expect(snapshot.frontier).toBe("3");
});

it("keeps newer metadata and acknowledged messages when an old page arrives", () => {
	const target = { environment: LOCAL_ENVIRONMENT, databaseId: "older-race", projectRoot: "/p", topic: "t" };
	const message = (id: string, body: string): ChannelObservedMessage => ({
		id,
		topic: "t",
		sender: "s",
		authorKind: "human",
		handle: null,
		name: "n",
		at: "2026-01-01",
		body,
	});
	const page = (overrides: Partial<ChannelHistoryPage>): ChannelHistoryPage => ({
		...target,
		messages: [],
		subscriberCount: 1,
		archived: false,
		upper: "100",
		coveredThrough: "100",
		hasMore: false,
		direction: "older",
		...overrides,
	});
	mergeChannelHistoryPage(target, page({ nextCursor: "old", hasMore: true }));
	mergeConfirmedChannelMessage(target, message("102", "confirmed"));
	mergeChannelHistoryPage(
		target,
		page({
			direction: "newer",
			upper: "102",
			coveredThrough: "101",
			messages: [message("101", "new")],
			nextCursor: "new",
			hasMore: true,
			archived: true,
			subscriberCount: 0,
		}),
	);
	mergeChannelHistoryPage(
		target,
		page({ messages: [message("102", "stale")], nextCursor: "older", hasMore: true }),
	);
	const snapshot = getChannelHistorySnapshot(target);
	expect(snapshot.frontier).toBe("101");
	expect(snapshot.newerCursor).toBe("new");
	expect(snapshot.olderCursor).toBe("older");
	expect(snapshot.page?.archived).toBe(true);
	expect(snapshot.messages.map((m) => [m.id, m.body])).toEqual([
		["101", "new"],
		["102", "confirmed"],
	]);
});

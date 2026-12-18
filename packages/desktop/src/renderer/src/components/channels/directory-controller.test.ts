import { describe, expect, it, vi } from "vitest";
import { createDirectoryController } from "./directory-controller";

describe("directory controller", () => {
	it("refreshes metadata across all loaded pages without changing pagination", async () => {
		const entry = (topic: string, lastMessageAt: string) => ({
			databaseId: "db",
			projectRoot: "/project",
			topic,
			subscriberCount: 0,
			archived: false,
			lastMessageAt,
		});
		let updated = false;
		const query = vi.fn(async (cursor?: string) =>
			cursor
				? { databaseId: "db", channels: [entry("second", updated ? "new" : "old")] }
				: { databaseId: "db", channels: [entry("first", "old")], nextCursor: "page2" },
		);
		const publish = vi.fn();
		const controller = createDirectoryController({ query, publish, current: () => true });
		controller.refresh();
		await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
		controller.more();
		await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
		updated = true;
		controller.changed("messages");
		await vi.waitFor(() => expect(publish.mock.lastCall?.[0].entries[1].lastMessageAt).toBe("new"));
		expect(publish.mock.lastCall?.[0].entries.map((item: { topic: string }) => item.topic)).toEqual([
			"first",
			"second",
		]);
		expect(query).toHaveBeenCalledTimes(4);
		controller.dispose();
	});
	it("discards an entire metadata refresh after membership changes", async () => {
		const entry = (topic: string, lastMessageAt: string) => ({
			databaseId: "db",
			projectRoot: "/project",
			topic,
			subscriberCount: 0,
			archived: false,
			lastMessageAt,
		});
		let finish!: (page: { databaseId: string; channels: ReturnType<typeof entry>[] }) => void;
		const query = vi
			.fn()
			.mockResolvedValueOnce({ databaseId: "db", channels: [entry("a", "old")], nextCursor: "p2" })
			.mockResolvedValueOnce({ databaseId: "db", channels: [entry("b", "old")] })
			.mockResolvedValueOnce({ databaseId: "db", channels: [entry("a", "stale")], nextCursor: "p2" })
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			)
			.mockResolvedValueOnce({ databaseId: "db", channels: [entry("new", "fresh")] });
		const publish = vi.fn();
		const controller = createDirectoryController({ query, publish, current: () => true });
		controller.refresh();
		await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
		controller.more();
		await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
		controller.changed("messages");
		await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(4));
		controller.changed("directory");
		finish({ databaseId: "db", channels: [entry("b", "stale")] });
		await vi.waitFor(() => expect(publish.mock.lastCall?.[0].entries[0].topic).toBe("new"));
		expect(
			publish.mock.calls.every(([value]) =>
				value.entries.every((item: { lastMessageAt: string }) => item.lastMessageAt !== "stale"),
			),
		).toBe(true);
		expect(query).toHaveBeenCalledTimes(5);
		controller.dispose();
	});

	it("does not publish a multi-page refresh after its filter becomes stale", async () => {
		const entry = (topic: string) => ({
			databaseId: "db",
			projectRoot: "/project",
			topic,
			subscriberCount: 0,
			archived: false,
			lastMessageAt: null,
		});
		let finish!: (page: { databaseId: string; channels: ReturnType<typeof entry>[] }) => void;
		let current = true;
		const query = vi
			.fn()
			.mockResolvedValueOnce({ databaseId: "db", channels: [entry("a")], nextCursor: "p2" })
			.mockResolvedValueOnce({ databaseId: "db", channels: [entry("b")], nextCursor: "p3" })
			.mockResolvedValueOnce({ databaseId: "db", channels: [entry("a")], nextCursor: "p2" })
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			);
		const publish = vi.fn();
		const controller = createDirectoryController({ query, publish, current: () => current });
		controller.refresh();
		await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
		controller.more();
		await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
		controller.changed("messages");
		await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(4));
		controller.more();
		expect(query).toHaveBeenCalledTimes(4);
		current = false;
		finish({ databaseId: "db", channels: [entry("b")] });
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(publish).toHaveBeenCalledTimes(2);
		expect(query).toHaveBeenCalledTimes(4);
		controller.dispose();
	});

	it("queues pagination ahead of repeated message refreshes", async () => {
		let finish!: (page: { databaseId: null; channels: never[]; nextCursor: string }) => void;
		const query = vi
			.fn()
			.mockResolvedValueOnce({ databaseId: null, channels: [], nextCursor: "p2" })
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			)
			.mockResolvedValueOnce({ databaseId: null, channels: [], nextCursor: "p3" })
			.mockResolvedValue({ databaseId: null, channels: [] });
		const publish = vi.fn();
		const controller = createDirectoryController({ query, publish, current: () => true });
		controller.refresh();
		await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
		controller.changed("messages");
		controller.more();
		controller.changed("messages");
		finish({ databaseId: null, channels: [], nextCursor: "p2" });
		await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(4));
		expect(query.mock.calls[2]).toEqual(["p2"]);
		await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(4));
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(query).toHaveBeenCalledTimes(4);
		controller.dispose();
	});

	it("refreshes after a single change during an in-flight query", async () => {
		let finish!: (value: { channels: never[]; databaseId: null }) => void;
		const query = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			)
			.mockResolvedValue({ channels: [], databaseId: null });
		const controller = createDirectoryController({ query, publish: () => {}, current: () => true });
		controller.refresh();
		controller.changed("messages");
		finish({ channels: [], databaseId: null });
		await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
		controller.dispose();
	});

	it("discards a stale page when structure changes during pagination", async () => {
		let finish!: (value: { channels: never[]; databaseId: null; nextCursor?: string }) => void;
		const query = vi
			.fn()
			.mockResolvedValueOnce({ channels: [], databaseId: null, nextCursor: "old" })
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			)
			.mockResolvedValue({ channels: [], databaseId: null, nextCursor: "new" });
		const publish = vi.fn();
		const controller = createDirectoryController({ query, publish, current: () => true });
		controller.refresh();
		await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
		controller.more();
		controller.changed("directory");
		expect(publish.mock.lastCall?.[0].cursor).toBeUndefined();
		finish({ channels: [], databaseId: null, nextCursor: "stale" });
		await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(3));
		expect(publish.mock.lastCall?.[0].cursor).toBe("new");
		expect(query).toHaveBeenCalledTimes(3);
		controller.dispose();
	});

	it("does not discard pagination when messages change", async () => {
		let finish!: (value: { channels: never[]; databaseId: null; nextCursor?: string }) => void;
		const query = vi
			.fn()
			.mockResolvedValueOnce({ channels: [], databaseId: null, nextCursor: "old" })
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			)
			.mockResolvedValue({ channels: [], databaseId: null });
		const publish = vi.fn();
		const controller = createDirectoryController({ query, publish, current: () => true });
		controller.refresh();
		await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
		controller.more();
		controller.changed("messages");
		finish({ channels: [], databaseId: null, nextCursor: "next" });
		await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(3));
		expect(publish.mock.calls[1]?.[0].cursor).toBe("next");
		controller.dispose();
	});

	it("rejects a response after the source becomes stale", async () => {
		let finish!: (value: { channels: never[]; databaseId: null }) => void;
		let current = true;
		const publish = vi.fn();
		const controller = createDirectoryController({
			query: () =>
				new Promise((resolve) => {
					finish = resolve;
				}),
			publish,
			current: () => current,
		});
		controller.refresh();
		current = false;
		finish({ channels: [], databaseId: null });
		await Promise.resolve();
		expect(publish).not.toHaveBeenCalled();
		controller.dispose();
	});
});

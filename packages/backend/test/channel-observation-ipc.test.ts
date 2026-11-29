import { COLLABORATION_CHANNELS } from "@percho/shared";
import { expect, test } from "vitest";

test("human channel post IPC is a strict environment write", () => {
	const post = COLLABORATION_CHANNELS.postChannelMessage;
	const confirm = COLLABORATION_CHANNELS.confirmChannelPost;
	expect(confirm.scope).toBe("environment");
	expect(confirm.operation).toBe("read");
	const lookup = { databaseId: "db", projectRoot: "/project", topic: "work", requestId: "request" };
	expect(() => confirm.validate(lookup)).not.toThrow();
	expect(() => confirm.validate({ ...lookup, body: "hello" })).toThrow();
	expect(post.operation).toBe("mutation");
	expect(post.scope).toBe("environment");
	const request = {
		databaseId: "db",
		projectRoot: "/project",
		topic: "work",
		requestId: "request",
		body: "hello",
	};
	expect(() => post.validate(request)).not.toThrow();
	for (const key of ["actor", "author", "permission", "sender"]) {
		expect(() => post.validate({ ...request, [key]: "forged" })).toThrow();
	}
});

test("channel observation IPC is read-only and validates exact DTO shapes", () => {
	const directory = COLLABORATION_CHANNELS.getChannelDirectory;
	const history = COLLABORATION_CHANNELS.getChannelHistory;
	expect(directory.operation).toBe("read");
	expect(history.operation).toBe("read");
	expect(directory.scope).toBe("environment");
	expect(history.scope).toBe("environment");
	expect(() => directory.validate({ filter: "all", limit: 2 })).not.toThrow();
	expect(() => directory.validate({ filter: "other" })).toThrow();
	expect(() => directory.validate({ extra: true })).toThrow();
	const target = { databaseId: "db", projectRoot: "/project", topic: "work" };
	expect(() => history.validate(target)).not.toThrow();
	expect(() => history.validate({ ...target, limit: -1 })).toThrow();
	expect(() => history.validate({ ...target, extra: true })).toThrow();
	expect(() => history.validate({ ...target, databaseId: "" })).toThrow();
});

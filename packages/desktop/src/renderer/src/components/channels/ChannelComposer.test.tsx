// @vitest-environment happy-dom
import { composerDocumentFromText, LOCAL_ENVIRONMENT } from "@percho/shared";
import { $getRoot } from "lexical";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ postChannelMessage: vi.fn(), confirmChannelPost: vi.fn() }));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../api", () => ({
	getPi: () => ({ cancelComposerEditMenu: async () => {}, showComposerEditMenu: async () => {} }),
}));
const locale = vi.hoisted(() => ({ language: "keys" as "keys" | "zh" | "en" }));
vi.mock("../../i18n", async () => {
	const { zh } = await import("../../i18n/zh");
	const { en } = await import("../../i18n/en");
	return {
		useT: () => (key: string) => {
			if (locale.language === "keys") return key;
			const name = key.replace("channels.", "") as keyof typeof zh.channels;
			return (locale.language === "zh" ? zh : en).channels[name] ?? key;
		},
	};
});

import { channelDraftKey, useChannelDrafts } from "../../stores/channel-drafts";
import { useChannelPosts } from "../../stores/channel-post";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { getComposerEditor } from "../composer/editor-host";
import { ChannelComposer } from "./ChannelComposer";
import { getChannelHistorySnapshot } from "./channel-history-cache";

it("does not send IME confirmation and preserves edits made while a frozen request is in flight", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "test-ui",
		projectRoot: "/project",
		topic: "news",
	};
	let resolve!: (value: unknown) => void;
	api.postChannelMessage.mockImplementation(
		() =>
			new Promise((r) => {
				resolve = r;
			}),
	);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<ChannelComposer target={target} disabled={false} refresh={() => {}} />));
	const editor = getComposerEditor(channelDraftKey(target), composerDocumentFromText("")).editor;
	await act(async () =>
		editor.update(() => {
			$getRoot().selectEnd().insertText("first");
		}),
	);
	const input = host.querySelector("[contenteditable]")!;
	expect(input.getAttribute("aria-placeholder")).toBe("channels.composePlaceholder");
	expect(input.getAttribute("aria-label")).toContain("#news");
	expect(host.querySelector("[title]")).toBeNull();
	expect(host.querySelector('button[aria-label^="channels.postSend"] svg')).not.toBeNull();
	expect(host.querySelector('button[aria-label^="channels.postSend"]')?.getAttribute("aria-label")).toContain(
		"#news · /project · local",
	);
	await act(async () => {
		input.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }),
		);
	});
	expect(api.postChannelMessage).not.toHaveBeenCalled();
	await act(async () => {
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
	});
	expect(api.postChannelMessage).toHaveBeenCalledWith(
		expect.objectContaining({
			databaseId: "test-ui",
			projectRoot: "/project",
			topic: "news",
			body: "first",
			requestId: expect.any(String),
		}),
	);
	await act(async () =>
		editor.update(() => {
			$getRoot().selectEnd().insertText(" second");
		}),
	);
	await act(async () =>
		resolve({
			databaseId: "test-ui",
			projectRoot: "/project",
			topic: "news",
			requestId: api.postChannelMessage.mock.calls[0]?.[0].requestId,
			message: {
				id: "1",
				topic: "news",
				sender: "human",
				authorKind: "human",
				name: "Human",
				handle: null,
				at: "2020",
				body: "first",
			},
		}),
	);
	expect(host.textContent).toContain("first second");
	expect(getChannelHistorySnapshot(target).messages.map((message) => message.id)).toEqual(["1"]);
	expect(getChannelHistorySnapshot(target).frontier).toBeUndefined();
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it.each([
	["zh", "频道没有活跃订阅者", "发送被拒绝"],
	["en", "Channel has no active subscribers", "Message rejected"],
] as const)("localizes known and unknown rejection codes in %s", async (language, known, generic) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	locale.language = language;
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: `locale-${language}`,
		projectRoot: "/project",
		topic: "news",
	};
	const key = channelDraftKey(target);
	useChannelDrafts.getState().setText(key, "hello");
	api.postChannelMessage
		.mockReset()
		.mockImplementation(async (request) => ({ ...request, rejected: true, reason: "no_subscribers" }));
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<ChannelComposer target={target} disabled={false} refresh={() => {}} />));
	await act(async () => useChannelPosts.getState().send(target, () => {}));
	expect(host.textContent).toContain(known);
	api.postChannelMessage.mockImplementation(async (request) => ({
		...request,
		rejected: true,
		reason: "secret backend text",
	}));
	await act(async () => useChannelPosts.getState().send(target, () => {}));
	expect(host.textContent).toContain(generic);
	expect(host.textContent).not.toContain("secret backend text");
	await act(async () => root.unmount());
	host.remove();
	locale.language = "keys";
	vi.unstubAllGlobals();
});

it("retains an uncertain request without resending and isolates target drafts", async () => {
	api.postChannelMessage.mockReset().mockRejectedValue(new Error("connection lost"));
	const first = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "uncertain-db",
		projectRoot: "/project",
		topic: "one",
	};
	const second = { ...first, topic: "two" };
	const firstKey = channelDraftKey(first),
		secondKey = channelDraftKey(second);
	useChannelDrafts.getState().setText(firstKey, "  original  ");
	useChannelDrafts.getState().setText(secondKey, "other");
	await useChannelPosts.getState().send(first, () => {});
	const pending = useChannelPosts.getState().pending[firstKey];
	expect(pending).toMatchObject({ status: "uncertain", input: { body: "original", topic: "one" } });
	await useChannelPosts.getState().send(first, () => {});
	expect(api.postChannelMessage).toHaveBeenCalledTimes(1);
	expect(useChannelDrafts.getState().drafts[firstKey]?.document.parts).toEqual([
		{ type: "text", text: "  original  " },
	]);
	expect(useChannelDrafts.getState().drafts[secondKey]?.document.parts).toEqual([
		{ type: "text", text: "other" },
	]);
});

it("confirms a lost reply, then retries the exact request after a null lookup", async () => {
	api.postChannelMessage.mockReset().mockRejectedValueOnce(new Error("offline"));
	api.confirmChannelPost.mockReset();
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "retry-db",
		projectRoot: "/project",
		topic: "news",
	};
	const key = channelDraftKey(target);
	useChannelDrafts.getState().setText(key, "hello");
	await useChannelPosts.getState().send(target, () => {});
	const request = api.postChannelMessage.mock.calls[0]?.[0];
	api.confirmChannelPost.mockResolvedValueOnce({ ...request, message: null });
	await useChannelPosts.getState().confirm(target, () => {});
	expect(useChannelPosts.getState().pending[key]?.status).toBe("uncertain");
	const message = {
		id: "8",
		topic: "news",
		sender: "human",
		authorKind: "human",
		name: "Human",
		handle: null,
		at: "2020",
		body: "hello",
	};
	api.postChannelMessage.mockResolvedValueOnce({ ...request, message });
	await useChannelPosts.getState().retry(target, () => {});
	expect(api.postChannelMessage.mock.calls[1]?.[0]).toEqual(request);
	expect(getChannelHistorySnapshot(target).messages).toEqual([message]);
	expect(useChannelDrafts.getState().drafts[key]?.document.parts).toEqual([]);
});

it("shows a rejection without resending and permits confirmation when sending is disabled", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	api.postChannelMessage
		.mockReset()
		.mockImplementation(async (request) => ({ ...request, rejected: true, reason: "denied" }));
	api.confirmChannelPost.mockReset().mockImplementation(async (request) => ({ ...request, message: null }));
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "rejected-db",
		projectRoot: "/project",
		topic: "news",
	};
	useChannelDrafts.getState().setText(channelDraftKey(target), "keep me");
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<ChannelComposer target={target} disabled={false} refresh={() => {}} />));
	await act(async () => {
		host.querySelector<HTMLButtonElement>('button[aria-label^="channels.postSend"]')!.click();
	});
	expect(host.textContent).toContain("channels.postRejected");
	expect(host.textContent).not.toContain("denied");
	await act(async () => root.render(<ChannelComposer target={target} disabled={true} refresh={() => {}} />));
	const confirm = Array.from(host.querySelectorAll("button")).find(
		(button) => button.textContent === "channels.postConfirm",
	)!;
	expect(confirm.disabled).toBe(false);
	await act(async () => confirm.click());
	expect(api.confirmChannelPost).toHaveBeenCalledOnce();
	expect(api.postChannelMessage).toHaveBeenCalledOnce();
	await act(async () => root.render(<ChannelComposer target={target} disabled={false} refresh={() => {}} />));
	const editor = getComposerEditor(channelDraftKey(target), composerDocumentFromText("")).editor;
	await act(async () =>
		editor.update(() => {
			$getRoot().selectEnd().insertText(" revised");
		}),
	);
	const send = host.querySelector<HTMLButtonElement>('button[aria-label^="channels.postSend"]')!;
	expect(send.disabled).toBe(false);
	await act(async () => send.click());
	expect(api.postChannelMessage).toHaveBeenCalledTimes(2);
	expect(api.postChannelMessage.mock.calls[1]?.[0]).toMatchObject({ body: "keep me revised" });
	expect(api.postChannelMessage.mock.calls[1]?.[0].requestId).not.toBe(
		api.postChannelMessage.mock.calls[0]?.[0].requestId,
	);
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it("retries an unchanged business rejection using the original request", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "retry-rejected-db",
		projectRoot: "/project",
		topic: "news",
	};
	const key = channelDraftKey(target);
	useChannelDrafts.getState().setText(key, "original");
	let resolve!: (value: unknown) => void;
	api.postChannelMessage.mockReset().mockImplementationOnce(
		() =>
			new Promise((r) => {
				resolve = r;
			}),
	);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<ChannelComposer target={target} disabled={false} refresh={() => {}} />));
	const send = host.querySelector<HTMLButtonElement>('button[aria-label^="channels.postSend"]');
	if (!send) throw new Error("Send button missing");
	await act(async () => send.click());
	const request = api.postChannelMessage.mock.calls[0]?.[0];
	await act(async () => resolve({ ...request, rejected: true, reason: "activegone" }));
	expect(useChannelPosts.getState().pending[key]?.status).toBe("rejected");
	expect(send.disabled).toBe(false);
	const message = {
		id: "retry-rejected",
		topic: "news",
		sender: "human",
		authorKind: "human",
		name: "Human",
		handle: null,
		at: "2020",
		body: "original",
	};
	api.postChannelMessage.mockResolvedValueOnce({ ...request, message });
	await act(async () => send.click());
	expect(api.postChannelMessage.mock.calls[1]?.[0]).toEqual(request);
	expect(getChannelHistorySnapshot(target).messages).toEqual([message]);
	expect(useChannelDrafts.getState().drafts[key]?.document.parts).toEqual([]);
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it("leaves a stale remote rejection uncertain so the current connection can confirm", async () => {
	const environment = { kind: "ssh" as const, connectionId: "stale-rejection", environmentId: "env" };
	const target = { environment, databaseId: "stale-rejection-db", projectRoot: "/project", topic: "news" };
	const key = channelDraftKey(target);
	const connected = {
		revision: 1,
		state: "connected" as const,
		environment,
		epoch: "e",
		generation: 1,
		instanceId: "i",
	};
	useRemoteConnectionStore.setState({ status: connected });
	useChannelDrafts.getState().setText(key, "original");
	let resolve!: (value: unknown) => void;
	api.postChannelMessage.mockReset().mockImplementationOnce(
		() =>
			new Promise((r) => {
				resolve = r;
			}),
	);
	const refresh = vi.fn();
	const flight = useChannelPosts.getState().send(target, refresh);
	const request = api.postChannelMessage.mock.calls[0]?.[0];
	useRemoteConnectionStore.setState({ status: { ...connected, revision: 2, generation: 2 } });
	resolve({ ...request, rejected: true, reason: "activegone" });
	await flight;
	expect(useChannelPosts.getState().pending[key]).toMatchObject({ status: "uncertain", input: request });
	expect(getChannelHistorySnapshot(target).messages).toEqual([]);
	expect(useChannelDrafts.getState().drafts[key]?.document.parts).toEqual([
		{ type: "text", text: "original" },
	]);
	expect(refresh).not.toHaveBeenCalled();
	const message = {
		id: "confirmed-stale",
		topic: "news",
		sender: "human",
		authorKind: "human",
		name: "Human",
		handle: null,
		at: "2020",
		body: "original",
	};
	api.confirmChannelPost.mockReset().mockResolvedValueOnce({ ...request, message });
	await useChannelPosts.getState().confirm(target, refresh);
	expect(api.confirmChannelPost).toHaveBeenCalledWith({
		databaseId: request.databaseId,
		projectRoot: request.projectRoot,
		topic: request.topic,
		requestId: request.requestId,
	});
	expect(getChannelHistorySnapshot(target).messages).toEqual([message]);
	expect(useChannelPosts.getState().pending[key]).toBeUndefined();
});

it("does not merge or clear a stale remote reply after generation changes", async () => {
	const environment = { kind: "ssh" as const, connectionId: "remote-test", environmentId: "env-test" };
	const target = { environment, databaseId: "remote-db", projectRoot: "/project", topic: "news" };
	const key = channelDraftKey(target);
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "connected", environment, epoch: "e", generation: 1, instanceId: "i" },
	});
	useChannelDrafts.getState().setText(key, "original");
	let resolve!: (value: unknown) => void;
	api.postChannelMessage.mockReset().mockImplementation(
		() =>
			new Promise((r) => {
				resolve = r;
			}),
	);
	const flight = useChannelPosts.getState().send(target, () => {});
	const request = api.postChannelMessage.mock.calls[0]?.[0];
	useRemoteConnectionStore.setState({
		status: { revision: 2, state: "connected", environment, epoch: "e", generation: 2, instanceId: "i" },
	});
	resolve({
		...request,
		message: {
			id: "9",
			topic: "news",
			sender: "human",
			authorKind: "human",
			name: "Human",
			handle: null,
			at: "2020",
			body: "original",
		},
	});
	await flight;
	expect(getChannelHistorySnapshot(target).messages).toEqual([]);
	expect(useChannelPosts.getState().pending[key]?.status).toBe("uncertain");
	expect(useChannelDrafts.getState().drafts[key]?.document.parts).toEqual([
		{ type: "text", text: "original" },
	]);
});

it("keeps the frozen request when confirmation reaches a different database", async () => {
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "old-db",
		projectRoot: "/project",
		topic: "wrong-db",
	};
	const replacement = { ...target, databaseId: "new-db" };
	const key = channelDraftKey(target);
	useChannelDrafts.getState().setText(key, "original");
	api.postChannelMessage.mockReset().mockRejectedValue(new Error("reply lost"));
	api.confirmChannelPost.mockReset().mockImplementation(async (request) => {
		if (request.databaseId !== replacement.databaseId) throw new Error("Channel database identity mismatch");
		return { ...request, message: null };
	});
	await useChannelPosts.getState().send(target, () => {});
	const request = api.postChannelMessage.mock.calls[0]?.[0];
	await useChannelPosts.getState().confirm(target, () => {});
	expect(api.confirmChannelPost).toHaveBeenCalledWith({
		databaseId: "old-db",
		projectRoot: "/project",
		topic: "wrong-db",
		requestId: request.requestId,
	});
	expect(api.postChannelMessage).toHaveBeenCalledOnce();
	expect(useChannelPosts.getState().pending[key]).toMatchObject({ status: "uncertain", input: request });
	expect(getChannelHistorySnapshot(replacement).messages).toEqual([]);
	expect(useChannelDrafts.getState().drafts[key]?.document.parts).toEqual([
		{ type: "text", text: "original" },
	]);
});

it("guards remote confirm and retry against inactive and changed connections", async () => {
	const environment = { kind: "ssh" as const, connectionId: "guard-test", environmentId: "guard-env" };
	const target = { environment, databaseId: "guard-db", projectRoot: "/project", topic: "news" };
	const key = channelDraftKey(target);
	const connected = {
		revision: 1,
		state: "connected" as const,
		environment,
		epoch: "e",
		generation: 1,
		instanceId: "i",
	};
	useRemoteConnectionStore.setState({ status: connected });
	useChannelDrafts.getState().setText(key, "guarded");
	api.postChannelMessage.mockReset().mockRejectedValueOnce(new Error("lost"));
	api.confirmChannelPost.mockReset();
	await useChannelPosts.getState().send(target, () => {});
	const request = api.postChannelMessage.mock.calls[0]?.[0];
	useRemoteConnectionStore.setState({
		status: { ...connected, environment: { ...environment, environmentId: "other" } },
	});
	await useChannelPosts.getState().confirm(target, () => {});
	await useChannelPosts.getState().retry(target, () => {});
	expect(api.confirmChannelPost).not.toHaveBeenCalled();
	expect(api.postChannelMessage).toHaveBeenCalledOnce();
	useRemoteConnectionStore.setState({ status: connected });
	let resolve!: (value: unknown) => void;
	api.confirmChannelPost.mockImplementationOnce(
		() =>
			new Promise((r) => {
				resolve = r;
			}),
	);
	const flight = useChannelPosts.getState().confirm(target, () => {});
	useRemoteConnectionStore.setState({ status: { ...connected, generation: 2 } });
	resolve({
		...request,
		message: {
			id: "guard",
			topic: "news",
			sender: "human",
			authorKind: "human",
			name: "Human",
			handle: null,
			at: "2020",
			body: "guarded",
		},
	});
	await flight;
	expect(useChannelPosts.getState().pending[key]?.status).toBe("uncertain");
	expect(getChannelHistorySnapshot(target).messages).toEqual([]);
	expect(useChannelDrafts.getState().drafts[key]?.document.parts).toEqual([
		{ type: "text", text: "guarded" },
	]);
	api.postChannelMessage.mockImplementationOnce(
		() =>
			new Promise((r) => {
				resolve = r;
			}),
	);
	const retry = useChannelPosts.getState().retry(target, () => {});
	useRemoteConnectionStore.setState({ status: { ...connected, generation: 3 } });
	resolve({
		...request,
		message: {
			id: "retry-guard",
			topic: "news",
			sender: "human",
			authorKind: "human",
			name: "Human",
			handle: null,
			at: "2020",
			body: "guarded",
		},
	});
	await retry;
	expect(useChannelPosts.getState().pending[key]?.status).toBe("uncertain");
	expect(getChannelHistorySnapshot(target).messages).toEqual([]);
});

it("keeps a late response scoped to its original target after switching", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const first = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "switch-db",
		projectRoot: "/project",
		topic: "first",
	};
	const second = { ...first, topic: "second" };
	const firstKey = channelDraftKey(first),
		secondKey = channelDraftKey(second);
	useChannelDrafts.getState().setText(firstKey, "first message");
	useChannelDrafts.getState().setText(secondKey, "second message");
	let resolve!: (value: unknown) => void;
	api.postChannelMessage.mockReset().mockImplementation(
		() =>
			new Promise((r) => {
				resolve = r;
			}),
	);
	const refresh = vi.fn();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<ChannelComposer target={first} disabled={false} refresh={refresh} />));
	await act(async () => {
		host.querySelector<HTMLButtonElement>('button[aria-label^="channels.postSend"]')!.click();
	});
	const request = api.postChannelMessage.mock.calls[0]?.[0];
	await act(async () => root.render(<ChannelComposer target={second} disabled={false} refresh={refresh} />));
	await act(async () =>
		resolve({
			...request,
			message: {
				id: "first-reply",
				topic: "first",
				sender: "human",
				authorKind: "human",
				name: "Human",
				handle: null,
				at: "2020",
				body: "first message",
			},
		}),
	);
	expect(useChannelPosts.getState().pending[firstKey]).toBeUndefined();
	expect(getChannelHistorySnapshot(first).messages.map((message) => message.id)).toEqual(["first-reply"]);
	expect(getChannelHistorySnapshot(second).messages).toEqual([]);
	expect(useChannelDrafts.getState().drafts[secondKey]?.document.parts).toEqual([
		{ type: "text", text: "second message" },
	]);
	expect(refresh).not.toHaveBeenCalled();
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it("validates trimmed Unicode character count before posting", async () => {
	api.postChannelMessage.mockReset();
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "length-db",
		projectRoot: "/project",
		topic: "one",
	};
	const key = channelDraftKey(target);
	useChannelDrafts.getState().setText(key, "  ");
	await useChannelPosts.getState().send(target, () => {});
	useChannelDrafts.getState().setText(key, "😀".repeat(1001));
	await useChannelPosts.getState().send(target, () => {});
	expect(api.postChannelMessage).not.toHaveBeenCalled();
});

import { type ExtensionDialogRequest, LOCAL_ENVIRONMENT, type PermissionRequest } from "@percho/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { acceptInteractionEvent, restoreLocalInteractions, useInteractionStore } from "./interactions";
import { useTranscriptStore } from "./transcript";

const api = vi.hoisted(() => ({ getPendingInteractions: vi.fn() }));
vi.mock("../environment-api", () => ({ getExecutionApi: () => api }));

const dialog = (id: string): ExtensionDialogRequest => ({
	id,
	sessionId: "s1",
	title: "",
	kind: "questions",
	questions: [{ header: "认证", question: "用哪种？", options: [{ label: "A" }, { label: "B" }] }],
	requestedAt: 0,
});
const permission = { id: "p1", sessionId: "s1", requestedAt: 1234 } as PermissionRequest;
const dialogIds = () => useTranscriptStore.getState().bySession.s1?.pendingDialogs.map((d) => d.id);

beforeEach(() => {
	useTranscriptStore.setState({ bySession: {} });
	useInteractionStore.setState({ trustRequests: [] });
});

it("页面重载后补回仍在等待的提问、权限与信任请求", async () => {
	api.getPendingInteractions.mockResolvedValue({
		revision: 3,
		permissions: [permission],
		dialogs: [dialog("d1"), dialog("d2")],
		trust: [{ id: "t1", cwd: "/p", options: [] }],
	});
	await restoreLocalInteractions();
	expect(dialogIds()).toEqual(["d1", "d2"]);
	expect(useTranscriptStore.getState().bySession.s1?.pendingPermissions).toEqual([
		expect.objectContaining({ id: "p1", requestedAt: 1234 }),
	]);
	expect(useInteractionStore.getState().trustRequests.map((t) => t.id)).toEqual(["t1"]);
});

it("重读仍待处理的提问时，不让订阅者看到它被撤回又重新出现", async () => {
	useTranscriptStore.getState().addExtensionDialog("s1", dialog("d1"));
	api.getPendingInteractions.mockResolvedValue({
		revision: 4,
		permissions: [permission],
		dialogs: [dialog("d1"), dialog("d2")],
		trust: [],
	});
	const seen = vi.fn();
	const stop = useTranscriptStore.subscribe((state) => {
		const entry = state.bySession.s1;
		seen(
			entry?.pendingDialogs.map((request) => request.id),
			entry?.pendingPermissions.map((request) => request.id),
		);
	});
	try {
		await restoreLocalInteractions();
		expect(seen).toHaveBeenCalledExactlyOnceWith(["d1", "d2"], ["p1"]);
	} finally {
		stop();
	}
});

it("读快照期间到达的事件按修订号衔接：快照后的撤卡生效，快照已包含的旧事件不重复", async () => {
	let resolveSnapshot: (value: unknown) => void = () => {};
	api.getPendingInteractions.mockReturnValue(new Promise((resolve) => (resolveSnapshot = resolve)));
	const restoring = restoreLocalInteractions();
	// 快照之前的请求事件（修订 2）与快照之后对 d2 的撤卡（修订 5）在快照返回前到达
	acceptInteractionEvent(LOCAL_ENVIRONMENT, 2, {}, () =>
		useTranscriptStore.getState().addExtensionDialog("s1", dialog("d1")),
	);
	acceptInteractionEvent(LOCAL_ENVIRONMENT, 5, {}, () =>
		useTranscriptStore.getState().resolveExtensionDialog("s1", "d2"),
	);
	expect(dialogIds()).toBeUndefined();
	resolveSnapshot({ revision: 4, permissions: [], dialogs: [dialog("d1"), dialog("d2")], trust: [] });
	await restoring;
	expect(dialogIds()).toEqual(["d1"]);
	// 恢复结束后本机事件照常直接生效
	acceptInteractionEvent(LOCAL_ENVIRONMENT, undefined, {}, () =>
		useTranscriptStore.getState().addExtensionDialog("s1", dialog("d3")),
	);
	expect(dialogIds()).toEqual(["d1", "d3"]);
});

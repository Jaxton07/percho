import type { ExtensionDialogRequest, PermissionRequest } from "@percho/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { restoreLocalInteractions, useInteractionStore } from "./interactions";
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
const permission = { id: "p1", sessionId: "s1" } as PermissionRequest;

beforeEach(() => {
	useTranscriptStore.setState({ bySession: {} });
	useInteractionStore.setState({ trustRequests: [] });
});

it("页面重载后补回仍在等待的提问、权限与信任请求，已到达的不重复", async () => {
	useTranscriptStore.getState().addExtensionDialog("s1", dialog("d1"));
	api.getPendingInteractions.mockResolvedValue({
		revision: 3,
		permissions: [permission],
		dialogs: [dialog("d1"), dialog("d2")],
		trust: [{ id: "t1", cwd: "/p", options: [] }],
	});
	await restoreLocalInteractions();
	const entry = useTranscriptStore.getState().bySession.s1;
	expect(entry?.pendingDialogs.map((d) => d.id)).toEqual(["d1", "d2"]);
	expect(entry?.pendingPermissions.map((p) => p.id)).toEqual(["p1"]);
	expect(useInteractionStore.getState().trustRequests.map((t) => t.id)).toEqual(["t1"]);
});

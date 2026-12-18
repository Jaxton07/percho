// @vitest-environment happy-dom
import { buildLlmUiError, emptyTranscript } from "@percho/shared";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const retry = vi.hoisted(() => vi.fn());
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../stores/session-retry", () => ({ retryFailedTurn: retry }));
vi.mock("../../stores/sessions", () => ({
	useSessionsStore: (selector: (state: unknown) => unknown) => selector({ sessions: [] }),
}));

import { useTranscriptStore } from "../../stores/transcript";
import { ErrorNote } from "./ErrorNote";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => {
	document.body.innerHTML = "";
	retry.mockReset();
});

it("keeps the labeled retry button outside the disclosure and available when collapsed", async () => {
	const error = { ...buildLlmUiError("fetch failed", 1), retryTarget: { timestamp: 1, entryId: "entry" } };
	const card = { kind: "error" as const, id: "failure", text: "", timestamp: 1, error };
	useTranscriptStore.setState({
		bySession: { s: { ...emptyTranscript(), messages: [card], pendingPermissions: [], pendingDialogs: [] } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<ErrorNote sessionId="s" cardId="failure" error={error} />));
	const details = host.querySelector("details");
	const summary = details?.querySelector("summary");
	const button = host.querySelector<HTMLButtonElement>('button[aria-label="error.action.retry"]');
	if (!details || !summary || !button) throw new Error("missing retry card controls");
	expect(details.open).toBe(false);
	expect(summary.firstElementChild?.className).toBe("error-note-chev");
	expect(details.contains(button)).toBe(false);
	expect(button.disabled).toBe(false);
	await act(async () => button.click());
	expect(retry).toHaveBeenCalledWith("s", "failure");
	expect(details.open).toBe(false);
	await act(async () => root.unmount());
});

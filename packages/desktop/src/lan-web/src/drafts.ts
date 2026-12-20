import type { LanSubmissionReceipt } from "@percho/shared";
import { create } from "zustand";

export interface LanDraft {
	text: string;
	submission?: { id: string; text: string; phase: "sending" | "unknown" | "rejected" };
	notice?: "queued" | string;
}

export const EMPTY_DRAFT: LanDraft = { text: "" };
export const useLanDrafts = create<{ drafts: Record<string, LanDraft> }>(() => ({ drafts: {} }));

function update(key: string, transform: (draft: LanDraft) => LanDraft) {
	useLanDrafts.setState(({ drafts }) => {
		const prior = drafts[key] ?? EMPTY_DRAFT;
		const draft = transform(prior);
		return draft === prior ? {} : { drafts: { ...drafts, [key]: draft } };
	});
}

export function setDraftText(key: string, text: string) {
	update(key, (draft) =>
		draft.submission?.phase === "sending" || draft.submission?.phase === "unknown" ? draft : { text },
	);
}

export function startDraftSubmission(key: string) {
	const draft = useLanDrafts.getState().drafts[key];
	if (!draft) return null;
	const text = draft.text.trim();
	if (!text || draft.submission?.phase === "sending" || draft.submission?.phase === "unknown") return null;
	const id =
		draft.submission?.text === text
			? draft.submission.id
			: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
					byte.toString(16).padStart(2, "0"),
				).join("");
	update(key, () => ({ text: draft.text, submission: { id, text, phase: "sending" } }));
	return { id, text };
}

export function finishDraftSubmission(key: string, id: string, receipt?: LanSubmissionReceipt): boolean {
	let accepted = false;
	update(key, (draft) => {
		if (draft.submission?.id !== id) return draft;
		if (receipt?.state === "accepted") {
			accepted = true;
			return receipt.queued ? { text: "", notice: "queued" } : EMPTY_DRAFT;
		}
		return receipt?.state === "rejected"
			? { ...draft, submission: { ...draft.submission, phase: "rejected" }, notice: receipt.error }
			: { ...draft, submission: { ...draft.submission, phase: "unknown" }, notice: undefined };
	});
	return accepted;
}

export function clearLanDrafts() {
	useLanDrafts.setState({ drafts: {} });
}

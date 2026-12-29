import { create } from "zustand";

export type AudioFeature = "tts" | "asr";
type Phase = "checking" | "missing" | "installing" | "ready" | "failed";
interface State {
	phase: Phase;
	percent?: number;
	id?: string;
}
export const useAudioPacks = create<Record<AudioFeature, State>>(() => ({
	tts: { phase: "checking" },
	asr: { phase: "checking" },
}));
const set = (kind: AudioFeature, state: State) => useAudioPacks.setState({ [kind]: state });
const get = (kind: AudioFeature) => useAudioPacks.getState()[kind];

// Status never opens the microphone or initiates a transfer. Discard stale polls after cancel/retry.
export async function checkAudio(kind: AudioFeature) {
	const before = get(kind);
	try {
		const response =
			kind === "tts"
				? await window.pi.readSpeech({ action: "status" })
				: await window.pi.dictate({ action: "status", id: "status" });
		if (get(kind) === before) {
			if (response.state === "installing")
				set(kind, { ...before, phase: "installing", percent: response.percent });
			else if (!before.id)
				set(kind, {
					phase: response.state === "ready" || response.state === "installed" ? "ready" : "missing",
				});
		}
	} catch {
		if (get(kind) === before && !before.id) set(kind, { phase: "failed" });
	}
	return get(kind).phase;
}

// Owned by the workbench, so closing settings or unmounting a chat row doesn't cancel a transfer.
export async function downloadAudio(kind: AudioFeature) {
	if (get(kind).phase === "installing") return;
	const id = crypto.randomUUID();
	set(kind, { phase: "installing", percent: 0, id });
	try {
		const response =
			kind === "tts"
				? await window.pi.readSpeech({ action: "install", id })
				: await window.pi.dictate({ action: "install", id });
		if (get(kind).id !== id) return;
		const done = response.state === "ready" || response.state === "installed";
		set(kind, { phase: done ? "ready" : response.state === "cancelled" ? "missing" : "failed" });
	} catch {
		if (get(kind).id === id) set(kind, { phase: "failed" });
	}
}
export async function cancelAudio(kind: AudioFeature) {
	const { id } = get(kind);
	if (!id) return;
	try {
		if (kind === "tts") await window.pi.readSpeech({ action: "cancel", id });
		else await window.pi.dictate({ action: "cancel", id });
	} finally {
		if (get(kind).id === id) set(kind, { phase: "missing" });
		await checkAudio(kind);
	}
}

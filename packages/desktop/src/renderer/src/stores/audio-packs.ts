import { type AudioPackInfo, compareRuntimeReleaseIds } from "@percho/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { useLocalSettingsStore } from "./settings";

export type AudioFeature = "tts" | "asr";
type Phase = "checking" | "missing" | "installing" | "ready" | "failed";
interface State {
	phase: Phase;
	percent?: number;
	id?: string;
	installed?: AudioPackInfo;
	update?: AudioPackInfo;
	updateFailed?: boolean;
}
export const useAudioPacks = create<Record<AudioFeature, State>>(() => ({
	tts: { phase: "checking" },
	asr: { phase: "checking" },
}));
const set = (kind: AudioFeature, state: State) => useAudioPacks.setState({ [kind]: state });
const get = (kind: AudioFeature) => useAudioPacks.getState()[kind];

// Local status is also used on the chat path. It must never wait for GitHub.
export async function checkAudio(kind: AudioFeature) {
	const before = get(kind);
	try {
		const response =
			kind === "tts"
				? await getPi().readSpeech({ action: "status" })
				: await getPi().dictate({ action: "status", id: "status" });
		if (get(kind) === before) {
			if (response.state === "installing")
				set(kind, { ...before, phase: "installing", percent: response.percent });
			else if (!before.id) {
				if (response.state === "ready" || response.state === "installed") {
					const installed = "pack" in response ? response.pack : undefined;
					const same = installed && installed.version === before.installed?.version;
					set(kind, {
						phase: "ready",
						installed,
						update: same ? before.update : undefined,
						updateFailed: same ? before.updateFailed : undefined,
					});
				} else set(kind, { phase: "missing" });
			}
		}
	} catch {
		if (get(kind) === before && !before.id) set(kind, { phase: "failed" });
	}
	return get(kind).phase;
}

// Only the Audio settings page checks for releases. A failed lookup leaves local playback intact.
export async function checkAudioUpdate(kind: AudioFeature) {
	const before = get(kind);
	if (before.phase !== "ready" || !before.installed) return;
	try {
		const response =
			kind === "tts"
				? await getPi().readSpeech({ action: "checkUpdate" })
				: await getPi().dictate({ action: "checkUpdate", id: "checkUpdate" });
		if (get(kind) !== before || response.state !== "release") return;
		const newer = compareRuntimeReleaseIds(response.pack.version, before.installed.version) > 0;
		set(kind, {
			...before,
			update: newer ? response.pack : undefined,
			updateFailed: newer && before.updateFailed,
		});
	} catch {
		// Speech remains available offline.
	}
}

export function openAudioDownload(kind: AudioFeature) {
	useLocalSettingsStore.getState().openWith("audio", kind);
	void downloadAudio(kind);
}

function interrupted(before: State, failed: boolean): State {
	if (before.installed)
		return { phase: "ready", installed: before.installed, update: before.update, updateFailed: failed };
	return { phase: failed ? "failed" : "missing" };
}

// Owned by the workbench, so closing settings or unmounting a chat row doesn't cancel a transfer.
export async function downloadAudio(kind: AudioFeature) {
	const before = get(kind);
	if (before.phase === "installing") return;
	const id = crypto.randomUUID();
	set(kind, { ...before, phase: "installing", percent: 0, id, updateFailed: false });
	try {
		const response =
			kind === "tts"
				? await getPi().readSpeech({ action: "install", id })
				: await getPi().dictate({ action: "install", id });
		if (get(kind).id !== id) return;
		if (response.state === "ready" || response.state === "installed")
			set(kind, { phase: "ready", installed: "pack" in response ? response.pack : undefined });
		else set(kind, interrupted(before, response.state !== "cancelled"));
	} catch {
		if (get(kind).id === id) set(kind, interrupted(before, true));
	}
}
export async function cancelAudio(kind: AudioFeature) {
	const before = get(kind);
	const { id } = before;
	if (!id) return;
	try {
		if (kind === "tts") await getPi().readSpeech({ action: "cancel", id });
		else await getPi().dictate({ action: "cancel", id });
	} finally {
		if (get(kind).id === id) set(kind, interrupted(before, false));
		await checkAudio(kind);
	}
}

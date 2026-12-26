import { stores, subscribeTaskOutcome } from "@percho/plugin-api";
import approvalUrl from "./assets/approval.mp3";
import doneUrl from "./assets/done.mp3";
import failedUrl from "./assets/failed.mp3";
import questionUrl from "./assets/question.mp3";
import { type VoiceCue, watchVoiceAlerts } from "./reminders";

const urls: Record<VoiceCue, string> = {
	approval: approvalUrl,
	question: questionUrl,
	done: doneUrl,
	scheduledDone: doneUrl,
	failed: failedUrl,
};

/** Headless plugin; uninstall its subscriptions when disabled or reloaded. */
export function activate(): () => void {
	const { useTranscriptStore, useSessionsStore } = stores;
	let playing: HTMLAudioElement | undefined;
	const queue = new Set<VoiceCue>();
	const playNext = () => {
		if (playing) return;
		const cue = queue.values().next().value;
		if (!cue) return;
		queue.delete(cue);
		const audio = new Audio(urls[cue]);
		playing = audio;
		const next = () => {
			if (playing !== audio) return;
			playing = undefined;
			playNext();
		};
		audio.volume = 0.9;
		audio.addEventListener("ended", next, { once: true });
		void audio.play().catch((err) => {
			if (playing === audio) console.error("[voice-alerts] 播放失败", err);
			next();
		});
	};
	const stop = watchVoiceAlerts({
		transcripts: useTranscriptStore,
		sessions: useSessionsStore,
		subscribeOutcome: subscribeTaskOutcome,
		cancelCompletion: () => queue.delete("done"),
		play: (cue) => {
			if (cue === "failed") queue.delete("done");
			queue.add(cue);
			playNext();
		},
	});
	return () => {
		stop();
		queue.clear();
		const audio = playing;
		playing = undefined;
		audio?.pause();
	};
}

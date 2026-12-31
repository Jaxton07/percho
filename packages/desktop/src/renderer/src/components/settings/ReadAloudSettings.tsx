import type { AudioFeature } from "@percho/shared";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { readAloud, stopReading } from "../../lib/read-aloud";
import {
	localVoices,
	type ReadingLanguage,
	type ReadingPreferences,
	readingPreferences,
	readingRates,
	saveReadingPreferences,
	voiceKey,
} from "../../lib/reading-voices";
import {
	cancelAudio,
	checkAudio,
	checkAudioUpdate,
	downloadAudio,
	useAudioPacks,
} from "../../stores/audio-packs";
import { useLocalSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { Select } from "../ui/Select";

const samples = {
	zh: "早上好，今天想先做点什么？上次的修改已经保存了，我们可以接着往下看。",
	en: "Good morning! Where would you like to start? We can pick up right where we left off.",
};
const buttonStyle =
	"shrink-0 rounded-lg bg-hover px-2.5 py-1 text-ui-12 text-ink-2 hover:bg-border disabled:opacity-50";

function modelName(model: string) {
	if (model === "matcha-calibrated8") return "Matcha";
	if (model === "x-asr-480") return "X-ASR";
	return model;
}

function PackStatus({ kind }: { kind: AudioFeature }) {
	const t = useT();
	const { phase, percent = 0, id, installed, update, updateFailed } = useAudioPacks((s) => s[kind]);
	const installing = phase === "installing";
	const details = update ?? installed;
	const fromChat = useLocalSettingsStore((s) => s.audioOrigin === kind);
	function currentAction() {
		if (installing) return id ? "cancel" : null;
		if (phase === "failed" || updateFailed) return "retry";
		if (phase === "missing") return "install";
		if (phase === "ready" && update) return "update";
		if (phase === "ready" && fromChat) return "back";
		return null;
	}
	function status() {
		if (installing)
			return t(installed ? "settings.reading.updating" : "settings.reading.downloading", { percent });
		if (phase === "checking") return t("settings.loading");
		if (phase === "failed") return t("settings.reading.failed");
		if (phase === "missing") return t("settings.reading.missing");
		if (updateFailed && installed) return t("settings.reading.updateFailed", { version: installed.version });
		if (update && installed)
			return t("settings.reading.available", { current: installed.version, version: update.version });
		const ready = t(kind === "tts" ? "settings.reading.ready" : "settings.reading.asrReady");
		return installed ? `${ready} · ${installed.version}` : ready;
	}
	const action = currentAction();
	function handleAction() {
		if (action === "back") useLocalSettingsStore.getState().setOpen(false);
		else if (action === "cancel")
			void cancelAudio(kind).catch(() => pushToast("warning", "settings.reading.failed"));
		else {
			if (kind === "tts") stopReading();
			void downloadAudio(kind);
		}
	}
	const title = kind === "tts" ? t("settings.reading.title") : t("dictation.start");
	useEffect(() => {
		if (!installing) {
			if (useAudioPacks.getState()[kind].phase !== "failed")
				void checkAudio(kind).then(() => checkAudioUpdate(kind));
			return;
		}
		void checkAudio(kind);
		const interval = setInterval(() => void checkAudio(kind), 350);
		return () => clearInterval(interval);
	}, [kind, installing]);
	return (
		<div className="flex flex-col gap-2">
			<div className="flex items-center justify-between gap-3">
				<div className="min-w-0">
					<h3 className="text-ui-13 font-medium text-ink">{title}</h3>
					<p className="mt-0.5 text-ui-12 text-ink-dim tabular-nums" role="status">
						{status()}
					</p>
				</div>
				{action && (
					<button type="button" className={buttonStyle} onClick={handleAction}>
						{t(`settings.reading.${action}`)}
					</button>
				)}
			</div>
			{installing && (
				<progress
					aria-label={title}
					className="audio-progress h-1.5 w-full appearance-none overflow-hidden rounded-full"
					value={percent}
					max={100}
				/>
			)}
			<p className="text-ui-11 text-ink-faint">
				{details && `${modelName(details.model)} · `}
				{t(kind === "tts" ? "settings.reading.ttsHint" : "settings.reading.asrHint")}
				{details &&
					` · ${t("settings.reading.modelSize", { mb: Math.max(1, Math.round(details.modelBytes / 1_000_000)) })}`}
			</p>
		</div>
	);
}

function VoiceControls() {
	const model = useAudioPacks((s) => s.tts.installed?.model);
	const t = useT();
	const [prefs, setPrefs] = useState(readingPreferences);
	const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
	const [playing, setPlaying] = useState<ReadingLanguage | null>(null);
	const stop = useRef<(() => void) | undefined>(undefined);
	const synth = window.speechSynthesis;
	const neural = typeof window.pi?.readSpeech === "function" && prefs.engine !== "system";
	useEffect(() => {
		const refresh = () => setVoices(synth.getVoices());
		synth?.addEventListener("voiceschanged", refresh);
		if (synth) refresh();
		return () => {
			synth?.removeEventListener("voiceschanged", refresh);
			stop.current?.();
		};
	}, []);
	function update(change: Partial<ReadingPreferences>) {
		stop.current?.();
		const next = { ...prefs, ...change };
		try {
			saveReadingPreferences(next);
			setPrefs(next);
		} catch {
			pushToast("warning", "settings.reading.saveFailed");
		}
	}
	function preview(lang: ReadingLanguage) {
		if (playing === lang) return stop.current?.();
		stop.current?.();
		setPlaying(lang);
		stop.current = readAloud(
			samples[lang],
			(failed) => {
				setPlaying(null);
				if (failed) pushToast("warning", "message.noVoice");
			},
			prefs,
		);
	}
	return (
		<>
			{typeof window.pi?.readSpeech === "function" && synth && (
				<div className="flex items-center justify-between gap-3">
					<span className="shrink-0 text-ui-12 text-ink-dim">{t("settings.reading.engine")}</span>
					<Select
						variant="ghost"
						className="min-w-0"
						ariaLabel={t("settings.reading.engine")}
						value={neural ? "matcha" : "system"}
						options={[
							{
								value: "matcha",
								label:
									model && model !== "matcha-calibrated8" ? modelName(model) : t("settings.reading.matcha"),
							},
							{ value: "system", label: t("settings.reading.system") },
						]}
						onChange={(value) => update({ engine: value === "system" ? "system" : "matcha" })}
					/>
				</div>
			)}
			<div className="flex items-center justify-between gap-3">
				<span className="text-ui-12 text-ink-dim">{t("settings.reading.speed")}</span>
				<Select
					ariaLabel={t("settings.reading.speed")}
					variant="ghost"
					value={String(prefs.rate)}
					options={readingRates.map((rate) => ({
						value: String(rate),
						label: t("settings.reading.rate", { rate }),
					}))}
					onChange={(value) => update({ rate: Number(value) })}
				/>
			</div>
			{(["zh", "en"] as const).map((lang) => {
				const available = localVoices(voices, lang);
				const voice = available[0];
				const label = t(`settings.reading.${lang}`);
				return (
					<div key={lang} className="flex items-center justify-between gap-3">
						<span className="shrink-0 text-ui-12 text-ink-dim">{label}</span>
						<div className="flex min-w-0 items-center gap-2">
							{!neural && (
								<Select
									variant="ghost"
									className="min-w-0 max-w-64"
									ariaLabel={label}
									disabled={!voice}
									value={available.some((v) => voiceKey(v) === prefs[lang]) ? prefs[lang] : ""}
									options={[
										{
											value: "",
											label: voice
												? t("settings.reading.auto", { name: voice.name })
												: t("settings.reading.unavailable"),
										},
										...available.map((v) => ({ value: voiceKey(v), label: `${v.name} · ${v.lang}` })),
									]}
									onChange={(value) => update({ [lang]: value })}
								/>
							)}
							<button
								type="button"
								disabled={!neural && !voice}
								aria-label={
									playing === lang ? t("message.stopReading") : t("settings.reading.play", { lang: label })
								}
								onClick={() => preview(lang)}
								className={buttonStyle}
							>
								{t(playing === lang ? "settings.reading.stop" : "settings.reading.preview")}
							</button>
						</div>
					</div>
				);
			})}
		</>
	);
}

export function ReadAloudSettings() {
	const t = useT();
	const ready = useAudioPacks((s) => s.tts.phase === "ready");
	const origin = useLocalSettingsStore((s) => s.audioOrigin);
	const target = useRef<HTMLElement>(null);
	// Revealing the voice controls can push the input section below the fold.
	const offsetByVoices = origin === "asr" && ready;
	const installing = useAudioPacks((s) => origin && s[origin].phase === "installing");
	useLayoutEffect(() => {
		if (origin && (installing || offsetByVoices)) target.current?.scrollIntoView?.({ block: "nearest" });
	}, [origin, installing, offsetByVoices]);
	return (
		<div data-audio-origin={origin} className="flex flex-col gap-6">
			<p className="text-ui-12 text-ink-dim">{t("settings.reading.hint")}</p>
			<section ref={origin === "tts" ? target : null} className="flex scroll-my-5 flex-col gap-3">
				{typeof window.pi?.readSpeech === "function" && <PackStatus kind="tts" />}
				{(!window.pi?.readSpeech || ready) && <VoiceControls />}
			</section>
			{typeof window.pi?.dictate === "function" && (
				<section ref={origin === "asr" ? target : null} className="scroll-my-5 border-t border-border pt-5">
					<PackStatus kind="asr" />
				</section>
			)}
		</div>
	);
}

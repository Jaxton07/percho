import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { readAloud } from "../../lib/read-aloud";
import {
	localVoices,
	neuralVoices,
	type ReadingLanguage,
	type ReadingPreferences,
	readingPreferences,
	readingRates,
	saveReadingPreferences,
	speaker,
	voiceKey,
} from "../../lib/reading-voices";
import { pushToast } from "../../stores/toasts";
import { Select } from "../ui/Select";

const samples = {
	zh: "早上好，今天想先做点什么？上次的修改已经保存了，我们可以接着往下看。",
	en: "Good morning! Where would you like to start? We can pick up right where we left off.",
};

export function ReadAloudSettings() {
	const t = useT();
	const [prefs, setPrefs] = useState(readingPreferences);
	const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
	const [playing, setPlaying] = useState<ReadingLanguage | null>(null);
	const stop = useRef<(() => void) | undefined>(undefined);
	const synth = window.speechSynthesis;
	const request = window.pi?.readSpeech;
	const [installed, setInstalled] = useState<boolean>();
	const [progress, setProgress] = useState<number>();
	const download = useRef<string | undefined>(undefined);
	const neural = installed && prefs.engine !== "system";
	useEffect(() => {
		if (!request) return;
		let active = true;
		void request({ action: "status" })
			.then((result) => {
				if (active) setInstalled(result.state === "ready");
			})
			.catch(() => {
				if (active) setInstalled(false);
			});
		return () => {
			active = false;
			if (download.current) void request({ action: "cancel", id: download.current }).catch(() => {});
			download.current = undefined;
		};
	}, [request]);
	async function install() {
		if (download.current) {
			await request({ action: "cancel", id: download.current }).catch(() => {});
			return;
		}
		stop.current?.();
		const id = crypto.randomUUID();
		download.current = id;
		setProgress(0);
		const interval = setInterval(() => {
			void request({ action: "status" })
				.then((result) => {
					if (download.current === id && result.state === "installing") setProgress(result.percent);
				})
				.catch(() => {});
		}, 500);
		try {
			const result = await request({ action: "install", id });
			if (download.current === id && result.state === "ready") {
				setInstalled(true);
				update({ engine: "kokoro" });
			}
		} catch {
			if (download.current === id) pushToast("warning", "settings.reading.failed");
		} finally {
			clearInterval(interval);
			if (download.current === id) {
				download.current = undefined;
				setProgress(undefined);
			}
		}
	}
	useEffect(() => {
		const refresh = () => setVoices(synth.getVoices());
		synth?.addEventListener("voiceschanged", refresh);
		if (synth) refresh();
		return () => {
			synth?.removeEventListener("voiceschanged", refresh);
			stop.current?.();
		};
	}, []);
	if (!synth && !request) return null;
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
			{ ...prefs, engine: neural ? "kokoro" : "system" },
		);
	}
	return (
		<section className="flex flex-col gap-2">
			<div className="flex items-center justify-between gap-4">
				<h3 className="text-ui-13 font-medium text-ink">{t("settings.reading.title")}</h3>
				<Select
					ariaLabel={t("settings.reading.speed")}
					disabled={progress !== undefined}
					variant="ghost"
					value={String(prefs.rate)}
					options={readingRates.map((rate) => ({
						value: String(rate),
						label: t("settings.reading.rate", { rate }),
					}))}
					onChange={(value) => update({ rate: Number(value) })}
				/>
			</div>
			{installed !== undefined && (
				<div className="flex items-center justify-between gap-3">
					<span className="text-ui-12 text-ink-dim">{t("settings.reading.engine")}</span>
					{installed ? (
						<Select
							variant="ghost"
							ariaLabel={t("settings.reading.engine")}
							value={neural ? "kokoro" : "system"}
							options={[
								{ value: "kokoro", label: t("settings.reading.kokoro") },
								{ value: "system", label: t("settings.reading.system") },
							]}
							onChange={(value) => update({ engine: value === "system" ? "system" : "kokoro" })}
						/>
					) : (
						<button
							type="button"
							onClick={install}
							className="rounded-lg bg-hover px-2.5 py-1 text-ui-12 text-ink-2 hover:bg-border"
						>
							{progress === undefined
								? t("settings.reading.install")
								: t("settings.reading.cancel", { percent: progress })}
						</button>
					)}
				</div>
			)}
			{(["zh", "en"] as const).map((lang) => {
				const available = localVoices(voices, lang);
				const voice = available[0];
				const selected = neural
					? String(speaker(prefs, lang))
					: available.some((v) => voiceKey(v) === prefs[lang])
						? prefs[lang]
						: "";
				const label = t(`settings.reading.${lang}`);
				return (
					<div key={lang} className="flex items-center justify-between gap-3">
						<span className="shrink-0 text-ui-12 text-ink-dim">{label}</span>
						<div className="flex min-w-0 items-center gap-2">
							<Select
								variant="ghost"
								className="min-w-0 max-w-64"
								ariaLabel={label}
								disabled={
									(!neural && !voice) || progress !== undefined || (!!request && installed === undefined)
								}
								value={selected}
								options={
									neural
										? neuralVoices[lang].map((id) => ({
												value: String(id),
												label: t(`settings.reading.voice${id}`),
											}))
										: [
												{
													value: "",
													label: voice
														? t("settings.reading.auto", { name: voice.name })
														: t("settings.reading.unavailable"),
												},
												...available.map((v) => ({ value: voiceKey(v), label: `${v.name} · ${v.lang}` })),
											]
								}
								onChange={(value) =>
									update(
										neural ? { [lang === "zh" ? "neuralZh" : "neuralEn"]: Number(value) } : { [lang]: value },
									)
								}
							/>
							<button
								type="button"
								disabled={
									(!neural && !voice) || progress !== undefined || (!!request && installed === undefined)
								}
								aria-label={
									playing === lang ? t("message.stopReading") : t("settings.reading.play", { lang: label })
								}
								onClick={() => preview(lang)}
								className="shrink-0 rounded-lg bg-hover px-2.5 py-1 text-ui-12 text-ink-2 hover:bg-border disabled:opacity-50"
							>
								{t(playing === lang ? "settings.reading.stop" : "settings.reading.preview")}
							</button>
						</div>
					</div>
				);
			})}
		</section>
	);
}

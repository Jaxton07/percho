import { audioTime, type ComposerDocument, composerPartText } from "@percho/shared";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../../i18n";
import { CheckIcon, CloseIcon, MicrophoneIcon, TodoSpinnerIcon } from "../../icons";
import { VoiceAction } from "../../ui/VoiceAction";
import { ReferenceText } from "../ReferenceText";
import type { useDictation } from "./use-dictation";

type Props = { voice: ReturnType<typeof useDictation> };

function DictationSpinner() {
	return (
		<span aria-hidden="true" className="relative grid place-items-center">
			<span className="absolute size-[11px] rounded-full border-[1.5px] border-current/20" />
			<TodoSpinnerIcon size={13} className="motion-safe:animate-spin [animation-duration:750ms]" />
		</span>
	);
}

export function DictationButton({ voice }: Props) {
	const t = useT();
	const starting = voice.phase === "starting";
	return (
		<VoiceAction
			aria-label={t(starting ? "dictation.cancel" : "dictation.start")}
			aria-busy={starting}
			aria-keyshortcuts={starting ? "Escape" : undefined}
			className={
				starting
					? "dictation-action group/dictation text-ink-dim"
					: "dictation-action text-ink hover:bg-hover"
			}
			onMouseDown={(event) => event.preventDefault()}
			onClick={starting ? voice.cancel : voice.start}
		>
			{starting ? (
				<span className="grid size-7 place-items-center rounded-full group-hover/dictation:bg-hover">
					<DictationSpinner />
				</span>
			) : (
				<MicrophoneIcon />
			)}
		</VoiceAction>
	);
}

// Match the editor's UTF-16 offsets. File and skill references are atomic.
function excerpt(document: ComposerDocument, from: number, to = Infinity): ComposerDocument {
	const parts: ComposerDocument["parts"] = [];
	let offset = 0;
	for (const part of document.parts) {
		const end = offset + composerPartText(part).length;
		if (offset < to && end > from) {
			if (part.type === "text")
				parts.push({ type: "text", text: part.text.slice(Math.max(0, from - offset), to - offset) });
			else parts.push(part);
		}
		offset = end;
		if (offset >= to) break;
	}
	return { version: 1, parts };
}

export function DictationPreview({
	voice,
	document,
	className,
}: Props & { document: ComposerDocument; className: string }) {
	const t = useT();
	const box = useRef<HTMLDivElement>(null);
	const caret = useRef<HTMLSpanElement>(null);
	const { range, preview } = voice;
	useLayoutEffect(() => {
		box.current?.focus({ preventScroll: true });
	}, []);
	// Scroll only the preview, never the workbench behind it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: follow the last transcribed word on each revision
	useLayoutEffect(() => {
		const field = box.current;
		const cursor = caret.current;
		if (!field || !cursor) return;
		const y = cursor.offsetTop;
		if (y < field.scrollTop) field.scrollTop = y;
		else if (y + cursor.offsetHeight > field.scrollTop + field.clientHeight)
			field.scrollTop = y + cursor.offsetHeight - field.clientHeight;
	}, [preview]);
	if (!range) return null;
	const empty = !document.parts.length && !preview;
	return (
		<div
			ref={box}
			role="status"
			aria-label={t("dictation.start")}
			tabIndex={-1}
			className={`composer-editor relative min-h-[2lh] max-h-[200px] overflow-y-auto text-ui-14 leading-relaxed text-ink outline-none thin-scrollbar ${className}`}
			onKeyDown={(event) => {
				if (event.key !== "Enter" || event.nativeEvent.isComposing || event.shiftKey) return;
				event.preventDefault();
				event.stopPropagation();
				if (!event.repeat) void voice.finish();
			}}
		>
			<ReferenceText document={excerpt(document, 0, range.start)} />
			<span className="text-ink-dim">
				{empty ? t(voice.phase === "finishing" ? "dictation.finishing" : "dictation.listening") : preview}
			</span>
			<span
				ref={caret}
				aria-hidden="true"
				className="inline-block -mr-[1.5px] h-[1em] w-[1.5px] align-[-0.12em] bg-ink motion-safe:animate-pulse"
			/>
			<ReferenceText document={excerpt(document, range.end)} />
		</div>
	);
}

const amplitudes = [4, 7, 13, 9, 17, 11, 6, 9, 14, 7, 4];

export function DictationToolbar({ voice }: Props) {
	const t = useT();
	const { seconds, phase } = voice;
	const finishing = phase === "finishing";
	const [showSpinner, setShowSpinner] = useState(false);
	// A streamed result often arrives within a frame. Delay only the indicator, never the commit.
	useEffect(() => {
		if (!finishing) return;
		const timer = window.setTimeout(() => setShowSpinner(true), 150);
		return () => window.clearTimeout(timer);
	}, [finishing]);
	return (
		<div className="flex items-center gap-2 px-3 pb-2">
			<div className="ml-1 flex items-center gap-2.5">
				<div ref={voice.meter} aria-hidden="true" className="flex h-5 items-center gap-0.5 text-ink">
					{amplitudes.map((height, i) => (
						<span
							// biome-ignore lint/suspicious/noArrayIndexKey: fixed positions in the waveform
							key={i}
							className="w-[2.5px] rounded-full bg-current motion-safe:transition-[height]"
							style={{ height: `calc(3px + ${height - 3}px * var(--level, 0.8))` }}
						/>
					))}
				</div>
				<time className="text-ui-12 tabular-nums text-ink-dim">{audioTime(seconds)}</time>
			</div>
			<div className="flex-1" />
			<VoiceAction
				className="dictation-action text-ink hover:bg-hover"
				aria-label={t("dictation.cancel")}
				aria-keyshortcuts="Escape"
				onClick={voice.cancel}
			>
				<CloseIcon size={12} className="[&_path]:[stroke-width:1.15]" />
			</VoiceAction>
			<VoiceAction
				className="dictation-action bg-ink text-on-ink hover:bg-ink-2 disabled:opacity-50"
				aria-label={t("dictation.finish")}
				aria-keyshortcuts="Enter"
				aria-busy={finishing}
				disabled={finishing}
				onClick={voice.finish}
			>
				{showSpinner ? (
					<DictationSpinner />
				) : (
					<CheckIcon size={18} className="[&_path]:[stroke-width:2.15]" />
				)}
			</VoiceAction>
		</div>
	);
}

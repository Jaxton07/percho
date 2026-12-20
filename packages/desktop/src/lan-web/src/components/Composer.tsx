import { useLayoutEffect, useRef, useState } from "react";
import {
	EMPTY_DRAFT,
	finishDraftSubmission,
	setDraftText,
	startDraftSubmission,
	useLanDrafts,
} from "../drafts";
import { t } from "../i18n";
import { useLanStore } from "../store";
import { ArrowUpIcon, StopIcon } from "./icons";

function sendError(error: string) {
	switch (error) {
		case "remote control disabled":
			return t("composer.disabled");
		case "read-only session":
			return t("composer.readonly");
		case "session not found":
			return t("chat.missing");
		case "prompt too long":
			return t("composer.tooLong");
		case "project trust required":
			return t("composer.trustRequired");
		default:
			return t("toast.failed");
	}
}

export function Composer({ sessionId }: { sessionId: string }) {
	const key = `session:${sessionId}`;
	const draft = useLanDrafts((s) => s.drafts[key] ?? EMPTY_DRAFT);
	const sendPrompt = useLanStore((s) => s.sendPrompt);
	const readSubmission = useLanStore((s) => s.readSubmission);
	const abortSession = useLanStore((s) => s.abortSession);
	const connected = useLanStore((s) => s.status === "connected");
	const agentActive = useLanStore((s) => s.views[sessionId]?.agentActive ?? false);
	const hasView = useLanStore((s) => Boolean(s.views[sessionId]));
	const access = useLanStore((s) => s.historyAccess[sessionId]);
	const readOnly =
		useLanStore((s) => s.list.find((item) => item.sessionId === sessionId)?.readOnly ?? false) ||
		access === "read-only";
	const canContinue = access === "continue" && !hasView;
	const placeholder = t(canContinue ? "composer.continue" : "composer.placeholder");
	const area = useRef<HTMLTextAreaElement>(null);
	const checking = useRef(false);
	const [abortError, setAbortError] = useState(false);
	const stopping = useRef(false);
	const pending = draft.submission?.phase === "sending" || draft.submission?.phase === "unknown";

	useLayoutEffect(() => {
		const node = area.current;
		if (!node) return;
		node.style.height = "auto";
		node.style.height = `${Math.min(node.scrollHeight, 96)}px`;
	});

	const send = async () => {
		if (!connected || readOnly || (!hasView && !canContinue)) return;
		const attempt = startDraftSubmission(key);
		if (!attempt) return;
		setAbortError(false);
		finishDraftSubmission(key, attempt.id, await sendPrompt(sessionId, attempt.text, attempt.id));
	};
	const check = async () => {
		const id = draft.submission?.id;
		if (!id || !connected || checking.current) return;
		checking.current = true;
		try {
			finishDraftSubmission(key, id, await readSubmission(id));
		} finally {
			checking.current = false;
		}
	};
	const stop = async () => {
		if (!connected || stopping.current) return;
		stopping.current = true;
		setAbortError(false);
		try {
			setAbortError(Boolean(await abortSession(sessionId)));
		} finally {
			stopping.current = false;
		}
	};

	if (readOnly || (!hasView && !canContinue && !pending))
		return (
			<div className="composer-zone">
				<div className="composer-readonly">{t(readOnly ? "composer.readonly" : "composer.closed")}</div>
			</div>
		);
	const showStop = agentActive && !draft.text.trim() && !pending;
	return (
		<div className="composer-zone">
			{canContinue && draft.submission?.phase === "sending" && (
				<div className="queue-hint" role="status">
					{t("composer.resuming")}
				</div>
			)}
			{draft.submission?.phase === "unknown" && (
				<div className="queue-hint" role="status">
					{t("composer.unknown")}{" "}
					<button className="receipt-check" type="button" disabled={!connected} onClick={() => void check()}>
						{t("composer.check")}
					</button>
				</div>
			)}
			{draft.notice && (
				<div className="queue-hint" role="status">
					{draft.notice === "queued" ? t("composer.queued") : sendError(draft.notice)}
				</div>
			)}
			{abortError && (
				<div className="queue-hint" role="status">
					{t("error.generic")}
				</div>
			)}
			<form
				className="composer-bar"
				onSubmit={(event) => {
					event.preventDefault();
					void (showStop ? stop() : send());
				}}
			>
				<textarea
					ref={area}
					className="composer-input"
					rows={1}
					aria-label={placeholder}
					placeholder={placeholder}
					value={draft.text}
					readOnly={pending}
					onChange={(event) => setDraftText(key, event.target.value)}
					onKeyDown={(event) => {
						if (
							event.key !== "Enter" ||
							event.shiftKey ||
							event.nativeEvent.isComposing ||
							event.keyCode === 229
						)
							return;
						event.preventDefault();
						if (!showStop) void send();
					}}
				/>
				<button
					type="submit"
					className="c-btn send"
					disabled={!connected || pending || (!showStop && !draft.text.trim())}
					aria-label={t(showStop ? "composer.stop" : "composer.send")}
				>
					{showStop ? <StopIcon size={11} /> : <ArrowUpIcon size={16} />}
				</button>
			</form>
		</div>
	);
}

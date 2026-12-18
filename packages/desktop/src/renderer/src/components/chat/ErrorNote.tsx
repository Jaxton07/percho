import type { UiError } from "@percho/shared";
import { getExecutionApi } from "../../environment-api";
import { type MessageKey, useT } from "../../i18n";
import { canRetryError } from "../../lib/error-retry";
import { retryFailedTurn } from "../../stores/session-retry";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useTranscriptStore } from "../../stores/transcript";
import { GearIcon, RefreshIcon } from "../icons";
import { ErrorCard } from "./ErrorCard";

/** 模型错误的恢复动作只作用于真实来源。 */
export function ErrorNote({
	sessionId,
	cardId,
	error,
}: {
	sessionId: string | null;
	cardId: string;
	error: UiError;
}) {
	const t = useT();
	const retryAvailable = useTranscriptStore((s) =>
		sessionId ? canRetryError(s.bySession[sessionId], cardId) : false,
	);
	const readOnly = useSessionsStore(
		(s) => s.sessions.find((session) => session.sessionId === sessionId)?.readOnly === true,
	);
	return (
		<ErrorCard
			title={t(error.titleKey as MessageKey, error.titleParams)}
			severity={error.severity}
			detail={error.detail}
			hint={error.hintKey ? t(error.hintKey as MessageKey) : undefined}
			meta={`${t(`error.meta.${error.source}`)} · ${formatTime(error.timestamp)}`}
			copy={error.actions.includes("copyDetail")}
			headerAction={
				error.actions.includes("retry") ? (
					<button
						type="button"
						className="error-note-act error-note-retry"
						aria-label={t("error.action.retry")}
						title={t("error.action.retry")}
						disabled={!retryAvailable || readOnly}
						onClick={() => {
							if (sessionId) void retryFailedTurn(sessionId, cardId);
						}}
					>
						<RefreshIcon />
					</button>
				) : undefined
			}
			actions={error.actions
				.filter((action) => action !== "copyDetail" && action !== "retry")
				.map((action) => (
					<button
						key={action}
						type="button"
						className="error-note-act"
						onClick={() => {
							if (action === "compact" && sessionId) void getExecutionApi(sessionId).compact({ sessionId });
							else if (action === "openSettings") useSettingsStore.getState().openWith();
						}}
					>
						{action === "openSettings" ? <GearIcon /> : null}
						{t(`error.action.${action}`)}
					</button>
				))}
		/>
	);
}

function formatTime(timestamp: number): string {
	try {
		return new Date(timestamp).toLocaleTimeString(undefined, {
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
		});
	} catch {
		return "";
	}
}

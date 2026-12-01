import type { EnvironmentRef, UiError } from "@percho/shared";
import { type MessageKey, useT } from "../../i18n";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { ErrorCard } from "../chat/ErrorCard";
import { RefreshIcon } from "../icons";

/** 发送错误留在输入区，恢复动作仍由发送来源负责。 */
export function SendErrorBar({
	error,
	onRetry,
	environment,
}: {
	error: UiError;
	onRetry: () => void;
	environment?: EnvironmentRef;
}) {
	const t = useT();
	const outcomeUnknown = error.titleKey === "remote.unknownTitle";
	return (
		<div className="mb-1.5" role="alert">
			<ErrorCard
				title={t(error.titleKey as MessageKey, error.titleParams)}
				severity={error.severity}
				detail={error.detail}
				hint={!outcomeUnknown && error.hintKey ? t(error.hintKey as MessageKey) : undefined}
			/>
			{outcomeUnknown && <p className="mt-1 text-ui-12 text-ink-dim">{t("remote.unknownHint")}</p>}
			{outcomeUnknown && (
				<button
					type="button"
					className="error-note-act"
					onClick={() => useRemoteConnectionStore.getState().setOpen(true, environment)}
				>
					{t("remote.check")}
				</button>
			)}
			{!outcomeUnknown && error.actions.includes("retry") && (
				<button type="button" className="error-note-act" onClick={onRetry}>
					<RefreshIcon />
					{t("error.action.retry")}
				</button>
			)}
		</div>
	);
}

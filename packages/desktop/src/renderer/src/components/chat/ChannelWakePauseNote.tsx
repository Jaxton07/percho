import type { ChannelWakePause } from "@percho/shared";
import { useT } from "../../i18n";

const reasonKeys = {
	stopped: "channelWakePause.stopped",
	protection: "channelWakePause.protection",
	failed: "channelWakePause.failed",
	unavailable: "channelWakePause.unavailable",
} as const;

export function ChannelWakePauseNote({ pause }: { pause: ChannelWakePause }) {
	const t = useT();
	return (
		<div role="status" className="flex flex-col gap-1 text-ui-12 text-ink-dim">
			<p>{t(reasonKeys[pause.reason])}</p>
			{pause.message && <p className="break-words text-ink-faint">{pause.message}</p>}
			<p className="text-ink-faint">{t("channelWakePause.resumeHint")}</p>
		</div>
	);
}

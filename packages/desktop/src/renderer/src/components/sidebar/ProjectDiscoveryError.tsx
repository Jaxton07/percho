import type { EnvironmentRef, SessionCatalogDiagnostics } from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { environmentLabel } from "../../lib/environment-label";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { type CatalogEnvironmentState, useSessionCatalogStore } from "../../stores/session-catalog";
import { Tooltip } from "../ui/Tooltip";

export function ProjectDiscoveryError({
	environment,
	catalog,
	diagnostics,
}: {
	environment: EnvironmentRef;
	catalog: CatalogEnvironmentState;
	diagnostics?: SessionCatalogDiagnostics;
}) {
	const t = useT();
	const [details, setDetails] = useState(false);
	const container = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!details) return;
		const close = (event: PointerEvent) => {
			if (!container.current?.contains(event.target as Node)) setDetails(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setDetails(false);
		};
		document.addEventListener("pointerdown", close);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", close);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [details]);
	const records = useRemoteConnectionStore((state) => state.catalog.records);
	const name = environmentLabel(
		environment,
		records,
		t("sidebar.catalogLocalName"),
		t("sidebar.catalogUnavailableName"),
	);
	const diagnosticReasons = diagnostics?.reasons;
	const reasons = [
		diagnosticReasons?.discovery ? t("sidebar.catalogReasonDiscovery") : "",
		diagnosticReasons?.unreadable ? t("sidebar.catalogReasonUnreadable") : "",
		diagnosticReasons?.invalid ? t("sidebar.catalogReasonInvalid") : "",
	].filter(Boolean);
	const code = catalog.error?.match(/\b(EACCES|EPERM|ENOENT|ENOTDIR|EIO)\b/)?.[1];
	const detail = reasons.length ? reasons.join(" ") : (code ?? t("sidebar.catalogRequestFailed"));
	const busy = catalog.loading || !!catalog.projects?.scan;
	return (
		<div ref={container} className="px-1.5 py-1 text-ui-12 text-ink-faint">
			<div className="flex min-w-0 flex-wrap items-center gap-1">
				<span className="min-w-0 truncate">{name}:</span>
				<button
					type="button"
					disabled={busy}
					className="min-w-0 text-left enabled:hover:text-ink-2"
					onClick={() => void useSessionCatalogStore.getState().loadProjects(environment, true)}
				>
					{busy
						? t("sidebar.catalogProjectsRetrying")
						: environment.kind === "local"
							? t("sidebar.catalogLocalProjectsRetry")
							: t("sidebar.catalogRemoteProjectsRetry")}
				</button>
				<Tooltip label={detail} open={details}>
					<button
						type="button"
						className="shrink-0 hover:text-ink-2"
						aria-expanded={details}
						onClick={() => setDetails(!details)}
					>
						{t("sidebar.catalogDetails")}
					</button>
				</Tooltip>
			</div>
		</div>
	);
}

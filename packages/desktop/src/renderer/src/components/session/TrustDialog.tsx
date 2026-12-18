import { environmentEntityRef, type TrustOption, type TrustRequest } from "@percho/shared";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getExecutionApi } from "../../environment-api";
import { useT } from "../../i18n";
import { selectActiveCwd } from "../../lib/active-cwd";
import { displayPath } from "../../lib/path-display";
import {
	canAnswerInteraction,
	useCanAnswerInteraction,
	useInteractionStore,
} from "../../stores/interactions";
import { useSessionsStore } from "../../stores/sessions";
import { Button } from "../ui/Button";

type TrustPresentationState = Pick<
	ReturnType<typeof useInteractionStore.getState>,
	"selectedTrustId" | "foregroundTrustTarget" | "projectTrustRequestIds"
>;
type TrustPresentation =
	| "selected"
	| "ordinary"
	| NonNullable<TrustPresentationState["foregroundTrustTarget"]>;

function trustPresentation(
	request: TrustRequest,
	activeCwd: string | null,
	{ selectedTrustId, foregroundTrustTarget, projectTrustRequestIds }: TrustPresentationState,
): TrustPresentation | null {
	if (request.id === selectedTrustId) return "selected";
	if (
		environmentEntityRef(request.id).environment.kind === "local" ||
		(request.cwd === activeCwd && !projectTrustRequestIds.has(request.id))
	)
		return "ordinary";
	return request.cwd === foregroundTrustTarget?.cwd ? foregroundTrustTarget : null;
}

async function respondToVisibleTrustRequest(
	requestId: string,
	answer: number,
	presentation: TrustPresentation,
): Promise<void> {
	const state = useInteractionStore.getState();
	const request = state.trustRequests.find((item) => item.id === requestId);
	// A click can already be queued when navigation revokes the foreground handoff.
	if (
		!canAnswerInteraction(requestId) ||
		!request ||
		trustPresentation(request, selectActiveCwd(useSessionsStore.getState()), state) !== presentation
	)
		return;
	await getExecutionApi(requestId).respondTrust({ requestId, answer });
	useInteractionStore.getState().removeTrust(requestId);
}

/** 项目信任对话框：只展示仍在前台处理的请求，提交时再核对一次。 */
export function TrustDialog({ aboveModal = false }: { aboveModal?: boolean } = {}) {
	const trustRequests = useInteractionStore((state) => state.trustRequests);
	const selectedTrustId = useInteractionStore((state) => state.selectedTrustId);
	const foregroundTrustTarget = useInteractionStore((state) => state.foregroundTrustTarget);
	const projectTrustRequestIds = useInteractionStore((state) => state.projectTrustRequestIds);
	const activeCwd = useSessionsStore(selectActiveCwd);
	const requests = trustRequests.flatMap((request) => {
		const presentation = trustPresentation(request, activeCwd, {
			selectedTrustId,
			foregroundTrustTarget,
			projectTrustRequestIds,
		});
		return presentation ? [{ request, presentation }] : [];
	});
	const t = useT();
	const first = requests[0];
	const canAnswer = useCanAnswerInteraction(first?.request.id);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState("");
	if (!first) return null;
	const { request, presentation } = first;

	const label = (option: TrustOption): string => {
		switch (option.key) {
			case "trust":
				return t("trust.trust");
			case "deny":
				return t("trust.deny");
		}
	};

	const panel = (
		<div className="w-[min(440px,calc(100vw-32px))] rounded-xl bg-surface p-4 shadow-dialog">
			<h3 className="text-ui-14 leading-[calc(1.25_/_0.875)] font-semibold text-ink">{t("trust.title")}</h3>
			<p className="mt-1.5 rounded-lg bg-hover px-2.5 py-1.5 font-mono text-ui-12 break-all text-ink-2 select-text">
				{displayPath(request.cwd)}
			</p>
			<p className="mt-2 text-ui-12 leading-relaxed text-ink-2">{t("trust.message")}</p>
			{!canAnswer && <p className="mt-2 text-ui-12 text-ink-faint">{t("remote.waitingForConnection")}</p>}
			{error && <p className="mt-2 text-ui-12 text-err">{error}</p>}
			<div className="mt-4 flex flex-col items-stretch gap-1.5">
				{request.options.map((option, index) => (
					<Button
						key={option.key}
						variant={option.key === "trust" ? "primary" : "ghost"}
						tone={option.key.startsWith("deny") ? "danger" : "default"}
						className="justify-start text-left"
						disabled={!canAnswer || sending}
						onClick={() => {
							setSending(true);
							setError("");
							Promise.resolve()
								.then(() => respondToVisibleTrustRequest(request.id, index, presentation))
								.catch((error) => setError(error instanceof Error ? error.message : String(error)))
								.finally(() => setSending(false));
						}}
					>
						{label(option)}
					</Button>
				))}
			</div>
			{requests.length > 1 && (
				<p className="mt-2 text-ui-11 text-ink-faint">{t("trust.queued", { count: requests.length - 1 })}</p>
			)}
		</div>
	);
	if (aboveModal) return <TopLayerTrustDialog>{panel}</TopLayerTrustDialog>;
	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/20" role="dialog" aria-modal>
			{panel}
		</div>
	);
}

/** A scheduled-task editor is a native modal; trust must sit on the same top layer to be interactive. */
function TopLayerTrustDialog({ children }: { children: ReactNode }) {
	const ref = useRef<HTMLDialogElement>(null);
	useLayoutEffect(() => {
		const dialog = ref.current;
		dialog?.showModal();
		return () => dialog?.close();
	}, []);
	return createPortal(
		<dialog
			ref={ref}
			aria-modal
			className="fixed inset-0 m-auto overflow-visible bg-transparent backdrop:bg-ink/20"
			onCancel={(event) => event.preventDefault()}
		>
			{children}
		</dialog>,
		document.body,
	);
}

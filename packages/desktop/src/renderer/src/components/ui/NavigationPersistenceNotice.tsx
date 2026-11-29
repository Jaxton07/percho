import { useT } from "../../i18n";
import {
	flushEnvironmentUiState,
	initEnvironmentUiState,
	startEnvironmentUiPersistence,
} from "../../stores/environment-ui-restore";
import { useNavigationPersistenceStatus } from "../../stores/navigation-persistence-status";
import { restoreSessionWorkspace } from "../../stores/session-workspace-restore";

export function NavigationPersistenceNotice() {
	const t = useT();
	const read = useNavigationPersistenceStatus((state) => state.read);
	const saveError = useNavigationPersistenceStatus((state) => state.saveError);
	if (read === "ready" && !saveError) return null;
	const retry = async () => {
		if (read === "error") {
			await initEnvironmentUiState();
			if (useNavigationPersistenceStatus.getState().read === "ready") {
				await restoreSessionWorkspace();
				startEnvironmentUiPersistence();
			}
		} else if (read === "ready") {
			await flushEnvironmentUiState();
		}
	};
	return (
		<div role="status" className="flex items-center gap-2 px-3 py-2 text-ui-12 text-ink-dim">
			<span>
				{t(
					read === "loading"
						? "navigationPersistence.loading"
						: read === "error"
							? "navigationPersistence.readError"
							: "navigationPersistence.saveError",
				)}
			</span>
			{read !== "loading" && (
				<button
					type="button"
					className="shrink-0 rounded px-2 py-1 hover:bg-hover"
					onClick={() => void retry().catch(() => {})}
				>
					{t("navigationPersistence.retry")}
				</button>
			)}
		</div>
	);
}

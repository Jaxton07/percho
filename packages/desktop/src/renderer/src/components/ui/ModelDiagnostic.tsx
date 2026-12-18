import { useT } from "../../i18n";
import { ErrorCircleIcon } from "../icons";

/** An SDK warning is readable without turning it into a failed answer. */
export function ModelDiagnostic({ message }: { message: string | null | undefined }) {
	const t = useT();
	if (!message) return null;
	return (
		<details className="error-note drawer-details" role="status">
			<summary>
				<span className="error-note-sev text-warn">
					<ErrorCircleIcon />
				</span>
				<span className="error-note-title">{t("modelDiagnosticTitle")}</span>
			</summary>
			<div className="error-note-body">
				<pre className="error-note-detail">{message}</pre>
			</div>
		</details>
	);
}

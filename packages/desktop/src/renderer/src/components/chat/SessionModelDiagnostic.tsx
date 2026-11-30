import { useSessionsStore } from "../../stores/sessions";
import { ModelDiagnostic } from "../ui/ModelDiagnostic";

export function SessionModelDiagnostic({ sessionId }: { sessionId: string | null }) {
	const meta = useSessionsStore((s) => s.sessions.find((item) => item.sessionId === sessionId));
	if (!meta || meta.readOnly) return null;
	return (
		<>
			<ModelDiagnostic message={meta.modelDiagnostic} />
			<ModelDiagnostic message={meta.modelFallbackMessage} />
		</>
	);
}

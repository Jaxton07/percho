import { useSessionsStore } from "../../stores/sessions";
import { ModelDiagnostic } from "../ui/ModelDiagnostic";

export function SessionModelDiagnostic({ sessionId }: { sessionId: string | null }) {
	const meta = useSessionsStore((s) => s.sessions.find((item) => item.sessionId === sessionId));
	if (!meta || meta.readOnly || (!meta.modelDiagnostic && !meta.modelFallbackMessage)) return null;
	return (
		<div className="relative z-10 max-h-[50%] shrink-0 overflow-y-auto">
			<div className="mx-auto flex max-w-[760px] flex-col gap-3 px-6 pt-4">
				<ModelDiagnostic message={meta.modelDiagnostic} />
				<ModelDiagnostic message={meta.modelFallbackMessage} />
			</div>
		</div>
	);
}

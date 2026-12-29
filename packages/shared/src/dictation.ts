/** Workbench-only. PCM never enters an environment request, an attachment or a session. */
export type DictationRequest =
	| { action: "status" | "start" | "install" | "progress" | "cancel" | "finish"; id: string }
	| { action: "audio"; id: string; samples: Float32Array };

export type DictationReply =
	| { state: "missing" | "ready" | "cancelled" | "installed" }
	| { state: "installing"; percent: number }
	| { state: "text"; text: string };

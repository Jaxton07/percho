import type { AudioPackInfo, AudioPackReply } from "./audio";

/** Workbench-only. PCM never enters an environment request, an attachment or a session. */
export type DictationRequest =
	| { action: "status" | "checkUpdate" | "start" | "install" | "progress" | "cancel" | "finish"; id: string }
	| { action: "audio"; id: string; samples: Float32Array };

export type DictationReply =
	| { state: "installed"; pack?: AudioPackInfo }
	| { state: "ready" }
	| AudioPackReply
	| { state: "text"; text: string };

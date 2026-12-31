export type AudioFeature = "tts" | "asr";

/** Local installation metadata. No paths or download URLs cross the workbench boundary. */
export interface AudioPackInfo {
	version: string;
	model: string;
	modelBytes: number;
}
export type AudioPackReply =
	| { state: "release"; pack: AudioPackInfo }
	| { state: "installing"; percent: number }
	| { state: "missing" | "cancelled" };

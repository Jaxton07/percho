import type { AudioPackInfo, AudioPackReply } from "./audio";

/** Local to the workbench. Only checkUpdate and install may use the network. */
export interface SpeechSegment {
	text: string;
	lang: "zh" | "en";
	speed: number;
}
export type ReadingRequest =
	| { action: "status" }
	| { action: "checkUpdate" }
	| { action: "install"; id: string }
	| { action: "cancel"; id: string }
	| ({ action: "synthesize"; id: string; last: boolean } & SpeechSegment);

export interface ReadingAudio {
	sampleRate: number;
	samples: Float32Array;
}
export type ReadingReply =
	| { state: "ready"; pack?: AudioPackInfo }
	| AudioPackReply
	| ({ state: "audio" } & ReadingAudio);

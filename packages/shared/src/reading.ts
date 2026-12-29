/** Local to the workbench. Only the explicit install action may use the network. */
export interface SpeechSegment {
	text: string;
	lang: "zh" | "en";
	speed: number;
}
export type ReadingRequest =
	| { action: "status" }
	| { action: "install" | "cancel"; id: string }
	| ({ action: "synthesize"; id: string; last: boolean } & SpeechSegment);

export interface ReadingAudio {
	sampleRate: number;
	samples: Float32Array;
}
export type ReadingReply =
	| { state: "ready" | "missing" | "cancelled" }
	| { state: "installing"; percent: number }
	| ({ state: "audio" } & ReadingAudio);

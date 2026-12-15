import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { MemorySettings, MemoryTask } from "@percho/shared";
export interface MemoryHost {
	agentDir: string;
	directory: string;
	runtime: () => Promise<ModelRuntime>;
	changed: () => void;
	list: () => Promise<import("@percho/shared").SessionMeta[]>;
	accessible: (file: string, id: string) => Promise<void>;
	finished: (task: MemoryTask) => void;
	bindQuery: (id: string) => (task: MemoryTask) => void;
}
export interface MemoryState {
	settings: MemorySettings;
	periods: { from: number; to?: number }[];
	tasks: MemoryTask[];
	unfinished?: string[];
	processed: string[];
	approved?: Record<string, string[]>;
	pendingVersion?: { id: string; files: Record<string, string>; confirmations?: [string, string][] };
}

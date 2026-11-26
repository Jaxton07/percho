import type { EnvironmentRef } from "@percho/shared";
import { create } from "zustand";
import { claimActivation, noteUserIntent } from "./session-navigation";

export interface ChannelViewTarget {
	environment: EnvironmentRef;
	databaseId: string;
	projectRoot: string;
	topic: string;
}

interface ChannelNavigation {
	sidebarMode: "sessions" | "channels";
	target: ChannelViewTarget | null;
	content: "conversation" | "channel";
	setSidebarMode: (mode: "sessions" | "channels") => void;
	openChannel: (target: ChannelViewTarget) => void;
	showConversation: () => void;
}

/** Window-local selection; opening a channel invalidates older asynchronous session navigation. */
export const useChannelNavigation = create<ChannelNavigation>((set) => ({
	sidebarMode: "sessions",
	target: null,
	content: "conversation",
	setSidebarMode: (sidebarMode) => set({ sidebarMode }),
	openChannel: (target) => {
		noteUserIntent();
		claimActivation();
		set({ target, content: "channel" });
	},
	showConversation: () => set({ content: "conversation" }),
}));

import {
	type ComposerDocument,
	composerDocumentFromText,
	EMPTY_COMPOSER_DOCUMENT,
	environmentKey,
} from "@percho/shared";
import { create } from "zustand";
import type { ChannelViewTarget } from "./channel-navigation";

export const channelDraftKey = (target: ChannelViewTarget) =>
	`channel:${JSON.stringify([environmentKey(target.environment), target.databaseId, target.projectRoot, target.topic])}`;
export interface ChannelDraft {
	document: ComposerDocument;
	version: number;
}
export const EMPTY_CHANNEL_DRAFT: ChannelDraft = { document: EMPTY_COMPOSER_DOCUMENT, version: 0 };
interface Drafts {
	drafts: Record<string, ChannelDraft>;
	setText: (key: string, text: string) => void;
	clearVersion: (key: string, version: number) => void;
}
export const useChannelDrafts = create<Drafts>((set) => ({
	drafts: {},
	setText: (key, text) =>
		set((state) => ({
			drafts: {
				...state.drafts,
				[key]: { document: composerDocumentFromText(text), version: (state.drafts[key]?.version ?? 0) + 1 },
			},
		})),
	clearVersion: (key, version) =>
		set((state) =>
			state.drafts[key]?.version !== version
				? state
				: { drafts: { ...state.drafts, [key]: { document: EMPTY_COMPOSER_DOCUMENT, version: version + 1 } } },
		),
}));

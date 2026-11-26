import {
	type ChannelHumanPostLookup,
	type ChannelHumanPostRequest,
	type ChannelObservedMessage,
	composerDocumentText,
	environmentKey,
} from "@percho/shared";
import { create } from "zustand";
import { mergeConfirmedChannelMessage } from "../components/channels/channel-history-cache";
import { getExecutionApi } from "../environment-api";
import { channelDraftKey, EMPTY_CHANNEL_DRAFT, useChannelDrafts } from "./channel-drafts";
import type { ChannelViewTarget } from "./channel-navigation";
import { useRemoteConnectionStore } from "./remote-connection";

type Source = { epoch: string | undefined; generation: number | undefined; instanceId: string | undefined };
export interface ChannelPendingPost {
	target: ChannelViewTarget;
	input: ChannelHumanPostRequest;
	version: number;
	status: "sending" | "uncertain" | "rejected" | "committed";
	inflight?: boolean;
	reason?: string;
	source?: Source;
}
interface Posts {
	pending: Record<string, ChannelPendingPost>;
	send: (target: ChannelViewTarget, refresh: () => void) => Promise<void>;
	confirm: (target: ChannelViewTarget, refresh: () => void) => Promise<void>;
	retry: (target: ChannelViewTarget, refresh: () => void) => Promise<void>;
}
function capture(target: ChannelViewTarget): Source | null | undefined {
	if (target.environment.kind !== "ssh") return undefined;
	const status = useRemoteConnectionStore.getState().status;
	if (
		status.state !== "connected" ||
		!status.environment ||
		environmentKey(status.environment) !== environmentKey(target.environment) ||
		status.generation === undefined ||
		!status.instanceId ||
		!status.epoch
	)
		return null;
	return { epoch: status.epoch, generation: status.generation, instanceId: status.instanceId };
}
function current(target: ChannelViewTarget, source: Source | undefined): boolean {
	if (target.environment.kind !== "ssh") return true;
	const now = capture(target);
	return (
		!!now &&
		!!source &&
		now.epoch === source.epoch &&
		now.generation === source.generation &&
		now.instanceId === source.instanceId
	);
}
function matches(result: ChannelHumanPostLookup, input: ChannelHumanPostRequest): boolean {
	return (
		result.requestId === input.requestId &&
		result.databaseId === input.databaseId &&
		result.projectRoot === input.projectRoot &&
		result.topic === input.topic
	);
}
export const useChannelPosts = create<Posts>((set, get) => {
	const run = async (target: ChannelViewTarget, refresh: () => void, operation: "post" | "confirm") => {
		const key = channelDraftKey(target);
		const previous = get().pending[key];
		if (!previous || previous.inflight || previous.status === "committed") return;
		const source = capture(target);
		if (source === null) return;
		const active: ChannelPendingPost = {
			...previous,
			inflight: true,
			...(operation === "post" ? { status: "sending" as const } : {}),
		};
		set((state) => ({ pending: { ...state.pending, [key]: active } }));
		const update = (patch: Partial<ChannelPendingPost>) =>
			set((state) =>
				state.pending[key] !== active
					? state
					: { pending: { ...state.pending, [key]: { ...active, ...patch, inflight: false } } },
			);
		try {
			const api = getExecutionApi(target.environment);
			const { databaseId, projectRoot, topic, requestId } = active.input;
			const result =
				operation === "post"
					? await api.postChannelMessage(active.input)
					: await api.confirmChannelPost({ databaseId, projectRoot, topic, requestId });
			if (!current(target, source)) {
				update({ status: "uncertain", reason: undefined });
				return;
			}
			if (get().pending[key] !== active) return;
			if (!matches(result, active.input)) {
				update({ status: "uncertain" });
				return;
			}
			if ("rejected" in result && result.rejected) {
				update({ status: "rejected", reason: result.reason });
				return;
			}
			const message: ChannelObservedMessage | null = "message" in result ? result.message : null;
			if (!message) {
				update({ status: previous.status === "rejected" && !message ? "rejected" : "uncertain" });
				return;
			}
			mergeConfirmedChannelMessage(active.target, message);
			useChannelDrafts.getState().clearVersion(key, active.version);
			set((state) => {
				if (state.pending[key] !== active) return state;
				const pending = { ...state.pending };
				delete pending[key];
				return { pending };
			});
			try {
				refresh();
			} catch {
				/* Already committed. */
			}
		} catch {
			update({ status: "uncertain" });
		}
	};
	return {
		pending: {},
		async send(target, refresh) {
			const key = channelDraftKey(target);
			const previous = get().pending[key];
			const source = capture(target);
			if (source === null) return;
			const draft = useChannelDrafts.getState().drafts[key] ?? EMPTY_CHANNEL_DRAFT;
			const body = composerDocumentText(draft.document).trim();
			if (!body || [...body].length > 1000) return;
			// Only a definitive rejection permits a changed draft to become a new intent.
			if (previous) {
				if (previous.status !== "rejected" || previous.inflight) return;
				if (previous.input.body === body) {
					await run(previous.target, refresh, "post");
					return;
				}
			}
			const frozenTarget = { ...target, environment: { ...target.environment } };
			const input = {
				databaseId: target.databaseId,
				projectRoot: target.projectRoot,
				topic: target.topic,
				body,
				requestId: crypto.randomUUID(),
			};
			set((state) => ({
				pending: {
					...state.pending,
					[key]: {
						target: frozenTarget,
						input,
						version: draft.version,
						status: "uncertain",
						...(source ? { source } : {}),
					},
				},
			}));
			await run(frozenTarget, refresh, "post");
		},
		confirm: (target, refresh) => run(target, refresh, "confirm"),
		retry: (target, refresh) => run(target, refresh, "post"),
	};
});

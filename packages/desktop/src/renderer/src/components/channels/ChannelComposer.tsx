import { type ChannelHumanPostRejectionCode, composerDocumentText, environmentKey } from "@percho/shared";
import { useEffect, useRef } from "react";
import { type MessageKey, useT } from "../../i18n";
import { channelDraftKey, EMPTY_CHANNEL_DRAFT, useChannelDrafts } from "../../stores/channel-drafts";
import type { ChannelViewTarget } from "../../stores/channel-navigation";
import { useChannelPosts } from "../../stores/channel-post";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { ComposerEditor, type ComposerEditorHandle } from "../composer/ComposerEditor";
import { ComposerSendButton, ComposerSurface } from "../composer/ComposerSurface";
import { releaseComposerEditor } from "../composer/editor-host";
import "../composer/composer-editor.css";

const editorOwners = new Map<string, number>();
const rejectionKeys: Record<ChannelHumanPostRejectionCode, MessageKey> = {
	directory_unavailable: "channels.postDirectoryUnavailable",
	directory_changed: "channels.postDirectoryChanged",
	not_directory: "channels.postNotDirectory",
	watch_disabled: "channels.postWatchDisabled",
	trust_required: "channels.postTrustRequired",
	trust_revoked: "channels.postTrustRevoked",
	no_subscribers: "channels.postNoSubscribers",
	invalid_message: "channels.postInvalidMessage",
};

export function ChannelComposer({
	target,
	disabled,
	refresh,
}: {
	target: ChannelViewTarget;
	disabled: boolean;
	refresh: () => void;
}) {
	const t = useT();
	const key = channelDraftKey(target);
	const draft = useChannelDrafts((state) => state.drafts[key] ?? EMPTY_CHANNEL_DRAFT);
	const pending = useChannelPosts((state) => state.pending[key]);
	const remote = useRemoteConnectionStore((state) =>
		target.environment.kind === "ssh" ? state.status : undefined,
	);
	const canRead =
		target.environment.kind === "local" ||
		(remote?.state === "connected" &&
			!!remote.environment &&
			environmentKey(remote.environment) === environmentKey(target.environment) &&
			!!remote.epoch &&
			remote.generation !== undefined &&
			!!remote.instanceId);
	const editor = useRef<ComposerEditorHandle>(null);
	const active = useRef(key);
	active.current = key;
	useEffect(() => {
		active.current = key;
		editorOwners.set(key, (editorOwners.get(key) ?? 0) + 1);
		return () => {
			if (active.current === key) active.current = "";
			editorOwners.set(key, (editorOwners.get(key) ?? 1) - 1);
			queueMicrotask(() => {
				if (editorOwners.get(key) === 0) {
					editorOwners.delete(key);
					releaseComposerEditor(key);
				}
			});
		};
	}, [key]);
	const text = composerDocumentText(draft.document).trim();
	const canSend =
		!disabled &&
		(!pending || (pending.status === "rejected" && !pending.inflight)) &&
		text.length > 0 &&
		[...text].length <= 1000;
	const send = () => {
		if (!canSend) return;
		void useChannelPosts.getState().send(target, () => {
			if (active.current === key) refresh();
		});
	};
	const recipient = `#${target.topic} · ${target.projectRoot} · ${environmentKey(target.environment)}`;
	const label = `${t("channels.composePlaceholder")} ${recipient}`;
	return (
		<div className="mx-auto w-full max-w-3xl px-6 pb-5">
			<ComposerSurface className="pointer-events-auto">
				<div className="px-4 pb-5.5 pt-2">
					<ComposerEditor
						key={key}
						ref={editor}
						draftKey={key}
						document={draft.document}
						placeholder={t("channels.composePlaceholder")}
						ariaLabel={label}
						readOnly={false}
						onChange={(document) => useChannelDrafts.getState().setText(key, composerDocumentText(document))}
						onSelectionChange={() => {}}
						onKeyDown={(event) => {
							if (event.key === "Enter" && !event.shiftKey) {
								event.preventDefault();
								send();
							}
						}}
						onPaste={(event) => {
							event.preventDefault();
							const text = event.clipboardData.getData("text/plain");
							if (text) {
								const range = editor.current?.selectionRange();
								if (range) editor.current?.replaceText(range.start, range.end, text);
							}
						}}
					/>
				</div>
				<div className="flex items-center justify-between gap-2 px-3 pb-2 text-ui-12 text-ink-faint">
					<span>
						{pending?.status === "uncertain"
							? t("channels.postUncertain")
							: pending?.status === "rejected"
								? `${t("channels.postRejected")}${pending.reason && Object.hasOwn(rejectionKeys, pending.reason) ? `: ${t(rejectionKeys[pending.reason as ChannelHumanPostRejectionCode])}` : ""}`
								: [...text].length > 1000
									? t("channels.postTooLong")
									: ""}
					</span>
					<div className="flex gap-2">
						{pending && pending.status !== "sending" && (
							<button
								type="button"
								disabled={!canRead || pending.inflight}
								onClick={() =>
									void useChannelPosts.getState().confirm(target, () => {
										if (active.current === key) refresh();
									})
								}
								className="rounded-full px-3 py-1 hover:bg-hover disabled:opacity-40"
							>
								{t("channels.postConfirm")}
							</button>
						)}
						{pending?.status === "uncertain" && (
							<button
								type="button"
								disabled={disabled || pending.inflight}
								onClick={() =>
									void useChannelPosts.getState().retry(target, () => {
										if (active.current === key) refresh();
									})
								}
								className="rounded-full px-3 py-1 hover:bg-hover disabled:opacity-40"
							>
								{t("channels.postRetry")}
							</button>
						)}
						<ComposerSendButton
							disabled={!canSend}
							onClick={send}
							label={`${pending?.status === "sending" ? t("channels.postSending") : t("channels.postSend")} · ${recipient}`}
						/>
					</div>
				</div>
			</ComposerSurface>
		</div>
	);
}

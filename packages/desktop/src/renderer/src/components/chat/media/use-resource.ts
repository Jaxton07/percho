import { environmentEntityRef, type MediaProblem, type MediaTicket } from "@percho/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../../api";
import { pushToast } from "../../../stores/toasts";
import { subscribeMediaInvalidation } from "../history-image/image-invalidation";
import { videoPreviews } from "./video-preview";

export function useResource(sessionId: string, target: string, asset?: string) {
	const remote = environmentEntityRef(sessionId).environment.kind === "ssh";
	const [ticket, set] = useState<MediaTicket | null>(null);
	const [error, fail] = useState<MediaProblem | "">("");
	const [run, start] = useState({ choose: false });
	useEffect(() => {
		let active = true,
			url: string | undefined;
		const release = (url: string) =>
			void getPi()
				.mediaAction({ url, action: "release" })
				.catch(() => {});
		set(null);
		fail("");
		async function prepare() {
			try {
				const value = await getPi().prepareMedia({
					sessionId,
					target,
					choose: run.choose,
					...(asset ? { asset } : {}),
				});
				if (!value || "problem" in value) {
					if (active) fail(value?.problem ?? "denied");
					return;
				}
				if (!active) {
					release(value.url);
					return;
				}
				url = value.url;
				set(value);
			} catch {
				if (active) fail("failed");
			}
		}
		const dispose = () => {
			active = false;
			const source = url;
			url = undefined;
			if (source) videoPreviews.release(source, () => release(source));
		};
		const unsubscribe = subscribeMediaInvalidation(sessionId, () => {
			dispose();
			set(null);
			fail("failed");
		});
		void prepare();
		return () => {
			unsubscribe();
			dispose();
		};
	}, [sessionId, target, run, asset]);
	const save = () => {
		if (ticket)
			void getPi()
				.mediaAction({ url: ticket.url, action: "save" })
				.catch(() => pushToast("error", "media.failed"));
	};
	return {
		ticket,
		error,
		remote,
		replaced: run.choose,
		start,
		save,
		fail,
	};
}

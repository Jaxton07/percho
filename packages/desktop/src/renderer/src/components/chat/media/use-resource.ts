import { environmentEntityRef, type MediaProblem, type MediaTicket } from "@percho/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../../api";

export function useResource(sessionId: string, target: string) {
	const remote = environmentEntityRef(sessionId).environment.kind === "ssh";
	const [ticket, set] = useState<MediaTicket | null>(null);
	const [error, fail] = useState<MediaProblem | "">("");
	const [run, start] = useState({ choose: false, load: false });
	useEffect(() => {
		let active = true,
			url: string | undefined,
			timer: ReturnType<typeof setTimeout>;
		const release = (url: string) =>
			void getPi()
				.mediaAction({ url, action: "release" })
				.catch(() => {});
		set(null);
		fail("");
		async function prepare() {
			try {
				let value = await getPi().prepareMedia({ sessionId, target, choose: run.choose });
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
				if (!run.load || value.ready) return;
				value = await getPi().mediaAction({ url, action: "load" });
				while (active && value && !value.failed) {
					set(value);
					if (value.ready) return;
					await new Promise<void>((resolve) => {
						timer = setTimeout(resolve, 180);
					});
					if (!active) return;
					value = await getPi().mediaAction({ url, action: "status" });
				}
				throw Error("Transfer failed");
			} catch {
				if (active) fail("failed");
			}
		}
		void prepare();
		return () => {
			active = false;
			clearTimeout(timer);
			if (url) release(url);
		};
	}, [sessionId, target, run]);
	const save = () => {
		if (ticket)
			void getPi()
				.mediaAction({ url: ticket.url, action: "save" })
				.catch(() => fail("failed"));
	};
	return { ticket, error, remote, loading: run.load && !error && !ticket?.ready, start, save, fail };
}

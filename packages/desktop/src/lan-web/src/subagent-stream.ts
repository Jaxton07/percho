import type { LanSubagentInspection, LanSubagentReference } from "@percho/shared";

export function subagentPath(parent: string): string {
	return `/api/sessions/${encodeURIComponent(parent)}/subagents`;
}

export async function readSubagentStream(
	parent: string,
	child: LanSubagentReference,
	token: string,
	cancel: AbortSignal,
	onInspection: (value: LanSubagentInspection) => void,
): Promise<"auth" | "missing" | "disconnected"> {
	const watchdog = new AbortController();
	const reset = () => {
		clearTimeout(timeout);
		timeout = setTimeout(() => watchdog.abort(), 12_000);
	};
	let timeout: ReturnType<typeof setTimeout> | undefined;
	reset();
	try {
		const res = await fetch(
			`${subagentPath(parent)}/${encodeURIComponent(child.shortId)}/${encodeURIComponent(child.ref)}/stream`,
			{
				headers: { Authorization: `Bearer ${token}` },
				cache: "no-store",
				signal: AbortSignal.any([cancel, watchdog.signal]),
			},
		);
		if (cancel.aborted) return "disconnected";
		if (res.status === 401) return "auth";
		if (res.status === 404 || res.status === 403) return "missing";
		if (!res.ok || !res.body) return "disconnected";
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let pending = "";
		try {
			while (!cancel.aborted) {
				const { done, value } = await reader.read();
				if (done || cancel.aborted) break;
				reset();
				pending += decoder.decode(value, { stream: true });
				let end = pending.indexOf("\n\n");
				while (end >= 0) {
					const frame = pending.slice(0, end);
					pending = pending.slice(end + 2);
					if (frame.startsWith("event: invalid\ndata: "))
						return frame.endsWith('"auth"') ? "auth" : "missing";
					if (frame.startsWith("event: inspection\ndata: ")) {
						const inspection = JSON.parse(
							frame.slice("event: inspection\ndata: ".length),
						) as LanSubagentInspection;
						if (inspection.ref !== child.ref) return "missing";
						onInspection(inspection);
					}
					end = pending.indexOf("\n\n");
				}
			}
		} finally {
			void reader.cancel().catch(() => {});
		}
	} catch {
		// The caller keeps the last verified view and can reconnect to this exact reference.
	} finally {
		clearTimeout(timeout);
	}
	return "disconnected";
}

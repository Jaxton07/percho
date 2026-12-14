import type { MediaTicket } from "@percho/shared";
import { type ReactNode, useEffect, useState } from "react";

// Bound compressed bytes, decoded duration and simultaneous decoders independently.
const cache = new Map<string, number[]>();
let decoding = Promise.resolve();
export function Waveform({
	ticket,
	position,
	duration,
	children,
}: {
	ticket: MediaTicket;
	position: number;
	duration: number;
	children: ReactNode;
}) {
	const [peaks, set] = useState<number[]>();
	const { version, size, url } = ticket;
	useEffect(() => {
		if (!duration || duration > 300 || size > 16 * 1024 * 1024) return;
		const controller = new AbortController();
		const { signal } = controller;
		decoding = decoding
			.then(async () => {
				if (signal.aborted) return;
				const hit = cache.get(version);
				if (hit) {
					set(hit);
					return;
				}
				const res = await fetch(url, { signal, credentials: "omit" });
				if (!res.ok) return;
				const bytes = await res.arrayBuffer();
				if (signal.aborted) return;
				const context = new OfflineAudioContext(1, 1, 8000);
				const samples = await context.decodeAudioData(bytes);
				if (signal.aborted) return;
				const bars = Array.from({ length: 112 }, () => 0);
				for (let c = 0; c < samples.numberOfChannels; c++) {
					const data = samples.getChannelData(c);
					for (let i = 0; i < data.length; i++) {
						const n = Math.floor((i * bars.length) / data.length);
						bars[n] = Math.max(bars[n] ?? 0, Math.abs(data[i] ?? 0));
					}
				}
				const scale = Math.max(0.001, ...bars);
				const values = bars.map((v) => Math.max(2, Math.round((30 * v) / scale)));
				if (cache.size >= 24) cache.delete(cache.keys().next().value ?? "");
				cache.set(version, values);
				set(values);
			})
			.catch(() => {});
		return () => controller.abort();
	}, [duration, size, version, url]);
	return (
		<div className="media-wave" data-wave={!!peaks}>
			{peaks?.map((height, i) => (
				<i
					// biome-ignore lint/suspicious/noArrayIndexKey: fixed time bins
					key={i}
					style={{
						height,
						background:
							i < (position / duration) * peaks.length ? "var(--color-accent)" : "var(--color-ink-faint)",
					}}
				/>
			))}
			{children}
		</div>
	);
}

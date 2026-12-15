// Sample the poster first. Preserve chronological order in the gallery.
export const samplePositions = [0.66, 0.14, 0.4, 0.92];
type Frame = { src: string; seconds: number; bytes: number };
export type Preview = { poster?: string; frames?: Frame[] };
type Listener = (preview: Preview) => void;

function sampleVideo(url: string, publish: Listener) {
	const video = document.createElement("video");
	const canvas = document.createElement("canvas");
	const captured: Frame[] = [];
	let stopped = false;
	const timer = setTimeout(fail, 15000);
	function finish(success: boolean) {
		if (stopped) return;
		stopped = true;
		clearTimeout(timer);
		video.onloadedmetadata = video.onseeked = video.onerror = null;
		video.removeAttribute("src");
		video.load();
		canvas.width = 0;
		if (!success) {
			for (const frame of captured) URL.revokeObjectURL(frame.src);
			publish({ frames: [] });
			return;
		}
		const poster = captured[0]?.src;
		publish({ poster, frames: captured.sort((a, b) => a.seconds - b.seconds) });
	}
	function fail() {
		finish(false);
	}
	function next() {
		const position = samplePositions[captured.length];
		if (position === undefined) return finish(true);
		video.currentTime = video.duration * position;
	}
	video.onseeked = () => {
		try {
			const ctx = canvas.getContext("2d");
			if (!ctx) return fail();
			ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
			const seconds = video.currentTime;
			canvas.toBlob(
				(blob) => {
					if (stopped) return;
					if (!blob) return fail();
					const src = URL.createObjectURL(blob);
					captured.push({ src, seconds, bytes: blob.size });
					if (captured.length === 1) publish({ poster: src });
					next();
				},
				"image/jpeg",
				0.9,
			);
		} catch {
			fail();
		}
	};
	video.muted = true;
	video.crossOrigin = "anonymous";
	video.preload = "metadata";
	video.onloadedmetadata = () => {
		if (!Number.isFinite(video.duration) || video.duration < 1 || !video.videoWidth || !video.videoHeight)
			return fail();
		const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
		canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
		canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
		next();
	};
	video.onerror = fail;
	video.src = url;
	return fail;
}

type Entry = {
	preview: Preview;
	listeners: Set<Listener>;
	job?: { url: string; cancel: () => void; release?: () => void; timer?: ReturnType<typeof setTimeout> };
};

// Only idle entries count towards the LRU budget. Never revoke a URL still displayed in a viewer.
export class VideoPreviewCache {
	private active = new Map<string, Entry>();
	private idle = new Map<string, Preview>();
	// Large SSH videos have no sampled frames. Keep their geometry independently so
	// remounting can size the player before the next user-initiated media request.
	private ratios = new Map<string, number>();
	getRatio(key: string) {
		return this.ratios.get(key);
	}
	rememberRatio(key: string, ratio: number) {
		this.ratios.delete(key);
		this.ratios.set(key, ratio);
		if (this.ratios.size > 64) {
			const oldest = this.ratios.keys().next().value;
			if (oldest !== undefined) this.ratios.delete(oldest);
		}
	}
	constructor(
		private readonly maxCount = 12,
		private readonly maxBytes = 16 * 1024 * 1024,
	) {}
	private remember(key: string, preview: Preview) {
		this.idle.set(key, preview);
		let total = 0;
		for (const item of this.idle.values()) for (const frame of item.frames ?? []) total += frame.bytes;
		for (const [id, item] of this.idle) {
			if (this.idle.size <= this.maxCount && total <= this.maxBytes) break;
			this.idle.delete(id);
			for (const frame of item.frames ?? []) {
				total -= frame.bytes;
				URL.revokeObjectURL(frame.src);
			}
		}
	}
	// With no source, only join an existing job or acquire a cached preview.
	subscribe(key: string, notify: Listener, source?: string) {
		let entry = this.active.get(key);
		if (!entry) {
			const hit = this.idle.get(key);
			if (!hit && !source) return;
			this.idle.delete(key);
			entry = { preview: hit ?? {}, listeners: new Set() };
			this.active.set(key, entry);
		}
		const current = entry;
		current.listeners.add(notify);
		clearTimeout(current.job?.timer);
		notify(current.preview);
		if (source && !current.job && !current.preview.frames) {
			const cancel = sampleVideo(source, (preview) => {
				current.preview = preview;
				if (preview.frames) {
					const job = current.job;
					current.job = undefined;
					clearTimeout(job?.timer);
					job?.release?.();
					if (!preview.frames.length || !current.listeners.size) this.active.delete(key);
					if (preview.frames.length && !current.listeners.size) this.remember(key, preview);
				}
				for (const listener of current.listeners) listener(preview);
			});
			current.job = { url: source, cancel };
		}
		return () => {
			current.listeners.delete(notify);
			if (current.listeners.size || this.active.get(key) !== current) return;
			if (current.job) {
				// A quick tab switch can resume the same decode. Bound abandoned work.
				current.job.timer = setTimeout(current.job.cancel, 600);
			} else {
				this.active.delete(key);
				this.remember(key, current.preview);
			}
		};
	}
	// Source invalidation is final even for jobs in the tab-switch grace period.
	invalidate(matches: (sessionId: string) => boolean) {
		for (const key of this.ratios.keys()) {
			if (matches(key.split("\0", 1)[0] ?? "")) this.ratios.delete(key);
		}
		for (const [key, preview] of this.idle) {
			if (!matches(key.split("\0", 1)[0] ?? "")) continue;
			this.idle.delete(key);
			for (const frame of preview.frames ?? []) URL.revokeObjectURL(frame.src);
		}
		for (const [key, entry] of this.active) {
			if (!matches(key.split("\0", 1)[0] ?? "")) continue;
			if (entry.job) {
				entry.job.cancel();
				continue;
			}
			this.active.delete(key);
			for (const frame of entry.preview.frames ?? []) URL.revokeObjectURL(frame.src);
			for (const listener of entry.listeners) listener({ frames: [] });
		}
	}

	// The decoder borrows the first player's short-lived media ticket even if that player unmounts.
	release(url: string, release: () => void) {
		for (const { job } of this.active.values()) {
			if (job?.url === url) {
				job.release = release;
				return;
			}
		}
		release();
	}
}

export const videoPreviews = new VideoPreviewCache();

export function audioTime(seconds: number) {
	return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

// A play event can precede observable playback. Keep the previous player
// without retaining unmounted messages or a draft's data URL.
let current: WeakRef<HTMLMediaElement> | undefined;
export function pausePlayback(next?: HTMLMediaElement) {
	const previous = current?.deref();
	if (previous && previous !== next) previous.pause();
	current = next ? new WeakRef(next) : undefined;
	if (!next)
		for (const element of document.querySelectorAll<HTMLMediaElement>("audio,video"))
			if (element !== previous && !element.paused) element.pause();
}

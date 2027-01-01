export { audioTime } from "@percho/shared";

// A play event can precede observable playback. Keep the previous player
// without retaining unmounted messages or a draft's data URL.
let current: WeakRef<HTMLMediaElement> | undefined;
export function pausePlayback(next?: HTMLMediaElement) {
	const previous = current?.deref();
	if (previous && previous !== next) previous.pause();
	current = next ? new WeakRef(next) : undefined;
}

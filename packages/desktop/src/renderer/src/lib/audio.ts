export function audioTime(seconds: number) {
	return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

export function pausePlayback(except?: HTMLMediaElement) {
	for (const element of document.querySelectorAll<HTMLMediaElement>("audio,video"))
		if (element !== except && !element.paused) element.pause();
}

import { AVATAR_PRESETS } from "./channel-avatars";

/** Stable identity within an environment; never depends on the active SDK session. */
export function ChannelAvatar({ environment, sender }: { environment: string; sender: string }) {
	const seed = JSON.stringify([environment, sender]);
	let hash = 2166136261;
	for (const char of seed) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
	hash ^= hash >>> 16;
	hash = Math.imul(hash, 0x85ebca6b);
	hash ^= hash >>> 13;
	hash = Math.imul(hash, 0xc2b2ae35);
	hash ^= hash >>> 16;
	const svg = AVATAR_PRESETS[(hash >>> 0) % AVATAR_PRESETS.length]!.svg.replace(
		"<svg ",
		'<svg xmlns="http://www.w3.org/2000/svg" ',
	);
	return <img alt="" className="h-6 w-6 shrink-0" src={`data:image/svg+xml,${encodeURIComponent(svg)}`} />;
}

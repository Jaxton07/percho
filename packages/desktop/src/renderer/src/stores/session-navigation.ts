/** Process-local activation and user intent answer different questions; neither lives in a store. */
let activationSeq = 0;
let userIntentSeq = 0;
const listeners = new Set<() => void>();

export function subscribeNavigation(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function notifyNavigation(): void {
	for (const listener of [...listeners]) listener();
}

/** Claim before any await; earlier navigation may land data but cannot commit focus. */
export function claimActivation(): number {
	const token = ++activationSeq;
	notifyNavigation();
	return token;
}

/** Already on the draft page, '+' records user intent without invalidating promotion. */
export function noteUserIntent(): void {
	userIntentSeq += 1;
	notifyNavigation();
}

export function currentNavigationToken(): number {
	return activationSeq;
}
export function isLatestNavigation(token: number): boolean {
	return token === activationSeq;
}
export const isLatestActivation = isLatestNavigation;

export function currentUserIntentToken(): number {
	return userIntentSeq;
}
export function isLatestUserIntent(token: number): boolean {
	return token === userIntentSeq;
}

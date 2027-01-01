import { type EnvironmentRef, environmentKey, environmentRef, LOCAL_ENVIRONMENT } from "@percho/shared";

const LOCAL_ONLY = [LOCAL_ENVIRONMENT];

/** Known identities retain cached UI on disconnect; only attached identities own live subscriptions. */
let available: readonly EnvironmentRef[] = LOCAL_ONLY;
let attached: readonly EnvironmentRef[] = LOCAL_ONLY;
const listeners = new Set<() => void>();
const attachedListeners = new Set<() => void>();

export function getEnvironments(): readonly EnvironmentRef[] {
	return available;
}

export function getAttachedEnvironments(): readonly EnvironmentRef[] {
	return attached;
}

export function registerEnvironment(value: EnvironmentRef): () => void {
	const ref = environmentRef(value);
	if (ref.kind === "local") throw new Error("The local environment is already registered");
	if (isEnvironmentRegistered(ref)) throw new Error("This remote environment is already registered");
	available = [...available, ref];
	changeAttachment(ref, true);
	for (const notify of listeners) notify();
	return () => {
		if (!available.includes(ref)) return;
		available = available.filter((entry) => entry !== ref);
		changeAttachment(ref, false);
		for (const notify of listeners) notify();
	};
}

function changeAttachment(ref: EnvironmentRef, online: boolean): void {
	if (attached.includes(ref) === online) return;
	attached = online ? [...attached, ref] : attached.filter((entry) => entry !== ref);
	for (const notify of attachedListeners) notify();
}

export function setEnvironmentAttached(value: EnvironmentRef, online: boolean): void {
	if (value.kind === "local") return;
	const key = environmentKey(value);
	const ref = available.find((entry) => environmentKey(entry) === key);
	if (ref) changeAttachment(ref, online);
}

export function onAttachedEnvironmentsChanged(notify: () => void): () => void {
	attachedListeners.add(notify);
	return () => {
		attachedListeners.delete(notify);
	};
}

export function onEnvironmentsChanged(notify: () => void): () => void {
	listeners.add(notify);
	return () => {
		listeners.delete(notify);
	};
}

export function isEnvironmentRegistered(ref: EnvironmentRef): boolean {
	return available.some((entry) => environmentKey(entry) === environmentKey(ref));
}

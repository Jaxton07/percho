import { create } from "zustand";

type SavedVisibility = { hiddenProjects?: readonly string[] };
interface VisibilityPersistence {
	save: () => Promise<SavedVisibility>;
	confirmed: () => readonly string[];
}

/** Only navigation visibility lives here; sessions and their execution never depend on this store. */
export const useProjectVisibilityStore = create<{ hiddenProjects: string[] }>(() => ({ hiddenProjects: [] }));

let persistence: VisibilityPersistence | undefined;
let clock = 0;
const latestIntent = new Map<string, number>();

/** Wired by the existing navigation owner, avoiding a projects ↔ persistence import cycle. */
export function configureProjectVisibilityPersistence(value: VisibilityPersistence): void {
	persistence = value;
}

/** Capture before opening a picker or awaiting remote validation, even before the target is known. */
export function beginProjectAddition(): number {
	return ++clock;
}

export function canRestoreProject(cwd: string, intent: number): boolean {
	return intent >= (latestIntent.get(cwd) ?? 0);
}

export function isProjectHidden(
	cwd: string | null | undefined,
	hidden: readonly string[] = useProjectVisibilityStore.getState().hiddenProjects,
): boolean {
	return !!cwd && hidden.includes(cwd);
}

function setVisibility(cwd: string, hidden: boolean): void {
	const before = useProjectVisibilityStore.getState().hiddenProjects;
	if (before.includes(cwd) === hidden) return;
	useProjectVisibilityStore.setState({
		hiddenProjects: hidden ? [...before, cwd] : before.filter((key) => key !== cwd),
	});
}

async function changeVisibility(cwd: string, hidden: boolean, intent: number): Promise<boolean> {
	if (!canRestoreProject(cwd, intent)) return false;
	latestIntent.set(cwd, intent);
	const writer = persistence;
	if (!writer) throw new Error("Project navigation persistence is not ready");
	setVisibility(cwd, hidden);
	try {
		const saved = await writer.save();
		if (latestIntent.get(cwd) !== intent) return false;
		if (isProjectHidden(cwd, saved.hiddenProjects ?? []) !== hidden)
			throw new Error("Project visibility was not saved");
		return true;
	} catch (error) {
		// Restore only this identity against the last *acknowledged* snapshot, never an old whole store.
		if (latestIntent.get(cwd) !== intent) return false;
		setVisibility(cwd, writer.confirmed().includes(cwd));
		throw error;
	}
}

export function hideProject(cwd: string): Promise<boolean> {
	return changeVisibility(cwd, true, ++clock);
}

export function restoreProject(cwd: string, intent: number): Promise<boolean> {
	return changeVisibility(cwd, false, intent);
}

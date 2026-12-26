import { prepareImageAttachment } from "../lib/image-attachment";
import { EMPTY_DRAFT, newSessionDraftKey, useDraftStore } from "./drafts";
import { useSessionsStore } from "./sessions";

export interface DraftAttachmentOwner {
	key: string;
	/** null = existing session; undefined = new-session page without a config yet. */
	generation: number | null | undefined;
}

// File preparation is transient renderer work, not part of the persisted draft or an editor instance.
const preparing = new Map<
	string,
	Set<{ generation: DraftAttachmentOwner["generation"]; done: Promise<void> }>
>();

export function isCurrent({ key, generation }: DraftAttachmentOwner): boolean {
	if (generation === null) return true;
	const draft = useSessionsStore.getState().newSessionDraft;
	return generation === draft?.generation && key === newSessionDraftKey(draft?.environment, draft?.cwd);
}

export function prepareDraftImages(owner: DraftAttachmentOwner, files: FileList | File[] | null): void {
	if (!files?.length || !isCurrent(owner)) return;
	const { key } = owner;
	const original = useDraftStore.getState().bySession[key] ?? EMPTY_DRAFT;
	for (const file of Array.from(files)) {
		if (!file.type.startsWith("image/")) continue;
		const done = prepareImageAttachment(file).then((image) => {
			if (isCurrent(owner)) {
				useDraftStore
					.getState()
					.updateDraft(key, (draft) => ({ ...draft, images: [...draft.images, image] }));
				return;
			}
			// A retired generation is recoverable explicitly, never merged into the replacement draft.
			useDraftStore.setState((state) => {
				const failed = state.failedBySession[key] ?? original;
				return {
					failedBySession: {
						...state.failedBySession,
						[key]: { ...failed, images: [...failed.images, image] },
					},
				};
			});
		});
		trackPreparation(owner, done);
	}
}
export function trackPreparation({ key, generation }: DraftAttachmentOwner, done: Promise<void>) {
	const tasks = preparing.get(key) ?? new Set();
	preparing.set(key, tasks);
	const task = { generation, done };
	tasks.add(task);
	const forget = () => {
		tasks.delete(task);
		if (!tasks.size) preparing.delete(key);
	};
	void done.then(forget, forget);
}

export async function sendAfterDraftAttachments(
	owner: DraftAttachmentOwner,
	send: () => Promise<void>,
	onPreparationError: (message: string) => void,
): Promise<void> {
	if (!isCurrent(owner)) return;
	const pending = () =>
		[...(preparing.get(owner.key) ?? [])].filter(({ generation }) => generation === owner.generation);
	let tasks = pending();
	// Preserve the editor's microtask turn before reading the send snapshot, even when no image is pending.
	do {
		try {
			await Promise.all(tasks.map(({ done }) => done));
		} catch (error) {
			if (isCurrent(owner)) onPreparationError(error instanceof Error ? error.message : String(error));
			return;
		}
		if (!isCurrent(owner)) return;
		tasks = pending();
	} while (tasks.length);
	await send();
}

import { beforeEach, expect, it, vi } from "vitest";
import {
	beginProjectAddition,
	canRestoreProject,
	configureProjectVisibilityPersistence,
	hideProject,
	restoreProject,
	useProjectVisibilityStore,
} from "./project-visibility";

let confirmed: string[];
const save = vi.fn<() => Promise<{ hiddenProjects?: string[] }>>();
const deferred = <T>() => {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
};
beforeEach(() => {
	confirmed = [];
	useProjectVisibilityStore.setState({ hiddenProjects: [] });
	configureProjectVisibilityPersistence({ save, confirmed: () => confirmed });
	save.mockReset();
	save.mockImplementation(async () => {
		confirmed = [...useProjectVisibilityStore.getState().hiddenProjects];
		return { hiddenProjects: confirmed };
	});
});
it("hides only the chosen identity and restores it through an explicit add", async () => {
	await hideProject("/work");
	expect(useProjectVisibilityStore.getState().hiddenProjects).toEqual(["/work"]);
	await restoreProject("/work", beginProjectAddition());
	expect(useProjectVisibilityStore.getState().hiddenProjects).toEqual([]);
});
it("an add captured before its target was known cannot undo a later removal", async () => {
	const earlier = beginProjectAddition();
	await hideProject("/unknown-at-start");
	expect(canRestoreProject("/unknown-at-start", earlier)).toBe(false);
	expect(await restoreProject("/unknown-at-start", earlier)).toBe(false);
	expect(save).toHaveBeenCalledTimes(1);
});
it("an unrelated project's removal does not cancel an add", async () => {
	const intent = beginProjectAddition();
	await hideProject("/other");
	expect(await restoreProject("/chosen", intent)).toBe(true);
	expect(useProjectVisibilityStore.getState().hiddenProjects).toEqual(["/other"]);
});
it("a failed old remove cannot roll back a newer add", async () => {
	const old = deferred<{ hiddenProjects: string[] }>();
	save.mockReturnValueOnce(old.promise);
	const removal = hideProject("/old-failure");
	expect(await restoreProject("/old-failure", beginProjectAddition())).toBe(true);
	old.reject(new Error("old write failed"));
	expect(await removal).toBe(false);
	expect(useProjectVisibilityStore.getState().hiddenProjects).toEqual([]);
});
it("new failure restores the last actual ack, including an older write completed after the new intent", async () => {
	const first = deferred<{ hiddenProjects: string[] }>(),
		second = deferred<{ hiddenProjects: string[] }>();
	save.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
	const remove = hideProject("/last-ack");
	const add = restoreProject("/last-ack", beginProjectAddition());
	const rejected = expect(add).rejects.toThrow("latest write failed");
	confirmed = ["/last-ack"];
	first.resolve({ hiddenProjects: confirmed });
	expect(await remove).toBe(false);
	second.reject(new Error("latest write failed"));
	await rejected;
	expect(useProjectVisibilityStore.getState().hiddenProjects).toEqual(["/last-ack"]);
});
it("rollback affects only the failed identity and keeps other optimistic work", async () => {
	const pending = deferred<{ hiddenProjects: string[] }>();
	save.mockReturnValueOnce(pending.promise);
	const first = hideProject("/failed-only");
	const rejected = expect(first).rejects.toThrow("disk failed");
	await hideProject("/keep");
	confirmed = ["/keep"];
	pending.reject(new Error("disk failed"));
	await rejected;
	expect(useProjectVisibilityStore.getState().hiddenProjects).toEqual(["/keep"]);
});
it("does not report success for an ack lacking the requested decision", async () => {
	save.mockResolvedValueOnce({ hiddenProjects: [] });
	await expect(hideProject("/wrong-ack")).rejects.toThrow("was not saved");
	expect(useProjectVisibilityStore.getState().hiddenProjects).toEqual([]);
});

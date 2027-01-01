import { createHmac, randomBytes } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import {
	isLocalNavigationSession,
	type LocalLanNavigationSource,
	type LocalLanNavigationTarget,
	type PiBackend,
} from "@percho/backend";
import { environmentEntityRef, type LanNavigationProject } from "@percho/shared";
import { getDailyDir } from "./daily";
import { loadLocalNavigationPreferences, localNavigationRevision } from "./environment-ui-state";

/** Desktop owns visibility/order; the LAN library only sees the already allowed local projection. */
export function createLocalLanNavigation(
	backend: Pick<PiBackend, "querySessionProjects" | "getLoadedSessions">,
): LocalLanNavigationSource & {
	resolveProject(id: string): Promise<LocalLanNavigationTarget | undefined>;
} {
	const identityKey = randomBytes(32);
	const observed = new Map<string, number>();
	const read: LocalLanNavigationSource["read"] = async () => {
		const catalog = await backend.querySessionProjects();
		// Read the preferences after catalog IO so a hide acknowledged in the meantime takes effect.
		const prefs = await loadLocalNavigationPreferences();
		const daily = getDailyDir();
		const hidden = new Set(prefs.hiddenProjects);
		const allowed = (cwd: string) =>
			isAbsolute(cwd) && !hidden.has(cwd) && environmentEntityRef(cwd).environment.kind === "local";
		const base = new Map<string, number>();
		for (const project of catalog.projects) {
			if (project.cwd !== daily && allowed(project.cwd)) base.set(project.cwd, project.lastActive);
		}
		for (const { meta } of backend.getLoadedSessions()) {
			if (meta.cwd !== daily && allowed(meta.cwd) && isLocalNavigationSession(meta) && !base.has(meta.cwd))
				base.set(meta.cwd, meta.modifiedAt ?? meta.createdAt);
		}
		const fallback = [
			...new Set([
				...prefs.projects.filter((cwd) => cwd !== daily && allowed(cwd)).reverse(),
				...[...base].sort((a, b) => b[1] - a[1]).map(([cwd]) => cwd),
			]),
		];
		const ranks = new Map(prefs.projectOrder.map((cwd, index) => [cwd, index]));
		// Unrecorded joins appear above the stored baseline. Keep their initial order until desktop records it.
		const ranked = fallback
			.reverse()
			.map((cwd) => {
				const initialRank = observed.get(cwd) ?? -observed.size - 1;
				observed.set(cwd, initialRank);
				return { cwd, rank: ranks.get(cwd) ?? initialRank };
			})
			.sort((a, b) => a.rank - b.rank)
			.map(({ cwd }) => cwd);
		const available = new Set(ranked);
		const ordered = [...new Set([...prefs.pinnedProjects.filter((cwd) => available.has(cwd)), ...ranked])];
		const label = (cwd: string) => basename(cwd) || "Project";
		const counts = new Map<string, number>();
		const ordinals = new Map<string, number>();
		for (const cwd of ordered) counts.set(label(cwd), (counts.get(label(cwd)) ?? 0) + 1);
		const targets = [...(allowed(daily) ? [daily] : []), ...ordered].map((cwd) => {
			const kind: LanNavigationProject["kind"] = cwd === daily ? "daily" : "project";
			const name = kind === "daily" ? "Daily chat" : label(cwd);
			const ordinal =
				kind === "project" && (counts.get(name) ?? 0) > 1 ? (ordinals.get(name) ?? 0) + 1 : undefined;
			if (ordinal) ordinals.set(name, ordinal);
			const id = createHmac("sha256", identityKey).update(cwd).digest("base64url");
			return { cwd, project: { id, kind, name, ...(ordinal ? { ordinal } : {}) } };
		});
		return { targets, pinnedSessions: prefs.pinnedSessions };
	};
	return {
		read,
		visibilityRevision: localNavigationRevision,
		/** Re-read current visibility on every write checkpoint; the caller must still validate directory/trust. */
		resolveProject: async (id: string) => (await read()).targets.find(({ project }) => project.id === id),
	};
}

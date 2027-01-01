import type { SessionCatalogProject, SessionMeta } from "@percho/shared";
import { isProjectHidden } from "../stores/project-visibility";
import { isExcludedDailyCwd as isDailyCwd } from "./daily";
import { pathLastSegment } from "./path-display";
import { isPrimaryNavigationSession } from "./session-visibility";

export interface ProjectEntry {
	cwd: string;
	/** 目录名（展示用） */
	name: string;
	sessionCount: number;
	/** 该项目下会话的最后活动时间 */
	lastActive: number;
	/** 手动添加过的项目在 addedProjects 中的下标（添加时间序；未手动添加为 -1），排序用 */
	addedIndex: number;
}

export function compareLegacyProjects(a: ProjectEntry, b: ProjectEntry): number {
	return b.addedIndex - a.addedIndex || b.lastActive - a.lastActive;
}

/** 项目列表 = 有历史会话的目录 ∪ 手动添加的目录（日常空间 cwd 除外，它在侧栏单独钉顶）；手动添加的按添加时间倒排（最新在前），未添加过的按最后活动排后 */
const EMPTY_SUMMARIES: readonly SessionCatalogProject[] = [];
export function deriveProjects(
	state: {
		allSessions: readonly SessionMeta[];
		addedProjects: readonly string[];
		hiddenProjects?: readonly string[];
	},
	summaries: readonly SessionCatalogProject[] = EMPTY_SUMMARIES,
): ProjectEntry[] {
	const byCwd = new Map<string, ProjectEntry>();
	for (const summary of summaries) {
		if (isDailyCwd(summary.cwd)) continue;
		byCwd.set(summary.cwd, {
			cwd: summary.cwd,
			name: pathLastSegment(summary.cwd) ?? summary.cwd,
			sessionCount: summary.sessionCount,
			lastActive: summary.lastActive,
			addedIndex: -1,
		});
	}
	const summarized = new Set(byCwd.keys());
	for (const session of state.allSessions) {
		if (
			!session.cwd ||
			summarized.has(session.cwd) ||
			session.archivedAt ||
			!isPrimaryNavigationSession(session) ||
			isDailyCwd(session.cwd)
		)
			continue;
		const name = pathLastSegment(session.cwd) ?? session.cwd;
		const modified = session.modifiedAt ?? session.createdAt;
		const existing = byCwd.get(session.cwd);
		if (existing) {
			existing.sessionCount += 1;
			existing.lastActive = Math.max(existing.lastActive, modified);
		} else {
			byCwd.set(session.cwd, {
				cwd: session.cwd,
				name,
				sessionCount: 1,
				lastActive: modified,
				addedIndex: -1,
			});
		}
	}
	for (const [idx, cwd] of state.addedProjects.entries()) {
		// 手动添加列表若混入日常目录（老版本/手改 localStorage）按未添加处理，不生成项目条目
		if (isDailyCwd(cwd)) continue;
		const existing = byCwd.get(cwd);
		if (existing) {
			existing.addedIndex = idx;
		} else {
			byCwd.set(cwd, {
				cwd,
				name: pathLastSegment(cwd) ?? cwd,
				sessionCount: 0,
				lastActive: 0,
				addedIndex: idx,
			});
		}
	}
	return [...byCwd.values()]
		.filter((project) => !isProjectHidden(project.cwd, state.hiddenProjects ?? []))
		.sort(compareLegacyProjects);
}

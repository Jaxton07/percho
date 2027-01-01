import type { SessionMeta } from "@percho/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import type { SidebarProjectEntry } from "../../lib/sidebar-groups";
import { PlusIcon } from "../icons";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { AddProjectDialog } from "./AddProjectDialog";
import { ProjectFoldersDialog } from "./ProjectFoldersDialog";
import { SidebarGroup } from "./SidebarGroup";
import type { SidebarBatching } from "./useSidebarBatching";

/**
 * 「项目」小标 + 项目分组列表：**v7 起只是一个固定标题分割区，不可折叠**（用户：大栏折叠意义不大）；
 * 右侧常显一个「＋」添加项目（不藏在 hover 里，也不占列表底部）。
 * `batching` 原样过给每个分组（分批显示 + 搜索临时态），本组件不解读它。
 */
export function ProjectSection({
	projects,
	activeSessionId,
	batching,
	onTogglePin,
	onRemoveProject,
	activeCwd,
	visible = true,
	discoveryFallback,
	paging,
}: {
	projects: SidebarProjectEntry[];
	activeSessionId: string | null;
	batching: SidebarBatching;
	onTogglePin: (cwd: string) => void;
	onRemoveProject: (cwd: string) => Promise<void>;
	activeCwd?: string | null;
	visible?: boolean;
	discoveryFallback?: ReactNode;
	paging?: {
		search: string;
		verified: SessionMeta[];
		pinnedSessions: readonly string[];
	};
}) {
	const t = useT();
	const [adding, setAdding] = useState(false);
	const addButton = useRef<HTMLButtonElement>(null);
	const [editing, setEditing] = useState<{ cwd: string; label: string; trigger: HTMLButtonElement } | null>(
		null,
	);
	const [preview, setPreview] = useState<{ cwd: string; label: string; fromEditor?: boolean } | null>(null);
	const [error, setError] = useState<{ cwd: string; label: string } | null>(null);
	const generation = useRef(0);
	const context = useRef({ activeSessionId, activeCwd, visible });
	if (
		context.current.activeSessionId !== activeSessionId ||
		context.current.activeCwd !== activeCwd ||
		context.current.visible !== visible
	) {
		generation.current++;
		context.current = { activeSessionId, activeCwd, visible };
	}
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset dialogs on navigation or visibility changes
	useEffect(() => {
		setAdding(false);
		setPreview((current) => (current?.fromEditor ? current : null));
		setError(null);
	}, [activeSessionId, activeCwd, visible]);
	useEffect(
		() => () => {
			generation.current++;
		},
		[],
	);
	const startPreview = (cwd: string, label: string, fromEditor = false) => {
		generation.current++;
		setError(null);
		setPreview({ cwd, label, fromEditor });
	};
	return (
		<div>
			{visible && adding && <AddProjectDialog onClose={() => setAdding(false)} returnFocusRef={addButton} />}
			{editing && (
				<ProjectFoldersDialog
					key={editing.cwd}
					cwd={editing.cwd}
					name={editing.label}
					onClose={() => {
						setEditing(null);
						requestAnimationFrame(() => {
							const target = editing.trigger.isConnected ? editing.trigger : addButton.current;
							target?.focus({ preventScroll: true });
						});
					}}
					onRemoveProject={() => startPreview(editing.cwd, editing.label, true)}
				/>
			)}
			{preview && (visible || preview.fromEditor) && (
				<ConfirmDialog
					danger
					nativeModal={preview.fromEditor}
					title={t("sidebar.removeProjectTitle", { name: preview.label })}
					description={t("sidebar.removeProjectDesc")}
					confirmLabel={t("sidebar.removeProject")}
					cancelLabel={t("common.cancel")}
					onCancel={() => setPreview(null)}
					onConfirm={() => {
						const current = ++generation.current;
						setPreview(null);
						if (preview.fromEditor) {
							setEditing(null);
							requestAnimationFrame(() => addButton.current?.focus({ preventScroll: true }));
						}
						void onRemoveProject(preview.cwd).catch(() => {
							if (generation.current === current) setError({ cwd: preview.cwd, label: preview.label });
						});
					}}
				/>
			)}
			{visible && error && (
				<button
					type="button"
					className="px-1.5 text-ui-12 text-ink-faint hover:text-ink-2"
					onClick={() => startPreview(error.cwd, error.label)}
				>
					{t("sidebar.removeProjectRetry", { name: error.label })}
				</button>
			)}
			<div className="group/sect mt-2 flex h-8 items-center gap-[5px] rounded-[7px] px-[6px] text-ui-15 font-medium text-ink-dim">
				<span className="min-w-0 flex-1 truncate">{t("sidebar.projectsSection")}</span>
				<button
					ref={addButton}
					type="button"
					aria-label={t("sidebar.addProject")}
					className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-ink-dim transition-colors hover:bg-hover hover:text-ink"
					onClick={() => setAdding(true)}
				>
					<PlusIcon size={15} />
				</button>
			</div>
			{visible && discoveryFallback}
			{projects.map((project) => (
				<SidebarGroup
					key={project.cwd}
					group={project}
					activeSessionId={activeSessionId}
					pinned={project.pinned}
					totalSessions={project.totalSessions}
					batching={batching}
					paging={paging}
					onTogglePin={onTogglePin}
					onEdit={(trigger) => {
						trigger.focus({ preventScroll: true });
						setEditing({ cwd: project.cwd, label: project.label ?? project.cwd, trigger });
					}}
					onRemove={() => startPreview(project.cwd, project.label ?? project.cwd)}
				/>
			))}
		</div>
	);
}

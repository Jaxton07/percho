import type { LanNavigationProject, LanNavigationSession } from "@percho/shared";
import { useEffect, useId } from "react";
import {
	loadLanGroup,
	useLanGroupToggle,
	useLanProjects,
	useLanSessionProject,
	useNavigation,
} from "../lan-navigation";
import { lanProjectName, navText } from "../navigation-i18n";
import { useLanStore } from "../store";
import "./session-navigation.css";

type Select = (id: string) => void;

export function SessionList({ onSelect }: { onSelect: Select }) {
	const { projects, loaded, loading, error, reload } = useLanProjects();
	const selected = useLanStore((s) => s.selected);
	const initialGroup = useNavigation((s) => s.initialGroup);
	const { projectId: selectedProject, error: selectedProjectError } = useLanSessionProject(
		initialGroup === undefined ? selected : null,
	);
	useEffect(() => {
		if (!loaded || initialGroup !== undefined || (selectedProject === undefined && !selectedProjectError))
			return;
		useNavigation.setState({
			initialGroup: selectedProject ?? projects.find(({ kind }) => kind === "daily")?.id ?? null,
		});
	}, [initialGroup, loaded, projects, selectedProject, selectedProjectError]);
	const hasProjects = projects.some(({ kind }) => kind === "project");
	return (
		<nav className="lan-navigation" aria-label={navText("projects")}>
			{error && <DirectoryError retry={reload} />}
			{!error && (!loaded || loading) && (
				<p className="lan-nav-status" role="status">
					{navText("loading")}
				</p>
			)}
			{projects
				.filter(({ kind }) => kind === "daily")
				.map((project) => (
					<Group
						key={project.id}
						project={project}
						defaultOpen={initialGroup === project.id}
						onSelect={onSelect}
					/>
				))}
			{hasProjects && <h3 className="lan-nav-heading">{navText("projects")}</h3>}
			{projects
				.filter(({ kind }) => kind === "project")
				.map((project) => (
					<Group
						key={project.id}
						project={project}
						defaultOpen={initialGroup === project.id}
						onSelect={onSelect}
					/>
				))}
			{loaded && !loading && !error && !projects.length && (
				<p className="lan-nav-status">{navText("empty")}</p>
			)}
		</nav>
	);
}

function DirectoryError({ retry }: { retry: () => void }) {
	return (
		<div className="lan-nav-error">
			<span role="status">{navText("unavailable")}</span>
			<button type="button" onClick={retry}>
				{navText("retry")}
			</button>
		</div>
	);
}

function Group({
	project,
	defaultOpen,
	onSelect,
}: {
	project: LanNavigationProject;
	defaultOpen: boolean;
	onSelect: Select;
}) {
	const id = useId();
	const group = useNavigation((s) => s.groups[project.id]);
	const open = useNavigation((s) => s.folds[project.id]) ?? defaultOpen;
	const toggle = useLanGroupToggle(project.id, open);
	useEffect(() => {
		if (open) void loadLanGroup(project.id);
	}, [open, project.id]);
	return (
		<section>
			<button
				type="button"
				className="lan-nav-folder"
				aria-expanded={open}
				aria-controls={id}
				onClick={toggle}
			>
				<FolderIcon open={open} daily={project.kind === "daily"} />
				<span className="lan-nav-title">{lanProjectName(project)}</span>
			</button>
			<div id={id} className="lan-nav-group" data-expanded={open || undefined} inert={!open}>
				<div className="lan-nav-group-inner">
					{group?.sessions?.map((session) => (
						<SessionRow key={session.sessionId} session={session} onSelect={onSelect} />
					))}
					{(!group || group.loading) && (
						<p className="lan-nav-status" role="status">
							{navText("loading")}
						</p>
					)}
					{group?.failure && (
						<DirectoryError
							retry={() =>
								void loadLanGroup(
									project.id,
									group.failure?.status === 409 ? undefined : group.failure?.cursor,
								)
							}
						/>
					)}
					{group &&
						!group.loading &&
						!group.failure &&
						(group.cursor ? (
							<button
								type="button"
								className="lan-nav-more"
								onClick={() => void loadLanGroup(project.id, group.cursor)}
							>
								{navText("more")}
							</button>
						) : (
							group.sessions?.length === 0 && <p className="lan-nav-status">{navText("empty")}</p>
						))}
				</div>
			</div>
		</section>
	);
}

function SessionRow({ session, onSelect }: { session: LanNavigationSession; onSelect: Select }) {
	const selected = useLanStore((s) => s.selected === session.sessionId);
	const view = useLanStore((s) => s.views[session.sessionId]);
	const pending = useLanStore((s) => !!s.pendingPerms[session.sessionId]?.length);
	const status = pending
		? "approval"
		: view
			? view.agentActive || view.compacting
				? "working"
				: "idle"
			: session.status;
	return (
		<button
			type="button"
			className="lan-nav-session"
			data-lan-session-select=""
			aria-current={selected ? "page" : undefined}
			onClick={() => onSelect(session.sessionId)}
		>
			<span className="lan-nav-title">{session.name}</span>
			{status !== "idle" && (
				<span
					className={`lan-nav-dot ${status}`}
					role="img"
					aria-label={navText(status)}
					title={navText(status)}
				/>
			)}
		</button>
	);
}

function FolderIcon({ open, daily }: { open: boolean; daily: boolean }) {
	return (
		<svg
			aria-hidden="true"
			width="17"
			height="17"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			{daily ? (
				<path d="M20.5 11.5a7 7 0 0 1-7 7h-5l-4 2v-9a7 7 0 0 1 7-7h2a7 7 0 0 1 7 7Z" />
			) : (
				<>
					<path d="M3 18V6a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v2" />
					{open ? (
						<path d="M3 18l3-8h16l-3 8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
					) : (
						<path d="M3 18a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-8H3" />
					)}
				</>
			)}
		</svg>
	);
}

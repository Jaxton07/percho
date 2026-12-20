import type { LanNavigationProject, LanSubmissionReceipt } from "@percho/shared";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ComposeIcon } from "../../../renderer/src/components/icons";
import {
	EMPTY_DRAFT,
	finishDraftSubmission,
	setDraftText,
	startDraftSubmission,
	useLanDrafts,
} from "../drafts";
import { t } from "../i18n";
import { useLanProjects, useLanSessionProject, useNavigation } from "../lan-navigation";
import { lanProjectName, navText } from "../navigation-i18n";
import { useLanStore } from "../store";
import { ArrowUpIcon } from "./icons";
import { newSessionText as copy } from "./new-session-copy";
import "./new-session-draft.css";

export function NewSessionButton({ onClick }: { onClick: () => void }) {
	return (
		<button
			type="button"
			className="mobile-menu mobile-new-session"
			aria-label={copy("newSession")}
			onClick={onClick}
		>
			<ComposeIcon size={20} />
		</button>
	);
}

interface NewSessionDraftProps {
	origin: string | null;
	draftIds: Map<string, string>;
	onAccepted: (sessionId: string) => void;
}

const canCreate = (project: LanNavigationProject) => project.canCreate !== false;

export function NewSessionDraft({ origin, draftIds, onAccepted }: NewSessionDraftProps) {
	const [projectId, setProjectId] = useState<string | null>();
	const { projects, loading, loaded, error, reload } = useLanProjects();
	const {
		projectId: originProject,
		error: originError,
		retry: retryOrigin,
	} = useLanSessionProject(projectId === undefined ? origin : null);
	useEffect(() => {
		if (projectId !== undefined || originProject === undefined || loading || error) return;
		// A cached project list is revalidated when opening the draft. Don't latch a default
		// from it if the refresh has already started in the navigation hook's effect.
		const verified = useNavigation.getState().list;
		if (verified.loading || verified.projects !== projects) return;
		const choices = projects.filter(canCreate);
		setProjectId(
			choices.find(({ id }) => id === originProject)?.id ??
				choices.find(({ kind }) => kind === "daily")?.id ??
				null,
		);
	}, [projectId, originProject, projects, loading, error]);
	const choices = projects.filter(canCreate);
	const available = Boolean(projectId && choices.some(({ id }) => id === projectId));
	return (
		<div className="composer-zone lan-new-draft">
			{error && (
				<div className="queue-hint" role="status">
					{navText("unavailable")}{" "}
					<button className="receipt-check" type="button" onClick={() => void reload()}>
						{navText("retry")}
					</button>
				</div>
			)}
			{!error && originError && (
				<div className="queue-hint" role="status">
					{navText("unavailable")}{" "}
					<button className="receipt-check" type="button" onClick={retryOrigin}>
						{navText("retry")}
					</button>
				</div>
			)}
			{!error && (!loaded || loading) && (
				<p className="queue-hint" role="status">
					{navText("loading")}
				</p>
			)}
			{loaded && !loading && !error && !choices.length && !projectId && (
				<p className="queue-hint" role="status">
					{copy("noProjects")}
				</p>
			)}
			{projectId && !available && !loading && !error && (
				<p className="queue-hint" role="status">
					{copy("missing")}
				</p>
			)}
			<div className="lan-project-picker">
				<select
					aria-label={copy("project")}
					value={available ? (projectId ?? "") : ""}
					disabled={loading || error || !choices.length}
					onChange={(event) => setProjectId(event.target.value || null)}
				>
					<option value="" disabled>
						{copy("choose")}
					</option>
					{choices.map((project) => (
						<option key={project.id} value={project.id}>
							{lanProjectName(project)}
						</option>
					))}
				</select>
			</div>
			<ProjectDraftComposer
				key={projectId ?? ""}
				projectId={projectId ?? null}
				available={available && !loading && !error}
				draftIds={draftIds}
				onAccepted={onAccepted}
			/>
		</div>
	);
}

const checking = new Set<string>();

function ProjectDraftComposer({
	projectId,
	available,
	draftIds,
	onAccepted,
}: Omit<NewSessionDraftProps, "origin"> & { projectId: string | null; available: boolean }) {
	const key = `project:${projectId ?? ""}`;
	const draft = useLanDrafts((state) => state.drafts[key] ?? EMPTY_DRAFT);
	const connected = useLanStore((state) => state.status === "connected");
	const area = useRef<HTMLTextAreaElement>(null);
	const active = useRef(false);
	useLayoutEffect(() => {
		active.current = true;
		return () => {
			active.current = false;
		};
	}, []);
	useLayoutEffect(() => {
		const node = area.current;
		if (!node) return;
		node.style.height = "auto";
		node.style.height = `${Math.min(node.scrollHeight, 96)}px`;
	});

	const phase = draft.submission?.phase;
	const pending = phase === "sending" || phase === "unknown";
	const finish = (id: string, receipt: LanSubmissionReceipt | undefined) => {
		if (!finishDraftSubmission(key, id, receipt) || receipt?.state !== "accepted") return;
		if (projectId) draftIds.delete(projectId);
		if (active.current) onAccepted(receipt.sessionId);
	};
	const send = async () => {
		const state = useLanStore.getState();
		if (!projectId || !available || state.status !== "connected" || !state.remoteControl) return;
		const attempt = startDraftSubmission(key);
		if (!attempt) return;
		// The draft identity belongs to the project, not the text or network attempt.
		// Keep it after rejection so an allocated session can be reused.
		const id = draftIds.get(projectId) ?? attempt.id;
		draftIds.set(projectId, id);
		finish(attempt.id, await state.sendProjectPrompt(projectId, attempt.text, attempt.id, id));
	};
	const check = async () => {
		const state = useLanStore.getState();
		const attempt = useLanDrafts.getState().drafts[key]?.submission;
		if (
			attempt?.phase !== "unknown" ||
			state.status !== "connected" ||
			!state.remoteControl ||
			checking.has(attempt.id)
		)
			return;
		const { id } = attempt;
		checking.add(id);
		try {
			finish(id, await state.readSubmission(id));
		} finally {
			checking.delete(id);
		}
	};

	return (
		<>
			{phase === "sending" && (
				<div className="queue-hint" role="status">
					{copy("sending")}
				</div>
			)}
			{phase === "unknown" && (
				<div className="queue-hint" role="status">
					{t("composer.unknown")}{" "}
					<button className="receipt-check" type="button" disabled={!connected} onClick={() => void check()}>
						{t("composer.check")}
					</button>
				</div>
			)}
			{phase === "rejected" && draft.notice && (
				<div className="queue-hint" role="status">
					{sendError(draft.notice)}
				</div>
			)}
			<form
				className="composer-bar"
				onSubmit={(event) => {
					event.preventDefault();
					void send();
				}}
			>
				<textarea
					ref={area}
					className="composer-input"
					rows={1}
					aria-label={t("composer.placeholder")}
					placeholder={t("composer.placeholder")}
					value={draft.text}
					readOnly={pending || !projectId}
					onChange={(event) => {
						if (projectId) setDraftText(key, event.target.value);
					}}
					onKeyDown={(event) => {
						if (
							event.key !== "Enter" ||
							event.shiftKey ||
							event.nativeEvent.isComposing ||
							event.keyCode === 229
						)
							return;
						event.preventDefault();
						void send();
					}}
				/>
				<button
					type="submit"
					className="c-btn send"
					disabled={!available || !connected || pending || !draft.text.trim()}
					aria-label={t("composer.send")}
				>
					<ArrowUpIcon size={16} />
				</button>
			</form>
		</>
	);
}

function sendError(error: string) {
	switch (error) {
		case "remote control disabled":
			return t("composer.disabled");
		case "project trust required":
			return copy("trust");
		case "project not found":
		case "project directory changed":
			return copy("missing");
		case "prompt too long":
			return t("composer.tooLong");
		default:
			return t("toast.failed");
	}
}

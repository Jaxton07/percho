import {
	LOCAL_ENVIRONMENT,
	MAX_PROJECT_FOLDERS,
	type ProjectFolderSettings,
	projectFolderKey,
} from "@percho/shared";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getPi } from "../../api";
import { getExecutionApi } from "../../environment-api";
import { useT } from "../../i18n";
import { useEdgeFade } from "../../lib/use-edge-fade";
import { FolderIcon } from "../icons";
import { SettingsIcon } from "../icons/SettingsIcon";
import { CloseButton } from "../ui/CloseButton";

export function ProjectFoldersDialog({
	cwd,
	name,
	onClose,
	onRemoveProject,
}: {
	cwd: string;
	name: string;
	onClose: () => void;
	onRemoveProject: () => void;
}) {
	const t = useT();
	const title = useId();
	const folderTitle = useId();
	const dialog = useRef<HTMLDialogElement>(null);
	const cancelButton = useRef<HTMLButtonElement>(null);
	const addButton = useRef<HTMLButtonElement>(null);
	const saveButton = useRef<HTMLButtonElement>(null);
	const rows = useRef<HTMLUListElement>(null);
	const primaryPath = useRef<HTMLSpanElement>(null);
	useEdgeFade(rows);
	useEdgeFade(primaryPath);
	const [saved, setSaved] = useState<ProjectFolderSettings | null>(null);
	const [draft, setDraft] = useState<string[]>([]);
	const [readAttempt, setReadAttempt] = useState(0);
	const [pending, setPending] = useState<"pick" | "save" | null>(null);
	const [error, setError] = useState<"readFailed" | "pickFailed" | "folderUnavailable" | "saveFailed" | null>(
		null,
	);
	const [notice, setNotice] = useState<"primaryAlreadyListed" | "alreadyListed" | null>(null);
	const atLimit = draft.length >= MAX_PROJECT_FOLDERS;
	const disabled = !saved || !!pending;
	const dirty =
		saved !== null &&
		(saved.folders.length !== draft.length || draft.some((path, i) => path !== saved.folders[i]));
	const saving = pending === "save";

	useLayoutEffect(() => {
		const modal = dialog.current;
		if (!modal) return;
		modal.showModal();
		cancelButton.current?.focus();
		return () => modal.close();
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: retry the read on explicit user request
	useEffect(() => {
		let active = true;
		void getPi()
			.loadProjectFolders({ cwd })
			.then(
				(settings) => {
					if (!active) return;
					setSaved(settings);
					setDraft(settings.folders);
				},
				() => {
					if (active) setError("readFailed");
				},
			);
		return () => {
			active = false;
		};
	}, [cwd, readAttempt]);

	const dismiss = () => {
		if (!saving) onClose();
	};

	const add = async (primary: string) => {
		setPending("pick");
		setError(null);
		setNotice(null);
		const pi = getPi();
		try {
			const selected = await pi.pickDirectory().catch(() => {
				if (dialog.current?.open) setError("pickFailed");
				return null;
			});
			if (!selected || !dialog.current?.open) return;
			const path = await getExecutionApi(LOCAL_ENVIRONMENT).validateProjectDirectory({ path: selected });
			if (!dialog.current?.open) return;
			const key = projectFolderKey(path, pi.platform);
			if (key === projectFolderKey(primary, pi.platform)) setNotice("primaryAlreadyListed");
			else if (draft.some((folder) => key === projectFolderKey(folder, pi.platform)))
				setNotice("alreadyListed");
			else setDraft([...draft, path]);
		} catch {
			if (dialog.current?.open) setError("folderUnavailable");
		} finally {
			if (dialog.current?.open) {
				setPending(null);
				requestAnimationFrame(() => {
					if (!addButton.current?.disabled) addButton.current?.focus();
					else cancelButton.current?.focus();
				});
			}
		}
	};

	const save = async () => {
		setPending("save");
		setError(null);
		setNotice(null);
		try {
			await getPi().saveProjectFolders({ cwd, folders: draft });
			if (dialog.current?.open) onClose();
		} catch {
			if (dialog.current?.open) {
				setError("saveFailed");
				setPending(null);
				requestAnimationFrame(() => saveButton.current?.focus());
			}
		}
	};

	return createPortal(
		<dialog
			ref={dialog}
			aria-labelledby={title}
			aria-busy={saving || (!saved && !error)}
			className="fixed inset-0 m-auto w-[440px] max-w-[calc(100vw-32px)] overflow-hidden rounded-2xl bg-surface p-0 text-ink shadow-dialog backdrop:bg-ink/6"
			onCancel={(event) => {
				event.preventDefault();
				dismiss();
			}}
			onPointerDown={(event) => {
				if (event.target === event.currentTarget) dismiss();
			}}
		>
			<div className="relative flex max-h-[calc(100dvh-32px)] flex-col px-[22px] pt-5 pb-4">
				<div className="shrink-0">
					<h2 id={title} className="pr-6 text-ui-19 font-bold tracking-[-0.01em] text-ink">
						{t("projectFolders.title")}
					</h2>
					<CloseButton onClick={dismiss} className="absolute top-2 right-2" disabled={saving} />
					<div className="mt-3 flex min-h-10 items-center overflow-hidden rounded-[9px] border border-border bg-surface text-ui-14 text-ink">
						<span className="flex w-10 shrink-0 items-center justify-center self-stretch border-r border-border text-ink-dim">
							<FolderIcon size={15} />
						</span>
						<span className="min-w-0 truncate px-2.5">{name}</span>
					</div>
					<h3 id={folderTitle} className="mt-4 text-ui-13 font-semibold text-ink">
						{t("projectFolders.folders")}
					</h3>
				</div>
				<section
					aria-labelledby={folderTitle}
					className="mt-2 flex min-h-0 flex-col overflow-hidden rounded-xl border border-border"
				>
					<div className="flex shrink-0 items-start gap-2.5 px-3 py-2.5 text-ui-13 text-ink">
						<FolderIcon size={15} className="mt-0.5 shrink-0 text-ink-dim" />
						<span
							ref={primaryPath}
							className="edge-fade max-h-16 min-w-0 flex-1 overflow-y-auto wrap-anywhere whitespace-break-spaces select-text"
						>
							{cwd}
						</span>
						<span className="shrink-0 rounded-md bg-hover px-1.5 py-0.5 text-ui-11 text-ink-dim">
							{t("projectFolders.primary")}
						</span>
					</div>
					<ul
						ref={rows}
						aria-label={t("projectFolders.extra")}
						className="edge-fade max-h-52 min-h-0 overflow-y-auto overscroll-contain empty:hidden"
					>
						{draft.map((folder, index) => (
							<li key={folder} className="hover:bg-hover">
								<div className="fade-rule" />
								<div className="flex items-start gap-2.5 px-3 py-2.5 text-ui-13 text-ink-2">
									<FolderIcon size={15} className="mt-0.5 shrink-0 text-ink-dim" />
									<span className="min-w-0 flex-1 wrap-anywhere whitespace-break-spaces select-text">
										{folder}
									</span>
									<button
										type="button"
										aria-label={t("projectFolders.remove", { path: folder })}
										disabled={disabled}
										className="flex size-5 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-canvas hover:text-ink disabled:opacity-50"
										onClick={() => {
											setDraft(draft.filter((path) => path !== folder));
											setNotice(null);
											requestAnimationFrame(() => {
												const buttons = rows.current?.querySelectorAll("button");
												(buttons?.[index] ?? buttons?.[index - 1] ?? addButton.current)?.focus();
											});
										}}
									>
										<SettingsIcon name="close" />
									</button>
								</div>
							</li>
						))}
					</ul>
					<div className="fade-rule shrink-0" />
					<div className="flex shrink-0 items-center">
						<button
							ref={addButton}
							type="button"
							disabled={disabled || atLimit}
							className="flex min-h-10 min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-left text-ui-13 font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:-outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
							onClick={() => {
								if (saved) void add(saved.primary);
							}}
						>
							<SettingsIcon name="folder" size={15} className="shrink-0" />
							{t("projectFolders.add")}
						</button>
						{atLimit && (
							<span role="status" className="max-w-[60%] px-3 py-2 text-right text-ui-12 text-ink-dim">
								{t("projectFolders.limit", { count: MAX_PROJECT_FOLDERS })}
							</span>
						)}
					</div>
				</section>
				{!saved && !error && (
					<p role="status" className="mt-2 text-ui-12 text-ink-dim">
						{t("projectFolders.loading")}
					</p>
				)}
				{notice && (
					<p role="status" className="mt-2 text-ui-12 text-ink-dim">
						{t(`projectFolders.${notice}`)}
					</p>
				)}
				{error && (
					<div className="mt-2 flex shrink-0 items-center gap-2 rounded-[7px] bg-hover px-2.5 py-2">
						<p role="alert" className="flex-1 text-ui-13 text-err">
							{t(`projectFolders.${error}`)}
						</p>
						{error === "readFailed" && (
							<button
								type="button"
								className="shrink-0 rounded-md px-2 py-1 text-ui-13 font-medium text-ink hover:bg-surface"
								onClick={() => {
									setError(null);
									setReadAttempt(readAttempt + 1);
									cancelButton.current?.focus();
								}}
							>
								{t("projectFolders.retry")}
							</button>
						)}
					</div>
				)}
				<div className="mt-[18px] flex shrink-0 items-center justify-end gap-2">
					<button
						type="button"
						disabled={!!pending}
						className="mr-auto flex h-8 items-center rounded-[9px] bg-err/12 px-3.5 text-ui-13 font-medium text-err transition-colors hover:bg-err/20 disabled:opacity-50"
						onClick={(event) => {
							event.currentTarget.focus();
							onRemoveProject();
						}}
					>
						{t("sidebar.removeProject")}
					</button>
					<button
						ref={cancelButton}
						type="button"
						disabled={saving}
						className="flex h-8 items-center rounded-[9px] px-3.5 text-ui-13 text-ink-dim transition-colors hover:bg-hover hover:text-ink"
						onClick={dismiss}
					>
						{t("common.cancel")}
					</button>
					<button
						ref={saveButton}
						type="button"
						disabled={disabled || !dirty}
						className="flex h-8 items-center rounded-[9px] bg-ink px-3.5 text-ui-13 font-medium text-on-ink transition-colors hover:bg-ink-2 disabled:cursor-not-allowed disabled:opacity-50"
						onClick={() => void save()}
					>
						{t(saving ? "projectFolders.saving" : "common.save")}
					</button>
				</div>
			</div>
		</dialog>,
		document.body,
	);
}

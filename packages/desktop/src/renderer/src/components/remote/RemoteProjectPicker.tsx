import { Fragment, type RefObject, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { errText } from "../../lib/error-text";
import {
	isRemoteProjectReady,
	type RemoteProjectEntry,
	recoveryForEnvironment,
	useRemoteConnectionStore,
} from "../../stores/remote-connection";
import { pushToast } from "../../stores/toasts";
import { ArrowLeftIcon, ChevronRightIcon } from "../icons";
import { SettingsIcon } from "../icons/SettingsIcon";
import { RemoteModal } from "./RemoteModal";

type DirectoryRequest = { path?: string };
type DirectoryResult =
	| { request: DirectoryRequest; listing: Awaited<ReturnType<RemoteProjectEntry["listDirectories"]>> }
	| { request: DirectoryRequest; error: string };

function projectHostState(
	state: ReturnType<typeof useRemoteConnectionStore.getState>,
	entry: RemoteProjectEntry,
) {
	if (!entry.isConnected(state.status)) return "offline";
	if (isRemoteProjectReady(state, entry.environment)) return "ready";
	return recoveryForEnvironment(state, entry.environment)?.state === "failed" ? "failed" : "syncing";
}

export function RemoteProjectPicker({
	entry,
	onClose,
	returnFocusRef,
}: {
	entry: RemoteProjectEntry;
	onClose: () => void;
	returnFocusRef?: RefObject<HTMLElement | null>;
}) {
	const t = useT();
	const hostState = useRemoteConnectionStore((state) => projectHostState(state, entry));
	const ready = hostState === "ready";
	const [request, setRequest] = useState<DirectoryRequest>({});
	const [result, setResult] = useState<DirectoryResult>();
	const [manual, setManual] = useState(false);
	const [input, setInput] = useState("");
	const [working, setWorking] = useState(false);
	const [submitError, setSubmitError] = useState<string>();
	const active = useRef(false);
	const submitting = useRef(false);
	const pathInput = useRef<HTMLInputElement>(null);

	useEffect(() => {
		active.current = true;
		return () => {
			active.current = false;
		};
	}, []);
	useEffect(() => {
		if (!ready) return;
		let active = true;
		void entry.listDirectories(request.path).then(
			(listing) => {
				if (active) setResult({ request, listing });
			},
			(error: unknown) => {
				if (active) setResult({ request, error: errText(error) ?? String(error) });
			},
		);
		return () => {
			active = false;
		};
	}, [entry, ready, request]);
	useEffect(() => {
		if (manual) pathInput.current?.focus();
	}, [manual]);

	const settled = result?.request === request ? result : undefined;
	const listing = settled && "listing" in settled ? settled.listing : undefined;
	const path = listing?.path ?? request.path;
	const parts = path?.split("/").filter(Boolean) ?? [];
	const parent = parts.length ? `/${parts.slice(0, -1).join("/")}` : undefined;
	const selected = manual ? input : listing?.path;
	const move = (path?: string) => {
		setSubmitError(undefined);
		setRequest({ path });
	};
	const close = () => {
		entry.cancelValidation();
		onClose();
	};
	const choose = async () => {
		if (
			submitting.current ||
			!selected ||
			projectHostState(useRemoteConnectionStore.getState(), entry) !== "ready"
		)
			return;
		if (!selected.startsWith("/")) {
			setSubmitError(t("remote.ux.absolutePath"));
			return;
		}
		submitting.current = true;
		setWorking(true);
		setSubmitError(undefined);
		let handedOff = false;
		try {
			const outcome = await entry.submit(selected, {
				selectedDirectory: !manual,
				onTrustHandoff: () => {
					handedOff = true;
					onClose();
				},
			});
			if (
				!handedOff &&
				active.current &&
				projectHostState(useRemoteConnectionStore.getState(), entry) === "ready"
			) {
				if (outcome === "directory-changed") {
					setResult({ request, error: t("remote.directory.changed") });
				} else close();
			}
		} catch (error) {
			const detail = errText(error);
			if (handedOff) pushToast("warning", "remote.directory.addFailed", detail);
			else if (active.current) setSubmitError(detail ?? t("remote.directory.addFailed"));
		} finally {
			submitting.current = false;
			if (active.current) setWorking(false);
		}
	};

	return (
		<RemoteModal
			title={t("remote.directory.title")}
			closeLabel={t("common.close")}
			className="remote-project-picker"
			returnFocusRef={returnFocusRef}
			onClose={close}
			footer={
				<>
					<p className="min-w-0 text-ui-11 text-ink-faint">{t("remote.directory.chooseHint")}</p>
					<div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
						<button type="button" className="remote-button text-ui-12" onClick={close}>
							{t("common.cancel")}
						</button>
						<button
							type="button"
							className="remote-primary text-ui-12"
							disabled={!selected || !ready || working}
							onClick={() => void choose()}
						>
							{working ? t("remote.ux.working") : t("remote.directory.select")}
						</button>
					</div>
				</>
			}
		>
			<p className="truncate text-ui-12 text-ink-faint">
				{entry.alias ?? t("remote.label")} ·{" "}
				{t(
					hostState === "offline"
						? "remote.disconnected"
						: hostState === "failed"
							? "remote.availability.syncFailed"
							: hostState === "syncing"
								? "remote.availability.syncing"
								: "remote.connected",
				)}
			</p>
			<div className="mt-4 flex min-w-0 items-center gap-2">
				{manual ? (
					<input
						ref={pathInput}
						aria-label={t("remote.projectPath")}
						className="h-9 min-w-0 flex-1 rounded-lg border border-border px-2 font-mono text-ui-12 text-ink-2"
						id="remote-project-path"
						value={input}
						disabled={!ready || working}
						placeholder="/home/user/project"
						onChange={(event) => {
							setInput(event.target.value);
							setSubmitError(undefined);
						}}
						onKeyDown={(event) => {
							if (event.key === "Enter" && !event.nativeEvent.isComposing) void choose();
						}}
					/>
				) : (
					<>
						<button
							type="button"
							aria-label={t("remote.directory.parent")}
							className="flex size-9 shrink-0 items-center justify-center rounded-full border border-border text-ink-2 transition-colors hover:bg-hover disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-ink-faint"
							disabled={!parent || !ready || working}
							onClick={() => move(parent)}
						>
							<ArrowLeftIcon />
						</button>
						<nav
							aria-label={t("remote.projectPath")}
							className="flex min-h-9 min-w-0 flex-1 flex-wrap items-center gap-1 rounded-lg border border-border px-2 py-1 font-mono text-ui-12 text-ink-2"
						>
							<button
								type="button"
								className="rounded px-1 hover:bg-hover"
								aria-current={listing?.path === "/" ? "location" : undefined}
								disabled={!ready || working || listing?.path === "/"}
								onClick={() => move("/")}
							>
								/
							</button>
							{parts.map((part, index) => {
								const absolute = `/${parts.slice(0, index + 1).join("/")}`;
								return (
									<Fragment key={absolute}>
										{index > 0 && (
											<span aria-hidden="true" className="text-ink-faint">
												/
											</span>
										)}
										<button
											type="button"
											className="max-w-full overflow-hidden text-ellipsis whitespace-pre rounded px-1 hover:bg-hover"
											aria-current={absolute === listing?.path ? "location" : undefined}
											disabled={!ready || working || absolute === listing?.path}
											onClick={() => move(absolute)}
										>
											{part}
										</button>
									</Fragment>
								);
							})}
						</nav>
					</>
				)}
				<button
					type="button"
					className="remote-button shrink-0 text-ui-12 disabled:opacity-40"
					disabled={!ready || working}
					onClick={() => {
						setSubmitError(undefined);
						setManual(!manual);
					}}
				>
					{t(manual ? "remote.directory.browse" : "remote.directory.enterPath")}
				</button>
			</div>
			{!ready ? (
				<p role="alert" className="mt-3 text-ui-12 text-ink-dim">
					{t(
						hostState === "offline"
							? "remote.directory.disconnected"
							: hostState === "failed"
								? "remote.availability.syncFailedHint"
								: "remote.availability.syncingHint",
					)}
				</p>
			) : manual ? (
				<p className="mt-2 text-ui-12 text-ink-faint">{t("remote.ux.absolutePath")}</p>
			) : (
				<>
					<p className="mt-4 text-ui-11 text-ink-faint">{t("remote.directory.listLabel")}</p>
					<div
						className="mt-2 h-[220px] overflow-y-auto rounded-lg border border-border p-1"
						aria-busy={!settled}
					>
						{!settled ? (
							<p role="status" className="px-3 py-2 text-ui-12 text-ink-dim">
								{t("remote.directory.loading")}
							</p>
						) : "error" in settled ? (
							<div className="px-3 py-2 text-ui-12 text-ink-dim">
								<p role="alert">
									{t("remote.directory.readFailed")} <span className="break-all">{settled.error}</span>
								</p>
								<button
									type="button"
									className="remote-button mt-1"
									onClick={() => move(path)}
									disabled={working}
								>
									{t("remote.ux.retry")}
								</button>
							</div>
						) : (
							<>
								{settled.listing.directories.map((directory) => (
									<button
										key={directory.path}
										type="button"
										className="flex w-full min-w-0 items-center gap-2.5 rounded-md px-3 py-2 text-left text-ui-13 text-ink-2 hover:bg-hover disabled:opacity-40"
										disabled={working}
										onClick={() => move(directory.path)}
									>
										<SettingsIcon name="folder" size={16} className="shrink-0" />
										<span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-pre">
											{directory.name}
										</span>
										<ChevronRightIcon className="shrink-0 text-ink-faint" />
									</button>
								))}
								{settled.listing.truncated ? (
									<p role="status" className="px-3 py-2 text-ui-12 text-ink-dim">
										{t("remote.directory.truncated")}
									</p>
								) : (
									!settled.listing.directories.length && (
										<p className="py-8 text-center text-ui-12 text-ink-faint">
											{t("remote.directory.empty")}
										</p>
									)
								)}
							</>
						)}
					</div>
				</>
			)}
			{ready && submitError && (
				<p role="alert" className="mt-2 break-all text-ui-12 text-err">
					{submitError}
				</p>
			)}
		</RemoteModal>
	);
}

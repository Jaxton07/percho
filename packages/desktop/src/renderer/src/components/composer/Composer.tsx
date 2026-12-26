import type { ComposerDocument, ImageInput } from "@percho/shared";
import {
	environmentEntityRef,
	isActiveSubagent,
	isComposerCommand,
	LOCAL_ENVIRONMENT,
	normalizeComposerDocument,
} from "@percho/shared";
import { type MouseEvent as ReactMouseEvent, useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { environmentSupports } from "../../environment-api";
import { EnvironmentContext } from "../../environment-context";
import { useActiveModelInfo, useSessionReadOnly } from "../../hooks/use-session-state";
import { useT } from "../../i18n";
import { selectActiveCwd } from "../../lib/active-cwd";
import { RegionHost } from "../../plugins/RegionHost";
import { UI_REGIONS } from "../../plugins/slots";
import { isCurrent, prepareDraftImages, sendAfterDraftAttachments } from "../../stores/draft-attachments";
import {
	appendAudio,
	COMPOSER_FOCUS_EVENT,
	draftText,
	EMPTY_DRAFT,
	newSessionDraftKey,
	restoreFailedDraft,
	restoreRejectedDraft,
	useDraftStore,
	withDraftText,
} from "../../stores/drafts";
import { selectAudioModel, useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { ImagePreviewOverlay } from "../chat/ImagePreview";
import { PencilIcon, PlusIcon, StopIcon, TargetIcon } from "../icons";
import { AtMenu } from "./AtMenu";
import { AudioTray, useAudioDrop } from "./AudioTray";
import { ComposerEditor, type ComposerEditorHandle } from "./ComposerEditor";
import { ComposerSendButton, ComposerSurface } from "./ComposerSurface";
import { ContextRing } from "./ContextRing";
import "./composer-editor.css";
import { ImageTray } from "./ImageTray";
import { ModelPicker } from "./ModelPicker";
import { PendingQueue } from "./PendingQueue";
import { PermissionPicker } from "./PermissionPicker";
import { commitFilePaste, fileReferenceParts, planFilePaste } from "./paste-files";
import { QuoteChip } from "./QuoteChip";
import { RecordButton } from "./RecordButton";
import { SendErrorBar } from "./SendErrorBar";
import { SlashMenu } from "./SlashMenu";
import { slashPresentation } from "./slash-label";
import { type NativeFileRef, readTransferItems, resolveTransferPaths } from "./transfer-files";
import { useAtCompletion } from "./use-at-completion";
import { PENDING_LIMIT, useComposerSend } from "./use-composer-send";
import { useSlashMenu } from "./use-slash-menu";

/**
 * 命中这些元素的 mousedown 不接管为「聚焦正文」：它们各有自己的交互或原生行为。
 * `[data-composer-overlay]` = 模型/权限弹层根（弹层就渲染在输入框盒子里，不是 portal）。
 */
const COMPOSER_FOCUS_BLOCKERS =
	"button, a, input, textarea, select, label, [role='menu'], [role='listbox'], [role='dialog'], [contenteditable='true'], [data-composer-overlay]";

/**
 * 底部输入框：自动增高、Enter 发送、生成中变停止；centered 用于空态居中布局。
 * 逻辑域拆在同目录 hooks（use-composer-send / use-slash-menu / use-at-completion），
 * 本组件只做装配与键盘事件的分发组合。
 */
export function Composer({
	centered = false,
	aboveInput,
}: {
	centered?: boolean;
	aboveInput?: React.ReactNode;
}) {
	const t = useT();
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	/** 只读会话（subagent 产物检视）：输入/发送/图片全禁，模型与思考档位选择器置灰 */
	const readOnly = useSessionReadOnly();
	const cwd = useSessionsStore(selectActiveCwd);
	/** 信任决策应答后递增：新会话页的斜杠菜单按新决策（信任与否）重拉命令 */
	const trustVersion = useSessionsStore((s) => s.trustVersion);
	const agentActive = useTranscriptStore((s) => selectTranscript(s, activeSessionId).agentActive);
	// 目标核验或等待期间可能没有正在运行的 Agent 工作轮，仍须允许用户停止目标。
	const goalActive = useTranscriptStore(
		(s) => selectTranscript(s, activeSessionId).goal?.status === "active",
	);
	const subagentsActive = useTranscriptStore(
		(s) =>
			selectTranscript(s, activeSessionId).subagents?.some((run) => isActiveSubagent(run.status)) ?? false,
	);
	/** 图片门控数据源：执行目标环境目录中的生效模型。 */
	const activeModelInfo = useActiveModelInfo();
	/** 当前模型是否支持图片输入；fail-open：模型未知/字段缺省一律按支持，只拦 imageInput === false */
	const imagesSupported = activeModelInfo?.imageInput !== false;
	/** 输入内容（文本/图片/命令胶囊）按会话持久：真实会话用 sessionId、新会话页用固定 key，不丢也不串 */
	const draftConfig = useSessionsStore((s) => s.newSessionDraft);
	const draftKey = activeSessionId ?? newSessionDraftKey(draftConfig?.environment, draftConfig?.cwd);
	const environment = activeSessionId
		? environmentEntityRef(activeSessionId).environment
		: (draftConfig?.environment ?? LOCAL_ENVIRONMENT);

	const draft = useDraftStore((s) => s.bySession[draftKey] ?? EMPTY_DRAFT);
	const failedDraft = useDraftStore((s) => s.failedBySession[draftKey]);
	const { document, extensionPrefillSource, images, slashCommand, quotes } = draft;
	const text = draftText(draft);
	const updateDraft = useDraftStore((s) => s.updateDraft);
	const setText = (updater: string | ((prev: string) => string)) => {
		updateDraft(draftKey, (d) =>
			withDraftText(d, typeof updater === "function" ? updater(draftText(d)) : updater),
		);
	};
	const setImages = (updater: ImageInput[] | ((prev: ImageInput[]) => ImageInput[])) => {
		updateDraft(draftKey, (d) => ({
			...d,
			images: typeof updater === "function" ? updater(d.images) : updater,
		}));
	};
	const setSlashCommand = (command: string | null) => {
		updateDraft(draftKey, (d) => ({ ...d, slashCommand: command }));
	};
	const appendAttachments = useCallback(
		(refs: ReadonlyArray<NativeFileRef>) => {
			if (!refs.length) return;
			updateDraft(draftKey, (d) => ({
				...d,
				document: normalizeComposerDocument({
					version: 1,
					parts: [
						...d.document.parts,
						...fileReferenceParts(refs).flatMap((part) => [{ type: "text" as const, text: " " }, part]),
					],
				}),
			}));
		},
		[draftKey, updateDraft],
	);
	const setQuotes = (updater: string[] | ((prev: string[]) => string[])) => {
		updateDraft(draftKey, (d) => ({
			...d,
			quotes: typeof updater === "function" ? updater(d.quotes) : updater,
		}));
	};
	const [previewImage, setPreviewImage] = useState<ImageInput | null>(null);
	const editorRef = useRef<ComposerEditorHandle>(null);
	const boxRef = useRef<HTMLDivElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);

	const pendingMessages = useTranscriptStore((s) => selectTranscript(s, activeSessionId).pendingMessages);
	/** 逐条操作依赖执行端的新通道；旧远端运行时没有它，就别把会报错的按钮摆出来 */
	const queueActionsSupported = environmentSupports(environment, "queueAction");
	/** 排队区只放排队项；引导项在对话区做气泡（同一份列表，两种呈现） */
	const queuedMessages = pendingMessages.filter((message) => message.kind === "queue");
	/** 压缩进行中：禁发（SDK 拒绝压缩中的 prompt；提前拦截保住草稿，warn 提示代替报错丢文本） */
	const compacting = useTranscriptStore((s) => selectTranscript(s, activeSessionId).compacting);
	/** 旧远端运行时没有逐条操作：有排队内容时只提示一次，不重复打扰 */
	const queueUpgradeNotified = useRef<string | null>(null);
	useEffect(() => {
		if (queueActionsSupported || queuedMessages.length === 0) return;
		const key = activeSessionId ?? draftKey;
		if (queueUpgradeNotified.current === key) return;
		queueUpgradeNotified.current = key;
		pushToast("warning", "toast.queueActionsUnsupported");
	}, [queueActionsSupported, queuedMessages.length, activeSessionId, draftKey]);
	const goalCommand = slashCommand === "goal";
	/** 目标胶囊本身不是可发送的内容，输入正文后才会从停止切回发送。 */
	const hasContent =
		Boolean(draft.audio?.length) ||
		Boolean(text.trim()) ||
		images.length > 0 ||
		(!!slashCommand && !goalCommand) ||
		quotes.length > 0;

	const send = useComposerSend({
		draftKey,
		activeSessionId,
	});
	const {
		sending,
		error,
		setError,
		setAudioError,
		feedback,
		showFeedback,
		ensureSession,
		runSlashCommand,
		handleSend,
	} = send;
	const attachmentGeneration = activeSessionId === null ? draftConfig?.generation : null;
	const audioModel = useSessionsStore(selectAudioModel);
	const audioSupported = environment.kind === "local" && !!audioModel && !readOnly;
	const { dropAudio, preparing, cancelPreparation } = useAudioDrop(
		{ key: draftKey, generation: attachmentGeneration },
		audioSupported,
		appendAttachments,
		setAudioError,
	);
	const [recording, setRecording] = useState(false);
	const sendWhenReady = async () => {
		if (recording) return;
		if (readOnly) return;
		await sendAfterDraftAttachments(
			{ key: draftKey, generation: attachmentGeneration },
			handleSend,
			preparing ? setAudioError : setError,
		);
	};
	const focusEditor = () => editorRef.current?.focus();

	/**
	 * 点盒子空白处也进入输入状态：正文只有一行高，正文与底部图标行之间的留白、图标行右侧
	 * 的大片空隙原先点了没反应，还会把刚拿到的光标弄丢。
	 *
	 * 用 mousedown 而不是 click：焦点与原生聚焦同刻完成，不会先失焦再聚焦闪一下。
	 * preventDefault 是关键 —— 否则 mousedown 的默认行为会把选区/焦点清掉。
	 * 命中交互元素（按钮/输入/菜单/弹层…）一律不插手：那是它们自己的事，
	 * 抢过来会让弹层刚开就被关、滑块拖不动。
	 */
	const handleComposerMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
		const target = event.target;
		if (target instanceof Element && target.closest(COMPOSER_FOCUS_BLOCKERS)) return;
		event.preventDefault();
		editorRef.current?.focus();
	};
	const isStreaming = agentActive || sending;
	const placeholder = readOnly
		? t("composer.placeholderReadOnly")
		: compacting
			? t("composer.placeholderCompacting")
			: isStreaming
				? t("composer.placeholderQueued")
				: t("composer.placeholder");

	const slash = useSlashMenu({
		hasAudio: preparing || !!draft.audio?.length,
		activeSessionId,
		cwd,
		trustVersion,
		text,
		slashCommand,
		setText,
		setSlashCommand,
		editorRef,
		ensureSession,
		runSlashCommand,
		// 斜杠菜单的 skill/模板命令也要等附件预处理（它们同样可能带图）
		handleSend: sendWhenReady,
		showFeedback,
		setError,
	});

	const selectedSlashCommand = slash.slashCommands.find((command) => command.name === slashCommand);
	const slashLabel = selectedSlashCommand ? slashPresentation(selectedSlashCommand, t).label : slashCommand;

	const at = useAtCompletion({
		cwd,
		text,
		draftKey,
		slashOpen: slash.slashOpen,
		editorRef,
	});

	// 外部操作请求继续编辑；引用内容时移到末尾，其他聚焦请求保留原光标位置。
	useEffect(() => {
		const onFocusRequest = (event: Event) => {
			editorRef.current?.focus(
				event instanceof CustomEvent && event.detail?.moveToEnd === true ? "end" : undefined,
			);
		};
		window.addEventListener(COMPOSER_FOCUS_EVENT, onFocusRequest);
		return () => window.removeEventListener(COMPOSER_FOCUS_EVENT, onFocusRequest);
	}, []);

	// 点击输入框容器外部时收起命令/文件面板（文本保留；继续输入时恢复）
	const { setSlashDismissed } = slash;
	const { setAtDismissed } = at;
	useEffect(() => {
		if (!slash.slashOpen && !at.atOpen) return;
		const onPointerDown = (e: PointerEvent) => {
			if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
				setSlashDismissed(true);
				setAtDismissed(true);
			}
		};
		window.addEventListener("pointerdown", onPointerDown);
		return () => window.removeEventListener("pointerdown", onPointerDown);
	}, [slash.slashOpen, at.atOpen, setSlashDismissed, setAtDismissed]);

	/** 文本变化：重置菜单折叠态 + 探测光标前 @ / slash token（驱动两个菜单） */
	const handleTextChange = (next: ComposerDocument, value: string, cursor: number) => {
		slash.setSlashDismissed(false);
		at.setAtDismissed(false);
		updateDraft(draftKey, (d) => ({ ...d, document: next }));
		slash.updateToken(value, cursor);
		at.updateToken(value, cursor);
	};

	/** 光标移动（点击/方向键）：重探 slash token（@ 菜单仅输入驱动，点进去不弹） */
	const handleSelect = (value: string, cursor: number) => {
		slash.updateToken(value, cursor);
	};

	const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
		if (at.handleKeyDown(e)) return;
		if (slash.handleKeyDown(e)) return;
		// 胶囊撤销：Esc（任意文本态，菜单未消费时）；空文本 Backspace/Delete 先 @ 胶囊后 slash 胶囊
		if (slashCommand && e.key === "Escape") {
			slash.restoreSlashPill(e);
			return;
		}
		if (text === "" && (e.key === "Backspace" || e.key === "Delete")) {
			// 胶囊撤销：视觉由近及远（@ 文件 → slash 命令 → 引用）

			if (slashCommand) {
				slash.restoreSlashPill(e);
				return;
			}
			if (quotes.length > 0) {
				e.preventDefault();
				setQuotes((prev) => prev.slice(0, -1));
				return;
			}
		}
		if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
			e.preventDefault();
			void sendWhenReady();
		}
	};

	const handleFiles = useCallback(
		(files: FileList | File[] | null) => {
			if (readOnly || !imagesSupported) return;
			prepareDraftImages({ key: draftKey, generation: attachmentGeneration }, files);
		},
		[readOnly, imagesSupported, draftKey, attachmentGeneration],
	);

	// Electron sandbox 中 File.path 已移除；preload 通过 webUtils 恢复原生路径并送入现有附件管线。
	useEffect(() => {
		if (readOnly) return;
		const containsFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
		const onDragOver = (event: DragEvent) => {
			if (!containsFiles(event)) return;
			event.preventDefault();
			if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
		};
		const onDrop = (event: DragEvent) => {
			if (!containsFiles(event) || !event.dataTransfer) return;
			if (recording) {
				event.preventDefault();
				return;
			}
			event.preventDefault();
			const { files, images } = readTransferItems(event.dataTransfer.items);
			if (environment.kind === "ssh") {
				if (files.some((entry) => !entry.file.type.startsWith("image/")))
					pushToast("warning", "remote.localFileRejected");
				handleFiles(images);
			} else {
				const rest = dropAudio(files);
				if (!rest.length) return;
				const { refs, unreadable } = resolveTransferPaths(rest, getPi().getPathForFile);
				if (unreadable > 0) pushToast("warning", "composer.filePathUnavailable");
				appendAttachments(refs);
			}
		};
		window.addEventListener("dragover", onDragOver);
		window.addEventListener("drop", onDrop);
		return () => {
			window.removeEventListener("dragover", onDragOver);
			window.removeEventListener("drop", onDrop);
		};
	}, [appendAttachments, readOnly, environment.kind, handleFiles, dropAudio, recording]);

	/**
	 * 截图/复制图片后 Ctrl+V 粘贴到输入框；从 Finder 粘贴文件落成带完整路径的文件引用。
	 * 沙箱里 File 只有 name 没有 path，原生路径必须由 preload 的 webUtils 还原（与拖放同一条
	 * readTransferItems 管线），否则输入框里只会留下一个孤立文件名。目录身份取自
	 * FileSystemEntry，全程同步。
	 * 引用插在光标处并替换选区；同一次粘贴里的图片照常加入，远端会话沿用拖放的本地文件限制。
	 */
	const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
		const clipboard = e.clipboardData;
		if (!clipboard) return;
		const plan = planFilePaste({
			items: clipboard.items,
			isRemote: environment.kind === "ssh",
			imagesSupported,
			getPathForFile: getPi().getPathForFile,
		});
		if (!plan.handled) return;
		// 文件/图片由我们接管，别让默认行为把文件名或图片数据塞进文本框
		e.preventDefault();
		// 顶栏右侧 toast 卡（不用内联反馈：该提示不阻塞继续输入，卡片可手动关）
		commitFilePaste(plan, {
			selectionRange: () => editorRef.current?.selectionRange() ?? { start: 0, end: 0 },
			insertReferences: (references, range) => editorRef.current?.insertReferences(references, range),
			addImages: handleFiles,
			toast: (message) => pushToast("warning", message),
		});
	};

	return (
		<div ref={boxRef} className={centered ? "w-full max-w-[800px]" : "shrink-0 px-6 pb-3"}>
			{/* relative：ImageTray 悬浮层（absolute bottom-full）的定位锚，浮在错误条/菜单/输入框整列之上 */}
			<div className={centered ? "relative mx-auto max-w-[800px]" : "relative mx-auto max-w-[760px]"}>
				{failedDraft && (
					<button
						type="button"
						className="mb-2 text-ui-12 text-ink-dim"
						onClick={() => restoreFailedDraft(draftKey)}
					>
						{t("composer.restoreFailedDraft")}
					</button>
				)}
				{error && (
					<SendErrorBar error={error} environment={environment} onRetry={() => void sendWhenReady()} />
				)}
				{feedback && !error && (
					<p
						className={`mb-1.5 text-ui-12 leading-[calc(1_/_0.75)] ${feedback.tone === "warn" ? "text-amber-500" : "text-ink-dim"}`}
					>
						{feedback.message}
					</p>
				)}
				{slash.slashOpen && (
					<SlashMenu
						commands={slash.slashCommands}
						query={slash.slashQuery}
						selectedIndex={slash.slashSelected}
						onSelectedIndexChange={slash.setSlashSelected}
						onPick={(command) => void slash.handleSlashPick(command)}
					/>
				)}
				{at.atOpen && (
					<AtMenu
						files={at.atFiltered}
						selectedIndex={at.atSelected}
						onSelectedIndexChange={at.setAtSelected}
						onPick={at.handleAtPick}
					/>
				)}
				<PendingQueue
					items={queuedMessages}
					onRestore={
						queueActionsSupported ? (item) => void send.handleRestoreItem(item, focusEditor) : undefined
					}
					onDelete={queueActionsSupported ? (item) => void send.handleDeleteItem(item) : undefined}
					// 暂停/停止/压缩中没有可介入的一步：不给「引导」，但保留它的位置
					onSteer={
						queueActionsSupported && agentActive && !compacting
							? (item) => void send.handleSteerItem(item)
							: undefined
					}
				/>
				{/* 来源标注仅随当前草稿正文显示。 */}
				{extensionPrefillSource && (
					<div className="flex items-center gap-1.5 px-1 text-ui-11 text-ink-faint">
						<PencilIcon size={11} />
						{t("interaction.prefillNote", { source: extensionPrefillSource })}
					</div>
				)}
				{!!draft.audio?.length && !audioSupported && (
					<div role="status" className="px-3 text-ui-12 text-ink">
						{t("composer.audioUnsupported")}
					</div>
				)}
				<AudioTray
					audio={draft.audio}
					preparing={preparing}
					cancel={cancelPreparation}
					remove={(i) =>
						updateDraft(draftKey, (d) => ({ ...d, audio: d.audio?.filter((_, index) => index !== i) }))
					}
				/>
				<ImageTray
					images={images}
					onPreview={setPreviewImage}
					onRemove={(index) => setImages((prev) => prev.filter((_, i) => i !== index))}
				/>
				{aboveInput}
				<ComposerSurface onMouseDown={handleComposerMouseDown}>
					{/* 引用胶囊区：独占顶部一行贴边（专为选中引用留的位置，不占正文宽度） */}
					{quotes.length > 0 && (
						<div className="flex flex-wrap items-center gap-1.5 px-3 pt-2">
							{quotes.map((quote) => (
								<QuoteChip
									key={quote}
									quote={quote}
									onRemove={() => setQuotes((prev) => prev.filter((q) => q !== quote))}
								/>
							))}
						</div>
					)}
					{/* 正文行：普通 slash 命令保留参数模式，skill 和文件由编辑器在正文原位置呈现；
					    宿主身份由草稿决定，内容更新不重建编辑器；
					    无引用时文本贴顶（可编辑区向上扩展），引用行临时加一行、不浪费空间 */}
					<div className={`px-4 pb-5.5 ${quotes.length > 0 ? "pt-1.5" : "pt-2"}`}>
						<div
							className={slashCommand ? "relative flex flex-wrap items-start gap-x-1.5 gap-y-1" : "relative"}
						>
							{goalCommand ? (
								<span className="mt-0.5 flex shrink-0 select-none items-center gap-1 rounded-full bg-hover px-2 py-0.5 font-mono text-ui-12 leading-5 text-ink-2">
									<TargetIcon size={13} />
									/goal
								</span>
							) : slashCommand ? (
								<span className="mt-0.5 flex shrink-0 select-none items-center rounded-md bg-surface px-2 py-0.5 font-mono text-ui-12 leading-5 text-ink-2 shadow-pop">
									{slashLabel !== slashCommand && <span className="mr-1.5">{slashLabel}</span>}/{slashCommand}
								</span>
							) : null}

							<ComposerEditor
								key={draftKey}
								ref={editorRef}
								draftKey={draftKey}
								document={document}
								className={slashCommand ? "min-w-[140px] flex-1" : "w-full"}
								placeholder={
									goalCommand ? t("goal.placeholder") : slashCommand ? t("slash.argPlaceholder") : placeholder
								}
								readOnly={readOnly || recording}
								onChange={handleTextChange}
								onKeyDown={handleKeyDown}
								onSelectionChange={handleSelect}
								onPaste={handlePaste}
							/>
						</div>
					</div>
					<div className="flex items-center gap-2 px-3 pb-2">
						<input
							ref={fileInputRef}
							type="file"
							accept="image/*"
							multiple
							className="hidden"
							onChange={(e) => {
								handleFiles(e.target.files);
								e.target.value = "";
							}}
						/>
						<button
							type="button"
							className="-ml-1 flex h-7 w-7 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-hover hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent"
							aria-label={t("composer.addImage")}
							title={!imagesSupported ? t("composer.imageUnsupported") : undefined}
							disabled={recording || readOnly || !imagesSupported}
							onClick={() => fileInputRef.current?.click()}
						>
							<PlusIcon size={18} />
						</button>
						<div className={readOnly ? "pointer-events-none opacity-40" : undefined}>
							<EnvironmentContext.Provider value={environment}>
								<PermissionPicker />
							</EnvironmentContext.Provider>
						</div>
						<div className="flex-1" />
						<ContextRing />
						<RegionHost region={UI_REGIONS.ComposerFooter} />
						<div className={readOnly ? "pointer-events-none opacity-40" : undefined}>
							<ModelPicker />
						</div>
						{audioSupported && (
							<RecordButton
								key={JSON.stringify([
									draftKey,
									attachmentGeneration,
									cwd,
									audioModel.provider,
									audioModel.id,
								])}
								hasDraft={hasContent}
								blocked={
									compacting
										? t("composer.compacting")
										: agentActive && pendingMessages.length >= PENDING_LIMIT
											? t("composer.queueFullTitle")
											: slashCommand || isComposerCommand(text)
												? t("composer.audioCommand")
												: sending || preparing
													? "…"
													: undefined
								}
								feedback={(message) => showFeedback(message, "warn")}
								onBusy={setRecording}
								onClip={(clip, submit) => {
									const withClip = appendAudio(draft, clip);
									if (!isCurrent({ key: draftKey, generation: attachmentGeneration })) {
										restoreRejectedDraft(draftKey, withClip, true);
										return;
									}
									const unchanged = (useDraftStore.getState().bySession[draftKey] ?? EMPTY_DRAFT) === draft;
									updateDraft(draftKey, (d) => appendAudio(d, clip));
									if (submit && unchanged) void sendWhenReady();
								}}
							/>
						)}
						{(isStreaming || subagentsActive || goalActive) && !hasContent ? (
							<button
								type="button"
								className="flex h-8 w-8 items-center justify-center rounded-full bg-ink text-on-ink transition-colors hover:bg-red-600"
								onClick={() => void send.handleStop()}
								aria-label={t("composer.stop")}
							>
								<StopIcon />
							</button>
						) : (
							<ComposerSendButton
								disabled={recording || readOnly || (!hasContent && !preparing) || sending}
								onClick={() => void sendWhenReady()}
								label={t("composer.send")}
							/>
						)}
					</div>
				</ComposerSurface>
			</div>
			{previewImage && <ImagePreviewOverlay image={previewImage} onClose={() => setPreviewImage(null)} />}
		</div>
	);
}

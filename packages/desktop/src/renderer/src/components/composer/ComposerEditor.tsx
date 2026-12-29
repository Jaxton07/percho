import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalExtensionEditorComposer } from "@lexical/react/LexicalExtensionEditorComposer";
import type { ComposerDocument, ComposerPart } from "@percho/shared";
import {
	$createTextNode,
	$getRoot,
	$getSelection,
	$insertNodes,
	$isRangeSelection,
	HISTORY_PUSH_TAG,
	SKIP_DOM_SELECTION_TAG,
} from "lexical";
import {
	type ClipboardEvent,
	forwardRef,
	type KeyboardEvent,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
} from "react";
import { getPi } from "../../api";
import {
	$readComposerRange,
	$readComposerSelection,
	$selectComposerOffset,
	$selectComposerRange,
} from "./editor-document";
import { getComposerEditor, syncComposerDocument } from "./editor-host";
import { $createReferenceNode } from "./ReferenceNode";

export interface ComposerEditorHandle {
	focus: (position?: number | "end") => void;
	replaceText: (
		start: number,
		end: number,
		text: string,
		options?: { keepFocus: boolean; separateWords?: boolean },
	) => void;
	insertReference: (start: number, end: number, reference: Exclude<ComposerPart, { type: "text" }>) => void;
	/** 当前选区（UTF-16 偏移）；粘贴时用它把引用插在光标处并替换选区 */
	selectionRange: () => { start: number; end: number };
	/** 在给定选区（缺省用当前光标/选区）插入引用，一次事务、可撤销 */
	insertReferences: (
		references: Array<Exclude<ComposerPart, { type: "text" }>>,
		range?: { start: number; end: number },
	) => void;
}

interface Props {
	draftKey: string;
	document: ComposerDocument;
	placeholder: string;
	ariaLabel?: string;
	readOnly: boolean;
	className?: string;
	onChange: (document: ComposerDocument, text: string, cursor: number) => void;
	onSelectionChange: (text: string, cursor: number) => void;
	onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
	onPaste: (event: ClipboardEvent<HTMLDivElement>) => void;
}

export const ComposerEditor = forwardRef<ComposerEditorHandle, Props>(function ComposerEditor(props, ref) {
	// draftKey 决定内核身份；文档更新只由明确的同步入口处理，不能因此重建编辑器。
	// biome-ignore lint/correctness/useExhaustiveDependencies: document 不是实例身份
	const entry = useMemo(() => getComposerEditor(props.draftKey, props.document), [props.draftKey]);
	const latest = useRef(props);
	latest.current = props;
	// biome-ignore lint/correctness/useExhaustiveDependencies: editor identity and editability invalidate native menu ownership
	const menuToken = useMemo(() => crypto.randomUUID(), [entry, props.readOnly]);
	const host = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const cancel = () => {
			void getPi()
				.cancelComposerEditMenu({ token: menuToken })
				.catch(() => {});
		};
		const focus = (event: FocusEvent) => {
			if (!host.current?.contains(event.target as Node)) cancel();
		};
		document.addEventListener("focusin", focus);
		return () => {
			document.removeEventListener("focusin", focus);
			cancel();
		};
	}, [menuToken]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: external document replacement invalidates the saved native selection
	useEffect(() => {
		void getPi()
			.cancelComposerEditMenu({ token: menuToken })
			.catch(() => {});
	}, [menuToken, props.document]);
	useImperativeHandle(
		ref,
		() => ({
			replaceText: (start, end, text, options) => {
				entry.editor.update(
					() => {
						$selectComposerRange(start, end);
						const selection = $getSelection();
						if (!$isRangeSelection(selection)) return;
						if (options?.separateWords && start === end) {
							const draft = $readComposerSelection().text;
							const before = /[a-z0-9]$/i.test(draft.slice(0, start)) && /^[a-z0-9]/i.test(text);
							const after = /[a-z0-9]$/i.test(text) && /^[a-z0-9]/i.test(draft.slice(end));
							selection.insertText((before ? " " : "") + text + (after ? " " : ""));
						} else selection.insertText(text);
					},
					// When a command hands focus to another editor, do not reclaim it during reconciliation.
					{
						tag: options?.keepFocus === false ? [HISTORY_PUSH_TAG, SKIP_DOM_SELECTION_TAG] : HISTORY_PUSH_TAG,
					},
				);
			},
			insertReference: (start, end, reference) => {
				entry.editor.update(
					() => {
						$selectComposerRange(start, end);
						$insertNodes([$createReferenceNode(reference), $createTextNode(" ")]);
					},
					{ tag: HISTORY_PUSH_TAG },
				);
				entry.editor.focus();
			},
			selectionRange: () => {
				let range = { start: 0, end: 0 };
				entry.editor.getEditorState().read(() => {
					range = $readComposerRange();
				});
				return range;
			},
			insertReferences: (references, range) => {
				if (references.length === 0) return;
				entry.editor.update(
					() => {
						if (range) $selectComposerRange(range.start, range.end);
						// 粘贴目标就是当前光标/选区；没有选区（例如失去焦点后粘贴）时退到末尾
						else if (!$isRangeSelection($getSelection())) $getRoot().selectEnd();
						$insertNodes(
							references.flatMap((reference) => [$createReferenceNode(reference), $createTextNode(" ")]),
						);
					},
					{ tag: HISTORY_PUSH_TAG },
				);
				entry.editor.focus();
			},
			focus: (position) => {
				entry.editor.update(() => {
					if (position === "end") $getRoot().selectEnd();
					else if (typeof position === "number") $selectComposerOffset(position);
				});
				entry.editor.focus();
			},
		}),
		[entry],
	);
	useEffect(() => {
		entry.editor.setEditable(!props.readOnly);
	}, [entry, props.readOnly]);
	useEffect(() => syncComposerDocument(entry, props.document), [entry, props.document]);
	useEffect(
		() =>
			entry.editor.registerUpdateListener(({ editorState }) => {
				editorState.read(() => {
					const state = $readComposerSelection();
					if (JSON.stringify(state.document) !== JSON.stringify(entry.document)) {
						entry.document = state.document;
						latest.current.onChange(state.document, state.completionText, state.cursor);
					}
					if (!entry.editor.isComposing())
						latest.current.onSelectionChange(state.completionText, state.cursor);
				});
			}),
		[entry],
	);
	return (
		<LexicalExtensionEditorComposer initialEditor={entry.editor}>
			<div ref={host} className={`relative ${props.className ?? ""}`}>
				<ContentEditable
					className="composer-editor w-full min-h-[2lh] max-h-[200px] overflow-y-auto bg-transparent text-ui-14 leading-relaxed outline-none select-text thin-scrollbar"
					aria-label={props.ariaLabel ?? props.placeholder}
					onContextMenu={(event) => {
						void getPi()
							.showComposerEditMenu({ token: menuToken, x: event.clientX, y: event.clientY })
							.catch((error) => console.warn("Editor menu unavailable", error));
					}}
					aria-placeholder={props.placeholder}
					placeholder={
						<span className="pointer-events-none absolute top-0 left-0 text-ui-14 leading-relaxed text-ink-faint">
							{props.placeholder}
						</span>
					}
					onKeyDownCapture={(event) => {
						if (event.nativeEvent.isComposing || entry.editor.isComposing()) return;
						props.onKeyDown(event);
						if (event.defaultPrevented) event.stopPropagation();
					}}
					onPasteCapture={(event) => {
						props.onPaste(event);
						if (event.defaultPrevented) event.stopPropagation();
					}}
				/>
			</div>
		</LexicalExtensionEditorComposer>
	);
});

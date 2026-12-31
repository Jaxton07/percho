import { Fragment, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRightIcon } from "../icons";
import { anchorOfElement, type MenuAnchor, placeMenu, placeSubmenu } from "./place-menu";
import { Tooltip } from "./Tooltip";

interface MenuItemLabel {
	key: string;
	label: string;
	icon?: ReactNode;
	danger?: boolean;
	separatorBefore?: boolean;
	disabled?: boolean;
	tooltip?: string;
}

export type ContextMenuItem = MenuItemLabel & { onSelect: () => void; submenu?: never };
export type ContextMenuEntry =
	| ContextMenuItem
	| (MenuItemLabel & { submenu: ContextMenuItem[]; onSelect?: never });

const SURFACE = "no-drag fixed z-50 rounded-xl border border-border bg-surface p-1 shadow-pop";
const CONTENT_WIDTH = "w-max min-w-44 max-w-[calc(100vw-12px)]";
const SUBMENU_CLOSE_DELAY_MS = 140;

function menuButtons(menu: HTMLElement): HTMLElement[] {
	return [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')].filter(
		(button) => button.closest('[role="menu"]') === menu,
	);
}

/**
 * 通用右键菜单（会话胶囊 / 轮末文件行 / 左侧栏会话行共用）：portal 到 body，避免被外层裁剪。
 * 主菜单锚在触发元素下沿，子菜单贴在主菜单侧面且与触发项对齐；位置由 place-menu 约束在视口内。
 * 点击外部、滚动、窗口大小改变或选中操作时关闭。Esc 先关闭子菜单，再关闭主菜单。
 */
export function ContextMenu({
	anchor,
	items,
	onClose,
	keyboard = false,
	fitContent = false,
	portalRoot = document.body,
	focusFallback,
}: {
	anchor: MenuAnchor;
	items: ContextMenuEntry[];
	onClose: () => void;
	keyboard?: boolean;
	fitContent?: boolean;
	/** Native modal dialogs sit above portals mounted to body. */
	portalRoot?: HTMLElement;
	focusFallback?: () => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const previousRef = useRef(document.activeElement as HTMLElement | null);
	const focused = useRef(false);
	const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
	const childRef = useRef<HTMLDivElement>(null);
	const focusChild = useRef(false);
	const closeTimer = useRef<number | undefined>(undefined);
	const submenuId = useId();
	const [openSubmenu, setOpenSubmenu] = useState<{ key: string; trigger: HTMLButtonElement } | null>(null);
	const [submenuPos, setSubmenuPos] = useState<{ x: number; y: number } | null>(null);
	const branch = items.find((item) => item.key === openSubmenu?.key);

	// 先渲染再测量真实尺寸，测量前整层不可见防抖动。
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const { width, height } = el.getBoundingClientRect();
		setPos(placeMenu(anchor, { width, height }, { width: window.innerWidth, height: window.innerHeight }));
	}, [anchor]);

	useLayoutEffect(() => {
		if (!keyboard || !pos || focused.current || !ref.current) return;
		const first = menuButtons(ref.current)[0];
		if (first) {
			first.focus({ preventScroll: true });
			focused.current = true;
		}
	}, [keyboard, pos]);

	useLayoutEffect(() => {
		const child = childRef.current;
		const root = ref.current;
		if (!child || !root || !openSubmenu || !pos) return;
		const { width, height } = child.getBoundingClientRect();
		setSubmenuPos(
			placeSubmenu(
				anchorOfElement(root),
				anchorOfElement(openSubmenu.trigger),
				{ width, height },
				{
					width: window.innerWidth,
					height: window.innerHeight,
				},
			),
		);
	}, [openSubmenu, pos]);

	useLayoutEffect(() => {
		if (!submenuPos || !focusChild.current || !childRef.current) return;
		focusChild.current = false;
		menuButtons(childRef.current)[0]?.focus({ preventScroll: true });
	}, [submenuPos]);

	useEffect(() => () => window.clearTimeout(closeTimer.current), []);

	useEffect(() => {
		const previous = previousRef.current;
		const onPointerDown = (e: PointerEvent) => {
			if (ref.current?.contains(e.target as Node)) return;
			onClose();
		};
		const onKeyDown = (e: KeyboardEvent) => {
			const root = ref.current;
			const child = childRef.current;
			if (!root) return;
			const menus = document.querySelectorAll('[role="menu"]');
			const top = menus[menus.length - 1];
			if (top !== (child ?? root)) return;
			const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
			const topDialog = dialogs[dialogs.length - 1];
			if (keyboard && topDialog && !topDialog.contains(previous)) return;
			const active = document.activeElement as HTMLElement | null;
			const pane = child?.contains(active) ? child : root;

			if (child && (e.key === "Escape" || (keyboard && e.key === "ArrowLeft" && pane === child))) {
				e.preventDefault();
				e.stopImmediatePropagation();
				window.clearTimeout(closeTimer.current);
				focusChild.current = false;
				setOpenSubmenu(null);
				openSubmenu?.trigger.focus({ preventScroll: true });
				return;
			}
			if (e.key === "Escape") {
				if (keyboard) {
					e.preventDefault();
					e.stopImmediatePropagation();
					if (previous?.isConnected) previous.focus();
					else focusFallback?.();
				}
				onClose();
			} else if (keyboard && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Tab")) {
				const buttons = menuButtons(pane);
				if (!buttons.length) return;
				e.preventDefault();
				e.stopPropagation();
				const index = active ? buttons.indexOf(active) : -1;
				const backwards = e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey);
				const next =
					buttons[
						index < 0
							? backwards
								? buttons.length - 1
								: 0
							: (index + (backwards ? -1 : 1) + buttons.length) % buttons.length
					];
				window.clearTimeout(closeTimer.current);
				if (pane === root && openSubmenu && next !== openSubmenu.trigger) setOpenSubmenu(null);
				next?.focus();
			}
		};
		// pointerdown 用捕获阶段：点其他胶囊要「切会话 + 关菜单」同时发生，不等冒泡。
		window.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("keydown", onKeyDown, keyboard);
		window.addEventListener("resize", onClose);
		window.addEventListener("scroll", onClose, true);
		return () => {
			window.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("keydown", onKeyDown, keyboard);
			window.removeEventListener("resize", onClose);
			window.removeEventListener("scroll", onClose, true);
		};
	}, [onClose, keyboard, focusFallback, openSubmenu]);

	const showSubmenu = (key: string, trigger: HTMLButtonElement, moveFocus = false) => {
		window.clearTimeout(closeTimer.current);
		if (openSubmenu?.key === key) {
			if (moveFocus && childRef.current) menuButtons(childRef.current)[0]?.focus({ preventScroll: true });
			return;
		}
		focusChild.current = moveFocus;
		setSubmenuPos(null);
		setOpenSubmenu({ key, trigger });
	};

	const renderRow = (item: ContextMenuEntry, inSubmenu: boolean) => {
		const expanded = !inSubmenu && item.key === openSubmenu?.key;
		const button = (
			<button
				type="button"
				role="menuitem"
				disabled={item.disabled}
				aria-haspopup={item.submenu ? "menu" : undefined}
				aria-expanded={item.submenu ? expanded : undefined}
				aria-controls={expanded ? submenuId : undefined}
				className={`group/item flex h-[30px] w-full items-center gap-[10px] rounded-[7px] px-2 text-left text-ui-13 transition-colors hover:bg-hover ${
					item.danger ? "text-red-600" : "text-ink-2 hover:text-ink"
				} ${expanded ? "bg-hover text-ink" : ""}`}
				onPointerEnter={(e) => {
					if (inSubmenu || e.pointerType === "touch") return;
					window.clearTimeout(closeTimer.current);
					if (item.submenu && !item.disabled) showSubmenu(item.key, e.currentTarget);
					else if (openSubmenu) {
						// Allow a diagonal pointer movement into the submenu across a neighboring row.
						closeTimer.current = window.setTimeout(() => {
							if (childRef.current?.contains(document.activeElement))
								openSubmenu.trigger.focus({ preventScroll: true });
							setOpenSubmenu(null);
						}, SUBMENU_CLOSE_DELAY_MS);
					}
				}}
				onKeyDown={(e) => {
					if (!keyboard || !item.submenu || e.key !== "ArrowRight") return;
					e.preventDefault();
					e.stopPropagation();
					showSubmenu(item.key, e.currentTarget, true);
				}}
				onClick={(e) => {
					if (item.submenu) {
						showSubmenu(item.key, e.currentTarget, keyboard && e.detail === 0);
						return;
					}
					if (keyboard) {
						const previous = previousRef.current;
						if (previous?.isConnected && !previous.matches(":disabled") && !previous.closest("[inert]")) {
							previous.focus({ preventScroll: true });
						} else focusFallback?.();
					}
					item.onSelect();
					onClose();
				}}
			>
				{item.icon !== undefined && (
					<span
						className={`flex shrink-0 transition-colors ${
							item.danger ? "text-red-600" : "text-ink-dim group-hover/item:text-ink"
						}`}
					>
						{item.icon}
					</span>
				)}
				<span className="truncate">{item.label}</span>
				{item.submenu && <ChevronRightIcon size={13} className="ml-auto shrink-0 text-ink-dim" />}
			</button>
		);
		return (
			<Fragment key={item.key}>
				{item.separatorBefore && <div className="fade-rule mx-1.5 my-1" />}
				{item.tooltip ? (
					<Tooltip label={item.tooltip} align="start" multiline className="w-full">
						{button}
					</Tooltip>
				) : (
					button
				)}
			</Fragment>
		);
	};

	return createPortal(
		<div
			ref={ref}
			role="menu"
			className={`${SURFACE} ${fitContent ? CONTENT_WIDTH : "w-44"}`}
			style={{ left: pos?.x ?? 0, top: pos?.y ?? 0, visibility: pos ? "visible" : "hidden" }}
		>
			{items.map((item) => renderRow(item, false))}
			{branch?.submenu && (
				<div
					ref={childRef}
					id={submenuId}
					role="menu"
					aria-label={branch.label}
					onPointerEnter={() => window.clearTimeout(closeTimer.current)}
					className={`${SURFACE} ${CONTENT_WIDTH}`}
					style={{
						left: submenuPos?.x ?? 0,
						top: submenuPos?.y ?? 0,
						visibility: submenuPos ? "visible" : "hidden",
					}}
				>
					{branch.submenu.map((item) => renderRow(item, true))}
				</div>
			)}
		</div>,
		portalRoot,
	);
}

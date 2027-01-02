import { CoffeeIcon, ComposeIcon, FolderIcon, FolderOpenIcon, MoreIcon, PinIcon } from "@icons";
import type { EnvironmentRef } from "@percho/shared";
import { useRef, useState } from "react";
import { useT } from "../../i18n";
import { RemoteEnvironmentIndicator } from "../remote/RemoteEnvironmentIndicator";
import { ContextMenu } from "../ui/ContextMenu";
import { anchorOfElement, type MenuAnchor } from "../ui/place-menu";
import { projectMenuItems } from "./ProjectMenu";
import type { SidebarSessionPaging } from "./SidebarSessionList";

/**
 * 分组行（日常 / 每个项目共用）。
 * **图标表达状态（v7）**：项目 = 折叠 `FolderIcon` ↔ 展开 `FolderOpenIcon`（同源同风格，不再变 chevron → 不跳变）；
 * 日常 = 恒 `CoffeeIcon`（状态不由图标表达）。行末操作对齐 Codex：项目行 hover 出 «⋯» + 新会话，
 * 日常行 hover 只出新会话；按钮同时支持 focus-visible，不能成为纯鼠标入口。
 *
 * 行末按钮是行的**兄弟节点**（绝对定位浮在行右端）而不是嵌套 button——避免 button 套 button；
 * 菜单锚点用**指针点**（同 SessionRow 右键菜单），不然 placeMenu 会把按钮高度再算一遍、菜单掉到行下方左侧。
 * 移除操作交给项目区域确认，仅隐藏导航，不删除会话。
 *
 * 图标槽：folder/folder-open/咖啡/图钉/箭头都装在 **16×16 固定容器**里居中
 * （v6 定稿）：图标自身宽度不同曾把标题顶得左右跳，现在文字 x 恒定；会话行缩进 6+16+8=30 也不变。
 * 字号：项目名/日常名 14px/500（行高 34），见画板 E 的 v6 表。
 */
export function ProjectRow({
	label,
	cwd,
	environment,
	directoryStatus,
	kind,
	expanded,
	pinned = false,
	onToggle,
	onNewSession,
	onTogglePin,
	onEdit,
	onRemove,
}: {
	label: string;
	cwd?: string;
	environment?: EnvironmentRef;
	directoryStatus?: SidebarSessionPaging;
	kind: "daily" | "project";
	expanded: boolean;
	pinned?: boolean;
	totalSessions?: number;
	onToggle: () => void;
	/** 在该分组 cwd 下打开全局唯一 draft；日常与项目都有 */
	onNewSession: () => void;
	/** 给了才渲染 «⋯»（项目行用于置顶/移除；日常没有项目管理菜单） */
	onTogglePin?: () => void;
	onEdit?: (trigger: HTMLButtonElement) => void;
	/** 给了才在 «⋯» 里出「移除项目」（日常不可移除） */
	onRemove?: () => void;
}) {
	const t = useT();
	const [menu, setMenu] = useState<{ anchor: MenuAnchor; keyboard: boolean } | null>(null);
	const moreButton = useRef<HTMLButtonElement>(null);
	const togglePin = onTogglePin;
	const remove = onRemove;
	const icon =
		kind === "daily" ? (
			<CoffeeIcon size={16} />
		) : expanded ? (
			<FolderOpenIcon size={16} />
		) : (
			<FolderIcon size={16} />
		);
	const remote = environment?.kind === "ssh";
	return (
		<div className="group/row relative flex items-center rounded-[7px] hover:bg-hover">
			<button
				type="button"
				aria-expanded={expanded}
				title={label}
				className={`flex h-[34px] items-center gap-2 rounded-[7px] px-1.5 text-ui-14 text-ink-2 group-hover/row:bg-hover group-hover/row:text-ink ${remote ? "min-w-0 flex-1 pr-1" : "w-full pr-12"} ${
					expanded ? "text-ink" : ""
				}`}
				onClick={onToggle}
			>
				<span className="grid h-4 w-4 shrink-0 place-items-center" aria-hidden="true">
					{icon}
				</span>
				<span className="min-w-0 flex-1 truncate text-left font-medium">{label}</span>
				{pinned && (
					<span className="grid h-4 w-4 shrink-0 place-items-center text-ink-faint" aria-hidden="true">
						<PinIcon size={12} />
					</span>
				)}
			</button>
			{remote && (
				<span className="mr-12 inline-flex shrink-0">
					<RemoteEnvironmentIndicator
						environment={environment}
						directory={directoryStatus}
						projectLabel={label}
					/>
				</span>
			)}
			<div className="pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
				{togglePin && (
					<button
						type="button"
						ref={moreButton}
						aria-label={t("sidebar.more")}
						aria-haspopup="menu"
						aria-expanded={!!menu}
						className="flex h-5 w-5 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink focus-visible:text-ink"
						onClick={(e) => {
							// 锚在**指针点**：菜单落在点击处右下方（placeMenu 会在贴右缘时自动左翻）
							const keyboard = e.detail === 0;
							const anchor = keyboard
								? anchorOfElement(e.currentTarget)
								: { left: e.clientX, top: e.clientY, width: 0, height: 0 };
							setMenu({ anchor, keyboard });
						}}
					>
						<MoreIcon size={14} />
					</button>
				)}
				<button
					type="button"
					aria-label={t("sidebar.newSessionInProject", { name: label })}
					className="flex h-5 w-5 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink focus-visible:text-ink"
					onClick={onNewSession}
				>
					<ComposeIcon size={14} />
				</button>
			</div>
			{menu && togglePin && (
				<ContextMenu
					anchor={menu.anchor}
					keyboard={menu.keyboard}
					items={projectMenuItems(t, {
						cwd: kind === "project" ? cwd : undefined,
						pinned,
						onTogglePin: togglePin,
						onEdit:
							onEdit &&
							(() => {
								if (moreButton.current) onEdit(moreButton.current);
							}),
						onRemove: remove,
					})}
					onClose={() => setMenu(null)}
				/>
			)}
		</div>
	);
}

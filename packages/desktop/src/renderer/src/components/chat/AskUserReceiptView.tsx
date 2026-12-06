import type { AskUserReceipt } from "@percho/shared";
import { useT } from "../../i18n";
import { HelpIcon } from "../icons";
import { Tooltip } from "../ui/Tooltip";

/**
 * 聊天记录里的问答回执：放在工具组下方（折叠之外，与图表卡同位），不是用户消息。
 * 两列「短标签 / 答案」；悬停短标签显示完整问题。用户关闭时只留一行说明。
 */
export function AskUserReceiptView({ receipt }: { receipt: AskUserReceipt }) {
	const t = useT();
	if ("dismissed" in receipt)
		return (
			<div className="flex items-center gap-1.5 text-ui-12 text-ink-faint">
				<HelpIcon size={12} />
				<span>{t("message.askUser.dismissed")}</span>
			</div>
		);
	return (
		<div className="flex flex-col gap-1.5">
			<div className="flex items-center gap-1.5 text-ui-12 text-ink-faint">
				<HelpIcon size={12} />
				<span>{t("message.askUser.answered", { count: receipt.rows.length })}</span>
			</div>
			<div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 pl-[18px] text-ui-13 leading-relaxed">
				{receipt.rows.map((row, i) => {
					const skipped = row.selected.length === 0 && !row.custom;
					const parts = [...row.selected, ...(row.custom ? [`“${row.custom}”`] : [])];
					return (
						// biome-ignore lint/suspicious/noArrayIndexKey: 回执行无稳定 id，顺序即题号
						<div key={i} className="contents">
							<Tooltip label={row.question} align="start" multiline>
								<span className="text-ink-faint">{row.header}</span>
							</Tooltip>
							<span className={`break-words select-text ${skipped ? "text-ink-faint" : "text-ink-2"}`}>
								{skipped ? t("message.askUser.skipped") : parts.join(t("message.askUser.separator"))}
							</span>
						</div>
					);
				})}
			</div>
		</div>
	);
}

import type { UiErrorSeverity } from "@percho/shared";
import { type ReactNode, useState } from "react";
import { useT } from "../../i18n";
import { ChevronRightIcon, CopyIcon, ErrorCircleIcon } from "../icons";

/** 纯展示与复制；恢复操作由来源提供。 */
export function ErrorCard({
	title,
	severity,
	detail,
	hint,
	meta,
	actions,
	headerAction,
	copy = true,
}: {
	title: ReactNode;
	severity: UiErrorSeverity;
	detail?: string;
	hint?: ReactNode;
	meta?: ReactNode;
	actions?: ReactNode;
	headerAction?: ReactNode;
	copy?: boolean;
}) {
	const t = useT();
	const [copied, setCopied] = useState(false);
	const severityClass = severity === "warning" ? "text-warn" : severity === "info" ? "text-info" : "text-err";
	const copyDetail = async () => {
		if (!detail) return;
		try {
			await navigator.clipboard.writeText(detail);
			setCopied(true);
			setTimeout(() => setCopied(false), 1800);
		} catch {
			// 剪贴板不可用时仍可手动选择详情。
		}
	};
	const card = (
		<details className={`error-note drawer-details${headerAction ? " error-note-with-action" : ""}`}>
			<summary>
				{headerAction && (
					<span className="error-note-chev">
						<ChevronRightIcon />
					</span>
				)}
				<span className={`error-note-sev ${severityClass}`}>
					<ErrorCircleIcon />
				</span>
				<span className="error-note-title truncate">{title}</span>
				{meta && <span className="error-note-meta">{meta}</span>}
				{!headerAction && (
					<span className="error-note-chev">
						<ChevronRightIcon />
					</span>
				)}
			</summary>
			<div className="error-note-body">
				{detail && <pre className="error-note-detail">{detail}</pre>}
				{hint && <p className="error-note-hint">{hint}</p>}
				<div className="error-note-actions">
					{actions}
					{copy && detail && (
						<button type="button" className="error-note-act" onClick={() => void copyDetail()}>
							<CopyIcon />
							{t("error.action.copyDetail")}
						</button>
					)}
					{detail && <span className={`error-note-copied${copied ? " on" : ""}`}>{t("error.copied")}</span>}
				</div>
			</div>
		</details>
	);
	return headerAction ? (
		<div className="error-note-wrapper">
			{card}
			{headerAction}
		</div>
	) : (
		card
	);
}

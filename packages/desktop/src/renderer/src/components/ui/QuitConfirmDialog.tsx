import { useEffect, useRef } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useAppQuitStore } from "../../stores/app-quit";
import { ConfirmDialog } from "./ConfirmDialog";

/** Windows 真正退出前的确认；普通收起窗口不触发。 */
export function QuitConfirmDialog() {
	const t = useT();
	const requestId = useAppQuitStore((s) => s.requestId);
	const acknowledged = useRef<string | null>(null);

	// 上屏回执：main 侧在发出 quit-requested 后等这个回执（超时 = 渲染进程卡死，直接放行退出）。
	// 放在本节里（而非事件订阅处）是因为 useEffect 跑在提交之后——DOM 真存在了才算数
	useEffect(() => {
		if (requestId && acknowledged.current !== requestId) {
			acknowledged.current = requestId;
			void getPi().quitDialogShown({ requestId });
		}
	}, [requestId]);

	if (!requestId) return null;
	return (
		<ConfirmDialog
			title={t("quitConfirm.title")}
			description={t("quitConfirm.desc")}
			confirmLabel={t("quitConfirm.confirm")}
			cancelLabel={t("common.cancel")}
			autoFocusConfirm
			onConfirm={() => {
				void getPi().confirmQuit({ requestId });
			}}
			onCancel={() => {
				void getPi().cancelQuit({ requestId });
				useAppQuitStore.setState((state) => (state.requestId === requestId ? { requestId: null } : state));
			}}
		/>
	);
}

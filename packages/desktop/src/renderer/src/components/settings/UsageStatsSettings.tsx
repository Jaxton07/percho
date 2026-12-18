import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/** 匿名使用统计开关：读取主进程保存的状态，切换时乐观更新，失败回退 */
export function UsageStatsSettings() {
	const t = useT();
	const [enabled, setEnabled] = useState<boolean | null>(null);
	useEffect(() => {
		void getPi().getUsageStatsEnabled().then(setEnabled);
	}, []);
	const change = async (next: boolean) => {
		setEnabled(next);
		try {
			await getPi().setUsageStatsEnabled({ enabled: next });
		} catch {
			setEnabled(!next);
		}
	};
	return (
		<SettingsSwitchRow
			title={t("settings.usageStats")}
			hint={t("settings.usageStatsHint")}
			checked={enabled === true}
			disabled={enabled === null}
			onCheckedChange={(next) => void change(next)}
		/>
	);
}

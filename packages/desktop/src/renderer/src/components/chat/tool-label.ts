import { displayName as localizedToolName } from "../../../../chat-presentation/labels";
import { type Translate, translate, useI18nStore } from "../../i18n";

export { audioSummary, toolCardLabel } from "../../../../chat-presentation/labels";

/** 插件 host API 的单参数调用跟随当前语言；组件传 useT() 保证语言切换时重渲染。 */
export function displayName(name: string, t?: Translate): string {
	return localizedToolName(
		name,
		t ?? ((key, params) => translate(useI18nStore.getState().language, key, params)),
	);
}

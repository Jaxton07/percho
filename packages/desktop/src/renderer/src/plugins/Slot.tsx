import type { ComponentType } from "react";
import { PluginBoundary } from "./PluginBoundary";
import { useUiPluginRegistry } from "./registry";
import type { SlotName, SlotPropsMap } from "./slots";

/**
 * 命名槽位挂载点：有激活 override 时渲染插件组件（外包错误边界），否则渲染 fallback。
 * 边界 key 带 loadNonce：热重载（remove+apply 被 React 批处理，边界实例不卸载重建）时
 * 换新边界实例，errored 状态自然归零（review 修项 B）。
 */
export function Slot<N extends SlotName>({
	name,
	props,
	fallback: Fallback,
}: {
	name: N;
	props: SlotPropsMap[N];
	fallback: ComponentType<SlotPropsMap[N]>;
}) {
	// overrides[name] 本身是稳定引用（map 项不重建），selector 直接取，勿 ?? 默认值造新引用
	const override = useUiPluginRegistry((s) => s.overrides[name]);
	const nonce = useUiPluginRegistry((s) => (override ? s.loadNonces[override.pluginName] : 0));
	if (override) {
		const PluginComponent = override.component as ComponentType<SlotPropsMap[N]>;
		return (
			<PluginBoundary
				key={`${override.pluginName}:${nonce}`}
				pluginName={override.pluginName}
				label={name}
				fallback={<Fallback {...props} />}
			>
				<PluginComponent {...props} />
			</PluginBoundary>
		);
	}
	return <Fallback {...props} />;
}

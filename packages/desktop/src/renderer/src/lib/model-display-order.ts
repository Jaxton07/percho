import type { ModelPrefs } from "@percho/shared";

type DisplayOrders = ModelPrefs["modelDisplayOrder"];

export function providerDisplayOrder(orders: DisplayOrders, provider: string): string[] | undefined {
	return orders && Object.hasOwn(orders, provider) ? orders[provider] : undefined;
}

/** 已保存的 ID 排在前面，目录里新增的模型按原顺序排在后面。 */
export function inModelDisplayOrder<T>(
	items: T[],
	order: readonly string[] | undefined,
	id: (item: T) => string,
): T[] {
	if (!order?.length) return items;
	const ranks = new Map(order.map((modelId, index) => [modelId, index]));
	return [...items].sort((a, b) => (ranks.get(id(a)) ?? order.length) - (ranks.get(id(b)) ?? order.length));
}

/** 服务商分组展示顺序：已保存的服务商排在前面，未列出的按原顺序排在后面。 */
export function providersInDisplayOrder<T>(
	providers: T[],
	order: readonly string[] | undefined,
	id: (provider: T) => string,
): T[] {
	if (!order?.length) return providers;
	const ranks = new Map(order.map((providerId, index) => [providerId, index]));
	return [...providers].sort(
		(a, b) => (ranks.get(id(a)) ?? order.length) - (ranks.get(id(b)) ?? order.length),
	);
}

/** 选择器应用各服务商内的顺序与服务商分组顺序；未提供分组顺序时保留原分组顺序。 */
export function modelsInDisplayOrder<T extends { provider: string; id: string }>(
	models: T[],
	orders: DisplayOrders,
	providerOrder?: readonly string[],
): T[] {
	if ((!orders || Object.keys(orders).length === 0) && !providerOrder?.length) return models;
	const groups = new Map<string, T[]>();
	for (const model of models) {
		const group = groups.get(model.provider);
		if (group) group.push(model);
		else groups.set(model.provider, [model]);
	}
	return providersInDisplayOrder([...groups], providerOrder, ([provider]) => provider).flatMap(
		([provider, group]) =>
			inModelDisplayOrder(group, providerDisplayOrder(orders, provider), (model) => model.id),
	);
}

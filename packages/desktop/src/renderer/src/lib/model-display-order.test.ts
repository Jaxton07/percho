import type { AvailableModel } from "@percho/shared";
import { describe, expect, it } from "vitest";
import {
	inModelDisplayOrder,
	modelsInDisplayOrder,
	providerDisplayOrder,
	providersInDisplayOrder,
} from "./model-display-order";

function model(provider: string, id: string): AvailableModel {
	return { provider, providerName: provider, id, label: id, authed: true };
}

describe("model display order helpers", () => {
	it("inModelDisplayOrder: 已保存的 ID 排在前面，未列出的按原顺序排在后面", () => {
		const items = ["a", "b", "c", "d"].map((id) => ({ id }));
		const ordered = inModelDisplayOrder(items, ["c", "missing", "a"], (item) => item.id);
		expect(ordered.map((item) => item.id)).toEqual(["c", "a", "b", "d"]);
		expect(items.map((item) => item.id)).toEqual(["a", "b", "c", "d"]);
		expect(inModelDisplayOrder(items, undefined, (item) => item.id)).toBe(items);
		expect(inModelDisplayOrder(items, [], (item) => item.id)).toBe(items);
	});

	it("providerDisplayOrder: 只取当前 provider 自己的模型顺序，不串源", () => {
		const orders = { p1: ["b", "a"], p2: ["c"] };
		expect(providerDisplayOrder(orders, "p1")).toEqual(["b", "a"]);
		expect(providerDisplayOrder(orders, "missing")).toBeUndefined();
		expect(providerDisplayOrder(undefined, "p1")).toBeUndefined();
		expect(providerDisplayOrder({ p1: ["b"] }, "toString")).toBeUndefined();
	});

	it("providersInDisplayOrder: 已保存的服务商排在前面，未列出的保持原顺序", () => {
		const providers = ["p2", "p1", "p3", "p4"];
		expect(providersInDisplayOrder(providers, ["p3", "missing", "p2"], (id) => id)).toEqual([
			"p3",
			"p2",
			"p1",
			"p4",
		]);
		expect(providersInDisplayOrder(providers, undefined, (id) => id)).toBe(providers);
		expect(providersInDisplayOrder(providers, [], (id) => id)).toBe(providers);
	});

	it("modelsInDisplayOrder: 同时应用服务商顺序与组内模型顺序，未列出的服务商排后", () => {
		const models = [model("p2", "b"), model("p1", "x"), model("p3", "z"), model("p1", "a"), model("p2", "a")];
		const ordered = modelsInDisplayOrder(models, { p1: ["x", "a"], p2: ["a", "b"] }, ["p3", "p1"]);
		expect(ordered.map((item) => `${item.provider}/${item.id}`)).toEqual([
			"p3/z",
			"p1/x",
			"p1/a",
			"p2/a",
			"p2/b",
		]);
		expect(models.map((item) => `${item.provider}/${item.id}`)).toEqual([
			"p2/b",
			"p1/x",
			"p3/z",
			"p1/a",
			"p2/a",
		]);
	});

	it("modelsInDisplayOrder: 只有服务商顺序也生效；都缺省时原样返回", () => {
		const models = [model("p2", "b"), model("p1", "a"), model("p3", "c")];
		expect(modelsInDisplayOrder(models, undefined, ["p3"]).map((item) => item.provider)).toEqual([
			"p3",
			"p2",
			"p1",
		]);
		expect(modelsInDisplayOrder(models, undefined)).toBe(models);
		expect(modelsInDisplayOrder(models, {}, [])).toBe(models);
	});
});

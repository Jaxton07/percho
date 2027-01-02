import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ModelPrefsService } from "../src/settings/model-prefs";

async function makeService() {
	const dir = await mkdtemp(join(tmpdir(), "percho-model-prefs-pinned-"));
	const path = join(dir, "model-prefs.json");
	return { path, service: new ModelPrefsService(path) };
}

describe("ModelPrefsService pinnedModels / providerDisplayOrder", () => {
	it("按数组顺序持久化，trim/去重，空数组删除且不落盘，返回副本隔离 cache", async () => {
		const { path, service } = await makeService();
		expect(await service.getPrefs()).toEqual({ hiddenModels: {}, subagentModels: {} });
		await service.setPinnedModels([" b/m1 ", "a/m2", "b/m1", ""]);
		await service.setProviderDisplayOrder([" beta ", "alpha", "beta"]);
		const prefs = await service.getPrefs();
		expect(prefs).toEqual({
			hiddenModels: {},
			subagentModels: {},
			pinnedModels: ["b/m1", "a/m2"],
			providerDisplayOrder: ["beta", "alpha"],
		});
		prefs.pinnedModels?.push("polluted/m");
		prefs.providerDisplayOrder?.reverse();
		expect((await service.getPrefs()).pinnedModels).toEqual(["b/m1", "a/m2"]);
		expect((await service.getPrefs()).providerDisplayOrder).toEqual(["beta", "alpha"]);

		const restarted = new ModelPrefsService(path);
		expect((await restarted.getPrefs()).pinnedModels).toEqual(["b/m1", "a/m2"]);
		expect((await restarted.getPrefs()).providerDisplayOrder).toEqual(["beta", "alpha"]);

		await restarted.setPinnedModels([]);
		expect(await restarted.getPrefs()).toEqual({
			hiddenModels: {},
			subagentModels: {},
			providerDisplayOrder: ["beta", "alpha"],
		});
		expect(JSON.parse(await readFile(path, "utf8"))).not.toHaveProperty("pinnedModels");

		await restarted.setProviderDisplayOrder([]);
		const disk = JSON.parse(await readFile(path, "utf8"));
		expect(disk).toEqual({ hiddenModels: {}, subagentModels: {} });
		expect(disk).not.toHaveProperty("pinnedModels");
		expect(disk).not.toHaveProperty("providerDisplayOrder");
	});

	it("读取脏 json 时 normalize：非数组忽略、非字符串/空串剔除、去重保序", async () => {
		const { path } = await makeService();
		await writeFile(
			path,
			JSON.stringify({
				pinnedModels: [" a/m1 ", "a/m1", 42, "", null, "b/m2"],
				providerDisplayOrder: "not-array",
			}),
		);
		expect(await new ModelPrefsService(path).getPrefs()).toEqual({
			hiddenModels: {},
			subagentModels: {},
			pinnedModels: ["a/m1", "b/m2"],
		});

		await writeFile(path, JSON.stringify({ pinnedModels: "bad", providerDisplayOrder: [" p ", "p", "", 1] }));
		expect(await new ModelPrefsService(path).getPrefs()).toEqual({
			hiddenModels: {},
			subagentModels: {},
			providerDisplayOrder: ["p"],
		});
	});

	it("与其他偏好共用串行队列：并发写入不丢更新且按调用顺序落盘", async () => {
		const { path, service } = await makeService();
		await Promise.all([
			service.setPinnedModels(["a/m1"]),
			service.setProviderDisplayOrder(["p1", "p2"]),
			service.setModelDisplayOrder("p1", ["m2", "m1"]),
			service.setPinnedModels(["a/m1", "b/m2"]),
			service.setProviderDisplayOrder(["p2", "p1"]),
			service.setModelHidden("p1", "m1", true),
			service.setSubagentModel("scout", "p1/m2"),
		]);
		const expected = {
			hiddenModels: { p1: ["m1"] },
			subagentModels: { scout: "p1/m2" },
			modelDisplayOrder: { p1: ["m2", "m1"] },
			pinnedModels: ["a/m1", "b/m2"],
			providerDisplayOrder: ["p2", "p1"],
		};
		expect(await service.getPrefs()).toEqual(expected);
		expect(await new ModelPrefsService(path).getPrefs()).toEqual(expected);
	});
});

import { runInNewContext } from "node:vm";
import { compareRuntimeReleaseIds } from "@percho/shared";
import { describe, expect, it } from "vitest";

describe("runtime release ordering", () => {
	it("orders numeric versions and prereleases according to SemVer", () => {
		expect(compareRuntimeReleaseIds("v1.0.0-beta.2", "v1.0.0-beta.10")).toBeLessThan(0);
		expect(compareRuntimeReleaseIds("v1.0.0-beta.10", "v1.0.0")).toBeLessThan(0);
		expect(compareRuntimeReleaseIds("v1.10.0", "v1.2.0")).toBeGreaterThan(0);
		expect(compareRuntimeReleaseIds("v1.0.0+one", "v1.0.0+two")).toBe(0);
		expect(compareRuntimeReleaseIds("v999999999999999999999.0.0", "v2.0.0")).toBeGreaterThan(0);
	});
	it("can be serialized into the remote bootstrap", () => {
		const compare = runInNewContext(`(${compareRuntimeReleaseIds.toString()})`);
		expect(compare("v1.0.0-beta.2", "v1.0.0-beta.10")).toBeLessThan(0);
	});
	it.each(["1.0.0", "v01.0.0", "v1.0.0-beta.01", "v1.0.0-", "v1.0.0+a..b"])(
		"rejects invalid release %s",
		(release) => {
			expect(() => compareRuntimeReleaseIds(release, "v1.0.0")).toThrow();
		},
	);
});

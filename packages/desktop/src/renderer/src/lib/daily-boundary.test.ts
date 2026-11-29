import { environmentEntityKey } from "@percho/shared";
import { describe, expect, it } from "vitest";
import { isExcludedDailyCwd, rememberDailyDirectory } from "./daily";

const remote = { kind: "ssh", connectionId: "boundary", environmentId: "runtime" } as const;
const key = (path: string) => environmentEntityKey(remote, path);

describe("retired daily boundaries", () => {
	it("preserves literal backslashes in Linux remote paths", () => {
		rememberDailyDirectory(key("/agent\\literal/daily"));
		expect(isExcludedDailyCwd(key("/agent\\literal/daily"))).toBe(true);
		expect(isExcludedDailyCwd(key("/agent/literal/daily"))).toBe(false);
	});
	it("excludes descendants only in the same environment and path segment", () => {
		rememberDailyDirectory(key("/agent/daily"));
		expect(isExcludedDailyCwd(key("/agent/daily/sub"))).toBe(true);
		expect(isExcludedDailyCwd(key("/agent/daily-other"))).toBe(false);
		expect(isExcludedDailyCwd(key("/work/daily"))).toBe(false);
		expect(isExcludedDailyCwd("/agent/daily/sub")).toBe(false);
		expect(
			isExcludedDailyCwd(
				environmentEntityKey(
					{ kind: "ssh", connectionId: "other", environmentId: "runtime" },
					"/agent/daily/sub",
				),
			),
		).toBe(false);
	});
});

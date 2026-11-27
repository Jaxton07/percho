import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { expect, it } from "vitest";

it("the packaging manifest carries every channel's tray bitmap as an explicit runtime resource", () => {
	const { load } = createRequire(import.meta.url)("js-yaml") as { load: (text: string) => unknown };
	const desktop = join(import.meta.dirname, "../..");
	const config = load(readFileSync(join(desktop, "electron-builder.yml"), "utf8")) as {
		extraResources: Array<{ from: string; to: string; filter?: string[] }>;
	};
	const icons = config.extraResources.find((entry) => entry.to === "desktop-icons");
	expect(icons).toBeDefined();
	for (const file of ["icon.png", "icon-beta.png", "icon-dev.png"]) {
		expect(icons?.filter).toContain(file);
		const source = join(desktop, icons?.from ?? "", file);
		expect(existsSync(source)).toBe(true);
		expect(readFileSync(source).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
	}
});

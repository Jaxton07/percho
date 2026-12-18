import { expect, it } from "vitest";
import { mediaPath } from "./media-path";

it("uses the same decoded remote path for copying and timecode lookup", () => {
	expect(mediaPath("./%E7%89%87%23%201.mp4", "/srv")).toBe("/srv/片# 1.mp4");
	expect(mediaPath("file:///srv/100%2525.mp4", "/srv")).toBe("/srv/100%25.mp4");
});

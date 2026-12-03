import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RemoteCloudIcon, type RemoteCloudState } from "./RemoteCloudIcon";

describe("RemoteCloudIcon", () => {
	it("renders the original cloud as a decorative connected icon", () => {
		const html = renderToStaticMarkup(<RemoteCloudIcon state="connected" />);
		expect(html).toContain('aria-hidden="true"');
		expect(html).toContain('width="16" height="16" viewBox="0 0 24 24"');
		expect(html).toContain("text-ok");
		expect(html).toContain('transform="translate(-1.1 -.8) scale(.025)"');
		expect(html).toContain('fill="currentColor" stroke="none"');
		expect(html).toContain('d="M597.333333 768h149.333334');
		expect(html.match(/<path/g)).toHaveLength(1);
	});

	it("shows a distinct shape and semantic color for each state", () => {
		const cases: Array<[RemoteCloudState, string, string]> = [
			["offline", "text-ink-faint", 'd="m5 6 14 14"'],
			["error", "text-err", 'd="M12 10v4m0 3h.01"'],
			["stale", "text-warn", 'd="M9 14h.01m3 0h.01m3 0h.01"'],
		];
		for (const [state, color, shape] of cases) {
			const html = renderToStaticMarkup(<RemoteCloudIcon state={state} />);
			expect(html).toContain(color);
			expect(html).toContain(shape);
			expect(html).not.toContain("animate-spin");
		}
	});

	it("animates only the loading arc and respects reduced motion", () => {
		const html = renderToStaticMarkup(<RemoteCloudIcon state="loading" size={20} className="custom" />);
		expect(html).toContain('width="20" height="20"');
		expect(html).toContain("text-remote-loading custom");
		expect(html).toContain('stroke-dasharray="11 8"');
		expect(html).toContain('class="animate-spin motion-reduce:animate-none"');
		expect(html).toContain('style="transform-origin:12px 13px"');
		expect(html.match(/animate-spin/g)).toHaveLength(1);
		expect(html).not.toMatch(/<svg[^>]*animate-spin/);
		expect(html).not.toMatch(/<path[^>]*animate-spin/);
	});
});

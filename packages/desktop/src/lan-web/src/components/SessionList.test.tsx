// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

it("keeps directory groups separate through paging, a failed request, and drawer remount", async () => {
	vi.resetModules();
	window.history.replaceState(null, "", "/?t=fixture");
	localStorage.clear();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	let nextCalls = 0;
	const project = (id: string, name: string, ordinal?: number) => ({ id, kind: "project", name, ordinal });
	const row = (id: string, name: string, projectId: string, status = "idle") => ({
		sessionId: id,
		projectId,
		name,
		status,
	});
	vi.stubGlobal("fetch", async (path: string) => {
		const url = new URL(path, location.origin);
		switch (url.pathname) {
			case "/api/navigation":
				return Response.json({
					projects: [project("a", "same", 1), project("b", "same", 2), project("empty", "Empty folder")],
				});
			case "/api/navigation/a/sessions": {
				if (!url.searchParams.has("cursor"))
					return Response.json({ sessions: [row("a1", "A first", "a", "working")], nextCursor: "a-more" });
				if (++nextCalls === 1) return new Response(null, { status: 503 });
				return Response.json({
					sessions: [
						row("a1", "A first", "a", "working"),
						row("a2", "A later", "a"),
						row("wrong", "Wrong group", "b"),
					],
				});
			}
			case "/api/navigation/b/sessions":
				return Response.json({ sessions: [row("b1", "B first", "b", "approval")] });
			case "/api/navigation/empty/sessions":
				return Response.json({ sessions: [] });
			default:
				throw new Error(`Unexpected request: ${url.pathname}`);
		}
	});
	try {
		const { SessionList } = await import("./SessionList");
		const { useLanStore } = await import("../store");
		useLanStore.setState({ status: "connected" });
		const onSelect = vi.fn((id: string) => useLanStore.getState().select(id));
		const show = () => act(() => root.render(<SessionList onSelect={onSelect} />));
		const button = (label: string) => {
			const node = [...container.querySelectorAll("button")].find(
				(element) => element.textContent?.trim() === label && !element.closest("[hidden]"),
			);
			if (!node) throw new Error(`Missing button ${label}`);
			return node;
		};
		const click = async (label: string) => act(() => button(label).click());
		await show();
		expect(
			[...container.querySelectorAll(".lan-nav-folder")].map((node) => node.textContent?.trim()),
		).toEqual(["same (1)", "same (2)", "Empty folder"]);
		await click("same (1)");
		await click("same (2)");
		await click("Empty folder");
		expect(container.textContent).toContain("No conversations yet");
		expect(onSelect).not.toHaveBeenCalled();
		expect(container.querySelector('[aria-label="Working"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="Waiting for approval"]')).not.toBeNull();
		await click("Load more");
		expect(container.textContent).toContain("Couldn’t load the list.");
		expect(button("A first")).toBeDefined();
		await click("Retry");
		expect(button("A later")).toBeDefined();
		expect(container.textContent?.match(/A first/g)).toHaveLength(1);
		expect(container.textContent).not.toContain("Wrong group");
		expect(button("A later").closest("section")).not.toBe(button("B first").closest("section"));
		await click("A later");
		expect(onSelect).toHaveBeenCalledExactlyOnceWith("a2");
		await act(() => root.render(null));
		await show();
		expect(button("same (1)").getAttribute("aria-expanded")).toBe("true");
		expect(button("same (2)").getAttribute("aria-expanded")).toBe("true");
		expect(button("A later").getAttribute("aria-current")).toBe("page");
		await click("same (1)");
		expect(button("same (1)").getAttribute("aria-expanded")).toBe("false");
		expect(button("same (2)").getAttribute("aria-expanded")).toBe("true");
	} finally {
		await act(() => root.unmount());
		container.remove();
		sessionStorage.clear();
		vi.unstubAllGlobals();
	}
});

// @vitest-environment happy-dom
import { environmentEntityKey } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useToastsStore } from "../../stores/toasts";
import { Toaster } from "../Toaster";
import { Markdown } from "./Markdown";

const cwd = String.raw`D:\project`;
const remoteCwd = environmentEntityKey(
	{ kind: "ssh", connectionId: "test", environmentId: "remote" },
	"/srv/project",
);
const openPath = vi.fn(async (_request: { target: string; cwd: string }) => {});
const revealPath = vi.fn(async () => {});
const forEnvironment = vi.fn();
const openExternal = vi.fn(async () => {});
const prepareMedia = vi.fn(async () => null);
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "en" });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	useToastsStore.setState({ toasts: [] });
	vi.resetAllMocks();
	vi.unstubAllGlobals();
});

interface LinkOptions {
	platform?: string;
	directory?: string | null;
	isolated?: boolean;
}

async function renderLink(
	text: string,
	{ platform = "win32", directory = cwd, isolated = false }: LinkOptions = {},
	index = 0,
) {
	vi.stubGlobal("pi", { platform, openPath, revealPath, forEnvironment, openExternal, prepareMedia });
	await act(async () =>
		root.render(
			<>
				<Markdown text={text} cwd={directory} sessionId="test" isolated={isolated} />
				<Toaster />
			</>,
		),
	);
	const link = host.querySelectorAll<HTMLAnchorElement>(".markdown-body a[href]")[index];
	if (!link) throw new Error(`No clickable link rendered for ${text}`);
	return link;
}

async function click(text: string, options?: LinkOptions) {
	const link = await renderLink(text, options);
	const event = new MouseEvent("click", { bubbles: true, cancelable: true });
	await act(async () => link.dispatchEvent(event));
	expect(event.defaultPrevented).toBe(true);
}

it.each([
	["[文档](C:/Users/Test/00-说明文档.md)", "C:/Users/Test/00-说明文档.md"],
	[String.raw`[文档](d:\Users\Test\说明%20文档.md)`, String.raw`d:\Users\Test\说明 文档.md`],
	["[文档](file:///C:/Users/Test/00-说明文档.md)", "file:///C:/Users/Test/00-说明文档.md"],
	["[文档](./说明.md)", "./说明.md"],
])("opens %s with the session's existing file bridge", async (markdown, expected) => {
	await click(markdown);
	expect(openPath).toHaveBeenCalledOnce();
	const [request] = openPath.mock.lastCall ?? [];
	expect(request?.cwd).toBe(cwd);
	expect(decodeURIComponent(request?.target ?? "")).toBe(expected);
	expect(host.querySelector(".toast")).toBeNull();
});

it.each(["C:drive-relative.md", "x://example.com/file.md", "mailto:a@example.com"])(
	"explains why clicking %s does nothing instead of opening it",
	async (target) => {
		await click(`[文件](${target})`);
		expect(host.querySelector(".toast")?.textContent ?? "").toContain("Unsupported link");
		expect(openPath).not.toHaveBeenCalled();
		expect(openExternal).not.toHaveBeenCalled();
	},
);

it.each([{ platform: "darwin", directory: "/project" }, { directory: remoteCwd }])(
	"does not treat a Windows drive as a local path for %o",
	async (options) => {
		await click("[文件](C:/docs/file.md)", options);
		expect(host.querySelector(".toast")?.textContent ?? "").toContain("Unsupported link");
		expect(openPath).not.toHaveBeenCalled();
	},
);

async function rightClick(link: Element) {
	const event = new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true });
	await act(async () => link.dispatchEvent(event));
	expect(openPath).not.toHaveBeenCalled();
	expect(revealPath).not.toHaveBeenCalled();
	expect(forEnvironment).not.toHaveBeenCalled();
	expect(prepareMedia).not.toHaveBeenCalled();
	expect(openExternal).not.toHaveBeenCalled();
	return event;
}

it("reveals the right-clicked document relative to the session without opening it", async () => {
	const link = await renderLink("[Overview](./index.md) [Getting started](./docs/First%20steps.md)", {}, 1);
	const event = await rightClick(link);
	expect(event.defaultPrevented).toBe(true);
	const reveal = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
		(item) => item.textContent === "Show in File Explorer",
	);
	expect(reveal).toBeDefined();
	await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" })));
	expect(document.activeElement).toBe(reveal);
	await act(async () => reveal?.click());
	expect(revealPath).toHaveBeenCalledExactlyOnceWith({ target: "./docs/First%20steps.md", cwd });
	expect(openPath).not.toHaveBeenCalled();
});

it("opens the focused file link's menu with Shift+F10 on macOS and restores focus on Escape", async () => {
	const directory = "/project";
	const link = await renderLink(
		"[Overview](./index.md) [Getting started](./docs/First%20steps.md)",
		{ platform: "darwin", directory },
		1,
	);
	link.focus();
	const press = async (key: string, shiftKey = false) => {
		const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
		await act(async () => document.activeElement?.dispatchEvent(event));
		return event;
	};
	expect((await press("F10")).defaultPrevented).toBe(false);
	expect(document.querySelector('[role="menu"]')).toBeNull();
	expect((await press("F10", true)).defaultPrevented).toBe(true);
	expect(document.activeElement?.textContent).toBe("Open File");
	expect(openPath).not.toHaveBeenCalled();
	expect(revealPath).not.toHaveBeenCalled();
	await press("Escape");
	expect(document.querySelector('[role="menu"]')).toBeNull();
	expect(document.activeElement).toBe(link);

	await press("F10", true);
	await press("ArrowDown");
	const reveal = document.activeElement as HTMLButtonElement;
	expect(reveal.textContent).toBe("Reveal in Finder");
	await act(async () => reveal.click());
	expect(revealPath).toHaveBeenCalledExactlyOnceWith({ target: "./docs/First%20steps.md", cwd: directory });
	expect(openPath).not.toHaveBeenCalled();
	expect(document.activeElement).toBe(link);
});

it.each([
	{ platform: "win32", directory: cwd, target: "./doc.md" },
	{ platform: "darwin", directory: remoteCwd, target: "./doc.md" },
	{ platform: "darwin", directory: "/project", target: "./doc.md", isolated: true },
	{ platform: "darwin", directory: "/project", target: "https://example.com/doc.md" },
])(
	"leaves Shift+F10 to the platform outside supported macOS file links for %o",
	async ({ target, ...options }) => {
		const link = await renderLink(`[Document](${target})`, options);
		link.focus();
		const event = new KeyboardEvent("keydown", {
			key: "F10",
			shiftKey: true,
			bubbles: true,
			cancelable: true,
		});
		await act(async () => link.dispatchEvent(event));
		expect(event.defaultPrevented).toBe(false);
		expect(document.querySelector('[role="menu"]')).toBeNull();
	},
);

it("only offers file URL actions for local destinations", async () => {
	const link = await renderLink("[Document](file:///docs/report.md)");
	// Exercise the delegated handler even when the Markdown parser filters hosted URLs.
	link.setAttribute("href", "file://test-host/share/report.md");
	expect((await rightClick(link)).defaultPrevented).toBe(false);
	expect(document.querySelector('[role="menu"]')).toBeNull();
	link.setAttribute("href", "file:///docs/report.md");
	expect((await rightClick(link)).defaultPrevented).toBe(true);
});

it("does not restore a stale file menu when switching sessions and back", async () => {
	const text = "[Document](./report.md)";
	await rightClick(await renderLink(text));
	expect(document.querySelector('[role="menu"]')).not.toBeNull();
	for (const sessionId of ["other", "test"]) {
		await act(async () => root.render(<Markdown text={text} cwd={cwd} sessionId={sessionId} />));
		expect(document.querySelector('[role="menu"]')).toBeNull();
	}
});

const shareTarget = String.raw`\\test-host\shared\.docs\file.md`;
it.each([
	{ target: "https://example.com/doc.md" },
	{ target: "#section" },
	{ target: shareTarget },
	{ target: "./doc.md", directory: remoteCwd },
	{ target: "./doc.md", isolated: true },
	{ target: "./doc.md", directory: null },
])("leaves the context menu alone for %o", async ({ target, ...options }) => {
	const link = await renderLink(`[Document](${target})`, options);
	const event = await rightClick(link);
	expect(event.defaultPrevented).toBe(false);
	expect(document.querySelector('[role="menu"], [role="dialog"]')).toBeNull();
});

it.each([
	`[共享文档](${shareTarget})`,
	`[共享文档](<${shareTarget}> "title")`,
	`[共享文档][shared]\n\n[shared]: ${shareTarget}`,
])("opens the exact UNC destination only after confirming %s", async (markdown) => {
	await click(markdown);
	const dialog = document.querySelector('[role="dialog"][aria-label="Open a network share?"]');
	expect(dialog?.textContent ?? "").toContain(shareTarget);
	expect(openPath).not.toHaveBeenCalled();
	expect(prepareMedia).not.toHaveBeenCalled();
	const confirm = Array.from(dialog?.querySelectorAll("button") ?? []).find(
		(button) => button.textContent === "Open",
	);
	expect(confirm).toBeDefined();
	await act(async () => confirm?.click());
	expect(openPath).toHaveBeenCalledOnce();
	const [request] = openPath.mock.lastCall ?? [];
	expect(request?.cwd).toBe(cwd);
	expect(decodeURIComponent(request?.target ?? "")).toBe(shareTarget);
	expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("does not touch a network share's media before confirmation or after cancel", async () => {
	await click(String.raw`[封面](\\test-host\shared\cover.png)`);
	const cancel = document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Cancel"]');
	expect(cancel).not.toBeNull();
	await act(async () => cancel?.click());
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(openPath).not.toHaveBeenCalled();
	expect(prepareMedia).not.toHaveBeenCalled();
});

it("does not automatically render a network share as an image resource", async () => {
	vi.stubGlobal("pi", { platform: "win32", openPath, openExternal, prepareMedia });
	await act(async () =>
		root.render(
			<Markdown text={String.raw`![封面](\\test-host\shared\cover.png)`} cwd={cwd} sessionId="test" />,
		),
	);
	expect(host.querySelector("img, .media-gallery, .media-picture")).toBeNull();
	expect(openPath).not.toHaveBeenCalled();
	expect(prepareMedia).not.toHaveBeenCalled();
});

it("does not preview a UNC link or image while Markdown is streaming", async () => {
	vi.stubGlobal("pi", { platform: "win32", openPath, openExternal, prepareMedia });
	for (const markdown of [
		String.raw`[封面](\\test-host\shared\cover.png)`,
		String.raw`![封面](\\test-host\shared\cover.png)`,
	]) {
		for (const text of [markdown.slice(0, -5), markdown.slice(0, -1), markdown]) {
			await act(async () => root.render(<Markdown streaming text={text} cwd={cwd} sessionId="test" />));
			expect(host.querySelector("img, .media-gallery, .media-picture")).toBeNull();
			expect(openPath).not.toHaveBeenCalled();
			expect(prepareMedia).not.toHaveBeenCalled();
		}
	}
});

it.each([{ platform: "darwin", directory: "/project" }, { directory: remoteCwd }])(
	"does not offer to open a UNC destination for %o",
	async (options) => {
		await click(String.raw`[共享文档](\\test-host\shared\file.md)`, options);
		expect(host.querySelector(".toast")?.textContent ?? "").toContain("Unsupported link");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(openPath).not.toHaveBeenCalled();
	},
);

it("does not enable link actions in read-only channel messages", async () => {
	await click("[文件](C:/docs/file.md)", { isolated: true });
	expect(openPath).not.toHaveBeenCalled();
	expect(host.querySelector(".toast")).toBeNull();
});

it("leaves drive-letter media links as click-to-open links, without automatically reading them", async () => {
	await click("[封面](C:/outside/cover.png)");
	expect(prepareMedia).not.toHaveBeenCalled();
	expect(openPath).toHaveBeenCalledWith({ target: "C:/outside/cover.png", cwd });
});

it("shows the existing file error when the Windows destination cannot be opened", async () => {
	openPath.mockRejectedValueOnce(new Error("Path not found: C:\\docs\\missing.md"));
	await click("[文件](C:/docs/missing.md)");
	const toast = host.querySelector(".toast")?.textContent ?? "";
	expect(toast).toContain("Could not open file");
	expect(toast).toContain("Path not found");
});

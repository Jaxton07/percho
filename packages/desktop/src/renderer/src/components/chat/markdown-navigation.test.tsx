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

async function click(text: string, { platform = "win32", directory = cwd, isolated = false } = {}) {
	vi.stubGlobal("pi", { platform, openPath, openExternal, prepareMedia });
	await act(async () =>
		root.render(
			<>
				<Markdown text={text} cwd={directory} sessionId="test" isolated={isolated} />
				<Toaster />
			</>,
		),
	);
	const link = host.querySelector(".markdown-body a[href]");
	if (!link) throw new Error(`No clickable link rendered for ${text}`);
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

const shareTarget = String.raw`\\test-host\shared\.docs\file.md`;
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

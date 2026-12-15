// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { MemoryReceipt } from "../chat/MemoryReceipt";
import { MemoryPanel } from "./MemoryPanel";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

it.each(["zh", "en"] as const)("requires consent before enabling local memory (%s)", async (language) => {
	useI18nStore.getState().setLanguage(language);
	const initial = { settings: { enabled: false }, directory: "/private/memory", git: false, tasks: [] };
	const preview = { model: "fixture/test", from: 1, to: 2, count: 1, range: 7 };
	const pi = {
		previewMemory: vi.fn(async () => preview),
		openPath: vi.fn(async () => {}),
		onMemoryChanged: () => () => {},
		getMemory: async () => initial,
		memoryCommand: vi.fn(async () => ({ ...initial, settings: { enabled: true } })),
		forEnvironment: () => ({ listModels: async () => [] }),
	};
	vi.stubGlobal("pi", pi);
	const div = document.createElement("div");
	const root = createRoot(div);
	try {
		await act(async () => root.render(<MemoryPanel />));
		const visibleText = () => {
			const copy = div.cloneNode(true) as HTMLElement;
			for (const tooltip of copy.querySelectorAll('[role="tooltip"]')) tooltip.remove();
			return copy.textContent;
		};
		expect(visibleText()).toMatch(/tokens?/i);
		expect(visibleText()).toContain(language === "zh" ? "费用" : "cost");
		const warning = language === "zh" ? "密钥" : "API keys";
		expect(visibleText()).not.toContain(warning);
		await act(async () => div.querySelector<HTMLElement>('[role="switch"]')?.click());
		expect(pi.memoryCommand).not.toHaveBeenCalled();
		expect(visibleText()).toContain(warning);
		const button = [...div.querySelectorAll("button")].find(
			(b) => b.textContent === (language === "zh" ? "确认开启" : "Enable memory"),
		);
		expect(button).toBeDefined();
		await act(async () => button?.click());
		expect(pi.memoryCommand).toHaveBeenCalledWith({ command: { action: "enable" } });
		expect(visibleText()).not.toContain(warning);
		expect(visibleText()).toMatch(/tokens?/i);
		expect(visibleText()).not.toContain(initial.directory);
		expect(visibleText()).not.toContain("Git");
		expect(visibleText()).not.toContain(language === "zh" ? "执行记录" : "Activity");
		expect(
			[...div.querySelectorAll('[role="tooltip"]')].some(
				(tip) => tip.textContent?.includes(initial.directory) && tip.textContent.includes("Git"),
			),
		).toBe(true);
		const click = async (text: string) => {
			const target = [...div.querySelectorAll("button")].find((b) => b.textContent === text);
			expect(target).toBeDefined();
			await act(async () => target?.click());
		};
		await click(language === "zh" ? "打开目录" : "Open folder");
		expect(pi.openPath).toHaveBeenCalledWith({ target: initial.directory, cwd: null });
		await click(language === "zh" ? "预览历史回溯" : "Preview backfill");
		expect(div.textContent).toContain(preview.model);
		expect(pi.memoryCommand).toHaveBeenCalledTimes(1);
		await click(language === "zh" ? "确认回溯" : "Start backfill");
		expect(pi.memoryCommand).toHaveBeenLastCalledWith({ command: { action: "backfill", preview } });
	} finally {
		await act(async () => root.unmount());
	}
});

it.each(["zh", "en"] as const)(
	"uses the saved task identity even when tool output is empty and the source has gone (%s)",
	async (language) => {
		useI18nStore.getState().setLanguage(language);
		const task = {
			id: "original",
			kind: "save",
			status: "done",
			createdAt: 1,
			source: { toolCallId: "same", cwd: "project", sessionId: "source", entryId: "message" },
			completed: 0,
			total: 0,
			outcome: "existing",
			attempts: [{ sessionId: "attempt", tokens: 3, model: "fixture", startedAt: 2 }],
			changed: [],
		};
		const pi = {
			onMemoryChanged: () => () => {},
			getMemory: async () => ({
				settings: { enabled: false },
				directory: "/private/memory",
				git: false,
				tasks: [{ ...task, id: "different", outcome: "declined" }, task],
			}),
			memorySource: vi.fn(async () => null),
			memoryLog: vi.fn(async () => [{ role: "assistant", text: "audit fixture" }]),
		};
		vi.stubGlobal("pi", pi);
		const div = document.createElement("div");
		const root = createRoot(div);
		try {
			await act(async () =>
				root.render(
					<MemoryReceipt
						tool={{
							id: "same",
							key: "k",
							name: "memory_save",
							args: "",
							output: "",
							state: "done",
							memoryTaskId: "original",
						}}
					/>,
				),
			);
			expect(div.textContent).toBe(language === "zh" ? "已有记录" : "Already recorded");
			await act(async () => root.render(<MemoryPanel />));
			const buttons = [...div.querySelectorAll<HTMLButtonElement>("details button")].slice(0, 2);
			await act(async () => buttons[0]?.click());
			expect(pi.memorySource).toHaveBeenCalledWith({ id: "original" });
			expect(div.textContent).toContain(language === "zh" ? "来源不可用" : "Source unavailable");
			await act(async () => buttons[1]?.click());
			expect(pi.memoryLog).toHaveBeenCalledWith({ id: "attempt" });
			expect(div.textContent).toContain("audit fixture");
		} finally {
			await act(async () => root.unmount());
		}
	},
);

it.each(["zh", "en"] as const)("distinguishes a summary from original messages (%s)", async (language) => {
	useI18nStore.getState().setLanguage(language);
	const task = {
		id: "q",
		source: { toolCallId: "call" },
		kind: "query",
		status: "done",
		summary: "summary",
		readHistory: false,
	};
	vi.stubGlobal("pi", {
		onMemoryChanged: () => () => {},
		getMemory: async () => ({ settings: { enabled: true }, tasks: [task] }),
	});
	const div = document.createElement("div");
	const root = createRoot(div);
	try {
		await act(async () =>
			root.render(
				<MemoryReceipt
					details
					tool={{
						id: "call",
						key: "q",
						name: "memory_query",
						state: "done",
						args: "",
						output: "",
						memoryTaskId: "q",
					}}
				/>,
			),
		);
		expect(div.textContent).toContain(
			language === "zh" ? "未读取历史原消息" : "did not read the original messages",
		);
		expect(div.textContent).toContain("summary");
	} finally {
		await act(async () => root.unmount());
	}
});

it.each(["zh", "en"] as const)("shows query progress and timeout while waiting (%s)", async (language) => {
	useI18nStore.getState().setLanguage(language);
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	const task = {
		id: "query",
		kind: "query",
		status: "running",
		source: { toolCallId: "ask" },
		createdAt: Date.now() - 5000,
		attempts: [{ model: "fixture/fast" }],
	};
	vi.stubGlobal("pi", {
		onMemoryChanged: () => () => {},
		getMemory: async () => ({ settings: { enabled: true }, tasks: [task] }),
	});
	const div = document.createElement("div");
	const root = createRoot(div);
	const tool = {
		id: "ask",
		key: "k",
		name: "memory_query",
		args: "",
		output: "",
		state: "running" as const,
		memoryTaskId: "query",
	};
	try {
		await act(async () =>
			root.render(
				<>
					<MemoryReceipt tool={tool} />
					<MemoryReceipt tool={tool} details />
				</>,
			),
		);
		expect(div.textContent).toContain(language === "zh" ? "正在查证 · 5 秒" : "Checking memory · 5s");
		await act(async () => {
			vi.advanceTimersByTime(2000);
		});
		expect(div.textContent).toContain(language === "zh" ? "正在查证 · 7 秒" : "Checking memory · 7s");
		expect(div.textContent).toContain("fixture/fast");
		expect(div.textContent).toContain(language === "zh" ? "30 分钟" : "30 minutes");
	} finally {
		await act(async () => root.unmount());
		vi.useRealTimers();
	}
});

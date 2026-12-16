// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { MemoryReceipt } from "../chat/MemoryReceipt";
import { MemoryActivity } from "./MemoryActivity";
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
		await click(language === "zh" ? "历史回溯" : "History backfill");
		expect(div.textContent).toContain(preview.model);
		expect(pi.memoryCommand).toHaveBeenCalledTimes(1);
		await click(language === "zh" ? "确认回溯" : "Start backfill");
		expect(pi.memoryCommand).toHaveBeenLastCalledWith({ command: { action: "backfill", preview } });
	} finally {
		await act(async () => root.unmount());
	}
});

it.each(["zh", "en"] as const)(
	"keeps the saved receipt but omits source and logs from settings (%s)",
	async (language) => {
		useI18nStore.getState().setLanguage(language);
		const task = {
			id: "original",
			kind: "save",
			status: "done",
			createdAt: Date.now(),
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
			expect(div.querySelector(".memory-rows")?.children.length).toBe(2);
			expect(div.querySelector("details")).toBeNull();
			expect(div.textContent).not.toContain("fixture");
			expect(pi.memorySource).not.toHaveBeenCalled();
			expect(pi.memoryLog).not.toHaveBeenCalled();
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

it("groups history by local date and retries only actionable failures", async () => {
	useI18nStore.getState().setLanguage("zh");
	const div = document.createElement("div"),
		root = createRoot(div),
		send = vi.fn();
	const now = new Date();
	const task = {
		id: "a",
		kind: "save",
		createdAt: +now,
		status: "done",
		attempts: [],
		completed: 0,
		total: 0,
		changed: [],
		summary: "private summary",
	} as const;
	const base = { ...task, attempts: [], changed: [] };
	const tasks = [
		{ ...base, id: "previous", createdAt: +new Date(now.getFullYear(), now.getMonth(), 0, 23, 59) },
		base,
		{ ...base, id: "bad", status: "failed" as const, error: "Error: request timed out" },
		{ ...base, id: "q", kind: "query" as const, status: "interrupted" as const },
	];
	try {
		await act(async () => root.render(<MemoryActivity tasks={tasks} enabled busy={false} send={send} />));
		const rows = () => div.querySelector(".memory-rows");
		const click = async (sel: string) => {
			const button = div.querySelector<HTMLButtonElement>(sel);
			expect(button).toBeTruthy();
			await act(async () => button?.click());
		};
		expect(rows()?.children).toHaveLength(3);
		expect(rows()?.textContent).not.toContain("private summary");
		expect(rows()?.textContent).toContain("模型请求超时");
		expect(div.querySelector('[aria-current="date"] i')?.classList.contains("bg-warn")).toBe(true);
		expect(div.querySelector("[title]")).toBeNull();
		await click("button[aria-pressed=false]:not(.memory-day)");
		expect(rows()?.children).toHaveLength(2);
		expect(rows()?.querySelectorAll("button")).toHaveLength(1);
		await click('button[aria-label="重试"]');
		expect(send).toHaveBeenCalledWith({ action: "retry", taskId: "bad" });
		await click('button[aria-label="上个月"]');
		expect(rows()?.children).toHaveLength(1);
		expect(div.querySelector("[aria-pressed=true] .memory-success")).not.toBeNull();
	} finally {
		await act(async () => root.unmount());
	}
});

it("keeps backfill controls above history until completion, then archives the task", async () => {
	useI18nStore.getState().setLanguage("zh");
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	const div = document.createElement("div"),
		root = createRoot(div),
		send = vi.fn();
	const task = {
		id: "batch",
		createdAt: Date.now(),
		attempts: [],
		completed: 289,
		total: 702,
		changed: [],
		error: "stale failure",
	};
	const render = (status: "running" | "paused" | "done") =>
		act(async () =>
			root.render(
				<MemoryActivity
					tasks={[
						{
							...task,
							kind: "backfill",
							status,
							...(status === "done" ? { completed: 702, endedAt: Date.now() } : {}),
						},
					]}
					enabled
					busy={false}
					send={send}
				/>,
			),
		);
	try {
		await render("running");
		expect(div.textContent).toContain("41%");
		expect(div.textContent).not.toContain("stale failure");
		await act(async () => div.querySelector<HTMLButtonElement>("article button")?.click());
		expect(send).toHaveBeenLastCalledWith({ action: "pause", taskId: "batch" });
		await render("paused");
		await act(async () => div.querySelector<HTMLButtonElement>("article button")?.click());
		expect(send).toHaveBeenLastCalledWith({ action: "resume", taskId: "batch" });
		await render("done");
		expect(div.textContent).toContain("100%");
		await act(async () => {
			vi.advanceTimersByTime(1300);
		});
		expect(div.querySelector("article")).toBeNull();
		expect(div.querySelector(".memory-rows")?.textContent).toContain("历史回溯");
	} finally {
		await act(async () => root.unmount());
		vi.useRealTimers();
	}
});

it.each(["failed", "paused"])(
	"confirms a changed backfill model before continuing a %s task",
	async (status) => {
		useI18nStore.getState().setLanguage("zh");
		const old = { provider: "fixture", modelId: "old" };
		const current = { provider: "fixture", modelId: "new" };
		const task = {
			id: "import",
			kind: "backfill",
			approvedModel: old,
			status,
			createdAt: Date.now(),
			completed: 2,
			total: 4,
			attempts: [],
			changed: [],
		};
		const snapshot = { settings: { enabled: true }, directory: "/private/memory", git: false, tasks: [task] };
		const pi = {
			onMemoryChanged: () => () => {},
			forEnvironment: () => ({ listModels: async () => [] }),
			getMemory: async () => snapshot,
			getMemoryModel: vi.fn(async () => current),
			memoryCommand: vi.fn(async () => snapshot),
		};
		vi.stubGlobal("pi", pi);
		const div = document.createElement("div");
		const root = createRoot(div);
		try {
			await act(async () => root.render(<MemoryPanel />));
			const action = status === "failed" ? "retry" : "resume";
			const trigger = async () => {
				const target = [...div.querySelectorAll("button")].find((b) =>
					action === "retry" ? b.getAttribute("aria-label") === "重试" : b.textContent === "继续",
				);
				expect(target).toBeDefined();
				await act(async () => target?.click());
			};
			const dialog = () => document.body.querySelector('[role="dialog"]');
			const click = async (label: string) => {
				const target = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
					(b) => b.textContent === label,
				);
				expect(target).toBeDefined();
				await act(async () => target?.click());
			};
			await trigger();
			expect(dialog()?.textContent).toContain("fixture/old");
			expect(dialog()?.textContent).toContain("fixture/new");
			await click("取消");
			expect(pi.memoryCommand).not.toHaveBeenCalled();
			await trigger();
			await click("切换并继续");
			expect(pi.memoryCommand).toHaveBeenCalledWith({
				command: { action, taskId: task.id, approvedModel: current },
			});
			pi.getMemoryModel.mockResolvedValue(old);
			await trigger();
			expect(dialog()).toBeNull();
			expect(pi.memoryCommand).toHaveBeenLastCalledWith({ command: { action, taskId: task.id } });
		} finally {
			await act(async () => root.unmount());
		}
	},
);

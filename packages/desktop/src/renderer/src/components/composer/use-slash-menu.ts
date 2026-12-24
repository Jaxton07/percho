import {
	environmentEntityRef,
	LOCAL_ENVIRONMENT,
	type SlashCommandInfo,
	sameEnvironment,
} from "@percho/shared";
import { type RefObject, useEffect, useState, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { getExecutionApi } from "../../environment-api";
import { getAttachedEnvironments, onAttachedEnvironmentsChanged } from "../../environment-registry";
import { useT } from "../../i18n";
import { isRetiredRemoteDailyCwd } from "../../lib/daily";
import { getSettingsStore } from "../../stores/settings";
import type { ComposerEditorHandle } from "./ComposerEditor";
import { GoalStartError, openComposerGoal } from "./goal-start";
import { extractSlashToken, filterCommands, type SlashToken } from "./slash-filter";
import { skillLabel } from "./slash-label";

const NO_COMMANDS: SlashCommandInfo[] = [];

export interface UseSlashMenuOptions {
	activeSessionId: string | null;
	cwd: string | null;
	/** 信任决策应答后递增：按新决策（信任与否）重拉命令 */
	trustVersion: number;
	text: string;
	slashCommand: string | null;
	setText: (updater: string | ((prev: string) => string)) => void;
	setSlashCommand: (command: string | null) => void;
	editorRef: RefObject<ComposerEditorHandle | null>;
	ensureSession: () => Promise<string | null>;
	runSlashCommand: (content: string, sessionId: string) => Promise<boolean>;
	handleSend: () => Promise<void>;
	showFeedback: (message: string, tone?: "info" | "warn") => void;
	setError: (error: string | GoalStartError | null) => void;
}

/**
 * 斜杠菜单域：命令清单拉取 + 光标前 token 探测 + 胶囊回填 + 键盘导航（↑↓/Tab/Esc）。
 * 触发不限于文本开头：/ 在行首或空白后（空格+/）即弹菜单；确认后命令转胶囊，
 * 触发 token 从文本原地移除、其余文字保留（成为命令参数），不再清空输入框。
 */
export function useSlashMenu(options: UseSlashMenuOptions) {
	const t = useT();
	const [slashSelected, setSlashSelected] = useState(0);
	const [commands, setCommands] = useState(NO_COMMANDS);
	/** 点击面板外部后隐藏菜单（保留文本，再次输入时恢复） */
	const [slashDismissed, setSlashDismissed] = useState(false);
	/** 光标前 / token（Composer 在 onChange/onSelect 时喂入） */
	const [slashToken, setSlashToken] = useState<SlashToken | null>(null);

	const { activeSessionId, cwd, trustVersion, text } = options;
	const reference = activeSessionId || cwd;
	const environment = reference ? environmentEntityRef(reference).environment : LOCAL_ENVIRONMENT;
	const skillVersion = useStore(getSettingsStore(environment), (state) => state.skillCommandVersion);
	const attached = useSyncExternalStore(onAttachedEnvironmentsChanged, getAttachedEnvironments).some((ref) =>
		sameEnvironment(ref, environment),
	);
	const target = JSON.stringify([activeSessionId, cwd, trustVersion, skillVersion, attached]);
	const [loadedTarget, setLoadedTarget] = useState("");
	const slashCommands = loadedTarget === target ? commands : NO_COMMANDS;
	/** 胶囊已存在时不再探测（发送拼装只支持单命令，args 里打 / 不开菜单） */
	const updateToken = (value: string, cursor: number) => {
		setSlashToken(options.slashCommand ? null : extractSlashToken(value, cursor));
	};

	/** token 与当前文本一致才有效（程序化改文本自动失效）；胶囊模式下不生效 */
	const slashOpen =
		slashToken !== null &&
		loadedTarget === target &&
		!options.slashCommand &&
		text.slice(slashToken.start, slashToken.end) === `/${slashToken.query}` &&
		!slashDismissed;
	const slashQuery = slashOpen ? slashToken.query : "";

	// biome-ignore lint/correctness/useExhaustiveDependencies: 仅切换目标时重置 token，Skills 刷新保留光标处的菜单
	useEffect(() => setSlashToken(null), [activeSessionId, cwd]);

	// 切换会话或保存 Skill 后重新拉取；新会话页没有后端会话，按 cwd 拉。
	// （三类命令只依赖资源加载器；项目信任已在选目录时经 ensureProjectTrust 决策落盘，
	// 应答后 trustVersion 递增触发重拉，把项目级资源补进菜单）
	useEffect(() => {
		// 真实会话按 sessionId 拉（命令与项目的资源加载器绑定）；新会话页按 draft 的 cwd 拉
		setLoadedTarget("");
		if (isRetiredRemoteDailyCwd(cwd)) return;
		const request = activeSessionId
			? getExecutionApi(activeSessionId).listSlashCommands({ sessionId: activeSessionId })
			: cwd
				? getExecutionApi(cwd).listSlashCommandsForCwd({ cwd })
				: null;
		if (!request) return;
		let cancelled = false;
		void request
			.then((list) => {
				if (!cancelled) {
					setCommands(list);
					setLoadedTarget(target);
				}
			})
			.catch(() => {
				if (!cancelled) setCommands(NO_COMMANDS);
			});
		return () => {
			cancelled = true;
		};
	}, [activeSessionId, cwd, target]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: 查询词变化时重置选中项
	useEffect(() => {
		setSlashSelected(0);
	}, [slashQuery]);

	/**
	 * 确认选中命令。
	 * - /goal → 打开目标编辑器，不转正草稿或发送
	 * - 整条文本恰为无参内置命令（compact/settings）→ 立即执行（选完即跑，现状行为）
	 * - 其余 → 命令转胶囊：触发 token 原地移除，其余文字保留（= 命令参数），发送时拼 /cmd args
	 */
	const confirmCommand = async (command: SlashCommandInfo, { allowInline = true } = {}) => {
		if (!command.supported || !slashOpen) return;
		if (isRetiredRemoteDailyCwd(cwd)) {
			options.setError(t("toast.remoteDailyUnavailable"));
			return;
		}
		const token = slashToken;
		if (command.source === "builtin" && command.name === "goal") {
			try {
				openComposerGoal(activeSessionId ?? undefined);
				options.setError(null);
			} catch (error) {
				options.setError(error instanceof GoalStartError ? error : String(error));
				return;
			}
			if (token) options.editorRef.current?.replaceText(token.start, token.end, "", { keepFocus: false });
			setSlashToken(null);
			setSlashDismissed(true);
			return;
		}
		if (command.source === "skill" && command.skillId && token) {
			options.editorRef.current?.insertReference(token.start, token.end, {
				type: "skill",
				id: command.skillId,
				label: skillLabel(command.name),
			});
			setSlashToken(null);
			setSlashDismissed(true);
			return;
		}
		const standaloneInline =
			allowInline &&
			token !== null &&
			token.start === 0 &&
			text.slice(token.end).trim() === "" &&
			command.source === "builtin" &&
			new Set(["compact", "settings"]).has(command.name);
		if (standaloneInline) {
			options.setText("");
			const sessionId = await options.ensureSession();
			if (!sessionId) {
				options.showFeedback(t("slash.feedback.noSession"), "warn");
				return;
			}
			setSlashToken(null);
			try {
				await options.runSlashCommand(`/${command.name}`, sessionId);
			} catch (err) {
				options.setError(err instanceof Error ? err.message : String(err));
			}
			return;
		}
		options.setSlashCommand(command.name);
		setSlashToken(null);
		if (token) options.editorRef.current?.replaceText(token.start, token.end, "");
		setSlashDismissed(true);
		requestAnimationFrame(() => {
			options.editorRef.current?.focus("end");
		});
	};

	/** 按下标选中菜单项（无匹配时落回正常发送） */
	const handleSlashPickByIndex = (index: number) => {
		const flat = filterCommands(slashCommands, slashQuery, t);
		const command = flat[Math.min(index, flat.length - 1)] ?? undefined;
		if (command) {
			void confirmCommand(command);
		} else {
			void options.handleSend();
		}
	};

	/** Tab 补全：确认选中命令为胶囊（不触发内置立即执行），菜单随之关闭 */
	const handleSlashTabComplete = () => {
		const flat = filterCommands(slashCommands, slashQuery, t);
		const command = flat[Math.min(slashSelected, flat.length - 1)] ?? flat[0];
		if (!command) return;
		void confirmCommand(command, { allowInline: false });
	};

	/** 胶囊弹回文本（空文本 Backspace/Delete，或 Esc）：命令以 "/cmd " 拼回开头，等待继续编辑 */
	const restoreSlashPill = (e: React.KeyboardEvent<HTMLDivElement>) => {
		e.preventDefault();
		const cmd = options.slashCommand;
		options.setSlashCommand(null);
		if (cmd) options.editorRef.current?.replaceText(0, 0, `/${cmd} `);
		setSlashToken(null);
		setSlashDismissed(true);
		requestAnimationFrame(() => {
			options.editorRef.current?.focus("end");
		});
	};

	/** 斜杠菜单键盘导航；消费事件返回 true（菜单开 = token 有效 = 无参数，Enter/Tab 均为确认选中） */
	const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): boolean => {
		if (!slashOpen) return false;
		if (e.key === "Tab") {
			e.preventDefault();
			handleSlashTabComplete();
			return true;
		}
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			const count = filterCommands(slashCommands, slashQuery, t).length;
			const step = e.key === "ArrowDown" ? 1 : -1;
			if (count > 0) setSlashSelected((s) => (Math.min(s, count - 1) + step + count) % count);
			return true;
		}
		if (e.key === "Escape") {
			e.preventDefault();
			setSlashDismissed(true);
			return true;
		}
		if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
			e.preventDefault();
			handleSlashPickByIndex(slashSelected);
			return true;
		}
		return false;
	};

	return {
		slashCommands,
		slashSelected,
		setSlashSelected,
		slashOpen,
		slashQuery,
		slashDismissed,
		setSlashDismissed,
		updateToken,
		handleSlashPick: (command: SlashCommandInfo) => confirmCommand(command),
		handleSlashPickByIndex,
		restoreSlashPill,
		handleKeyDown,
	};
}

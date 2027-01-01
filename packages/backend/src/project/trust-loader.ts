import { join } from "node:path";
import type {
	InlineExtension,
	LoadSkillsResult,
	McpExtensionOptions,
	McpRuntimeSnapshot,
	ProjectTrustStore,
	ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import { DefaultResourceLoader, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { agentDocsPrompt, SCHEDULE_SKILL } from "../agent-docs";
import { createLogger } from "../log";
import { MEDIA_PRESENTATION_PROMPT } from "../media-prompt";
import type { PermissionConfirm, PermissionModeRef } from "../permissions/extension";
import { bindComposerInputBridge, createComposerInputBridge } from "../session/composer-input";
import { builtinExtensions } from "./builtin-extensions";
import { SessionSkills, SkillManagement } from "./skill-management";
import { resolveProjectTrust, type TrustOptionInternal } from "./trust";

const log = createLogger("backend");

/** Let the SDK finish de-duplication before filtering, without discarding its diagnostics. */
class SkillResourceLoader extends DefaultResourceLoader {
	readonly selection: SessionSkills;

	constructor(management: SkillManagement, options: ConstructorParameters<typeof DefaultResourceLoader>[0]) {
		super(options);
		this.selection = new SessionSkills(management, options.additionalSkillPaths ?? []);
	}

	override async reload(options?: Parameters<DefaultResourceLoader["reload"]>[0]): Promise<void> {
		await super.reload(options);
		this.selection.discover(super.getSkills().skills, true);
	}

	override extendResources(paths: Parameters<DefaultResourceLoader["extendResources"]>[0]): void {
		super.extendResources(paths);
		if (paths.skillPaths?.length) {
			this.selection.discover(super.getSkills().skills, false);
		}
	}

	override getSkills(): LoadSkillsResult {
		return this.selection.snapshot(super.getSkills());
	}
}

/**
 * 内置扩展注册顺序（**这段顺序就是语义，别调换**）：同组内**先注册者赢**
 * （`getAllRegisteredTools()` 里 `if (!toolsByName.has(name)) set(…)`）——所以我们先、官方内置后，
 * 我们（权限门控 / 蒸发 / todo-reminder / channel-watch）才能赢同名。
 * 另一面：我们**不**标 `replaceable`，官方三个内置都标了 —— 将来官方内置若真与我们同名
 * （如 1.1 加了官方 `todo`），被 `omitReplacedExtensions` 挤出局的是官方那个，不是我们。
 * 有单测锁这条顺序（`test/builtin-extensions.test.ts`）。
 */
export function composeExtensionFactories(
	ours: InlineExtension[],
	deps: {
		openUrl?: (url: string) => void | Promise<void>;
		mcpObserver?: () => (snapshot: McpRuntimeSnapshot) => void;
		mcpConnectionHost?: McpExtensionOptions["connectionHost"];
	},
): InlineExtension[] {
	return [...ours, ...builtinExtensions(deps)];
}

/** 内置扩展注册编排（cwd + 会话的 confirm 通道 + 权限模式引用拼装 todo-reminder/权限门控/视觉代理；开关逻辑在调用方） */
export type ExtensionFactoryBuilder = (
	cwd: string,
	confirm: PermissionConfirm | undefined,
	modeRef?: PermissionModeRef,
) => InlineExtension[];

/**
 * 项目资源加载器（对齐 CLI main.js:533-570 的两阶段加载）：
 * 先 projectTrusted=false 只加载用户级资源 → 解析项目信任 → 按结果重载。
 * 不信任时项目级 settings/extensions/skills/prompts/themes 不加载。
 */
export class ProjectResourceLoader {
	private readonly skillManagement = new SkillManagement(getAgentDir());

	constructor(
		private readonly deps: {
			trustStore: ProjectTrustStore;
			/** 信任未决时弹窗询问（TrustGate.ask） */
			ask: (cwd: string, options: TrustOptionInternal[]) => Promise<number | undefined>;
			/** 是否存在信任 UI 处理器（无 UI 时 ask 一律视为不信任） */
			canAsk: () => boolean;
			/** 按会话的 confirm 通道拼装内置扩展（开关逻辑在调用方） */
			buildExtensions: ExtensionFactoryBuilder;
			/** false 时所有项目自动信任（无人值守场景） */
			projectTrust?: boolean;
			agentDocsDir?: string;
			builtinSkillsDir?: string;
			loadScheduleSkill?: () => LoadSkillsResult | undefined;
			/** 桌面端集成：提示段落与 SDK 发现的 APPEND_SYSTEM.md 合并，额外技能目录透传。 */
			desktopIntegration?: {
				appendSystemPrompt: string[];
				additionalSkillPaths: string[];
			};
			/** 官方内置扩展（codemode/tool-search/mcp）的 OAuth 授权页打开方式（桌面端 = shell.openExternal） */
			openUrl?: (url: string) => void | Promise<void>;
			mcpConnectionHost?: McpExtensionOptions["connectionHost"];
		},
	) {}

	/**
	 * 两阶段加载。askTrust=false 时信任未决按不信任处理（不弹窗）：draft 拉斜杠命令等
	 * 只读场景用，弹窗已在选目录时经 ensureTrust 前置。
	 */
	async load(
		cwd: string,
		options?: {
			askTrust?: boolean;
			confirm?: PermissionConfirm;
			modeRef?: PermissionModeRef;
			mcpObserver?: () => (snapshot: McpRuntimeSnapshot) => void;
		},
	): Promise<{
		settingsManager: SettingsManager;
		resourceLoader: DefaultResourceLoader;
	}> {
		await this.skillManagement.ready;
		const agentDir = getAgentDir();
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const composer = createComposerInputBridge();
		const packagedSkills = [
			...(this.deps.desktopIntegration?.additionalSkillPaths ?? []),
			...(this.deps.builtinSkillsDir ? [this.deps.builtinSkillsDir] : []),
		];
		const resourceLoader = new SkillResourceLoader(this.skillManagement, {
			cwd,
			agentDir,
			settingsManager,
			extensionFactories: [
				...composeExtensionFactories(this.deps.buildExtensions(cwd, options?.confirm, options?.modeRef), {
					openUrl: this.deps.openUrl,
					mcpObserver: options?.mcpObserver,
					mcpConnectionHost: this.deps.mcpConnectionHost,
				}),
				composer.extension,
			],
			additionalSkillPaths: packagedSkills,
			// Local scheduling uses the installed manual, never a same-name project copy. On other hosts
			// leave user skills alone and hide only the inapplicable packaged manual.
			skillsOverride: (base) => {
				const packagePath = this.deps.builtinSkillsDir && join(this.deps.builtinSkillsDir, SCHEDULE_SKILL);
				const builtin = settingsManager.isProjectTrusted() ? this.deps.loadScheduleSkill?.() : undefined;
				if (!builtin)
					return { ...base, skills: base.skills.filter((skill) => skill.baseDir !== packagePath) };
				return {
					skills: [...base.skills.filter(({ name }) => name !== SCHEDULE_SKILL), ...builtin.skills],
					diagnostics: [...base.diagnostics, ...builtin.diagnostics],
				};
			},
			// appendSystemPrompt 会替换文件发现；override 在发现后合并，保留 SDK 信任/优先级规则。
			appendSystemPromptOverride: (base) => [
				...(this.deps.desktopIntegration?.appendSystemPrompt ?? []),
				...agentDocsPrompt(this.deps.agentDocsDir),
				MEDIA_PRESENTATION_PROMPT,
				...base,
			],
		});
		bindComposerInputBridge(resourceLoader, composer);
		if (this.deps.projectTrust === false) {
			settingsManager.setProjectTrusted(true);
			await resourceLoader.reload();
			return { settingsManager, resourceLoader };
		}
		await resourceLoader.reload({
			resolveProjectTrust: async () => {
				const trusted = await resolveProjectTrust({
					cwd,
					trustStore: this.deps.trustStore,
					defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
					askUser:
						options?.askTrust !== false && this.deps.canAsk()
							? (dir, opts) => this.deps.ask(dir, opts)
							: undefined,
				});
				log.info("project trust resolved", cwd, { trusted });
				return trusted;
			},
		});
		return { settingsManager, resourceLoader };
	}

	sessionSkills(loader: ResourceLoader): SessionSkills | undefined {
		return loader instanceof SkillResourceLoader && loader.selection.management === this.skillManagement
			? loader.selection
			: undefined;
	}

	/**
	 * 项目信任前置决策（添加项目/切换 draft cwd 时由 renderer 调用）：未决则经
	 * TrustGate 弹窗，结果落 trust.json；此后 draft 拉命令与建会话都命中缓存，不再弹窗。
	 */
	async ensureTrust(cwd: string): Promise<boolean> {
		const settingsManager = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: false });
		const trusted = await resolveProjectTrust({
			cwd,
			trustStore: this.deps.trustStore,
			defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
			askUser: this.deps.canAsk() ? (dir, o) => this.deps.ask(dir, o) : undefined,
		});
		log.info("project trust ensured", cwd, { trusted });
		return trusted;
	}
}

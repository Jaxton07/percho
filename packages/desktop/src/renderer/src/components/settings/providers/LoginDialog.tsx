import type { LoginAuthPrompt } from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../../i18n";
import { useProviderLoginStore } from "../../../stores/provider-login";
import { CheckIcon, CopyIcon } from "../../icons";
import { Button } from "../../ui/Button";
import { Tooltip } from "../../ui/Tooltip";

/**
 * 交互登录对话框：渲染 backend LoginService 桥接来的 AuthInteraction 事件。
 * 状态机：auth_url（自动开浏览器 + 手动粘贴兜底）/ device_code（验证码 + SDK 轮询）/
 * select·text·manual_code 提示 / progress·info 状态行 / error 保留展示。
 * 覆盖两种形态：OAuth 订阅登录 + api_key 交互登录（如 Google Vertex 的 ADC/服务账号）。
 * SDK 提示文案为英文原文（provider 自带），对话框框架文案走 i18n。
 */
export function LoginDialog() {
	const t = useT();
	const login = useProviderLoginStore((s) => s.login);
	const respond = useProviderLoginStore((s) => s.respondLoginPrompt);
	const cancel = useProviderLoginStore((s) => s.cancelProviderLogin);
	const dismiss = useProviderLoginStore((s) => s.dismissLogin);

	// 卸载清理 = 关闭设置弹窗（ProvidersPanel 随 SettingsDialog 整树卸载）时取消进行中流程：
	// 有活跃流程且非 error 态 → invoke 取消；error 态保留（对话框重开后仍展示错误）。login 状态无条件清空。
	// （LoginDialog 恒挂载于 ProvidersPanel，login 为 null 时渲染 null 不卸载组件，本 effect 只在真卸载时跑）
	useEffect(
		() => () => {
			const s = useProviderLoginStore.getState();
			if (s.login && !s.login.error) s.cancelProviderLogin();
			useProviderLoginStore.setState({ login: null });
		},
		[],
	);

	if (!login) return null;
	const { pendingPrompt, deviceCode, authUrl, infoLinks } = login;
	const prompt = pendingPrompt?.prompt;

	// 必须 portal 到 body：本组件挂在 ProvidersPanel 里，而设置弹窗右列是滚动容器且带 `.edge-fade`
	// （mask）。mask 会把它内部画的东西全裁在容器盒里 —— 不 portal 的话这个 `fixed inset-0` 蒙层
	// 只盖住右列（顶栏/左导航不暗），弹窗卡片左半边也会被裁掉（实测踩过，见 docs/PITFALLS.md）。
	return createPortal(
		<div className="fixed inset-0 z-[60] flex items-center justify-center bg-ink/20" role="dialog" aria-modal>
			<div className="w-[440px] rounded-xl bg-surface p-4 shadow-dialog">
				<h3 className="text-ui-14 leading-[calc(1.25_/_0.875)] font-semibold text-ink">
					{t(login.loginKind === "apiKey" ? "settings.login.apiKeyTitle" : "settings.login.title", {
						name: login.providerName,
					})}
				</h3>

				{/* 设备码：验证码 + 验证链接，SDK 侧自行轮询 */}
				{deviceCode && (
					<div className="mt-3 rounded-lg bg-hover px-3 py-2.5">
						<p className="text-ui-11 text-ink-faint">{t("settings.login.deviceCodeHint")}</p>
						<p className="mt-1 select-all text-center font-mono text-ui-18 leading-[calc(1.75_/_1.125)] font-semibold tracking-widest text-ink">
							{deviceCode.userCode}
						</p>
						<LoginLink key={deviceCode.verificationUri} url={deviceCode.verificationUri} centered />
						{deviceCode.expiresInSeconds ? (
							<p className="mt-1 text-center text-ui-10 text-ink-faint">
								{t("settings.login.deviceCodeExpires", {
									minutes: Math.ceil(deviceCode.expiresInSeconds / 60),
								})}
							</p>
						) : null}
					</div>
				)}

				{/* 浏览器授权：已自动打开，URL 可点击/复制兜底 */}
				{authUrl && (
					<div className="mt-3 rounded-lg bg-hover px-3 py-2.5">
						<p className="text-ui-11 text-ink-2">{t("settings.login.browserHint")}</p>
						<LoginLink key={authUrl.url} url={authUrl.url} />
						{login.callbackUnavailable && (
							<p className="mt-1 text-ui-11 text-ink-2">{t("settings.login.callbackUnavailable")}</p>
						)}
						{authUrl.instructions && <p className="mt-1 text-ui-10 text-ink-faint">{authUrl.instructions}</p>}
					</div>
				)}

				{/* 选择提示（如 codex 的浏览器/设备码二选一） */}
				{prompt?.type === "select" && (
					<div className="mt-3">
						<p className="text-ui-12 text-ink-2">{prompt.message}</p>
						<div className="mt-2 flex flex-col items-stretch gap-1.5">
							{prompt.options.map((option) => (
								<Button
									key={option.id}
									variant="primary"
									className="justify-start text-left"
									onClick={() => respond(option.id)}
								>
									{option.label}
									{option.description && (
										<span className="ml-1 text-ui-11 opacity-70">{option.description}</span>
									)}
								</Button>
							))}
						</div>
					</div>
				)}

				{/* 输入提示（manual_code / text / secret）；key=promptId 换提示时重挂载重置输入 */}
				{prompt && prompt.type !== "select" && pendingPrompt && (
					<PromptInput key={pendingPrompt.promptId} prompt={prompt} onSubmit={respond} />
				)}

				{/* info 链接 */}
				{infoLinks && infoLinks.length > 0 && (
					<div className="mt-2 flex flex-wrap gap-2">
						{infoLinks.map((link) => (
							<button
								key={link.url}
								type="button"
								className="text-ui-11 text-ink-dim underline underline-offset-2 hover:text-ink"
								onClick={() => void window.pi.openExternal({ url: link.url })}
							>
								{link.label ?? link.url}
							</button>
						))}
					</div>
				)}

				{/* 状态行：等待中 spinner + 最新 progress/info 文案 */}
				{!login.error && (
					<div className="mt-3 flex items-center gap-2 text-ui-11 text-ink-faint">
						<span className="h-3 w-3 shrink-0 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" />
						<span className="truncate">
							{login.statusLine ??
								t(
									login.loginKind === "apiKey"
										? "settings.login.waitingInteractive"
										: "settings.login.waiting",
								)}
						</span>
					</div>
				)}

				{login.error && (
					<p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-ui-12 break-all text-red-600">
						{t("settings.login.failed")}：{login.error}
					</p>
				)}

				<div className="mt-4 flex justify-end">
					{login.error ? (
						<Button variant="primary" onClick={dismiss}>
							{t("common.close")}
						</Button>
					) : (
						<Button onClick={cancel}>{t("common.cancel")}</Button>
					)}
				</div>
			</div>
		</div>,
		document.body,
	);
}

function LoginLink({ url, centered = false }: { url: string; centered?: boolean }) {
	const t = useT();
	const [copied, setCopied] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(url);
			setCopied(true);
			clearTimeout(timer.current);
			timer.current = setTimeout(() => setCopied(false), 1800);
		} catch {
			setCopied(false);
		}
	};
	const label = t(copied ? "settings.login.linkCopied" : "settings.login.copyLink");
	return (
		<div className="mt-1 flex items-center gap-1">
			<button
				type="button"
				className={`min-w-0 flex-1 truncate text-ui-11 text-ink-dim underline underline-offset-2 hover:text-ink ${centered ? "text-center" : "text-left font-mono"}`}
				onClick={() => void window.pi.openExternal({ url })}
			>
				{url}
			</button>
			<Tooltip label={label} align="end" zIndex={70}>
				<button
					type="button"
					aria-label={label}
					className="rounded p-1 text-ink-faint hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink-faint"
					onClick={() => void copy()}
				>
					{copied ? <CheckIcon /> : <CopyIcon />}
				</button>
			</Tooltip>
		</div>
	);
}

/** 输入提示（manual_code / text / secret）：本地输入态随 promptId 重挂载重置 */
function PromptInput({
	prompt,
	onSubmit,
}: {
	prompt: Exclude<LoginAuthPrompt, { type: "select" }>;
	onSubmit: (value: string) => void;
}) {
	const t = useT();
	const [input, setInput] = useState("");
	const inputRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		inputRef.current?.focus();
	}, []);
	// secret 不许空提交（key 无空值语义）；text/manual_code 允许空（CLI 语义：回车=空串，
	// 如 Bedrock credential-chain 的 "press Enter to continue"、Vertex 的 project/location）
	const allowEmpty = prompt.type !== "secret";
	const submit = () => {
		if (!allowEmpty && !input.trim()) return;
		onSubmit(input.trim());
	};

	return (
		<div className="mt-3">
			<p className="text-ui-12 text-ink-2">{prompt.message}</p>
			<div className="mt-2 flex items-center gap-2">
				<input
					ref={inputRef}
					type={prompt.type === "secret" ? "password" : "text"}
					className="min-w-0 flex-1 rounded-lg border border-border px-2.5 py-1.5 text-ui-12 outline-none focus:border-ink-faint"
					placeholder={prompt.placeholder}
					value={input}
					onChange={(e) => setInput(e.target.value)}
					onKeyDown={(e) => e.key === "Enter" && submit()}
				/>
				<Button variant="primary" onClick={submit} disabled={!allowEmpty && !input.trim()}>
					{t("settings.login.submit")}
				</Button>
			</div>
		</div>
	);
}

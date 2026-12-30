import { accessSync, constants } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { app } from "electron";
import type { Plugin } from "esbuild";

async function importEsbuild(): Promise<typeof import("esbuild")> {
	if (!app.isPackaged) return import("esbuild");
	const windows = process.platform === "win32";
	const binary = join(process.resourcesPath, "ui-plugin-compiler", windows ? "esbuild.exe" : "esbuild");
	// esbuild 会在配置的文件缺失时回退到 npm 平台包；安装包必须使用自己的编译器。
	accessSync(binary, windows ? constants.R_OK : constants.X_OK);

	// esbuild 0.25.x 在模块求值时缓存 env。升级时重核；恢复 env 避免影响其他版本和子进程。
	const prev = process.env.ESBUILD_BINARY_PATH;
	process.env.ESBUILD_BINARY_PATH = binary;
	try {
		return await import("esbuild");
	} finally {
		if (prev === undefined) delete process.env.ESBUILD_BINARY_PATH;
		else process.env.ESBUILD_BINARY_PATH = prev;
	}
}

const ESBUILD_IDLE_MS = 5_000;
let activeBuilds = 0;
let idleTimer: NodeJS.Timeout | undefined;
let esbuildPromise: Promise<typeof import("esbuild")> | undefined;
/** internal：导出仅供 build-env.test.ts 验证 env 现场恢复 */
export function loadEsbuild(): Promise<typeof import("esbuild")> {
	esbuildPromise ??= importEsbuild();
	return esbuildPromise;
}

/**
 * 宿主 API 暴露面（四个虚拟模块的 shim 重写目标 = window.PerchoUI）。
 * 与 renderer 的 plugins/host-api.ts、Phase 2 的 resources/ui-plugins/percho-ui.d.ts
 * **逐名一致**（agent 写代码的类型来源就是 percho-ui.d.ts，错一个名字 agent 就会写出跑不起来的插件）。
 * 新增暴露 = 改这三处 + host-api.ts + shim + percho-ui.d.ts，同步进行。
 */
const SHIMS: Record<string, string> = {
	// react：整个命名空间对象给到插件（与宿主同一实例）
	react: `
const R = window.PerchoUI.React;
export default R;
export const { Children, Component, Fragment, PureComponent, StrictMode, Suspense,
  cloneElement, createContext, createElement, createRef, forwardRef, isValidElement,
  lazy, memo, startTransition, use, useActionState, useCallback, useContext,
  useDebugValue, useDeferredValue, useEffect, useId, useImperativeHandle,
  useInsertionEffect, useLayoutEffect, useMemo, useOptimistic, useReducer, useRef,
  useState, useSyncExternalStore, useTransition, version } = R;`,
	// react/jsx-runtime：jsx automatic runtime 自动 import 这个 specifier，同样被重写
	"react/jsx-runtime": `
const J = window.PerchoUI.jsxRuntime;
export const { jsx, jsxs, Fragment } = J;`,
	// react-dom（一般不需要；给了 createPortal 足以做弹层）
	"react-dom": `
const D = window.PerchoUI.ReactDOM;
export default D;
export const { createPortal, flushSync } = D;`,
	// @percho/plugin-api：宿主精选子集
	"@percho/plugin-api": `
const A = window.PerchoUI;
export default A;
export const { version, components, helpers, hooks, stores } = A;
export const { Button, Dropdown, Tooltip, Markdown, ImagePreview } = A.components;
export const { summarizeArgs, displayToolName, subscribeTaskOutcome } = A.helpers;
export const { useT, useContextUsage, useQuota, useLanguage, usePluginState, usePluginFeed, useHostData } = A.hooks;
export const { useTranscriptStore, useSessionsStore, useUiStore, useProjectsStore, useSettingsStore, useUiPreferencesStore } = A.stores;`,
};

/**
 * externals 重写：react / react/jsx-runtime / react-dom / @percho/plugin-api
 * 重定向到 percho-external namespace，onLoad 返回从 window.PerchoUI 再导出的 shim。
 * 产物里不允许出现任何裸导入符（sandbox renderer 无 import map、无 node_modules 解析）。
 */
const perchoExternalsPlugin: Plugin = {
	name: "percho-externals",
	setup(build) {
		build.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom|@percho\/plugin-api)$/ }, (args) => ({
			path: args.path,
			namespace: "percho-external",
		}));
		build.onLoad({ filter: /.*/, namespace: "percho-external" }, (args) => ({
			contents: SHIMS[args.path],
			loader: "js",
		}));
	},
};

/**
 * 静态资产 loader：插件可相对路径导入图片与音频（例 `import idleUrl from "./assets/idle.png"`、
 * `import chimeUrl from "./assets/done.mp3"`），esbuild 打成 data URL 内联进产物
 * （CSP img-src / media-src 均放行 data:）。非相对路径仍走裸导入拦截。
 * 音频体积注意：几秒语音的 mp3/m4a 约几十 KB，wav 动辄几 MB，建议有损格式。
 */
const ASSET_LOADERS: Record<string, "dataurl"> = {
	".png": "dataurl",
	".webp": "dataurl",
	".gif": "dataurl",
	".jpg": "dataurl",
	".jpeg": "dataurl",
};
const AUDIO_MIME_TYPES: Record<string, string> = {
	".mp3": "audio/mpeg",
	".m4a": "audio/mp4",
	".aac": "audio/aac",
	".ogg": "audio/ogg",
	".wav": "audio/wav",
};

// esbuild's dataurl loader can emit application/octet-stream for audio;
// Chromium rejects that MIME type for a data: URL in an audio element.
const audioAssetsPlugin: Plugin = {
	name: "percho-audio-assets",
	setup(build) {
		const extensions = Object.keys(AUDIO_MIME_TYPES).map((ext) => ext.slice(1));
		const filter = new RegExp(`\\.(${extensions.join("|")})$`);
		build.onLoad({ filter, namespace: "file" }, async ({ path }) => {
			const data = (await readFile(path)).toString("base64");
			const url = `data:${AUDIO_MIME_TYPES[extname(path)]};base64,${data}`;
			return { contents: `export default ${JSON.stringify(url)};`, loader: "js" };
		});
	},
};

/**
 * 构建一个插件：src → dist/index.js（bundle + externals 重写）。
 * 失败时返回首条错误的 text + location 拼成的单行字符串（旧产物保留，调用方决定是否继续生效）。
 */
export async function buildPlugin(
	pluginDir: string,
	mainEntry: string,
	options?: { outDir?: string; inMemory?: boolean },
): Promise<{ ok: true; code?: string } | { ok: false; error: string }> {
	// 免确认的内置插件只使用当前进程构建的内存产物。
	const outDir = options?.outDir ?? join(pluginDir, "dist");
	let compiler: typeof import("esbuild") | undefined;
	try {
		compiler = await loadEsbuild();
		clearTimeout(idleTimer);
		activeBuilds++;
		const result = await compiler.build({
			write: !options?.inMemory,
			entryPoints: [join(pluginDir, mainEntry)],
			bundle: true,
			format: "esm",
			outfile: join(outDir, "index.js"),
			jsx: "automatic", // 自动 runtime → import 自 react/jsx-runtime，同样被重写
			platform: "browser",
			target: "chrome140",
			sourcemap: false,
			minify: false, // 方便用户/排查
			logLevel: "silent", // 错误由我们捕获结构化，不打 console
			loader: ASSET_LOADERS,
			plugins: [perchoExternalsPlugin, audioAssetsPlugin],
		});
		if (options?.inMemory) {
			const output = result.outputFiles?.find((file) => file.path === join(outDir, "index.js"));
			if (!output) return { ok: false, error: "Missing bundled UI plugin output" };
			return { ok: true, code: output.text };
		}
		return { ok: true };
	} catch (err) {
		const esbuildErr = err as {
			errors?: { text?: string; location?: { file?: string; line?: number; column?: number } }[];
		};
		const first = esbuildErr.errors?.[0];
		const text = first?.text ?? String(err);
		const location = first?.location
			? ` (${first.location.file}:${first.location.line}:${first.location.column})`
			: "";
		return { ok: false, error: `${text}${location}`.replace(/\n/g, " ").slice(0, 500) };
	} finally {
		if (compiler && --activeBuilds === 0) {
			// 只停服务，保留首次导入时捕获的随包编译器路径；下次 build 会自动重启。
			const { stop } = compiler;
			idleTimer = setTimeout(async () => {
				try {
					await stop();
				} catch {
					console.warn("Failed to stop idle UI plugin compiler");
				}
			}, ESBUILD_IDLE_MS).unref();
		}
	}
}

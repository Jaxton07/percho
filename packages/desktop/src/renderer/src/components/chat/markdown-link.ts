/** Markdown 链接不能按 app 页面 URL 解析：相对文件路径必须交给会话 cwd。 */
export type MarkdownLink =
	| { kind: "external"; url: string }
	| { kind: "file"; target: string }
	| { kind: "network-share"; target: string; path: string }
	| { kind: "anchor" }
	| { kind: "unsupported" };

// Markdown serializes backslashes as %5C. Require exactly one root separator, not x:// or //host.
const windowsDrivePath = /^[a-z]:(?:[\\/]|%(?:5c|2f))(?![\\/]|%(?:5c|2f))/i;
const windowsSharePrefix = /^(?:\\|%5c){2}/i;

export function hasNetworkPathPrefix(target: string): boolean {
	return /^(?:[\\/]|%5c|%2f){2}/i.test(target);
}

function networkSharePath(target: string): string | undefined {
	if (!windowsSharePrefix.test(target)) return;
	try {
		const path = decodeURIComponent(target);
		const [server, share, ...rest] = path.slice(2).split("\\");
		if (!server || !/^[a-z\d][a-z\d._-]*$/i.test(server) || !share) return;
		if ([share, ...rest].some((part) => !part || /[/<>:"|?*\p{Cc}\p{Cf}]|[. ]$/u.test(part))) return;
		return path;
	} catch {
		return;
	}
}

export function classifyMarkdownLink(href: string, { allowWindowsDrive = false } = {}): MarkdownLink {
	const target = href.trim();
	if (!target) return { kind: "unsupported" };
	if (target.startsWith("#")) return { kind: "anchor" };
	if (/^https?:\/\//i.test(target)) return { kind: "external", url: target };
	if (allowWindowsDrive && windowsDrivePath.test(target)) return { kind: "file", target };
	if (hasNetworkPathPrefix(target)) {
		const path = networkSharePath(target);
		return path ? { kind: "network-share", target, path } : { kind: "unsupported" };
	}
	// 不能把其它协议送进 shell.openPath（更不能在 app 内导航）。
	if (/^[a-z][a-z\d+.-]*:/i.test(target) && !/^file:\/\//i.test(target)) {
		return { kind: "unsupported" };
	}
	return { kind: "file", target };
}

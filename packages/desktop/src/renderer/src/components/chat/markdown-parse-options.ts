import type { NodeRendererProps } from "markstream-react";
import { hasNetworkPathPrefix } from "./markdown-link";

export const markdownParseOptions: NonNullable<NodeRendererProps["parseOptions"]> = {
	postTransformTokens: (tokens) =>
		tokens.map(function stripNetworkImages(token): typeof token {
			if (
				token.type === "image" &&
				hasNetworkPathPrefix(token.attrs?.find(([key]) => key === "src")?.[1] ?? "")
			) {
				return { ...token, type: "text", children: null };
			}
			if (token.children?.some((child) => child.type === "image" || child.children)) {
				token.children = token.children.map(stripNetworkImages);
			}
			if (token.type !== "fence") return token;
			// 流式游标停在围栏首行（如 ```ma）时 info 仍是半截语言名，直接传给 Shiki 会抛错并让代码块永久退化为无框 pre。
			if (token.meta?.closed !== true && !token.content) {
				return token.info ? { ...token, info: "" } : token;
			}
			// 围栏代码的行结束符会被 Monaco 算成额外一行；只去掉一次，保留主动留的空行。
			// 流式尚未闭合时保留换行，下一段内容可能继续写入该行。
			if (token.meta?.closed !== true || !token.content) return token;
			return { ...token, content: token.content.replace(/\r?\n$/, "") };
		}),
};

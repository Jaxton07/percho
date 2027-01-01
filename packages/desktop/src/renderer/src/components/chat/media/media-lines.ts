import { mediaType } from "@percho/shared";
import type { ParagraphNode, ParsedNode, ParseOptions } from "stream-markdown-parser";
import { classifyMarkdownLink } from "../markdown-link";
import { markdownParseOptions } from "../markdown-parse-options";

export function mediaFile(href: unknown, { allowWindowsDrive = false } = {}) {
	return typeof href === "string" && classifyMarkdownLink(href, { allowWindowsDrive }).kind === "file"
		? mediaType(href)
		: undefined;
}

// Streaming nodes can be missing the destination or raw text until the closing parenthesis.
export function mediaReference(node?: ParsedNode) {
	if (!node || node.loading) return;
	if (node.type === "link" && "href" in node && typeof node.href === "string") {
		if ("children" in node && Array.isArray(node.children) && node.children.some((c) => c.type === "image"))
			return;
		return {
			target: node.href,
			label: "text" in node && typeof node.text === "string" ? node.text : node.href,
		};
	}
	if (node.type === "image" && "src" in node && typeof node.src === "string")
		return { target: node.src, label: "alt" in node && typeof node.alt === "string" ? node.alt : node.src };
}

export function pictureGroup(parts: ParsedNode[], { allowWindowsDrive = false } = {}) {
	const pictures = [];
	for (const part of parts) {
		if (
			part.type === "hardbreak" ||
			(part.type === "text" && typeof part.raw === "string" && !part.raw.trim())
		)
			continue;
		const ref = mediaReference(part);
		if (
			!ref ||
			!mediaFile(ref.target, {
				allowWindowsDrive: allowWindowsDrive && part.type === "image",
			})?.startsWith("image/")
		)
			return;
		pictures.push(ref);
	}
	return pictures.length ? pictures : undefined;
}

function pictures(node: ParsedNode | undefined, allowWindowsDrive: boolean): node is ParagraphNode {
	return (
		node?.type === "paragraph" &&
		"children" in node &&
		Array.isArray(node.children) &&
		!!pictureGroup(node.children, { allowWindowsDrive })
	);
}

function createMediaParseOptions(allowWindowsDrive: boolean) {
	return {
		...markdownParseOptions,
		postTransformNodes(nodes) {
			const blocks: ParsedNode[] = [];
			for (let i = 0; i < nodes.length; ) {
				const node = nodes[i++];
				if (!node) continue;
				if (!pictures(node, allowWindowsDrive)) {
					blocks.push(node);
					continue;
				}
				const group = [node];
				let next = nodes[i];
				while (pictures(next, allowWindowsDrive)) {
					group.push(next);
					next = nodes[++i];
				}
				blocks.push(
					group.length === 1
						? node
						: {
								...node,
								raw: group.map((n) => n.raw).join("\n\n"),
								children: group.flatMap((n) => n.children),
							},
				);
			}
			return blocks;
		},
		// Split only whole media lines. Keep prose, nested markup, code and list structure intact.
		postTransformTokens(tokens) {
			const base = markdownParseOptions.postTransformTokens?.(tokens) ?? tokens;
			return base.flatMap((token, i) => {
				const open = base[i - 1],
					close = base[i + 1];
				const parts = token.children;
				if (
					token.type !== "inline" ||
					!parts ||
					open?.type !== "paragraph_open" ||
					close?.type !== "paragraph_close" ||
					!token.content?.includes("\n") ||
					!parts.some((p) => p.type === "link_open" || p.type === "image")
				)
					return [token];
				const lines = token.content.split("\n");
				const breaks: number[] = [];
				let depth = 0;
				for (const [index, part] of parts.entries()) {
					depth += part.nesting ?? 0;
					if (part.type === "softbreak" || part.type === "hardbreak") {
						if (depth) return [token];
						breaks.push(index);
					}
				}
				if (lines.length !== breaks.length + 1) return [token];
				const cuts = new Set<number>();
				for (let line = 0; line < lines.length; line++) {
					const row = parts
						.slice((breaks[line - 1] ?? -1) + 1, breaks[line])
						.filter((p) => p.type !== "text" || p.content?.trim());
					const image = row.length === 1 && row[0]?.type === "image" ? row[0] : undefined;
					const link = row.find((p) => p.type === "link_open");
					const href = image
						? image.attrs?.find(([k]) => k === "src")?.[1]
						: link?.attrs?.find(([k]) => k === "href")?.[1];
					if (
						!href ||
						(!image &&
							(row.at(-1)?.type !== "link_close" || row.filter((p) => p.type === "link_open").length !== 1))
					)
						continue;
					if (
						((image || row[0] === link) &&
							mediaFile(href, { allowWindowsDrive: allowWindowsDrive && Boolean(image) })) ||
						(row[0]?.type === "image" && row[1] === link && href.includes("#t="))
					) {
						if (line) cuts.add(line);
						if (line < lines.length - 1) cuts.add(line + 1);
					}
				}
				if (!cuts.size) return [token];
				let start = 0;
				const chunks: typeof tokens = [];
				for (const end of [...cuts, lines.length]) {
					if (start) chunks.push({ ...close }, { ...open });
					chunks.push({
						...token,
						content: lines.slice(start, end).join("\n"),
						children: parts.slice((breaks[start - 1] ?? -1) + 1, breaks[end - 1]),
					});
					start = end;
				}
				return chunks;
			});
		},
	} satisfies ParseOptions;
}

export const mediaParseOptions = createMediaParseOptions(false);
export const mediaParseOptionsWithWindowsDrive = createMediaParseOptions(true);

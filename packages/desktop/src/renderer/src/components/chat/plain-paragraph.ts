import type { NodeRendererProps } from "markstream-react";

// Long inline formatting contexts make Chromium serialize tens of thousands of
// line boxes together. Keep each sentence intact and avoid tiny trailing groups.
function proseParts(content: string) {
	const size = 32 * 1024;
	if (content.length < 1024 * 1024 || content.includes("  ")) return [content];
	const parts: string[] = [];
	const boundary = /[.!?] |[。！？] ?/gu;
	let start = 0;
	while (start + 2 * size < content.length) {
		boundary.lastIndex = start + size;
		if (!boundary.test(content) || boundary.lastIndex > content.length - size) break;
		parts.push(content.slice(start, boundary.lastIndex));
		start = boundary.lastIndex;
	}
	parts.push(content.slice(start));
	return parts;
}

/** Only already-final, unambiguous single paragraphs; keep the library's DOM and typography. */
export function plainParagraphNodes(
	text: string,
	{ streaming = false, smoothStreaming = false }: { streaming?: boolean; smoothStreaming?: boolean } = {},
): NodeRendererProps["nodes"] {
	if (streaming || smoothStreaming || text.length < 64 * 1024) return undefined;
	// No block prefixes, links, escapes, markup or whitespace whose parsing is context-dependent.
	// Unicode prose is supported, but uncertain characters deliberately use the normal parser.
	if (!/^\p{L}/u.test(text) || !/^[\p{L}\p{N} ,.!?，。！？、；：“”‘’（）]+$/u.test(text)) return undefined;
	// markdown-it's linkifier/typographer changes domains, ellipses and repeated punctuation.
	if (/\.(?! |$)|,,|[!?]{2}/u.test(text)) return undefined;
	const content = text.trimEnd();
	const paragraph = {
		type: "paragraph",
		raw: content,
		children: proseParts(content).map((part) => ({ type: "text", content: part, raw: part, center: false })),
	};
	return [paragraph];
}

import type { MarkdownIt as MarkdownItTs } from "markdown-it-ts";
import type { MarkdownIt } from "stream-markdown-parser";

// The Markdown parser determines the destination's bounds, but a literal UNC path
// uses backslashes as separators even before punctuation (for example in `\.local`).
function preserveUncDestination(source: string, value: string): string {
	if (!/^<?\\\\[^\\]/.test(source)) return value;
	return source.startsWith("<") ? source.slice(1, -1) : source;
}

const configured = new WeakSet<MarkdownIt>();

export function preserveMarkdownNetworkShares(md: MarkdownIt): MarkdownIt {
	if (configured.has(md)) return md;
	// stream-markdown-parser's public type describes the common MarkdownIt surface,
	// but its factory returns markdown-it-ts, including the named rule getter.
	const parser = md as unknown as MarkdownItTs;
	const { parseLinkDestination, parseLinkLabel } = parser.helpers;
	// Reference definitions use the public helper; the inline rules use their own parser.
	parser.helpers = {
		...parser.helpers,
		parseLinkDestination(source, start, end) {
			const destination = parseLinkDestination(source, start, end);
			if (destination.ok) {
				destination.str = preserveUncDestination(source.slice(start, destination.pos), destination.str);
			}
			return destination;
		},
	};

	const { ruler } = parser.inline;
	for (const [name, labelOffset, tokenType, attr] of [
		["link", 0, "link_open", "href"],
		["image", 1, "image", "src"],
	] as const) {
		const rule = ruler.at(name);
		if (!rule) throw new Error(`Missing Markdown ${name} rule`);
		ruler.at(
			name,
			(state, silent) => {
				const start = state.pos;
				const tokenStart = state.tokens.length;
				const handled = rule.fn(state, silent);
				if (!handled || silent) return handled;
				const token = state.tokens.slice(tokenStart).find((item) => item.type === tokenType);
				const href = token?.attrGet(attr);
				if (!token || !href || !/^%5c(?!%5c)/i.test(href)) return handled;

				const labelEnd = parseLinkLabel(state, start + labelOffset, name === "link");
				if (labelEnd < 0 || state.src.charAt(labelEnd + 1) !== "(") return handled;
				let destinationStart = labelEnd + 2;
				while (destinationStart < state.pos && /[ \t\n]/.test(state.src.charAt(destinationStart))) {
					destinationStart++;
				}
				const destination = parseLinkDestination(state.src, destinationStart, state.pos);
				if (!destination.ok || parser.normalizeLink(destination.str) !== href) return handled;
				const value = preserveUncDestination(
					state.src.slice(destinationStart, destination.pos),
					destination.str,
				);
				if (value !== destination.str) token.attrSet(attr, parser.normalizeLink(value));
				return handled;
			},
			{ alt: [...(rule.alt ?? [])] },
		);
	}
	configured.add(md);
	return md;
}

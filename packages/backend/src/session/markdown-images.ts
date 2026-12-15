import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { MARKDOWN_IMAGES, mediaType, mediaTypes, type ReferenceImage } from "@percho/shared";
import { marked, type Token } from "marked";
import { mediaBytes } from "./media-file";
import { DISPLAY_IMAGE_BYTES, type SessionMediaStore } from "./media-store";

const imageExtension = new RegExp(
	"\\.(?:" +
		Object.keys(mediaTypes)
			.filter((ext) => mediaTypes[ext]?.startsWith("image/"))
			.join("|") +
		")\\b",
	"i",
);

export function imageTargets(text: string) {
	const paths = new Set<string>();
	function include(path: string) {
		if (paths.size >= 9 || typeof path !== "string") return;
		if (/^(?!file:)[a-z][\w+.-]*:|^[\\/]{2}/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return;
		if (mediaType(path)?.startsWith("image/")) paths.add(path);
	}
	// Ordinary image links are previews only when the line contains pictures alone.
	function scanLines(tokens: Token[]) {
		let links: string[] = [];
		let prose = false;
		function finish() {
			if (!prose) for (const href of links) include(href);
			links = [];
			prose = false;
		}
		for (const token of tokens) {
			if (token.type === "br") finish();
			else if (token.type === "text") {
				for (const [i, part] of token.raw.split("\n").entries()) {
					if (i) finish();
					if (part.trim()) prose = true;
				}
			} else if (
				(token.type === "image" || token.type === "link") &&
				mediaType(token.href)?.startsWith("image/") &&
				!token.tokens?.some((n: Token) => n.type === "image")
			) {
				links.push(token.href);
			} else prose = true;
		}
		finish();
	}
	marked.walkTokens(marked.lexer(text), (token) => {
		if (token.type === "image") include(token.href);
		if (
			(token.type === "paragraph" || token.type === "text") &&
			token.tokens?.some((n: Token) => n.type === "link")
		)
			scanLines(token.tokens);
	});
	return paths;
}

// Keep snapshots out of the assistant text and model context. Missing files stay retryable links.
export function markdownImages(
	store: SessionMediaStore,
	directory: (id: string) => string,
	alive: (id: string) => boolean,
): InlineExtension {
	return {
		name: "markdown-images",
		factory(pi) {
			pi.on("turn_end", async (event, ctx) => {
				if (event.message.role !== "assistant") return;
				const text = event.message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
				const id = ctx.sessionManager.getSessionId();
				if (!text.includes("[") || !imageExtension.test(text) || !alive(id)) return;
				const targets = imageTargets(text);
				if (!targets.size) return;
				const entry = ctx.sessionManager
					.getBranch()
					.findLast((e) => e.type === "message" && e.message.role === "assistant");
				if (entry?.type !== "message" || entry.message.timestamp !== event.message.timestamp) return;
				const paths: string[] = [],
					images: ReferenceImage[] = [];
				const lease = store.lease(id, () => alive(id));
				for (const target of targets) {
					if (!alive(id)) return;
					try {
						const cwd = directory(id);
						const { info } = await mediaBytes(cwd, { target });
						if (info.size > DISPLAY_IMAGE_BYTES) continue;
						const { bytes } = await mediaBytes(cwd, { target, version: info.version, offset: 0 }, info.size);
						if (bytes?.length !== info.size) continue;
						images.push(await store.put(lease, bytes, info.mime));
						paths.push(target);
					} catch {
						/* A broken image must not interrupt the turn. */
					}
				}
				if (images.length && alive(id))
					pi.appendEntry(MARKDOWN_IMAGES, {
						version: 1,
						sourceEntryId: entry.id,
						payload: { kind: "image", paths, images },
					});
			});
		},
	};
}

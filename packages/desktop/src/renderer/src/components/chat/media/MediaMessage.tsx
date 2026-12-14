import { mediaType } from "@percho/shared";
import { ImageNode, LinkNode, ParagraphNode, setCustomComponents } from "markstream-react";
import {
	type ComponentProps,
	createContext,
	type ReactNode,
	useContext,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	getMarkdown,
	type LinkNode as Link,
	type ParsedNode,
	parseMarkdownToStructure,
} from "stream-markdown-parser";
import { getPi } from "../../../api";
import { useT } from "../../../i18n";
import { ImagePreviewOverlay } from "../ImagePreview";
import { classifyMarkdownLink } from "../markdown-link";
import { Player } from "./Player";
import { useResource } from "./use-resource";
import { external, WebLink } from "./WebLink";

type Frame = { target: string; time: number; label: string };
type Jump = (time: number) => void;
function file(href: string) {
	return classifyMarkdownLink(href).kind === "file" ? mediaType(href) : undefined;
}
function key(href: string) {
	return href.replace(/^(?:\.\/)+/, "");
}
function clock(href: string) {
	const match = /^(.+)#t=(\d+(?:\.\d+)?)$/.exec(href);
	return match?.[1] && file(match[1])?.startsWith("video/")
		? { video: key(match[1]), time: Number(match[2]) }
		: null;
}
function isLink(node?: ParsedNode): node is Link {
	return node?.type === "link" && "href" in node && typeof node.href === "string" && !node.loading;
}
function associations(text: string) {
	const videos = new Map<string, Frame[] | null>();
	const grouped = new Set<string>();
	if (!text.includes("#t=")) return { videos, grouped };
	let last = "";
	const pending: { video: string; raw: string; frame: Frame }[] = [];
	for (const block of parseMarkdownToStructure(text, getMarkdown("media"))) {
		const parts =
			block.type === "paragraph" && "children" in block
				? (block.children as ParsedNode[]).filter((n) => n.type !== "text" || n.raw.trim())
				: [];
		const [first, second] = parts;
		if (parts.length === 1 && isLink(first) && file(first.href)?.startsWith("video/")) {
			last = key(first.href);
			videos.set(last, videos.has(last) ? null : []);
			continue;
		}
		if (
			last &&
			parts.length === 2 &&
			first?.type === "image" &&
			"src" in first &&
			typeof first.src === "string" &&
			file(first.src)?.startsWith("image/") &&
			isLink(second)
		) {
			const at = clock(second.href);
			if (at && at.video === last) {
				pending.push({
					video: last,
					raw: block.raw,
					frame: { target: first.src, time: at.time, label: second.text },
				});
				continue;
			}
		}
		last = "";
	}
	for (const { video, raw, frame } of pending) {
		const frames = videos.get(video);
		if (frames) {
			frames.push(frame);
			grouped.add(raw);
		}
	}
	return { videos, grouped };
}
const Session = createContext<{
	sessionId: string | null;
	cwd: string | null;
	links: ReturnType<typeof associations>;
	players: Map<string, Jump>;
} | null>(null);
export function MediaMessage({
	sessionId,
	cwd,
	text,
	children,
}: {
	sessionId: string | null;
	cwd: string | null;
	text: string;
	children: ReactNode;
}) {
	const players = useRef(new Map<string, Jump>());
	const links = useMemo(() => associations(sessionId ? text : ""), [text, sessionId]);
	return (
		<Session.Provider value={{ sessionId, cwd, links, players: players.current }}>
			{children}
		</Session.Provider>
	);
}
function Timecode({ video, time, label }: { video: string; time: number; label: string }) {
	const ctx = useContext(Session);
	const t = useT();
	return (
		<button
			type="button"
			data-time={time}
			className="media-time"
			title={t("media.jump", { time: label })}
			onClick={() => ctx?.players.get(video)?.(time)}
		>
			▶ {label}
		</button>
	);
}
function Picture({
	sessionId,
	target,
	label,
	open,
}: {
	sessionId: string;
	target: string;
	label: string;
	open?: (src: string, save: () => void) => void;
}) {
	const { ticket, error, loading, start, save, fail } = useResource(sessionId, target);
	const [preview, show] = useState(false);
	const t = useT();
	if (!ticket?.ready || error)
		return (
			<button type="button" onClick={() => start({ load: !loading, choose: false })}>
				{label} · {t(error ? "media.retry" : loading ? "media.cancel" : "media.load")}
			</button>
		);
	return (
		<>
			<button
				type="button"
				className="media-picture"
				onClick={() => (open ? open(ticket.url, save) : show(true))}
			>
				<img alt={label} src={ticket.url} onError={() => fail("Unsupported")} />
			</button>
			{preview && <ImagePreviewOverlay sources={[{ src: ticket.url, save }]} onClose={() => show(false)} />}
		</>
	);
}
function Frames({ frames, sessionId, video }: { frames: Frame[]; sessionId: string; video: string }) {
	const [index, set] = useState<number | null>(null);
	const box = useRef<HTMLDivElement>(null);
	return (
		<div className="media-stills" ref={box}>
			{frames.map(({ target, label, time }, i) => (
				<div className="relative" key={target + time}>
					<Picture target={target} label={label} sessionId={sessionId} open={() => set(i)} />
					<Timecode label={label} time={time} video={video} />
				</div>
			))}
			{index !== null && (
				<ImagePreviewOverlay
					initialIndex={index}
					sources={frames.map((_, i) => {
						const src = box.current?.children[i]?.querySelector("img")?.src ?? "";
						return { src, save: () => void getPi().mediaAction({ url: src, action: "save" }) };
					})}
					onClose={() => set(null)}
				/>
			)}
		</div>
	);
}
function Paragraph(props: ComponentProps<typeof ParagraphNode>) {
	const ctx = useContext(Session);
	const parts = props.node.children ?? [];
	const first = parts[0];
	if (ctx?.sessionId) {
		const { sessionId, cwd, links, players } = ctx;
		if ("raw" in props.node && typeof props.node.raw === "string" && links.grouped.has(props.node.raw))
			return null;
		if (
			first &&
			/^(来源|参考资料|参考来源|sources?|references?)\s*[:：]$/i.test(first.raw.trim()) &&
			parts.some(isLink) &&
			parts
				.slice(1)
				.every((n) => (isLink(n) ? external(n.href) : n.type === "text" && /^[\s、,，;；·|]*$/.test(n.raw)))
		) {
			return (
				<div className="media-sources flex flex-wrap gap-2 items-center my-3 text-ink-dim text-ui-13">
					{first.raw}
					{parts.filter(isLink).map((n, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: duplicate references retain their source order
						<WebLink key={n.href + i} sessionId={sessionId} mode="source" url={n.href} label={n.text} />
					))}
				</div>
			);
		}
		if (parts.length === 1 && isLink(first)) {
			const target = first.href;
			if (external(target))
				return <WebLink key={target} sessionId={sessionId} mode="card" url={target} label={first.text} />;
			if (/^(video|audio)\//.test(file(target) ?? "")) {
				const video = key(target);
				const frames = links.videos.get(video);
				return (
					<div className="media-block">
						<div className={frames?.length ? "media-grid" : ""}>
							<Player
								key={target}
								cwd={cwd}
								target={target}
								sessionId={sessionId}
								players={players}
								video={video}
							/>
							{frames?.length ? <Frames sessionId={sessionId} frames={frames} video={video} /> : null}
						</div>
					</div>
				);
			}
		}
	}
	return <ParagraphNode {...props} />;
}
function Hyperlink(props: ComponentProps<typeof LinkNode>) {
	const ctx = useContext(Session);
	const { href, text, loading } = props.node;
	if (ctx?.sessionId && !loading && external(href))
		return <WebLink key={href} sessionId={ctx.sessionId} mode="inline" url={href} label={text} />;
	const at = !loading && clock(href);
	if (at) return ctx?.links.videos.get(at.video) ? <Timecode {...at} label={text} /> : <span>{text}</span>;
	return <LinkNode {...props} />;
}
function Image(props: ComponentProps<typeof ImageNode>) {
	const ctx = useContext(Session);
	const { src, alt } = props.node;
	if (ctx?.sessionId && file(src)?.startsWith("image/"))
		return <Picture key={src} sessionId={ctx.sessionId} target={src} label={alt || src} />;
	return <ImageNode {...props} />;
}
setCustomComponents("percho-chat", { paragraph: Paragraph, link: Hyperlink, image: Image });

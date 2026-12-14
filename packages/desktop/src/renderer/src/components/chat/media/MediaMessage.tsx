import { environmentEntityRef, mediaType } from "@percho/shared";
import { ImageNode, LinkNode, ParagraphNode, setCustomComponents } from "markstream-react";
import {
	type ComponentProps,
	createContext,
	type ReactNode,
	useContext,
	useEffect,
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
import { useT } from "../../../i18n";
import { remoteFilePath } from "../../../lib/remote-file-path";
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
function key(href: string, cwd: string | null) {
	const base = cwd ? environmentEntityRef(cwd).id : "/";
	try {
		const path = href.startsWith("file:") ? href : decodeURIComponent(href);
		const windows = /^[a-z]:[\\/]/i.test(base);
		return remoteFilePath(
			windows ? path.replaceAll("\\", "/") : path,
			windows ? `/${base.replaceAll("\\", "/")}` : base,
			true,
		);
	} catch {
		return href;
	}
}
function clock(href: string, cwd: string | null) {
	const match = /^(.+)#t=(\d+(?:\.\d+)?)$/.exec(href);
	return match?.[1] && file(match[1])?.startsWith("video/")
		? { video: key(match[1], cwd), time: Number(match[2]) }
		: null;
}
function isLink(node?: ParsedNode): node is Link {
	return node?.type === "link" && "href" in node && typeof node.href === "string" && !node.loading;
}
function associations(text: string, cwd: string | null) {
	const videos = new Map<string, Frame[] | null>();
	const grouped = new Map<number, string>();
	if (!text.includes("#t=")) return { videos, grouped };
	let last = "";
	const pending: { video: string; index: number; raw: string; frame: Frame }[] = [];
	for (const [index, block] of parseMarkdownToStructure(text, getMarkdown("media")).entries()) {
		const parts =
			block.type === "paragraph" && "children" in block
				? (block.children as ParsedNode[]).filter((n) => n.type !== "text" || n.raw.trim())
				: [];
		const [first, second] = parts;
		if (parts.length === 1 && isLink(first) && file(first.href)?.startsWith("video/")) {
			last = key(first.href, cwd);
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
			const at = clock(second.href, cwd);
			if (at && at.video === last) {
				pending.push({
					video: last,
					index,
					raw: block.raw,
					frame: { target: first.src, time: at.time, label: second.text },
				});
				continue;
			}
		}
		last = "";
	}
	for (const { video, index, raw, frame } of pending) {
		const frames = videos.get(video);
		if (frames) {
			frames.push(frame);
			grouped.set(index, raw);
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
	const links = useMemo(() => associations(sessionId ? text : "", cwd), [text, sessionId, cwd]);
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
	registry,
}: {
	sessionId: string;
	target: string;
	label: string;
	open?: () => void;
	registry?: Map<string, { src: string; save: () => void }>;
}) {
	const { ticket, error, loading, start, save, fail } = useResource(sessionId, target);
	const [preview, show] = useState(false);
	useEffect(() => {
		if (!registry || !ticket?.ready || error) return;
		registry.set(target, { src: ticket.url, save });
		return () => {
			registry.delete(target);
		};
	}, [registry, ticket, error, target, save]);
	const t = useT();
	if (!ticket?.ready || error)
		return (
			<button type="button" onClick={() => start({ load: !loading, choose: false })}>
				{label} · {t(error ? "media.retry" : loading ? "media.cancel" : "media.load")}
			</button>
		);
	return (
		<>
			<button type="button" className="media-picture" onClick={() => (open ? open() : show(true))}>
				<img alt={label} src={ticket.url} onError={() => fail("unsupported")} />
			</button>
			{preview && <ImagePreviewOverlay sources={[{ src: ticket.url, save }]} onClose={() => show(false)} />}
		</>
	);
}
function Frames({ frames, sessionId, video }: { frames: Frame[]; sessionId: string; video: string }) {
	const registry = useRef(new Map<string, { src: string; save: () => void }>());
	const [gallery, set] = useState<{ index: number; sources: { src: string; save: () => void }[] } | null>(
		null,
	);
	function open(target: string) {
		const loaded = frames.filter((f) => registry.current.has(f.target));
		set({
			index: loaded.findIndex((f) => f.target === target),
			sources: loaded.flatMap((f) => registry.current.get(f.target) ?? []),
		});
	}
	return (
		<div className="media-stills">
			{frames.map(({ target, label, time }) => (
				<div className="relative" key={target + time}>
					<Picture
						target={target}
						label={label}
						sessionId={sessionId}
						registry={registry.current}
						open={() => open(target)}
					/>
					<Timecode label={label} time={time} video={video} />
				</div>
			))}
			{gallery && (
				<ImagePreviewOverlay
					initialIndex={gallery.index}
					sources={gallery.sources}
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
		if (
			"raw" in props.node &&
			typeof props.node.raw === "string" &&
			links.grouped.get(Number(String(props.indexKey).split("-").pop())) === props.node.raw
		)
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
				const video = key(target, cwd);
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
	const at = !loading && clock(href, ctx?.cwd ?? null);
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

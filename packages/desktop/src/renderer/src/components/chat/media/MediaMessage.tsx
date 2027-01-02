import { CloseIcon, PlayIcon } from "@icons";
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
import { createPortal } from "react-dom";
import {
	getMarkdown,
	type LinkNode as Link,
	type ParsedNode,
	parseMarkdownToStructure,
} from "stream-markdown-parser";
import { useT } from "../../../i18n";
import { Tooltip } from "../../ui/Tooltip";
import { historyImageObserver } from "../history-image/history-image-observer";
import { useMessageImageRoot } from "../history-image/history-image-root";
import { ImagePreviewOverlay } from "../ImagePreview";
import { preserveMarkdownNetworkShares } from "../markdown-network-share";
import { useImageMenu } from "../use-image-menu";
import {
	mediaFile as file,
	mediaParseOptions,
	mediaParseOptionsWithWindowsDrive,
	mediaReference,
	pictureGroup,
} from "./media-lines";
import { mediaPath } from "./media-path";
import { Player } from "./Player";
import { useResource } from "./use-resource";
import { external, WebLink } from "./WebLink";

type Frame = { target: string; time: number; label: string };
type Jump = (time: number) => void;
function clock(href: string, cwd: string | null) {
	const match = /^(.+)#t=(\d+(?:\.\d+)?)$/.exec(href);
	return match?.[1] && Number.isFinite(Number(match[2])) && file(match[1])?.startsWith("video/")
		? { target: match[1], video: mediaPath(match[1], cwd), time: Number(match[2]) }
		: null;
}
function isLink(node?: ParsedNode): node is Link {
	return node?.type === "link" && "href" in node && typeof node.href === "string" && !node.loading;
}
function fileForNode(node: ParsedNode | undefined, target: string, allowWindowsDrive: boolean) {
	return file(target, { allowWindowsDrive: allowWindowsDrive && node?.type === "image" });
}
function associations(text: string, cwd: string | null, allowWindowsDrive: boolean) {
	const videos = new Map<string, Frame[] | null>();
	const grouped = new Map<number, string>();
	if (!text.includes("#t=")) return { videos, grouped };
	let last = "";
	const pending: { video: string; index: number; raw: string; frame: Frame }[] = [];
	for (const [index, block] of parseMarkdownToStructure(
		text,
		preserveMarkdownNetworkShares(getMarkdown("media")),
		allowWindowsDrive ? mediaParseOptionsWithWindowsDrive : mediaParseOptions,
	).entries()) {
		const parts =
			block.type === "paragraph" && "children" in block
				? (block.children as ParsedNode[]).filter((n) => n.type !== "text" || n.raw?.trim() !== "")
				: [];
		const [first, second] = parts;
		const ref = mediaReference(first);
		if (
			parts.length === 1 &&
			ref &&
			fileForNode(first, ref.target, allowWindowsDrive)?.startsWith("video/")
		) {
			last = mediaPath(ref.target, cwd);
			videos.set(last, videos.has(last) ? null : []);
			continue;
		}
		if (
			last &&
			parts.length === 2 &&
			ref &&
			fileForNode(first, ref.target, allowWindowsDrive)?.startsWith("image/") &&
			isLink(second)
		) {
			const at = clock(second.href, cwd);
			if (at && at.video === last) {
				pending.push({
					video: last,
					index,
					raw: block.raw,
					frame: { target: ref.target, time: at.time, label: second.text },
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
export const SavedPictures = createContext<import("@percho/shared").MarkdownImages | undefined>(undefined);
const Session = createContext<{
	sessionId: string | null;
	cwd: string | null;
	allowWindowsDrive: boolean;
	links: ReturnType<typeof associations>;
	players: Map<string, Jump>;
} | null>(null);
export function MediaMessage({
	sessionId,
	cwd,
	allowWindowsDrive = false,
	text,
	children,
}: {
	sessionId: string | null;
	cwd: string | null;
	allowWindowsDrive?: boolean;
	text: string;
	children: ReactNode;
}) {
	const players = useRef(new Map<string, Jump>());
	const links = useMemo(
		() => associations(sessionId ? text : "", cwd, allowWindowsDrive),
		[text, sessionId, cwd, allowWindowsDrive],
	);
	return (
		<Session.Provider value={{ sessionId, cwd, allowWindowsDrive, links, players: players.current }}>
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
			<PlayIcon size={10} className="mr-1 inline-block align-baseline" />
			{label}
		</button>
	);
}
function Picture(props: ComponentProps<typeof ReadyPicture>) {
	const root = useMessageImageRoot();
	const target = useRef<HTMLButtonElement>(null);
	const [near, setNear] = useState(false);
	useEffect(() => {
		if (!root || near || !target.current) return;
		return historyImageObserver(root).observe(target.current, ({ inLoadRange }) => {
			if (inLoadRange) setNear(true);
		});
	}, [root, near]);
	if (root === undefined || near) return <ReadyPicture {...props} />;
	return (
		<button type="button" ref={target} className="media-picture" onClick={() => setNear(true)}>
			{props.label}
		</button>
	);
}
function ReadyPicture({
	sessionId,
	target,
	label,
	open,
	registry,
	index = 0,
}: {
	sessionId: string;
	target: string;
	label: string;
	open?: () => void;
	index?: number;
	registry?: Map<number, { src: string; save: () => void }>;
}) {
	const saved = useContext(SavedPictures);
	const cwd = useContext(Session)?.cwd ?? null;
	const asset = saved?.find((p) => mediaPath(p.path, cwd) === mediaPath(target, cwd))?.asset;
	const { ticket, error, remote, start, save, fail } = useResource(sessionId, target, asset);
	const copy = useImageMenu(ticket?.url);
	const [preview, show] = useState(false);
	useEffect(() => {
		if (!registry || !ticket || error) return;
		registry.set(index, { src: ticket.url, save });
		return () => {
			registry.delete(index);
		};
	}, [registry, ticket, error, index, save]);
	const t = useT();
	if (!ticket || error)
		return (
			<button type="button" onClick={() => start({ choose: false })}>
				{label} · {t(error ? "media.retry" : "media.load")}
			</button>
		);
	return (
		<>
			<button
				type="button"
				onContextMenu={copy.onContextMenu}
				className="media-picture"
				onClick={() => (open ? open() : show(true))}
			>
				{remote && !ticket.thumbnail ? (
					<span>
						{label} · {t("media.load")}
					</span>
				) : (
					<img
						loading="lazy"
						decoding="async"
						alt={label}
						src={ticket.thumbnail ?? ticket.url}
						onError={() => fail("unsupported")}
					/>
				)}
			</button>
			{copy.menu}
			{preview && <ImagePreviewOverlay sources={[{ src: ticket.url, save }]} onClose={() => show(false)} />}
		</>
	);
}
function Pictures({
	frames,
	sessionId,
	video,
}: {
	frames: { target: string; label: string; time?: number }[];
	sessionId: string;
	video?: string;
}) {
	const registry = useRef(new Map<number, { src: string; save: () => void }>());
	const [gallery, set] = useState<{ index: number; sources: { src: string; save: () => void }[] } | null>(
		null,
	);
	function open(index: number) {
		const loaded = [...registry.current.keys()].sort((a, b) => a - b);
		if (!loaded.includes(index)) return;
		set({
			index: loaded.indexOf(index),
			sources: loaded.flatMap((i) => registry.current.get(i) ?? []),
		});
	}
	return (
		<div className={video ? "media-stills" : "media-gallery"}>
			{frames.map(({ target, label, time }, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: the same image may occur multiple times
				<div className="relative" key={`${target}:${index}`}>
					<Picture
						target={target}
						label={label}
						sessionId={sessionId}
						registry={registry.current}
						index={index}
						open={() => open(index)}
					/>
					{video && time !== undefined && <Timecode label={label} time={time} video={video} />}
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
		const { sessionId, cwd, allowWindowsDrive, links, players } = ctx;
		if (
			"raw" in props.node &&
			typeof props.node.raw === "string" &&
			links.grouped.get(Number(String(props.indexKey).split("-").pop())) === props.node.raw
		)
			return null;
		const pictures = pictureGroup(parts, { allowWindowsDrive });
		if (pictures && pictures.length > 1) return <Pictures sessionId={sessionId} frames={pictures} />;
		if (pictures?.[0]) {
			const { target, label } = pictures[0];
			return <Picture key={target} target={target} label={label} sessionId={sessionId} />;
		}
		// A link at the start of a streaming paragraph can lack raw until its destination closes.
		if (
			first?.type === "text" &&
			typeof first.raw === "string" &&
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
						<WebLink key={n.href + i} mode="source" url={n.href} label={n.text} />
					))}
				</div>
			);
		}
		const ref = parts.length === 1 ? mediaReference(first) : undefined;
		if (ref) {
			const target = ref.target;
			if (isLink(first) && external(target))
				return <WebLink key={target} mode="card" url={target} label={first.text} />;
			if (/^(video|audio)\//.test(fileForNode(first, target, allowWindowsDrive) ?? "")) {
				const video = mediaPath(target, cwd);
				const frames = links.videos.get(video);
				return (
					<div className="media-block">
						<Player
							showAudioName
							stills={
								frames?.length ? <Pictures sessionId={sessionId} frames={frames} video={video} /> : null
							}
							key={target}
							cwd={cwd}
							target={target}
							sessionId={sessionId}
							players={players}
							mediaId={video}
						/>
					</div>
				);
			}
		}
	}
	return <ParagraphNode {...props} />;
}
function InlineMedia({ href, label, startTime }: { href: string; label: string; startTime?: number }) {
	const ctx = useContext(Session);
	const [open, setOpen] = useState(false);
	const box = useRef<HTMLDialogElement>(null);
	const t = useT();
	useEffect(() => {
		const dialog = box.current;
		if (open) dialog?.showModal();
		return () => dialog?.close();
	}, [open]);
	if (!ctx?.sessionId) return null;
	return (
		<>
			<Tooltip label={t("media.play")}>
				<button
					type="button"
					aria-label={t("media.play")}
					className="media-inline-play media-time"
					onClick={() => setOpen(true)}
				>
					<PlayIcon size={10} className="mr-1 inline-block align-baseline" />
					{label || href}
				</button>
			</Tooltip>
			{open &&
				createPortal(
					<dialog
						ref={box}
						className="m-auto rounded-2xl w-[min(90vw,760px)] p-4 bg-surface text-ink backdrop:bg-black/60"
						onCancel={() => setOpen(false)}
					>
						<div className="flex items-center justify-between gap-2">
							<span className="truncate">{label}</span>
							<button type="button" aria-label={t("media.close")} onClick={() => setOpen(false)}>
								<CloseIcon size={14} />
							</button>
						</div>
						<Player
							inline
							startTime={startTime}
							target={href}
							sessionId={ctx.sessionId}
							cwd={ctx.cwd}
							players={ctx.players}
							mediaId={mediaPath(href, ctx.cwd)}
						/>
					</dialog>,
					document.body,
				)}
		</>
	);
}
function Hyperlink(props: ComponentProps<typeof LinkNode>) {
	const ctx = useContext(Session);
	const { href, text, loading } = props.node;
	if (typeof href !== "string") return <span>{text}</span>;
	if (ctx?.sessionId && !loading && external(href))
		return <WebLink key={href} mode="inline" url={href} label={text} />;
	if (ctx?.sessionId && !loading && /^(audio|video)\//.test(file(href) ?? ""))
		return <InlineMedia key={href} href={href} label={text} />;
	const at = !loading && clock(href, ctx?.cwd ?? null);
	if (at && ctx?.sessionId)
		return ctx.links.videos.get(at.video) ? (
			<Timecode {...at} label={text} />
		) : (
			<InlineMedia key={href} href={at.target} startTime={at.time} label={text} />
		);
	return <LinkNode {...props} />;
}
function Image(props: ComponentProps<typeof ImageNode>) {
	const ctx = useContext(Session);
	const { src, alt } = props.node;
	if (typeof src !== "string" || props.node.loading) return <span>{alt}</span>;
	if (
		ctx?.sessionId &&
		/^(audio|video)\//.test(file(src, { allowWindowsDrive: ctx.allowWindowsDrive }) ?? "")
	)
		return <InlineMedia key={src} href={src} label={alt || src} />;
	if (ctx?.sessionId && file(src, { allowWindowsDrive: ctx.allowWindowsDrive })?.startsWith("image/"))
		return <Picture key={src} sessionId={ctx.sessionId} target={src} label={alt || src} />;
	return <ImageNode {...props} />;
}
setCustomComponents("percho-chat", { paragraph: Paragraph, link: Hyperlink, image: Image });

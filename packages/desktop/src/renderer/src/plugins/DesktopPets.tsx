import { type DesktopPetCommand, type DesktopPetSpec, UI_REGIONS } from "@percho/shared";
import {
	type ComponentType,
	type PointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { getPi } from "../api";
import { useT } from "../i18n";
import { useSessionsStore } from "../stores/sessions";
import { type SessionEntry, useTranscriptStore } from "../stores/transcript";
import { useUiPluginsStore } from "../stores/ui-plugins";
import { PluginBoundary } from "./PluginBoundary";
import { usePetScale } from "./pet-scale";
import { type Contribution, useUiPluginRegistry } from "./registry";

type PetProps = {
	reducedMotion: boolean;
	working: boolean;
	dragging: boolean;
	clickCount: number;
	velocityX: number;
	cursor?: { x: number; y: number };
	lastClick?: { x: number; y: number };
	activity?: "idle" | "thinking" | "typing" | "waiting" | "retrying" | "done" | "error";
	setMenu?: (items: { label: string; run: () => void }[]) => void;
};
type Popup = { token: string; view: Window };
type Drag = { pointer: number; x: number; y: number; lastX: number; moved: boolean };

function relativePoint(e: PointerEvent<HTMLButtonElement>) {
	const box = e.currentTarget.getBoundingClientRect();
	if (!box.width || !box.height) return;
	const unit = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 100) / 100;
	return { x: unit((e.clientX - box.left) / box.width), y: unit((e.clientY - box.top) / box.height) };
}

function activityOf(entry?: SessionEntry): NonNullable<PetProps["activity"]> {
	if (!entry) return "idle";
	if (entry.pendingPermissions.length || entry.pendingDialogs.length || entry.phase === "awaiting_permission")
		return "waiting";
	if (entry.retrying || entry.summarizationRetry) return "retrying";
	if (entry.compacting) return "thinking";
	if (entry.agentActive) {
		const stream = entry.streaming;
		return stream?.thinking && !stream.text && !stream.tools.length ? "thinking" : "typing";
	}
	const last = entry.messages.at(-1);
	if (!entry.runEndedAt) return "idle";
	if (last?.kind === "error") return "error";
	return last?.kind === "assistant" && last.text.trim() ? "done" : "idle";
}

// History and switching tabs must not replay an old completion.
function usePetActivity(active: string | null, working: boolean) {
	const phase = useTranscriptStore((s) => activityOf(active ? s.bySession[active] : undefined));
	const previous = useRef({ active, working });
	const [notice, setNotice] = useState<{ session: string | null; phase: typeof phase }>();
	useEffect(() => {
		const before = previous.current;
		previous.current = { active, working };
		if (before.active === active && before.working && !working && (phase === "done" || phase === "error")) {
			setNotice({ session: active, phase });
			const timer = setTimeout(() => setNotice(undefined), 2400);
			return () => clearTimeout(timer);
		}
		setNotice(undefined);
	}, [active, phase, working]);
	return phase === "done" || phase === "error" ? (notice?.session === active ? notice.phase : "idle") : phase;
}

function send(command: DesktopPetCommand) {
	return getPi()
		.uiPluginsPet(command)
		.catch(() => null);
}

/** Render into a blank child document. No second bootstrap, plugin loader or store mirror. */
function PetSurface({
	popup,
	spec,
	Character,
}: {
	popup: Popup;
	spec: DesktopPetSpec;
	Character: ComponentType<PetProps>;
}) {
	const { token, view } = popup;
	const t = useT();
	const active = useSessionsStore((s) => s.activeSessionId);
	const working = useTranscriptStore((s) => (active ? (s.bySession[active]?.agentActive ?? false) : false));
	const activity = usePetActivity(active, working);
	const [cursor, setCursor] = useState<PetProps["cursor"]>();
	const [lastClick, setLastClick] = useState<PetProps["lastClick"]>();
	const menu = useRef<Parameters<NonNullable<PetProps["setMenu"]>>[0]>([]);
	const setMenu = useCallback<NonNullable<PetProps["setMenu"]>>((items) => {
		menu.current = items;
	}, []);
	useEffect(
		() => () => {
			menu.current = [];
		},
		[],
	);
	const [motionPreference] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)"));
	const [reducedMotion, setReducedMotion] = useState(motionPreference.matches);
	useEffect(() => {
		const sync = () => setReducedMotion(motionPreference.matches);
		motionPreference.addEventListener("change", sync);
		sync();
		return () => motionPreference.removeEventListener("change", sync);
	}, [motionPreference]);
	const [clickCount, setClicks] = useState(0);
	const [velocityX, setVelocity] = useState(0);
	const [dragging, setDragging] = useState(false);
	const drag = useRef<Drag | null>(null);
	const hit = useRef<HTMLButtonElement>(null);
	const stage = useRef<HTMLDivElement>(null);
	const interactive = useRef(false);
	function setHit(value: boolean) {
		if (!drag.current && interactive.current !== value) {
			interactive.current = value;
			void send({ kind: "hit", token, active: value });
		}
	}
	useLayoutEffect(() => {
		const resize = () => {
			const scale = Math.min(
				view.innerWidth / (spec.width + 2 * spec.padding),
				view.innerHeight / (spec.height + 2 * spec.padding),
			);
			if (stage.current) stage.current.style.transform = `translate(-50%,-50%) scale(${scale})`;
		};
		resize();
		view.addEventListener("resize", resize);
		void send({ kind: "show", token });
		return () => view.removeEventListener("resize", resize);
	}, [spec, token, view]);
	function move(e: PointerEvent<HTMLButtonElement>) {
		const d = drag.current;
		if (!d || e.pointerId !== d.pointer) return;
		const delta = e.screenX - d.lastX;
		d.lastX = e.screenX;
		if (!d.moved && Math.hypot(e.screenX - d.x, e.screenY - d.y) < 5) return;
		d.moved = true;
		setCursor(undefined);
		setDragging(true);
		setVelocity(delta);
		void send({ kind: "move", token, x: e.screenX, y: e.screenY });
	}
	function finish(e: PointerEvent<HTMLButtonElement>, cancel: boolean) {
		const d = drag.current;
		if (!d || e.pointerId !== d.pointer) return;
		if (!cancel && !d.moved) move(e);
		drag.current = null;
		setDragging(false);
		setVelocity(0);
		if (!cancel && !d.moved) {
			setLastClick(relativePoint(e));
			setClicks((n) => n + 1);
		}
		void send(
			!cancel && d.moved ? { kind: "drop", token, x: e.screenX, y: e.screenY } : { kind: "cancel", token },
		);
		setHit(!cancel && view.document.elementFromPoint(e.clientX, e.clientY) === hit.current);
	}
	return (
		<div
			ref={stage}
			style={{
				position: "absolute",
				left: "50%",
				top: "50%",
				width: spec.width,
				height: spec.height,
				userSelect: "none",
			}}
		>
			<div style={{ pointerEvents: "none", width: "100%", height: "100%" }}>
				<Character
					{...{
						working,
						dragging,
						clickCount,
						velocityX,
						reducedMotion,
						cursor,
						lastClick,
						activity,
						setMenu,
					}}
				/>
			</div>
			<button
				type="button"
				aria-label={view.document.title}
				onClick={(e) => {
					if (e.detail === 0) {
						setLastClick(undefined);
						setClicks((n) => n + 1);
					}
				}}
				onContextMenu={async (e) => {
					e.preventDefault();
					const items = menu.current;
					if (drag.current || !items.length) return;
					setCursor(undefined);
					const index = await send({
						kind: "menu",
						token,
						backLabel: t("desktopPetBack"),
						labels: items.map((item) => item.label),
					});
					if (index !== null && hit.current) items[Number(index)]?.run();
				}}
				ref={hit}
				style={{
					position: "absolute",
					inset: 0,
					background: "transparent",
					border: 0,
					padding: 0,
					clipPath: `polygon(${spec.hitArea})`,
					touchAction: "none",
					cursor: dragging ? "grabbing" : "grab",
				}}
				onMouseMove={() => setHit(true)}
				onMouseEnter={() => setHit(true)}
				onMouseLeave={() => {
					setCursor(undefined);
					setHit(false);
				}}
				onPointerDown={(e) => {
					if (e.button !== 0 || drag.current) return;
					e.preventDefault();
					e.currentTarget.setPointerCapture(e.pointerId);
					drag.current = { pointer: e.pointerId, x: e.screenX, y: e.screenY, lastX: e.screenX, moved: false };
					void send({ kind: "start", token, x: e.screenX, y: e.screenY });
				}}
				onPointerMove={(e) => {
					if (drag.current) return move(e);
					const point = relativePoint(e);
					setCursor((old) => (old?.x === point?.x && old?.y === point?.y ? old : point));
				}}
				onPointerUp={(e) => finish(e, false)}
				onPointerCancel={(e) => finish(e, true)}
				onLostPointerCapture={(e) => finish(e, true)}
			/>
		</div>
	);
}

function PetPortal({ contribution, spec }: { contribution: Contribution; spec: DesktopPetSpec }) {
	const { pluginName: name, id } = contribution;
	const { percent, savedPercent, ready } = usePetScale(name, id);
	const [popup, setPopup] = useState<Popup>();
	const initial = useRef(savedPercent);
	if (!popup) initial.current = savedPercent;
	useEffect(() => {
		if (!ready) return;
		let disposed = false;
		let token: string | null = null;
		const open = async () => {
			token = await send({ kind: "prepare", name, id, percent: initial.current });
			if (!token) return;
			if (!disposed) {
				const view = window.open("about:blank", token);
				if (view) {
					view.document.body.dataset.plugin = name;
					view.document.title = contribution.title ?? name;
					view.document.body.style.cssText = "margin:0;overflow:hidden;background:transparent";
					setPopup({ token, view });
					return;
				}
			}
			void send({ kind: "close", token });
		};
		void open();
		return () => {
			disposed = true;
			if (token) void send({ kind: "close", token });
		};
	}, [name, id, ready, contribution.title]);
	useEffect(() => {
		if (popup) void send({ kind: "resize", token: popup.token, percent, commit: percent === savedPercent });
	}, [popup, percent, savedPercent]);
	if (!popup) return null;
	return createPortal(
		<PetSurface
			popup={popup}
			spec={spec}
			Character={contribution.component as unknown as ComponentType<PetProps>}
		/>,
		popup.view.document.body,
	);
}

export function DesktopPets() {
	const list = useUiPluginRegistry((s) => s.contributions[UI_REGIONS.DesktopPet]);
	const nonces = useUiPluginRegistry((s) => s.loadNonces);
	const plugins = useUiPluginsStore((s) => s.plugins);
	return list?.map((c) => {
		const info = plugins.find((p) => p.name === c.pluginName);
		if (!c.pet || !info?.enabled || !info.trusted || info.invalidReason || info.desktopPetUnsupported)
			return null;
		return (
			<PluginBoundary
				key={`${c.pluginName}:${c.id}:${nonces[c.pluginName]}`}
				pluginName={c.pluginName}
				label={`desktop.pet ${c.id}`}
			>
				<PetPortal contribution={c} spec={c.pet} />
			</PluginBoundary>
		);
	});
}

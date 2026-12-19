import { type DesktopPetCommand, type DesktopPetSpec, UI_REGIONS } from "@percho/shared";
import { type ComponentType, type PointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getPi } from "../api";
import { useSessionsStore } from "../stores/sessions";
import { useTranscriptStore } from "../stores/transcript";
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
};
type Popup = { token: string; view: Window };
type Drag = { pointer: number; x: number; y: number; lastX: number; moved: boolean };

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
	const active = useSessionsStore((s) => s.activeSessionId);
	const working = useTranscriptStore((s) => (active ? (s.bySession[active]?.agentActive ?? false) : false));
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
		if (!cancel && !d.moved) setClicks((n) => n + 1);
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
				<Character {...{ working, dragging, clickCount, velocityX, reducedMotion }} />
			</div>
			<button
				type="button"
				aria-label={view.document.title}
				onClick={(e) => {
					if (e.detail === 0) setClicks((n) => n + 1);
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
				onMouseLeave={() => setHit(false)}
				onPointerDown={(e) => {
					if (e.button !== 0 || drag.current) return;
					e.preventDefault();
					e.currentTarget.setPointerCapture(e.pointerId);
					drag.current = { pointer: e.pointerId, x: e.screenX, y: e.screenY, lastX: e.screenX, moved: false };
					void send({ kind: "start", token, x: e.screenX, y: e.screenY });
				}}
				onPointerMove={move}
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
	const enabled = useUiPluginsStore((s) => s.config.enabled);
	const plugins = useUiPluginsStore((s) => s.plugins);
	if (!enabled) return null;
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

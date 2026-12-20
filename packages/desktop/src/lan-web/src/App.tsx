import { useEffect, useMemo, useRef, useState } from "react";
import { ChatView } from "./components/ChatView";
import { Composer } from "./components/Composer";
import { NewSessionButton, NewSessionDraft } from "./components/NewSessionDraft";
import { newSessionText } from "./components/new-session-copy";
import { SessionDrawer } from "./components/SessionDrawer";
import { SessionList } from "./components/SessionList";
import { SubagentBack, SubagentInspection } from "./components/SubagentInspection";
import { TokenGate } from "./components/TokenGate";
import { useLanSubagentInspection } from "./components/use-lan-subagent-inspection";
import { t } from "./i18n";
import { connect, disconnect, useLanStore } from "./store";
import "./shell.css";

function useIsDark(): boolean {
	const [isDark, setIsDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
	useEffect(() => {
		const mq = window.matchMedia("(prefers-color-scheme: dark)");
		const onChange = () => {
			setIsDark(mq.matches);
			document.documentElement.dataset.theme = mq.matches ? "dark" : "light";
		};
		onChange();
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);
	return isDark;
}

export function App() {
	const isDark = useIsDark();
	const status = useLanStore((s) => s.status);
	const seeded = useLanStore((s) => s.seeded);
	const selected = useLanStore((s) => s.selected);
	const select = useLanStore((s) => s.select);
	const remoteControl = useLanStore((s) => s.remoteControl);
	const respondPermission = useLanStore((s) => s.respondPermission);
	const title = useLanStore(
		(s) =>
			s.selected && (s.views[s.selected]?.name ?? s.list.find((item) => item.sessionId === s.selected)?.name),
	);
	const token = useLanStore((s) => s.token);
	const [draftEntry, setDraftEntry] = useState<{ origin: string | null; token: string } | null>(null);
	const draftScope = useMemo(() => ({ token, ids: new Map<string, string>() }), [token]);
	const newDraft = remoteControl && draftEntry?.token === draftScope.token ? draftEntry : null;
	const [open, setOpen] = useState(false);
	const focusConversation = useRef(false);
	const menu = useRef<HTMLButtonElement>(null);
	const conversation = useRef<HTMLElement>(null);
	const inspection = useLanSubagentInspection(seeded && !newDraft ? selected : null, conversation);

	useEffect(() => {
		connect();
		return disconnect;
	}, []);
	useEffect(() => {
		if (!seeded) {
			setOpen(false);
			setDraftEntry(null);
		}
	}, [seeded]);
	useEffect(() => {
		const viewport = window.visualViewport;
		if (!viewport) return;
		const sync = () => {
			const reduced = viewport.scale === 1 && window.innerHeight - viewport.height > 80;
			if (reduced)
				document.documentElement.style.setProperty("--lan-keyboard-height", `${viewport.height}px`);
			else document.documentElement.style.removeProperty("--lan-keyboard-height");
		};
		viewport.addEventListener("resize", sync);
		sync();
		return () => {
			viewport.removeEventListener("resize", sync);
			document.documentElement.style.removeProperty("--lan-keyboard-height");
		};
	}, []);

	if (status === "token")
		return (
			<div className="app">
				<TokenGate />
			</div>
		);
	if (!seeded)
		return (
			<div className="app">
				<div className="empty" role="status">
					{t(status === "reconnecting" ? "conn.reconnecting" : "conn.connecting")}
				</div>
			</div>
		);

	return (
		<div className="app mobile-shell">
			{inspection.active ? (
				<SubagentBack onClick={inspection.close} />
			) : (
				<button
					ref={menu}
					type="button"
					className="mobile-menu"
					aria-label={t("drawer.open")}
					aria-haspopup="dialog"
					aria-controls="lan-session-menu"
					aria-expanded={open}
					onClick={() => {
						inspection.cancelPending();
						setOpen(true);
					}}
				>
					<svg
						aria-hidden="true"
						viewBox="0 0 24 24"
						width="20"
						height="20"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.8"
						strokeLinecap="round"
					>
						<path d="M5 6.5h14M5 12h14M5 17.5h14" />
					</svg>
				</button>
			)}
			{!inspection.active && remoteControl && (
				<NewSessionButton
					onClick={() => {
						if (!newDraft) setDraftEntry({ origin: selected, token });
					}}
				/>
			)}
			<main
				ref={conversation}
				className="mobile-conversation"
				aria-label={
					inspection.active?.visit.title ??
					(newDraft ? newSessionText("newSession") : title || t("chat.conversation"))
				}
				tabIndex={-1}
			>
				<div className="lan-inspection-parent" inert={Boolean(inspection.active)}>
					{!newDraft && selected ? (
						<ChatView
							key={selected}
							ref={inspection.chatRef}
							renderSubagents={inspection.renderSubagents}
							sessionId={selected}
							isDark={isDark}
							onRespond={
								status === "connected"
									? async (id, answer) => (await respondPermission(id, answer)) === null
									: undefined
							}
						/>
					) : (
						<div className={newDraft ? "mobile-empty lan-draft-empty" : "mobile-empty"}>
							<h1>Percho</h1>
							<p>{t(remoteControl ? "chat.slogan" : "chat.pickSession")}</p>
						</div>
					)}
					{inspection.feedback && (
						<p className="lan-inspection-feedback" role="status">
							{inspection.feedback}
						</p>
					)}
					{status !== "connected" && (
						<p className="mobile-connection" role="status">
							{t(status === "reconnecting" ? "conn.reconnecting" : "conn.connecting")}
						</p>
					)}
					{newDraft ? (
						<NewSessionDraft
							origin={newDraft.origin}
							draftIds={draftScope.ids}
							onAccepted={(id) => {
								const state = useLanStore.getState();
								if (state.token !== token || !state.remoteControl) return;
								setDraftEntry(null);
								select(id);
							}}
						/>
					) : (
						selected && remoteControl && <Composer key={`composer:${selected}`} sessionId={selected} />
					)}
				</div>
				{inspection.active && (
					<SubagentInspection
						key={inspection.active.visit.child.ref}
						id={inspection.active.visit.child.ref}
						title={inspection.active.visit.title}
						snapshot={inspection.active.snapshot}
						connection={inspection.active.connection}
						isDark={isDark}
					/>
				)}
			</main>
			<SessionDrawer
				open={open}
				onClose={() => {
					setOpen(false);
					(focusConversation.current ? conversation.current : menu.current)?.focus({ preventScroll: true });
					focusConversation.current = false;
				}}
				footer={
					<span>
						<span
							aria-hidden="true"
							className={`pulse-dot sm${status === "connected" ? " still" : " amber"}`}
						/>
						{t(
							status === "connected"
								? "conn.connected"
								: status === "reconnecting"
									? "conn.reconnecting"
									: "conn.connecting",
						)}
					</span>
				}
			>
				{open && (
					<SessionList
						onSelect={(id) => {
							focusConversation.current = true;
							setDraftEntry(null);
							select(id);
						}}
					/>
				)}
			</SessionDrawer>
		</div>
	);
}

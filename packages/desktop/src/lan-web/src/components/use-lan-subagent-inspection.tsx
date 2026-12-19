import {
	isActiveSubagent,
	type LanSubagentInspection,
	type LanSubagentReference,
	type SubagentRunUi,
} from "@percho/shared";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useLanStore } from "../store";
import { readSubagentStream, subagentPath } from "../subagent-stream";
import type { ChatReadingPosition, ChatViewHandle } from "./ChatView";
import type { RenderSubagents } from "./MessageItem";
import { SubagentCard } from "./SubagentCard";
import { subagentCopy } from "./subagent-copy";

interface Visit {
	parent: string;
	token: string;
	child: LanSubagentReference;
	title: string;
	trigger: HTMLButtonElement;
	bookmark?: ChatReadingPosition;
	controller: AbortController;
}

interface View {
	visit: Visit;
	snapshot: LanSubagentInspection | null;
	connection: "connected" | "reconnecting" | "missing";
}

let currentSlide: ViewTransition | undefined;
function slide(pane: HTMLElement | null, direction: "push" | "pop", change: () => void) {
	if (
		!pane ||
		typeof document.startViewTransition !== "function" ||
		window.matchMedia("(prefers-reduced-motion: reduce)").matches
	) {
		change();
		return;
	}
	currentSlide?.skipTransition();
	const root = document.documentElement;
	root.dataset.lanSubagentSlide = direction;
	pane.style.viewTransitionName = "lan-inspection";
	const transition = document.startViewTransition(() => flushSync(change));
	currentSlide = transition;
	const finish = () => {
		if (currentSlide !== transition) return;
		currentSlide = undefined;
		delete root.dataset.lanSubagentSlide;
		pane.style.viewTransitionName = "";
	};
	void transition.finished.then(finish, finish);
}

const NO_REFS = new Map<string, LanSubagentReference>();

export function useLanSubagentInspection(parent: string | null, pane: RefObject<HTMLElement | null>) {
	const token = useLanStore((s) => s.token);
	const connected = useLanStore((s) => s.status === "connected");
	const rowState = useLanStore((s) => {
		const transcript = parent && s.transcripts[parent];
		if (!transcript) return "";
		const statuses = new Map<string, SubagentRunUi["status"] | "failed">();
		const read = (runs: ReadonlyArray<{ shortId?: string; status: SubagentRunUi["status"] | "failed" }>) => {
			for (const run of runs) if (run.shortId) statuses.set(run.shortId, run.status);
		};
		for (const message of transcript.messages) if (message.kind === "subagent") read(message.runs);
		read(transcript.streaming?.subagentRuns ?? []);
		read(transcript.subagents ?? []);
		if (!statuses.size) return "";
		return `${[...statuses.values()].some((status) => isActiveSubagent(status === "error" ? "failed" : status)) ? "live" : "idle"}:${JSON.stringify([...statuses])}`;
	});
	const [references, setReferences] = useState<{
		parent: string;
		token: string;
		refs: Map<string, LanSubagentReference>;
	}>();
	const [view, setView] = useState<View>();
	const [pending, setPending] = useState<Visit>();
	const [error, setError] = useState<{ visit: Visit; message: string }>();
	const chatRef = useRef<ChatViewHandle>(null);
	const visitRef = useRef<Visit | undefined>(undefined);
	const restoreRef = useRef<Visit | undefined>(undefined);
	const scope = (visit?: Visit) => Boolean(visit && visit.parent === parent && visit.token === token);
	const open = view && scope(view.visit) ? view : undefined;

	useLayoutEffect(
		() => () => {
			const visit = visitRef.current;
			if (visit?.parent === parent && visit.token === token) {
				visit.controller.abort();
				visitRef.current = undefined;
			}
			restoreRef.current = undefined;
		},
		[parent, token],
	);
	useLayoutEffect(() => {
		const same = (visit?: Visit) => visit?.parent === parent && visit.token === token;
		setView((old) => (same(old?.visit) ? old : undefined));
		setPending((old) => (same(old) ? old : undefined));
		setError((old) => (same(old?.visit) ? old : undefined));
		setReferences((old) => (old?.parent === parent && old.token === token ? old : undefined));
	}, [parent, token]);
	useLayoutEffect(() => {
		const restore = restoreRef.current;
		if (open || !restore) return;
		restoreRef.current = undefined;
		if (!scope(restore)) return;
		if (restore.bookmark) chatRef.current?.restoreReadingPosition(restore.bookmark);
		const target = restore.trigger.isConnected
			? restore.trigger
			: pane.current?.querySelector<HTMLElement>(
					`[data-lan-subagent="${CSS.escape(restore.child.shortId)}"]`,
				);
		(target ?? pane.current)?.focus({ preventScroll: true });
	});

	useEffect(() => {
		if (!parent || !rowState || !token || !connected) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const refresh = async () => {
			try {
				const res = await fetch(subagentPath(parent), {
					cache: "no-store",
					headers: { Authorization: `Bearer ${token}` },
					signal: controller.signal,
				});
				if (controller.signal.aborted) return;
				if (res.status === 401) return useLanStore.getState().logout();
				if (res.ok || res.status === 404) {
					const data = res.ok ? ((await res.json()) as { refs: LanSubagentReference[] }) : { refs: [] };
					if (!controller.signal.aborted)
						setReferences({ parent, token, refs: new Map(data.refs.map((item) => [item.shortId, item])) });
					if (rowState.startsWith("idle:")) return;
				}
			} catch {
				/* Retry temporary failures without clearing known references. */
			}
			if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 2500);
		};
		void refresh();
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [parent, token, rowState, connected]);

	const onOpen = (child: LanSubagentReference, title: string, trigger: HTMLButtonElement) => {
		if (!parent || !token || open || visitRef.current?.child.ref === child.ref) return;
		visitRef.current?.controller.abort();
		const visit: Visit = { parent, token, child, title, trigger, controller: new AbortController() };
		visitRef.current = visit;
		setPending(visit);
		setError(undefined);
		let started = false;
		let visible = false;
		let latest: LanSubagentInspection | null = null;
		let connection: View["connection"] = "connected";
		const update = () => {
			if (visible) setView({ visit, snapshot: latest, connection });
		};
		const current = () =>
			visitRef.current === visit &&
			!visit.controller.signal.aborted &&
			useLanStore.getState().token === token;
		const connect = async () => {
			const outcome = await readSubagentStream(parent, child, token, visit.controller.signal, (snapshot) => {
				if (!current()) return;
				latest = snapshot;
				connection = "connected";
				if (!started) {
					started = true;
					slide(pane.current, "push", () => {
						if (!current()) return;
						visit.bookmark = chatRef.current?.captureReadingPosition(trigger);
						setPending(undefined);
						visible = true;
						update();
					});
				} else update();
			});
			if (!current()) return;
			if (outcome === "auth") return useLanStore.getState().logout();
			if (!started) {
				visitRef.current = undefined;
				setPending(undefined);
				setError({ visit, message: outcome === "missing" ? subagentCopy.missing : subagentCopy.failed });
				return;
			}
			if (outcome === "missing") {
				latest = null;
				connection = "missing";
				update();
				return;
			}
			connection = "reconnecting";
			update();
			const stopRetry = () => clearTimeout(retry);
			const retry = setTimeout(() => {
				visit.controller.signal.removeEventListener("abort", stopRetry);
				if (current()) void connect();
			}, 1500);
			visit.controller.signal.addEventListener("abort", stopRetry, { once: true });
		};
		void connect();
	};

	const close = () => {
		if (!open) return;
		open.visit.controller.abort();
		visitRef.current = undefined;
		slide(pane.current, "pop", () => {
			restoreRef.current = open.visit;
			setView(undefined);
		});
	};
	const refs = references?.parent === parent && references.token === token ? references.refs : NO_REFS;
	const renderSubagents: RenderSubagents = (runs) => (
		<SubagentCard
			runs={runs}
			references={refs}
			onOpen={onOpen}
			pending={scope(pending) ? pending?.child.ref : undefined}
		/>
	);
	return {
		active: open,
		close,
		cancelPending: () => {
			if (open || !visitRef.current) return;
			visitRef.current.controller.abort();
			visitRef.current = undefined;
			setPending(undefined);
		},
		chatRef,
		renderSubagents,
		feedback: scope(pending) ? subagentCopy.opening : scope(error?.visit) ? error?.message : undefined,
	};
}

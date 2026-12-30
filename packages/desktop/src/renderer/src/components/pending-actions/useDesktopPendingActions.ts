import { useEffect, useState } from "react";
import { getPi } from "../../api";

export interface DesktopPendingActions {
	mount: HTMLDivElement;
	layout(width: number, height: number): void;
	restore(): Promise<boolean>;
	dragStart(x: number, y: number): void;
	dragMove(x: number, y: number): void;
	dragEnd(x: number, y: number): void;
	dragCancel(): void;
}

/** Only styles cross into the native surface. The portal and all actions still run in the workbench. */
function initializeDocument(doc: Document, signal: AbortSignal) {
	const root = doc.documentElement;
	const source = document.documentElement;
	const syncTheme = () => {
		for (const name of ["data-theme", "class", "lang", "dir", "style"]) {
			const value = source.getAttribute(name);
			if (value === null) root.removeAttribute(name);
			else root.setAttribute(name, value);
		}
		root.style.background = "transparent";
	};
	syncTheme();
	const theme = new MutationObserver(syncTheme);
	theme.observe(source, {
		attributes: true,
		attributeFilter: ["data-theme", "class", "lang", "dir", "style"],
	});
	signal.addEventListener("abort", () => theme.disconnect(), { once: true });

	const base = doc.createElement("base");
	base.href = document.baseURI;
	doc.head.append(base);
	const stylesReady = Promise.all(
		Array.from(
			document.head.querySelectorAll<HTMLStyleElement | HTMLLinkElement>('style, link[rel="stylesheet"]'),
			(style) => {
				const clone = doc.importNode(style, true);
				if (clone.tagName === "STYLE") {
					doc.head.append(clone);
					return Promise.resolve();
				}
				(clone as HTMLLinkElement).href = (style as HTMLLinkElement).href;
				return new Promise<void>((resolve, reject) => {
					clone.addEventListener("load", () => resolve(), { once: true, signal });
					clone.addEventListener(
						"error",
						() => reject(new Error("Pending actions stylesheet failed to load")),
						{ once: true, signal },
					);
					signal.addEventListener("abort", () => resolve(), { once: true });
					doc.head.append(clone);
				});
			},
		),
	);
	doc.body.style.cssText = "background: transparent; margin: 0; overflow: hidden;";
	const mount = doc.createElement("div");
	// Measure intrinsic content and pin it to the right even between the DOM
	// commit and the native resize. The toggle must never slide off that edge.
	mount.style.cssText = "position: absolute; top: 0; right: 0; display: inline-flex; width: max-content;";
	doc.body.append(mount);
	return { mount, stylesReady };
}

export function useDesktopPendingActions(active: boolean): DesktopPendingActions | null {
	const [surface, setSurface] = useState<DesktopPendingActions | null>(null);
	useEffect(() => {
		if (!active) return;
		const lifetime = new AbortController();
		const { signal } = lifetime;
		const release = () => {
			if (signal.aborted) return;
			lifetime.abort();
			setSurface(null);
		};
		void (async () => {
			try {
				const pi = getPi();
				const close = (target: string) => {
					void pi.windowPendingActions({ command: { kind: "close", token: target } }).catch(() => {});
				};
				const result = await pi.windowPendingActions({ command: { kind: "prepare" } });
				if (typeof result !== "string") return release();
				if (signal.aborted) return close(result);
				signal.addEventListener("abort", () => close(result), { once: true });
				const popup = window.open("about:blank", result);
				if (!popup) return release();
				popup.addEventListener("pagehide", release, { once: true, signal });
				const { mount, stylesReady } = initializeDocument(popup.document, signal);
				await stylesReady;
				if (signal.aborted) return;
				let lastHit: boolean | undefined;
				let dragging = false;
				if (pi.platform === "darwin") {
					const hit = (active: boolean) => {
						if (signal.aborted || dragging || lastHit === active) return;
						lastHit = active;
						void pi.windowPendingActions({ command: { kind: "hit", token: result, active } }).catch(release);
					};
					const doc = mount.ownerDocument;
					// Electron forwards mouse moves even while the rest of the canvas is click-through.
					doc.addEventListener(
						"mousemove",
						(event) => {
							hit(Boolean((event.target as Element | null)?.closest?.("[data-pending-hit]")));
						},
						{ passive: true, signal },
					);
					doc.documentElement.addEventListener("mouseleave", () => hit(false), { passive: true, signal });
				}
				setSurface({
					mount,
					layout(width, height) {
						if (signal.aborted) return;
						// The host rechecks the cursor against the new logical bounds.
						lastHit = undefined;
						void pi
							.windowPendingActions({ command: { kind: "layout", token: result, width, height } })
							.catch(release);
					},
					async restore() {
						if (signal.aborted) return false;
						return (await pi.windowPendingActions({ command: { kind: "restore", token: result } })) === true;
					},
					dragStart(x, y) {
						if (signal.aborted) return;
						dragging = true;
						void pi
							.windowPendingActions({ command: { kind: "dragStart", token: result, x, y } })
							.catch(release);
					},
					dragMove(x, y) {
						if (signal.aborted) return;
						void pi
							.windowPendingActions({ command: { kind: "dragMove", token: result, x, y } })
							.catch(release);
					},
					dragEnd(x, y) {
						if (signal.aborted) return;
						dragging = false;
						// Captured event targets did not describe hit-testing; the host rechecks on finish.
						lastHit = undefined;
						void pi
							.windowPendingActions({ command: { kind: "dragEnd", token: result, x, y } })
							.catch(release);
					},
					dragCancel() {
						if (signal.aborted) return;
						dragging = false;
						lastHit = undefined;
						void pi.windowPendingActions({ command: { kind: "dragCancel", token: result } }).catch(release);
					},
				});
			} catch {
				release();
			}
		})();
		return release;
	}, [active]);
	return active ? surface : null;
}

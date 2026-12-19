import {
	type EnvironmentRef,
	environmentRef,
	type RemoteEventBoundary,
	SUBSCRIPTION_TABLE,
	type SubscriptionChannel,
	type SubscriptionPayload,
} from "@percho/shared";
import { getWorkbenchWindow } from "../workbench-window";

/** Window-owned sensitive events must never fall back to the first available window. */
export function sendToWindow<C extends SubscriptionChannel>(
	window: Electron.BrowserWindow,
	channel: C,
	payload: NoInfer<SubscriptionPayload<C>>,
): void {
	if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, payload);
}

/** 向 renderer 推事件（backend 事件转发 + 更新状态共用） */
export function sendToRenderer<C extends SubscriptionChannel>(
	channel: C,
	payload: NoInfer<SubscriptionPayload<C>>,
	environment?: EnvironmentRef,
	boundary?: RemoteEventBoundary,
): void {
	if (environment) {
		const def = Object.values(SUBSCRIPTION_TABLE).find((entry) => entry.channel === channel);
		if (def?.scope !== "environment") throw new Error("Desktop events cannot originate remotely");
		environment = environmentRef(environment);
	}
	const window = getWorkbenchWindow();
	if (window && !window.webContents.isDestroyed()) {
		if (environment && boundary) window.webContents.send(channel, payload, environment, boundary);
		else if (environment) window.webContents.send(channel, payload, environment);
		else window.webContents.send(channel, payload);
	}
}

/** Explicit source binding; infer the payload from the channel, never from a mismatched source. */
export function forward<C extends SubscriptionChannel>(
	subscribe: (handler: (payload: NoInfer<SubscriptionPayload<C>>) => void) => void,
	channel: C,
): void {
	subscribe((payload) => sendToRenderer(channel, payload));
}

import { APP_CHANNELS, IpcChannels } from "@percho/shared";
import { app, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from "electron";
import { sendToWindow } from "./ipc/send";
import { LoginCallbackReceiver, type LoginCallbackRequest } from "./login-callback";

const owners = new WeakMap<WebContents, { receiver: LoginCallbackReceiver }>();
const receivers = new Set<LoginCallbackReceiver>();
let quitting = false;
let language: "zh" | "en" | undefined;

export function setLoginCallbackLanguage(value: "zh" | "en"): void {
	language = value;
}

/** Only windows constructed by the workbench register this capability. */
export function attachLoginCallbacks(window: BrowserWindow): void {
	const contents = window.webContents;
	let closed = false;
	const create = () => {
		const receiver = new LoginCallbackReceiver(
			(payload) => {
				if (
					quitting ||
					closed ||
					owners.get(contents)?.receiver !== receiver ||
					window.isDestroyed() ||
					contents.isDestroyed()
				)
					return;
				sendToWindow(window, IpcChannels.LoginCallback, payload);
				if (window.isMinimized()) window.restore();
				window.show();
				if (process.platform === "darwin") app.focus({ steal: true });
				window.focus();
			},
			() => language ?? (app.getLocale().startsWith("zh") ? "zh" : "en"),
		);
		receivers.add(receiver);
		return receiver;
	};
	const owner = { receiver: create() };
	owners.set(contents, owner);
	const release = (receiver: LoginCallbackReceiver) => {
		void receiver.dispose().then(() => receivers.delete(receiver));
	};
	const replace = () => {
		if (closed || quitting) return;
		release(owner.receiver);
		owner.receiver = create();
	};
	contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
		if (isMainFrame && !isInPlace) replace();
	});
	contents.on("render-process-gone", replace);
	const close = () => {
		if (closed) return;
		closed = true;
		owners.delete(contents);
		release(owner.receiver);
	};
	contents.once("destroyed", close);
	window.once("closed", close);
}

function receiverFor(event?: IpcMainInvokeEvent): LoginCallbackReceiver {
	if (!event || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame)
		throw new Error("Invalid login callback source");
	const owner = owners.get(event.sender);
	if (!owner) throw new Error("Invalid login callback source");
	return owner.receiver;
}

export async function startLoginCallback(
	request: LoginCallbackRequest,
	event?: IpcMainInvokeEvent,
): Promise<{ ready: boolean }> {
	APP_CHANNELS.startLoginCallback.validate(request);
	const receiver = receiverFor(event);
	if (quitting) return { ready: false };
	return receiver.start(request);
}

export async function cancelLoginCallback(
	request: { loginId: string },
	event?: IpcMainInvokeEvent,
): Promise<void> {
	APP_CHANNELS.cancelLoginCallback.validate(request);
	await receiverFor(event).cancel(request.loginId);
}

export async function shutdownLoginCallbacks(): Promise<void> {
	quitting = true;
	await Promise.all([...receivers].map((receiver) => receiver.dispose()));
	receivers.clear();
}

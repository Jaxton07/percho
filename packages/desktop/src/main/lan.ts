import { networkInterfaces } from "node:os";
import { LanConfigService, LanObserverServer, type PiBackend } from "@percho/backend";
import type { LanStatus } from "@percho/shared";
import * as QRCode from "qrcode";
// lan-web 单文件产物（vite-plugin-singlefile；需先跑 build:lan-web，dev/build 脚本已前置）
import lanWebHtml from "../lan-web/dist/lan-web/index.html?raw";
import { LAN_ICON_PNG_BASE64 } from "./lan-icon";
import { createLocalLanNavigation } from "./lan-navigation";
import { loadUiState } from "./ui-state";

export interface LanObserverHandle {
	getStatus(): Promise<LanStatus>;
	setEnabled(enabled: boolean): Promise<LanStatus>;
	/** M2 远程控制二级开关；独立于观察开关，允许先配置后开观察。 */
	setRemoteControl(enabled: boolean): Promise<LanStatus>;
	stop(): Promise<void>;
}

/** PWA 轻量壳清单（「添加到主屏」全屏）；token 不进 start_url，页面自行从 localStorage 恢复。 */
const PWA_MANIFEST = JSON.stringify({
	name: "Percho Remote",
	short_name: "Percho",
	start_url: "./",
	scope: "./",
	display: "standalone",
	background_color: "#17171a",
	theme_color: "#17171a",
	icons: [{ src: "/icon.png", sizes: "512x512", type: "image/png", purpose: "any" }],
});

/** Electron 接线：配置落 userData，HTTP server 仍完全位于纯 Node backend。 */
export async function initLanObserver(
	backend: PiBackend,
	configPath: string,
	auditPath?: string,
): Promise<LanObserverHandle> {
	const config = new LanConfigService(configPath);
	const navigation = createLocalLanNavigation(backend);
	const server = new LanObserverServer(backend, config, {
		pageHtml: lanWebHtml,
		navigation,
		newSessionDefaults: async () => {
			const state = await loadUiState();
			return { ...state?.lastUsedModel, thinkingLevel: state?.lastUsedThinkingLevel };
		},
		pwaManifest: PWA_MANIFEST,
		iconPng: Buffer.from(LAN_ICON_PNG_BASE64, "base64"),
		auditPath,
	});
	const saved = await config.load();
	if (saved.enabled && saved.token) await server.start();

	return {
		getStatus: async () => statusWithUrls(server, config),
		setEnabled: async (enabled) => {
			if (enabled) {
				await config.save({ enabled: true });
				await config.rotateToken();
				await server.start();
			} else {
				await server.stop();
				await config.save({ enabled: false });
			}
			return statusWithUrls(server, config);
		},
		setRemoteControl: async (remoteControl) => {
			// 运行态即刻生效：server 在处理写请求时实时读 config 缓存，无需重启
			await config.save({ remoteControl });
			return statusWithUrls(server, config);
		},
		stop: () => server.stop(),
	};
}

async function statusWithUrls(server: LanObserverServer, config: LanConfigService): Promise<LanStatus> {
	const saved = await config.load();
	const status = server.status();
	if (!status.port || !saved.token) return status;
	const urls = localIpv4Addresses().map((address) => `http://${address}:${status.port}/?t=${saved.token}`);
	return { ...status, urls, qrDataUrl: urls[0] ? await QRCode.toDataURL(urls[0]) : null };
}

/** 物理接口（en、eth、wlan 前缀）优先；跳过 loopback/VPN/bridge，再按接口名和地址稳定排序。 */
function localIpv4Addresses(): string[] {
	const entries = Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
		(addresses ?? [])
			.filter(
				(address) =>
					address.family === "IPv4" && !address.internal && !address.address.startsWith("169.254."),
			)
			.map((address) => ({ name, address: address.address })),
	);
	entries.sort(
		(a, b) =>
			interfaceRank(a.name) - interfaceRank(b.name) ||
			a.name.localeCompare(b.name) ||
			a.address.localeCompare(b.address),
	);
	return [...new Set(entries.map((entry) => entry.address))];
}

function interfaceRank(name: string): number {
	if (/^(en|eth|wlan|wl)/i.test(name)) return 0;
	if (/^(utun|bridge|awdl|llw|lo)/i.test(name)) return 2;
	return 1;
}

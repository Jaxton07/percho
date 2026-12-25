import { randomBytes } from "node:crypto";
import type { LanObserverConfig } from "@percho/shared";
import { parseConfigObject } from "../config-object";
import { Emitter } from "../emitter";
import { JsonStore } from "../json-store";

const DEFAULT_CONFIG: LanObserverConfig = { enabled: false, port: 7331, token: null, remoteControl: false };
const fields = Object.keys(DEFAULT_CONFIG);

function normalizeConfig(raw: Record<string, unknown>): LanObserverConfig {
	return {
		enabled: raw.enabled === true,
		port: validPort(raw.port) ? raw.port : DEFAULT_CONFIG.port,
		token: typeof raw.token === "string" && raw.token.length > 0 ? raw.token : null,
		// 旧配置缺字段 → false（M2 二级开关，缺省关）
		remoteControl: raw.remoteControl === true,
	};
}

/** userData/lan-observer.json 的原子持久化与字段规整。 */
export class LanConfigService {
	private cache: LanObserverConfig | null = null;
	private saves: Promise<unknown> = Promise.resolve();
	private readonly changes = new Emitter<{ current: LanObserverConfig; previous: LanObserverConfig }>();

	onChanged(
		handler: (change: { current: LanObserverConfig; previous: LanObserverConfig }) => void,
	): () => void {
		return this.changes.subscribe(handler);
	}

	private readonly store: JsonStore<Record<string, unknown>>;

	constructor(configPath: string) {
		this.store = new JsonStore({
			path: configPath,
			defaultValue: () => ({}),
			parse: (text) => parseConfigObject(text, fields),
		});
	}

	async load(): Promise<LanObserverConfig> {
		await this.saves.catch(() => {});
		if (this.cache) return this.cache;
		const raw = await this.store.read();
		this.cache ??= normalizeConfig(raw);
		return this.cache;
	}

	/** 同步读缓存（首次 load 之前为 null）；server.status() 等同步路径用。 */
	cached(): LanObserverConfig | null {
		return this.cache;
	}

	save(patch: Partial<LanObserverConfig>): Promise<LanObserverConfig> {
		const result = this.saves
			.catch(() => {})
			.then(async () => {
				let persisted = DEFAULT_CONFIG;
				const stored = await this.store.update((raw) => {
					persisted = normalizeConfig(raw);
					return {
						...raw,
						enabled: patch.enabled ?? persisted.enabled,
						port: validPort(patch.port) ? patch.port : persisted.port,
						token: patch.token === undefined ? persisted.token : patch.token || null,
						remoteControl: patch.remoteControl ?? persisted.remoteControl,
					};
				});
				const next = normalizeConfig(stored);
				// 监听者可能还在使用旧缓存中的令牌或控制权限。
				const previous = this.cache ?? persisted;
				this.cache = next;
				this.changes.emit({ current: next, previous });
				return next;
			});
		this.saves = result;
		return result;
	}

	/** 每次启用前轮换 token，并原子写盘。 */
	async rotateToken(): Promise<string> {
		const token = randomBytes(12).toString("base64url");
		await this.save({ token });
		return token;
	}
}

function validPort(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

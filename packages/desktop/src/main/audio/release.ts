import type { AudioFeature } from "@percho/shared";

export const releases = "https://github.com/Jaxton07/percho-audio/releases";
export type Feature = AudioFeature;
export interface Asset {
	name: string;
	bytes: number;
	digest: string;
	files: Record<string, string>;
}
export interface Release {
	protocol: number;
	tag: string;
	assets: Record<string, Asset>;
	models?: Partial<Record<Feature, string>>;
}
export type Download = (
	url: string,
	init: { signal: AbortSignal; credentials: "omit"; cache?: "no-store" },
) => Promise<{ ok: boolean; body: AsyncIterable<Uint8Array> | null }>;

const maxIndexBytes = 256 * 1024;
const sha256 = /^[a-f0-9]{64}$/;
const assetName = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const fileName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,126}[A-Za-z0-9]$/;
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validAsset(key: string, value: unknown): value is Asset {
	if (
		!assetName.test(key) ||
		!object(value) ||
		value.name !== key ||
		typeof value.digest !== "string" ||
		!sha256.test(value.digest) ||
		typeof value.bytes !== "number" ||
		!Number.isSafeInteger(value.bytes) ||
		value.bytes <= 0 ||
		value.bytes > 1024 ** 3 ||
		!object(value.files)
	)
		return false;
	// These names become both tar arguments and local paths. Only flat regular files are supported.
	const files = Object.entries(value.files);
	const names = new Set(files.map(([name]) => name.toLowerCase()));
	return (
		files.length > 0 &&
		files.length <= 128 &&
		names.size === files.length &&
		files.every(
			([name, hash]) =>
				fileName.test(name) && !reserved.test(name) && typeof hash === "string" && sha256.test(hash),
		)
	);
}

export function parseRelease(text: string): Release {
	if (Buffer.byteLength(text) > maxIndexBytes) throw new Error("Oversized audio index");
	const data: unknown = JSON.parse(text);
	if (
		!object(data) ||
		data.protocol !== 1 ||
		typeof data.tag !== "string" ||
		data.tag.length > 64 ||
		!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(data.tag) ||
		!object(data.assets)
	)
		throw new Error("Unsupported audio release");
	const assets: Record<string, Asset> = {};
	for (const [key, asset] of Object.entries(data.assets)) {
		if (!validAsset(key, asset)) throw new Error("Invalid audio asset");
		assets[key] = asset;
	}
	const models: Release["models"] = {};
	if (data.models !== undefined) {
		if (!object(data.models)) throw new Error("Invalid audio models");
		for (const kind of ["asr", "tts"] as const) {
			const name = data.models[kind];
			if (name === undefined) continue;
			if (typeof name !== "string" || !Object.hasOwn(assets, name) || name.startsWith("runtime-"))
				throw new Error("Unknown audio model");
			models[kind] = name;
		}
	}
	return { protocol: data.protocol, tag: data.tag, assets, models };
}

async function fetchRelease(download: Download, signal: AbortSignal) {
	const response = await download(`${releases}/latest/download/index.json`, {
		credentials: "omit",
		cache: "no-store",
		signal,
	});
	if (!response.ok || !response.body) throw new Error("Audio index unavailable");
	const chunks: Uint8Array[] = [];
	let length = 0;
	for await (const chunk of response.body) {
		length += chunk.length;
		if (length > maxIndexBytes) throw new Error("Oversized audio index");
		chunks.push(chunk);
	}
	return parseRelease(Buffer.concat(chunks).toString("utf8"));
}

// Share one lookup between the two settings rows. Installs always resolve a fresh stable release.
let lookup: { expires: number; result: Promise<Release> } | undefined;
export function latestRelease(download: Download, signal?: AbortSignal): Promise<Release> {
	if (!signal && lookup && Date.now() < lookup.expires) return lookup.result;
	const timeout = AbortSignal.timeout(15_000);
	const result = fetchRelease(download, signal ? AbortSignal.any([signal, timeout]) : timeout);
	if (signal) {
		return result.then((release) => {
			lookup = { expires: Date.now() + 60_000, result: Promise.resolve(release) };
			return release;
		});
	}
	lookup = { expires: Date.now() + 60_000, result };
	void result.catch(() => {
		if (lookup?.result === result) lookup = undefined;
	});
	return result;
}

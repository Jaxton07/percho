// 匿名使用统计接收端：只接受约定字段的每日心跳，写入 Workers Analytics Engine。
// 不读取、不保存 IP、User-Agent 或其他请求头；国家来自 Cloudflare 附带的 request.cf.country。

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,24})?$/;
const CHANNELS = ["stable", "beta"];
const PLATFORMS = ["darwin", "win32", "linux"];
const ARCHES = ["arm64", "x64"];
const MAX_BODY_BYTES = 1024;
const TOO_LARGE = Symbol("heartbeat body too large");

async function readHeartbeat(request) {
	const reader = request.body?.getReader();
	if (!reader) return null;
	const bytes = new Uint8Array(MAX_BODY_BYTES);
	let offset = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (offset + value.byteLength > bytes.length) {
				void reader.cancel().catch(() => {});
				return TOO_LARGE;
			}
			bytes.set(value, offset);
			offset += value.byteLength;
		}
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)));
	} catch {
		return null;
	} finally {
		reader.releaseLock();
	}
}

function isHeartbeat(body) {
	return (
		typeof body?.id === "string" &&
		UUID.test(body.id) &&
		typeof body.version === "string" &&
		VERSION.test(body.version) &&
		CHANNELS.includes(body.channel) &&
		PLATFORMS.includes(body.platform) &&
		ARCHES.includes(body.arch)
	);
}

export default {
	async fetch(request, env) {
		if (request.method !== "POST" || new URL(request.url).pathname !== "/hb") {
			return new Response(null, { status: 404 });
		}
		const body = await readHeartbeat(request);
		if (body === TOO_LARGE) return new Response(null, { status: 413 });
		if (!isHeartbeat(body)) return new Response(null, { status: 400 });
		// index1 = 安装标识；blob1..5 = 版本、通道、平台、架构、国家
		env.USAGE.writeDataPoint({
			indexes: [body.id],
			blobs: [body.version, body.channel, body.platform, body.arch, request.cf?.country ?? ""],
		});
		return new Response(null, { status: 204 });
	},
};

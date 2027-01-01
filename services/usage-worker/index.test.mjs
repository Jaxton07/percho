import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./src/index.js";

const valid = {
	id: "3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b",
	version: "0.8.0-beta.1",
	channel: "beta",
	platform: "darwin",
	arch: "arm64",
};

function call(body, { method = "POST", path = "/hb", country = "CN", length } = {}) {
	const points = [];
	const request = new Request(`https://stats.percho.org${path}`, {
		method,
		headers: {
			"content-type": "application/json",
			"user-agent": "Percho",
			"cf-connecting-ip": "203.0.113.9",
			...(length === undefined ? {} : { "content-length": String(length) }),
		},
		duplex: "half",
		body:
			method !== "POST"
				? undefined
				: typeof body === "string" || body instanceof ReadableStream
					? body
					: JSON.stringify(body),
	});
	Object.defineProperty(request, "cf", { value: country === null ? undefined : { country } });
	const env = { USAGE: { writeDataPoint: (point) => points.push(point) } };
	return worker.fetch(request, env).then((response) => ({ status: response.status, points }));
}

test("合法心跳写入一条记录，只含约定字段和国家", async () => {
	const { status, points } = await call({ ...valid, extra: "/Users/me/secret" });
	assert.equal(status, 204);
	assert.deepEqual(points, [
		{ indexes: [valid.id], blobs: ["0.8.0-beta.1", "beta", "darwin", "arm64", "CN"] },
	]);
	const written = JSON.stringify(points);
	for (const leaked of ["203.0.113.9", "Percho", "secret"]) assert.equal(written.includes(leaked), false);
});

test("取不到国家时记为空", async () => {
	const { status, points } = await call(valid, { country: null });
	assert.equal(status, 204);
	assert.equal(points[0].blobs[4], "");
});

test("字段不合法时返回 400 且不写入", async () => {
	for (const body of [
		{ ...valid, id: "not-a-uuid" },
		{ ...valid, version: "latest" },
		{ ...valid, channel: "dev" },
		{ ...valid, platform: "android" },
		{ ...valid, arch: "ia32" },
		{ ...valid, id: undefined },
		"not json",
		null,
	]) {
		const { status, points } = await call(body);
		assert.equal(status, 400);
		assert.equal(points.length, 0);
	}
});

test("按实际字节限制多字节请求，包括缺失或虚报长度头的分块请求", async () => {
	const bytes = new TextEncoder().encode(JSON.stringify({ ...valid, extra: "兔".repeat(400) }));
	for (const length of [undefined, 5, bytes.length]) {
		let canceled = false;
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(bytes.subarray(0, 512));
				controller.enqueue(bytes.subarray(512));
				// 模拟尚未结束的请求：超过限制后不应再等 EOF。
			},
			cancel() {
				canceled = true;
			},
		});
		assert.deepEqual(await call(body, { length }), { status: 413, points: [] });
		assert.equal(canceled, true);
	}
});

test("限制边界允许完整心跳，JSON 编码损坏不写入", async () => {
	const body = JSON.stringify(valid).padEnd(1024, " ");
	assert.equal((await call(body)).status, 204);
	assert.deepEqual(await call(`${body} `), { status: 413, points: [] });
	assert.deepEqual(await call(body.slice(0, 12)), { status: 400, points: [] });
});

test("其他路径或方法返回 404 且不写入", async () => {
	for (const options of [{ path: "/" }, { path: "/hb/x" }, { method: "GET" }, { method: "PUT" }]) {
		const { status, points } = await call(valid, options);
		assert.equal(status, 404);
		assert.equal(points.length, 0);
	}
});

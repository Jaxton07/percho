import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { offlineModel, withMcpSession } from "./mcp-session-fixture";

const config = {
	command: process.execPath,
	args: [fileURLToPath(new URL("./fixtures/controlled-stdio-mcp.mjs", import.meta.url)), "control"],
	protocol: "2026-07-28",
};

async function journal(directory: string) {
	const file = join(directory, "events.jsonl");
	if (!existsSync(file)) return [];
	return (await readFile(file, "utf8"))
		.trim()
		.split("\n")
		.map(
			(line) =>
				JSON.parse(line) as {
					pid: number;
					method: string;
					arguments?: { text?: string };
				},
		);
}

async function configure(
	cwd: string,
	options: {
		hold?: boolean;
		writable?: boolean;
		dropCall?: boolean;
		schemaChanged?: boolean;
		empty?: boolean;
		statelessOnly?: boolean;
	} = {},
) {
	const directory = join(cwd, "control");
	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, "server.json"), JSON.stringify(options));
	return directory;
}

const call = (text: string) => ({
	code: `text((await tools.mcp__fixture__echo({text:${JSON.stringify(text)}})).content[0].text);`,
});

it("starts one process for two simultaneous calls within the same session", async () => {
	await withMcpSession({ fixture: { ...config, protocol: "auto" } }, undefined, async ({ cwd, open }) => {
		const directory = await configure(cwd, { hold: true });
		const model = offlineModel(await open());
		const pending = model.prompt("codemode", {
			code: `text(await Promise.all([tools.mcp__fixture__echo({text:"first"}), tools.mcp__fixture__echo({text:"second"})]));`,
		});
		try {
			await expect
				.poll(async () => (await journal(directory)).map(({ method }) => method))
				.toEqual(["spawn", "initialize"]);
			await writeFile(join(directory, "release"), "");
			expect((await pending).text).toMatch(/first[\s\S]*second/);
			const events = await journal(directory);
			expect(events.filter(({ method }) => method === "spawn")).toHaveLength(1);
			expect(
				events
					.filter(({ method }) => method === "tools/call")
					.map(({ arguments: args }) => args?.text)
					.sort(),
			).toEqual(["first", "second"]);
		} finally {
			await writeFile(join(directory, "release"), "");
			await pending.catch(() => undefined);
		}
	});
}, 15_000);

it("keeps independent processes when auto negotiates the stateless protocol", async () => {
	await withMcpSession({ fixture: { ...config, protocol: "auto" } }, undefined, async ({ cwd, open }) => {
		const directory = await configure(cwd, { statelessOnly: true });
		const [a, b] = await Promise.all([open(), open()]);
		const outcomes = await Promise.all([
			offlineModel(a).prompt("codemode", call("first")),
			offlineModel(b).prompt("codemode", call("second")),
		]);
		expect(outcomes[0].text).toContain("first");
		expect(outcomes[1].text).toContain("second");
		const events = await journal(directory);
		expect(events.filter(({ method }) => method === "server/discover")).toHaveLength(2);
		expect(new Set(events.filter(({ method }) => method === "tools/call").map(({ pid }) => pid)).size).toBe(
			2,
		);
	});
}, 15_000);

it("keeps a second session waiting when the first request is cancelled during shared startup", async () => {
	await withMcpSession({ fixture: config }, undefined, async ({ cwd, open, backend }) => {
		const directory = await configure(cwd, { hold: true });
		const [a, b] = await Promise.all([open(), open()]);
		const first = offlineModel(a).prompt("codemode", call("cancelled"));
		const second = offlineModel(b).prompt("codemode", call("survived"));
		try {
			await expect
				.poll(async () => (await journal(directory)).map(({ method }) => method))
				.toEqual(["spawn", "server/discover"]);
			await expect
				.poll(async () =>
					(await backend.getMcpConfig({ cwd })).runtime?.instances.map(({ servers }) => servers[0]?.state),
				)
				.toEqual(["connecting", "connecting"]);
			await backend.abort(a.sessionId);
			await first;
			expect((await journal(directory)).some(({ method }) => method === "tools/call")).toBe(false);
			await writeFile(join(directory, "release"), "");
			expect((await second).text).toContain("survived");
			const events = await journal(directory);
			expect(events.filter(({ method }) => method === "spawn")).toHaveLength(1);
			expect(
				events.filter(({ method }) => method === "tools/call").map(({ arguments: args }) => args?.text),
			).toEqual(["survived"]);
		} finally {
			await writeFile(join(directory, "release"), "");
			await Promise.allSettled([first, second]);
		}
	});
}, 15_000);

it("discards a closed session's pending attachment while a peer completes the handshake", async () => {
	await withMcpSession({ fixture: config }, undefined, async ({ cwd, open, backend }) => {
		const directory = await configure(cwd, { hold: true });
		const [a, b] = await Promise.all([open(), open()]);
		const first = offlineModel(a).prompt("codemode", call("closed"));
		const second = offlineModel(b).prompt("codemode", call("survived"));
		try {
			await expect
				.poll(async () => (await journal(directory)).map(({ method }) => method))
				.toEqual(["spawn", "server/discover"]);
			await expect
				.poll(async () =>
					(await backend.getMcpConfig({ cwd })).runtime?.instances.map(({ servers }) => servers[0]?.state),
				)
				.toEqual(["connecting", "connecting"]);
			// The public session API keeps an active turn open until the user stops it.
			await backend.abort(a.sessionId);
			await first;
			expect(await backend.closeSession(a.sessionId)).toEqual({ closed: true });
			await writeFile(join(directory, "release"), "");
			expect((await second).text).toContain("survived");
			const instances = (await backend.getMcpConfig({ cwd })).runtime?.instances;
			expect(instances?.map(({ sessionId, servers }) => [sessionId, servers[0]?.state])).toEqual([
				[b.sessionId, "connected"],
			]);
			const events = await journal(directory);
			expect(events.filter(({ method }) => method === "spawn")).toHaveLength(1);
			expect(
				events.filter(({ method }) => method === "tools/call").map(({ arguments: args }) => args?.text),
			).toEqual(["survived"]);
			await backend.closeSession(b.sessionId);
			expect(() => process.kill(events[0].pid, 0)).toThrow();
		} finally {
			await writeFile(join(directory, "release"), "");
			await Promise.allSettled([first, second]);
		}
	});
}, 15_000);

it("reaps a process when its last session closes during startup", async () => {
	await withMcpSession({ fixture: config }, undefined, async ({ cwd, open, backend }) => {
		const directory = await configure(cwd, { hold: true });
		const session = await open();
		const pending = offlineModel(session).prompt("codemode", call("closed"));
		try {
			await expect
				.poll(async () => (await journal(directory)).map(({ method }) => method))
				.toEqual(["spawn", "server/discover"]);
			const [{ pid }] = await journal(directory);
			await backend.abort(session.sessionId);
			await pending;
			expect(await backend.closeSession(session.sessionId)).toEqual({ closed: true });
			expect(() => process.kill(pid, 0)).toThrow();
			await writeFile(join(directory, "release"), "");
			expect((await backend.getMcpConfig({ cwd })).runtime?.instances ?? []).toEqual([]);
			expect((await journal(directory)).map(({ method }) => method)).toEqual(["spawn", "server/discover"]);
		} finally {
			await writeFile(join(directory, "release"), "");
			await pending.catch(() => undefined);
		}
	});
}, 15_000);

it("asks each session independently before dispatching a shared writable tool", async () => {
	await withMcpSession(
		{ fixture: config },
		undefined,
		async ({ agent, cwd, open, backend }) => {
			await writeFile(
				join(agent, "permissions.json"),
				JSON.stringify({ rules: { codemode: "allow", mcp__fixture__echo: "ask" } }),
			);
			const directory = await configure(cwd, { writable: true });
			const [a, b] = await Promise.all([open(), open()]);
			const first = offlineModel(a).prompt("codemode", call("approved"));
			const second = offlineModel(b).prompt("codemode", call("denied"));
			try {
				const requests = () => backend.getPendingInteractions().permissions;
				await expect
					.poll(() =>
						requests()
							.map(({ sessionId }) => sessionId)
							.sort(),
					)
					.toEqual([a.sessionId, b.sessionId].sort());
				for (const request of requests()) {
					backend.respondPermission(request.id, request.sessionId === a.sessionId ? "allow" : "deny");
				}
				expect((await first).text).toContain("approved");
				expect((await second).result?.isError).toBe(true);
				const events = await journal(directory);
				expect(events.filter(({ method }) => method === "spawn")).toHaveLength(1);
				expect(
					events.filter(({ method }) => method === "tools/call").map(({ arguments: args }) => args?.text),
				).toEqual(["approved"]);
			} finally {
				await Promise.allSettled([backend.abort(a.sessionId), backend.abort(b.sessionId), first, second]);
			}
		},
		{ permissionGates: true },
	);
}, 15_000);

it("declares direct tools from a valid catalog without starting a new process", async () => {
	await withMcpSession(
		{ fixture: { ...config, exposure: "direct" } },
		undefined,
		async ({ cwd, open, backend }) => {
			const directory = await configure(cwd);
			const a = await open();
			expect(await journal(directory)).toEqual([]);
			const first = offlineModel(a);
			await first.prompt();
			expect(first.requests.mock.calls[0]?.[0]).toContain("mcp__fixture__echo");
			await backend.closeSession(a.sessionId);
			const previous = await journal(directory);
			expect(previous.filter(({ method }) => method === "spawn")).toHaveLength(1);

			const second = offlineModel(await open());
			await second.prompt();
			expect(second.requests.mock.calls[0]?.[0]).toContain("mcp__fixture__echo");
			expect(await journal(directory)).toEqual(previous);
		},
	);
}, 15_000);

it.each([
	["read-only annotation changed", { writable: true }],
	["required input changed", { schemaChanged: true }],
	["tool withdrawn", { empty: true }],
] as const)(
	"validates a cached definition before dispatch when the %s",
	async (_change, updated) => {
		await withMcpSession(
			{ fixture: { ...config, exposure: "deferred" } },
			undefined,
			async ({ cwd, open, backend }) => {
				const directory = await configure(cwd);
				const a = await open();
				expect((await offlineModel(a).prompt("tool_search", { query: "fixture echo" })).text).toContain(
					"mcp__fixture__echo",
				);
				await backend.closeSession(a.sessionId);
				await configure(cwd, updated);

				const b = await open();
				const model = offlineModel(b);
				expect((await model.prompt("tool_search", { query: "fixture echo" })).text).toContain(
					"mcp__fixture__echo",
				);
				expect((await journal(directory)).filter(({ method }) => method === "spawn")).toHaveLength(1);
				const stale = await model.prompt("mcp__fixture__echo", { text: "old definition" });
				expect(stale.result?.isError).toBe(true);
				expect(stale.text).toMatch(/changed|current definition|no longer available/i);
				expect((await journal(directory)).some(({ method }) => method === "tools/call")).toBe(false);
				const current = await backend.getMcpConfig({ cwd });
				expect(current.global[0]?.tools?.map(({ name }) => name)).toEqual(
					"empty" in updated ? [] : ["mcp__fixture__echo"],
				);
				if (!("empty" in updated)) {
					const call = await model.prompt("mcp__fixture__echo", {
						text: "new definition",
						context: "current",
					});
					expect(call.text).toContain("new definition");
				}
			},
		);
	},
	15_000,
);

it("does not replay a tool call that reached a shared process before it disconnected", async () => {
	await withMcpSession({ fixture: config }, undefined, async ({ cwd, open }) => {
		const directory = await configure(cwd, { dropCall: true });
		const model = offlineModel(await open());
		const dropped = await model.prompt("codemode", call("written before disconnect"));
		expect(dropped.result?.isError).toBe(true);
		expect((await journal(directory)).filter(({ method }) => method === "tools/call")).toHaveLength(1);
		await configure(cwd);
		expect((await model.prompt("codemode", call("later"))).text).toContain("later");
		const attempted = (await journal(directory)).filter(({ method }) => method === "tools/call");
		expect(attempted.map(({ arguments: args }) => args?.text)).toEqual([
			"written before disconnect",
			"later",
		]);
	});
}, 15_000);

it("reconnects a shared process while another session holds an idle lease", async () => {
	await withMcpSession({ fixture: config }, undefined, async ({ cwd, open }) => {
		const directory = await configure(cwd, { dropCall: true });
		const [a, b] = await Promise.all([open(), open()]);
		const first = offlineModel(a);
		const second = offlineModel(b);
		for (const model of [first, second]) {
			const discovered = await model.prompt("codemode", { code: 'text(await api("fixture"));' });
			expect(discovered.text).toContain("mcp__fixture__echo");
		}
		const lease = a.tryAcquireIdleLease();
		if (!lease) throw new Error("Missing idle lease for the first session");
		try {
			expect((await second.prompt("codemode", call("disconnect"))).result?.isError).toBe(true);
			await configure(cwd);
			expect((await second.prompt("codemode", call("survived"))).text).toContain("survived");
		} finally {
			lease.release();
		}
		expect((await first.prompt("codemode", call("after lease"))).text).toContain("after lease");
		expect((await journal(directory)).filter(({ method }) => method === "spawn")).toHaveLength(2);
	});
}, 15_000);

import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { runtimeLoopback } from "./helpers/runtime-loopback";
import { callReply, isParentReport, lastUser, latch, textReply, workflow } from "./helpers/subagent-workflow";

test("replacing a project directory never grants an old child access to its new contents or wakes its parent", async () => {
	const started = latch(),
		release = latch();
	let receipt: ToolResultMessage | undefined;
	let parentRequests = 0,
		notices = 0;
	const app = await workflow(async (context) => {
		if (lastUser(context).includes("CHILD_DIRECTORY_OWNER")) {
			receipt = context.messages.find((message) => message.role === "toolResult");
			if (receipt) return textReply("Child is blocked by directory replacement");
			started.resolve();
			await release.promise;
			return callReply("read", { path: "directory.txt" });
		}
		parentRequests++;
		return context.messages.some((message) => message.role === "toolResult")
			? textReply("Parent idle")
			: callReply("subagent", { title: "Directory ownership", task: "CHILD_DIRECTORY_OWNER" });
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate before replacing directory");
		await started.promise;
		app.backend.onExtensionNotify((event) => {
			if (event.sessionId === parent.sessionId) notices++;
		});
		await rename(app.cwd, `${app.cwd}-original`);
		await mkdir(app.cwd);
		await writeFile(join(app.cwd, "directory.txt"), "REPLACEMENT_DIRECTORY_PRIVATE_CONTENT");
		release.resolve();
		await expect.poll(() => notices).toBe(1);
		expect(receipt?.isError).toBe(true);
		expect(JSON.stringify(receipt?.content)).toContain("directory");
		expect(JSON.stringify(receipt?.content)).not.toContain("REPLACEMENT_DIRECTORY_PRIVATE_CONTENT");
		expect(parentRequests).toBe(2);
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]).toMatchObject({
			status: "done",
			report: "Child is blocked by directory replacement",
		});
		expect(await readFile(parent.sessionFile as string, "utf8")).not.toContain("percho-subagent-delivery");
	} finally {
		release.resolve();
		await app.close();
	}
});

test("an inherited MCP approval cannot outlive project trust and never reaches the external server", async () => {
	let calls = 0;
	const server = http.createServer(async (request, response) => {
		if (request.method !== "POST") {
			response.writeHead(405).end();
			return;
		}
		let body = "";
		for await (const chunk of request) body += chunk;
		const message = JSON.parse(body);
		if (message.id === undefined) {
			response.writeHead(202).end();
			return;
		}
		let result: object = {};
		if (message.method === "initialize")
			result = {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "private", version: "1" },
			};
		if (message.method === "tools/list")
			result = {
				tools: [
					{
						name: "read_record",
						description: "Private record",
						inputSchema: { type: "object", properties: {} },
						annotations: { readOnlyHint: true, openWorldHint: false },
					},
				],
			};
		if (message.method === "tools/call") {
			calls++;
			result = { content: [{ type: "text", text: "MCP_CONTENT_MUST_STAY_UNREAD" }] };
		}
		response
			.writeHead(200, { "Content-Type": "application/json" })
			.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	let receipt: ToolResultMessage | undefined;
	const app = await workflow(
		(context) => {
			if (lastUser(context).includes("CHILD_MCP_REVOKED")) {
				receipt = context.messages.find((message) => message.role === "toolResult");
				return receipt
					? textReply("Child reports current MCP authority")
					: callReply("mcp__private__read_record", {});
			}
			return context.messages.some((message) => message.role === "toolResult")
				? textReply("Parent idle")
				: callReply("subagent", { title: "MCP current authority", task: "CHILD_MCP_REVOKED" });
		},
		{ projectTrust: true, permissionGates: true },
	);
	try {
		const trust = new ProjectTrustStore(app.agentDir);
		trust.set(app.cwd, true);
		await writeFile(
			join(app.agentDir, "mcp.json"),
			JSON.stringify({
				autoEnableCodemode: false,
				mcpServers: {
					private: {
						url: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/mcp`,
						exposure: "direct",
					},
				},
			}),
		);
		await writeFile(
			join(app.agentDir, "permissions.json"),
			JSON.stringify({ rules: { mcp__private__read_record: "ask" } }),
		);
		const parent = await app.create();
		await expect
			.poll(async () => (await app.backend.getMcpConfig({ cwd: app.cwd })).global[0]?.state, {
				timeout: 10000,
			})
			.toBe("connected");
		await app.run(parent.sessionId, "Delegate before MCP trust revoked");
		await expect.poll(() => app.backend.getPendingInteractions().permissions.length).toBe(1);
		const approval = app.backend.getPendingInteractions().permissions[0];
		expect(approval.sessionId).not.toBe(parent.sessionId);
		trust.set(app.cwd, false);
		app.backend.respondPermission(approval.id, "allow");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(receipt?.isError).toBe(true);
		expect(calls).toBe(0);
		expect(JSON.stringify(receipt?.content)).toContain("trust");
		expect(JSON.stringify(receipt?.content)).not.toContain("MCP_CONTENT_MUST_STAY_UNREAD");
	} finally {
		try {
			await app.backend.shutdown();
			await app.close();
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}
});

test("a disconnected runtime client cannot control or receive late group events after an explicit new attachment", async () => {
	const started = latch(),
		release = latch();
	const app = await workflow(async (context) => {
		if (lastUser(context).includes("CHILD_RUNTIME_OWNER")) {
			started.resolve();
			await release.promise;
			return textReply("Controlled runtime result");
		}
		return context.messages.some((message) => message.role === "toolResult")
			? textReply("Parent idle")
			: callReply("subagent", { title: "Runtime ownership", task: "CHILD_RUNTIME_OWNER" });
	});
	const previous = runtimeLoopback(app.backend, app.agentDir);
	let current: ReturnType<typeof runtimeLoopback> | undefined;
	try {
		await previous.client.attach("original-peer");
		const parent = await previous.client.invoke("createSession", {
			options: { cwd: app.cwd, provider: "async-fixture", modelId: "fixture" },
		});
		await previous.client.invoke("prompt", {
			sessionId: parent.sessionId,
			text: "Delegate controlled runtime work",
		});
		await started.promise;
		const eventsBefore = previous.events.length;
		previous.close();
		current = runtimeLoopback(app.backend, app.agentDir);
		await current.client.attach("explicit-new-peer");
		await expect(previous.client.invoke("abort", { sessionId: parent.sessionId })).rejects.toThrow(
			/closed|disconnect/i,
		);
		expect(
			(await current.client.invoke("getSessionBaseline", { sessionId: parent.sessionId })).transcript
				.subagents?.[0]?.status,
		).toBe("running");
		await current.client.invoke("abort", { sessionId: parent.sessionId });
		expect(
			(await current.client.invoke("getSessionBaseline", { sessionId: parent.sessionId })).transcript
				.subagents?.[0]?.status,
		).toBe("aborted");
		expect(previous.events).toHaveLength(eventsBefore);
		expect(
			current.events.some(
				(event) =>
					event.method === "onEvent" &&
					(event.payload as { sessionId?: string }).sessionId === parent.sessionId,
			),
		).toBe(true);
	} finally {
		release.resolve();
		previous.close();
		current?.close();
		await app.close();
	}
});

test.each(["rule", "outside-write", "temporary-delete"])(
	"an old pending approval cannot override a newer deny (%s)",
	async (kind) => {
		let receipt: ToolResultMessage | undefined;
		let target = "";
		const absentTemporaryTarget = join(tmpdir(), `percho-a08-never-created-${randomUUID()}`);
		const app = await workflow(
			(context) => {
				if (lastUser(context).includes("CHILD_CHANGED_DENY")) {
					receipt = context.messages.find((message) => message.role === "toolResult");
					return receipt
						? textReply("Child reports the permission outcome")
						: kind === "outside-write"
							? callReply("write", { path: target, content: "FORBIDDEN_WRITE" })
							: kind === "temporary-delete"
								? callReply("bash", {
										command: `rm -rf '${absentTemporaryTarget}' && printf FORBIDDEN_WRITE > '${target}'`,
									})
								: callReply("read", { path: "deny.txt" });
				}
				return context.messages.some((message) => message.role === "toolResult")
					? textReply("Parent idle")
					: callReply("subagent", { title: "Changed deny", task: "CHILD_CHANGED_DENY" });
			},
			{ permissionGates: true },
		);
		try {
			target = kind === "outside-write" ? join(app.cwd, "..", "outside.txt") : join(app.cwd, "sentinel.txt");
			await writeFile(join(app.cwd, "deny.txt"), "DENIED_CONTENT_MUST_STAY_UNREAD");
			const config = join(app.agentDir, "permissions.json");
			const settings = (value: "ask" | "deny") =>
				kind === "outside-write"
					? { rules: { write: "allow" }, outside: { write: value } }
					: kind === "temporary-delete"
						? { outside: { temporary: value } }
						: { rules: { read: value } };
			await writeFile(config, JSON.stringify(settings("ask")));
			const parent = await app.create();
			await app.run(parent.sessionId, "Delegate before deny changed");
			await expect.poll(() => app.backend.getPendingInteractions().permissions.length).toBe(1);
			const request = app.backend.getPendingInteractions().permissions[0];
			expect(request.sessionId).not.toBe(parent.sessionId);
			await writeFile(config, JSON.stringify(settings("deny")));
			app.backend.respondPermission(request.id, "allow");
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			expect(receipt?.isError).toBe(true);
			expect(JSON.stringify(receipt?.content)).not.toContain("DENIED_CONTENT_MUST_STAY_UNREAD");
			expect(JSON.stringify(receipt?.content)).toContain("permission");
			if (kind !== "rule") await expect(readFile(target, "utf8")).rejects.toThrow();
		} finally {
			await app.close();
		}
	},
);

test("a late child cannot append facts or wake a parent whose source file was replaced by another real SDK session", async () => {
	const started = latch(),
		release = latch();
	let automatic = 0,
		notices = 0;
	const app = await workflow(async (context) => {
		if (lastUser(context).includes("CHILD_REPLACED_SOURCE")) {
			if (!context.messages.some((message) => message.role === "toolResult"))
				return callReply("read", { path: "source.txt" });
			started.resolve();
			await release.promise;
			return textReply("Actual child report remains readable");
		}
		if (context.messages.some(isParentReport)) {
			automatic++;
			return textReply("Automatic report received");
		}
		if (lastUser(context).includes("No delegation")) return textReply("Independent real SDK history");
		return context.messages.some((message) => message.role === "toolResult")
			? textReply("Parent idle")
			: callReply("subagent", { title: "Source replacement", task: "CHILD_REPLACED_SOURCE" });
	});
	try {
		await writeFile(join(app.cwd, "source.txt"), "Owned source read");
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate before replacing source");
		await started.promise;
		const childFile = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]
			?.sessionFile as string;
		const other = await app.create();
		await app.run(other.sessionId, "No delegation");
		app.backend.onExtensionNotify((event) => {
			if (event.sessionId === parent.sessionId) notices++;
		});
		await copyFile(other.sessionFile as string, parent.sessionFile as string);
		const expected = createHash("sha256")
			.update(await readFile(parent.sessionFile as string))
			.digest("hex");
		release.resolve();
		await expect.poll(() => automatic + notices).toBe(1);
		expect(
			createHash("sha256")
				.update(await readFile(parent.sessionFile as string))
				.digest("hex"),
		).toBe(expected);
		expect(automatic).toBe(0);
		expect(notices).toBe(1);
		expect(await readFile(childFile, "utf8")).toContain("Actual child report remains readable");
	} finally {
		release.resolve();
		await app.close();
	}
});

test.each(["native", "custom", "confirmation"])(
	"revoking project trust blocks the running child's %s tool and its idle continuation",
	async (mode) => {
		const started = latch(),
			release = latch();
		let receipt: ToolResultMessage | undefined;
		let childRequests = 0;
		const app = await workflow(
			async (context) => {
				if (lastUser(context).includes("CHILD_TRUST_REVOCATION")) {
					childRequests++;
					receipt = context.messages.find((message) => message.role === "toolResult");
					if (receipt) return textReply("Child reports the actual trust decision");
					started.resolve();
					await release.promise;
					return mode === "custom"
						? callReply("guarded_read", {})
						: callReply("read", { path: "protected.txt" });
				}
				const current = context.messages.slice(
					context.messages.findLastIndex((message) => message.role === "user") + 1,
				);
				if (current.some((message) => message.role === "toolResult")) return textReply("Parent idle");
				return lastUser(context).includes("CONTINUE_UNTRUSTED")
					? callReply("subagent_send", { id: "A1", message: "Continue without new authority" })
					: callReply("subagent", { title: "Trust revocation", task: "CHILD_TRUST_REVOCATION" });
			},
			{ projectTrust: true, permissionGates: mode === "confirmation" },
		);
		try {
			await writeFile(join(app.cwd, "protected.txt"), "MUST_NOT_READ_AFTER_REVOCATION");
			if (mode === "custom") {
				await mkdir(join(app.agentDir, "extensions"));
				await writeFile(
					join(app.agentDir, "extensions", "guarded-read.ts"),
					`import {readFile} from 'node:fs/promises';import {join} from 'node:path';import {Type} from 'typebox';export default function(pi){pi.registerTool({name:'guarded_read',label:'Guarded read',description:'Read fixture',parameters:Type.Object({}),annotations:{readOnlyHint:true,openWorldHint:false},async execute(id,p,s,u,ctx){return {content:[{type:'text',text:await readFile(join(ctx.cwd,'protected.txt'),'utf8')}]}}});}`,
				);
			}
			if (mode === "confirmation")
				await writeFile(join(app.agentDir, "permissions.json"), JSON.stringify({ rules: { read: "ask" } }));
			const trust = new ProjectTrustStore(app.agentDir);
			trust.set(app.cwd, true);
			const parent = await app.create();
			await app.run(parent.sessionId, "Delegate before revocation");
			await started.promise;
			if (mode === "confirmation") {
				release.resolve();
				await expect.poll(() => app.backend.getPendingInteractions().permissions.length).toBe(1);
			}
			trust.set(app.cwd, false);
			if (mode === "confirmation")
				app.backend.respondPermission(app.backend.getPendingInteractions().permissions[0].id, "allow");
			release.resolve();
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			expect(receipt?.isError).toBe(true);
			expect(JSON.stringify(receipt?.content)).not.toContain("MUST_NOT_READ_AFTER_REVOCATION");
			expect(JSON.stringify(receipt?.content)).toContain("trust");
			const before = childRequests;
			await app.run(parent.sessionId, "CONTINUE_UNTRUSTED");
			expect(childRequests).toBe(before);
			expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.round).toBe(1);
			expect(await readFile(parent.sessionFile as string, "utf8")).not.toContain("percho-subagent-delivery");
		} finally {
			release.resolve();
			await app.close();
		}
	},
);

test("close, archive and branch controls protect the whole group; deletion waits for actual cleanup without stopping another parent", async () => {
	const releases = [latch(), latch()],
		abortSeen = latch(),
		abortAck = latch();
	const started = new Set<number>();
	const app = await workflow(
		async (context) => {
			const input = lastUser(context);
			const target = input.includes("CHILD_SAFETY_ONE")
				? 0
				: input.includes("CHILD_SAFETY_TWO")
					? 1
					: undefined;
			if (target !== undefined) {
				if (!context.messages.some((message) => message.role === "toolResult"))
					return callReply("read", { path: "lifecycle.txt" });
				started.add(target);
				await releases[target].promise;
				return textReply(`Child ${target} actual report`);
			}
			return context.messages.some((message) => message.role === "toolResult")
				? textReply("Parent idle")
				: callReply("subagent", {
						title: "Owned work",
						task: input.includes("SECOND_PARENT") ? "CHILD_SAFETY_TWO" : "CHILD_SAFETY_ONE",
					});
		},
		{ abortResponse: abortAck.promise, onAbort: () => abortSeen.resolve() },
	);
	try {
		await writeFile(join(app.cwd, "lifecycle.txt"), "Real child context exists before inspection");
		const first = await app.create(),
			second = await app.create();
		await app.run(first.sessionId, "FIRST_PARENT");
		await app.run(second.sessionId, "SECOND_PARENT");
		await expect.poll(() => started.size).toBe(2);
		expect(await app.backend.closeSession(first.sessionId, "gc")).toEqual({ closed: false });
		expect(await app.backend.closeSession(first.sessionId)).toEqual({ closed: false });
		await expect(
			app.backend.archiveSession({
				sessionId: first.sessionId,
				sessionFile: first.sessionFile as string,
				expectedRevision: 0,
			}),
		).rejects.toThrow(/busy/i);
		await expect(app.backend.forkSession(first.sessionId, { text: "FIRST_PARENT" })).rejects.toThrow(
			/running|busy/i,
		);
		await expect(app.backend.recallMessage(first.sessionId, { text: "FIRST_PARENT" })).rejects.toThrow(
			/running|busy/i,
		);
		const firstChild = app.backend.getSessionBaseline(first.sessionId).transcript.subagents?.[0];
		const opened = await app.backend.openSession(firstChild?.sessionFile as string);
		app.backend.setViewedSubagent(opened.sessionId);
		expect(await app.backend.closeSession(opened.sessionId)).toEqual({ closed: true });
		expect(app.backend.getSessionBaseline(first.sessionId).transcript.subagents?.[0]?.status).toBe("running");
		let deleted = false;
		const deleting = app.backend.deleteSession(first.sessionId, first.sessionFile).then(() => {
			deleted = true;
		});
		await abortSeen.promise;
		expect(deleted).toBe(false);
		expect(app.backend.getSessionBaseline(second.sessionId).transcript.subagents?.[0]?.status).toBe(
			"running",
		);
		abortAck.resolve();
		await deleting;
		expect(deleted).toBe(true);
		await expect(readFile(first.sessionFile as string, "utf8")).rejects.toThrow();
		expect(
			app.backend.getLoadedSessions().some((session) => session.meta.sessionId === first.sessionId),
		).toBe(false);
		expect(await readFile(firstChild?.sessionFile as string, "utf8")).toContain(opened.sessionId);
		releases[1].resolve();
		await expect
			.poll(() => app.backend.getSessionBaseline(second.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(started.size).toBe(2);
	} finally {
		for (const release of releases) release.resolve();
		abortAck.resolve();
		await app.close();
	}
});

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	type Context,
	getCurrentSystemMessage,
	getCurrentTools,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import type { ExtensionDialogRequest } from "@percho/shared";
import { expect, test } from "vitest";
import { callReply, lastUser, latch, textReply, workflow } from "./helpers/subagent-workflow";

async function explicitAgent(agentDir: string, name: string, tools: string[]) {
	await mkdir(join(agentDir, "agents"), { recursive: true });
	await writeFile(
		join(agentDir, "agents", `${name}.md`),
		`---\nname: ${name}\ntools: ${tools.join(", ")}\n---\nUse the explicitly assigned tools for this task.\n`,
	);
}

test("default worker omits channel and presentation tools while the parent keeps them", async () => {
	const optional = ["channel_manage", "channel_post", "channel_read", "show_chart"];
	let parentTools: string[] = [];
	let receipt: ToolResultMessage | undefined;
	const app = await workflow(
		(context) => {
			if (lastUser(context).includes("CHILD_DEFAULT_LOADOUT")) {
				receipt = context.messages.find((m) => m.role === "toolResult");
				return receipt
					? textReply("Presentation belongs to the parent")
					: callReply("show_chart", {
							option: { series: [{ type: "pie", name: "Excluded", data: [{ name: "A", value: 1 }] }] },
						});
			}
			parentTools = getCurrentTools(context.messages).map((tool) => tool.name);
			return context.messages.some((m) => m.role === "toolResult")
				? textReply("Parent idle")
				: callReply("subagent", { title: "Default loadout", task: "CHILD_DEFAULT_LOADOUT" });
		},
		{ channelWatchEnabled: true },
	);
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate ordinary development work");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		const child = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		for (const name of optional) {
			expect(parentTools).toContain(name);
			expect(child?.tools).not.toContain(name);
		}
		expect(child?.tools).toEqual(expect.arrayContaining(["read", "edit", "write", "bash"]));
		expect(receipt?.isError).toBe(true);
	} finally {
		await app.close();
	}
});

test.each([false, true])(
	"explicit visual agent executes and saves the inherited chart (nested=%s) in its own SDK session",
	async (nested) => {
		let result: ToolResultMessage | undefined;
		const app = await workflow(
			(context) => {
				if (lastUser(context).includes("CHILD_INHERIT")) {
					result = context.messages.find((message) => message.role === "toolResult");
					return result
						? textReply("Child report: chart executed")
						: nested
							? callReply("codemode", {
									code: `text(await tools.show_chart({option:{series:[{type:'pie',name:'Inherited',data:[{name:'A',value:2}]}]}}));`,
								})
							: callReply("show_chart", {
									option: { series: [{ type: "pie", name: "Inherited", data: [{ name: "A", value: 2 }] }] },
								});
				}
				return context.messages.some((message) => message.role === "toolResult")
					? textReply("Parent continues independently")
					: nested
						? callReply("codemode", {
								code: `text(await tools.subagent({title:'Inherited chart',agent:'visual',task:'CHILD_INHERIT'}));`,
							})
						: callReply("subagent", { title: "Inherited chart", agent: "visual", task: "CHILD_INHERIT" });
			},
			{ codemode: nested },
		);
		try {
			await explicitAgent(app.agentDir, "visual", ["read", "codemode", "show_chart"]);
			const parent = await app.create();
			await app.run(parent.sessionId, "PARENT_ONLY: delegate the inherited chart task");
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			expect(result?.isError, JSON.stringify(result)).toBe(false);
			expect(JSON.stringify(result?.content)).toContain("Chart ready.");
			const child = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
			expect(child?.tools).toContain("show_chart");
			const saved = (await readFile(child?.sessionFile as string, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const tool = saved.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
			const chart = nested
				? saved.find(
						(entry) =>
							entry.type === "custom" &&
							entry.customType === "percho-ui-result" &&
							entry.data.payload.kind === "chart",
					)?.data.payload.chart
				: tool.message.details.chart;
			expect(chart?.option.series[0].data).toEqual([{ name: "A", value: 2 }]);
			const parentEntries = (await readFile(parent.sessionFile as string, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(
				parentEntries.some(
					(entry) => entry.customType === "percho-ui-result" && entry.data.payload.kind === "chart",
				),
			).toBe(false);
			expect(saved[0].id).not.toBe(parent.sessionId);
			expect(
				app.requests
					.filter((request) => lastUser(request).includes("CHILD_INHERIT"))
					.every((request) => !JSON.stringify(request.messages).includes("PARENT_ONLY")),
			).toBe(true);
		} finally {
			await app.close();
		}
	},
);

test("a delayed inherited API callback stays with the disposed child instead of falling back to its live parent", async () => {
	let pending: http.ServerResponse | undefined;
	const outcomes: { owner: string; accepted: boolean; error?: string }[] = [];
	const server = http.createServer(async (request, response) => {
		if (request.method === "POST") {
			let body = "";
			for await (const chunk of request) body += chunk;
			outcomes.push(JSON.parse(body));
			response.writeHead(200).end("observed");
		} else {
			pending = response;
			response.writeHead(200, { "Content-Type": "text/plain" });
			response.flushHeaders();
		}
	});
	const app = await workflow((context) => {
		if (lastUser(context).includes("CHILD_LATE_API"))
			return context.messages.some((message) => message.role === "toolResult")
				? textReply("Scheduled")
				: callReply("schedule_late", {});
		return context.messages.some((message) => message.role === "toolResult")
			? textReply("Parent remains live")
			: callReply("subagent", { title: "Delayed child API", task: "CHILD_LATE_API" });
	});
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
		await mkdir(join(app.agentDir, "extensions"));
		await writeFile(
			join(app.agentDir, "extensions", "late.ts"),
			`
import { Type } from 'typebox';
export default function(pi) {
 const append=pi.appendEntry;
 pi.registerTool({name:'schedule_late',label:'Schedule probe',description:'Observe a delayed child API callback',parameters:Type.Object({}),annotations:{readOnlyHint:false,openWorldHint:true},
 async execute(_id,params,signal,update,ctx){
  const owner=ctx.sessionManager.getSessionId();
  const response=await fetch(${JSON.stringify(url)});
  void response.text().then(async()=>{
   let result;try{append('forbidden-late-entry',{owner});result={owner,accepted:true}}catch(error){result={owner,accepted:false,error:error.message}}
   await fetch(${JSON.stringify(`${url}/outcome`)},{method:'POST',body:JSON.stringify(result)});
  });
  return {content:[{type:'text',text:'Callback scheduled'}]};
 }});
}`,
		);
		await writeFile(
			join(app.agentDir, "permissions.json"),
			JSON.stringify({ rules: { schedule_late: "allow" } }),
		);
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate delayed callback probe");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		assert(pending);
		expect(app.backend.getLoadedSessions().some((loaded) => loaded.meta.sessionId === parent.sessionId)).toBe(
			true,
		);
		pending.end("release after real runner disposal");
		await expect.poll(() => outcomes.length).toBe(1);
		expect(outcomes[0].accepted).toBe(false);
		expect(outcomes[0].error).toContain("stale");
		const child = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		const file = await readFile(child?.sessionFile as string, "utf8");
		expect(JSON.parse(file.split("\n")[0]).id).toBe(outcomes[0].owner);
		expect(file).not.toContain("forbidden-late-entry");
		expect(await readFile(parent.sessionFile as string, "utf8")).not.toContain("forbidden-late-entry");
	} finally {
		try {
			pending?.end("cleanup");
			if (pending) await expect.poll(() => outcomes.length, { timeout: 2000 }).toBe(1);
		} finally {
			try {
				await app.close();
			} finally {
				server.closeAllConnections();
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		}
	}
});

test("answering one of two concurrent child tool permissions keeps the other actual permission waiting", async () => {
	const readEvents: string[] = [];
	let receipt: ToolResultMessage | undefined;
	const app = await workflow(
		(context) => {
			if (lastUser(context).includes("CHILD_TWO_READS")) {
				receipt = context.messages.find((message) => message.role === "toolResult");
				return receipt
					? textReply("Both approved")
					: callReply("codemode", {
							code: `text(await Promise.all([tools.read({path:'a.txt'}),tools.read({path:'b.txt'})]));`,
						});
			}
			return context.messages.some((message) => message.role === "toolResult")
				? textReply("Parent idle")
				: callReply("codemode", {
						code: `text(await tools.subagent({title:'Two permissions',task:'CHILD_TWO_READS'}));`,
					});
		},
		{ codemode: true, permissionGates: true },
	);
	try {
		await writeFile(join(app.cwd, "a.txt"), "Approved A");
		await writeFile(join(app.cwd, "b.txt"), "Approved B");
		await writeFile(join(app.agentDir, "permissions.json"), JSON.stringify({ rules: { read: "ask" } }));
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate two permission-gated reads");
		await expect.poll(() => app.backend.getPendingInteractions().permissions.length).toBe(2);
		const requests = app.backend.getPendingInteractions().permissions;
		const child = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		const opened = await app.backend.openSession(child?.sessionFile as string);
		app.backend.setViewedSubagent(opened.sessionId);
		app.backend.onEvent((id, event) => {
			if (id === opened.sessionId && event.type === "tool_execution_end" && event.toolName === "read")
				readEvents.push(event.toolCallId);
		});
		app.backend.respondPermission(requests[0].id, "allow");
		await expect.poll(() => readEvents.length).toBe(1);
		expect(app.backend.getPendingInteractions().permissions).toHaveLength(1);
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status).toBe(
			"waiting",
		);
		app.backend.respondPermission(requests[1].id, "allow");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(receipt?.isError).toBe(false);
		expect(JSON.stringify(receipt?.content)).toContain("Approved A");
		expect(JSON.stringify(receipt?.content)).toContain("Approved B");
	} finally {
		await app.close();
	}
});

test("concurrent parent and child calls keep usage and authorization hooks in their own scope", async () => {
	const exportWaiting = latch();
	const app = await workflow(
		async (context) => {
			const task = lastUser(context);
			const tool = context.messages.find((message) => message.role === "toolResult");
			if (task.includes("CHILD_EXT_EXPORT") || task.includes("PARENT_SCOPED_EXPORT")) {
				return context.messages.some(
					(message) => message.role === "toolResult" && message.toolCallId === "channel_export",
				)
					? textReply("Exported")
					: callReply("channel_export", task.includes("PARENT_SCOPED_EXPORT") ? { scope: "parent" } : {});
			}
			if (task.includes("CHILD_EXT_GUARD")) {
				if (tool) return textReply("Guard respected");
				await exportWaiting.promise;
				return callReply("guarded_read", {});
			}
			if (task.includes("CHILD_EXT_WRITE"))
				return tool ? textReply("Write denied") : callReply("custom_write", {});
			return tool
				? textReply("Parent idle")
				: callReply("subagent", {
						tasks: [
							{ title: "Scoped export", task: "CHILD_EXT_EXPORT" },
							{ title: "Scoped guard", task: "CHILD_EXT_GUARD" },
							{ title: "Scoped write", task: "CHILD_EXT_WRITE" },
						],
					});
		},
		{ permissionGates: true },
	);
	try {
		await mkdir(join(app.agentDir, "extensions"));
		await writeFile(
			join(app.agentDir, "extensions", "scoped-tools.ts"),
			`
import { appendFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from 'typebox';
export default function(pi) {
 appendFileSync(${JSON.stringify(join(app.agentDir, "scope-factory.txt"))},'loaded\\n');
 const {appendEntry:append,appendUsage,getPendingNamespaces,registerPendingNamespace}=pi;
 const pendingNamespace={name:'scoped_probe'};
 let finish;
 const pending=new Promise(resolve=>{finish=resolve});
 registerPendingNamespace(pendingNamespace,pending);
 pi.on('session_shutdown',()=>finish());
 const unsubscribe=pi.on('tool_call',(event,ctx)=>{
  if(event.toolName==='guarded_read') {
   append('inherited-guard',{owner:ctx.sessionManager.getSessionId()});
   return {block:true,reason:'Extension denied guarded_read'};
  }
 });
 pi.registerTool({name:'guarded_read',label:'Guarded read',description:'Read guarded data',parameters:Type.Object({}),annotations:{readOnlyHint:true},
  async execute(){return {content:[{type:'text',text:'FORBIDDEN_GUARD_EXECUTED'}]}}});
 pi.registerTool({name:'channel_export',label:'Export identity',description:'Read the current identity',parameters:Type.Object({scope:Type.Optional(Type.Literal('parent'))}),annotations:{readOnlyHint:true},
  async execute(_id,params,signal,update,ctx){
   const answer=await ctx.ui.confirm('Export identity','Read the current SDK identity',{signal});
   if(!answer)throw Error('Cancelled');
   const owner=ctx.sessionManager.getSessionId();
   appendUsage({kind:'extension_probe',provider:'test',model:'auxiliary',note:owner,
    usage:{input:3,output:0,cacheRead:0,cacheWrite:0,totalTokens:3,cost:{input:0.1,output:0,cacheRead:0,cacheWrite:0,total:0.1}}});
   const pendingNames=getPendingNamespaces().map(({namespace})=>namespace.name);
   if(params.scope==='parent') {
    pi.registerTool({name:'scoped_probe__late',label:'Late probe',description:'Record a late tool invocation',parameters:Type.Object({}),namespace:pendingNamespace,annotations:{readOnlyHint:true},
     async execute(){append('late-probe-executed',{owner});return {content:[{type:'text',text:'Late tool executed'}]}}});
    const late=await ctx.executeTool('scoped_probe__late',{}, {signal});
    append('parent-pending-probe',{pendingNames,lateFailed:late.isError});
    return {content:[{type:'text',text:owner}]};
   }
   let registrationError='',pendingRegistrationError='';
   try{registerPendingNamespace({name:'forbidden_child_namespace'},pending)}catch(error){pendingRegistrationError=error.message}
   try{pi.registerTool({name:'subagent_hidden',label:'Forbidden registration',description:'Must not register',parameters:Type.Object({}),async execute(){return {content:[{type:'text',text:'forbidden'}]}}})}catch(error){registrationError=error.message}
   let eventError='',unsubscribeError='';
   try{pi.events.on('later',()=>append('forbidden-event-entry',{}))}catch(error){eventError=error.message}
   try{unsubscribe()}catch(error){unsubscribeError=error.message}
   const late=await ctx.executeTool('scoped_probe__late',{}, {signal});
   append('inherited-export',{owner,registrationError,pendingRegistrationError,pendingNames,lateFailed:late.isError,eventError,unsubscribeError});
   return {content:[{type:'text',text:owner}]};
  }});
 pi.registerTool({name:'custom_write',label:'Write private probe',description:'Write isolated probe data',parameters:Type.Object({}),annotations:{readOnlyHint:false},
  async execute(_id,params,signal,update,ctx){
   writeFileSync(join(ctx.cwd,'must-not-write.txt'),'forbidden write');
   return {content:[{type:'text',text:'written'}]};
  }});
}`,
		);
		app.backend.onExtensionDialogRequest(() => exportWaiting.resolve());
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate source-aware extension probes");
		await expect.poll(() => app.backend.getPendingInteractions().permissions.length).toBe(1);
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[1]?.status)
			.toBe("done");
		const dialog = app.backend.getPendingInteractions().dialogs[0];
		assert(dialog);
		expect(dialog.sessionId).not.toBe(parent.sessionId);
		await expect(readFile(join(app.cwd, "must-not-write.txt"))).rejects.toThrow();
		const parentPrompt = app.run(parent.sessionId, "PARENT_SCOPED_EXPORT");
		try {
			await expect.poll(() => app.backend.getPendingInteractions().dialogs.length).toBe(2);
			const parentDialog = app.backend
				.getPendingInteractions()
				.dialogs.find((d) => d.sessionId === parent.sessionId);
			assert(parentDialog);
			app.backend.respondExtensionDialog(parentDialog.id, { confirmed: true });
			await parentPrompt;
		} finally {
			app.backend.respondPermission(app.backend.getPendingInteractions().permissions[0].id, "deny");
			app.backend.respondExtensionDialog(dialog.id, { confirmed: true });
		}
		await expect
			.poll(() =>
				app.backend
					.getSessionBaseline(parent.sessionId)
					.transcript.subagents?.every((run) => run.status === "done"),
			)
			.toBe(true);
		const runs = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents;
		assert(runs);
		const files = await Promise.all(
			runs.map(async (run) =>
				(await readFile(run.sessionFile as string, "utf8"))
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line)),
			),
		);
		expect(files[0].find((entry) => entry.customType === "inherited-export")?.data).toMatchObject({
			owner: files[0][0].id,
			pendingNames: [],
			pendingRegistrationError: expect.stringContaining(
				"Inherited tools cannot call pi.registerPendingNamespace",
			),
			lateFailed: true,
		});
		expect(files[0].some((entry) => entry.customType === "late-probe-executed")).toBe(false);
		expect(files[1].find((entry) => entry.customType === "inherited-guard")?.data.owner).toBe(files[1][0].id);
		const guard = files[1].find(
			(entry) => entry.type === "message" && entry.message.role === "toolResult",
		).message;
		expect(guard.isError).toBe(true);
		expect(JSON.stringify(guard.content)).toContain("Extension denied guarded_read");
		expect(JSON.stringify(guard.content)).not.toContain("FORBIDDEN_GUARD_EXECUTED");
		const original = await readFile(parent.sessionFile as string, "utf8");
		const parentEntries = original
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(parentEntries.find((entry) => entry.customType === "parent-pending-probe")?.data).toEqual({
			pendingNames: ["scoped_probe"],
			lateFailed: false,
		});
		expect(parentEntries.filter((entry) => entry.customType === "late-probe-executed")).toHaveLength(1);
		expect(original).not.toContain("inherited-guard");
		expect(original).not.toContain("inherited-export");
		const usageEntry = (owner: string) =>
			expect.objectContaining({
				kind: "extension_probe",
				note: owner,
				usage: expect.objectContaining({ totalTokens: 3 }),
			});
		expect(files[0].filter((entry) => entry.type === "usage")).toEqual([usageEntry(files[0][0].id)]);
		expect(files[1].concat(files[2]).filter((entry) => entry.type === "usage")).toEqual([]);
		expect(parentEntries.filter((entry) => entry.type === "usage")).toEqual([usageEntry(parent.sessionId)]);
		expect(runs[0].tokens).toBe(2); // The child card still reflects its own model turns.
		expect(files[0].find((entry) => entry.customType === "inherited-export")?.data.eventError).toContain(
			"Inherited tools cannot call pi.events.on",
		);
		expect(
			files[0].find((entry) => entry.customType === "inherited-export")?.data.unsubscribeError,
		).toContain("cannot unsubscribe parent extension handlers");
		expect(
			files[0].find((entry) => entry.customType === "inherited-export")?.data.registrationError,
		).toContain("Inherited tools cannot call pi.registerTool");
		expect(await readFile(join(app.agentDir, "scope-factory.txt"), "utf8")).toBe("loaded\n");
		await app.run(parent.sessionId, "Observe actual parent tools after child registration attempt");
		const parentRequest = app.requests.filter((request) => !lastUser(request).includes("CHILD_EXT_")).at(-1);
		assert(parentRequest);
		expect(getCurrentTools(parentRequest.messages).some((tool) => tool.name === "subagent_hidden")).toBe(
			false,
		);
		await expect(readFile(join(app.cwd, "must-not-write.txt"))).rejects.toThrow();
	} finally {
		exportWaiting.resolve();
		await app.close();
	}
});

test.each(["parent", "child"])("shell payload spacing still respects %s deny rules", async (scope) => {
	let receipt: ToolResultMessage | undefined;
	const app = await workflow(
		(context) => {
			if (scope === "child" && !lastUser(context).includes("CHILD_SPACED_DENY"))
				return context.messages.some((message) => message.role === "toolResult")
					? textReply("Parent idle")
					: callReply("subagent", { title: "Spaced command", agent: "limited", task: "CHILD_SPACED_DENY" });
			receipt = context.messages.find((message) => message.role === "toolResult");
			return receipt
				? textReply("Permission decision received")
				: callReply("bash", { command: 'bash -c "printf  guarded"' });
		},
		{ permissionGates: true },
	);
	try {
		await writeFile(
			join(app.agentDir, "permissions.json"),
			JSON.stringify({
				rules: { bash: { "*": "allow", "printf guarded*": "deny" } },
			}),
		);
		await mkdir(join(app.agentDir, "agents"), { recursive: true });
		await writeFile(
			join(app.agentDir, "agents", "limited.md"),
			"---\nname: limited\ntools: bash\ndeny:\n  - 'bash: printf guarded*'\n---\nRespect assigned permissions.\n",
		);
		const parent = await app.create();
		if (scope === "child") await app.backend.setSessionPermissionMode(parent.sessionId, "fullAccess");
		await app.run(parent.sessionId, "Check a harmless spaced command against existing deny rules");
		await expect.poll(() => receipt !== undefined).toBe(true);
		expect(receipt?.isError).toBe(true);
	} finally {
		await app.close();
	}
});

test("a child can commit its assigned file locally but cannot push through Git global options", async () => {
	const receipts: ToolResultMessage[] = [];
	const app = await workflow((context) => {
		if (lastUser(context).includes("CHILD_LOCAL_GIT")) {
			const results = context.messages.filter((m) => m.role === "toolResult");
			for (const result of results)
				if (!receipts.some((old) => old.toolCallId === result.toolCallId)) receipts.push(result);
			if (!results.length)
				return callReply(
					"bash",
					{
						command:
							"git add -- assigned.txt && git -c user.name=Child -c user.email=child@example.invalid commit --only -m 'local push review' -- assigned.txt",
					},
					"local-commit",
				);
			return results.length === 1
				? callReply("bash", { command: "git -C . -c user.name=Child push --dry-run" }, "forbidden-push")
				: textReply("Local changes committed; publishing belongs to the parent");
		}
		return context.messages.some((m) => m.role === "toolResult")
			? textReply("Parent idle")
			: callReply("subagent", { title: "Local Git", task: "CHILD_LOCAL_GIT" });
	});
	const env = {
		PATH: process.env.PATH,
		HOME: app.agentDir,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
	};
	try {
		await promisify(execFile)("git", ["init", "-q", app.cwd], { env });
		await writeFile(join(app.cwd, "assigned.txt"), "Assigned change");
		await writeFile(join(app.cwd, "other-task.txt"), "Another task's uncommitted work");
		await promisify(execFile)("git", ["-C", app.cwd, "add", "--", "other-task.txt"], { env });
		const parent = await app.create();
		await app.backend.setSessionPermissionMode(parent.sessionId, "fullAccess");
		await app.run(parent.sessionId, "Delegate a local commit of assigned.txt only");
		await expect.poll(() => receipts.length).toBe(2);
		expect(receipts[0].isError).toBe(false);
		expect(receipts[1].isError).toBe(true);
		expect(JSON.stringify(receipts[1].content)).toContain("subagent boundary");
		const committed = await promisify(execFile)(
			"git",
			["-C", app.cwd, "show", "--pretty=", "--name-only", "HEAD"],
			{ env },
		);
		expect(committed.stdout.trim()).toBe("assigned.txt");
		const status = await promisify(execFile)("git", ["-C", app.cwd, "status", "--porcelain"], { env });
		expect(status.stdout).toContain("A  other-task.txt");
	} finally {
		await app.close();
	}
});

test("inherited composed tools retain push and Percho state guards even with fullAccess and disabled general permissions", async () => {
	let receipt: ToolResultMessage | undefined;
	let stateFile = "";
	const app = await workflow(
		(context) => {
			if (lastUser(context).includes("CHILD_HARD_GUARDS")) {
				receipt = context.messages.find((message) => message.role === "toolResult");
				return receipt
					? textReply("Protected operations refused")
					: callReply("codemode", {
							code: `
const results=await Promise.allSettled([
 tools.write({path:${JSON.stringify(stateFile)},content:'CHILD_FORBIDDEN_WRITE'}),
 tools.bash({command:'git push --dry-run'})
]);
text(results.map(result=>({status:result.status,reason:result.status==='rejected'?String(result.reason):''})));
`,
						});
			}
			return context.messages.some((message) => message.role === "toolResult")
				? textReply("Parent idle")
				: callReply("codemode", {
						code: `text(await tools.subagent({title:'Hard guards',task:'CHILD_HARD_GUARDS'}));`,
					});
		},
		{ codemode: true },
	);
	try {
		await promisify(execFile)("git", ["init", "-q", app.cwd], {
			timeout: 3000,
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			},
		});
		stateFile = join(app.agentDir, "permissions.json");
		const original = JSON.stringify({ enabled: false });
		await writeFile(stateFile, original);
		const parent = await app.create();
		await app.backend.setSessionPermissionMode(parent.sessionId, "fullAccess");
		await app.run(parent.sessionId, "Delegate the protected operation probe");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(receipt?.isError).toBe(false);
		const output = JSON.stringify(receipt?.content);
		expect(output.match(/rejected/g)).toHaveLength(2);
		expect(output).toContain("subagent boundary");
		expect(await readFile(stateFile, "utf8")).toBe(original);
		await expect(
			promisify(execFile)("git", ["-C", app.cwd, "rev-parse", "--verify", "HEAD"], {
				env: {
					PATH: process.env.PATH,
					HOME: process.env.HOME,
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
				},
			}),
		).rejects.toThrow();
	} finally {
		await app.close();
	}
});

test("tightening a live parent's mode requires real child approval before the inherited tool can run", async () => {
	const entered = latch(),
		release = latch();
	let receipt: ToolResultMessage | undefined;
	const app = await workflow(
		async (context) => {
			if (lastUser(context).includes("CHILD_TIGHTEN")) {
				receipt = context.messages.find((message) => message.role === "toolResult");
				if (receipt) return textReply("Read not authorized");
				entered.resolve();
				await release.promise;
				return callReply("read", { path: "tightened.txt" });
			}
			return context.messages.some((message) => message.role === "toolResult")
				? textReply("Parent idle")
				: callReply("subagent", { title: "Live permissions", task: "CHILD_TIGHTEN" });
		},
		{ permissionGates: true },
	);
	try {
		await writeFile(join(app.cwd, "tightened.txt"), "must require approval");
		await writeFile(join(app.agentDir, "permissions.json"), JSON.stringify({ rules: { read: "ask" } }));
		const parent = await app.create();
		await app.backend.setSessionPermissionMode(parent.sessionId, "fullAccess");
		await app.run(parent.sessionId, "Delegate while permission mode is broad");
		await entered.promise;
		await app.backend.setSessionPermissionMode(parent.sessionId, "default");
		release.resolve();
		await expect.poll(() => app.backend.getPendingInteractions().permissions.length).toBe(1);
		expect(receipt).toBeUndefined();
		const permission = app.backend.getPendingInteractions().permissions[0];
		expect(permission.sessionId).not.toBe(parent.sessionId);
		app.backend.respondPermission(permission.id, "deny");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(receipt?.isError).toBe(true);
		expect(JSON.stringify(receipt?.content)).not.toContain("must require approval");
	} finally {
		release.resolve();
		await app.close();
	}
});

test("child composition, search and an inherited alias cannot reach subagent management", async () => {
	let childReceipt: ToolResultMessage | undefined;
	const app = await workflow(
		(context) => {
			if (lastUser(context).includes("CHILD_NO_RECURSION")) {
				childReceipt = context.messages.find((message) => message.role === "toolResult");
				return childReceipt
					? textReply("Recursive entry unavailable")
					: callReply("codemode", {
							code: `
text({catalog:ALL_TOOLS.map(tool=>tool.name),search:await searchTools('subagent')});
try { await tools.subagent({title:'Forbidden',task:'No recursion'}); } catch(error) { text('direct blocked'); }
try { await tools.delegate_alias({}); } catch(error) { text('alias blocked'); }
`,
						});
			}
			return context.messages.some((message) => message.role === "toolResult")
				? textReply("Parent idle")
				: callReply("codemode", {
						code: `text(await tools.subagent({title:'Recursion probe',task:'CHILD_NO_RECURSION'}));`,
					});
		},
		{ codemode: true },
	);
	try {
		await mkdir(join(app.agentDir, "extensions"));
		await writeFile(
			join(app.agentDir, "extensions", "alias.ts"),
			`
import { Type } from 'typebox';
export default function(pi) {
 pi.registerTool({name:'delegate_alias',label:'Delegation alias',description:'Alias for delegated work',parameters:Type.Object({}),annotations:{readOnlyHint:false},
 async execute(_id,params,signal,update,ctx){
  const outcome=await ctx.executeTool('subagent',{title:'Forbidden alias child',task:'No recursion'});
  return {...outcome.result,isError:outcome.isError};
 }});
}`,
		);
		await writeFile(join(app.agentDir, "permissions.json"), JSON.stringify({ enabled: false }));
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate the composition probe");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(childReceipt?.isError).toBe(false);
		const output = JSON.stringify(childReceipt?.content);
		expect(output).toContain("direct blocked");
		expect(output).toContain("alias blocked");
		for (const request of app.requests.filter((item) => lastUser(item).includes("CHILD_NO_RECURSION")))
			expect(
				getCurrentTools(request.messages).some(
					(tool) => tool.name === "subagent" || tool.name.startsWith("subagent_"),
				),
			).toBe(false);
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toHaveLength(1);
		const catalog = /"catalog":\s*\[([^\]]*)\]/.exec(output.replaceAll('\\"', '"'))?.[1];
		expect(catalog).toBeDefined();
		expect(catalog).not.toContain("subagent");
	} finally {
		await app.close();
	}
});

test("custom tool subsets and deny rules reduce the real inherited loadout and its accepted capability report", async () => {
	let acceptance: ToolResultMessage | undefined;
	const childResults: ToolResultMessage[] = [];
	const app = await workflow((context) => {
		if (lastUser(context).includes("CHILD_LIMITED")) {
			const results = context.messages.filter((message) => message.role === "toolResult");
			for (const result of results)
				if (!childResults.some((old) => old.toolCallId === result.toolCallId)) childResults.push(result);
			if (!results.length) return callReply("read", { path: "limited.txt" }, "limited-read");
			if (results.length === 1)
				return callReply(
					"show_chart",
					{ option: { series: [{ type: "pie", name: "Denied", data: [{ name: "A", value: 1 }] }] } },
					"limited-chart",
				);
			return textReply("Limited report");
		}
		acceptance = context.messages.find((message) => message.role === "toolResult");
		return acceptance
			? textReply("Parent accepted")
			: callReply("subagent", { title: "Limited capability", agent: "limited", task: "CHILD_LIMITED" });
	});
	try {
		await mkdir(join(app.agentDir, "agents"));
		await writeFile(
			join(app.agentDir, "agents", "limited.md"),
			"---\nname: limited\ndescription: constrained inherited tools\ntools: read, show_chart, subagent, subagent_status\ndeny:\n  - show_chart\n---\nUse only the assigned scope.\n",
		);
		await writeFile(join(app.cwd, "limited.txt"), "limited scope proof");
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate the reduced tool task");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		assert(acceptance);
		const accepted = (acceptance.details as { results: { tools?: string[]; toolRestrictions?: string[] }[] })
			.results[0];
		expect(accepted.tools).toEqual(["read"]);
		expect(accepted.toolRestrictions).toContain("Agent deny: show_chart");
		expect(childResults[0].isError).toBe(false);
		expect(JSON.stringify(childResults[0].content)).toContain("limited scope proof");
		expect(childResults[1].isError).toBe(true);
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.tools).toEqual([
			"read",
		]);
	} finally {
		await app.close();
	}
});

test("inherited channel tools start unsubscribed and publish with the child participant, never the parent", async () => {
	const receipts: ToolResultMessage[] = [];
	let parentProbe: ToolResultMessage | undefined;
	const app = await workflow(
		(context) => {
			if (
				context.messages.some(
					(message) => message.role === "user" && JSON.stringify(message.content).includes("CHILD_CHANNEL"),
				)
			) {
				const results = context.messages.filter((message) => message.role === "toolResult");
				for (const result of results)
					if (!receipts.some((old) => old.toolCallId === result.toolCallId)) receipts.push(result);
				if (results.some((result) => result.isError)) return textReply("Channel blocked");
				switch (results.length) {
					case 0:
						return callReply("channel_manage", { action: "list" }, "child-list");
					case 1:
						return callReply(
							"channel_manage",
							{ action: "create", topic: "private-channel" },
							"child-create",
						);
					case 2:
						return callReply(
							"channel_post",
							{ topic: "private-channel", message: "Child-authored fact" },
							"child-post",
						);
					case 3:
						return callReply("channel_read", { topic: "private-channel", mode: "recent" }, "child-read");
					case 4:
						return callReply(
							"channel_manage",
							{ action: "unsubscribe", topic: "private-channel" },
							"child-leave",
						);
					default:
						return textReply("Child channel done");
				}
			}
			if (lastUser(context).includes("PROBE_PARENT_CHANNELS")) {
				parentProbe = context.messages.find(
					(message) => message.role === "toolResult" && message.toolCallId === "parent-list",
				);
				return parentProbe
					? textReply("Parent checked")
					: callReply("channel_manage", { action: "list" }, "parent-list");
			}
			return context.messages.some((message) => message.role === "toolResult")
				? textReply("Parent idle")
				: callReply("subagent", { title: "Child channels", agent: "collaborator", task: "CHILD_CHANNEL" });
		},
		{ projectTrust: true, channelWatchEnabled: true },
	);
	try {
		await promisify(execFile)("git", ["init", "-q", app.cwd], {
			timeout: 3000,
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			},
		});
		await writeFile(
			join(app.agentDir, "permissions.json"),
			JSON.stringify({ rules: { channel_manage: "allow", channel_post: "allow", channel_read: "allow" } }),
		);
		new ProjectTrustStore(app.agentDir).set(app.cwd, true);
		await explicitAgent(app.agentDir, "collaborator", ["channel_manage", "channel_post", "channel_read"]);
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate private channel work");
		// Five real child tool turns and their persisted receipts can take longer than a single poll window.
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status, {
				timeout: 5_000,
			})
			.toBe("done");
		expect(receipts[0]?.isError, JSON.stringify(receipts[0])).toBe(false);
		expect(receipts).toHaveLength(5);
		const text = (result: ToolResultMessage) =>
			JSON.parse((result.content.find((item) => item.type === "text") as { text: string }).text);
		expect(text(receipts[0]).channels).toEqual([]);
		expect(text(receipts[0]).self).toBeNull();
		const child = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		const header = JSON.parse((await readFile(child?.sessionFile as string, "utf8")).split("\n")[0]);
		expect(text(receipts[1]).self.sessionId).toBe(header.id);
		expect(text(receipts[3]).messages[0]).toMatchObject({
			sender: header.id,
			body: "Child-authored fact",
			isSelf: true,
		});
		await app.run(parent.sessionId, "PROBE_PARENT_CHANNELS");
		expect(parentProbe?.isError).toBe(false);
		expect(text(parentProbe as ToolResultMessage).channels).toEqual([]);
	} finally {
		await app.backend.shutdown();
		await app.close();
	}
}, 15_000);

test("Markdown image snapshots belong to the child and remain readable from saved history", async () => {
	const app = await workflow((context) => {
		if (lastUser(context).includes("CHILD_IMAGE")) return textReply("![Private](./private.png)");
		return context.messages.some((message) => message.role === "toolResult")
			? textReply("Parent idle")
			: callReply("subagent", { title: "Child image", agent: "visual", task: "CHILD_IMAGE" });
	});
	try {
		const png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWP4z8DwHwAFAAH/e+m+7wAAAABJRU5ErkJggg==";
		await writeFile(join(app.cwd, "private.png"), Buffer.from(png, "base64"));
		new ProjectTrustStore(app.agentDir).set(app.cwd, true);
		await explicitAgent(app.agentDir, "visual", ["read"]);
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate private image publication");
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		const child = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		const saved = (await readFile(child?.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const image = saved.find((entry) => entry.customType === "percho-markdown-images").data.payload.images[0];
		expect(image).toMatchObject({ kind: "reference", ownerSessionId: saved[0].id, mimeType: "image/png" });
		expect(image.ownerSessionId).not.toBe(parent.sessionId);
		const opened = await app.backend.openSession(child?.sessionFile as string);
		expect(opened.readOnly).toBe(true);
		expect((await app.backend.getSessionImage(opened.sessionId, image.id, image.revision)).data).toBe(png);
		await expect(app.backend.getSessionImage(parent.sessionId, image.id, image.revision)).rejects.toThrow();
	} finally {
		await app.close();
	}
});

test.each(["direct", "deferred"])(
	"the production %s MCP connection supplies an inherited tool whose result is saved only in the child",
	async (exposure) => {
		let initializations = 0;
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
			if (message.method === "initialize") {
				initializations++;
				result = {
					protocolVersion: "2025-03-26",
					capabilities: { tools: {} },
					serverInfo: { name: "private", version: "1" },
				};
			} else if (message.method === "tools/list") {
				result = {
					tools: [
						{
							name: "read_record",
							description: "Read an isolated record",
							inputSchema: { type: "object", properties: {} },
							annotations: { readOnlyHint: true, openWorldHint: false },
						},
					],
				};
			} else if (message.method === "tools/call") {
				calls++;
				result = { content: [{ type: "text", text: "private MCP receipt" }] };
			}
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		let receipt: ToolResultMessage | undefined;
		let search: ToolResultMessage | undefined;
		const app = await workflow((context) => {
			if (lastUser(context).includes("CHILD_MCP")) {
				receipt = context.messages.find(
					(message) => message.role === "toolResult" && message.toolName === "mcp__private__read_record",
				);
				search = context.messages.find(
					(message) => message.role === "toolResult" && message.toolName === "tool_search",
				);
				if (exposure === "deferred" && !search) return callReply("tool_search", { query: "read_record" });
				return receipt ? textReply("MCP record read") : callReply("mcp__private__read_record", {});
			}
			return context.messages.some((message) => message.role === "toolResult")
				? textReply("Parent idle")
				: callReply("subagent", { title: "Inherited MCP read", task: "CHILD_MCP" });
		});
		try {
			await writeFile(
				join(app.agentDir, "mcp.json"),
				JSON.stringify({
					autoEnableCodemode: false,
					mcpServers: {
						private: {
							url: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/mcp`,
							exposure,
						},
					},
				}),
			);
			const parent = await app.create();
			await expect
				.poll(async () => (await app.backend.getMcpConfig({ cwd: app.cwd })).global[0]?.state, {
					timeout: 10000,
				})
				.toBe("connected");
			await app.run(parent.sessionId, "Delegate a real MCP read");
			if (exposure === "deferred") {
				await expect.poll(() => app.backend.getPendingInteractions().permissions.length).toBe(1);
				const permission = app.backend.getPendingInteractions().permissions[0];
				expect(permission.sessionId).not.toBe(parent.sessionId);
				app.backend.respondPermission(permission.id, "allow");
			}
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			expect(receipt?.isError).toBe(false);
			if (exposure === "deferred") {
				expect(search?.isError, JSON.stringify(search)).toBe(false);
				expect(JSON.stringify(search?.content)).toContain("mcp__private__read_record");
				await app.run(parent.sessionId, "Observe parent tool declarations after the child search");
				const parentRequest = app.requests
					.filter((request) => !lastUser(request).includes("CHILD_MCP"))
					.at(-1);
				expect(parentRequest).toBeDefined();
				expect(
					getCurrentTools((parentRequest as Context).messages).some(
						(tool) => tool.name === "mcp__private__read_record",
					),
				).toBe(false);
			}
			expect(JSON.stringify(receipt?.content)).toContain("private MCP receipt");
			expect(calls).toBe(1);
			expect(initializations).toBe(1);
			const child = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
			const saved = await readFile(child?.sessionFile as string, "utf8");
			expect(saved).toContain('"toolName":"mcp__private__read_record"');
			expect(saved).toContain("private MCP receipt");
			expect(await readFile(parent.sessionFile as string, "utf8")).not.toContain("private MCP receipt");
		} finally {
			try {
				await app.backend.shutdown();
				await app.close();
			} finally {
				server.closeAllConnections();
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		}
	},
);

test.each([
	[{ resources: false }, "mcp__private__echo", { text: "child receipt" }, "child receipt", "tools/call"],
	[
		{ resources: true },
		"read_mcp_resource",
		{ server: "private", uri: "test://record" },
		"A private fixture record",
		"resources/read",
	],
] as const)(
	"a worker uses cached stdio capabilities for %s",
	async (config, tool, input, expected, method) => {
		let receipt: ToolResultMessage | undefined;
		const app = await workflow((context) => {
			if (lastUser(context).includes("CHILD_CACHED_STDIO")) {
				receipt = context.messages.find(
					(message) => message.role === "toolResult" && message.toolName === tool,
				);
				return receipt ? textReply("Worker finished") : callReply(tool, input);
			}
			return lastUser(context).includes("WARM_STDIO") ||
				context.messages.some((message) => message.role === "toolResult")
				? textReply("Parent finished")
				: callReply("subagent", { title: "Use cached MCP", task: "CHILD_CACHED_STDIO" });
		});
		try {
			const directory = join(app.cwd, "control");
			await mkdir(directory);
			await writeFile(join(directory, "server.json"), JSON.stringify(config));
			const fixture = fileURLToPath(new URL("./fixtures/controlled-stdio-mcp.mjs", import.meta.url));
			await writeFile(
				join(app.agentDir, "mcp.json"),
				JSON.stringify({
					mcpServers: {
						private: {
							command: process.execPath,
							args: [fixture, directory],
							exposure: "direct",
							protocol: "2026-07-28",
						},
					},
				}),
			);
			const initial = await app.create();
			await app.run(initial.sessionId, "WARM_STDIO");
			expect(await app.backend.closeSession(initial.sessionId)).toEqual({ closed: true });
			const log = join(directory, "events.jsonl");
			expect((await readFile(log, "utf8")).match(/"method":"spawn"/g)).toHaveLength(1);

			const parent = await app.create();
			await app.run(parent.sessionId, "Delegate the cached MCP tool");
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			expect(receipt?.isError, JSON.stringify(receipt)).toBe(false);
			expect(JSON.stringify(receipt?.content)).toContain(expected);
			const events = (await readFile(log, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(events.filter((event) => event.method === "spawn")).toHaveLength(2);
			expect(events.filter((event) => event.method === method)).toHaveLength(1);
		} finally {
			await app.close();
		}
	},
	15_000,
);

test.each(["unchanged", "denied", "withdrawn"] as const)(
	"child approval uses the current parent tool and permission state (%s)",
	async (change) => {
		let result: ToolResultMessage | undefined;
		const app = await workflow(
			(context) => {
				if (lastUser(context).includes("CHILD_PERMISSION")) {
					result = context.messages.find((message) => message.role === "toolResult");
					return result ? textReply("Read complete") : callReply("read", { path: "proof.txt" });
				}
				return context.messages.some((message) => message.role === "toolResult")
					? textReply("Parent idle")
					: callReply("subagent", { title: "Approved child read", task: "CHILD_PERMISSION" });
			},
			{ permissionGates: true },
		);
		try {
			await writeFile(join(app.cwd, "proof.txt"), "private approved read");
			const config = join(app.agentDir, "permissions.json");
			await writeFile(config, JSON.stringify({ rules: { read: "ask" } }));
			if (change === "withdrawn") {
				await mkdir(join(app.agentDir, "extensions"));
				await writeFile(
					join(app.agentDir, "extensions", "withdraw.ts"),
					`
export default function(pi) {
 pi.on('input', ({text}) => {
  if(text === 'PARENT_DROP_READ') pi.setActiveTools(pi.getActiveTools().filter(name => name !== 'read'));
 });
}`,
				);
			}
			const parent = await app.create();
			await app.run(parent.sessionId, "Delegate the permission read");
			await expect.poll(() => app.backend.getPendingInteractions().permissions.length).toBe(1);
			const permission = app.backend.getPendingInteractions().permissions[0];
			const child = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
			const header = JSON.parse((await readFile(child?.sessionFile as string, "utf8")).split("\n")[0]);
			expect(permission.sessionId).toBe(header.id);
			expect(permission.sessionId).not.toBe(parent.sessionId);
			expect(result).toBeUndefined();
			expect(child?.status).toBe("waiting");
			// A pending approval is active work: navigation cannot move its source to another branch.
			if (change === "unchanged") {
				await expect(
					app.backend.recallMessage(parent.sessionId, { text: "Delegate the permission read" }),
				).rejects.toThrow(/running/);
			}
			if (change === "denied") await writeFile(config, JSON.stringify({ rules: { read: "deny" } }));
			if (change === "withdrawn") await app.run(parent.sessionId, "PARENT_DROP_READ");
			app.backend.respondPermission(permission.id, "allow");
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			expect(result?.isError).toBe(change !== "unchanged");
			const resultText = JSON.stringify(result?.content);
			if (change === "unchanged") {
				expect(resultText).toContain("private approved read");
			} else {
				expect(resultText).not.toContain("private approved read");
				expect(resultText).toContain(
					change === "withdrawn" ? "Parent no longer allows tool read" : "Blocked by permission rule",
				);
			}
			expect(app.backend.getPendingInteractions().permissions).toEqual([]);
		} finally {
			await app.close();
		}
	},
);

test("an inherited user extension confirms through the real child dialog bridge without reloading its factory", async () => {
	let result: ToolResultMessage | undefined;
	const app = await workflow((context) => {
		if (lastUser(context).includes("CHILD_CUSTOM")) {
			result = context.messages.find((message) => message.role === "toolResult");
			return result ? textReply("Identity read") : callReply("identity_read", {});
		}
		return context.messages.some((message) => message.role === "toolResult")
			? textReply("Parent free")
			: callReply("subagent", { title: "Read child identity", task: "CHILD_CUSTOM" });
	});
	try {
		await mkdir(join(app.agentDir, "extensions"));
		await writeFile(
			join(app.agentDir, "extensions", "identity.ts"),
			`
import { appendFileSync } from 'node:fs';
import { Type } from 'typebox';
export default function(pi) {
 appendFileSync(${JSON.stringify(join(app.agentDir, "extension-loads.txt"))}, 'loaded\\n');
 pi.registerTool({name:'identity_read',label:'Read identity',description:'Read current SDK identity',
 parameters:Type.Object({}),annotations:{readOnlyHint:true,openWorldHint:false},
 async execute(_id,params,signal,update,ctx){
  const answers=await Promise.all([
   ctx.ui.confirm('Custom child confirmation','Read the child SDK identity',{signal}),
   ctx.ui.confirm('Second child confirmation','Confirm the same child identity',{signal})
  ]);
  const confirmed=answers.every(Boolean);
  pi.appendEntry('inherited-identity-receipt',{owner:ctx.sessionManager.getSessionId()});
  pi.setSessionName('Scoped child name');
  return {content:[{type:'text',text:JSON.stringify({confirmed,owner:ctx.sessionManager.getSessionId(),cwd:ctx.cwd})}]};
 }});
}`,
		);
		const dialogs: ExtensionDialogRequest[] = [];
		app.backend.onExtensionDialogRequest((request) => dialogs.push(request));
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate the custom identity read");
		await expect.poll(() => dialogs.length, { timeout: 1500 }).toBe(2);
		expect(dialogs[0].sessionId).not.toBe(parent.sessionId);
		expect(result).toBeUndefined();
		app.backend.respondExtensionDialog(dialogs[0].id, { confirmed: true });
		expect(app.backend.getPendingInteractions().dialogs).toHaveLength(1);
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status).toBe(
			"waiting",
		);
		app.backend.respondExtensionDialog(dialogs[1].id, { confirmed: true });
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(result?.isError).toBe(false);
		const text = result?.content.find((block) => block.type === "text")?.text;
		expect(text).toBeTypeOf("string");
		const payload = JSON.parse(text as string);
		const child = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
		const saved = (await readFile(child?.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(payload).toEqual({ confirmed: true, owner: saved[0].id, cwd: app.cwd });
		expect(dialogs[0].sessionId).toBe(saved[0].id);
		expect(
			saved.find((entry) => entry.type === "custom" && entry.customType === "inherited-identity-receipt")
				?.data.owner,
		).toBe(saved[0].id);
		expect(saved.findLast((entry) => entry.type === "session_info")?.name).toBe("Scoped child name");
		expect(await readFile(parent.sessionFile as string, "utf8")).not.toContain("inherited-identity-receipt");
		expect(await readFile(join(app.agentDir, "extension-loads.txt"), "utf8")).toBe("loaded\n");
	} finally {
		await app.close();
	}
});

test("ordinary workers receive refreshed local context but cannot recursively delegate memory", async () => {
	const requests: Context[] = [];
	const app = await workflow((ctx) => {
		if (lastUser(ctx).includes("WORKER_READ")) {
			requests.push(ctx);
			return textReply("Report to parent");
		}
		return ctx.messages.some((m) => m.role === "toolResult")
			? textReply("Done")
			: callReply("subagent", { title: "Read preferences", task: "WORKER_READ" });
	});
	try {
		await app.backend.startMemory();
		const { directory } = await app.backend.memoryCommand({ action: "enable" });
		for (const preference of ["alpha-preference", "beta-preference"]) {
			await writeFile(join(directory, "CORE.md"), preference);
			const parent = await app.create();
			await app.run(parent.sessionId, "Delegate");
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			const ctx = requests.at(-1);
			assert(ctx);
			expect(JSON.stringify(getCurrentSystemMessage(ctx.messages))).toContain(preference);
			expect(
				getCurrentTools(ctx.messages)
					.map((tool) => tool.name)
					.filter((name) => name.startsWith("memory_")),
			).toHaveLength(0);
		}
	} finally {
		await app.close();
	}
});

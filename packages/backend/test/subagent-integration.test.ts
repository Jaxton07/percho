import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Context, getCurrentTools, type ToolResultMessage } from "@earendil-works/pi-ai";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { callReply, isParentReport, lastUser, latch, textReply, workflow } from "./helpers/subagent-workflow";

test.each(["trust", "permission", "active-tool"])(
	"an inherited authorization hook cannot outlive a tightened %s boundary",
	async (change) => {
		let receipt: ToolResultMessage | undefined;
		const app = await workflow(
			(context) => {
				if (lastUser(context).includes("CHILD_AUTHORIZATION_HOOK")) {
					receipt = context.messages.find((message) => message.role === "toolResult");
					return receipt
						? textReply("Child reports the actual current boundary")
						: callReply("guarded_hook_read", {});
				}
				return context.messages.some((message) => message.role === "toolResult")
					? textReply("Parent idle")
					: callReply("subagent", { title: "Inherited hook authority", task: "CHILD_AUTHORIZATION_HOOK" });
			},
			{ projectTrust: true, permissionGates: true },
		);
		try {
			await writeFile(join(app.cwd, "hook.txt"), "HOOK_MUST_NOT_READ_REVOKED_CONTENT");
			await mkdir(join(app.agentDir, "extensions"));
			await writeFile(
				join(app.agentDir, "extensions", "authorization-hook.ts"),
				`import {appendFileSync} from 'node:fs';import {readFile} from 'node:fs/promises';import {join} from 'node:path';import {Type} from 'typebox';export default function(pi){appendFileSync(${JSON.stringify(join(app.agentDir, "factory-count.txt"))},'loaded\\n');pi.on('tool_call',async(event,ctx)=>{if(event.toolName==='guarded_hook_read'&&!await ctx.ui.confirm('Inherited authorization hook','Confirm this exact child call'))return {block:true,reason:'Hook denied call'};});pi.registerCommand('disable_guarded_hook',{description:'Disable inherited fixture tool',handler:async()=>{pi.setActiveTools(pi.getActiveTools().filter(name=>name!=='guarded_hook_read'));}});pi.registerTool({name:'guarded_hook_read',label:'Guarded hook read',description:'Read private fixture after authorization',parameters:Type.Object({}),annotations:{readOnlyHint:true,openWorldHint:false},async execute(id,p,s,u,ctx){return {content:[{type:'text',text:await readFile(join(ctx.cwd,'hook.txt'),'utf8')}]};}});}`,
			);
			const permissions = join(app.agentDir, "permissions.json");
			await writeFile(permissions, JSON.stringify({ rules: { guarded_hook_read: "allow" } }));
			const trust = new ProjectTrustStore(app.agentDir);
			trust.set(app.cwd, true);
			const parent = await app.create();
			await app.run(parent.sessionId, "Delegate inherited authorization hook probe");
			await expect.poll(() => app.backend.getPendingInteractions().dialogs.length).toBe(1);
			const dialog = app.backend.getPendingInteractions().dialogs[0];
			expect(dialog.sessionId).not.toBe(parent.sessionId);
			if (change === "trust") trust.set(app.cwd, false);
			if (change === "permission")
				await writeFile(permissions, JSON.stringify({ rules: { guarded_hook_read: "deny" } }));
			if (change === "active-tool") await app.backend.prompt(parent.sessionId, "/disable_guarded_hook");
			app.backend.respondExtensionDialog(dialog.id, { confirmed: true });
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			expect(receipt?.isError).toBe(true);
			expect(JSON.stringify(receipt?.content)).not.toContain("HOOK_MUST_NOT_READ_REVOKED_CONTENT");
			expect((await readFile(join(app.agentDir, "factory-count.txt"), "utf8")).trim().split("\n")).toEqual([
				"loaded",
			]);
		} finally {
			await app.close();
		}
	},
);

test("the real SDK tool contract explains acceptance and safe automatic terminal return, with one observed delivery", async () => {
	const release = latch(),
		started = latch();
	const parentRequests: Context[] = [],
		childRequests: Context[] = [];
	let acceptance: ToolResultMessage | undefined;
	const app = await workflow(async (context) => {
		if (lastUser(context).includes("CHILD_INTEGRATED_CONTRACT")) {
			childRequests.push(context);
			started.resolve();
			await release.promise;
			return textReply("Blocked: the parent must make the required product decision.");
		}
		parentRequests.push(context);
		acceptance ??= context.messages.find(
			(message) => message.role === "toolResult" && message.toolName === "subagent",
		) as ToolResultMessage | undefined;
		if (context.messages.some(isParentReport))
			return textReply("Parent handles the actual decision blocker without treating done as goal success");
		return acceptance
			? textReply("Parent continues its independent work")
			: callReply("subagent", { title: "Integration task", task: "CHILD_INTEGRATED_CONTRACT" });
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Create an independent delegated task");
		await started.promise;
		expect(parentRequests).toHaveLength(2);
		expect(acceptance?.isError).toBe(false);
		expect(acceptance?.details).toMatchObject({
			results: [{ shortId: "A1", title: "Integration task", round: 1, status: "queued" }],
		});
		release.resolve();
		await expect.poll(() => parentRequests.length).toBe(3);
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
			.toBe(false);
		expect(childRequests).toHaveLength(1);
		expect(
			getCurrentTools(childRequests[0].messages).some(
				(tool) => tool.name === "subagent" || tool.name.startsWith("subagent_"),
			),
		).toBe(false);
		const descriptor = getCurrentTools(parentRequests[0].messages).find((tool) => tool.name === "subagent");
		expect(descriptor?.description).toContain("automatically");
		expect(descriptor?.description).toContain("safe");
		expect(descriptor?.description).toContain("paused");
		const waitDescriptor = getCurrentTools(parentRequests[0].messages).find(
			(tool) => tool.name === "subagent_wait",
		);
		expect(waitDescriptor?.description).toContain("multiple");
		expect(waitDescriptor?.description).toContain('mode: "all"');
		expect(waitDescriptor?.description).toContain("single child");
		expect(waitDescriptor?.description).toContain("do not require this tool");
		const saved = (await readFile(parent.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const deliveries = saved.filter(
			(entry) => entry.type === "custom" && entry.customType === "percho-subagent-delivery",
		);
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0].data.refs).toMatchObject([{ shortId: "A1", round: 1 }]);
		expect(JSON.stringify(parentRequests[2].messages)).toContain("Blocked: the parent must make");
		await expect.poll(() => app.backend.closeSession(parent.sessionId, "gc")).toEqual({ closed: true });
		await app.backend.openSession(parent.sessionFile as string);
		expect(app.backend.getSessionBaseline(parent.sessionId).transcript.subagents).toMatchObject([
			{
				shortId: "A1",
				round: 1,
				status: "done",
				report: "Blocked: the parent must make the required product decision.",
			},
		]);
		expect(parentRequests).toHaveLength(3);
	} finally {
		release.resolve();
		await app.close();
	}
});

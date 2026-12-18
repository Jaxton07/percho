import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
	compareRuntimeReleaseIds,
	type EnvironmentMethod,
	executionContract,
	isRemoteServiceStopped,
	type MutationReceipt,
	type MutationReference,
	OPTIONAL_EXECUTION_METHODS,
	REMOTE_PROTOCOL_VERSION,
	type RuntimeInfo,
	type SshPreflight,
} from "@percho/shared";
import { RuntimeClient } from "./client";
import type { SshRuntimeArtifact } from "./install";
import { START_SCRIPT } from "./maintenance-script";

import { sshArguments, validateSshAlias } from "./ssh-arguments";
import { checkSshRequirements, preflightSsh, runSsh, shellQuote } from "./ssh-preflight";
import { trackSshProcess } from "./ssh-process";

export { sshArguments, validateSshAlias } from "./ssh-arguments";

function releaseEntry(releaseId: string): string {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(releaseId))
		throw new Error("Invalid installed runtime release");
	return `"$HOME/.percho/releases/${releaseId}/entry.mjs"`;
}
const remoteCommand = (command: "start" | "bridge", node: string, releaseId: string) =>
	`exec ${shellQuote(node)} ${releaseEntry(releaseId)} ${command}`;

function checkContract(info: RuntimeInfo): void {
	const expected = executionContract();
	if (
		!info ||
		info.protocol !== REMOTE_PROTOCOL_VERSION ||
		typeof info.environmentId !== "string" ||
		!info.environmentId ||
		typeof info.instanceId !== "string" ||
		!info.instanceId ||
		!Number.isSafeInteger(info.uid) ||
		info.uid < 0 ||
		typeof info.canonicalAgentDir !== "string" ||
		!info.canonicalAgentDir.startsWith("/") ||
		typeof info.sdkVersion !== "string" ||
		info.eventContract !== expected.eventContract ||
		!Array.isArray(info.methods) ||
		!Array.isArray(info.subscriptions) ||
		!expected.methods
			.filter((method) => !(OPTIONAL_EXECUTION_METHODS as readonly string[]).includes(method))
			.every((method) => info.methods.includes(method)) ||
		!expected.subscriptions.every((method) => info.subscriptions.includes(method))
	)
		throw new Error("Remote runtime has an incompatible execution/event contract");
}

async function ensureStarted(
	alias: string,
	signal: AbortSignal,
	node: string,
	releaseId: string,
	probe?: SshPreflight,
	artifact?: SshRuntimeArtifact,
): Promise<RuntimeInfo> {
	const command = probe
		? `exec ${shellQuote(node)} -e ${shellQuote(START_SCRIPT)} ${shellQuote(JSON.stringify({ releaseId, artifact, identity: { uid: probe.uid, home: probe.home, agentDir: probe.agentDir, environmentId: probe.environmentId } }))}`
		: remoteCommand("start", node, releaseId);
	return JSON.parse(
		await runSsh(sshArguments(alias, command), signal, probe ? 120_000 : 25_000),
	) as RuntimeInfo;
}

export function remoteAuthGuide(alias: string, node: string, releaseId = "development") {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(releaseId))
		throw new Error("Invalid installed runtime release");
	validateSshAlias(alias);
	if (!node.startsWith("/")) throw new Error("Remote Node path must be absolute");
	return {
		sshCommand: `ssh -t -oStrictHostKeyChecking=yes -oForwardAgent=no -oClearAllForwardings=yes -oControlMaster=no -oControlPath=none -- ${alias}`,
		authCommand: `exec ${shellQuote(node)} "$HOME/.percho/releases/${releaseId}/entry.mjs" auth`,
	};
}

export async function stopSshRuntime(
	probe: SshPreflight,
	signal: AbortSignal,
	clientTag: string,
): Promise<"stopped" | "changed"> {
	let stopSent = false;
	try {
		return await stopSshRuntimeOnce(probe, signal, clientTag, () => {
			stopSent = true;
		});
	} catch (error) {
		if (stopSent) throw error;
		throw new Error(`STOP_NOT_SENT: ${error instanceof Error ? error.message : String(error)}`, {
			cause: error,
		});
	}
}

async function stopSshRuntimeOnce(
	probe: SshPreflight,
	signal: AbortSignal,
	clientTag: string,
	markSent: () => void,
): Promise<"stopped" | "changed"> {
	const expected = probe.service;
	if (
		probe.serviceState !== "running" ||
		!expected?.releaseId ||
		!expected.instanceId ||
		!probe.environmentId
	)
		throw new Error("Cannot safely identify running runtime for maintenance");
	const fresh = await preflightSsh(probe.alias, signal, probe.node);
	checkSshRequirements(fresh);
	if (
		JSON.stringify([fresh.target, fresh.uid, fresh.home, fresh.node, fresh.agentDir, fresh.environmentId]) !==
		JSON.stringify([probe.target, probe.uid, probe.home, probe.node, probe.agentDir, probe.environmentId])
	)
		throw new Error("Remote identity changed before maintenance");
	if (
		fresh.serviceState !== "running" ||
		fresh.service?.instanceId !== expected.instanceId ||
		fresh.service?.releaseId !== expected.releaseId
	)
		return "changed";
	const child = spawn(
		"ssh",
		sshArguments(probe.alias, remoteCommand("bridge", probe.node, expected.releaseId)),
		{ windowsHide: true, stdio: ["pipe", "pipe", "pipe"], signal },
	);
	const process = trackSshProcess(child);
	const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
	const client = RuntimeClient.fromStream(stream);
	child.on("error", () => stream.destroy(new Error("SSH maintenance bridge failed")));
	child.once("close", () => stream.destroy());
	try {
		let attached: Awaited<ReturnType<RuntimeClient["attach"]>>;
		const deadline = Date.now() + 10_000;
		while (true) {
			try {
				attached = await client.attach(clientTag);
				break;
			} catch (error) {
				if ((error as { code?: string }).code !== "BUSY") throw error;
				const current = await preflightSsh(probe.alias, signal, probe.node);
				if (
					JSON.stringify([
						current.target,
						current.uid,
						current.home,
						current.node,
						current.agentDir,
						current.environmentId,
					]) !==
					JSON.stringify([
						probe.target,
						probe.uid,
						probe.home,
						probe.node,
						probe.agentDir,
						probe.environmentId,
					])
				)
					throw new Error("Remote identity changed before maintenance");
				if (
					current.serviceState !== "running" ||
					current.service?.instanceId !== expected.instanceId ||
					current.service?.releaseId !== expected.releaseId
				)
					return "changed";
				if (
					current.service.controller === undefined ||
					(current.service.controller && current.service.controller.clientTag !== clientTag) ||
					Date.now() >= deadline
				)
					throw error;
				await delay(200, undefined, { signal });
			}
		}
		const info = attached.info;
		if (
			info.instanceId !== expected.instanceId ||
			info.releaseId !== expected.releaseId ||
			info.runtimeVersion !== expected.runtimeVersion ||
			info.environmentId !== probe.environmentId ||
			info.uid !== probe.uid ||
			info.canonicalAgentDir !== probe.agentDir
		)
			return "changed";
		if (signal.aborted) throw new Error("SSH maintenance cancelled");
		markSent();
		try {
			await client.stop();
		} catch {
			if (signal.aborted) throw new Error("Remote service stop outcome is unknown");
			// A lost acknowledgement is not success; wait-stopped must still prove release.
		}
		client.close();
		process.terminate();
		await process.closed;
		const result = JSON.parse(
			await runSsh(
				sshArguments(
					probe.alias,
					`exec ${shellQuote(probe.node)} ${releaseEntry(expected.releaseId)} wait-stopped`,
				),
				signal,
				45_000,
			),
		);
		if (result.stopped !== true || signal.aborted) throw new Error("Remote service stop is unconfirmed");
		return "stopped";
	} finally {
		client.close();
		process.terminate();
		await process.closed;
	}
}

export class SshRuntimeConnection {
	private constructor(
		readonly info: RuntimeInfo,
		private readonly client: RuntimeClient,
		private readonly closeBridge: () => void,
		private readonly bridgeClosed: Promise<void>,
		private readonly alias: string,
		private readonly node: string,
		private readonly signal: AbortSignal,
		private readonly releaseId: string,
	) {}
	static async connect(
		alias: string,
		options: {
			signal: AbortSignal;
			onEvent: (method: string, payload: unknown) => void;
			onClose: () => void;
			clientTag?: string;
			preflight?: SshPreflight;
			expectedReleaseId?: string;
			expectedArtifact?: SshRuntimeArtifact;
			onPhase?: (phase: "starting" | "attaching") => void;
		},
	): Promise<SshRuntimeConnection> {
		validateSshAlias(alias);
		const probe = await preflightSsh(alias, options.signal, options.preflight?.node);
		checkSshRequirements(probe);
		if (
			options.preflight &&
			JSON.stringify([
				probe.target,
				probe.uid,
				probe.home,
				probe.node,
				probe.nodeVersion,
				probe.agentDir,
				probe.environmentId,
			]) !==
				JSON.stringify([
					options.preflight.target,
					options.preflight.uid,
					options.preflight.home,
					options.preflight.node,
					options.preflight.nodeVersion,
					options.preflight.agentDir,
					options.preflight.environmentId,
				])
		)
			throw new Error("Remote identity changed since preflight; check again before connecting");
		const expectedReleaseId = options.expectedReleaseId ?? options.expectedArtifact?.releaseId;
		if (options.expectedArtifact && options.expectedArtifact.releaseId !== expectedReleaseId)
			throw new Error("Expected runtime artifact release differs from expected release");
		if (expectedReleaseId) {
			for (const version of [probe.installedReleaseId, probe.service?.releaseId]) {
				if (!version) continue;
				const order = compareRuntimeReleaseIds(version, expectedReleaseId);
				if (order > 0) throw new Error("NEWER_RUNTIME: Remote runtime is newer than target");
				if (order === 0 && version !== expectedReleaseId)
					throw new Error("Incompatible runtime release identity with equal version precedence");
			}
		}
		if (probe.serviceState === "running") checkContract(probe.service as RuntimeInfo);
		if (probe.serviceState === "unreachable" && !isRemoteServiceStopped(probe))
			throw new Error(
				"Runtime owner may be active but unreachable; verify it before installing or starting another release",
			);
		if (!probe.installed && probe.serviceState !== "running")
			throw new Error("NOT_INSTALLED: Remote runtime is not installed; use Install and connect");
		const releaseId = probe.service?.releaseId ?? probe.installedReleaseId ?? "development";
		if (expectedReleaseId && probe.serviceState !== "running" && releaseId !== expectedReleaseId)
			throw new Error("Installed runtime selection differs from expected release");
		if (probe.serviceState !== "running") options.onPhase?.("starting");
		const started =
			probe.serviceState === "running"
				? (probe.service as RuntimeInfo)
				: await ensureStarted(
						alias,
						options.signal,
						probe.node,
						releaseId,
						expectedReleaseId ? probe : undefined,
						options.expectedArtifact,
					);
		checkContract(started);
		options.onPhase?.("attaching");
		const child = spawn("ssh", sshArguments(alias, remoteCommand("bridge", probe.node, releaseId)), {
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
			signal: options.signal,
		});
		const process = trackSshProcess(child);
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < 16384) stderr += chunk.toString("utf8");
		});
		const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
		const client = RuntimeClient.fromStream(stream, options.onEvent);
		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			client.close();
			process.terminate();
		};
		child.on("error", () => {
			stream.destroy(new Error(stderr.trim() || "SSH bridge closed"));
		});
		let notified = false;
		const ended = () => {
			if (notified) return;
			notified = true;
			close();
			options.onClose();
		};
		stream.once("close", ended);
		child.once("close", () => {
			stream.destroy();
			ended();
		});
		try {
			const attached = await client.attach(options.clientTag ?? randomUUID());
			checkContract(attached.info);
			if (
				expectedReleaseId &&
				(attached.info.releaseId !== expectedReleaseId ||
					`v${attached.info.runtimeVersion}` !== expectedReleaseId)
			)
				throw new Error("Remote runtime version differs from expected release");
			if (
				attached.info.instanceId !== started.instanceId ||
				attached.info.environmentId !== started.environmentId
			)
				throw new Error("Remote runtime changed during connection; reconnect explicitly");
			if (options.signal.aborted) throw new Error("SSH connection cancelled");
			// Initial registry synchronization is required before this controller can submit new work.
			await Promise.all([client.invoke("getLoadedSessions"), client.invoke("getPendingInteractions")]);
			return new SshRuntimeConnection(
				attached.info,
				client,
				close,
				process.closed,
				alias,
				probe.node,
				options.signal,
				releaseId,
			);
		} catch (error) {
			close();
			await process.closed;
			throw error;
		}
	}
	invoke(method: EnvironmentMethod, args: unknown): Promise<unknown> {
		return this.client.invoke(method, args);
	}
	queryReceipt(operation: MutationReference): Promise<MutationReceipt> {
		return this.client.queryReceipt(operation);
	}
	async stopService(): Promise<void> {
		try {
			await this.client.stop();
		} catch {
			/* A closed bridge or stop ACK does not prove owner exit. */
		}
		this.closeBridge();
		try {
			const confirmed = JSON.parse(
				await runSsh(
					sshArguments(
						this.alias,
						`exec ${shellQuote(this.node)} ${releaseEntry(this.releaseId)} wait-stopped`,
					),
					this.signal,
					45_000,
				),
			);
			if (confirmed.stopped !== true) throw new Error("Remote service stop is unconfirmed");
		} finally {
			await this.bridgeClosed;
		}
	}
	disconnect(): Promise<void> {
		this.closeBridge();
		return this.bridgeClosed;
	}
}

import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { isRemoteServiceStopped, type SshPreflight } from "@percho/shared";
import { INSTALL_SCRIPT } from "./install-script";
import { MAINTENANCE_SCRIPT } from "./maintenance-script";
import { sshArguments } from "./ssh-arguments";
import { checkSshRequirements, preflightSsh, runSsh, shellQuote } from "./ssh-preflight";
import { trackSshProcess } from "./ssh-process";

export interface SshRuntimeArtifact {
	releaseId: string;
	arch: string;
	bytes: number;
	sha256: string;
	protocol: number;
}

function identity(value: SshPreflight) {
	return JSON.stringify([
		value.target,
		value.uid,
		value.home,
		value.node,
		value.nodeVersion,
		value.agentDir,
		value.environmentId,
	]);
}

async function maintain(
	probe: SshPreflight,
	metadata: SshRuntimeArtifact,
	signal: AbortSignal,
	select: boolean,
): Promise<boolean> {
	const fresh = await preflightSsh(probe.alias, signal, probe.node);
	checkSshRequirements(fresh);
	if (identity(probe) !== identity(fresh)) throw new Error("Remote identity changed before maintenance");
	const input = {
		metadata,
		identity: {
			uid: probe.uid,
			home: probe.home,
			agentDir: probe.agentDir,
			environmentId: probe.environmentId,
		},
		select,
	};
	const output = await runSsh(
		sshArguments(
			probe.alias,
			`exec ${shellQuote(probe.node)} -e ${shellQuote(MAINTENANCE_SCRIPT)} ${shellQuote(JSON.stringify(input))}`,
		),
		signal,
		120_000,
	);
	return JSON.parse(output).found === true;
}

export function inspectSshRuntimeRelease(
	probe: SshPreflight,
	metadata: SshRuntimeArtifact,
	signal: AbortSignal,
): Promise<boolean> {
	return maintain(probe, metadata, signal, false);
}

export function selectSshRuntime(
	probe: SshPreflight,
	metadata: SshRuntimeArtifact,
	signal: AbortSignal,
): Promise<boolean> {
	return maintain(probe, metadata, signal, true);
}

export async function installSshRuntime(
	probe: SshPreflight,
	archive: string,
	metadata: SshRuntimeArtifact,
	signal: AbortSignal,
	onPhase?: (phase: "uploading" | "installing") => void,
): Promise<void> {
	const fresh = await preflightSsh(probe.alias, signal, probe.node);
	checkSshRequirements(fresh);
	if (identity(probe) !== identity(fresh)) throw new Error("Remote identity changed before installation");
	if (!isRemoteServiceStopped(fresh))
		throw new Error("Explicitly stop the remote service and verify ownership release before installation");
	const child = spawn(
		"ssh",
		sshArguments(
			probe.alias,
			`exec ${shellQuote(probe.node)} -e ${shellQuote(INSTALL_SCRIPT)} ${shellQuote(JSON.stringify({ ...metadata, identity: { uid: probe.uid, home: probe.home, agentDir: probe.agentDir, environmentId: probe.environmentId } }))}`,
		),
		{
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
			signal,
		},
	);
	const process = trackSshProcess(child);
	onPhase?.("uploading");
	let output = "",
		stderr = "";
	let phaseBuffer = "";
	let outputBytes = 0;
	let outputFailure: Error | undefined;
	child.stdout.on("data", (chunk: Buffer) => {
		outputBytes += chunk.length;
		if (outputBytes > 16384) {
			outputFailure ??= new Error("SSH installation response exceeds limit");
			process.terminate();
			return;
		}
		phaseBuffer += chunk.toString();
		let end = phaseBuffer.indexOf("\n");
		while (end >= 0) {
			const line = phaseBuffer.slice(0, end);
			phaseBuffer = phaseBuffer.slice(end + 1);
			if (line === '{"phase":"installing"}') onPhase?.("installing");
			else output = (output + line).slice(0, 16384);
			end = phaseBuffer.indexOf("\n");
		}
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr = (stderr + chunk.toString()).slice(0, 16384);
	});
	const timer = setTimeout(() => process.terminate(), 180_000);
	try {
		const closed = new Promise<void>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", (code) =>
				outputFailure
					? reject(outputFailure)
					: code === 0
						? resolve()
						: reject(
								new Error(stderr.trim() || "SSH installation interrupted; check the target before retrying"),
							),
			);
		});
		const upload = pipeline(createReadStream(archive), child.stdin).catch((error: unknown) => error);
		const [uploadError] = await Promise.all([upload, closed]);
		if (uploadError) throw uploadError;
		const result = JSON.parse(output + phaseBuffer);
		if (result.installed !== true || result.sha256 !== metadata.sha256)
			throw new Error("Remote installation result is unconfirmed");
	} finally {
		clearTimeout(timer);
		process.terminate();
		await process.closed;
	}
}

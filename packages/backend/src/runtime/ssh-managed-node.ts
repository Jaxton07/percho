import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { sshArguments } from "./ssh-arguments";
import {
	assertSshBootstrapTarget,
	type ManagedNodeArtifact,
	managedNodePaths,
	type SshBootstrapHost,
	sshBootstrapIdentityGuard,
	sshManagedNodeVerification,
} from "./ssh-node-host";
import { runSsh, shellQuote } from "./ssh-preflight";
import { trackSshProcess } from "./ssh-process";

const command = (script: string) => `exec sh -c ${shellQuote(script)}`;

/** Only stage and verify the official executable; no archive member can name a destination path. */
export async function stageSshManagedNode(
	host: SshBootstrapHost,
	artifact: ManagedNodeArtifact,
	archive: string,
	signal: AbortSignal,
	onPhase?: (phase: "uploading" | "installing") => void,
): Promise<{ node: string; publish(signal: AbortSignal): Promise<string>; dispose(): Promise<void> }> {
	if (host.root !== `${host.home}/.percho`)
		throw new Error("Percho root must not be a symlink to install Node");
	const { store, slot, node } = managedNodePaths(host, artifact);
	const stage = `${store}/.node-stage-${randomUUID()}`;
	const member = `node-v${artifact.version}-linux-${artifact.arch}/bin/node`;
	const prelude = `set -eu
umask 077
${sshBootstrapIdentityGuard(host)}
root=${shellQuote(host.root)}
store=${shellQuote(store)}
stage=${shellQuote(stage)}
slot=${shellQuote(slot)}
node_fail() { printf 'Percho-managed Node: %s\\n' "$1" >&2; exit 65; }
node_private_dir() {
  [ ! -L "$1" ] && [ -d "$1" ] && [ "$(stat -c '%u:%a' -- "$1")" = '${host.uid}:700' ]
}
node_create_dir() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then mkdir -m 700 -- "$1" || node_private_dir "$1" || node_fail 'could not create the private installation directory'; fi
  node_private_dir "$1" || node_fail 'installation directory is not private'
}
node_dirs() { node_private_dir "$root" && node_private_dir "$store"; }
node_stage_ok() { node_dirs && node_private_dir "$stage"; }
node_cleanup() {
  node_stage_ok || return 0
  rm -f -- "$stage/archive" "$stage/node"
  rmdir -- "$stage"
}
node_staged_verified() {
  [ ! -L "$stage/node" ] && [ -f "$stage/node" ] &&
    [ "$(stat -c '%u:%a' -- "$stage/node")" = '${host.uid}:500' ] &&
    sum=$(sha256sum < "$stage/node") && [ "\${sum%% *}" = '${artifact.executableSha256}' ]
}
`;
	const dispose = async () => {
		const cleanup = AbortSignal.timeout(6000);
		try {
			await assertSshBootstrapTarget(host, cleanup);
			await runSsh(sshArguments(host.alias, command(`${prelude}\nnode_cleanup`)), cleanup);
		} catch {
			// The private, unique staging directory is never reused on cancellation or lost transport.
		}
	};
	await assertSshBootstrapTarget(host, signal);
	try {
		await upload(
			host.alias,
			archive,
			`${prelude}
node_create_dir "$root"
node_create_dir "$store"
mkdir -m 700 -- "$stage" || node_fail 'could not create the private staging directory'
trap 'node_cleanup' EXIT
head -c ${artifact.bytes + 1} > "$stage/archive" || node_fail 'could not store the upload; check disk space and permissions'
[ "$(stat -c '%s' -- "$stage/archive")" = '${artifact.bytes}' ] || node_fail 'archive size mismatch'
archive_digest=$(sha256sum < "$stage/archive")
[ "\${archive_digest%% *}" = '${artifact.sha256}' ] || node_fail 'archive SHA256 mismatch'
printf 'installing\\n'
tar -xOzf "$stage/archive" -- ${shellQuote(member)} > "$stage/node" || node_fail 'could not extract the Node executable'
chmod 500 -- "$stage/node"
node_staged_verified || node_fail 'executable SHA256 or permissions mismatch'
version=$("$stage/node" --version) || node_fail 'could not start Node on this host; check the error above for system libraries or permission requirements'
[ "$version" = 'v${artifact.version}' ] || node_fail 'executable version mismatch'
rm -- "$stage/archive"
printf 'staged\\n'
trap - EXIT`,
			signal,
			onPhase,
		);
	} catch (error) {
		await dispose();
		throw error;
	}
	return {
		node: `${stage}/node`,
		dispose,
		publish: async (signal) => {
			await assertSshBootstrapTarget(host, signal);
			const response = await runSsh(
				sshArguments(
					host.alias,
					command(`${prelude}
${sshManagedNodeVerification(host, artifact)}
node_stage_ok && node_staged_verified || node_fail 'staged executable is missing or changed'
exec 9< "$store"
flock -w 10 9 || node_fail 'installation lock is busy'
${sshBootstrapIdentityGuard(host)}
node_stage_ok || node_fail 'staging directory changed'
node_create_dir "$slot"
if [ -e "$slot/node" ] || [ -L "$slot/node" ]; then
  valid_managed_node "$slot/node" || node_fail 'existing installation is invalid; it was not overwritten'
else
  node_staged_verified || node_fail 'staged executable changed'
  ln -T -- "$stage/node" "$slot/node" || node_fail 'could not atomically publish the Node executable'
fi
printf 'published\\n'`),
				),
				signal,
			);
			if (response.trim() !== "published") throw new Error("Percho-managed Node publish was not confirmed");
			return node;
		},
	};
}

async function upload(
	alias: string,
	archive: string,
	script: string,
	signal: AbortSignal,
	onPhase?: (phase: "uploading" | "installing") => void,
): Promise<void> {
	signal.throwIfAborted();
	const child = spawn("ssh", sshArguments(alias, command(script)), {
		windowsHide: true,
		stdio: ["pipe", "pipe", "pipe"],
		signal,
	});
	const process = trackSshProcess(child);
	let failure: Error | undefined;
	let stdout = "";
	let outputLength = 0;
	let stderr = "";
	let staged = false;
	let code: number | null = null;
	child.once("error", (error) => {
		failure ??= error;
	});
	child.once("close", (value) => {
		code = value;
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr = (stderr + chunk).slice(0, 16384);
	});
	child.stdout.on("data", (chunk: Buffer) => {
		outputLength += chunk.length;
		if (outputLength > 4096) {
			failure ??= new Error("Percho-managed Node response exceeds limit");
			process.terminate();
			return;
		}
		stdout += chunk.toString("utf8");
		for (let end = stdout.indexOf("\n"); end !== -1; end = stdout.indexOf("\n")) {
			const frame = stdout.slice(0, end);
			stdout = stdout.slice(end + 1);
			if (frame === "installing") onPhase?.("installing");
			else if (frame === "staged") staged = true;
		}
	});
	const timer = setTimeout(() => {
		failure ??= new Error("Percho-managed Node upload timed out");
		process.terminate();
	}, 180_000);
	try {
		onPhase?.("uploading");
		const sending = pipeline(createReadStream(archive), child.stdin, { signal }).catch(
			(error: unknown) => error,
		);
		const [streamError] = await Promise.all([sending, process.closed]);
		signal.throwIfAborted();
		if (failure) throw failure;
		if (code !== 0 || !staged)
			throw new Error(stderr.trim() || "Percho-managed Node upload or verification was not confirmed");
		if (streamError) throw streamError;
	} finally {
		clearTimeout(timer);
		process.terminate();
		await process.closed;
	}
}

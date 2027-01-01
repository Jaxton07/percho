import { createHash } from "node:crypto";
import { isSupportedRuntimeNode, type SshPreflight } from "@percho/shared";
import { sshArguments } from "./ssh-arguments";
import { resolveSshTarget, runSsh, shellQuote } from "./ssh-preflight";

export interface SshBootstrapHost {
	alias: string;
	target: SshPreflight["target"];
	uid: number;
	home: string;
	root: string;
	agentDir: string;
	agentDataExists: boolean;
	environmentId?: string;
	identitySha256?: string;
	arch: "x64" | "arm64";
	glibc: string;
}
export interface ManagedNodeArtifact {
	version: string;
	arch: "x64" | "arm64";
	bytes: number;
	sha256: string;
	executableSha256: string;
}

const posixCommand = (script: string) => `exec sh -c ${shellQuote(script)}`;
const hostProbe = `set -eu
for c in sh tar sha256sum flock setsid getconf uname id realpath base64 head wc stat tr cut mkdir rm rmdir chmod ln; do command -v "$c" >/dev/null 2>&1 || { echo "REQUIREMENTS: Missing command: $c" >&2; exit 1; }; done
[ "$(uname -s)" = Linux ] || { echo 'REQUIREMENTS: Linux required' >&2; exit 1; }
arch=$(uname -m); case "$arch" in x86_64) arch=x64;; aarch64) arch=arm64;; *) echo 'REQUIREMENTS: Unsupported architecture' >&2; exit 1;; esac
glibc=$(LC_ALL=C getconf GNU_LIBC_VERSION) || { echo 'REQUIREMENTS: glibc required' >&2; exit 1; }
case "$glibc" in 'glibc '*) ;; *) echo 'REQUIREMENTS: glibc required' >&2; exit 1;; esac
home=$(realpath -e -- "$HOME"); root=$(realpath -m -- "$home/.percho"); agent=$(realpath -m -- "$root/agent")
printf '%s\\n' "$(id -u)" "$arch" "$glibc"
printf '%s' "$home" | base64 | tr -d '\\n'; echo
printf '%s' "$root" | base64 | tr -d '\\n'; echo
printf '%s' "$agent" | base64 | tr -d '\\n'; echo
if [ -e "$root/agent" ] || [ -L "$root/agent" ]; then
 [ -d "$agent" ] && [ -f "$agent/environment.json" ] && [ -r "$agent/environment.json" ] || { echo 'Remote identity changed: agent identity unavailable' >&2; exit 1; }
 size=$(wc -c < "$agent/environment.json"); [ "$size" -le 65536 ] || { echo 'Remote identity changed: identity too large' >&2; exit 1; }
 echo present; head -c 65537 -- "$agent/environment.json" | base64 | tr -d '\\n'; echo
else echo absent; echo; fi`;

export async function probeSshBootstrapHost(alias: string, signal: AbortSignal): Promise<SshBootstrapHost> {
	const target = await resolveSshTarget(alias, signal);
	const lines = (await runSsh(sshArguments(alias, posixCommand(hostProbe)), signal)).trimEnd().split("\n");
	const [uidText, arch, glibc, home64, root64, agent64, presence, identity64 = ""] = lines;
	const uid = Number(uidText);
	const decode = (value: string | undefined) => Buffer.from(value ?? "", "base64").toString("utf8");
	const home = decode(home64),
		root = decode(root64),
		agentDir = decode(agent64);
	const match = /^glibc (\d+)\.(\d+)(?:\D.*)?$/.exec(glibc ?? "");
	if (!match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 35))
		throw new Error("REQUIREMENTS: Requires glibc 2.35 or newer");
	if (
		!Number.isSafeInteger(uid) ||
		uid < 0 ||
		(arch !== "x64" && arch !== "arm64") ||
		!home.startsWith("/") ||
		!root.startsWith("/") ||
		!agentDir.startsWith("/") ||
		(presence !== "present" && presence !== "absent")
	)
		throw new Error("Invalid remote host probe response");
	let environmentId: string | undefined, identitySha256: string | undefined;
	if (presence === "present") {
		const bytes = Buffer.from(identity64, "base64");
		if (bytes.length > 65536) throw new Error("Remote identity changed: identity too large");
		try {
			const value = JSON.parse(bytes.toString("utf8"));
			if (typeof value?.environmentId !== "string" || !value.environmentId)
				throw new Error("Missing environment ID");
			environmentId = value.environmentId;
		} catch (error) {
			throw new Error("Remote identity changed: agent identity unavailable", { cause: error });
		}
		identitySha256 = createHash("sha256").update(bytes).digest("hex");
	}
	return {
		alias,
		target,
		uid,
		home,
		root,
		agentDir,
		agentDataExists: presence === "present",
		environmentId,
		identitySha256,
		arch,
		glibc: glibc?.slice("glibc ".length) ?? "",
	};
}

export async function assertSshBootstrapTarget(host: SshBootstrapHost, signal: AbortSignal): Promise<void> {
	const target = await resolveSshTarget(host.alias, signal);
	if (
		target.hostname !== host.target.hostname ||
		target.user !== host.target.user ||
		target.port !== host.target.port
	)
		throw new Error("Remote identity changed: SSH target changed");
}

/** Runs inline without consuming stdin, including when the private root has not yet been created. */
export function sshBootstrapIdentityGuard(host: SshBootstrapHost): string {
	const q = shellQuote;
	const identity = host.agentDataExists
		? `[ -d ${q(host.agentDir)} ] && [ -f ${q(`${host.agentDir}/environment.json`)} ] && [ "$(wc -c < ${q(`${host.agentDir}/environment.json`)})" -le 65536 ] && [ "$(sha256sum < ${q(`${host.agentDir}/environment.json`)} | cut -d ' ' -f 1)" = ${q(host.identitySha256 ?? "invalid")} ]`
		: `[ ! -e ${q(`${host.root}/agent`)} ] && [ ! -L ${q(`${host.root}/agent`)} ]`;
	return `if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != ${q(host.arch === "x64" ? "x86_64" : "aarch64")} ] || [ "$(LC_ALL=C getconf GNU_LIBC_VERSION)" != ${q(`glibc ${host.glibc}`)} ]; then echo 'REQUIREMENTS: Remote platform changed; detect the target again' >&2; exit 1; fi
if [ "$(id -u)" != ${q(String(host.uid))} ] || [ "$(realpath -e -- "$HOME")" != ${q(host.home)} ] || [ "$(realpath -m -- "$HOME/.percho")" != ${q(host.root)} ] || [ "$(realpath -m -- ${q(`${host.root}/agent`)})" != ${q(host.agentDir)} ] || ! ( ${identity} ); then echo 'Remote identity changed' >&2; exit 1; fi`;
}

export function managedNodePaths(host: SshBootstrapHost, artifact: ManagedNodeArtifact) {
	if (
		artifact.arch !== host.arch ||
		!/^24\.\d+\.\d+$/.test(artifact.version) ||
		!Number.isSafeInteger(artifact.bytes) ||
		artifact.bytes < 1 ||
		artifact.bytes > 256 * 1024 * 1024 ||
		!/^[a-f0-9]{64}$/.test(artifact.sha256) ||
		!/^[a-f0-9]{64}$/.test(artifact.executableSha256)
	)
		throw new Error("Invalid Percho-managed Node artifact");
	const store = `${host.root}/node-runtimes`;
	const slot = `${store}/${artifact.version}-${artifact.arch}-${artifact.executableSha256}`;
	return { store, slot, node: `${slot}/node` };
}

/** Defines valid_managed_node PATH; it emits no output and never executes unsafe candidates. */
export function sshManagedNodeVerification(host: SshBootstrapHost, artifact: ManagedNodeArtifact): string {
	const { store, slot, node } = managedNodePaths(host, artifact);
	return `valid_managed_node() (
 p=$1
 [ ! -L ${shellQuote(`${host.home}/.percho`)} ] || exit 1
 [ "$p" = ${shellQuote(node)} ] || exit 1
 for d in ${shellQuote(host.root)} ${shellQuote(store)} ${shellQuote(slot)}; do
  [ ! -L "$d" ] && [ -d "$d" ] || exit 1
  [ "$(stat -c %u -- "$d")" = ${shellQuote(String(host.uid))} ] || exit 1
  mode=$(stat -c %a -- "$d") || exit 1
  [ $((0$mode & 077)) -eq 0 ] || exit 1
 done
 [ ! -L "$p" ] && [ -f "$p" ] && [ -x "$p" ] || exit 1
 [ "$(stat -c %u -- "$p")" = ${shellQuote(String(host.uid))} ] || exit 1
 mode=$(stat -c %a -- "$p") || exit 1
 [ $((0$mode & 022)) -eq 0 ] || exit 1
 [ "$(sha256sum < "$p" | cut -d ' ' -f 1)" = ${shellQuote(artifact.executableSha256)} ] || exit 1
 [ "$("$p" --version 2>/dev/null)" = ${shellQuote(`v${artifact.version}`)} ] || exit 1
)`;
}

export async function resolveSshNode(
	host: SshBootstrapHost,
	signal: AbortSignal,
	artifact?: ManagedNodeArtifact,
): Promise<string | undefined> {
	await assertSshBootstrapTarget(host, signal);
	const output = await runSsh(
		sshArguments(
			host.alias,
			posixCommand(`${sshBootstrapIdentityGuard(host)}
nodepath=$(command -v node || :)
if [ -n "$nodepath" ]; then
 nodepath=$(realpath -e -- "$nodepath") || nodepath=
 if [ -n "$nodepath" ] && "$nodepath" -e 'process.stdout.write(JSON.stringify([process.versions.node,process.platform,process.arch]))' 2>/dev/null; then printf '\\n%s\\n' "$nodepath"; else echo unavailable; fi
else echo unavailable; fi`),
		),
		signal,
	);
	const lines = output.trim().split("\n");
	if (lines[0] && lines[0] !== "unavailable") {
		const [version, platform, arch] = JSON.parse(lines[0]);
		if (
			platform === "linux" &&
			arch === host.arch &&
			isSupportedRuntimeNode(version) &&
			lines[1]?.startsWith("/")
		)
			return lines[1];
	}
	if (!artifact || artifact.arch !== host.arch) return undefined;
	const { node: path } = managedNodePaths(host, artifact);
	const result = await runSsh(
		sshArguments(
			host.alias,
			posixCommand(`${sshBootstrapIdentityGuard(host)}
${sshManagedNodeVerification(host, artifact)}
if valid_managed_node ${shellQuote(path)}; then echo yes; else echo no; fi`),
		),
		signal,
	);
	return result.trim() === "yes" ? path : undefined;
}

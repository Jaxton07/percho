import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const fixture = (name) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const exec = promisify(execFile);
const precondition = "Fixture precondition not met";

async function openInput(token) {
	// ChildProcess destroys child.stdin on the wrapper's native exit even when
	// a descendant still holds the other end. Own the peer independently so
	// the post-exit request really exercises the fixture's inherited stdio.
	const path = `\\\\.\\pipe\\percho-preflight-${token}`;
	const server = createServer({ pauseOnConnect: true });
	const signal = AbortSignal.timeout(5000);
	let reader, writer;
	try {
		await once(server.listen(path), "listening", { signal });
		const incoming = once(server, "connection", { signal }).then(([socket]) => {
			writer = socket;
			writer.on("error", () => {}); // A peer closing is tested by the bounded handshake.
		});
		reader = createConnection(path);
		reader.on("error", () => {});
		await Promise.all([incoming, once(reader, "connect", { signal })]);
		return { reader, writer };
	} catch (error) {
		reader?.destroy();
		writer?.destroy();
		throw error;
	} finally {
		server.close();
	}
}

async function handshake(writer, stdout) {
	const id = randomUUID();
	const lines = createInterface({ input: stdout });
	try {
		const signal = AbortSignal.timeout(5000);
		const response = once(lines, "line", { signal });
		// Issue a fresh request only after native exit, not just before the wrapper's release.
		const sent = new Promise((resolve, reject) => {
			writer.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "initialize" })}\n`, (error) => {
				if (error) reject(error);
				else resolve();
			});
		});
		const [[line]] = await Promise.all([response, sent]);
		const reply = JSON.parse(line);
		assert.equal(reply.id, id);
		assert.equal(reply.jsonrpc, "2.0");
		assert.equal(reply.result.serverInfo.name, "fake-mcp");
	} catch (error) {
		throw new Error(`${precondition}: no MCP handshake over inherited stdio after wrapper exit`, {
			cause: error,
		});
	} finally {
		lines.close();
	}
}

export async function pipe(root, fault) {
	const token = randomUUID();
	const shell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
	const identities = {};
	const result = { handshake: "not-observed", cleanup: { errors: [] } };
	let child, input;

	async function inspect(role, pid, stop = false) {
		assert.ok(Number.isSafeInteger(pid) && pid > 0, `Invalid ${role} fixture PID`);
		const { stdout } = await exec(
			shell,
			[
				"-NoLogo",
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				fixture("packaged-mcp-identity.ps1"),
				"-TargetPid",
				String(pid),
				"-Token",
				token,
				"-Role",
				role,
				...(identities[role] ? ["-ExpectedStartedAt", identities[role].startedAt] : []),
				...(stop ? ["-Stop"] : []),
			],
			{
				windowsHide: true,
				timeout: 60000,
				maxBuffer: 65536,
				env: {
					SystemRoot: process.env.SystemRoot,
					PATH: process.env.PATH,
					TEMP: root,
					TMP: root,
					USERPROFILE: root,
				},
			},
		).catch((error) => {
			const action = stop ? "termination" : "identity check";
			const reason = error.killed ? "timed out" : "failed";
			throw new Error(`Windows ${role} ${action} ${reason}`, { cause: error });
		});
		const status = JSON.parse(stdout);
		assert.ok(
			["owned", "foreign", "missing", "reused"].includes(status.state),
			"Invalid OS process observation",
		);
		return status;
	}

	async function leafPid(tags, waitMs = 10000) {
		const deadline = performance.now() + waitMs;
		for (;;) {
			for (const tag of tags) {
				try {
					return Number(await readFile(join(root, `${tag}-${token}.pid`), "utf8"));
				} catch (error) {
					if (error.code !== "ENOENT") throw error;
				}
			}
			if (performance.now() >= deadline) throw new Error("leaf PID was not recorded");
			await delay(50);
		}
	}

	async function cleanup(role, pid) {
		let status = await inspect(role, pid);
		if (status.state === "owned") {
			identities[role] ??= status;
			await inspect(role, pid, true);
			status = await inspect(role, pid);
		}
		assert.ok(
			["missing", "reused"].includes(status.state),
			`Cannot confirm ${role} absence (${status.state})`,
		);
		return status.state;
	}

	try {
		input = await openInput(token);
		child = spawn(
			process.execPath,
			[fixture("packaged-mcp-wrapper.mjs"), "wrapper", root, token, ...(fault ? [fault] : [])],
			{
				cwd: root,
				stdio: [input.reader, "pipe", "ignore"],
				windowsHide: true,
			},
		);
		const exit = once(child, "exit");
		// Handle spawn failure immediately even while waiting for identity evidence.
		void exit.catch(() => {});
		input.reader.destroy();
		assert.ok(child.pid, "wrapper did not launch");
		const wrapper = await inspect("wrapper", child.pid);
		assert.equal(wrapper.state, "owned", "wrapper is not live and owned");
		identities.wrapper = result.wrapper = wrapper;
		const leaf = await inspect("leaf", await leafPid(["leaf"]));
		assert.equal(leaf.state, "owned", "leaf is not live and owned");
		identities.leaf = result.leaf = leaf;
		assert.equal(wrapper.parentPid, process.pid, "unexpected wrapper parent");
		assert.notEqual(leaf.pid, wrapper.pid, "wrapper and leaf are not different processes");
		assert.equal(leaf.parentPid, wrapper.pid, "unexpected leaf parent");
		const [exited] = await Promise.all([
			Promise.race([exit, delay(8000, null, { ref: false })]),
			writeFile(join(root, `release-${token}`), "exit wrapper only", { flag: "wx" }),
		]);
		const [exitCode, signal] = exited ?? [];
		result.wrapperExitCode = exitCode;
		assert.equal(exitCode, 0, `wrapper did not exit normally (${exitCode ?? signal ?? "timeout"})`);
		result.leafAfterWrapperExit = (await inspect("leaf", leaf.pid)).state;
		assert.equal(result.leafAfterWrapperExit, "owned", "original leaf did not survive wrapper exit");
		await handshake(input.writer, child.stdout);
		result.handshake = "observed";
	} catch (error) {
		result.failure = error.message.startsWith(precondition)
			? error.message
			: `${precondition}: ${error.message}`;
	} finally {
		if (child?.pid) {
			// Stop the wrapper first on startup failures so it cannot launch a new
			// child while cleanup is checking the leaf's recorded identity.
			for (const role of ["wrapper", "leaf"]) {
				try {
					const pid =
						role === "wrapper"
							? child.pid
							: (identities.leaf?.pid ?? (await leafPid(["leaf", "leaf-launch"], 2000)));
					result.cleanup[role] = await cleanup(role, pid);
				} catch (error) {
					result.cleanup[role] = "unknown";
					result.cleanup.errors.push(`${role}: ${error.message}`);
				}
			}
		}
		input?.reader.destroy();
		input?.writer.destroy();
		child?.stdout?.destroy();
		child?.unref();
	}
	return result;
}

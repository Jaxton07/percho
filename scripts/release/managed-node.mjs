import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import pin from "../../packages/desktop/src/main/managed-node-pin.json" with { type: "json" };

async function digest(stream) {
	const hash = createHash("sha256");
	for await (const chunk of stream) hash.update(chunk);
	return hash.digest("hex");
}

export async function verifyManagedNodeArchive(path, item) {
	if ((await stat(path)).size !== item.bytes) throw new Error(`Managed Node ${item.arch} size mismatch`);
	if ((await digest(createReadStream(path))) !== item.sha256)
		throw new Error(`Managed Node ${item.arch} SHA256 mismatch`);
	const member = `node-v${item.version}-linux-${item.arch}/bin/node`;
	const tar = spawn("tar", ["-xOzf", path, member], { stdio: ["ignore", "pipe", "inherit"] });
	const exited = new Promise((resolve, reject) => {
		tar.on("error", reject);
		tar.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar failed (${code})`))));
	});
	const [actual] = await Promise.all([digest(tar.stdout), exited]);
	if (actual !== item.executableSha256)
		throw new Error(`Managed Node ${item.arch} executable SHA256 mismatch`);
}

function download(destination, asset, maxBytes) {
	return new Promise((resolve, reject) => {
		const curl = spawn(
			"curl",
			[
				"--fail",
				"--location",
				"--proto",
				"=https",
				"--proto-redir",
				"=https",
				"--max-time",
				"180",
				"--max-filesize",
				String(maxBytes),
				"--silent",
				"--show-error",
				"--output",
				destination,
				`https://nodejs.org/dist/v${pin.version}/${asset}`,
			],
			{ stdio: "inherit" },
		);
		curl.on("error", reject);
		curl.on("close", (code) =>
			code === 0 ? resolve() : reject(new Error(`Node ${asset} download failed (${code})`)),
		);
	});
}

export async function verifyManagedNodeDistribution(input) {
	const parent = resolve(".local/tmp/ssh-managed-node/distribution");
	await mkdir(parent, { recursive: true });
	const temp = input ? undefined : await mkdtemp(join(parent, "release-"));
	const directory = input ?? temp;
	try {
		// Its immutable digest was pinned from the upstream release-key signature at pin review.
		const checksumsPath = join(directory, "SHASUMS256.txt");
		if (!input) await download(checksumsPath, "SHASUMS256.txt", 32 * 1024);
		if ((await digest(createReadStream(checksumsPath))) !== pin.checksumsSha256)
			throw new Error("Managed Node official signed checksum list differs from the verified pin");
		const checksums = new Set((await readFile(checksumsPath, "utf8")).split("\n"));
		for (const arch of ["x64", "arm64"]) {
			const asset = `node-v${pin.version}-linux-${arch}.tar.gz`;
			const artifact = { arch, version: pin.version, ...pin.artifacts[arch] };
			if (!checksums.has(`${artifact.sha256}  ${asset}`))
				throw new Error(`Managed Node ${arch} pin differs from the signed checksum list`);
			const path = join(directory, asset);
			if (!input) await download(path, asset, artifact.bytes);
			await verifyManagedNodeArchive(path, artifact);
			console.log(`Verified ${asset} and bin/node`);
		}
	} finally {
		if (temp) await rm(temp, { recursive: true, force: true });
	}
}

import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

export function pathKey(path: string): string {
	// Match the SDK's resource de-duplication: realpath, with case folding only on Windows.
	return process.platform === "win32" ? path.toLowerCase() : path;
}

export function skillIdentity(path: string): string | undefined {
	try {
		const real = realpathSync(path);
		return statSync(real).isFile() ? pathKey(real) : undefined;
	} catch {
		return undefined;
	}
}

export function skillIdForIdentity(identity: string): string {
	return createHash("sha256").update(identity).digest("hex");
}

export function skillResourceId(path: string): string {
	return skillIdForIdentity(skillIdentity(path) ?? pathKey(resolve(path)));
}

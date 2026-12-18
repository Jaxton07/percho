import { mkdir } from "node:fs/promises";
import { join } from "node:path";

/** No inherited credentials, user config, or user-level temporary directories. */
export async function privateEnvironment(directory) {
	for (const name of ["home", "tmp", "config", "cache", "data"])
		await mkdir(join(directory, name), { mode: 0o700 });
	return {
		...Object.fromEntries(
			["PATH", "LANG", "LC_ALL", "LC_CTYPE"]
				.filter((key) => process.env[key])
				.map((key) => [key, process.env[key]]),
		),
		HOME: join(directory, "home"),
		TMPDIR: join(directory, "tmp"),
		TMP: join(directory, "tmp"),
		TEMP: join(directory, "tmp"),
		XDG_CONFIG_HOME: join(directory, "config"),
		XDG_CACHE_HOME: join(directory, "cache"),
		XDG_DATA_HOME: join(directory, "data"),
	};
}

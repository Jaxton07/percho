import { join } from "node:path";
import { loadConfigFromFile } from "electron-vite";
import { createServer } from "vite";
import { availablePort } from "./ports.mjs";

const [repo, directory] = process.argv.slice(2);
const resolved = await loadConfigFromFile(
	{ command: "serve", mode: "development" },
	join(repo, "packages/desktop/electron.vite.config.ts"),
	directory,
);
if (!resolved.config?.renderer) throw new Error("No development renderer configuration");
const server = await createServer({
	...resolved.config.renderer,
	root: join(repo, "packages/desktop/src/renderer"),
	configFile: false,
	mode: "development",
	envDir: join(directory, "config"),
	cacheDir: join(directory, "cache/vite"),
	server: { host: "127.0.0.1", port: await availablePort(), strictPort: true, open: false },
});
await server.listen();
const address = server.httpServer.address();
process.send({ port: address.port });
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, async () => {
		await server.close();
		process.exit(0);
	});

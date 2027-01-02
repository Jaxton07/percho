import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: { alias: { "@icons": fileURLToPath(new URL("./src/icons/index.ts", import.meta.url)) } },
	esbuild: { jsx: "automatic" },
	test: {
		setupFiles: ["./vitest.setup.ts"],
		// 客户端回归测试需拦截 markstream 动态加载的浏览器编辑器。
		server: { deps: { inline: [/markstream-react/] } },
	},
});

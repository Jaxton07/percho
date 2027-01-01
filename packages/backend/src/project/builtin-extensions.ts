import type {
	ExtensionFactory,
	InlineExtension,
	McpExtensionOptions,
	McpRuntimeSnapshot,
} from "@earendil-works/pi-coding-agent";
import {
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { BuiltinCapabilityInfo } from "@percho/shared";
import { readCodemodeConfig } from "../settings/codemode";

type BuiltinDeps = {
	openUrl?: (url: string) => void;
	agentDir?: string;
	mcpObserver?: () => (snapshot: McpRuntimeSnapshot) => void;
	mcpConnectionHost?: McpExtensionOptions["connectionHost"];
};

const builtins: { info: BuiltinCapabilityInfo; create?: (deps: BuiltinDeps) => ExtensionFactory }[] = [
	{
		info: {
			id: "codemode",
			name: "Codemode",
			description: "Run code using available tools.",
			available: true,
		},
		create: (deps) =>
			createCodemodeExtension({
				mode: readCodemodeConfig(deps.agentDir ?? getAgentDir()).only ? "only" : "on",
			}),
	},
	{
		info: { id: "tool-search", name: "Tool search", description: "Find available tools.", available: true },
		create: () => createToolSearchExtension(),
	},
	{
		info: { id: "mcp", name: "MCP", description: "Connect to MCP servers.", available: true },
		create: (deps) => (pi) =>
			createMcpExtension({
				openUrl: deps.openUrl,
				onStatus: deps.mcpObserver?.(),
				connectionHost: deps.mcpConnectionHost,
			})(pi),
	},
	{
		info: {
			id: "llama.cpp",
			name: "llama.cpp",
			description: "Local llama.cpp integration.",
			available: false,
			reason: "The current SDK does not export the llama.cpp extension factory.",
		},
	},
];

/** Static metadata only: listing capabilities does not instantiate extension factories. */
export function builtinCapabilities(): BuiltinCapabilityInfo[] {
	return builtins.map(({ info }) => ({ ...info }));
}

/** SDK builtins are replaceable by extensions with the same name. */
export function builtinExtensions(deps: BuiltinDeps): InlineExtension[] {
	return builtins.flatMap(({ info, create }) =>
		create ? [{ name: info.id, factory: create(deps), builtin: true, replaceable: true }] : [],
	);
}

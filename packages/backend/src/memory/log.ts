import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import type { MemoryLogEntry } from "@percho/shared";
import { redact } from "./evidence";

export async function memoryLog(agent: string, id: string): Promise<MemoryLogEntry[]> {
	const dir = join(agent, "memory-state", "sessions");
	const file = (await readdir(dir)).find((name) => name.endsWith(`_${id}.jsonl`));
	if (!file) return [];
	const result: MemoryLogEntry[] = [];
	const entries = parseSessionEntries(await readFile(join(dir, file), "utf8"));
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const m = entry.message;
		if (m.role !== "assistant" && m.role !== "user" && m.role !== "toolResult") continue;
		const text =
			typeof m.content === "string"
				? m.content
				: m.content
						.flatMap((c) =>
							c.type === "text"
								? [c.text]
								: c.type === "toolCall"
									? [`${c.name} ${JSON.stringify(c.arguments)}`]
									: [],
						)
						.join("\n");
		if (text) result.push({ role: m.role === "toolResult" ? "tool" : m.role, text: redact(text) });
	}
	return result;
}

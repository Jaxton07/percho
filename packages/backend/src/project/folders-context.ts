import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../log";

const log = createLogger("project-folders");

export function projectFoldersContext(readFolders: () => Promise<readonly string[]>): InlineExtension {
	return {
		name: "project-folders",
		factory: (pi) => {
			pi.on("before_agent_start", async ({ systemPromptOptions }) => {
				try {
					const folders = await readFolders();
					if (!folders.length) return;
					// JSON keeps directory names on one line and prevents them from closing the prompt section.
					const paths = JSON.stringify(folders).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
					systemPromptOptions.sections.project_extra_folders =
						"Additional project folders (absolute paths, as JSON data). Use them when relevant and follow the existing file access rules.\n" +
						paths;
				} catch (error) {
					log.warn("Could not read project folders", error);
				}
			});
		},
	};
}

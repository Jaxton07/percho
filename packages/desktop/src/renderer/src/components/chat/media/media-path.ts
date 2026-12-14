import { environmentEntityRef } from "@percho/shared";
import { remoteFilePath } from "../../../lib/remote-file-path";
export function mediaPath(href: string, cwd: string | null) {
	const base = cwd ? environmentEntityRef(cwd).id : "/";
	try {
		const path = href.startsWith("file:") ? href : decodeURIComponent(href);
		const windows = /^[a-z]:[\\/]/i.test(base);
		return remoteFilePath(
			windows ? path.replaceAll("\\", "/") : path,
			windows ? `/${base.replaceAll("\\", "/")}` : base,
			true,
		);
	} catch {
		return href;
	}
}

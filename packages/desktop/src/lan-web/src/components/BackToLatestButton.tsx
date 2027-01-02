import { ArrowUpIcon } from "@icons";
import { chatCopy } from "./chat-copy";

export function BackToLatestButton({ onClick }: { onClick: () => void }) {
	return (
		<button type="button" className="lan-chat-latest" aria-label={chatCopy.latest} onClick={onClick}>
			<ArrowUpIcon size={18} />
		</button>
	);
}

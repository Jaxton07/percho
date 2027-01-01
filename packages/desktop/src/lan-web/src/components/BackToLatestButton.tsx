import { chatCopy } from "./chat-copy";
import { ArrowUpIcon } from "./icons";

export function BackToLatestButton({ onClick }: { onClick: () => void }) {
	return (
		<button type="button" className="lan-chat-latest" aria-label={chatCopy.latest} onClick={onClick}>
			<ArrowUpIcon size={18} />
		</button>
	);
}

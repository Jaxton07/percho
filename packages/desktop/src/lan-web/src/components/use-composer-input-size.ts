import { useCallback, useLayoutEffect, useRef } from "react";

function resizeInput(node: HTMLTextAreaElement) {
	node.style.height = "auto";
	// CSS owns the maximum; scrollHeight includes the vertical padding.
	node.style.height = `${node.scrollHeight}px`;
}

export function useComposerInputSize() {
	const input = useRef<HTMLTextAreaElement | null>(null);
	useLayoutEffect(() => {
		if (input.current) resizeInput(input.current);
	});
	return useCallback((node: HTMLTextAreaElement | null) => {
		input.current = node;
		if (!node) return;
		let width = node.getBoundingClientRect().width;
		const observer = new ResizeObserver(() => {
			const next = node.getBoundingClientRect().width;
			if (next === width) return;
			width = next;
			resizeInput(node);
		});
		observer.observe(node, { box: "border-box" });
		return () => {
			observer.disconnect();
			input.current = null;
		};
	}, []);
}

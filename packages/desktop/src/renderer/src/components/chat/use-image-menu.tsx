import type { DisplayImage } from "@percho/shared";
import { type MouseEvent, useState } from "react";
import { useT } from "../../i18n";
import { CopyIcon } from "../icons";
import { ContextMenu } from "../ui/ContextMenu";
import { imageReader } from "./history-image/image-reader";

async function original(source: string | DisplayImage) {
	if (typeof source === "string") {
		const response = await fetch(source);
		if (!response.ok) throw Error("Image unavailable");
		return response.blob();
	}
	const image = await imageReader.read(source);
	return new Blob([Uint8Array.from(atob(image.data), (char) => char.charCodeAt(0))], {
		type: image.mimeType,
	});
}

async function png(source: string | DisplayImage) {
	const blob = await original(source);
	if (blob.type === "image/png") return blob;
	const bitmap = await createImageBitmap(blob);
	try {
		const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw Error("Canvas unavailable");
		ctx.drawImage(bitmap, 0, 0);
		return await canvas.convertToBlob({ type: "image/png" });
	} finally {
		bitmap.close();
	}
}

export function useImageMenu(source: string | DisplayImage | null | undefined) {
	const t = useT();
	const [menu, setMenu] = useState<{
		left: number;
		top: number;
		root: HTMLElement;
		source: string | DisplayImage;
		failed?: boolean;
	} | null>(null);
	function onContextMenu(event: MouseEvent<HTMLElement>) {
		if (!source) return;
		event.preventDefault();
		event.stopPropagation();
		setMenu({
			left: event.clientX,
			top: event.clientY,
			root: event.currentTarget.closest("dialog") ?? document.body,
			source,
		});
	}
	const active = menu?.source === source ? menu : null;
	return {
		onContextMenu,
		menu: active && (
			<ContextMenu
				keyboard
				portalRoot={active.root}
				anchor={{ left: active.left, top: active.top, width: 0, height: 0 }}
				onClose={() => setMenu(null)}
				items={[
					{
						key: "copy",
						icon: <CopyIcon size={13} />,
						label: t(active.failed ? "media.copyImageFailed" : "media.copyImage"),
						onSelect: async () => {
							try {
								await navigator.clipboard.write([new ClipboardItem({ "image/png": png(active.source) })]);
							} catch {
								setMenu({ ...active, failed: true });
							}
						},
					},
				]}
			/>
		),
	};
}

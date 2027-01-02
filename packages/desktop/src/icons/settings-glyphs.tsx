import type { ReactNode } from "react";
import type { IconProps } from "./core";

function Glyph({ size = 17, className, children }: IconProps & { children: ReactNode }) {
	return (
		<svg
			aria-hidden="true"
			className={className}
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.55}
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			{children}
		</svg>
	);
}

export function GlobeIcon(props: IconProps) {
	return (
		<Glyph {...props}>
			<circle cx="12" cy="12" r="9" />
			<ellipse cx="12" cy="12" rx="4" ry="9" />
			<path d="M3 12h18" />
		</Glyph>
	);
}
export function LaptopIcon(props: IconProps) {
	return (
		<Glyph {...props}>
			<rect x="4" y="4" width="16" height="12" rx="2" />
			<path d="m4 16-2 4h20l-2-4M10 20h4" />
		</Glyph>
	);
}
export function FolderAddIcon(props: IconProps) {
	return (
		<Glyph {...props}>
			<path d="M20 11V7a2 2 0 0 0-2-2h-6l-2-2H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h6M2 9h18M17 14v8M13 18h8" />
		</Glyph>
	);
}
export function PlugIcon(props: IconProps) {
	return (
		<Glyph {...props}>
			<path d="M8 2v5m8-5v5M5 7h14v4a7 7 0 0 1-7 7v4M5 11h14" />
		</Glyph>
	);
}
export function PackageIcon(props: IconProps) {
	return (
		<Glyph {...props}>
			<path d="m12 2 10 5v10l-10 5L2 17V7l10-5Zm0 10 10-5M12 12 2 7m10 5v10M7 4.5l10 5V14" />
		</Glyph>
	);
}

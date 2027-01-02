import type { IconProps } from "./core";

export function PlayIcon({ size = 18, className }: IconProps) {
	return (
		<svg
			width={size}
			height={size}
			className={className}
			viewBox="0 0 24 24"
			fill="currentColor"
			aria-hidden="true"
		>
			<path d="M6 3v18l15-9Z" />
		</svg>
	);
}

export function PauseIcon({ size = 18, className }: IconProps) {
	return (
		<svg
			width={size}
			height={size}
			className={className}
			viewBox="0 0 24 24"
			fill="currentColor"
			aria-hidden="true"
		>
			<path d="M5 4h5v16H5zM14 4h5v16h-5z" />
		</svg>
	);
}

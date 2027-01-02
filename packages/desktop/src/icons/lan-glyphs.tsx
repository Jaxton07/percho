import type { IconProps } from "./core";

export function MenuIcon({ size = 20, className }: IconProps) {
	return (
		<svg
			className={className}
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
			aria-hidden="true"
		>
			<path d="M5 6.5h14M5 12h14M5 17.5h14" />
		</svg>
	);
}

export function ListIcon({ size = 14, className }: IconProps) {
	return (
		<svg
			className={className}
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.8}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M8.5 6h12M8.5 12h12M8.5 18h12" />
			<circle cx="4" cy="6" r="1.1" fill="currentColor" stroke="none" />
			<circle cx="4" cy="12" r="1.1" fill="currentColor" stroke="none" />
			<circle cx="4" cy="18" r="1.1" fill="currentColor" stroke="none" />
		</svg>
	);
}

export function LockIcon({ size = 16, className }: IconProps) {
	return (
		<svg
			className={className}
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<rect x="5" y="11" width="14" height="9.5" rx="2.8" />
			<path d="M8 11V8a4 4 0 0 1 8 0v3" />
		</svg>
	);
}

export function PauseCircleIcon({ size = 18, className }: IconProps) {
	return (
		<svg
			className={className}
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
			aria-hidden="true"
		>
			<circle cx="12" cy="12" r="9.5" />
			<path d="M10 9v6m4-6v6" strokeWidth="2.1" />
		</svg>
	);
}

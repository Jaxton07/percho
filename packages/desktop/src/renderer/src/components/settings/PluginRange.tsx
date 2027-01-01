import type { ComponentProps } from "react";

type RangeProps = ComponentProps<"input"> & { min: number; max: number; value: number };

export function PluginRange({ min, max, value, ...props }: RangeProps) {
	const fill = ((value - min) / (max - min)) * 100;
	return (
		<input
			{...props}
			type="range"
			min={min}
			max={max}
			value={value}
			className="plugin-range h-5 min-w-16 flex-1 cursor-pointer appearance-none accent-ink disabled:opacity-50"
			style={{ backgroundSize: `${fill}% 3px, 100% 3px` }}
		/>
	);
}

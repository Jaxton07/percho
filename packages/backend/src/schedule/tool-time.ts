/** Render a tool result in the plan's zone, independent of the device's locale and zone. */
export function localScheduleTime(timeZone: string) {
	const format = new Intl.DateTimeFormat("en-US", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	return (instant: number) => {
		const { year, month, day, hour, minute } = Object.fromEntries(
			format.formatToParts(instant).map(({ type, value }) => [type, value]),
		) as Record<"year" | "month" | "day" | "hour" | "minute", string>;
		return `${year.padStart(4, "0")}-${month}-${day} ${hour}:${minute} (${timeZone})`;
	};
}

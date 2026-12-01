const limitReached = Symbol("trace event limit");

/** Bound native JSON traversal before allocating a full oversized diagnostic line. */
export function encodeTrace(event: unknown, now: number, maxBytes: number): Buffer {
	let remaining = maxBytes - 1;
	let observed = 0;
	const charge = (bytes: number) => {
		observed += bytes;
		remaining -= bytes;
		if (remaining < 0) throw limitReached;
	};
	const stringBytes = (value: string) => {
		if (value.length > remaining) {
			observed += value.length;
			throw limitReached;
		}
		return Buffer.byteLength(JSON.stringify(value));
	};
	try {
		const value = event !== null && typeof event === "object" ? { ts: now, ...event } : event;
		const children = new WeakMap<object, number>();
		let root = true;
		const json = JSON.stringify(value, function (this: object, key, value) {
			const omitted = value === undefined || typeof value === "function" || typeof value === "symbol";
			if (!root) {
				if (omitted && !Array.isArray(this)) return value;
				const count = children.get(this) ?? 0;
				if (count) charge(1);
				children.set(this, count + 1);
				if (!Array.isArray(this)) charge(stringBytes(key) + 1);
			}
			root = false;
			if (omitted || value === null) charge(4);
			else if (typeof value === "string") charge(stringBytes(value));
			else if (typeof value === "object") {
				charge(2);
				children.set(value, 0);
			} else if (typeof value === "number") charge(String(Number.isFinite(value) ? value : null).length);
			else if (typeof value === "boolean") charge(value ? 4 : 5);
			return value;
		});
		const line = Buffer.from(`${json ?? "null"}\n`);
		if (line.length > maxBytes) {
			observed = line.length;
			throw limitReached;
		}
		return line;
	} catch (error) {
		return Buffer.from(
			`${JSON.stringify({
				ts: now,
				type: "trace_gap",
				_truncated: true,
				originalType: (event as { type?: unknown } | null)?.type ?? "unknown",
				reason: error === limitReached ? "event_limit" : "serialize_failed",
				bytes: observed,
			})}\n`,
		);
	}
}

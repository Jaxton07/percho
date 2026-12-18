/** Compare strict v-prefixed SemVer release identifiers, ignoring build metadata. */
export function compareRuntimeReleaseIds(a: string, b: string): number {
	const parse = (value: string) => {
		const match =
			/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(
				value,
			);
		if (!match) throw new Error(`Invalid runtime release: ${value}`);
		const prerelease = match[4]?.split(".");
		if (prerelease?.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0")))
			throw new Error(`Invalid runtime release: ${value}`);
		return { core: match.slice(1, 4), prerelease };
	};
	const numeric = (x: string, y: string) => x.length - y.length || (x < y ? -1 : x > y ? 1 : 0);
	const left = parse(a),
		right = parse(b);
	for (let i = 0; i < 3; i++) {
		const order = numeric(left.core[i] as string, right.core[i] as string);
		if (order) return order;
	}
	if (!left.prerelease || !right.prerelease) return left.prerelease ? -1 : right.prerelease ? 1 : 0;
	for (let i = 0; i < Math.min(left.prerelease.length, right.prerelease.length); i++) {
		const x = left.prerelease[i] as string,
			y = right.prerelease[i] as string;
		const xn = /^\d+$/.test(x),
			yn = /^\d+$/.test(y);
		const order = xn && yn ? numeric(x, y) : xn !== yn ? (xn ? -1 : 1) : x < y ? -1 : x > y ? 1 : 0;
		if (order) return order;
	}
	return left.prerelease.length - right.prerelease.length;
}

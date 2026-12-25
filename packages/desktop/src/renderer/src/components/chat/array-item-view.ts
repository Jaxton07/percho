/** A read-only, immutable view of a dense array with one item replaced, without copying the prefix.
 * Always overlay the original layout, not another view, so indexed reads and slices stay bounded. */
export function arrayItemView<T>(base: readonly T[], index: number, item: T): readonly T[] {
	if (base[index] === item) return base;
	const property = String(index);
	return new Proxy(base, {
		get: (target, key, receiver) => (key === property ? item : Reflect.get(target, key, receiver)),
	});
}

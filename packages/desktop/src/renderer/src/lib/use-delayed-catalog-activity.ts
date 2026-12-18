import { useEffect, useState } from "react";

/** 目录活动从真实起点满两秒后展示；折叠或重绘不能重置起点。 */
export function useDelayedCatalogActivity(startedAt: number | undefined): boolean {
	const [, tick] = useState(0);
	useEffect(() => {
		if (startedAt === undefined) return;
		const remaining = 2000 - (Date.now() - startedAt);
		if (remaining <= 0) return;
		const timer = setTimeout(() => tick((value) => value + 1), remaining);
		return () => clearTimeout(timer);
	}, [startedAt]);
	return startedAt !== undefined && Date.now() - startedAt >= 2000;
}

import { useEffect, useMemo, useState } from "react";
import { usePackageCatalogStore } from "../../../stores/package-catalog";

const CATALOG_PAGE_SIZE = 50;
/** The desktop feed is independent of the active environment and its installed inventory. */
export function usePackageBrowser() {
	const catalogSnapshot = usePackageCatalogStore((s) => s.snapshot);
	const catalogStatus = usePackageCatalogStore((s) => s.status);
	const loadCatalog = usePackageCatalogStore((s) => s.load);
	const catalogRefreshing = catalogStatus === "refreshing";
	const [catalogQuery, setCatalogQuery] = useState("");
	const [catalogType, setCatalogType] = useState("");
	const [catalogLimit, setCatalogLimit] = useState(CATALOG_PAGE_SIZE);
	const catalogMatches = useMemo(() => {
		if (!catalogSnapshot) return undefined;
		const query = catalogQuery.toLowerCase().trim();
		const terms = query ? query.split(/\s+/) : [];
		const matches = catalogSnapshot.packages.filter((pkg) => {
			if (catalogType && !pkg.types.includes(catalogType)) return false;
			if (!terms.length) return true;
			const searchable = `${pkg.name} ${pkg.description} ${pkg.author}`.toLowerCase();
			return terms.every((term) => searchable.includes(term));
		});
		const exact = query ? matches.findIndex((pkg) => pkg.name === query) : -1;
		if (exact > 0) matches.unshift(...matches.splice(exact, 1));
		return matches;
	}, [catalogSnapshot, catalogQuery, catalogType]);
	useEffect(() => {
		void loadCatalog();
	}, [loadCatalog]);

	return {
		catalogSnapshot,
		catalogStatus,
		loadCatalog,
		catalogRefreshing,
		catalogQuery,
		catalogType,
		catalogMatches,
		catalogLimit,
		setCatalogQuery: (query: string) => {
			setCatalogQuery(query);
			setCatalogLimit(CATALOG_PAGE_SIZE);
		},
		setCatalogType: (value: string) => {
			if (value !== catalogType) {
				setCatalogType(value);
				setCatalogLimit(CATALOG_PAGE_SIZE);
			}
		},
		loadMore: () => setCatalogLimit((limit) => limit + CATALOG_PAGE_SIZE),
	};
}

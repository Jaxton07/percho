import { join } from "node:path";
import { PackageCatalog } from "@percho/backend";
import { type EnvironmentHandlers, PACKAGE_CATALOG_CHANNELS, PACKAGES_CHANNELS } from "@percho/shared";
import { app } from "electron";
import catalogPin from "../../../build/package-catalog-pin.json";
import { registerInvokeHandlers } from "./invoke";

export function registerPackagesIpc(execution: EnvironmentHandlers): void {
	registerInvokeHandlers(PACKAGES_CHANNELS, execution);

	const resources = app.isPackaged ? process.resourcesPath : join(__dirname, "../../resources");
	const catalog = new PackageCatalog({
		cachePath: join(app.getPath("userData"), "package-catalog-cache.json"),
		seedPath: join(resources, "package-catalog/catalog-v1.json"),
		feedUrl: `https://raw.githubusercontent.com/${catalogPin.repository}/${catalogPin.branch}/catalog-v1.json`,
	});
	registerInvokeHandlers(PACKAGE_CATALOG_CHANNELS, {
		getPackageCatalog: () => catalog.read(),
		refreshPackageCatalog: () => catalog.refresh(),
	});
}

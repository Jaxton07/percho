import { preparePackageCatalog } from "./release/package-catalog.mjs";

const [localFile, ...extra] = process.argv.slice(2);
if (extra.length) throw new Error("Usage: node scripts/prepare-package-catalog.mjs [local-file]");
console.log(`Verified package catalog seed: ${await preparePackageCatalog({ localFile })}`);

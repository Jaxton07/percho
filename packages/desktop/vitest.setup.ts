import { Storage } from "happy-dom";

// Node 26 exposes an undefined localStorage, which Vitest does not replace with happy-dom's storage.
if (typeof document !== "undefined" && typeof localStorage === "undefined") {
	Object.defineProperty(globalThis, "localStorage", {
		value: new Storage(),
		configurable: true,
		writable: true,
	});
}

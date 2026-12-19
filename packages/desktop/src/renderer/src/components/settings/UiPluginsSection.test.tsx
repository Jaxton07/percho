// @vitest-environment happy-dom
import type { UiPluginInfo } from "@percho/shared";
import { act } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const pi = vi.hoisted(() => ({
	uiPluginsGetConfig: vi.fn(),
	uiPluginsList: vi.fn(),
	uiPluginsReadState: vi.fn(),
	uiPluginsWriteState: vi.fn(),
}));
vi.mock("../../api", () => ({ getPi: () => pi }));

import { useI18nStore } from "../../i18n";
import { usePetScale } from "../../plugins/pet-scale";
import { PluginNameContext, resetPluginStateForTests } from "../../plugins/plugin-state";
import { useUiPluginsStore } from "../../stores/ui-plugins";
import { UiPluginsSection } from "./UiPluginsSection";

let host: HTMLDivElement;
let root: Root;
const config = { enabled: true, plugins: {}, assignments: {} };
const contribution = (id: string) => ({
	id,
	region: "desktop.pet",
	export: "Pet",
	pet: { width: 100, height: 120, padding: 10, hitArea: "50% 0%, 100% 100%, 0% 100%" },
});
const pet = (name: string, overrides: Partial<UiPluginInfo> = {}): UiPluginInfo => ({
	name,
	slots: {},
	contributions: [contribution("main")],
	built: true,
	enabled: true,
	trusted: true,
	...overrides,
});

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.resetAllMocks();
	resetPluginStateForTests();
	useI18nStore.setState({ language: "en" });
	useUiPluginsStore.setState({ config, plugins: [], loadErrors: {} });
	pi.uiPluginsGetConfig.mockResolvedValue(config);
	pi.uiPluginsReadState.mockResolvedValue({});
	pi.uiPluginsWriteState.mockResolvedValue({ ok: true });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

async function render(...plugins: UiPluginInfo[]) {
	pi.uiPluginsList.mockResolvedValue(plugins);
	await act(async () => root.render(<UiPluginsSection />));
}

const sliders = () => [...host.querySelectorAll<HTMLInputElement>('input[type="range"]')];

function firstSlider() {
	const [slider] = sliders();
	if (!slider) throw new Error("Expected a pet size slider");
	return slider;
}

function PetPortal({ target }: { target: HTMLElement }) {
	const { percent, savedPercent } = usePetScale("one", "main");
	return createPortal(<span>{`${percent}% / ${savedPercent}%`}</span>, target);
}

function pointer(type: string, target: EventTarget) {
	target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true }));
}

function input(slider: HTMLInputElement, percent: number) {
	slider.value = String(percent);
	slider.dispatchEvent(new Event("input", { bubbles: true }));
}

it("does not read size state for disabled, untrusted, unsupported, or ordinary plugins", async () => {
	await render(
		pet("disabled", { enabled: false }),
		pet("untrusted", { trusted: false }),
		pet("unsupported", { desktopPetUnsupported: true }),
		pet("overlay", { contributions: [{ id: "overlay", export: "Overlay", region: "app.overlay" }] }),
	);
	expect(sliders()).toHaveLength(0);
	expect(pi.uiPluginsReadState).not.toHaveBeenCalled();
	expect(host.textContent).toContain("Desktop pets are not supported in this environment.");
});

it("restores each pet independently and shows the allowed range, with invalid values falling back to 100%", async () => {
	pi.uiPluginsReadState.mockImplementation(async ({ name }) =>
		name === "one" ? { "pet-size.main": 75, "pet-size.alt": "120" } : { "pet-size.main": 125 },
	);
	await render(pet("one", { contributions: [contribution("main"), contribution("alt")] }), pet("two"));
	expect(sliders().map(({ min, max, step, value }) => [min, max, step, value])).toEqual([
		["50", "150", "5", "75"],
		["50", "150", "5", "100"],
		["50", "150", "5", "125"],
	]);
	expect(host.textContent).toContain("75%");
	expect(host.textContent).toContain("125%");
	expect(pi.uiPluginsReadState.mock.calls).toEqual([[{ name: "one" }], [{ name: "two" }]]);
	const reset = [...host.querySelectorAll("button")].find((b) => b.textContent === "Restore default size");
	await act(async () => reset?.click());
	expect(sliders().map(({ value }) => value)).toEqual(["100", "100", "125"]);
	expect(pi.uiPluginsWriteState).toHaveBeenCalledExactlyOnceWith({
		name: "one",
		changes: [{ key: "pet-size.main", json: "100" }],
	});
});

it("waits for the saved value before allowing adjustments", async () => {
	let finishRead!: (stored: Record<string, unknown>) => void;
	pi.uiPluginsReadState.mockReturnValue(new Promise((resolve) => (finishRead = resolve)));
	await render(pet("one"));
	const slider = firstSlider();
	expect(slider.disabled).toBe(true);
	await act(async () => finishRead({ "pet-size.main": 95 }));
	expect(slider.disabled).toBe(false);
	expect(slider.value).toBe("95");
	expect(pi.uiPluginsWriteState).not.toHaveBeenCalled();
});

it("does not load size state with the master switch off", async () => {
	pi.uiPluginsGetConfig.mockResolvedValue({ ...config, enabled: false });
	await render(pet("one"));
	expect(sliders()).toHaveLength(0);
	expect(pi.uiPluginsReadState).not.toHaveBeenCalled();
});

it("shares live preview with the portal, writes once on release and discards unfinished previews when settings close", async () => {
	pi.uiPluginsList.mockResolvedValue([pet("one")]);
	pi.uiPluginsReadState.mockResolvedValue({ "pet-size.main": 75 });
	const portal = document.createElement("div");
	const view = (settingsOpen: boolean) => (
		<>
			{settingsOpen && <UiPluginsSection />}
			<PluginNameContext.Provider value="one">
				<PetPortal target={portal} />
			</PluginNameContext.Provider>
		</>
	);
	await act(async () => root.render(view(true)));
	const slider = firstSlider();
	expect(portal.textContent).toBe("75% / 75%");
	await act(async () => {
		pointer("pointerdown", slider);
		input(slider, 50);
	});
	expect(portal.textContent).toBe("50% / 75%");
	await act(async () => input(slider, 150));
	expect(portal.textContent).toBe("150% / 75%");
	expect(pi.uiPluginsWriteState).not.toHaveBeenCalled();
	await act(async () => pointer("pointerup", window));
	expect(portal.textContent).toBe("150% / 150%");
	expect(pi.uiPluginsWriteState).toHaveBeenCalledExactlyOnceWith({
		name: "one",
		changes: [{ key: "pet-size.main", json: "150" }],
	});

	await act(async () => {
		pointer("pointerdown", slider);
		input(slider, 125);
	});
	expect(portal.textContent).toBe("125% / 150%");
	await act(async () => pointer("pointercancel", window));
	expect(slider.value).toBe("150");
	expect(portal.textContent).toBe("150% / 150%");
	await act(async () => {
		pointer("pointerdown", slider);
		input(slider, 85);
	});
	expect(portal.textContent).toBe("85% / 150%");
	await act(async () => root.render(view(false)));
	expect(portal.textContent).toBe("150% / 150%");
	await act(async () => root.render(view(true)));
	expect(firstSlider().value).toBe("150");
	expect(pi.uiPluginsWriteState).toHaveBeenCalledOnce();
});

it("saves keyboard input without waiting for a pointer release", async () => {
	await render(pet("one"));
	const slider = firstSlider();
	await act(async () => input(slider, 105));
	expect(slider.value).toBe("105");
	expect(pi.uiPluginsWriteState).toHaveBeenCalledExactlyOnceWith({
		name: "one",
		changes: [{ key: "pet-size.main", json: "105" }],
	});
});

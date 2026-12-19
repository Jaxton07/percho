// @vitest-environment happy-dom
import type { UiPluginInfo } from "@percho/shared";
import { act } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const pi = vi.hoisted(() => ({
	uiPluginsGetConfig: vi.fn(),
	uiPluginsList: vi.fn(),
	uiPluginsRegister: vi.fn(),
	uiPluginsRemove: vi.fn(),
	uiPluginsOpenFeedDir: vi.fn(),
	uiPluginsSetPluginEnabled: vi.fn(),
	uiPluginsReadState: vi.fn(),
	uiPluginsWriteState: vi.fn(),
}));
vi.mock("../../api", () => ({ getPi: () => pi }));

import { useI18nStore } from "../../i18n";
import { usePetScale } from "../../plugins/pet-scale";
import { PluginNameContext, resetPluginStateForTests } from "../../plugins/plugin-state";
import { useUiPluginRegistry } from "../../plugins/registry";
import { useUiPluginsStore } from "../../stores/ui-plugins";
import { UiPluginsSection } from "./UiPluginsSection";

let host: HTMLDivElement;
let root: Root;
const config = { plugins: {}, assignments: {} };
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

const sliders = () => [...document.querySelectorAll<HTMLInputElement>('[role="dialog"] input[type="range"]')];
async function openMenu(name: string) {
	const more = host.querySelector<HTMLButtonElement>(`[aria-label="Actions for ${name}"]`);
	if (!more) throw new Error("Missing actions");
	await act(async () => more.click());
	return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
}
async function editPet(name: string) {
	const buttons = await openMenu(name);
	const edit = buttons.find((b) => b.textContent === "Edit");
	if (!edit) throw new Error("Missing editor");
	await act(async () => edit.click());
}
async function closeEditor() {
	await act(async () => {
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	});
}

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
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(slider, String(percent));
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
	expect((await openMenu("overlay")).map((b) => b.textContent)).toEqual([
		"Rebuild",
		"Open folder",
		"Delete plugin",
	]);
});

it("restores each pet independently and shows the allowed range, with invalid values falling back to 100%", async () => {
	pi.uiPluginsReadState.mockImplementation(async ({ name }) =>
		name === "one" ? { "pet-size.main": 75, "pet-size.alt": "120" } : { "pet-size.main": 125 },
	);
	await render(pet("one", { contributions: [contribution("main"), contribution("alt")] }), pet("two"));
	expect(host.querySelectorAll("li")).toHaveLength(2);
	expect(host.querySelector("input[type=range]")).toBeNull();
	expect(pi.uiPluginsReadState).not.toHaveBeenCalled();
	await editPet("one");
	expect(sliders().map(({ min, max, step, value }) => [min, max, step, value])).toEqual([
		["50", "150", "5", "75"],
		["50", "150", "5", "100"],
	]);
	expect(firstSlider().classList.contains("accent-ink")).toBe(true);
	const reset = [...document.querySelectorAll("button")].find((b) => b.textContent === "Reset size");
	await act(async () => reset?.click());
	expect(sliders().map(({ value }) => value)).toEqual(["100", "100"]);
	expect(pi.uiPluginsWriteState).toHaveBeenCalledExactlyOnceWith({
		name: "one",
		changes: [{ key: "pet-size.main", json: "100" }],
	});
	await closeEditor();
	expect(sliders()).toHaveLength(0);
	expect(document.activeElement?.getAttribute("aria-label")).toBe("Actions for one");
	await editPet("two");
	expect(firstSlider().value).toBe("125");
	expect(pi.uiPluginsReadState.mock.calls).toEqual([[{ name: "one" }], [{ name: "two" }]]);
});

it("waits for the saved value before allowing adjustments", async () => {
	let finishRead!: (stored: Record<string, unknown>) => void;
	pi.uiPluginsReadState.mockReturnValue(new Promise((resolve) => (finishRead = resolve)));
	await render(pet("one"));
	await editPet("one");
	const slider = firstSlider();
	expect(slider.disabled).toBe(true);
	await act(async () => finishRead({ "pet-size.main": 95 }));
	expect(slider.disabled).toBe(false);
	expect(slider.value).toBe("95");
	expect(pi.uiPluginsWriteState).not.toHaveBeenCalled();
});

async function clickCard(name: string) {
	const button = host.querySelector<HTMLButtonElement>(
		`button[aria-label="${name}"][aria-haspopup="dialog"]`,
	);
	if (!button) throw new Error("No card");
	await act(async () => button.click());
	return button;
}

it("opens the data folder from a feed-only plugin's editor and shows the expected filenames", async () => {
	pi.uiPluginsOpenFeedDir.mockResolvedValue(true);
	await render(pet("external-agents", { contributions: [], feeds: ["agents", "progress"] }));
	const edit = (await openMenu("external-agents")).find((b) => b.textContent === "Edit");
	expect(edit).toBeDefined();
	await act(async () => edit?.click());
	const dialog = document.querySelector('[role="dialog"]');
	expect([...(dialog?.querySelectorAll("code") ?? [])].map((code) => code.textContent)).toEqual([
		"feed-agents.json",
		"feed-progress.json",
	]);
	const open = feedFolderButton();
	expect(open).toBeDefined();
	await act(async () => open?.click());
	expect(pi.uiPluginsOpenFeedDir).toHaveBeenCalledExactlyOnceWith({ name: "external-agents" });
});

function feedFolderButton() {
	return [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
		(button) => button.textContent === "Open data folder",
	);
}

it.each<Partial<UiPluginInfo>>([
	{ enabled: false },
	{ trusted: false },
	{ invalidReason: "Invalid" },
	{ feeds: [] },
])(
	"does not expose feed files or the data folder action for an ineligible plugin (%j)",
	async (overrides) => {
		await render(pet("external-agents", { contributions: [], feeds: ["agents"], ...overrides }));
		await clickCard("external-agents");
		expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("feed-agents.json");
		expect(feedFolderButton()).toBeUndefined();
	},
);

it("explains when the host cannot open a data folder and allows another attempt", async () => {
	pi.uiPluginsOpenFeedDir.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
	await render(pet("external-agents", { contributions: [], feeds: ["agents"] }));
	await clickCard("external-agents");
	await act(async () => feedFolderButton()?.click());
	expect(document.querySelector('[role="alert"]')?.textContent).toContain("Could not open the data folder.");
	await act(async () => feedFolderButton()?.click());
	expect(document.querySelector('[role="alert"]')).toBeNull();
});

it("opens the card editor directly and keeps the per-plugin actions independent", async () => {
	await render(pet("one", { builtin: true }));
	expect(host.querySelectorAll('[role="switch"]')).toHaveLength(1);
	const toggle = host.querySelector<HTMLButtonElement>('li [role="switch"][aria-label="one"]');
	expect(toggle?.getAttribute("aria-checked")).toBe("true");
	expect(host.querySelector("h3")).toBeNull();
	const button = await clickCard("one");
	expect(firstSlider().closest("label")?.textContent?.trim()).toBe("Size");
	expect(firstSlider().style.backgroundSize).toBe("50% 3px, 100% 3px");
	expect(firstSlider().value).toBe("100");
	await closeEditor();
	expect(document.activeElement).toBe(button);
	await act(async () => toggle?.click());
	expect(pi.uiPluginsSetPluginEnabled).toHaveBeenCalledWith({ name: "one", enabled: false });
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect((await openMenu("one")).map((b) => b.textContent)).not.toContain("Delete plugin");
});

it("requests enablement without changing the switch before trust is granted", async () => {
	await render(
		pet("sleep", { enabled: false, trusted: false }),
		pet("invalid", { enabled: false, invalidReason: "Invalid" }),
	);
	const [off, invalid] = host.querySelectorAll<HTMLButtonElement>('[role="switch"]');
	expect(invalid?.disabled).toBe(true);
	await act(async () => off?.click());
	expect(pi.uiPluginsSetPluginEnabled).toHaveBeenCalledWith({ name: "sleep", enabled: true });
	expect(off?.getAttribute("aria-checked")).toBe("false");
	expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("shows details for a disabled plugin without reading its private state", async () => {
	await render(pet("sleep", { enabled: false, description: "Sleepy" }));
	await clickCard("sleep");
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Sleepy");
	expect(pi.uiPluginsReadState).not.toHaveBeenCalled();
	expect(sliders()).toHaveLength(0);
});

it("opens a non-pet plugin's declared settings and writes to its own state", async () => {
	await render(
		pet("light", {
			contributions: [],
			settings: [{ type: "range", key: "glow", label: "Brightness", min: 0, max: 100, step: 1, default: 30 }],
		}),
	);
	await clickCard("light");
	expect(firstSlider().value).toBe("30");
	await act(async () => input(firstSlider(), 54));
	expect(pi.uiPluginsWriteState).toHaveBeenCalledWith({
		name: "light",
		changes: [{ key: "glow", json: "54" }],
	});
});

it("renders an existing settings.panel only for its own plugin", async () => {
	const contributions = [{ id: "options", region: "settings.panel", export: "Options" }];
	const registry = useUiPluginRegistry.getState();
	registry.applyPlugin(
		{ name: "custom", perchoUi: 1, main: "src/index.tsx", contributions },
		{ Options: () => <div>Custom options</div> },
		[],
	);
	try {
		await render(pet("custom", { contributions }), pet("other", { contributions: [] }));
		await clickCard("other");
		expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Custom options");
		await closeEditor();
		await clickCard("custom");
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Custom options");
	} finally {
		await act(async () => registry.removePlugin("custom"));
	}
});

it("registers without enabling and refreshes after confirmed deletion", async () => {
	await render();
	pi.uiPluginsRegister.mockResolvedValue("local");
	pi.uiPluginsList.mockResolvedValue([pet("local", { enabled: false })]);
	await act(async () =>
		[...host.querySelectorAll("button")].find((b) => b.textContent === "Register plugin")?.click(),
	);
	expect(pi.uiPluginsRegister).toHaveBeenCalledOnce();
	expect(pi.uiPluginsSetPluginEnabled).not.toHaveBeenCalled();
	const remove = (await openMenu("local")).find((b) => b.textContent === "Delete plugin");
	pi.uiPluginsRemove.mockResolvedValue(true);
	pi.uiPluginsList.mockResolvedValue([]);
	await act(async () => remove?.click());
	expect(pi.uiPluginsRemove).toHaveBeenCalledWith({ name: "local" });
	expect(host.querySelector("li")).toBeNull();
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
	await editPet("one");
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
	await editPet("one");
	expect(firstSlider().value).toBe("150");
	expect(pi.uiPluginsWriteState).toHaveBeenCalledOnce();
});

it("saves keyboard input without waiting for a pointer release", async () => {
	await render(pet("one"));
	await editPet("one");
	const slider = firstSlider();
	await act(async () => input(slider, 105));
	expect(slider.value).toBe("105");
	expect(pi.uiPluginsWriteState).toHaveBeenCalledExactlyOnceWith({
		name: "one",
		changes: [{ key: "pet-size.main", json: "105" }],
	});
});

// @vitest-environment happy-dom
import { type EnvironmentRef, LOCAL_ENVIRONMENT } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EnvironmentContext } from "../../../environment-context";

const fixture = vi.hoisted(() => ({ guide: vi.fn() }));
vi.mock("../../../api", () => ({ getPi: () => ({ remoteAuthGuide: fixture.guide }) }));
vi.mock("../../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../../stores/remote-connection", () => ({
	useRemoteConnectionStore: (select: (state: unknown) => unknown) =>
		select({ catalog: { records: [{ connectionId: "server", binding: { environmentId: "env" } }] } }),
}));

import { RemoteAuthHelp } from "./RemoteAuthHelp";

let root: Root;
let host: HTMLDivElement;
const remote: EnvironmentRef = { kind: "ssh", connectionId: "server", environmentId: "env" };
async function mount(environment: EnvironmentRef) {
	await act(async () =>
		root.render(
			<EnvironmentContext.Provider value={environment}>
				<RemoteAuthHelp />
			</EnvironmentContext.Provider>,
		),
	);
}
beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixture.guide.mockResolvedValue({
		sshCommand: "ssh server",
		authCommand: "percho auth",
		agentDir: "/remote/percho",
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it("local settings have no remote guidance", async () => {
	await mount(LOCAL_ENVIRONMENT);
	expect(host.textContent).toBe("");
	expect(fixture.guide).not.toHaveBeenCalled();
});
it("remote settings keep lazy terminal fallback with original stop requirements and target", async () => {
	await mount(remote);
	expect(host.textContent).toContain("remote.authHint");
	expect(fixture.guide).not.toHaveBeenCalled();
	const toggle = host.querySelector("button");
	if (!toggle) throw Error("Missing fallback toggle");
	expect(toggle.getAttribute("aria-expanded")).toBe("false");
	await act(async () => toggle.click());
	expect(fixture.guide).toHaveBeenCalledExactlyOnceWith({ environment: remote });
	expect(toggle.getAttribute("aria-expanded")).toBe("true");
	expect(host.textContent).toContain("remote.authStopFirst");
	expect(host.textContent).toContain("ssh server");
	expect(host.textContent).toContain("percho auth");
	await act(async () => toggle.click());
	await act(async () => toggle.click());
	expect(fixture.guide).toHaveBeenCalledOnce();
});

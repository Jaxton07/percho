import { isPetScale, PET_SCALE } from "@percho/shared";
import { useCallback, useEffect, useState } from "react";
import { create } from "zustand";
import { usePluginState } from "./plugin-state";

export { PET_SCALE } from "@percho/shared";

type Preview = { owner: symbol; percent: number };
const usePreviews = create<{ values: Map<string, Preview> }>(() => ({ values: new Map() }));

function clearPreview(key: string, owner?: symbol) {
	usePreviews.setState((state) => {
		const preview = state.values.get(key);
		if (!preview || (owner && preview.owner !== owner)) return state;
		const values = new Map(state.values);
		values.delete(key);
		return { values };
	});
}

/**
 * Call under the plugin's PluginNameContext. Settings and the pet portal share previews in the workbench.
 * `savedPercent` tracks confirmed adjustments, even when `percent` is showing an unfinished preview.
 */
export function usePetScale(name: string, id: string) {
	const stateKey = `pet-size.${id}`;
	const key = `${name}/${id}`;
	const [stored, setStored, ready] = usePluginState<unknown>(stateKey, PET_SCALE.default);
	const savedPercent = isPetScale(stored) ? stored : PET_SCALE.default;
	const [owner] = useState(() => Symbol());
	const previewPercent = usePreviews((state) => state.values.get(key)?.percent);

	// Closing settings discards an unfinished drag; unmounting an observer does not.
	useEffect(() => () => clearPreview(key, owner), [key, owner]);

	const preview = useCallback(
		(percent: number) => {
			if (!ready || !isPetScale(percent)) return;
			if (percent === savedPercent) {
				clearPreview(key, owner);
				return;
			}
			usePreviews.setState(({ values }) => ({ values: new Map(values).set(key, { owner, percent }) }));
		},
		[key, owner, ready, savedPercent],
	);
	const commit = useCallback(
		(percent: number) => {
			if (!ready || !isPetScale(percent)) return;
			setStored(percent);
			clearPreview(key);
		},
		[key, ready, setStored],
	);
	return { percent: previewPercent ?? savedPercent, savedPercent, ready, preview, commit };
}

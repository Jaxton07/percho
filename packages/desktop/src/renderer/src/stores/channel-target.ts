import { type ChannelTarget, type EnvironmentRef, environmentKey } from "@percho/shared";

export interface ChannelViewTarget extends Readonly<ChannelTarget> {
	readonly environment: EnvironmentRef;
}

/** The channel's identity outlives any particular connection or mounted view. */
export function channelTargetKey(target: ChannelViewTarget): string {
	return JSON.stringify([
		environmentKey(target.environment),
		target.databaseId,
		target.projectRoot,
		target.topic,
	]);
}

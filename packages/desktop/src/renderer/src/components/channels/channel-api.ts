import type { EnvironmentRef } from "@percho/shared";
import { getExecutionApi } from "../../environment-api";

export function channelApi(environment: EnvironmentRef) {
	return getExecutionApi(environment);
}

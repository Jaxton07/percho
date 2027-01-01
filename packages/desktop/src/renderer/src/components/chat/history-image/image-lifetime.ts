import { type EnvironmentRef, environmentEntityRef, sameEnvironment } from "@percho/shared";
import { videoPreviews } from "../media/video-preview";
import { thumbnailService } from "./history-image-service";
import { notifyImageInvalidation } from "./image-invalidation";
import { imageReader } from "./image-reader";

/** 来源失效与视图换代不同：清所属缓存/读取/预览，不触碰其他环境。 */
export function invalidateImageEnvironment(environment: EnvironmentRef): void {
	notifyImageInvalidation({ environment });
	videoPreviews.invalidate((id) => sameEnvironment(environmentEntityRef(id).environment, environment));
	thumbnailService().invalidateEnvironment(environment);
	imageReader.invalidateEnvironment(environment);
}
export function invalidateImageOwner(ownerSessionId: string): void {
	notifyImageInvalidation({ ownerSessionId });
	videoPreviews.invalidate((id) => id === ownerSessionId);
	thumbnailService().invalidateOwner(ownerSessionId);
	imageReader.invalidateOwner(ownerSessionId);
}

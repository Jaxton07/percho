import type { ChannelHumanPostRejectionCode } from "@percho/shared";

/** A defined business rejection before a human post transaction commits. */
export class ChannelPostRejectedError extends Error {
	constructor(
		readonly code: ChannelHumanPostRejectionCode,
		message: string,
	) {
		super(message);
	}
}

import { createHash } from "node:crypto";
import type { LanSubmissionReceipt } from "@percho/shared";

export class LanWriteDenied extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

type Outcome = Exclude<LanSubmissionReceipt, { state: "pending" }>;
type Accepted = Extract<Outcome, { state: "accepted" }>;
type Entry = { fingerprint: string; outcome?: Outcome; flight?: Promise<Outcome> };
type ProjectDraft = {
	projectId: string;
	targetIdentity?: string;
	sessionId?: string;
	busy: boolean;
	accepted: boolean;
};
const MAX_SUBMISSIONS = 32_768;

export const isSubmissionId = (id: unknown): id is string =>
	typeof id === "string" && /^[0-9a-f]{32}$/.test(id);

/** Same-process receipts. Never evict accepted identities and accidentally admit a retry. */
export class LanSubmissions {
	private readonly entries = new Map<string, Entry>();
	private readonly projects = new Map<string, ProjectDraft>();

	get(id: string): LanSubmissionReceipt | undefined {
		const entry = this.entries.get(id);
		return entry && (entry.outcome ?? { state: "pending" });
	}

	run(id: string, target: string, text: string, submit: () => Promise<Accepted>): Promise<Outcome> {
		const fingerprint = createHash("sha256")
			.update(JSON.stringify([target, text]))
			.digest("hex");
		const prior = this.entries.get(id);
		if (prior && prior.fingerprint !== fingerprint)
			throw new LanWriteDenied(409, "submission target changed");
		if (prior?.flight) return prior.flight;
		if (prior?.outcome?.state === "accepted") return Promise.resolve(prior.outcome);
		if (!prior && this.entries.size >= MAX_SUBMISSIONS)
			throw new LanWriteDenied(503, "submission capacity reached");
		const entry: Entry = prior ?? { fingerprint };
		this.entries.set(id, entry);
		entry.outcome = undefined;
		entry.flight = Promise.resolve()
			.then(submit)
			.catch(
				(error): Outcome => ({
					state: "rejected",
					error: error instanceof LanWriteDenied ? error.message : "prompt failed",
				}),
			)
			.then((outcome) => {
				entry.outcome = outcome;
				entry.flight = undefined;
				return outcome;
			});
		return entry.flight;
	}

	async firstPrompt(
		draftId: string,
		projectId: string,
		submit: (
			sessionId: string | undefined,
			record: (id: string) => void,
			bindTarget: (identity: string) => void,
		) => Promise<Accepted>,
	): Promise<Accepted> {
		let draft = this.projects.get(draftId);
		if (draft && (draft.projectId !== projectId || draft.busy || draft.accepted))
			throw new LanWriteDenied(409, "draft already submitted or target changed");
		if (!draft) {
			if (this.projects.size >= MAX_SUBMISSIONS) throw new LanWriteDenied(503, "submission capacity reached");
			draft = { projectId, busy: false, accepted: false };
			this.projects.set(draftId, draft);
		}
		const target = draft;
		target.busy = true;
		try {
			const outcome = await submit(
				target.sessionId,
				(id) => {
					target.sessionId = id;
				},
				(identity) => {
					if (target.targetIdentity && target.targetIdentity !== identity)
						throw new LanWriteDenied(409, "project directory changed");
					target.targetIdentity = identity;
				},
			);
			target.accepted = true;
			return outcome;
		} finally {
			target.busy = false;
		}
	}

	clear() {
		this.entries.clear();
		this.projects.clear();
	}
}

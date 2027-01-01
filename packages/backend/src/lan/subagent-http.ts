import type { ServerResponse } from "node:http";
import {
	environmentEntityRef,
	type LanSubagentReference,
	type SessionCatalogVerification,
	type SessionMeta,
} from "@percho/shared";
import type { InspectionSample, LanSubagentBackendSource } from "./subagent-source";

export type LanSubagentRoute = { parentId: string; child?: LanSubagentReference };

export function matchSubagentRoute(path: string): LanSubagentRoute | undefined {
	const result =
		/^\/api\/sessions\/([\w-]{1,128})\/subagents(?:\/(A[1-9][0-9]{0,11})\/([a-f0-9]{64})\/stream)?$/.exec(
			path,
		);
	if (!result?.[1]) return;
	return {
		parentId: result[1],
		child: result[2] && result[3] ? { shortId: result[2], ref: result[3] } : undefined,
	};
}

export class LanSubagentHttp {
	private readonly streams = new Set<ServerResponse>();

	constructor(
		private readonly source: LanSubagentBackendSource,
		private readonly verify: (id: string) => Promise<SessionCatalogVerification | undefined>,
	) {}

	close(): void {
		for (const stream of this.streams) stream.destroy();
		this.streams.clear();
	}

	async respond(
		route: LanSubagentRoute,
		res: ServerResponse,
		authorized: () => Promise<boolean>,
	): Promise<void> {
		const parent = async () => {
			const result = await this.verify(route.parentId);
			if (result?.status === "unknown") throw new Error("Catalog is temporarily unavailable");
			const meta = result?.status === "present" ? result.meta : undefined;
			if (
				meta?.sessionId === route.parentId &&
				!meta.readOnly &&
				meta.archivedAt === undefined &&
				meta.sessionFile &&
				environmentEntityRef(meta.sessionFile).environment.kind === "local" &&
				environmentEntityRef(meta.cwd).environment.kind === "local"
			)
				return meta;
		};
		const stillReadable = async (before: SessionMeta) => {
			const current = await parent();
			return current?.sessionFile === before.sessionFile && current?.cwd === before.cwd;
		};
		const send = (status: number, body: unknown) => {
			if (res.destroyed) return;
			res.writeHead(status, {
				"Cache-Control": "no-store",
				"Content-Type": "application/json; charset=utf-8",
			});
			res.end(JSON.stringify(body));
		};
		const child = route.child;
		if (!child) {
			try {
				const meta = await parent();
				const refs = meta && (await this.source.list(meta));
				const allowed = meta && (await stillReadable(meta));
				if (!(await authorized())) return send(401, { error: "invalid token" });
				return allowed && refs ? send(200, { refs }) : send(404, { error: "not found" });
			} catch {
				return send(503, { error: "temporarily unavailable" });
			}
		}
		if (this.streams.size >= 5) return send(503, { error: "too many inspection streams" });
		this.streams.add(res);
		let timer: ReturnType<typeof setTimeout> | undefined;
		res.once("close", () => {
			clearTimeout(timer);
			this.streams.delete(res);
		});
		let version: string | undefined;
		let lastFrameAt = 0;
		const refresh = async () => {
			let sample: InspectionSample | null;
			try {
				if (!(await authorized())) return invalid("auth");
				const meta = await parent();
				if (res.destroyed) return;
				sample = meta ? await this.source.inspect(meta, child, version) : null;
				if (meta && sample?.inspection && !(await stillReadable(meta))) sample = null;
				if (!(await authorized())) return invalid("auth");
				if (sample?.inspection && !sample.stillOwned())
					throw new Error("Child source changed during publication");
			} catch {
				if (res.headersSent) res.end();
				else send(503, { error: "temporarily unavailable" });
				return;
			}
			if (res.destroyed) return;
			if (!sample) return invalid("missing");
			if (!res.headersSent)
				res.writeHead(200, {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-store, no-transform",
					"X-Accel-Buffering": "no",
				});
			version = sample.version;
			const next = () => {
				if (!res.destroyed) timer = setTimeout(() => void refresh(), sample.active ? 350 : 2000);
			};
			const frame = sample.inspection
				? `event: inspection\ndata: ${JSON.stringify(sample.inspection)}\n\n`
				: Date.now() - lastFrameAt > 4000
					? "event: ping\ndata: null\n\n"
					: undefined;
			if (!frame) return next();
			lastFrameAt = Date.now();
			if (res.write(frame)) return next();
			// At most one outstanding snapshot, even on a stalled mobile connection.
			timer = setTimeout(() => res.destroy(), 10_000);
			res.once("drain", () => {
				clearTimeout(timer);
				next();
			});
		};
		const invalid = (reason: "auth" | "missing") => {
			if (res.destroyed) return;
			if (res.headersSent) res.end(`event: invalid\ndata: ${JSON.stringify(reason)}\n\n`);
			else send(reason === "auth" ? 401 : 404, { error: reason === "auth" ? "invalid token" : "not found" });
		};
		await refresh();
	}
}

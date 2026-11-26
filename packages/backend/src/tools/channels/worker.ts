import { parentPort, workerData } from "node:worker_threads";
// @ts-expect-error Node source workers require the extension.
import { ChannelDatabase } from "./database.ts";
// @ts-expect-error Node source workers require the extension.
import { directory, history } from "./observation.ts";
// @ts-expect-error Node source workers require the extension.
import { ChannelPostRejectedError } from "./post-rejected.ts";
// @ts-expect-error Node source workers require the extension.
import { ChannelStore } from "./store.ts";

const port = parentPort;
if (!port) throw new Error("Channel worker requires a parent port");
const options = workerData as { agentDir: string };
const database = new ChannelDatabase(options);
const projects = new Map<string, ChannelStore>();
const projectMethods = new Set([
	"manage",
	"identity",
	"snapshot",
	"notificationSnapshot",
	"notificationMembership",
	"post",
	"read",
	"prepareMaintenance",
	"completeMaintenance",
	"pendingMaintenance",
]);
// Compare only the directory projection, not receipts, positions or message bodies.
function directoryState(projectRoot: string): string {
	// A concurrent first writer may have created the SQLite file but not its marker yet.
	// Do not turn this best-effort pre-write projection into an unauthorized read-open;
	// the actual write below still performs the full initialization/identity validation.
	if (!database.db && !database.readMarker()) return "[]";
	const db = database.open(false);
	if (!db) return "[]";
	return JSON.stringify(
		db
			.prepare(`SELECT t.topic,
		(SELECT COUNT(*) FROM members m WHERE m.project=t.project AND m.topic=t.topic AND m.active=1
		 AND NOT EXISTS (SELECT 1 FROM fences f WHERE f.project=m.project AND f.session=m.session)) AS count
		FROM topics t WHERE t.project=? ORDER BY t.topic COLLATE BINARY`)
			.all(projectRoot),
	);
}

const databaseMethods = new Set([
	"directory",
	"history",
	"register",
	"bind",
	"binding",
	"deleteFingerprint",
	"recordDeleteFingerprint",
	"fences",
	"find",
]);
port.on(
	"message",
	({
		id,
		method,
		args,
		projectRoot,
	}: {
		id: number;
		method: string;
		args: unknown[];
		projectRoot?: string;
	}) => {
		try {
			if (method === "close") {
				database.close();
				projects.clear();
				port.postMessage({ id });
				return;
			}
			if ((method === "postHuman" || method === "lookupHumanPost") && projectRoot === undefined) {
				const input = args[0] as { projectRoot?: unknown };
				if (!input || typeof input.projectRoot !== "string") throw new Error("Invalid channel project root");
				const db = database.open(false);
				if (!db) throw new Error("Channel database missing");
				if (!db.prepare("SELECT 1 FROM projects WHERE project=?").get(input.projectRoot))
					throw new Error("Channel project not registered");
				const project = new ChannelStore({ ...options, projectRoot: input.projectRoot, database });
				if (method === "postHuman") {
					let posted: ReturnType<ChannelStore["postHumanWithNotification"]>;
					try {
						posted = project.postHumanWithNotification(args[0] as never);
					} catch (error) {
						if (!(error instanceof ChannelPostRejectedError)) throw error;
						port.postMessage({ id, error: error.message, rejected: true });
						return;
					}
					const { result, committed } = posted;
					port.postMessage({
						id,
						result,
						committed,
						changed: committed && {
							databaseId: database.databaseId,
							projectRoot: input.projectRoot,
							topic: result.topic,
							kind: "messages",
						},
					});
				} else port.postMessage({ id, result: project.lookupHumanPost(args[0] as never) });
				return;
			}
			let target: ChannelStore | ChannelDatabase;
			if (projectMethods.has(method) && typeof projectRoot === "string") {
				let project = projects.get(projectRoot);
				if (!project) {
					project = new ChannelStore({ ...options, projectRoot, database });
					projects.set(projectRoot, project);
				}
				target = project;
			} else if (databaseMethods.has(method) && projectRoot === undefined) {
				target = database;
			} else {
				throw new Error("Unknown channel method or missing project scope");
			}
			if (target === database && method === "directory") {
				port.postMessage({ id, result: directory(database, args[0] as Parameters<typeof directory>[1]) });
				return;
			}
			if (target === database && method === "history") {
				port.postMessage({ id, result: history(database, args[0] as Parameters<typeof history>[1]) });
				return;
			}
			if (method === "post" && target instanceof ChannelStore) {
				const { message, committed } = target.postWithNotification(...(args as [never, never, never, never]));
				port.postMessage({
					id,
					result: message,
					committed,
					changed: committed && {
						databaseId: database.databaseId,
						projectRoot,
						topic: committed.message.topic,
						kind: "messages",
					},
				});
				return;
			}
			const fn = (target as unknown as Record<string, (...args: unknown[]) => unknown>)[method];
			if (!fn) throw new Error(`Channel method unavailable: ${method}`);
			const tracksDirectory =
				target instanceof ChannelStore &&
				typeof projectRoot === "string" &&
				(method === "prepareMaintenance" ||
					method === "completeMaintenance" ||
					(method === "manage" && (args[1] as { action?: string })?.action !== "list"));
			const before = tracksDirectory ? directoryState(projectRoot as string) : undefined;
			const result = fn.apply(target, args);
			const changed =
				tracksDirectory && before !== directoryState(projectRoot as string)
					? { databaseId: database.databaseId, projectRoot, kind: "directory" }
					: undefined;
			port.postMessage({ id, result, changed });
		} catch (error) {
			port.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
		}
	},
);

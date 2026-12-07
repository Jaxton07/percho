import { Duplex, PassThrough } from "node:stream";
import {
	CHANNEL_TABLE,
	executionContract,
	REMOTE_PROTOCOL_VERSION,
	type RuntimeRequest,
} from "@percho/shared";
import { createExecutionHandlers } from "../../src/execution-handlers";
import type { PiBackend } from "../../src/pi-backend";
import { RuntimeClient } from "../../src/runtime/client";
import { bindExecutionEvents } from "../../src/runtime/events";
import { RuntimeWriter, readRuntimeFrames } from "../../src/runtime/frames";
import { MutationBook } from "../../src/runtime/mutations";

/** 模拟attach桥；真实生产handler/分块编解码，不是SSH/Linux宿主证据。 */
export function runtimeLoopback(backend: PiBackend, directory: string) {
	const handlers = createExecutionHandlers(backend);
	const mutations = new MutationBook();
	mutations.beginEpoch(1);
	const requests = new PassThrough(),
		responses = new PassThrough(),
		writer = new RuntimeWriter(responses);
	let chunks = 0;
	responses.on("data", (buffer: Buffer) => {
		chunks += buffer.toString().match(/"type":"chunk"/g)?.length ?? 0;
	});
	const events: Array<{ method: string; payload: unknown }> = [];
	const client = RuntimeClient.fromStream(
		Duplex.from({ readable: responses, writable: requests }),
		(method, payload) => events.push({ method, payload }),
	);
	const reader = readRuntimeFrames(
		(value) => {
			const request = value as RuntimeRequest;
			void (async () => {
				if (request.type === "attach") {
					writer.write({
						type: "result",
						id: request.id,
						result: {
							info: {
								...executionContract(),
								protocol: REMOTE_PROTOCOL_VERSION,
								runtimeVersion: "synthetic",
								environmentId: "remote",
								instanceId: "loopback",
								canonicalAgentDir: directory,
								uid: 1,
								pid: 1,
								startedAt: 1,
							},
							epoch: 1,
						},
					});
					return;
				}
				if (request.type !== "invoke") return;
				try {
					const definition = CHANNEL_TABLE[request.method];
					const execute = () => {
						definition.validate(request.args);
						return handlers[request.method](request.args);
					};
					const validate = () => definition.validate(request.args);
					const result =
						definition.operation === "mutation"
							? await mutations.submit(
									1,
									request.mutationSeq as number,
									request.method,
									request.args,
									validate,
									execute,
								)
							: await execute();
					writer.write({ type: "result", id: request.id, result });
				} catch (error) {
					writer.write({
						type: "result",
						id: request.id,
						code: "READ_FAILED",
						error: error instanceof Error ? error.message : "Read failed",
					});
				}
			})();
		},
		() => client.close(),
	);
	requests.on("data", reader);
	const off = bindExecutionEvents(backend, (method, payload) =>
		writer.write({
			type: "event",
			method,
			payload: method === "onEvent" ? { ...(payload as object), instanceId: "loopback", epoch: 1 } : payload,
		}),
	);
	return {
		client,
		events,
		chunkCount: () => chunks,
		heartbeat: (nonce: string) => writer.write({ type: "ping", nonce, instanceId: "loopback", epoch: 1 }),
		close: () => {
			off();
			client.close();
			writer.dispose();
			requests.destroy();
			responses.destroy();
		},
	};
}

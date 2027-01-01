import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import {
	CHANNEL_TABLE,
	type EnvironmentMethod,
	type MutationReceipt,
	type MutationReference,
	REMOTE_METHOD_UNSUPPORTED,
	REMOTE_OUTCOME_UNKNOWN,
	REMOTE_PROTOCOL_VERSION,
	type RuntimeAttachment,
	type RuntimeFrame,
	type RuntimeInfo,
	type RuntimeRequest,
} from "@percho/shared";
import { RuntimeWriter, readRuntimeFrames } from "./frames";

export class RemoteMutationUnknownError extends Error {
	constructor(
		readonly operation: MutationReference,
		readonly method: EnvironmentMethod,
		readonly createdAt: number,
	) {
		super(
			`${REMOTE_OUTCOME_UNKNOWN} Remote operation outcome may be unknown; check server state before retrying (${operation.instanceId}:${operation.epoch}:${operation.sequence})`,
		);
	}
}
type RequestWithoutId<T> = T extends { id: string } ? Omit<T, "id"> : never;
interface PendingMutation {
	operation: MutationReference;
	method: EnvironmentMethod;
	createdAt: number;
}

export class RuntimeClient {
	private mutationSequence = 0;
	private readonly writer: RuntimeWriter;
	private readonly pending = new Map<
		string,
		{
			resolve: (value: unknown) => void;
			reject: (error: Error) => void;
			timer: ReturnType<typeof setTimeout>;
			mutation?: PendingMutation;
		}
	>();
	private attachment?: RuntimeAttachment;
	private closed = false;
	private lastHeartbeat = 0;
	private heartbeat?: ReturnType<typeof setInterval>;
	private constructor(
		private readonly socket: Duplex,
		private readonly onEvent: (method: string, payload: unknown) => void,
	) {
		this.writer = new RuntimeWriter(socket);
		const reader = readRuntimeFrames(
			(value) => this.receive(value as RuntimeFrame),
			(error) => socket.destroy(error),
		);
		socket.on("data", reader);
		socket.once("close", () => reader.dispose());
		const fail = () => {
			this.closed = true;
			clearInterval(this.heartbeat);
			for (const request of this.pending.values()) {
				clearTimeout(request.timer);
				request.reject(
					request.mutation
						? new RemoteMutationUnknownError(
								request.mutation.operation,
								request.mutation.method,
								request.mutation.createdAt,
							)
						: new Error("Runtime connection closed; operation outcome may be unknown"),
				);
			}
			this.pending.clear();
		};
		socket.once("close", fail);
		socket.on("error", fail);
	}
	static fromStream(
		stream: Duplex,
		onEvent: (method: string, payload: unknown) => void = () => {},
	): RuntimeClient {
		return new RuntimeClient(stream, onEvent);
	}
	static async connect(
		socketPath: string,
		onEvent: (method: string, payload: unknown) => void = () => {},
	): Promise<RuntimeClient> {
		const socket = connect(socketPath);
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", reject);
		});
		return new RuntimeClient(socket, onEvent);
	}
	private send(request: RuntimeRequest): void {
		if (this.closed) throw new Error("Runtime connection is closed");
		this.writer.write(request, request.type === "pong" || request.type === "stop");
	}
	private receive(frame: RuntimeFrame): void {
		if (frame.type === "ping") {
			const target = this.attachment;
			if (target && frame.instanceId === target.info.instanceId && frame.epoch === target.epoch) {
				this.lastHeartbeat = Date.now();
				this.send({ type: "pong", nonce: frame.nonce, instanceId: frame.instanceId, epoch: frame.epoch });
			}
			return;
		}
		if (frame.type === "event") {
			this.onEvent(frame.method, frame.payload);
			return;
		}
		if (frame.type !== "result") {
			this.socket.destroy();
			return;
		}
		const pending = this.pending.get(frame.id);
		if (!pending) return;
		this.pending.delete(frame.id);
		clearTimeout(pending.timer);
		if (frame.error)
			pending.reject(
				frame.code === "RESULT_UNAVAILABLE" && pending.mutation
					? new RemoteMutationUnknownError(
							pending.mutation.operation,
							pending.mutation.method,
							pending.mutation.createdAt,
						)
					: Object.assign(new Error(frame.error), { code: frame.code }),
			);
		else pending.resolve(frame.result);
	}

	private request(value: RequestWithoutId<RuntimeRequest>, mutation?: PendingMutation): Promise<unknown> {
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			let encoded: string;
			try {
				encoded = JSON.stringify({ ...value, id });
			} catch (error) {
				reject(error);
				return;
			}
			if (this.closed || this.socket.destroyed || !this.socket.writable) {
				reject(new Error("Runtime connection is closed; request was not queued"));
				return;
			}
			if (this.pending.size >= 128) {
				reject(new Error("Too many in-flight runtime requests"));
				return;
			}
			const timer = setTimeout(() => {
				this.pending.delete(id);
				this.socket.destroy();
				reject(
					mutation
						? new RemoteMutationUnknownError(mutation.operation, mutation.method, mutation.createdAt)
						: new Error("Runtime request timed out"),
				);
			}, 30_000);
			this.pending.set(id, { resolve, reject, timer, mutation });
			try {
				this.writer.writeEncoded(encoded, value.type === "stop" || value.type === "receipt");
				if (mutation) this.mutationSequence = mutation.operation.sequence;
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error);
			}
		});
	}

	async inspect(): Promise<RuntimeInfo> {
		return (await this.request({ type: "inspect" })) as RuntimeInfo;
	}
	async attach(clientTag: string): Promise<RuntimeAttachment> {
		const value = (await this.request({
			type: "attach",
			protocol: REMOTE_PROTOCOL_VERSION,
			clientTag,
		})) as RuntimeAttachment;
		if (!value?.info || value.info.protocol !== REMOTE_PROTOCOL_VERSION || !Number.isSafeInteger(value.epoch))
			throw new Error("Invalid runtime handshake");
		this.attachment = value;
		this.mutationSequence = 0;
		this.lastHeartbeat = Date.now();
		clearInterval(this.heartbeat);
		this.heartbeat = setInterval(() => {
			if (Date.now() - this.lastHeartbeat > 25_000)
				this.socket.destroy(new Error("Runtime heartbeat timed out"));
		}, 5000);
		this.heartbeat.unref();
		return value;
	}

	async invoke(method: EnvironmentMethod, args?: unknown): Promise<unknown> {
		const target = this.requireAttachment();
		const definition = CHANNEL_TABLE[method];
		if (definition?.scope !== "environment") throw new Error("Unknown execution method");
		// An older daemon cannot consume the mutation sequence for a method it doesn't recognize.
		if (method === "setSessionGoal" && !target.info.methods.includes(method))
			throw new Error(`${REMOTE_METHOD_UNSUPPORTED} Remote runtime does not support ${method}`);
		definition.validate(args);
		const mutation =
			definition.operation === "mutation"
				? {
						operation: {
							instanceId: target.info.instanceId,
							epoch: target.epoch,
							sequence: this.mutationSequence + 1,
						},
						method,
						createdAt: Date.now(),
					}
				: undefined;
		if (mutation && !Number.isSafeInteger(mutation.operation.sequence))
			throw new Error("Reconnect before submitting further mutations");
		return this.request(
			{
				type: "invoke",
				method,
				args,
				instanceId: target.info.instanceId,
				epoch: target.epoch,
				...(mutation ? { mutationSeq: mutation.operation.sequence } : {}),
			},
			mutation,
		);
	}
	async queryReceipt(operation: MutationReference): Promise<MutationReceipt> {
		const target = this.requireAttachment();
		if (operation.instanceId !== target.info.instanceId) return { state: "unknown" };
		return (await this.request({
			type: "receipt",
			instanceId: target.info.instanceId,
			epoch: target.epoch,
			operation,
		})) as MutationReceipt;
	}

	stop(): Promise<unknown> {
		const target = this.requireAttachment();
		return this.request({ type: "stop", instanceId: target.info.instanceId, epoch: target.epoch } as Omit<
			Extract<RuntimeRequest, { type: "stop" }>,
			"id"
		>);
	}
	private requireAttachment(): RuntimeAttachment {
		if (!this.attachment) throw new Error("Runtime client is not attached");
		return this.attachment;
	}
	close(): void {
		clearInterval(this.heartbeat);
		this.socket.destroy();
	}
}

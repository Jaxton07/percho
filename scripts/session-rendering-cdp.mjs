/** Bounded CDP client used only by isolated diagnostic runners. */
import assert from "node:assert/strict";

/** A close frame request is not proof of a completed WebSocket handshake. */
export function closeDebuggerSocket(socket, timeoutMs = 3000) {
	return new Promise((resolve) => {
		const finish = (clean) => {
			clearTimeout(timer);
			socket.removeEventListener("close", closed);
			resolve(clean);
		};
		const closed = (event) => finish(event.wasClean === true);
		const timer = setTimeout(() => finish(false), timeoutMs);
		socket.addEventListener("close", closed, { once: true });
		try {
			socket.close();
		} catch {
			finish(false);
		}
	});
}

export async function connect(port, { select, timeoutMs = 45000 } = {}) {
	const targets = await (
		await fetch(`http://127.0.0.1:${port}/json/list`, {
			signal: AbortSignal.timeout(timeoutMs),
		})
	).json();
	const target = select ? targets.find(select) : (targets.find((t) => t.type === "page") ?? targets[0]);
	assert(target?.webSocketDebuggerUrl, "Missing CDP target");
	const ws = new WebSocket(target.webSocketDebuggerUrl),
		pending = new Map();
	let sequence = 0;
	ws.addEventListener("message", ({ data }) => {
		const msg = JSON.parse(String(data)),
			p = pending.get(msg.id);
		if (!p) return;
		pending.delete(msg.id);
		clearTimeout(p.timer);
		msg.error ? p.reject(new Error(`${p.method}: ${msg.error.message}`)) : p.resolve(msg.result);
	});
	await new Promise((r, j) => {
		const timer = setTimeout(() => {
			ws.close();
			j(new Error("CDP connection timed out"));
		}, timeoutMs);
		ws.addEventListener(
			"open",
			() => {
				clearTimeout(timer);
				r();
			},
			{ once: true },
		);
		ws.addEventListener(
			"error",
			(error) => {
				clearTimeout(timer);
				j(error);
			},
			{ once: true },
		);
	});
	ws.addEventListener("close", () => {
		for (const p of pending.values()) {
			clearTimeout(p.timer);
			p.reject(new Error("CDP closed"));
		}
		pending.clear();
	});
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const id = ++sequence,
				timer = setTimeout(() => {
					pending.delete(id);
					reject(Object.assign(new Error(`CDP timeout: ${method}`), { code: "CDP_TIMEOUT" }));
				}, timeoutMs);
			pending.set(id, { resolve, reject, timer, method });
			ws.send(JSON.stringify({ id, method, params }));
		});
	return {
		send,
		on: (method, callback) => {
			const listener = ({ data }) => {
				const message = JSON.parse(String(data));
				if (message.method === method) callback(message.params);
			};
			ws.addEventListener("message", listener);
			return () => ws.removeEventListener("message", listener);
		},
		close: () => ws.close(),
		closeAndWait: () => closeDebuggerSocket(ws),
		eval: async (expression) => {
			const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
			if (r.exceptionDetails)
				throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
			return r.result?.value;
		},
	};
}

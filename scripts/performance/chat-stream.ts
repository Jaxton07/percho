import assert from "node:assert/strict";
import {
	type AgentSessionEvent,
	buildChatRows,
	type ChatRowsProjection,
	createChatRowsProjector,
	deriveTurnChanges,
	deriveTurnTimings,
	emptyTranscript,
	reduceEvent,
	type UIMessage,
} from "@percho/shared";
import { arrayItemView } from "../../packages/desktop/src/renderer/src/components/chat/array-item-view";
import {
	buildRailLayout,
	type RailNode,
	railNodes,
	railWithLiveReply,
	sameMarkers,
	turnsInView,
} from "../../packages/desktop/src/renderer/src/components/chat/message-rail";
import {
	estimateReadingAnchor,
	resolveReadingAnchor,
} from "../../packages/desktop/src/renderer/src/components/chat/reading-anchor";
import {
	RowPositions,
	type RowShape,
	syncChatRowPositions,
} from "../../packages/desktop/src/renderer/src/components/chat/row-positions";

const DELTAS = [
	" and then",
	" `read`",
	" inspected the result",
	"\n\nNext:",
	" summarize",
	" the changes",
	" in context",
	".",
];
const NOW = 123_000;
const GAP = 24;
const user = (i: number): UIMessage => ({
	kind: "user",
	id: `u${i}`,
	entryId: `e${i}`,
	text: `Question ${i}`,
	images: [],
	timestamp: i * 1000,
});
const reply = (i: number): UIMessage => ({
	kind: "assistant",
	id: `a${i}`,
	text: `Historical answer ${i}`,
	thinking: "Examining the request",
	tools: [],
	timestamp: i * 1000 + 500,
});
function counted<T>(items: readonly T[], visit: () => void): readonly T[] {
	return new Proxy(items, {
		get(target, key, receiver) {
			if (typeof key === "string" && /^\d+$/.test(key)) visit();
			return Reflect.get(target, key, receiver);
		},
	});
}

const event = (type: string, value: Record<string, unknown> = {}) =>
	({ type, ...value }) as AgentSessionEvent;
const delta = (text: string) =>
	event("message_update", { assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: text } });

function workload(history: number) {
	const older = [user(-1), reply(-1)];
	const messages = Array.from({ length: history / 2 }, (_, i) => [user(i), reply(i)])
		.flat()
		.concat(user(history / 2));
	let current = { ...emptyTranscript(), messages };
	const step = (type: string, value?: Record<string, unknown>) => {
		current = reduceEvent(current, event(type, value));
	};
	step("agent_start");
	step("message_start", { message: { role: "assistant" } });
	step("auto_retry_start", { attempt: 1, maxAttempts: 3, delayMs: 1000 });
	const retry = current;
	assert.ok(retry.retrying);
	current = reduceEvent(current, delta("  "));
	assert.ok(current.retrying);
	const whitespace = current;
	const streaming = current.streaming;
	assert.ok(streaming);
	const run = { key: "scout", agent: "scout", status: "running" as const };
	const tool = {
		key: "tool",
		id: "tc",
		name: "subagent",
		args: "{}",
		output: "",
		state: "running" as const,
		blockIndex: 0,
	};
	current = {
		...current,
		streaming: {
			...streaming,
			tools: [tool],
			subagentRuns: [run],
			subagentByToolCallId: { tc: { start: 0, count: 1, blockIndex: 0 } },
		},
	};
	const grouping = current;
	current = reduceEvent(current, delta("I looked at the files"));
	assert.equal(current.retrying, null);
	const firstBody = current;
	const bodySteps = DELTAS.map((text) => {
		current = reduceEvent(current, delta(text));
		return current;
	});
	const activeKey = streaming.id;
	const prepended = { ...current, messages: [...older, ...messages] };
	assert.ok(prepended.streaming);
	current = {
		...prepended,
		streaming: {
			...prepended.streaming,
			tools: [{ ...tool, state: "done" }],
			subagentRuns: [{ ...run, status: "done" }],
		},
	};
	const toolDone = current;
	assert.ok(current.streaming);
	step("turn_end", {
		message: { role: "assistant", content: [{ type: "text", text: current.streaming.text }] },
	});
	step("agent_end");
	const finalized = current;
	const withdrawn = { ...finalized, messages: finalized.messages.slice(0, -2) };
	const branch = { ...withdrawn, messages: [user(10001), reply(10001)] };
	const navigation = [...older, ...messages].flatMap((message) =>
		message.kind === "user" && message.entryId
			? [
					{
						entryId: message.entryId,
						ordinal: message.timestamp / 1000,
						excerpt: message.text,
						timestamp: message.timestamp,
						images: 0,
					},
				]
			: [],
	);
	return {
		setup: [retry, whitespace, grouping, firstBody] as const,
		bodySteps,
		changes: [prepended, toolDone, finalized, withdrawn, branch] as const,
		activeKey,
		navigation,
	};
}

function makeProjection(
	mode: "full" | "incremental",
	history: number,
	navigation: ReturnType<typeof workload>["navigation"],
) {
	const work = {
		mode,
		history,
		deltas: 0,
		messages: 0,
		shapes: 0,
		positionReads: 0,
		navigationRows: 0,
		markerReads: 0,
	};
	let measure = false;
	const positions = new (class extends RowPositions {
		override sync(shapes: readonly RowShape[]): void {
			super.sync(
				counted(shapes, () => {
					if (measure) work.positionReads++;
				}),
			);
		}
	})(GAP);
	const projectRows = createChatRowsProjector("bench");
	let lastLayout: ChatRowsProjection["layout"] | undefined;
	let rail: ReturnType<typeof buildRailLayout> | undefined;
	let observedMessages: UIMessage[];
	let options: Parameters<typeof buildChatRows>[3];
	let lastMessages: UIMessage[];
	let lastRunEnd: number | undefined;
	let previousNodes: readonly RailNode[] = [];
	let elapsed = 0;
	const project = (state: ReturnType<typeof emptyTranscript>, measured = false) => {
		measure = measured;
		if (measure) work.deltas++;
		if (lastMessages !== state.messages) {
			// Keep the same observed array identity over the whole stream, just like the store.
			observedMessages = counted(state.messages, () => {
				if (measure) work.messages++;
			}) as UIMessage[];
		}
		if (lastMessages !== state.messages || lastRunEnd !== state.runEndedAt) {
			lastMessages = state.messages;
			lastRunEnd = state.runEndedAt;
			options = {
				turnChanges: deriveTurnChanges(lastMessages),
				turnTimings: deriveTurnTimings(lastMessages, lastRunEnd),
			};
		}
		const input = { ...state, messages: observedMessages };
		const start = performance.now();
		const { layout, body }: ChatRowsProjection =
			mode === "full"
				? { layout: buildChatRows(input, "bench", NOW, options) }
				: projectRows(input, NOW, options);
		const rows = body ? arrayItemView(layout, body.index, body.row) : layout;
		if (lastLayout !== layout) {
			syncChatRowPositions(
				positions,
				counted(layout, () => {
					if (measure) work.shapes++;
				}),
			);
			lastLayout = layout;
			rail =
				mode === "incremental"
					? buildRailLayout(
							counted(layout, () => {
								if (measure) work.navigationRows++;
							}),
							navigation,
						)
					: undefined;
			if (rail)
				rail = {
					...rail,
					nodes: counted(rail.nodes, () => {
						if (measure) work.markerReads++;
					}) as RailNode[],
				};
		}
		const nodes = rail
			? railWithLiveReply(rail, body)
			: railNodes(
					counted(rows, () => {
						if (measure) work.navigationRows++;
					}),
					navigation,
				);
		sameMarkers(
			previousNodes,
			rail
				? nodes
				: counted(nodes, () => {
						if (measure) work.markerReads++;
					}),
		);
		previousNodes = nodes;
		if (measure) elapsed += performance.now() - start;
		measure = false;
		return {
			rows,
			nodes,
			positions,
			messagesById: new Map(state.messages.map((message) => [message.id, message])),
		};
	};
	return { project, positions, result: () => ({ ...work, observedMs: Number(elapsed.toFixed(2)) }) };
}

function run(history: number) {
	const { setup, bodySteps, changes, activeKey, navigation } = workload(history);
	const full = makeProjection("full", history, navigation);
	const opt = process.argv.includes("--full") ? null : makeProjection("incremental", history, navigation);
	const { positions } = full;
	const project = (state: ReturnType<typeof emptyTranscript>, measure = false) => {
		const reference = full.project(state, measure);
		if (opt) {
			const actual = opt.project(state, measure);
			assert.deepEqual(actual.rows, reference.rows);
			assert.deepEqual(actual.nodes, reference.nodes);
			assert.equal(actual.positions.total(), reference.positions.total());
			assert.deepEqual(
				actual.rows.map(({ key }, i) => [actual.positions.indexOfKey(key), actual.positions.offsetOf(i)]),
				reference.rows.map(({ key }, i) => [
					reference.positions.indexOfKey(key),
					reference.positions.offsetOf(i),
				]),
			);
			const anchorIndex = reference.positions.indexOfKey("a4");
			if (anchorIndex >= 0) {
				const top = reference.positions.offsetOf(anchorIndex) + 7;
				const anchor = estimateReadingAnchor(reference, top);
				assert.ok(anchor);
				assert.deepEqual(estimateReadingAnchor(actual, top), anchor);
				assert.equal(resolveReadingAnchor(anchor, actual, true), anchor.key);
			}
		}
		return reference;
	};
	const retry = project(setup[0]);
	const whitespace = project(setup[1]);
	assert.deepEqual(retry.rows, whitespace.rows);
	assert.ok(project(setup[2]).rows.some((row) => row.kind === "streamingSubagents"));
	const firstBody = project(setup[3]);
	assert.ok(firstBody.rows.some((row) => row.key === activeKey && row.kind === "message" && row.streaming));
	const anchorIndex = positions.indexOfKey("a4");
	positions.setHeight("a4", 139);
	opt?.positions.setHeight("a4", 139);
	const top = positions.offsetOf(anchorIndex) + 7;
	const anchor = estimateReadingAnchor(firstBody, top);
	assert.equal(anchor?.key, "a4");
	for (const [i, state] of bodySteps.entries()) {
		// ResizeObserver can report changing live-body heights without a structural sync.
		positions.setHeight(activeKey, 55 + i * 19);
		opt?.positions.setHeight(activeKey, 55 + i * 19);
		const projected = project(state, true);
		assert.equal(projected.rows[positions.indexOfKey(activeKey)]?.key, activeKey);
		assert.equal(estimateReadingAnchor(projected, top)?.key, anchor.key);
		assert.ok(turnsInView(projected.nodes, anchorIndex, anchorIndex));
	}
	const prepended = project(changes[0]);
	assert.equal(prepended.nodes[0]?.entryId, "e-1");
	const toolDone = project(changes[1]);
	assert.ok(toolDone.rows.some((row) => row.kind === "streamingSubagents" && row.runs[0]?.status === "done"));
	const finalized = project(changes[2]);
	assert.ok(finalized.rows.some((row) => row.key === activeKey && row.kind === "message" && !row.streaming));
	assert.equal(resolveReadingAnchor(anchor, finalized, true), anchor.key);
	assert.equal(positions.heightOf(positions.indexOfKey(anchor.key)), 139);
	assert.equal(positions.heightOf(positions.indexOfKey(activeKey)), 55 + (DELTAS.length - 1) * 19);
	assert.ok(project(changes[3]).rows.length < finalized.rows.length);
	assert.equal(resolveReadingAnchor(anchor, project(changes[4]), false), undefined);
	const incremental = opt?.result();
	if (incremental) {
		assert.equal(incremental.messages, 0);
		assert.equal(incremental.shapes, 0);
		assert.equal(incremental.positionReads, 0);
		assert.equal(incremental.navigationRows, 0);
		assert.equal(incremental.markerReads, DELTAS.length * 2); // one live preview lookup and one replacement check per delta
	}
	return incremental ? [full.result(), incremental] : [full.result()];
}

console.log("Chat projection over identical body deltas (work counts; instrumented CPU ms, not FPS)");
console.table([100, 1000, 5000].flatMap(run));

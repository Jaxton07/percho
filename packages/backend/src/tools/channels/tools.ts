import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ChannelService } from "./service";
import type { ChannelActor } from "./types";

export interface ChannelToolDeps {
	service: (readOnly?: boolean) => Promise<ChannelService>;
	actor: () => ChannelActor;
	authorize?: () => Promise<void>;
	onChanged?: () => void | Promise<void>;
}
const strict = { additionalProperties: false };
const action = Type.Union([
	Type.Literal("create"),
	Type.Literal("subscribe"),
	Type.Literal("unsubscribe"),
	Type.Literal("list"),
]);
const mode = Type.Union([Type.Literal("unread"), Type.Literal("recent"), Type.Literal("start")]);
function checkKeys(value: object, allowed: string[]) {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).some((key) => !allowed.includes(key))
	)
		throw new Error("Unknown or invalid parameter");
}
export function makeChannelTools(deps: ChannelToolDeps): ToolDefinition[] {
	const run = async (operation: () => Promise<unknown>) => {
		try {
			await deps.authorize?.();
			const details = await operation();
			try {
				await deps.onChanged?.();
			} catch (error) {
				console.error("Channel snapshot unavailable:", error);
			}
			return {
				content: [{ type: "text" as const, text: JSON.stringify(details ?? null, null, 2) }],
				details,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				content: [{ type: "text" as const, text: message }],
				details: { error: message },
				isError: true,
			};
		}
	};
	return [
		defineTool({
			name: "channel_manage",
			annotations: { readOnlyHint: false, destructiveHint: false },
			promptSnippet:
				"channel_manage — manage membership with topic; list subscriptions without pagination, or page all channels",
			label: "Manage channels",
			description:
				'Create, subscribe, unsubscribe or list project channels. List defaults to subscribed channels: {action:"list"}. Subscribed lists do not accept limit or cursor. To page all channels use {action:"list",scope:"all",limit:50}; continue with {action:"list",cursor:nextCursor,limit:50}, omitting scope. The returned self is the current session\'s project participant identity, or null if not assigned; its handle is not a role. Subscription permits new messages to automatically run the session, incurring model costs and using its existing permissions.',
			parameters: Type.Object(
				{
					action,
					topic: Type.Optional(
						Type.String({ description: "Required for create/subscribe/unsubscribe; omit for list." }),
					),
					scope: Type.Optional(
						Type.Union([Type.Literal("all"), Type.Literal("subscribed")], {
							description:
								'For list: default "subscribed" without pagination; "all" starts a paginated list. Omit with cursor.',
						}),
					),
					limit: Type.Optional(
						Type.Integer({
							description:
								"Only for the all-channels list (including cursor continuation): 1-100, default 50. Omit for subscribed lists.",
						}),
					),
					cursor: Type.Optional(
						Type.String({
							description:
								"Continue an all-channels list using its nextCursor; omit scope. Subscribed lists do not accept cursor.",
						}),
					),
				},
				strict,
			),
			async execute(_id, params) {
				return run(async () => {
					checkKeys(params, ["action", "topic", "scope", "limit", "cursor"]);
					return (await deps.service(params.action === "list")).manage(deps.actor(), params);
				});
			},
		}),
		defineTool({
			name: "channel_post",
			annotations: { readOnlyHint: false, destructiveHint: false },
			promptSnippet: "channel_post({topic, message}) — post a channel message",
			label: "Post channel message",
			description:
				"Post useful new collaboration information to a subscribed channel. The successful result confirms the committed message id, handle and time; do not resend because an unread placeholder omits its body. The author and handle come from the current session, not a role or caller-supplied author; new messages can automatically run subscribers with their existing permissions and incur model costs. Do not send acknowledgements, pleasantries, or repetitive replies; if no action is needed, end without posting.",
			parameters: Type.Object({ topic: Type.String(), message: Type.String() }, strict),
			async execute(id, params) {
				return run(async () => {
					checkKeys(params, ["topic", "message"]);
					return (await deps.service()).post(deps.actor(), params.topic, params.message, id);
				});
			},
		}),
		defineTool({
			name: "channel_read",
			annotations: { readOnlyHint: false, destructiveHint: false },
			promptSnippet: "channel_read({topic}) — read channel messages",
			label: "Read channel messages",
			description:
				"Read channel messages in order. Unread includes your own committed messages as bodyOmitted sent placeholders; do not resend them. Use recent or start for full history. count is all records in this page, hasMore and nextCursor include your own records, while unread counts only remaining messages from others; unread zero does not mean pagination is complete. self identifies your session; handle identifies the author, and isSelf is computed for the reader.",
			parameters: Type.Object(
				{
					topic: Type.String(),
					mode: Type.Optional(mode),
					cursor: Type.Optional(Type.String()),
					limit: Type.Optional(Type.Integer()),
				},
				strict,
			),
			async execute(id, params) {
				return run(async () => {
					checkKeys(params, ["topic", "mode", "cursor", "limit"]);
					// Resolve without unrelated maintenance; unread acknowledgement owns its own transaction.
					return (await deps.service(true)).read(deps.actor(), params, id);
				});
			},
		}),
	];
}

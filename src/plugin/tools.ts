/**
 * The `desk_*` tools, which forward to the service, and which only sessions with desk mode on get to see. A tool's
 * failure reaches the model as its error: what the desk refused, worded (`wording.ts`), or why the service can't be
 * reached.
 */
import type { Plugin } from "@opencode/plugin/effect";
import { Tool } from "@opencode/schema/tool";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Agent, Question } from "../api/api";
import { EntryId, Priority, SessionID } from "../model/entry";
import { Refusal } from "../model/errors";
import { refusal } from "../model/wording";
import type { Calls } from "./calls";
import * as Connection from "./connection";
import type { Modes } from "./modes";
import * as Sessions from "./sessions";

/**
 * The desk's rules, in the system prompt of every request a session in desk mode makes (its subagents' too): their one
 * source. The system prompt is always there, unlike the desk-mode notice (one message, gone from a big session's window
 * or compacted away), and it's what agents follow, unlike a tool's result (data): with the rules only in those, agents
 * retold nearly every post in chat. It's the same text every request, so the prompt cache keeps it.
 */
const inDeskMode = `Desk mode is on: the user reads and answers on the desk; chat is for what isn't there.
- Everything for the user goes on the desk: questions, decisions, reviews, what you tell them, and replies. A reply to an entry goes on that entry; a reply to something they said in chat is a new entry, unless they ask for it in chat.
- One entry per question or decision. A reply that raises several things gets a follow-up for each.
- Your entry stays on the user's desk until you mark it done. Once their answer is applied (the code changed, the issue filed, the decision recorded) or needs nothing more, mark it done in the same turn.
- In chat to the user, name a post by its title, and add only what you do next or wait on, in a sentence or two. A subagent's final message goes to the agent that started it: report fully there.
- The user's answers arrive as messages in this session, one \`## <id>\` section per entry. \`Resolved by the user\` means they marked it done instead of answering: nothing to acknowledge.`;

export interface Context extends Pick<Plugin.Context, "tool" | "session"> {}

const media =
	"Markdown, with code fences, ```mermaid diagrams, and images, GIFs and video by image syntax (![alt](path)). Link files by path relative to the session's directory.";

const described = <S extends Schema.Top>(schema: S, description: string) => schema.annotate({ description });

const isRefusal = Schema.is(Refusal);

/** What the tools use: the service, desk mode, and a session's top-level session. */
export interface Desk {
	readonly calls: Calls;
	readonly modes: Modes;
	readonly getRootSessionId: (sessionID: SessionID) => Effect.Effect<SessionID, Sessions.Failure>;
}

/** A tool as the editor takes any of them, its input's type checked against its schema here. */
const define = <Input extends Tool.ValueSchema>(info: Tool.Info<Input, undefined>): Tool.Info => info;

/** The tools, for `ctx` and `desk`. */
const tools = (ctx: Context, desk: Desk) => {
	const { service } = desk.calls;
	const { getRootSessionId } = desk;

	/** The calling agent, as the service is told: its top-level session (whose desk it is), and where that works. */
	const agent = Effect.fnUntraced(function* (sessionID: SessionID) {
		const session = yield* Sessions.get(ctx, yield* getRootSessionId(sessionID));
		const out: Agent = { _tag: "Agent", session: session.id, directory: session.location.directory };
		return out;
	});

	/** Runs a tool for a session with the desk on; any failure reaches the model as the tool's error. */
	const tool = <I, E>(run: (input: I, sessionID: SessionID) => Effect.Effect<string, E>) =>
		Effect.fnUntraced(
			function* (input: I, context: Tool.Context) {
				yield* desk.calls.available;
				if (!(yield* desk.modes.on(context.sessionID))) {
					return yield* new Tool.Error({
						message: "The desk is off for this session; the user turns it on with /desk-mode.",
					});
				}

				return { content: yield* run(input, context.sessionID) };
			},
			Effect.mapError((error) =>
				error instanceof Tool.Error
					? error
					: new Tool.Error({
							message: isRefusal(error) ? refusal(error) : Connection.errorMessage(error),
						}),
			),
		);

	return [
		define({
			name: "desk_ask",
			description: `Post on the desk. Each top-level session has its own desk, shared with its subagents. Rarer tools, found with Code Mode's search: desk_adopt (file an entry under another), desk_prioritize, desk_claim (take over a gone session's desk). ${media}`,
			input: Schema.Struct({
				title: described(Schema.String, "One line: the question itself."),
				body: described(Schema.String, "Context, options and your recommendation, in Markdown."),
				labels: Schema.optional(described(Schema.Array(Schema.String), "Short topic tags, e.g. glossary, ux.")),
				parent: Schema.optional(
					described(
						EntryId,
						"The entry this follows up on, on this desk: how you reply to an entry, unless it's the user's question (desk_answer).",
					),
				),
				priority: Schema.optional(
					described(
						Priority,
						"critical (blocking work right now), high, normal or low; the user sees higher first. Default: the parent's.",
					),
				),
			}),
			options: { codemode: false },
			execute: tool(
				Effect.fnUntraced(function* (question: Question, sessionID) {
					const by = yield* agent(sessionID);
					const asked = yield* service((api) => api.ask({ payload: { by, question } }));
					return `Asked ${asked.id}${asked.parent === null ? "" : `, under ${asked.parent}`}.`;
				}),
			),
		}),
		define({
			name: "desk_adopt",
			description:
				"File a top-level entry under another, e.g. one that turned out to belong to an earlier thread. Only once: an entry's parent never changes after that.",
			input: Schema.Struct({
				id: EntryId,
				parent: described(EntryId, "The entry to file it under; not inside the entry's own subtree."),
			}),
			// Rarely needed: in Code Mode, out of every request's tool list (`desk_ask` names it).
			options: { codemode: true },
			execute: tool((input: { id: EntryId; parent: EntryId }) =>
				service((api) => api.adopt({ payload: input })).pipe(Effect.as(`Filed ${input.id} under ${input.parent}.`)),
			),
		}),
		define({
			name: "desk_answer",
			description:
				"Answer the user's own question on the desk (Markdown, as in desk_ask). To reply to an entry of yours, use desk_ask with it as parent.",
			input: Schema.Struct({ id: EntryId, body: described(Schema.String, "The answer, in Markdown.") }),
			options: { codemode: false },
			execute: tool((input: { id: EntryId; body: string }, sessionID) =>
				Effect.flatMap(agent(sessionID), (by) => service((api) => api.answer({ payload: { by, ...input } }))).pipe(
					Effect.as(`Answered ${input.id}.`),
				),
			),
		}),
		define({
			name: "desk_resolve",
			description:
				"Mark one of your own entries done, once its outcome is applied (glossary, ADR, issue, code). Refused while anything below it is unresolved; the error lists those ids.",
			input: Schema.Struct({ id: EntryId }),
			options: { codemode: false },
			execute: tool((input: { id: EntryId }, sessionID) =>
				Effect.flatMap(agent(sessionID), (by) => service((api) => api.resolve({ payload: { by, id: input.id } }))).pipe(
					Effect.as(`Resolved ${input.id}.`),
				),
			),
		}),
		define({
			name: "desk_prioritize",
			description: "Change an entry's priority; the user sees higher first. With subtree, everything below it too.",
			input: Schema.Struct({ id: EntryId, priority: Priority, subtree: Schema.optional(Schema.Boolean) }),
			// Rarely needed: in Code Mode, out of every request's tool list (`desk_ask` names it).
			options: { codemode: true },
			execute: tool((input: { id: EntryId; priority: Priority; subtree?: boolean | undefined }) =>
				service((api) =>
					api.prioritize({ payload: { id: input.id, priority: input.priority, subtree: input.subtree ?? false } }),
				).pipe(Effect.as(`Set ${input.id} to ${input.priority}${input.subtree ? " (with everything below it)" : ""}.`)),
			),
		}),
		define({
			name: "desk_list",
			description:
				"Show this session's desk: every unresolved entry, one line each, or with id, that entry in full. Ids are full UUIDs; the user may paste one.",
			input: Schema.Struct({ id: Schema.optional(EntryId) }),
			options: { codemode: false },
			execute: tool((input: { id?: EntryId | undefined }, sessionID) =>
				Effect.flatMap(getRootSessionId(sessionID), (session) =>
					service((api) => api.list({ query: { session, id: input.id } })),
				),
			),
		}),
		define({
			name: "desk_claim",
			description:
				"Take over the desk of a session that's gone (the page shows it as unknown): its entries become this session's, and their answers come here. Refused while that session is in desk mode.",
			input: Schema.Struct({ from: described(SessionID, "The session whose desk to take over (ses_…).") }),
			// Rarely needed: in Code Mode, out of every request's tool list (`desk_ask` names it).
			options: { codemode: true },
			execute: tool((input: { from: SessionID }, sessionID) =>
				Effect.flatMap(agent(sessionID), (by) =>
					service((api) => api.claim({ payload: { by, from: input.from } })).pipe(
						Effect.map((count) => `Claimed ${count} ${count === 1 ? "entry" : "entries"} from ${input.from}'s desk.`),
					),
				),
			),
		}),
	];
};

/**
 * Registers the tools, and hides them from sessions with desk mode off.
 *
 * OpenCode's tools aren't per session: `tool.transform` registers them for every session of this OpenCode at once
 * (and `tool.reload` runs every transform again, for all of them), so there's no adding a session's tools when it
 * turns desk mode on. What each model request offers is per session, though: the session's `context` hook gets that
 * request's tools, and takes the desk's out of them while the session's desk mode is off. A tool called anyway
 * refuses (`tool` above).
 */
export const register = Effect.fn("register")(function* (ctx: Context, desk: Desk) {
	const all = tools(ctx, desk);
	yield* ctx.tool.transform((editor) => {
		for (const one of all) editor.add(one);
	});
	const names = all.map((one) => one.name);

	// `tool.transform`'s callback receives only the editor, no session or request, and builds this instance's one tool
	// list (run again on `tool.reload`): registering per desk-mode change would add or remove the tools for every session
	// of the directory. The `context` hook is the only place that's per session and per request.
	yield* ctx.session.hook("context", (event) =>
		Effect.map(
			Effect.orElseSucceed(desk.modes.on(event.sessionID), () => false),
			(on) => {
				// The hook's request is edited in place: that's how OpenCode's hooks answer.
				if (on) event.system.push({ type: "text", text: inDeskMode });
				else for (const name of names) delete event.tools[name];
			},
		),
	);
});

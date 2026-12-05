/**
 * The desk's requests and responses: one declared HTTP API (`effect/http-api`), `DeskHttpApi`, under `/api`, which the
 * service serves and both kinds of client call, checked against these schemas on both sides: the page (the user's
 * desk) and the plugin instances (the agents' tools). What the live connection carries instead (the plugin's
 * `attach`, the page's `view`) is `DeskApi`'s (`api.ts`), a WebSocket.
 *
 * What the desk refuses comes back as a typed `Refusal` (status 409), worded by the client (`wording.ts`). The
 * caller is named in each request whose rules depend on who's calling (`by`), as `api.ts` says. Its version is a hash
 * of its code, with `api.ts`'s (`protocol.ts`).
 *
 * The user's drafts go as one `multipart/form-data` POST (`api.ts`'s `Reply`), so their files stream to disk whatever their
 * size: its `reply` field is that `Reply`, as JSON, first; each file follows as a part named by its attachment id
 * (the filename its name). The generated client takes that as a `FormData`.
 */
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";
import { EntryId, Priority, SessionID } from "../model/entry";
import { Refusal } from "../model/errors";
import { Agent, Caller, Question, Replied } from "./api";

/** Where the API lives: everything under it is the service's, not the page's (`routes.ts`). */
export const apiPath = "/api";

/** What every request that can refuse answers: a {@link Refusal}, with the status 409 (Conflict). */
const refused = Refusal.pipe(HttpApiSchema.status(409));

/**
 * The user's drafts and their files, as the service takes them: not decoded by the API (the files stream), but read
 * part by part by the handler, `reply` first. See the module's note for the form.
 */
export const ReplyForm = Schema.Unknown.pipe(HttpApiSchema.asMultipartStream());

const post = HttpApiEndpoint.post;
const none = HttpApiSchema.NoContent;

export const DeskGroup = HttpApiGroup.make("desk", { topLevel: true }).add(
	/** An agent asks, on its session's desk. */
	post("ask", "/ask", {
		payload: Schema.Struct({ by: Agent, question: Question }),
		success: Schema.Struct({ id: EntryId, parent: Schema.NullOr(EntryId), url: Schema.URLFromString }),
		error: refused,
	}),
	/** An agent answers the user's question; the user answers with their drafts ({@link ReplyForm}). */
	post("answer", "/answer", {
		payload: Schema.Struct({ by: Agent, id: EntryId, body: Schema.String }),
		success: none,
		error: refused,
	}),
	/** The asker marks their question done. */
	post("resolve", "/resolve", { payload: Schema.Struct({ by: Caller, id: EntryId }), success: none, error: refused }),
	post("adopt", "/adopt", { payload: Schema.Struct({ id: EntryId, parent: EntryId }), success: none, error: refused }),
	post("prioritize", "/prioritize", {
		payload: Schema.Struct({ id: EntryId, priority: Priority, subtree: Schema.Boolean }),
		success: none,
		error: refused,
	}),
	/** An agent's session takes over `from`'s desk: every entry of `from` becomes its. Returns how many. */
	post("claim", "/claim", {
		payload: Schema.Struct({ by: Agent, from: SessionID }),
		success: Schema.Int,
		error: refused,
	}),
	/** `session`'s desk as text, or one entry in full. */
	HttpApiEndpoint.get("list", "/list", {
		query: { session: SessionID, id: Schema.optional(EntryId) },
		success: Schema.String,
		error: refused,
	}),
	/** The page of `session`'s desk. */
	HttpApiEndpoint.get("page", "/page", {
		query: { session: SessionID },
		success: Schema.Struct({ url: Schema.URLFromString }),
	}),
	/** The user gives up on delivering an entry's undelivered text (with the rest of its message); the text stays. */
	post("discard", "/discard", { payload: Schema.Struct({ entry: EntryId }), success: none, error: refused }),
	/**
	 * The user's drafts, sent. Answers {@link Replied}, or a {@link Refusal} (409); a form that isn't a reply is a 400.
	 */
	post("reply", "/reply", { payload: ReplyForm, success: Replied, error: [refused, HttpApiError.BadRequest] }),
);

export const DeskHttpApi = HttpApi.make("desk").add(DeskGroup).prefix(apiPath);

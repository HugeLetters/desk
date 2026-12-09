/**
 * What the service does for its clients' requests (`api.ts`, `http-api.ts`), the page's and the plugins' alike, in
 * terms of the desk and the sessions its desks belong to. The HTTP API (`http.ts`) and the RPC server (`rpc.ts`) only
 * carry these; the RPC server adds the bridge into OpenCode.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import type * as Multipart from "effect/http/Multipart";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { party, type Replied, Reply, View } from "../../api/api";
import type { DeskGroup } from "../../api/http-api";
import { deskPath, entryPath, link, serviceUrl } from "../../api/routes";
import { type Entry, SessionID, type Unreadable, waitingFor } from "../../model/entry";
import { DeskInUse, type Refusal } from "../../model/errors";
import type { RelativePath } from "../../model/paths";
import { Failures } from "../delivery/delivery";
import { Desk } from "../desk";
import { OpenCode } from "../opencode/opencode";
import { Sessions } from "../opencode/sessions";
import { Storage } from "../storage/storage";

const sameView = Schema.toEquivalence(View);

type Endpoints = (typeof DeskGroup)["endpoints"];

/** What an endpoint takes: its payload, or its query. */
type Input<E> = [HttpApiEndpoint.Payload<E>] extends [never]
	? HttpApiEndpoint.Query<E>["Type"]
	: HttpApiEndpoint.Payload<E>["Type"];

/** The request `Tag`, as `DeskGroup` defines it: its input, flat, and what it answers or refuses. */
type Handler<Tag extends Exclude<keyof Endpoints, "reply">, E = Endpoints[Tag]> = (
	input: Input<E>,
) => Effect.Effect<
	HttpApiEndpoint.Success<E>["Type"],
	Exclude<HttpApiEndpoint.Error<E>["Type"], HttpApiError.BadRequest>
>;

const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(Reply));

export class Api extends Context.Service<
	Api,
	{
		/** The service's page. */
		readonly url: URL;
		readonly ask: Handler<"ask">;
		readonly adopt: Handler<"adopt">;
		readonly answer: Handler<"answer">;
		readonly resolve: Handler<"resolve">;
		readonly prioritize: Handler<"prioritize">;
		readonly list: Handler<"list">;
		readonly page: Handler<"page">;
		readonly claim: Handler<"claim">;
		readonly view: (session: string | undefined) => Stream.Stream<View>;
		readonly discard: Handler<"discard">;
		/**
		 * The user's drafts and their files, as the multipart parts of one request (`http-api.ts`'s `Reply`): the
		 * `reply` field, and a file named by each attachment's id. Each file is streamed to disk as it comes, never
		 * whole in memory, so no size limit but the disk's; then the desk takes the drafts. A request that's malformed,
		 * cut off or refused leaves no files behind. The pages see the change on their views.
		 */
		readonly reply: (
			parts: Stream.Stream<Multipart.Part, Multipart.MultipartError>,
		) => Effect.Effect<typeof Replied.Type, Refusal | HttpApiError.BadRequest>;
	}
>()("desk/Api") {
	/** Needs the page's `HttpServer`, for its URL (`http://127.0.0.1:<port>/`). */
	static get layer() {
		return Layer.effect(
			Api,
			Effect.gen(function* () {
				const server = yield* HttpServer.HttpServer;
				if (server.address._tag === "UnixPathAddress")
					return yield* Effect.die("the desk service listens on a TCP port");

				const url = serviceUrl(server.address.port);
				const desk = yield* Desk;
				const sessions = yield* Sessions;
				const opencode = yield* OpenCode;
				const failures = yield* Failures;
				const storage = yield* Storage;

				/** `session`'s desk: `session` is a top-level session's id (the page's URL). */
				const view = Effect.fn("view")(function* (
					session: string | undefined,
					entries: ReadonlyArray<Entry>,
					unreadable: ReadonlyArray<Unreadable>,
				) {
					const bySession = Arr.groupBy(entries, (entry): string => entry.session);
					const name = (id: string, mine: ReadonlyArray<Entry>) =>
						Effect.map(
							// The folder its latest entry was asked from, for a session OpenCode doesn't know.
							sessions.name(SessionID.make(id), mine.at(-1)?.directory ?? undefined),
							(name) => ({ session: id, ...name }),
						);
					const deskMode = yield* opencode.inDeskMode;

					// A desk is a session's entries; a session in desk mode has one even before its first entry, so it's
					// listed from the start (empty), and one with unresolved entries stays listed after it leaves desk mode.
					const groups: ReadonlyArray<readonly [string, ReadonlyArray<Entry>]> = [
						...Object.entries(bySession),
						...deskMode.filter((id) => !(id in bySession)).map((id) => [id, []] as const),
					];
					const desks = yield* Effect.forEach(groups, ([id, mine]) =>
						Effect.map(name(id, mine), (named) => {
							const waiting = waitingFor(mine, "user");
							return {
								...named,
								waiting: waiting.length,
								critical: waiting.filter((entry) => entry.priority === "critical").length,
							};
						}),
					);
					const all = {
						desks: desks.sort((a, b) => a.title.localeCompare(b.title) || a.folder.localeCompare(b.folder)),
						deskMode,
						failures: Object.fromEntries(yield* failures.current),
						unreadable,
					};
					if (session === undefined) return { desk: null, entries: [], ...all } satisfies View;

					const mine: ReadonlyArray<Entry> = bySession[session] ?? [];
					const listed = desks.find((other) => other.session === session);
					return {
						desk: listed
							? { session, title: listed.title, folder: listed.folder, known: listed.known }
							: yield* name(session, mine),
						entries: mine,
						...all,
					} satisfies View;
				});

				return Api.of({
					url,
					ask: ({ by, question }) =>
						Effect.map(desk.ask(by, question), (entry) => ({
							id: entry.id,
							parent: entry.parent,
							url: link(url, entryPath(by.session, entry.id)),
						})),
					adopt: ({ id, parent }) => Effect.asVoid(desk.adopt(id, parent)),
					answer: ({ id, body }) => Effect.asVoid(desk.answer(id, body)),
					resolve: ({ by, id }) => desk.resolve(id, party(by)),
					prioritize: ({ id, priority, subtree }) => Effect.asVoid(desk.prioritize(id, priority, subtree)),
					list: ({ session, id }) => desk.describe(id, session),
					page: ({ session }) => Effect.succeed({ url: link(url, deskPath(session)) }),
					claim: Effect.fnUntraced(function* ({ by, from }) {
						if ((yield* opencode.inDeskMode).includes(from)) return yield* new DeskInUse({ session: from });
						return yield* desk.claim(by.session, from);
					}),
					view: (session) =>
						Stream.mergeAll(
							[
								Stream.map(desk.changes, () => undefined),
								Stream.map(sessions.changes, () => undefined),
								Stream.map(failures.changes, () => undefined),
								Stream.map(opencode.deskMode, () => undefined),
							],
							{ concurrency: "unbounded" },
						).pipe(
							Stream.debounce("10 millis"),
							Stream.mapEffect(() =>
								Effect.flatMap(storage.scan, ({ entries, unreadable }) => view(session, entries, unreadable)),
							),
							// The desk is read again every few seconds anyway: send a view only when it differs.
							Stream.changesWith(sameView),
						),
					discard: ({ entry }) => desk.discard(entry),
					reply: Effect.fnUntraced(function* (parts) {
						const uploads = new Map<string, RelativePath>();
						let reply: Reply | undefined;
						const read = yield* Stream.runForEach(parts, (part): Effect.Effect<void, unknown> => {
							if (part._tag === "Field" && part.key === "reply")
								return Effect.map(decodeReply(part.value), (decoded) => {
									reply = decoded;
								});
							if (part._tag === "File")
								return Effect.map(storage.upload(part.name, part.content), (file) => {
									uploads.set(part.key, file);
								});
							return Effect.void;
						}).pipe(
							Effect.onInterrupt(() => storage.discard(uploads.values())),
							Effect.exit,
						);
						if (read._tag === "Failure" || reply === undefined) {
							yield* storage.discard(uploads.values());
							return yield* HttpApiError.BadRequest.singleton;
						}

						// `reply` discards the uploads no entry links, refused or not.
						return { count: yield* desk.reply(reply.drafts, reply.delivery, uploads) };
					}),
				});
			}),
		);
	}
}

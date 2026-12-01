/**
 * The desk: the rules, over the entries in the store (`Storage`). Every read reads the store, and every change is one
 * transaction: it gets the entries as they are, decides and writes; Storage runs them one at a time and says when to
 * read again (`changes`), so the rules don't deal with files, locks or someone else's edits.
 *
 * The user's text (an answer, or a question of their own) is not sent from here: it's recorded on its entries as an
 * outbox (a message id, fixed now) and `Delivery` takes it to the session from there, as often as it takes, and
 * calls `delivered` once it's in.
 */
import { SessionMessage } from "@opencode/schema/session-message";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";
import type { Attachment, Draft } from "../api/api";
import {
	ancestors,
	answerer,
	attachmentsIn,
	type Delivery,
	descendants,
	type Entry,
	type EntryId,
	type MessageID,
	newId,
	openUnder,
	ordered,
	type Party,
	type Pending,
	type Priority,
	pointAttachments,
	prune,
	referencedAttachments,
	type SessionID,
	waitingOn,
} from "../model/entry";
import {
	EmptyText,
	MissingAttachment,
	NoSuchDesk,
	NoSuchEntry,
	NothingUndelivered,
	OtherDesk,
	type Refusal,
	WouldCycle,
} from "../model/errors";
import { Event, reconcile } from "../model/lifecycle";
import type { AbsolutePath } from "../model/paths";
import { Storage, type Transaction } from "./storage/storage";

type Entries = ReadonlyArray<Entry>;

export interface Question {
	readonly title: string;
	readonly body: string;
	readonly labels?: ReadonlyArray<string> | undefined;
	/** Omitted with a `pr:<n>` label: the PR's review root, if there is one (see `reviewRoot`). */
	readonly parent?: EntryId | undefined;
	/** Default: the parent's, else normal. */
	readonly priority?: Priority | undefined;
}

/** Who asks: the top-level session (the plugin walks up from a subagent's), and where it works. */
export interface Asker {
	readonly session: SessionID;
	readonly directory: AbsolutePath;
}

/**
 * The newest unresolved top-level entry labelled `review` and the question's `pr:<n>`: where a PR's questions belong.
 * An entry labelled `review` is itself a review root, so it has none. Pass the asker's desk: only its entries count.
 */
export function reviewRoot(all: Entries, labels: ReadonlyArray<string>): Entry | undefined {
	if (labels.includes("review")) return undefined;
	return labels
		.filter((label) => /^pr:\d+$/.test(label))
		.flatMap((pr) =>
			all.filter(
				(entry) =>
					entry.parent === null &&
					entry.status !== "resolved" &&
					entry.labels.includes("review") &&
					entry.labels.includes(pr),
			),
		)
		.sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0))[0];
}

export class Desk extends Context.Service<
	Desk,
	{
		/** Something may have changed: read again. Once at the start, then after every change and anyone else's edit. */
		readonly changes: Stream.Stream<void>;
		readonly entries: Effect.Effect<Entries>;
		/**
		 * An agent asks, on its session's desk: a PR's review root is looked for there, and a `parent` must be there too.
		 */
		readonly ask: (asker: Asker, question: Question) => Effect.Effect<Entry, Refusal>;
		/**
		 * Files a top-level entry under `parent` (on the same desk, not in its own subtree); an entry's parent never
		 * changes once set.
		 */
		readonly adopt: (id: EntryId, parent: EntryId) => Effect.Effect<Entry, Refusal>;
		/** An agent answers the user's question. */
		readonly answer: (id: EntryId, body: string) => Effect.Effect<Entry, Refusal>;
		/** Sets an entry's priority, and its whole subtree's when `subtree`. */
		readonly prioritize: (id: EntryId, priority: Priority, subtree: boolean) => Effect.Effect<void, Refusal>;
		/**
		 * The asker marks an entry done, or the user does (refused while anything below it is unresolved, or while the
		 * user's text on it hasn't reached the session; the user's done takes what's answered below along); it leaves the
		 * desk once it has no follow-ups, and so on up its parents.
		 */
		readonly resolve: (id: EntryId, by: Party) => Effect.Effect<void, Refusal>;
		/** The unresolved entries of `session`'s desk, one per line, or one entry's thread in full. */
		readonly describe: (id: EntryId | undefined, session: SessionID) => Effect.Effect<string, Refusal>;
		/** `session` takes over `from`'s desk: every entry of `from` becomes `session`'s. Returns how many. */
		readonly claim: (session: SessionID, from: SessionID) => Effect.Effect<number, Refusal>;
		/**
		 * The user's drafts, all or nothing, into the outbox: one message per session. The attachments their texts
		 * reference are stored on the way, and only if every draft is taken. Returns how many were.
		 */
		readonly reply: (drafts: ReadonlyArray<Draft>, delivery: Delivery) => Effect.Effect<number, Refusal>;
		/** `message` reached its session: its entries' text is no longer pending. */
		readonly delivered: (message: MessageID) => Effect.Effect<void>;
		/**
		 * The user gives up on delivering `id`'s undelivered text (its session is gone, say): it and the entries going out
		 * in the same message leave the outbox, keeping their text, and can be resolved.
		 */
		readonly discard: (id: EntryId) => Effect.Effect<void, Refusal>;
	}
>()("desk/Desk") {
	static readonly layer = Layer.effect(
		Desk,
		Effect.gen(function* () {
			const storage = yield* Storage;
			const find = (all: Entries, id: string): Effect.Effect<Entry, NoSuchEntry> => {
				const entry = all.find((candidate) => candidate.id === id);
				return entry ? Effect.succeed(entry) : Effect.fail(new NoSuchEntry({ id }));
			};

			/** `event` happens to every one of `entries` (all of them, or, refused, none), and they're written; they're returned as they are now. */
			const applyToEach = (store: Transaction, entries: Entries, event: Event) =>
				Effect.flatMap(
					Effect.forEach(entries, (entry) => Effect.fromResult(reconcile(entry, event))),
					(after) => Effect.as(Effect.forEach(after, store.write, { discard: true }), after),
				);
			const replace = (all: Entries, entry: Entry) =>
				all.some((other) => other.id === entry.id)
					? all.map((other) => (other.id === entry.id ? entry : other))
					: [...all, entry];

			/**
			 * Resolved entries that may now leave `entries` (the desk as it is, with `resolved` in their final state) do: each
			 * without follow-ups, then its parent if resolved and left without any, and so on up, with the attachments only
			 * they pointed at. So do the untold entries of a session with nothing unresolved left on its desk: the user can't
			 * message it any more, so the notice could never go out; they're dropped untold.
			 */
			const leave = Effect.fnUntraced(function* (store: Transaction, desk: Entries, resolved: Entries) {
				const idle = (entry: Entry) =>
					entry.untold && !desk.some((other) => other.session === entry.session && other.status !== "resolved");
				const dropped = desk.filter(idle).map((entry): Entry => ({ ...entry, untold: false }));
				const entries = desk.map((entry) => dropped.find((other) => other.id === entry.id) ?? entry);
				const { kept, pruned } = [...resolved, ...dropped].reduce<{ kept: Entries; pruned: Entries }>(
					(sofar, entry) => {
						const current = sofar.kept.find((other) => other.id === entry.id);
						const next = current ? prune(sofar.kept, current) : { kept: sofar.kept, pruned: [] };
						return { kept: next.kept, pruned: [...sofar.pruned, ...next.pruned] };
					},
					{ kept: entries, pruned: [] },
				);
				yield* Effect.forEach(pruned, (gone) => store.remove(gone.id), { discard: true });

				// Attachments only the pruned entries pointed at go with them.
				const texts = (list: Entries) =>
					list.flatMap((other) => attachmentsIn(`${other.question}\n${other.answer ?? ""}`).map(({ file }) => file));
				const still = new Set(texts(kept));
				yield* store.detach(new Set(texts(pruned).filter((file) => !still.has(file))));
			});

			/** The draft with its `attachment:<id>` references pointed at the files they'll be stored as. One it references but doesn't carry is refused. */
			const attachments = (draft: Draft) =>
				Effect.forEach(referencedAttachments(draft.text), (id) => {
					const attachment = draft.files?.find((candidate) => candidate.id === id);
					return attachment
						? Effect.succeed(attachment)
						: Effect.fail(new MissingAttachment({ id: draft.entry, attachment: id }));
				});

			/** The user's draft: the answer when the entry waits on them, otherwise (answered or resolved) a follow-up question below it. */
			const replyTo = Effect.fn("replyTo")(function* (all: Entries, draft: Draft, pending: Pending) {
				const entry = yield* find(all, draft.entry);
				const text = draft.text.trim();
				if (!text) return yield* new EmptyText({ id: entry.id });
				// A resolved entry still on the desk takes a follow-up below it, like an answered one.
				if (entry.asker === "agent" && entry.status === "open") {
					return yield* Effect.fromResult(reconcile(entry, Event.Answer({ by: "user", text, pending })));
				}

				const followUp: Entry = {
					id: newId(),
					parent: entry.id,
					asker: "user",
					status: "open",
					session: entry.session,
					directory: entry.directory,
					directoryText: entry.directoryText,
					labels: entry.labels,
					priority: entry.priority,
					created: DateTime.formatIso(yield* DateTime.now),
					title: text.replace(/\n[\s\S]*$/, "").slice(0, 100),
					question: text,
					answer: null,
					pending,
					untold: false,
				};
				return followUp;
			});

			return Desk.of({
				changes: storage.changes,
				entries: storage.entries,
				ask: (asker, question) =>
					storage.transact(
						Effect.fnUntraced(function* (all, store) {
							const parent =
								question.parent === undefined
									? reviewRoot(
											all.filter((entry) => entry.session === asker.session),
											question.labels ?? [],
										)
									: yield* find(all, question.parent);
							if (parent && parent.session !== asker.session) return yield* new OtherDesk({ id: parent.id });

							const entry: Entry = {
								id: newId(),
								parent: parent?.id ?? null,
								asker: "agent",
								status: "open",
								session: asker.session,
								directory: asker.directory,
								directoryText: asker.directory,
								labels: question.labels ?? [],
								priority: question.priority ?? parent?.priority ?? "normal",
								created: DateTime.formatIso(yield* DateTime.now),
								title: question.title.trim(),
								question: question.body.trim(),
								answer: null,
								pending: null,
								untold: false,
							};
							yield* store.write(entry);
							return entry;
						}),
					),
				adopt: (id, parentID) =>
					storage.transact(
						Effect.fnUntraced(function* (all, store) {
							const entry = yield* find(all, id);
							const parent = yield* find(all, parentID);
							const adopted = yield* Effect.fromResult(reconcile(entry, Event.Adopt({ parent: parentID })));
							if (parent.session !== entry.session) return yield* new OtherDesk({ id: parentID });
							if (parentID === id || descendants(all, entry).some((other) => other.id === parentID))
								return yield* new WouldCycle({ id, parent: parentID });
							yield* store.write(adopted);
							return adopted;
						}),
					),
				answer: (id, body) =>
					storage.transact(
						Effect.fnUntraced(function* (all, store) {
							const entry = yield* find(all, id);
							const answered = yield* Effect.fromResult(
								reconcile(entry, Event.Answer({ by: "agent", text: body.trim() })),
							);
							yield* store.write(answered);
							return answered;
						}),
					),
				prioritize: (id, priority, subtree) =>
					storage.transact(
						Effect.fnUntraced(function* (all, store) {
							yield* find(all, id);
							const ids = new Set([id, ...(subtree ? descendants(all, { id }).map((entry) => entry.id) : [])]);
							yield* applyToEach(
								store,
								all.filter((entry) => ids.has(entry.id)),
								Event.Prioritize({ priority }),
							);
						}),
					),
				resolve: (id, by) =>
					storage.transact(
						Effect.fnUntraced(function* (all, store) {
							const entry = yield* find(all, id);
							const below = openUnder(all, entry);

							// The user's done is done: what's answered below goes with it. What nobody has answered yet still
							// refuses, for the user too: it's a live question. An agent closes nothing over an answer it hasn't applied.
							const swept = by === "user" ? below.filter((other) => other.status === "answered") : [];
							const blocking = below.filter((other) => !swept.includes(other)).map((other) => other.id);
							const resolved = yield* Effect.fromResult(reconcile(entry, Event.Resolve({ by, openBelow: blocking })));
							const along = yield* applyToEach(store, swept, Event.Resolve({ by, openBelow: [] }));
							yield* store.write(resolved);
							yield* leave(store, [...along, resolved].reduce(replace, all), [...along, resolved]);
						}),
					),
				claim: (session, from) =>
					storage.transact(
						Effect.fnUntraced(function* (all, store) {
							const theirs = all.filter((entry) => entry.session === from);
							if (theirs.length === 0) return yield* new NoSuchDesk({ session: from });

							const claimed = yield* applyToEach(store, theirs, Event.Claim({ session }));

							// The entries' sessions changed: whichever now has nothing unresolved drops its untold ones.
							yield* leave(store, claimed.reduce(replace, all), []);
							return theirs.length;
						}),
					),
				describe: Effect.fnUntraced(function* (id, session) {
					const all = yield* storage.entries;
					if (id === undefined) {
						const mine = all.filter((entry) => entry.session === session);
						const open = ordered(mine).filter((entry) => entry.status !== "resolved");
						if (open.length === 0) return "The desk is empty: nothing open or waiting.";

						// One short line each: [status, whose turn, priority unless normal, "from the user" for the user's own questions].
						return open
							.map((entry) => {
								const tags = [
									entry.status,
									`${waitingOn(entry)}'s turn`,
									...(entry.priority === "normal" ? [] : [entry.priority]),
									...(entry.asker === "user" ? ["from the user"] : []),
								];
								return `- ${entry.id} ${entry.title} [${tags.join(", ")}]${entry.parent === null ? "" : ` under ${entry.parent}`}`;
							})
							.join("\n");
					}
					// The entry in full; what it hangs under and what hangs under it, one line each (the agent has those bodies, or can ask).
					const entry = yield* find(all, id);
					const above = ancestors(all, entry);
					const line = (other: Entry) => `${other.id} ${other.title} (${other.status})`;
					const followUps = all.filter((other) => other.parent === id);
					return [
						...(above.length ? [`Under: ${above.map(line).join(" › ")}`] : []),
						[
							`# ${entry.id} ${entry.title}`,
							`(${entry.status}; asked by the ${entry.asker}, answered by the ${answerer(entry)})`,
							entry.question,
							...(entry.answer === null ? [] : ["## Answer", entry.answer]),
						].join("\n\n"),
						...(followUps.length ? [`Follow-ups: ${followUps.map(line).join("; ")}`] : []),
					].join("\n\n---\n\n");
				}),
				reply: (drafts, delivery) =>
					storage.transact(
						Effect.fnUntraced(function* (all, store) {
							// Apply every draft before writing anything, so a refusal leaves the desk (and its attachments) as it was.
							// One message per session.
							const plan = yield* Effect.reduce(
								drafts,
								() => ({
									next: all,
									outboxes: new Map() as ReadonlyMap<SessionID, MessageID>,
									uploads: [] as ReadonlyArray<Attachment>,
								}),
								Effect.fnUntraced(function* (plan, draft) {
									const entry = yield* find(plan.next, draft.entry);
									const message = plan.outboxes.get(entry.session) ?? SessionMessage.ID.create();
									const uploads = yield* attachments(draft);
									const reply = yield* replyTo(plan.next, draft, { message, delivery });
									return {
										next: replace(plan.next, reply),
										outboxes: new Map(plan.outboxes).set(entry.session, message),
										uploads: [...plan.uploads, ...uploads],
									};
								}),
							);

							// Store the files (all of them, or none: a failed transaction takes those already stored with it), then
							// point the texts at them.
							// The user's message to a session carries the notices of what they resolved there since their last one.
							const told = yield* Effect.forEach(plan.next, (entry) => {
								const message = plan.outboxes.get(entry.session);
								return message === undefined
									? Effect.succeed(entry)
									: Effect.fromResult(reconcile(entry, Event.Tell({ pending: { message, delivery } })));
							});
							const links = new Map(
								yield* Effect.forEach(plan.uploads, (attachment) =>
									Effect.map(store.attach(attachment.name, attachment.data), (file) => [attachment.id, file] as const),
								),
							);
							const link = (text: string) =>
								pointAttachments(text, (id) => (links.has(id) ? `/${links.get(id)}` : undefined));
							const next = told.map((entry) =>
								all.includes(entry)
									? entry
									: {
											...entry,
											question: link(entry.question),
											answer: entry.answer === null ? null : link(entry.answer),
										},
							);
							yield* Effect.forEach(
								next.filter((entry) => !all.includes(entry)),
								store.write,
								{ discard: true },
							);
							return drafts.length;
						}),
					),
				delivered: (message) =>
					storage.transact(
						Effect.fnUntraced(function* (all, store) {
							// Delivery is never refused.
							const after = yield* Effect.orDie(
								applyToEach(
									store,
									all.filter((entry) => entry.pending?.message === message),
									Event.Delivered(),
								),
							);

							// The notices it carried are told: the entries they were about leave the desk.
							yield* leave(store, after.reduce(replace, all), after);
						}),
					),
				discard: (id) =>
					storage.transact(
						Effect.fnUntraced(function* (all, store) {
							const { pending } = yield* find(all, id);
							if (pending === null) return yield* new NothingUndelivered({ id });

							const after = yield* applyToEach(
								store,
								all.filter((entry) => entry.pending?.message === pending.message),
								Event.Discard(),
							);

							// Resolved entries whose notice was in that message leave the desk, told or not.
							yield* leave(store, after.reduce(replace, all), after);
						}),
					),
			});
		}),
	);
}

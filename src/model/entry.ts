/**
 * An entry: one question and its answer, stored as `<store>/<id>.md`. Ids are random UUIDs, never reused and
 * meaning nothing beyond identity; entries are ordered by `created`.
 *
 * ```md
 * ---
 * parent: 3f2b8c1e-…
 * asker: agent
 * status: open
 * session: ses_…          # the root (top-level) session
 * directory: /Users/me/projects/phantom   # an absolute path; one that isn't leaves the entry on the desk, without a folder
 * labels:
 *   - design
 *   - icons
 * priority: high   # optional: critical | high | normal | low; absent means normal
 * created: 2026-11-07T16:30:00.000Z
 * untold: true      # optional: the user resolved it; its session hears of that with the user's next message
 * outbox: msg_…     # optional: the user's text here is not delivered yet; the message it goes out as
 * delivery: queue  # with outbox: queue | steer
 * ---
 *
 * # Which icon?
 *
 * The question, in Markdown.
 *
 * <!-- desk:answer -->
 *
 * The answer, in Markdown.
 * ```
 */
import { Session } from "@opencode/schema/session";
import { Delivery } from "@opencode/schema/session-inbox";
import { SessionMessage } from "@opencode/schema/session-message";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { Identity } from "../shared/type";
import { AbsolutePath, RelativePath } from "./paths";

/** An entry's id: a random UUID. Parsed where it comes in (a file name, a request), trusted past that. */
export const EntryId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("EntryId"));
export type EntryId = typeof EntryId.Type;

export const SessionID = Session.ID;
export type SessionID = Session.ID;

/** The OpenCode message the user's text goes out as. */
export const MessageID = SessionMessage.ID;
export type MessageID = typeof MessageID.Type;

export const Party = Schema.Literals(["user", "agent"]);
export type Party = typeof Party.Type;

/** What the agents set to bump an entry up (or down) the queue; follow-ups start with their parent's. */
export const Priority = Schema.Literals(["critical", "high", "normal", "low"]);
export type Priority = typeof Priority.Type;
const rank = { critical: 0, high: 1, normal: 2, low: 3 } as const;

/**
 * The desk's order: priority first; within a priority, an entry after everything in its own subtree, since the user
 * answers bottom-up (follow-ups before what they follow up on). Each tree is walked post-order (follow-ups by `created`,
 * each before the entry it hangs under), trees by their root's `created`; that walk breaks ties within a priority.
 * Pass the whole desk and filter afterwards: an entry whose parent isn't in `entries` counts as a root.
 */
export function ordered<E extends Pick<Entry, "id" | "parent" | "priority" | "created">>(
	entries: ReadonlyArray<E>,
): Array<E> {
	const byCreated = [...entries].sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : 0));
	// Each entry's follow-ups, looked up rather than searched for: a desk has hundreds of entries, and the page orders
	// them many times a render.
	const children = new Map<string, Array<E>>();
	for (const entry of byCreated)
		if (entry.parent !== null) children.set(entry.parent, [...(children.get(entry.parent) ?? []), entry]);
	const ids = new Set(entries.map((entry) => entry.id));
	const walked: Array<E> = [];
	const postOrder = (entry: E): void => {
		for (const child of children.get(entry.id) ?? []) postOrder(child);
		walked.push(entry);
	};
	for (const entry of byCreated) if (entry.parent === null || !ids.has(entry.parent)) postOrder(entry);

	// Entries in a cycle of parents (only a hand-edited file makes one) have no root to be walked from: last.
	const seen = new Set(walked);

	// The sort is stable: within a priority, the walk's order.
	return [...walked, ...byCreated.filter((entry) => !seen.has(entry))].sort(
		(a, b) => rank[a.priority] - rank[b.priority],
	);
}

/** queue: after the session's current turn. steer: into it (urgent). */
export { Delivery };

/** open: waiting on the answerer. answered: waiting on the asker. resolved: marked done (by the asker, or the user). */
export const Status = Schema.Literals(["open", "answered", "resolved"]);

/**
 * The user's text on an entry (an answer, or their own question) that hasn't reached the session yet: the message it
 * goes out as, fixed before the first try so a retry is the same message and OpenCode admits it once, and how.
 * Entries sharing a message go out together, as one.
 */
export const Pending = Schema.Struct({ message: MessageID, delivery: Delivery });
export interface Pending extends Identity<typeof Pending.Type> {}

const Fields = {
	/** An entry's parent, once set, never changes; a top-level entry may be adopted once (never into its own subtree): no cycles, no orphans. */
	parent: Schema.NullOr(EntryId),
	asker: Party,
	status: Status,
	/** The top-level OpenCode session that asked, or that the user's reply belongs to; it hears about the entry. */
	session: Session.ID,
	labels: Schema.Array(Schema.String),
	priority: Priority.pipe(Schema.withDecodingDefaultKey(Effect.succeed("normal" as const))),
	created: Schema.String,
	/**
	 * The user resolved an entry the agents asked, and the session hasn't been told: the notice goes out with the user's
	 * next message to the session (which then holds it as `pending`), and the entry stays until it's delivered, or until
	 * the session's desk has nothing unresolved left (the user can't message it any more: dropped, untold).
	 */
	untold: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
};

/**
 * A label as a header may hold it: text, or a number, read as its text. Versions before the YAML writer wrote labels
 * by hand, and a `358` among them, unquoted, is a number in YAML; read as one, the entry failed to decode.
 */
const WrittenLabel = Schema.Union([
	Schema.String,
	Schema.Finite.pipe(
		Schema.decodeTo(Schema.String, SchemaTransformation.transform({ decode: String, encode: Number })),
	),
]);

/** The file's header: `Fields`, and the pending text flat, as `outbox` (its message) and `delivery`, both or neither. */
const Header = Schema.Struct({
	...Fields,
	labels: Schema.Array(WrittenLabel),
	/** As written, whatever it is: an entry with a directory that isn't usable stays on the desk ({@link Entry}'s `directory`). */
	directory: Schema.String,
	outbox: Schema.NullOr(MessageID).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	delivery: Delivery.pipe(Schema.withDecodingDefaultKey(Effect.succeed("queue" as const))),
});

/**
 * A title: one line, not blank. It's the file's `# title` line, so a line break would end it there, the rest read
 * as the question; the one thing an entry's file can't hold, refused where a title comes in (`api.ts`'s `Question`).
 */
export const Title = Schema.String.check(
	Schema.isPattern(/^[^\r\n]*\S[^\r\n]*$/, { expected: "a title of one line, not blank" }),
);

/** Text as an entry holds it: trimmed, as the desk stores what comes in, and as its file reads back. */
const Text = Schema.String.check(Schema.isTrimmed());

export const Entry = Schema.Struct({
	...Fields,
	/**
	 * Where the asking session works: relative paths in the entry's Markdown resolve against it. Null when the file's
	 * `directory` isn't an absolute path (only a hand-edited file has one): the entry stays on the desk, but has no
	 * folder to serve files from.
	 */
	directory: Schema.NullOr(AbsolutePath),
	/**
	 * The file's `directory` as written, which `serialize` writes back: the desk never invents or drops a directory,
	 * whether or not it's usable. The same as `directory` when that isn't null.
	 */
	directoryText: Schema.String,
	pending: Schema.NullOr(Pending),
	id: EntryId,
	title: Title.check(Schema.isTrimmed()),
	question: Text,
	answer: Schema.NullOr(Text),
});
export interface Entry extends Identity<typeof Entry.Type> {}

const decodeHeader = Schema.decodeUnknownResult(Header);
const decodeId = Schema.decodeUnknownOption(EntryId);
const decodeDirectory = Schema.decodeUnknownOption(AbsolutePath);
const answerMarker = "<!-- desk:answer -->";

export const answerer = (entry: Pick<Entry, "asker">): Party => (entry.asker === "user" ? "agent" : "user");

/**
 * Whose move it is: the answerer while open, the asker while answered, nobody once resolved. What's open below an
 * entry doesn't change that; the desk's order puts it first (follow-ups before what they follow up on).
 */
export const waitingOn = (entry: Pick<Entry, "asker" | "status">): Party | null =>
	entry.status === "resolved" ? null : entry.status === "open" ? answerer(entry) : entry.asker;

/** The entries waiting on `party`, in the desk's order: the page's two groups and its project counts. */
export const waitingFor = (entries: ReadonlyArray<Entry>, party: Party) =>
	ordered(entries).filter((entry) => waitingOn(entry) === party);

/**
 * Next on the page: the first entry waiting on the user after `current` in the desk's order, wrapping round;
 * undefined when nothing else waits on them (the page then goes back to the list). `current` may have left the desk
 * already: it's placed where it was.
 */
export function next(
	entries: ReadonlyArray<Entry>,
	current: Pick<Entry, "id" | "parent" | "created" | "priority">,
): Entry | undefined {
	const order = ordered([...entries.filter((entry) => entry.id !== current.id), current]);
	const at = order.indexOf(current);
	return [...order.slice(at + 1), ...order.slice(0, at)].find(
		(entry) => entry !== current && waitingOn(entry as Entry) === "user",
	) as Entry | undefined;
}

/** Everything below `root` at depth `from` or deeper (1: its follow-ups), in no particular order. */
export function descendants(entries: ReadonlyArray<Entry>, root: Pick<Entry, "id">, from = 1): ReadonlyArray<Entry> {
	const children = new Map<EntryId, Array<Entry>>();
	for (const entry of entries)
		if (entry.parent !== null) children.set(entry.parent, [...(children.get(entry.parent) ?? []), entry]);
	const below = (ids: ReadonlyArray<EntryId>, depth: number): Array<Entry> => {
		const level = ids.flatMap((id) => children.get(id) ?? []);
		return level.length === 0
			? []
			: [
					...(depth >= from ? level : []),
					...below(
						level.map((child) => child.id),
						depth + 1,
					),
				];
	};
	return below([root.id], 1);
}

/**
 * Entries deeper than the direct children of `root` (grandchildren and below) that wait on the user, in the desk's order:
 * the unanswered questions an entry's direct follow-ups don't show.
 */
export function openBelow(entries: ReadonlyArray<Entry>, root: Pick<Entry, "id">): ReadonlyArray<Entry> {
	const below = new Set(descendants(entries, root, 2));
	return ordered(entries).filter((entry) => below.has(entry) && waitingOn(entry) === "user");
}

/** Everything below `root`, at any depth, that is not resolved yet (whoever it waits on), in the desk's order. */
export function openUnder(entries: ReadonlyArray<Entry>, root: Pick<Entry, "id">): ReadonlyArray<Entry> {
	const below = new Set(descendants(entries, root));
	return ordered(entries).filter((entry) => below.has(entry) && entry.status !== "resolved");
}

/**
 * How many entries below each entry, at any depth, aren't resolved yet ({@link openUnder}'s length), for a whole desk
 * in one pass: the page shows it on every entry, and one `openUnder` per entry is quadratic, too slow on a big desk.
 */
export function openUnderCounts(entries: ReadonlyArray<Entry>): ReadonlyMap<EntryId, number> {
	const counts = new Map<EntryId, number>();
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	for (const entry of entries) {
		if (entry.status === "resolved") continue;
		// Up its parents, counting it once for each (a hand-edited cycle stops where it started).
		const seen = new Set<EntryId>([entry.id]);
		for (let up = entry.parent; up !== null && !seen.has(up); up = byId.get(up)?.parent ?? null) {
			seen.add(up);
			counts.set(up, (counts.get(up) ?? 0) + 1);
		}
	}
	return counts;
}

/** What an entry hangs under, from its root down. */
export function ancestors(entries: ReadonlyArray<Entry>, entry: Pick<Entry, "parent">): ReadonlyArray<Entry> {
	const parent = entries.find((other) => other.id === entry.parent);
	return parent ? [...ancestors(entries, parent), parent] : [];
}

/** What stays on the desk and what leaves it. */
interface Pruned {
	readonly kept: ReadonlyArray<Entry>;
	readonly pruned: ReadonlyArray<Entry>;
}

/**
 * Who leaves the desk once `resolved` is: it, when nothing hangs under it; then its parent, if resolved and left without
 * follow-ups; and so on up. `entries` already holds `resolved`. A resolved entry whose notice to the session hasn't
 * gone out (`untold`, or still `pending`) stays until it has.
 */
export function prune(entries: ReadonlyArray<Entry>, resolved: Entry): Pruned {
	const up = (kept: ReadonlyArray<Entry>, current: Entry | undefined, pruned: ReadonlyArray<Entry>): Pruned =>
		current?.status === "resolved" &&
		!current.untold &&
		current.pending === null &&
		!kept.some((other) => other.parent === current.id)
			? up(
					kept.filter((other) => other.id !== current.id),
					kept.find((other) => other.id === current.parent),
					[...pruned, current],
				)
			: { kept, pruned };
	return up(entries, resolved, []);
}

/** An entry file the store couldn't read as an entry: its path, and why not. */
export const Unreadable = Schema.Struct({ file: Schema.String, reason: Schema.String });
export interface Unreadable extends Identity<typeof Unreadable.Type> {}

export const newId = () => EntryId.make(crypto.randomUUID());

/**
 * The attachments a text points at, as `[name](/attachments/<uuid>.<ext>)`: the page serves `/attachments/` from the
 * store; `file` is the path below the store.
 */
/** A draft's reference to an attachment it carries, `](attachment:<id>)` in its Markdown (`page/attachments.ts`). */
const attachmentReference = /\]\(attachment:([0-9a-f-]{36})\)/g;
/** The attachment ids a draft's text references. */
export const referencedAttachments = (text: string) =>
	new Set([...text.matchAll(attachmentReference)].flatMap(([, id]) => (id === undefined ? [] : [id])));
/** The text with each attachment reference pointed elsewhere; `to` returns undefined to leave one as it is. */
export const pointAttachments = (text: string, to: (id: string) => string | undefined) =>
	text.replaceAll(attachmentReference, (whole, id: string) => {
		const target = to(id);
		return target === undefined ? whole : `](${target})`;
	});

export const attachmentsIn = (text: string) =>
	[...text.matchAll(/\[([^\]]*)\]\(\/(attachments\/[0-9a-f-]{36}\.[a-z0-9]{1,8})\)/g)].flatMap(([, name, file]) =>
		file === undefined ? [] : [{ name: name || file, file: RelativePath.make(file) }],
	);

/** The last six hex digits: enough to tell entries apart where the full id is too long to show. */
export const shortId = (id: string) => id.slice(-6);

export const fileName = (id: string) => `${id}.md`;

/** The id an entry file name stands for; other files in the store aren't entries. */
export function idOf(name: string): EntryId | undefined {
	const id = /^(.*)\.md$/.exec(name)?.[1];
	return id === undefined ? undefined : Option.getOrUndefined(decodeId(id));
}

/** The answer marker as a question writes it: escaped (one backslash more), so only the real one splits the body. */
const escaped = /<!-- desk:answer(\\*) -->/g;
const unescaped = /<!-- desk:answer\\(\\*) -->/g;

/** Why a text isn't an entry's file; the reason the store reports for an unreadable file. */
const notAnEntry = (message: string) => new SchemaIssue.InvalidValue({ message });

/** The file's text as the entry it holds (`id`: its file name), or why it isn't one. */
function fromText(id: EntryId, text: string): Result.Result<Entry, SchemaIssue.Issue> {
	const match = /^---\n([\s\S]*?)\n---\n+# ([^\n]*)\n?([\s\S]*)$/.exec(text);
	if (!match)
		return Result.fail(notAnEntry("no header: the file must start with a `---` YAML header, then a `# title` line"));

	const [, head, title, body] = match as unknown as [string, string, string, string];
	// A header that isn't YAML (written by hand, or by a version that didn't quote a label) is an unreadable entry, not a
	// defect: thrown, it failed every view of the store.
	let yaml: unknown;
	try {
		yaml = Bun.YAML.parse(head);
	} catch (error) {
		return Result.fail(notAnEntry(`header isn't YAML: ${error instanceof Error ? error.message : String(error)}`));
	}
	// The first marker is the real one: a question's are escaped, an answer's come after it.
	const at = body.indexOf(answerMarker);
	const question = at === -1 ? body : body.slice(0, at);
	return Result.match(decodeHeader(yaml), {
		onFailure: (error) => Result.fail(notAnEntry(`header isn't an entry's: ${error.message}`)),
		onSuccess: ({ outbox, delivery, directory, ...header }) =>
			Result.succeed<Entry>({
				...header,
				directory: Option.getOrNull(decodeDirectory(directory)),
				directoryText: directory,
				pending: outbox === null ? null : { message: outbox, delivery },
				id,
				title: title.trim(),
				question: question.trim().replace(unescaped, "<!-- desk:answer$1 -->"),
				answer: at === -1 ? null : body.slice(at + answerMarker.length).trim(),
			}),
	});
}

/**
 * The entry as its file's text: the header by a YAML writer, so whatever the schema lets a field hold reads back as
 * itself (written by hand, a `358` label came back a number, and `#5` began a comment). Keys at their default are left
 * out (`priority` normal, `untold` false, `outbox` and `delivery` with nothing pending), as a person would write it.
 */
function toText(entry: typeof Entry.Encoded): string {
	const header = {
		parent: entry.parent,
		asker: entry.asker,
		status: entry.status,
		session: entry.session,
		directory: entry.directoryText,
		labels: entry.labels,
		...(entry.priority === undefined || entry.priority === "normal" ? {} : { priority: entry.priority }),
		created: entry.created,
		...(entry.untold ? { untold: true } : {}),
		...(entry.pending === null ? {} : { outbox: entry.pending.message, delivery: entry.pending.delivery }),
	};
	// One key per line (block style), as people write YAML; without the indent it's a single flow line.
	const yaml = Bun.YAML.stringify(header, null, 2).replace(/\n$/, "");
	const question = entry.question.replace(escaped, "<!-- desk:answer\\$1 -->");
	const answer = entry.answer === null ? [] : [answerMarker, entry.answer];
	return `---\n${yaml}\n---\n\n${[`# ${entry.title}`, question, ...answer].filter(Boolean).join("\n\n")}\n`;
}

/**
 * An entry's file: its text, decoded as the entry it holds (`id` is the file's name, not in the text), and an entry,
 * encoded as its text. One codec both ways, so what the schema lets an entry hold is what its file holds:
 * decode(encode(e)) is e (`tests/entry.test.ts` checks it over generated entries), with no check on each write. A text
 * that isn't an entry's fails to decode with why, which the store reports for the file. `Bun.YAML` is only reached on
 * a decode or an encode, so the page, which imports this module for the rest, never calls it.
 */
export const EntryFile = (id: EntryId) =>
	Schema.String.pipe(
		Schema.decodeTo(
			Entry,
			SchemaTransformation.transformEffect({
				decode: (text: string) => Effect.fromResult<typeof Entry.Encoded, SchemaIssue.Issue>(fromText(id, text)),
				encode: (entry: typeof Entry.Encoded) => Effect.succeed(toText(entry)),
			}),
		),
	);

/** The entry as its file's text. Throws on an entry its schema refuses (a title of two lines): a bug where it was made. */
export const serialize = (entry: Entry): string => Schema.encodeSync(EntryFile(entry.id))(entry);

/** An entry file's text as an entry, or why it isn't one: what the files' store reports for an unreadable file. */
export const read = (id: EntryId, text: string): Result.Result<Entry, string> =>
	Result.mapError(Schema.decodeUnknownResult(EntryFile(id))(text), (error) => error.message);

/** `read`, without the reason: none for a file that isn't an entry. */
export const parse = (id: EntryId, text: string): Option.Option<Entry> => Result.getSuccess(read(id, text));

/**
 * Storage: the only way the service reaches the store, and the only part of it that knows the store is files. It runs
 * over a {@link Backend}, of which there are two: the files (`Backend.files`, `files.ts`), and memory (`Backend.memory`,
 * `memory.ts`) for tests that are about the desk's rules, not about files. `Storage.layer` and `Storage.layerMemory`
 * are each one with its backend; a test can give `Storage.layerFromBackend` a backend of its own (one that fails, say).
 *
 * What it keeps out of the rest of the service: changes run one at a time (`transact`, a lock), so the desk decides on
 * the entries as they are and nothing writes in between; `changes` says when to read again, whoever changed what;
 * an upload that fails leaves nothing; and nothing is read outside where it may be (an attachment outside
 * `attachments/`; a file outside an entry's directory can't be named: a `RelativePath` doesn't climb out).
 */
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { type Entry, type EntryId, newId, type Unreadable, unreadable } from "../../model/entry";
import { Unwritable } from "../../model/errors";
import { AbsolutePath, RelativePath } from "../../model/paths";
import { files } from "./files";
import { memory } from "./memory";
import type { Info, Where } from "./registration";

type Entries = ReadonlyArray<Entry>;

/** A stored file, to send: its bytes (from disk, read as they're sent) and when it last changed (ms). */
export interface Content {
	readonly data: Blob;
	readonly modified: number;
}

/** What a read of the store finds: the entries, by `created` then id, and the files that aren't readable as entries. */
export interface Scan {
	readonly entries: Entries;
	readonly unreadable: ReadonlyArray<Unreadable>;
}

/** What a change may do to the store, within `transact`. */
export interface Transaction {
	/** Refused as `Unwritable`, writing nothing, when the entry wouldn't read back from its file. */
	readonly write: (entry: Entry) => Effect.Effect<void, Unwritable>;
	readonly remove: (id: EntryId) => Effect.Effect<void>;
	/** Deletes attachments by their path below the store; missing ones are fine. */
	readonly detach: (files: Iterable<RelativePath>) => Effect.Effect<void>;
}

/**
 * What an implementation does, with no rules of its own: `make` adds the lock, the change signal and the checks on
 * where a read may go. A store that can't be read or written is a broken service, not something the desk refuses:
 * failures are defects.
 */
export class Backend extends Context.Service<
	Backend,
	{
		/** Every entry, by `created` then id, and the files that aren't entries' (`file`: where they are). */
		readonly load: Effect.Effect<Scan>;
		readonly write: (entry: Entry) => Effect.Effect<void>;
		readonly remove: (id: EntryId) => Effect.Effect<void>;
		/**
		 * Stores an attachment at `file`, its path below the store (`attachments/<uuid>.<ext>`), as its bytes come; fails
		 * as `data` does, leaving what came of it (`upload` removes it).
		 */
		readonly attach: <E>(file: RelativePath, data: Stream.Stream<Uint8Array, E>) => Effect.Effect<void, E>;
		readonly detach: (files: Iterable<RelativePath>) => Effect.Effect<void>;
		/** An attachment by its path below the store (already checked to be in `attachments/`); none when it's missing. */
		readonly attachment: (file: RelativePath) => Effect.Effect<Option.Option<Content>>;
		/** Where the session reads an attachment from. */
		readonly attachmentUrl: (file: RelativePath) => Effect.Effect<URL>;
		/** A file by its absolute path (in its entry's directory); none when it's missing. */
		readonly file: (path: AbsolutePath) => Effect.Effect<Option.Option<Content>>;
		/** Something may have changed without a transaction (someone else's edit): read again. */
		readonly changed: Stream.Stream<void>;
		readonly publish: (where: Where) => Effect.Effect<void>;
		/** The registration now; none when there's none (or it isn't one). */
		readonly registration: Effect.Effect<Option.Option<Info>>;
	}
>()("desk/Storage/Backend") {
	/**
	 * The files of the store the settings name (`Settings.files`). Takes the store's lock (`registration.ts`) for the
	 * layer's lifetime first, or fails with `AlreadyRunning`.
	 * @param rescan How often to read again regardless, should a file event get lost.
	 */
	static files(rescan: Duration.Input = "5 seconds") {
		return Layer.effect(Backend, files(rescan));
	}

	/** A store in memory, empty but for `files` (by absolute path) to read as if they were in entries' directories. */
	static memory(files: Readonly<Record<AbsolutePath, string | Uint8Array>> = {}) {
		return Layer.effect(Backend, memory(files));
	}
}

export class Storage extends Context.Service<
	Storage,
	{
		/** Every entry now, by `created` then id. */
		readonly entries: Effect.Effect<Entries>;
		/** Every entry now, and the files that can't be read as entries (each logged once, when it newly can't be). */
		readonly scan: Effect.Effect<Scan>;
		/**
		 * One change: `change` gets the entries as they are and decides, writing through the transaction. Changes run one
		 * at a time, and `changes` fires after each, whether it succeeded or not.
		 */
		readonly transact: <A, E>(
			change: (entries: Entries, store: Transaction) => Effect.Effect<A, E>,
		) => Effect.Effect<A, E>;
		/**
		 * Stores a file the user sends, as its bytes come (never whole in memory), outside any change: a big one doesn't
		 * hold the desk up. Returns its path below the store, `attachments/<uuid>.<ext>`. Fails as `data` does, or is
		 * interrupted, leaving nothing. Until an entry links it, it's the uploader's to `discard`.
		 */
		readonly upload: <E>(name: string, data: Stream.Stream<Uint8Array, E>) => Effect.Effect<RelativePath, E>;
		/** Deletes uploads no entry links (a refused reply's); missing ones are fine. */
		readonly discard: (files: Iterable<RelativePath>) => Effect.Effect<void>;
		/** Something may have changed: read again. Once at the start, then after every transaction and every outside edit. */
		readonly changes: Stream.Stream<void>;
		/**
		 * An attachment by its path below the store, `attachments/<file>` (as entries link it); none when there's none,
		 * or when the path isn't directly in `attachments/`.
		 */
		readonly attachment: (file: RelativePath) => Effect.Effect<Option.Option<Content>>;
		/** Where the session reads an attachment from: a URL it can open (a `file:` URL, on disk). */
		readonly attachmentUrl: (file: RelativePath) => Effect.Effect<URL>;
		/** A file below `directory` (an entry's; a relative path never leaves it); none when it's missing. */
		readonly file: (directory: AbsolutePath, below: RelativePath) => Effect.Effect<Option.Option<Content>>;
		/** Records where the page is, once it's up (in the registration, on disk). */
		readonly publish: (where: Where) => Effect.Effect<void>;
		/** The store's registration now (`registration.ts`): this service's, while it holds the store. */
		readonly registration: Effect.Effect<Option.Option<Info>>;
	}
>()("desk/Storage") {
	/** Storage over the {@link Backend} provided. */
	static get layerFromBackend() {
		return Layer.effect(Storage, make());
	}

	/** Storage over the files of the store the settings name ({@link Backend.files}). */
	static layer(rescan?: Duration.Input) {
		return Storage.layerFromBackend.pipe(Layer.provide(Backend.files(rescan)));
	}

	/** Storage over a store in memory ({@link Backend.memory}). */
	static layerMemory(options: { readonly files?: Readonly<Record<AbsolutePath, string | Uint8Array>> } = {}) {
		return Storage.layerFromBackend.pipe(Layer.provide(Backend.memory(options.files)), Layer.provide(Path.layer));
	}
}

/** Storage over the {@link Backend}: the lock, the change signal and the checks on where a read may go. */
export const make = Effect.fn("Storage.make")(function* () {
	const backend = yield* Backend;
	const path = yield* Path.Path;
	const lock = yield* Semaphore.make(1);
	const transacted = yield* PubSub.unbounded<void>();

	/** Nothing is written that wouldn't read back: the entry would be on disk and never shown. */
	const write = (entry: Entry) => {
		const why = unreadable(entry);
		return why === undefined ? backend.write(entry) : Effect.fail(new Unwritable({ id: entry.id, why }));
	};
	const transaction: Transaction = { write, remove: backend.remove, detach: backend.detach };

	const upload = <E>(name: string, data: Stream.Stream<Uint8Array, E>) => {
		const extension = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? "bin";
		const file = RelativePath.make(`attachments/${newId()}.${extension}`);
		return backend.attach(file, data).pipe(
			Effect.onExit((exit) => (exit._tag === "Success" ? Effect.void : backend.detach([file]))),
			Effect.as(file),
		);
	};

	/** Only what's directly in `attachments/`. */
	const attachment = (file: RelativePath) => {
		const normal = RelativePath.make(path.normalize(file));
		return path.dirname(normal) === "attachments" ? backend.attachment(normal) : Effect.succeedNone;
	};

	const unusable = yield* Ref.make<ReadonlySet<EntryId>>(new Set());

	/** The unreadable files as last logged, file → reason: a file is logged when it newly can't be read, or why changes. */
	const logged = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

	/** Logs what newly can't be read; a file that's readable again is forgotten, so it's logged again if it breaks again. */
	const report = (files: ReadonlyArray<Unreadable>) =>
		Effect.flatMap(Ref.getAndSet(logged, new Map(files.map(({ file, reason }) => [file, reason]))), (before) =>
			Effect.forEach(
				files.filter(({ file, reason }) => before.get(file) !== reason),
				({ file, reason }) => Effect.logWarning(`desk: ${file} can't be read as an entry: ${reason}`),
				{ discard: true },
			),
		);

	/** Every entry; the first time one is seen with a directory that isn't an absolute path, the log says so. */
	const scan = backend.load.pipe(
		Effect.tap(({ unreadable }) => report(unreadable)),
		Effect.tap(({ entries }) =>
			Effect.forEach(
				entries.filter((entry) => entry.directory === null),
				(entry) =>
					Effect.flatMap(
						Ref.modify(unusable, (seen): [boolean, ReadonlySet<EntryId>] => [
							!seen.has(entry.id),
							new Set(seen).add(entry.id),
						]),
						(first) =>
							first
								? Effect.logWarning(
										`desk: entry ${entry.id}: its directory isn't an absolute path, so its files can't be served`,
									)
								: Effect.void,
					),
				{ discard: true },
			),
		),
	);
	const load = Effect.map(scan, ({ entries }) => entries);

	return Storage.of({
		entries: load,
		scan,
		transact: (change) =>
			lock
				.withPermits(1)(Effect.flatMap(load, (all) => change(all, transaction)))
				.pipe(Effect.ensuring(PubSub.publish(transacted, undefined))),
		// Subscribed before the first signal, so a transaction right after it is never missed.
		changes: Stream.unwrap(
			Effect.map(PubSub.subscribe(transacted), (subscription) =>
				Stream.concat(
					Stream.make(undefined),
					Stream.mergeAll([Stream.fromSubscription(subscription), backend.changed], { concurrency: "unbounded" }),
				),
			),
		),
		upload,
		discard: backend.detach,
		attachment,
		attachmentUrl: backend.attachmentUrl,
		file: (directory, below) => backend.file(AbsolutePath.make(path.join(directory, below))),
		publish: backend.publish,
		registration: backend.registration,
	});
});

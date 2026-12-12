/**
 * The plugin through its `effect(ctx)`, with a fake plugin context standing in for OpenCode and a real desk service,
 * which the plugin starts itself (detached) on a temporary store.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { SessionNotFoundError } from "@opencode/protocol/errors";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { EntryId } from "../src/model/entry";
import { Port } from "../src/model/paths";
import { BadgeRpc } from "../src/plugin/badge-rpc";
import { answering, rotateLog } from "../src/plugin/connection";
import plugin from "../src/plugin/index";
import { D, P, S } from "./support/ids";
import { present } from "./support/present";
import { eventually, reply, rpc as rpcAt, startService } from "./support/service";
import { testToken } from "./support/setup";

interface Session {
	id: string;
	parentID?: string;
	projectID: string;
	title?: string;
	location: { directory: string };
}

type Event = { type: string; data: { sessionID: string } };
type Run<A = unknown> = Effect.Effect<A, unknown>;

/** The API of the service at `page`, let in as a plugin is: by the token (the preload's: `setup.ts`). */
const rpc: typeof rpcAt = (page, f) => rpcAt(page, f, { authorization: `Bearer ${testToken}` });

/** A badge as it goes over OpenCode's plugin RPC. */
const encodeStatus = Schema.encodeUnknownEffect(BadgeRpc.methods.status.output);
/** A declared error, as the RPC's handlers make them. */
const error = (type: string, message: string, data: unknown) => ({ type, message, data });

/** The parts of the plugin context the desk uses, recording what the plugin registers and says. */
function fakeContext(home: string, sessions: Array<Session>, options: Record<string, unknown> = {}) {
	const tools = new Map<
		string,
		{
			options?: { codemode?: boolean };
			execute: (input: unknown, context: { sessionID: string }) => Run<{ content: string }>;
		}
	>();
	const commands = new Map<string, { execute: (input: { sessionID: string }) => Run<void> }>();
	const hooks: Array<
		(event: { sessionID: string; tools: Record<string, unknown>; system: Array<{ text: string }> }) => Run<void>
	> = [];
	const storage = new Map<string, unknown>();
	const synthetic: Array<{ sessionID: string; text: string; description?: string }> = [];
	const prompts: Array<{ sessionID: string; id: string; text: string }> = [];
	const events = Effect.runSync(Queue.unbounded<Event>());
	/** The plugin RPCs registered, by id: their handlers, and the events emitted on each. */
	const rpcs = new Map<
		string,
		{
			handlers: Record<string, (input: unknown, context: unknown) => Run>;
			emitted: Array<{ name: string; data: unknown }>;
		}
	>();
	const ctx = {
		options: { home, port, ...options },
		location: { directory: D("/work/phantom"), project: { id: P("prj_phantom"), directory: D("/work/phantom") } },
		storage: {
			get: (key: string) => Effect.sync(() => storage.get(key)),
			set: (key: string, value: unknown) => Effect.sync(() => void storage.set(key, value)),
			remove: (key: string) => Effect.sync(() => void storage.delete(key)),
			scan: ({ prefix }: { prefix: string }) =>
				Effect.sync(() => ({
					entries: [...storage].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
				})),
		},
		session: {
			get: ({ sessionID }: { sessionID: string }) =>
				Effect.suspend(() => {
					const session = sessions.find((candidate) => candidate.id === sessionID);
					return session
						? Effect.succeed(session)
						: Effect.fail(new SessionNotFoundError({ sessionID, message: `Session not found: ${sessionID}` }));
				}),
			synthetic: (input: { sessionID: string; text: string; description?: string }) =>
				Effect.sync(() => void synthetic.push(input)),
			prompt: (input: { sessionID: string; id: string; text: string }) => Effect.sync(() => void prompts.push(input)),
			hook: (_name: "context", callback: (typeof hooks)[number]) => Effect.sync(() => void hooks.push(callback)),
		},
		tool: {
			transform: (
				callback: (editor: { add: (tool: { name: string } & Parameters<typeof tools.set>[1]) => void }) => void,
			) => Effect.sync(() => callback({ add: (tool) => tools.set(tool.name, tool) })),
		},
		command: {
			transform: (
				callback: (editor: { add: (command: { name: string } & Parameters<typeof commands.set>[1]) => void }) => void,
			) => Effect.sync(() => callback({ add: (command) => commands.set(command.name, command) })),
		},
		event: { subscribe: () => Stream.fromQueue(events) },
		rpc: {
			register: (definition: { id: string }, handlers: Record<string, (input: unknown, context: unknown) => Run>) =>
				Effect.sync(() => {
					const emitted: Array<{ name: string; data: unknown }> = [];
					rpcs.set(definition.id, { handlers, emitted });
					return {
						dispose: Effect.sync(() => void rpcs.delete(definition.id)),
						events: { emit: (name: string, data: unknown) => Effect.sync(() => void emitted.push({ name, data })) },
					};
				}),
		},
	};
	return {
		ctx,
		storage,
		synthetic,
		prompts,
		/** Pushes an OpenCode event to the plugin's subscription. */
		emit: (event: Event) => Effect.runSync(Queue.offer(events, event)),
		tools,
		/** The tools a model request in `sessionID` gets, after the plugin's context hook. */
		async visible(sessionID: string) {
			return (await this.request(sessionID)).tools;
		},
		/** A model request in `sessionID` after the plugin's context hook: its tools, and what it adds to the system prompt. */
		async request(sessionID: string) {
			const event = {
				sessionID,
				tools: Object.fromEntries([...tools.keys(), "read"].map((name) => [name, {}])),
				system: [] as Array<{ text: string }>,
			};
			for (const hook of hooks) await Effect.runPromise(hook(event));
			return { tools: Object.keys(event.tools).sort(), system: event.system.map((part) => part.text) };
		},
		command: (name: string, sessionID: string) => Effect.runPromise(present(commands.get(name)).execute({ sessionID })),
		tool: (name: string, sessionID: string, input: unknown) =>
			Effect.runPromise(present(tools.get(name)).execute(input, { sessionID })),
		/** `session`'s badge, as the TUI asks this plugin instance for it: encoded, as OpenCode's plugin RPC sends it. */
		status: (session: string) =>
			Effect.runPromise(
				Effect.flatMap(present(present(rpcs.get("desk")).handlers.status)({ session }, { error }), encodeStatus),
			),
		/** The badge's `changed` events so far. */
		changed: () => present(rpcs.get("desk")).emitted.filter((event) => event.name === "changed"),
	};
}

/** Loads the plugin into `context`; the returned function unloads it (closes its scope). */
async function load(context: ReturnType<typeof fakeContext>) {
	const scope = Effect.runSync(Scope.make());
	await Effect.runPromise(Scope.provide(plugin.effect(context.ctx as never), scope));
	return () => Effect.runPromise(Scope.close(scope, Exit.void));
}

const sessions: Array<Session> = [
	{ id: S("ses_main"), title: "Main", projectID: P("prj_phantom"), location: { directory: D("/work/phantom") } },
	{
		id: S("ses_sub"),
		parentID: S("ses_main"),
		projectID: P("prj_phantom"),
		location: { directory: D("/work/phantom") },
	},
	{ id: S("ses_other"), projectID: P("prj_phantom"), location: { directory: D("/work/phantom") } },
];
const desk = ["desk_adopt", "desk_answer", "desk_ask", "desk_claim", "desk_list", "desk_prioritize", "desk_resolve"];

let home: string;
/** A free port for the service the plugin starts: the port setting is never 0. */
let port: Port;
let first: ReturnType<typeof fakeContext>;
/** Another OpenCode's instance, from "a second plugin instance" on. */
let second: ReturnType<typeof fakeContext>;
let cleanups: Array<() => unknown> = [];
const previousIdle = process.env.DESK_IDLE;

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "desk-plugin-"));
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
	port = Port.make(present(probe.port));
	await probe.stop(true);
	// The service the plugin starts exits 1 s after its last client, or after starting with none: a plugin that loaded
	// it under load (the whole suite running) may take a few hundred ms to attach.
	process.env.DESK_IDLE = "1000";
	first = fakeContext(home, sessions);
	cleanups.push(await load(first));
});

afterAll(async () => {
	for (const cleanup of cleanups) await cleanup();
	if (previousIdle === undefined) delete process.env.DESK_IDLE;
	else process.env.DESK_IDLE = previousIdle;
	await eventually(
		async () => (await readFile(join(home, "service.log"), "utf8").catch(() => "")).includes("exiting"),
		5000,
	).catch(() => {});
	await rm(home, { recursive: true, force: true });
});

test("off by default: a session sees no desk tools until /desk-mode turns it on, for its subagents too", async () => {
	expect(await first.request("ses_main")).toEqual({ tools: ["read"], system: [] });
	// With no session in desk mode, the plugin doesn't connect, so nothing has started the service; nor is there a badge.
	expect(await Effect.runPromise(answering(port))).toBe(false);
	expect(await first.status("ses_main")).toBeNull();
	await first.command("desk-mode", "ses_main");
	expect(first.storage.get("on/ses_main")).toBe(true);
	expect(present(first.synthetic.at(-1)).text).toMatch(
		/Desk mode is on for this session.*http:\/\/127\.0\.0\.1:\d+\/sessions\/ses_main/,
	);
	// What the user sees in the TUI: a synthetic message without a description is hidden.
	// No address (and so no token) in it: the TUI prints it as plain text.
	expect(present(first.synthetic.at(-1)).description).toBe("Desk mode on");
	expect(await first.visible("ses_main")).toEqual([...desk, "read"]);
	// Every request says, in the system prompt, that the desk is where the user reads posts: not to retell them in chat.
	expect((await first.request("ses_main")).system).toEqual([
		expect.stringContaining("In chat to the user, name a post by its title"),
	]);
	// The rarely needed ones are in Code Mode; the rest are direct tools.
	expect(desk.filter((name) => present(first.tools.get(name)).options?.codemode !== false)).toEqual([
		"desk_adopt",
		"desk_claim",
		"desk_prioritize",
	]);
	expect(await first.visible("ses_sub")).toEqual([...desk, "read"]);
	expect(await first.visible("ses_other")).toEqual(["read"]);
	await expect(first.tool("desk_list", "ses_other", {})).rejects.toThrow("The desk is off for this session");
});

test("the plugin started the service, detached, in its store; a subagent's question belongs to its root session", async () => {
	expect(await Effect.runPromise(answering(port))).toBe(true);
	const result = await first.tool("desk_ask", "ses_sub", { title: "From a subagent?", body: "Details." });
	const id = present(present(/Asked ([0-9a-f-]{36})\./.exec(result.content))[1]);
	const text = await readFile(join(home, `${id}.md`), "utf8");
	expect(text).toContain("session: ses_main\n");
	expect(text).toContain("directory: /work/phantom\n");
	expect((await first.tool("desk_list", "ses_main", {})).content).toContain(`${id} From a subagent?`);
	// A title an entry's file can't hold never leaves: the agent is told what a title must be.
	await expect(first.tool("desk_ask", "ses_sub", { title: "Two\nlines", body: "" })).rejects.toThrow(
		"a title of one line, not blank",
	);
	expect(await readFile(join(home, "service.log"), "utf8")).toContain(`desk: serving ${home}`);
});

test("the TUI badge's data, over the plugin's RPC: while connected, a desk-mode session's desk, a subagent's its top-level session's; each change emitted", async () => {
	const page = `http://127.0.0.1:${port}/sessions/ses_main?token=${testToken}`;
	await eventually(async () => (await first.status("ses_main"))?.waiting === 1);
	expect(await first.status("ses_main")).toEqual({ page, waiting: 1, critical: 0 });
	expect(await first.status("ses_sub")).toEqual({ page, waiting: 1, critical: 0 });
	// Not in desk mode: no badge.
	expect(await first.status("ses_other")).toBeNull();
	// The connection and the service's views so far: the TUI was told to ask again.
	expect(first.changed().length).toBeGreaterThan(0);
	expect(first.changed().every((event) => JSON.stringify(event.data) === "{}")).toBe(true);
	const before = first.changed().length;
	await first.tool("desk_ask", "ses_main", { title: "Counted?", body: "", priority: "critical" });
	await eventually(() => first.changed().length > before);
	await eventually(async () => (await first.status("ses_main"))?.critical === 1);
	expect(await first.status("ses_main")).toEqual({ page, waiting: 2, critical: 1 });
});

test("the plugin is the service's way into its OpenCode: the user's reply goes out through it, and so do moves", async () => {
	const asked = (await first.tool("desk_ask", "ses_main", { title: "Deliver me?", body: "Details." })).content;
	const id = present(present(/Asked ([0-9a-f-]{36})/.exec(asked))[1]) as EntryId;
	const page = `http://127.0.0.1:${port}/`;
	await reply(page, { drafts: [{ entry: id, text: "Yes, deliver." }], delivery: "steer" }, [], {
		authorization: `Bearer ${testToken}`,
	});
	const prompt = await eventually(() => first.prompts.find((candidate) => candidate.text.includes("Yes, deliver.")));
	expect(prompt.sessionID).toBe("ses_main");
	expect(prompt.id).toMatch(/^msg_/);
	// The plugin looked the session up for the service (the desk's name); a move in its OpenCode makes the service ask again.
	const desks = async () =>
		present(Array.from(await rpc(page, (desk) => desk.view({}).pipe(Stream.take(1), Stream.runCollect)))[0]).desks.map(
			(desk) => [desk.session, desk.title, desk.folder],
		);
	await eventually(async () => (await desks())[0]?.[1] === "Main");
	expect(await desks()).toEqual([["ses_main", "Main", "phantom"]]);
	// Moved (within this directory, so the plugin stays connected), and renamed meanwhile: the desk's name follows.
	present(sessions[0]).title = "Main, renamed";
	first.emit({ type: "session.moved", data: { sessionID: S("ses_main") } });
	await eventually(async () => (await desks())[0]?.[1] === "Main, renamed");
	present(sessions[0]).title = "Main";
});

test("a second plugin instance (another OpenCode) shares the one service and the switch", async () => {
	second = fakeContext(home, sessions);
	second.storage.set("on/ses_main", true); // OpenCode's plugin storage is shared; here each fake has its own
	cleanups.push(await load(second));
	expect((await second.tool("desk_list", "ses_main", {})).content).toContain("From a subagent?");
	const log = await readFile(join(home, "service.log"), "utf8");
	expect(log.match(/desk: serving/g)).toHaveLength(1);
	// The page counts sessions in desk mode, not plugin instances: both report ses_main, which counts once.
	const page = `http://127.0.0.1:${port}/`;
	const view = await rpc(page, (desk) => desk.view({}).pipe(Stream.take(1), Stream.runCollect));
	// One service for both (its log says it started once, above), and the switch is shared.
	expect(present(Array.from(view)[0])).toMatchObject({ deskMode: ["ses_main"] });
});

test("/desk-mode again turns it off", async () => {
	const before = first.changed().length;
	await first.command("desk-mode", "ses_sub");
	expect(first.storage.has("on/ses_main")).toBe(false);
	expect(present(first.synthetic.at(-1)).text).toContain("Desk mode is off");
	expect(present(first.synthetic.at(-1)).description).toBe("Desk mode off");
	expect(await first.visible("ses_main")).toEqual(["read"]);
	// Its last session in desk mode gone, the first instance hangs up; the second still has ses_main on.
	const page = `http://127.0.0.1:${port}/`;
	const view = async () =>
		present(Array.from(await rpc(page, (desk) => desk.view({}).pipe(Stream.take(1), Stream.runCollect)))[0]);
	await eventually(async () => (await view()).deskMode.length === 1);
	expect(await view()).toMatchObject({ deskMode: ["ses_main"] });
	// Hung up: no badge from the first instance (nor would there be: desk mode is off in its storage), and the TUI is
	// told; the second's still has the desk.
	await eventually(() => first.changed().length > before);
	expect(await first.status("ses_main")).toBeNull();
	expect(await second.status("ses_main")).toMatchObject({
		page: `http://127.0.0.1:${port}/sessions/ses_main?token=${testToken}`,
	});
});

test("the service exits once every plugin instance has gone", async () => {
	for (const cleanup of cleanups) await cleanup();
	cleanups = [];
	// Watch the log: it says when the service is gone.
	await eventually(async () => (await readFile(join(home, "service.log"), "utf8")).includes("desk: exiting"), 5000);
	await Bun.sleep(100);
	expect(await Effect.runPromise(answering(port))).toBe(false);
	expect((await readdir(home)).filter((name) => name.endsWith(".md"))).toHaveLength(3);
});

test("another program that answers 401 is still a port taken: only the desk's own challenge says the token changed", async () => {
	const elsewhere = await mkdtemp(join(tmpdir(), "desk-taken-401-"));
	const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 401 }) });
	const context = fakeContext(elsewhere, sessions, { port: other.port });
	const unload = await load(context);
	try {
		await expect(context.command("desk-mode", "ses_main")).rejects.toThrow(
			`Port ${other.port} is taken by another program`,
		);
	} finally {
		await unload();
		other.stop(true);
		await rm(elsewhere, { recursive: true, force: true });
	}
});

test("a desk service that doesn't accept this OpenCode's token isn't a port taken: the tools say the token changed, and what to do", async () => {
	const rightsHome = await mkdtemp(join(tmpdir(), "desk-token-"));
	// A service that made its token in the Keychain before it was recreated: this plugin (the preload's token) isn't let in.
	const service = await startService({ store: rightsHome, token: Redacted.make("another-token") });
	const context = fakeContext(rightsHome, sessions, { port: service.port });
	const unload = await load(context);
	try {
		const why = `The desk service on port ${service.port} didn't accept this OpenCode's token: the token in the Keychain changed while it ran. Restart the desk service (kill the pid in ${join(rightsHome, "service.json")}) and /reload.`;
		await expect(context.command("desk-mode", "ses_main")).rejects.toThrow(why);
		context.storage.set("on/ses_main", true);
		await expect(context.tool("desk_list", "ses_main", {})).rejects.toThrow(why);
		await expect(context.tool("desk_list", "ses_main", {})).rejects.not.toThrow("taken by another program");
	} finally {
		await unload();
		await service.close();
	}
});

test("a stuck service: /desk-mode and the tools fail after the timeout instead of waiting for good", async () => {
	const stuck = await mkdtemp(join(tmpdir(), "desk-stuck-"));
	// Takes connections on the port, never answers.
	const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const context = fakeContext(stuck, sessions, { timeout: "300 millis", port: listener.port });
	const unload = await load(context);
	try {
		await expect(context.command("desk-mode", "ses_main")).rejects.toThrow("didn't answer within");
		context.storage.set("on/ses_main", true);
		await expect(context.tool("desk_list", "ses_main", {})).rejects.toThrow("didn't answer within");
	} finally {
		await unload();
		listener.stop(true);
		await rm(stuck, { recursive: true, force: true });
	}
});

test("another program on the port: nothing is started, and /desk-mode and the tools say why", async () => {
	const elsewhere = await mkdtemp(join(tmpdir(), "desk-taken-"));
	const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("someone else") });
	const context = fakeContext(elsewhere, sessions, { port: other.port });
	const unload = await load(context);
	try {
		const why = `Port ${other.port} is taken by another program, so the desk service can't run there`;
		await expect(context.command("desk-mode", "ses_main")).rejects.toThrow(why);
		context.storage.set("on/ses_main", true);
		await expect(context.tool("desk_list", "ses_main", {})).rejects.toThrow(why);
		// The tools' error tells the agent what the user can do about it.
		await expect(context.tool("desk_ask", "ses_main", { title: "Q?", body: "" })).rejects.toThrow(
			"The user sets the desk plugin's port option (or DESK_PORT) to a free port and runs /reload",
		);
		expect(await readdir(elsewhere)).not.toContain("service.log");
	} finally {
		await unload();
		other.stop(true);
		await rm(elsewhere, { recursive: true, force: true });
	}
});

test("an option that isn't valid doesn't crash the load or fall back to a default: nothing connects or starts, and /desk-mode and the tools name the option", async () => {
	const invalid = await mkdtemp(join(tmpdir(), "desk-invalid-"));
	const context = fakeContext(invalid, sessions, { port: "nope" });
	const unload = await load(context);
	try {
		const why = "The desk's `port` option isn't valid:";
		const fix = "Fix it in opencode.json (or DESK_PORT) and /reload.";
		await expect(context.command("desk-mode", "ses_main")).rejects.toThrow(why);
		await expect(context.command("desk-mode", "ses_main")).rejects.toThrow(fix);
		// Refused before it changed anything.
		expect(context.storage.get("on/ses_main")).toBeUndefined();

		context.storage.set("on/ses_main", true);
		await expect(context.tool("desk_list", "ses_main", {})).rejects.toThrow(why);
		await expect(context.tool("desk_ask", "ses_main", { title: "Q?", body: "" })).rejects.toThrow(fix);
		// Desk mode is off for a session that never turned it on, but the reason is still the setting's.
		await expect(context.tool("desk_list", "ses_other", {})).rejects.toThrow(why);

		// No badge, and the TUI asking gets an answer rather than an error.
		expect(await context.status("ses_main")).toBeNull();
		expect(await readdir(invalid)).toEqual([]);
	} finally {
		await unload();
		await rm(invalid, { recursive: true, force: true });
	}
});

test("the service's log is set aside as <log>.1 at a start once it's past the limit, replacing the one before; a small one stays", async () => {
	const dir = await mkdtemp(join(tmpdir(), "desk-log-"));
	const log = join(dir, "service.log");
	const rotate = (limit: number) => Effect.runPromise(rotateLog(log, limit).pipe(Effect.provide(BunServices.layer)));
	try {
		await rotate(10);
		expect(await Bun.file(log).exists()).toBe(false);

		await Bun.write(log, "small");
		await rotate(10);
		expect(await Bun.file(log).text()).toBe("small");

		await Bun.write(`${log}.1`, "older");
		await Bun.write(log, "past the limit");
		await rotate(10);
		expect(await Bun.file(log).exists()).toBe(false);
		expect(await Bun.file(`${log}.1`).text()).toBe("past the limit");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

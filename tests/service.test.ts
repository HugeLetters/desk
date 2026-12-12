/**
 * The service through its public seams: plugin instances and pages on its API (the WebSocket at `/rpc`), its HTTP, the store's files,
 * and fake OpenCode servers on the other side.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { Outdated, type View } from "../src/api/api";
import { build, protocol } from "../src/api/protocol";
import { tokenCookie } from "../src/api/routes";
import { type EntryId, parse } from "../src/model/entry";
import { type AbsolutePath, Port } from "../src/model/paths";
import * as App from "../src/service/app";
import { changedOnDisk, outdatedBy } from "../src/service/transport/rpc";
import { Secrets } from "../src/shared/secrets";
import * as Settings from "../src/shared/settings";
import * as Token from "../src/shared/token";
import { D, E, S } from "./support/ids";
import { expectBuiltPage } from "./support/page";
import { present } from "./support/present";
import { api, eventually, rpc, type Service, startService, wsUrl } from "./support/service";
import { testToken } from "./support/setup";

let service: Service;
beforeEach(async () => {
	service = await startService();
});
afterEach(() => service.close());

const entryFiles = async () => (await readdir(service.store)).filter((name) => name.endsWith(".md")).sort();
const read = async (id: string) =>
	present(
		parse(id as EntryId, await readFile(join(service.store, `${id}.md`), "utf8")).pipe((option) =>
			option._tag === "Some" ? option.value : undefined,
		),
	);
/** An agent in `session`, as the plugin names its caller. */
const agent = (session: string, directory = D("/w")) => ({ _tag: "Agent" as const, session: S(session), directory });
const user = { _tag: "User" as const };
const question = (title: string, extra: { parent?: EntryId; labels?: Array<string> } = {}) => ({
	title,
	body: `About ${title}.`,
	...extra,
});
/** The latest view of `session`'s desk (waits for the first). */
const view = (session?: string) =>
	service
		.rpc((client) => client.view({ session }).pipe(Stream.take(1), Stream.runCollect))
		.then((views) => present(Array.from(views)[0]));

describe("entries", () => {
	test("an agent's question is a file in the flat store, with its root session and directory", async () => {
		const plugin = service.plugin();
		const asked = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/work/phantom") },
			question: question("Which icon?"),
		});
		expect(await entryFiles()).toEqual([`${asked.id}.md`]);
		expect(await read(asked.id)).toMatchObject({
			session: S("ses_a"),
			directory: D("/work/phantom"),
			asker: "agent",
			status: "open",
			title: "Which icon?",
			pending: null,
			untold: false,
		});
		expect(asked.url.href).toBe(`${service.url}sessions/ses_a/questions/${asked.id}`);
	});

	test("the service reads the store again on restart, and takes in edits made by others", async () => {
		const plugin = service.plugin();
		const asked = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/w") },
			question: question("Kept?"),
		});
		await service.close(false);
		service = await startService({ store: service.store });
		expect(await service.plugin().request("list", { session: S("ses_a") })).toContain(`${asked.id} Kept?`);
		const text = await readFile(join(service.store, `${asked.id}.md`), "utf8");
		await writeFile(join(service.store, `${asked.id}.md`), text.replace("# Kept?", "# Edited by hand"));
		await eventually(async () =>
			(await service.plugin().request("list", { session: S("ses_a") })).includes("Edited by hand"),
		);
	});

	test("the rules: answerer answers, asker resolves, nothing resolves over open follow-ups, resolved leaves leave", async () => {
		const plugin = service.plugin();
		const asker = { session: S("ses_a"), directory: D("/w") };
		const root = await plugin.request("ask", { by: asker, question: question("Root") });
		const child = await plugin.request("ask", { by: asker, question: question("Child", { parent: root.id }) });
		expect(child.parent).toBe(root.id);
		await expect(plugin.request("answer", { by: asker, id: root.id, body: "x" })).rejects.toThrow(
			"the user answers it",
		);
		await expect(plugin.request("resolve", { by: agent("ses_a"), id: root.id })).rejects.toThrow(
			`1 open below it, so it can't be resolved yet: ${child.id}`,
		);
		// An id that isn't one doesn't even leave (the contract is checked on both sides); a well-formed one the desk doesn't have is refused by the desk.
		await expect(
			plugin.request("ask", { by: asker, question: question("Orphan", { parent: E("missing") }) }),
		).rejects.toThrow("Expected a UUID");
		const missing = E(crypto.randomUUID());
		await expect(
			plugin.request("ask", { by: asker, question: question("Orphan", { parent: missing }) }),
		).rejects.toThrow(`No desk entry ${missing}`);
		await plugin.request("resolve", { by: agent("ses_a"), id: child.id });
		await plugin.request("resolve", { by: agent("ses_a"), id: root.id });
		expect(await entryFiles()).toEqual([]);
	});

	test("the caller is named in each request, whichever client it comes from: an agent can't answer its own question, nor resolve the user's", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a") });
		const plugin = service.plugin(server);
		const asked = await plugin.request("ask", { by: agent("ses_a"), question: question("Ours?") });
		await expect(plugin.request("answer", { by: agent("ses_a"), id: asked.id, body: "x" })).rejects.toThrow(
			"the agents' own question; the user answers it",
		);
		// The user answers, then asks back: a question of the user's, below it.
		await service.reply([{ entry: asked.id, text: "Answer." }]);
		await service.reply([{ entry: asked.id, text: "And yours?" }]);
		await eventually(() => server.admitted.length === 2);
		const theirs = present((await view("ses_a")).entries.find((entry) => entry.asker === "user"));
		await eventually(async () => (await read(theirs.id)).pending === null);
		await expect(plugin.request("resolve", { by: agent("ses_a"), id: theirs.id })).rejects.toThrow(
			"was asked by the user; an agent marks done only its own questions",
		);
		await plugin.request("answer", { by: agent("ses_a"), id: theirs.id, body: "Mine." });
		await service.api((api) => api.resolve({ payload: { by: user, id: theirs.id } }));
		// Who's calling is what the request says, not the connection: here, the agent, through a client like the page's.
		await service.api((api) => api.resolve({ payload: { by: agent("ses_a"), id: asked.id } }));
		expect(await entryFiles()).toEqual([]);
	});
});

describe("delivery", () => {
	test("a refused delivery shows why on the page, doesn't hold up other sessions, and clears once it goes out", async () => {
		const refusing = service.fake.server("http://opencode-1");
		const fine = service.fake.server("http://opencode-2");
		refusing.session({ id: S("ses_a") });
		fine.session({ id: S("ses_b") });
		refusing.refuse = "Session is archived";
		const plugin = service.plugin(refusing);
		service.plugin(fine);
		const a = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/w") },
			question: question("A?"),
		});
		const b = await plugin.request("ask", {
			by: { session: S("ses_b"), directory: D("/w") },
			question: question("B?"),
		});
		await service.reply([
			{ entry: a.id, text: "yes" },
			{ entry: b.id, text: "no" },
		]);
		await eventually(() => fine.admitted.length === 1);
		const message = present(present(await read(a.id)).pending).message;
		await eventually(async () => (await view()).failures[message]?.cause.includes("Session is archived"));
		refusing.refuse = undefined;
		await eventually(() => refusing.admitted.length === 1);
		await eventually(async () => Object.keys((await view()).failures).length === 0);
	});

	test("a message goes through the plugin instance in the session's own directory, though another one attached first knows the session too", async () => {
		const other = service.fake.server("http://opencode-1");
		const own = service.fake.server("http://opencode-2");
		other.session({ id: S("ses_a"), directory: D("/work/b") });
		own.session({ id: S("ses_a"), directory: D("/work/b") });
		const first = service.plugin(other, D("/work/a"));
		await first.url();
		service.plugin(own, D("/work/b"));
		await eventually(async () => (await service.attached()) === 2);
		const asked = await first.request("ask", {
			by: { session: S("ses_a"), directory: D("/work/b") },
			question: question("A?"),
		});
		await service.reply([{ entry: asked.id, text: "yes" }]);
		await eventually(() => own.admitted.length === 1);
		expect(other.admitted).toEqual([]);
	});

	test("a message to a session that no OpenCode answers for says why on the page, instead of waiting without a reason", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a"), directory: D("/work/a") });
		const plugin = service.plugin(server, D("/work/a"));
		const asked = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/work/a") },
			question: question("A?"),
		});
		server.down = true;
		await service.reply([{ entry: asked.id, text: "yes" }]);
		const message = present(present(await read(asked.id)).pending).message;
		await eventually(async () => (await view()).failures[message]?.cause.includes("didn't answer"));
		server.down = false;
		await eventually(() => server.admitted.length === 1);
	});

	test("the user's answer reaches its session once, as one message per session, and leaves the outbox", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a"), directory: D("/work/phantom") });
		server.session({ id: S("ses_b"), directory: D("/work/phantom") });
		const plugin = service.plugin(server);
		const a = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/work/phantom") },
			question: question("A?"),
		});
		const a2 = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/work/phantom") },
			question: question("A2?"),
		});
		const b = await plugin.request("ask", {
			by: { session: S("ses_b"), directory: D("/work/phantom") },
			question: question("B?"),
		});
		const sent = await service.reply([
			{ entry: a.id, text: "yes" },
			{ entry: a2.id, text: "also" },
			{ entry: b.id, text: "no" },
		]);
		expect(sent).toBe(3);
		await eventually(() => server.admitted.length === 2);
		const [toA, toB] = [
			present(server.admitted.find((p) => p.sessionID === "ses_a")),
			present(server.admitted.find((p) => p.sessionID === "ses_b")),
		];
		expect(toA.text).toContain(`## ${a.id} Answered: A?\n\nyes`);
		// Where to reply is said with it: on the desk, under the entry.
		expect(toA.text).toMatch(/^From the desk:/);
		expect(toA.text).toContain(`## ${a2.id} Answered: A2?\n\nalso`);
		expect(toA.id).toStartWith("msg_");
		expect(toA.delivery).toBe("queue");
		expect(toB.text).toContain("no");
		await eventually(async () => (await read(a.id))?.pending === null);
		expect(await read(a.id)).toMatchObject({ status: "answered", answer: "yes", pending: null });
		await Bun.sleep(200);
		expect(server.calls).toHaveLength(2);
	});

	test("the user can discard a delivery that can't happen (its session is gone): the text stays, the entry can be resolved, nothing goes out later", async () => {
		const plugin = service.plugin();
		const asked = await plugin.request("ask", {
			by: { session: S("ses_gone"), directory: D("/w") },
			question: question("Gone?"),
		});
		await service.reply([{ entry: asked.id, text: "Too late" }], "steer");
		await expect(plugin.request("resolve", { by: agent("ses_gone"), id: asked.id })).rejects.toThrow(
			"hasn't reached the session yet",
		);
		await service.api((api) => api.discard({ payload: { entry: asked.id } }));
		expect(await read(asked.id)).toMatchObject({ status: "answered", answer: "Too late", pending: null });
		await expect(service.api((api) => api.discard({ payload: { entry: asked.id } }))).rejects.toMatchObject({
			_tag: "NothingUndelivered",
			id: asked.id,
		});
		const server = service.fake.server("http://opencode-late");
		server.session({ id: S("ses_gone") });
		service.plugin(server);
		await Bun.sleep(300);
		expect(server.calls).toHaveLength(0);
		await plugin.request("resolve", { by: agent("ses_gone"), id: asked.id });
	});

	test("with no OpenCode that knows the session, it stays answered, not delivered, and goes out once one connects", async () => {
		const plugin = service.plugin();
		const asked = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/w") },
			question: question("Later?"),
		});
		await service.reply([{ entry: asked.id, text: "now" }], "steer");
		await Bun.sleep(200);
		const pending = await read(asked.id);
		expect(pending).toMatchObject({ status: "answered", pending: { delivery: "steer" } });
		expect(pending?.pending?.message).toStartWith("msg_");
		expect(present((await view("ses_a")).entries[0]).pending).toEqual(present(pending).pending);
		await expect(plugin.request("resolve", { by: agent("ses_a"), id: asked.id })).rejects.toThrow(
			"hasn't reached the session yet",
		);

		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a") });
		service.plugin(server);
		await eventually(() => server.admitted.length === 1);
		expect(server.admitted[0]).toMatchObject({
			sessionID: S("ses_a"),
			id: present(present(pending).pending).message,
			delivery: "steer",
		});
		await eventually(async () => (await read(asked.id))?.pending === null);
	});

	test("the desks are the sessions with entries and those in desk mode, an empty one included", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a"), title: "Asked" });
		server.session({ id: S("ses_b"), title: "Empty" });
		const plugin = service.plugin(server);
		await plugin.request("ask", { by: { session: S("ses_a"), directory: D("/w") }, question: question("Q") });
		await plugin.request("modes", { sessions: [S("ses_b")] });
		await eventually(async () => (await view()).desks.length === 2);
		expect((await view()).desks.map((desk) => [desk.session, desk.waiting])).toEqual([
			[S("ses_a"), 1],
			[S("ses_b"), 0],
		]);
		// Out of desk mode with nothing on it: gone; with an unresolved entry: still there.
		await plugin.request("modes", { sessions: [] });
		await eventually(async () => (await view()).desks.length === 1);
		expect((await view()).desks.map((desk) => desk.session)).toEqual([S("ses_a")]);
	});

	test("while its session is out of desk mode, a reply waits, not delivered; it goes out once, when desk mode is on", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a") });
		const plugin = service.plugin(server);
		const asked = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/w") },
			question: question("Off?"),
		});
		await plugin.request("modes", { sessions: [] });
		await eventually(async () => (await view("ses_a")).deskMode.length === 0);
		await service.reply([{ entry: asked.id, text: "later" }], "steer");
		await Bun.sleep(200);
		expect(server.calls).toHaveLength(0);
		expect((await read(asked.id))?.pending).not.toBeNull();

		await plugin.request("modes", { sessions: [S("ses_a")] });
		await eventually(() => server.admitted.length === 1);
		await eventually(async () => (await read(asked.id))?.pending === null);
		expect(server.admitted).toHaveLength(1);
	});

	test("a lost reply is retried under the same message id, so the session gets it once", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a") });
		server.loseNextReply = true;
		const plugin = service.plugin(server);
		const asked = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/w") },
			question: question("Once?"),
		});
		await service.reply([{ entry: asked.id, text: "once" }]);
		await eventually(async () => (await read(asked.id))?.pending === null);
		expect(server.calls.length).toBeGreaterThanOrEqual(2);
		expect(new Set(server.calls.map((call) => call.id)).size).toBe(1);
		expect(server.admitted).toHaveLength(1);
	});

	test("an undelivered message survives a restart of the service", async () => {
		const asked = await service
			.plugin()
			.request("ask", { by: { session: S("ses_a"), directory: D("/w") }, question: question("Restart?") });
		await service.reply([{ entry: asked.id, text: "kept" }]);
		const message = await eventually(async () => (await read(asked.id))?.pending?.message);
		await service.close(false);
		service = await startService({ store: service.store });
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a") });
		service.plugin(server);
		await eventually(() => server.admitted.length === 1);
		expect(present(server.admitted[0]).id).toBe(message);
	});

	test("the user's reply on an entry not waiting for an answer is a follow-up in the same session", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a") });
		const plugin = service.plugin(server);
		const asked = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/w") },
			question: question("Agents'"),
		});
		await service.reply([{ entry: asked.id, text: "Answer." }]);
		await service.reply([{ entry: asked.id, text: "A question back?\n\nDetails." }]);
		await eventually(() => server.admitted.length === 2);
		const followUp = present((await view("ses_a")).entries.find((entry) => entry.asker === "user"));
		expect(followUp).toMatchObject({
			parent: asked.id,
			session: S("ses_a"),
			directory: D("/w"),
			title: "A question back?",
		});
		// Two messages, one per Submit; in whichever order they went out.
		expect(server.admitted.map((prompt) => prompt.text).join("\n")).toContain(
			`## ${followUp.id} New question from the user (follow-up to ${asked.id})`,
		);
		await plugin.request("answer", { by: agent("ses_a"), id: followUp.id, body: "Here." });
		await eventually(async () => (await read(followUp.id))?.pending === null);
		await service.api((api) => api.resolve({ payload: { by: user, id: followUp.id } }));
		expect(await entryFiles()).toEqual([`${asked.id}.md`]);
	});

	test("the user's Mark done takes what's answered below along; an open question below still refuses it, and an agent's done takes nothing", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a") });
		const plugin = service.plugin(server);
		const asker = { session: S("ses_a"), directory: D("/w") };
		const root = await plugin.request("ask", { by: asker, question: question("Root") });
		const answered = await plugin.request("ask", { by: asker, question: question("Answered", { parent: root.id }) });
		const open = await plugin.request("ask", { by: asker, question: question("Open", { parent: answered.id }) });
		await service.reply([{ entry: answered.id, text: "Yes." }]);
		await eventually(async () => (await read(answered.id))?.pending === null);
		await expect(service.api((api) => api.resolve({ payload: { by: user, id: root.id } }))).rejects.toMatchObject({
			_tag: "OpenBelow",
			below: [open.id],
		});
		expect(await read(answered.id)).toMatchObject({ status: "answered" });
		await expect(plugin.request("resolve", { by: agent("ses_a"), id: answered.id })).rejects.toThrow(open.id);
		await service.reply([{ entry: open.id, text: "Also yes." }]);
		await eventually(async () => (await read(open.id))?.pending === null);
		await expect(plugin.request("resolve", { by: agent("ses_a"), id: root.id })).rejects.toThrow("open below it");
		await service.api((api) => api.resolve({ payload: { by: user, id: root.id } }));
		// All resolved, and the desk has nothing unresolved left, so nothing waits to be told: the whole thread leaves.
		expect(await entryFiles()).toEqual([]);
	});

	test("the user resolving an agent's entry sends nothing; the notice rides with their next message, and the entry leaves once it's delivered", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a") });
		const plugin = service.plugin(server);
		const asker = { session: S("ses_a"), directory: D("/w") };
		const q1 = await plugin.request("ask", { by: asker, question: question("One") });
		const q2 = await plugin.request("ask", { by: asker, question: question("Two") });
		const q3 = await plugin.request("ask", { by: asker, question: question("Three") });
		await service.api((api) => api.resolve({ payload: { by: user, id: q2.id } }));
		await service.api((api) => api.resolve({ payload: { by: user, id: q3.id } }));
		await Bun.sleep(200);
		expect(server.calls).toHaveLength(0);
		expect(await read(q2.id)).toMatchObject({ status: "resolved", untold: true, pending: null });
		expect(await view("ses_a").then((desk) => desk.entries.map((entry) => entry.id))).toContain(q2.id);

		await service.reply([{ entry: q1.id, text: "bla" }]);
		await eventually(() => server.admitted.length === 1);
		const text = present(server.admitted[0]).text;
		expect(text).toContain(`## ${q1.id} Answered: One\n\nbla`);
		expect(text).toContain(`## ${q2.id} Resolved by the user: Two`);
		expect(text).toContain(`## ${q3.id} Resolved by the user: Three`);
		expect(text.indexOf("Answered: One")).toBeLessThan(text.indexOf("Resolved by the user: Two"));
		expect(server.admitted).toHaveLength(1);

		// Told: the resolved entries leave, the answered one stays.
		await eventually(async () => (await entryFiles()).length === 1);
		expect(await entryFiles()).toEqual([`${q1.id}.md`]);
	});

	test("a resolved entry still on the desk takes a follow-up from the user, below it, and stays while that's open", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a") });
		const plugin = service.plugin(server);
		const asker = { session: S("ses_a"), directory: D("/w") };
		const done = await plugin.request("ask", { by: asker, question: question("Done?") });
		await plugin.request("ask", { by: asker, question: question("Open") });
		await service.api((api) => api.resolve({ payload: { by: user, id: done.id } }));

		await service.reply([{ entry: done.id, text: "No wait, actually…" }]);
		const below = present((await view("ses_a")).entries.find((entry) => entry.parent === done.id));
		expect(below).toMatchObject({ asker: "user", status: "open", question: "No wait, actually…" });
		expect(await read(done.id)).toMatchObject({ status: "resolved" });
		await eventually(() => server.admitted.length === 1);
		expect(present(server.admitted[0]).text).toContain("No wait, actually…");
	});

	test("an entry the user resolved, not yet told, is still there after a restart of the service while its desk has something unresolved", async () => {
		const plugin = service.plugin();
		const asker = { session: S("ses_a"), directory: D("/w") };
		const quiet = await plugin.request("ask", { by: asker, question: question("Quiet") });
		await plugin.request("ask", { by: asker, question: question("Open") });
		await service.api((api) => api.resolve({ payload: { by: user, id: quiet.id } }));
		await service.close(false);
		service = await startService({ store: service.store });
		expect(await read(quiet.id)).toMatchObject({ status: "resolved", untold: true });
	});

	test("resolving the last unresolved entry of a session drops the untold ones too, and sends nothing", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a") });
		const plugin = service.plugin(server);
		const asker = { session: S("ses_a"), directory: D("/w") };
		const first = await plugin.request("ask", { by: asker, question: question("First") });
		const second = await plugin.request("ask", { by: asker, question: question("Second") });
		const other = await plugin.request("ask", { by: { ...asker, session: S("ses_b") }, question: question("Other") });
		await service.api((api) => api.resolve({ payload: { by: user, id: first.id } }));
		expect(await read(first.id)).toMatchObject({ untold: true });
		await service.api((api) => api.resolve({ payload: { by: user, id: second.id } }));
		expect(await entryFiles()).toEqual([`${other.id}.md`]);
		await Bun.sleep(200);
		expect(server.calls).toHaveLength(0);
	});

	test("an agent resolving a session's last unresolved entry drops its untold ones", async () => {
		const plugin = service.plugin();
		const asker = { session: S("ses_a"), directory: D("/w") };
		const told = await plugin.request("ask", { by: asker, question: question("Told") });
		const mine = await plugin.request("ask", { by: asker, question: question("Mine") });
		await service.api((api) => api.resolve({ payload: { by: user, id: told.id } }));
		await plugin.request("resolve", { by: agent("ses_a"), id: mine.id });
		expect(await entryFiles()).toEqual([]);
	});

	test("a refused reply comes back as the desk's refusal (409), and the files sent with it aren't kept", async () => {
		const gone = E(crypto.randomUUID());
		const local = crypto.randomUUID();
		await expect(
			service.reply([{ entry: gone, text: `![a](attachment:${local})` }], "queue", [
				{ id: local, name: "a.png", data: new Blob(["AAAA"]) },
			]),
		).rejects.toMatchObject({ _tag: "NoSuchEntry", id: gone });
		expect(await readdir(join(service.store, "attachments")).catch(() => [])).toEqual([]);
		// Not a reply at all: refused before anything is stored.
		expect((await service.fetch("api/reply", { method: "POST", body: new FormData() })).status).toBe(400);
		const form = new FormData();
		form.append("reply", "not json");
		form.append(local, new Blob(["AAAA"]), "a.png");
		expect((await service.fetch("api/reply", { method: "POST", body: form })).status).toBe(400);
		expect(await readdir(join(service.store, "attachments")).catch(() => [])).toEqual([]);
	});

	test("attachments: stored under the store, linked as /attachments/…, passed to the session, served to the page", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_a") });
		const asked = await service
			.plugin(server)
			.request("ask", { by: { session: S("ses_a"), directory: D("/w") }, question: question("Picture?") });
		const local = crypto.randomUUID();
		// Bigger than both 16 MiB defaults (Bun's WebSocket message, Effect RPC's buffer) once base64: a video's size.
		const data = new Uint8Array(20 * 1024 * 1024).fill(7);
		await service.reply([{ entry: asked.id, text: `Here: ![shot](attachment:${local})` }], "queue", [
			{ id: local, name: "shot.png", data: new Blob([data]) },
		]);
		await eventually(() => server.admitted.length === 1);
		const answer = present(present(await read(asked.id)).answer);
		const file = present(present(/\/(attachments\/[0-9a-f-]{36}\.png)/.exec(answer))[1]);
		expect(present(server.admitted[0]).files.map(({ uri, name }) => ({ uri: uri.href, name }))).toEqual([
			{ uri: `file://${service.store}/${file}`, name: "shot" },
		]);
		expect((await (await service.fetch(`${file}`)).arrayBuffer()).byteLength).toBe(data.length);
	});
});

describe("desks", () => {
	test("each top-level session has its own desk, named after its title and folder; it follows the session that moves", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_p"), title: "Phantom", directory: D("/work/phantom") });
		server.session({ id: S("ses_q"), title: "Persona", directory: D("/work/phantom-p5") });
		const plugin = service.plugin(server, D("/work/phantom"));
		const p = await plugin.request("ask", {
			by: { session: S("ses_p"), directory: D("/work/phantom") },
			question: question("P?"),
		});
		await plugin.request("ask", {
			by: { session: S("ses_q"), directory: D("/work/phantom-p5") },
			question: question("Q?"),
		});
		expect(p.url.href).toBe(`${service.url}sessions/ses_p/questions/${p.id}`);
		const desk = await view("ses_p");
		expect(desk.desk).toEqual({ session: "ses_p", title: "Phantom", folder: "phantom", known: true });
		expect(desk.entries.map((entry) => entry.title)).toEqual(["P?"]);
		expect(desk.desks.map((other) => [other.title, other.folder, other.waiting])).toEqual([
			["Persona", "phantom-p5", 1],
			["Phantom", "phantom", 1],
		]);
		expect(await plugin.request("list", { session: S("ses_p") })).not.toContain("Q?");

		server.move(S("ses_p"), "/work/elsewhere");
		await eventually(async () => (await view("ses_p")).desk?.folder === "elsewhere");
		expect((await view("ses_p")).entries.map((entry) => entry.title)).toEqual(["P?"]);
	});

	test("a desk whose session no connected OpenCode knows is unknown, named after its entries' folder, until one does", async () => {
		await service
			.plugin()
			.request("ask", { by: { session: S("ses_p"), directory: D("/work/phantom/app") }, question: question("Where?") });
		expect((await view()).desks.map((desk) => [desk.session, desk.title, desk.known])).toEqual([
			["ses_p", "app", false],
		]);
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_p"), title: "App work", directory: D("/work/phantom/app") });
		service.plugin(server);
		await eventually(async () => (await view()).desks[0]?.title === "App work");
	});

	test("a lookup that fails isn't taken for an unknown session: the name comes once the plugin answers, with no reconnect", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_p"), title: "Phantom", directory: D("/work/phantom") });
		const plugin = service.plugin(server);
		await plugin.url();
		server.down = true;
		await plugin.request("ask", {
			by: { session: S("ses_p"), directory: D("/work/phantom") },
			question: question("Where?"),
		});
		expect((await view()).desks.map((desk) => desk.known)).toEqual([false]);
		server.down = false;
		await eventually(async () => (await view()).desks[0]?.title === "Phantom");
	});

	test("a known name stays while OpenCode is away; the next connect catches a rename missed meanwhile", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_p"), title: "Phantom", directory: D("/work/phantom") });
		const first = service.plugin(server);
		await first.request("ask", {
			by: { session: S("ses_p"), directory: D("/work/phantom") },
			question: question("Where?"),
		});
		await eventually(async () => (await view()).desks[0]?.title === "Phantom");

		await first.close();
		server.sessions.set(S("ses_p"), { ...present(server.sessions.get(S("ses_p"))), title: "Renamed" });
		await eventually(async () => (await service.attached()) === 0);
		expect((await view()).desks.map((desk) => [desk.title, desk.known])).toEqual([["Phantom", true]]);

		service.plugin(server);
		await eventually(async () => (await view()).desks[0]?.title === "Renamed");
	});

	test("a desk with nothing on it yet is named, from its session in desk mode", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_p"), title: "Fresh", directory: D("/work/desk") });
		const plugin = service.plugin(server);
		expect((await plugin.request("page", { session: S("ses_p") })).url.href).toBe(`${service.url}sessions/ses_p`);
		await eventually(async () => (await view("ses_p")).desk?.title === "Fresh");
	});

	test("a parent on another session's desk is refused, asking and adopting: a thread stays on one desk", async () => {
		const plugin = service.plugin();
		const theirs = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/w") },
			question: question("Theirs?"),
		});
		await expect(
			plugin.request("ask", {
				by: { session: S("ses_b"), directory: D("/w") },
				question: question("Mine?", { parent: theirs.id }),
			}),
		).rejects.toThrow("another session's desk");
		const mine = await plugin.request("ask", {
			by: { session: S("ses_b"), directory: D("/w") },
			question: question("Mine?"),
		});
		await expect(plugin.request("adopt", { id: mine.id, parent: theirs.id })).rejects.toThrow("another session's desk");
	});

	test("a session claims another's desk: its entries and their undelivered answers become the claimer's; refused while that session is in desk mode", async () => {
		const server = service.fake.server("http://opencode-1");
		server.session({ id: S("ses_new"), title: "New", directory: D("/w") });
		const plugin = service.plugin(server);
		const old = await plugin.request("ask", {
			by: { session: S("ses_old"), directory: D("/w") },
			question: question("Old?"),
		});
		await service.reply([{ entry: old.id, text: "The answer" }]);
		expect(await plugin.request("claim", { by: agent("ses_new"), from: S("ses_old") })).toBe(1);
		expect((await read(old.id)).session).toBe(S("ses_new"));
		// Delivered to the claimer now: it's in desk mode in this OpenCode.
		await eventually(() => server.admitted.length === 1);
		expect(present(server.admitted[0]).sessionID).toBe(S("ses_new"));
		await expect(plugin.request("claim", { by: agent("ses_other"), from: S("ses_new") })).rejects.toThrow(
			"is in desk mode",
		);
		await expect(plugin.request("claim", { by: agent("ses_new"), from: S("ses_none") })).rejects.toThrow(
			"nothing on the desk",
		);
	});

	test("without a session, the page lists the desks only", async () => {
		await service
			.plugin()
			.request("ask", { by: { session: S("ses_a"), directory: D("/w") }, question: question("Somewhere?") });
		const all = await view();
		expect(all.desk).toBeNull();
		expect(all.entries).toEqual([]);
		expect(all.desks).toEqual([{ session: "ses_a", title: "w", folder: "w", known: false, waiting: 1, critical: 0 }]);
	});

	test("a file that can't be read is in the view's unreadable, the readable entries still show", async () => {
		const plugin = service.plugin();
		const asked = await plugin.request("ask", {
			by: { session: S("ses_a"), directory: D("/w") },
			question: question("Readable"),
		});
		const broken = crypto.randomUUID();
		await writeFile(join(service.store, `${broken}.md`), "---\nlabels: [a, #5]\n---\n\n# Broken\n");
		await eventually(async () => (await view("ses_a")).unreadable.length === 1);
		const seen = await view("ses_a");
		expect(seen.entries.map((entry) => entry.id)).toEqual([asked.id]);
		expect(seen.unreadable).toMatchObject([{ file: join(service.store, `${broken}.md`) }]);
		expect(seen.unreadable[0]?.reason).toContain("header");
		expect((await view()).unreadable).toHaveLength(1);
	});

	test("a title of more than one line is refused at the API, by the client and by the service, writing nothing", async () => {
		await expect(
			service.plugin().request("ask", {
				by: { session: S("ses_a"), directory: D("/w") },
				question: { title: "Two\nlines", body: "x" },
			}),
		).rejects.toThrow("a title of one line, not blank");
		const ask = (title: string) =>
			service.fetch("api/ask", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					by: { _tag: "Agent", session: "ses_a", directory: "/w" },
					question: { title, body: "x" },
				}),
			});
		expect((await ask("Two\nlines")).status).toBe(400);
		expect((await ask(" ")).status).toBe(400);
		expect(await entryFiles()).toEqual([]);
	});

	test("a live view follows changes", async () => {
		const plugin = service.plugin();
		await plugin.request("ask", { by: { session: S("ses_a"), directory: D("/w") }, question: question("First") });
		const views = service.rpc((client) => client.view({ session: "ses_a" }).pipe(Stream.take(2), Stream.runCollect));
		await Bun.sleep(200);
		await plugin.request("ask", { by: { session: S("ses_a"), directory: D("/w") }, question: question("Second") });
		expect(Array.from(await views).map((one: View) => one.entries.length)).toEqual([1, 2]);
	});
});

describe("the page server", () => {
	test("stops within about a second while a page is open (its view stream never ends)", async () => {
		const page = service.rpc((client) => client.view({}).pipe(Stream.runDrain)).catch(() => {});
		await eventually(async () => (await service.clients()) === 1);
		const started = Date.now();
		await service.close();
		expect(Date.now() - started).toBeLessThan(3000);
		await page;
		service = await startService();
	});

	test("serves the page as built by Vite", async () => {
		await expectBuiltPage(service.url.replace(/\/$/, ""), service.cookie);
	});

	test("serves an entry's media from below its folder, and nothing outside it", async () => {
		const work = D(await mkdtemp(join(tmpdir(), "desk-work-")));
		await mkdir(join(work, "shots"));
		await writeFile(join(work, "shots", "a b.png"), "PNG");
		await writeFile(join(tmpdir(), "desk-outside.txt"), "secret");
		const asked = await service
			.plugin()
			.request("ask", { by: { session: S("ses_a"), directory: work }, question: question("Media?") });
		const get = (path: string) => service.fetch(`files/${asked.id}/${path}`);
		const found = await get("shots/a%20b.png");
		expect(found.status).toBe(200);
		expect(await found.text()).toBe("PNG");
		expect((await get("shots/missing.png")).status).toBe(404);
		expect((await get("..%2Fdesk-outside.txt")).status).toBe(403);
		expect((await service.fetch(`files/${E("00000000-0000-4000-8000-000000000000")}/shots/a%20b.png`)).status).toBe(
			404,
		);
		await rm(work, { recursive: true, force: true });
		await rm(join(tmpdir(), "desk-outside.txt"), { force: true });
	});

	test("a link to a desk or an entry opens the page, its assets from the root", async () => {
		const shell = await (await service.fetch()).text();
		for (const path of ["sessions/ses_a", "sessions/ses_a/questions/0190abcd"]) {
			const response = await service.fetch(`${path}`, { headers: { accept: "text/html" } });
			expect(response.status).toBe(200);
			expect(await response.text()).toBe(shell);
		}
		expect(shell).toMatch(/src="\/assets\//);
	});

	test("serves files relative to an entry's directory, nothing outside it", async () => {
		const directory = D(join(service.store, "work"));
		await mkdir(join(directory, "media"), { recursive: true });
		await writeFile(join(directory, "media", "a.txt"), "inside");
		const asked = await service
			.plugin()
			.request("ask", { by: { session: S("ses_a"), directory }, question: question("Media") });
		expect(await (await service.fetch(`files/${asked.id}/media/a.txt`)).text()).toBe("inside");
		expect((await service.fetch(`files/${asked.id}/..%2F..%2Fetc%2Fhosts`)).status).toBe(403);
		expect((await service.fetch(`files/nope/media/a.txt`)).status).toBe(404);
	});

	test("an entry whose directory isn't an absolute path stays on the desk, without a folder: no files, written back as it was, said once in the log", async () => {
		const logged: Array<string> = [];
		const spies = (["log", "warn", "error"] as const).map((method) =>
			spyOn(console, method).mockImplementation((...parts: Array<unknown>) => void logged.push(parts.join(" "))),
		);
		try {
			const asked = await service
				.plugin()
				.request("ask", { by: { session: S("ses_a"), directory: D("/w") }, question: question("Where?") });
			const file = join(service.store, `${asked.id}.md`);
			await writeFile(file, (await readFile(file, "utf8")).replace("directory: /w\n", "directory: relative/dir\n"));

			// Listed, as before: the page's desk and the agent's list.
			await eventually(async () => (await view("ses_a")).entries.some((entry) => entry.directory === null));
			expect(await service.plugin().request("list", { session: S("ses_a") })).toContain(`${asked.id} Where?`);

			// An unknown session's desk is named from its entries' folder: there's none to name it from.
			expect((await view()).desks).toMatchObject([{ session: "ses_a", folder: "", known: false }]);

			const files = await service.fetch(`files/${asked.id}/a.png`);
			expect(files.status).toBe(404);
			expect(await files.text()).toBe("this entry has no folder");

			// A write (the user's answer) puts the directory back as it was.
			await service.reply([{ entry: asked.id, text: "Here." }]);
			expect(await read(asked.id)).toMatchObject({ answer: "Here.", directory: null, directoryText: "relative/dir" });
			expect(await readFile(file, "utf8")).toContain("directory: relative/dir\n");
			await service.plugin().request("list", { session: S("ses_a") });
			await view("ses_a");

			const said = logged.filter((line) => line.includes(`entry ${asked.id}: its directory isn't an absolute path`));
			expect(said).toHaveLength(1);
			expect(said[0]).toContain("so its files can't be served");
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	test("refuses foreign hosts, cross-site writes and another site's page calling the API", async () => {
		expect((await service.fetch("", { headers: { host: "evil.example" } })).status).toBe(421);
		for (const path of ["rpc", "api/resolve", "api/reply"]) {
			expect(
				(await service.fetch(path, { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" })).status,
			).toBe(403);
		}
		// A browser sends its page's Origin with a WebSocket upgrade: another site's is refused, the page's own is not, and
		// a client that isn't a browser (the plugin) sends none.
		const views = (headers?: Record<string, string>) =>
			rpc(service.url, (client) => client.view({}).pipe(Stream.take(1), Stream.runCollect), {
				...service.cookie,
				...headers,
			});
		await expect(views({ origin: "https://evil.example" })).rejects.toThrow();
		expect(Array.from(await views({ origin: service.url.replace(/\/$/, "") }))).toHaveLength(1);
		expect(Array.from(await views())).toHaveLength(1);
	});
});

describe("the token", () => {
	test("without the store's token, nothing: the API, an entry's files, attachments, the page", async () => {
		const asked = await service
			.plugin()
			.request("ask", { by: { session: S("ses_a"), directory: D(service.store) }, question: question("Files?") });
		for (const path of [
			"",
			"sessions/ses_a",
			"rpc",
			"api/list?session=ses_a",
			`files/${asked.id}/a.txt`,
			"attachments/x.png",
			"assets/x.js",
		]) {
			const response = await fetch(`${service.url}${path}`);
			expect([path, response.status]).toEqual([path, 401]);
		}
		// The refusal is recognizably the desk's: a plugin tells it from another program's.
		expect((await fetch(service.url)).headers.get("www-authenticate")).toBe('Bearer realm="desk"');
		// The page shell says how to get in.
		expect(await (await fetch(service.url)).text()).toContain("open the desk from OpenCode once");
		// The API's WebSocket, with no token, a wrong cookie or a wrong bearer: refused.
		const views = (headers?: Record<string, string>) =>
			rpc(service.url, (client) => client.view({}).pipe(Stream.take(1), Stream.runCollect), headers);
		await expect(views()).rejects.toThrow();
		await expect(views({ cookie: `${tokenCookie(service.port)}=wrong` })).rejects.toThrow();
		await expect(views({ authorization: "Bearer wrong" })).rejects.toThrow();
		// Its cookie, as the page's browser sends it, or the bearer header, as a plugin does: let in.
		expect(Array.from(await views(service.cookie))).toHaveLength(1);
		expect(Array.from(await views(service.authorization))).toHaveLength(1);
		// Another port's cookie is another service's.
		await expect(
			views({ cookie: `${tokenCookie(service.port + 1)}=${Redacted.value(service.token)}` }),
		).rejects.toThrow();
		// The HTTP API, with no token, a wrong cookie or a wrong bearer: refused; its cookie or bearer: let in.
		const listed = (headers?: Record<string, string>) =>
			api(service.url, (desk) => desk.list({ query: { session: S("ses_a") } }), headers);
		await expect(listed()).rejects.toThrow();
		await expect(listed({ cookie: `${tokenCookie(service.port)}=wrong` })).rejects.toThrow();
		await expect(listed({ authorization: "Bearer wrong" })).rejects.toThrow();
		expect(await listed(service.cookie)).toContain(`${asked.id}`);
		expect(await listed(service.authorization)).toContain(`${asked.id}`);
		// A wrong one anywhere is refused, as no token is.
		expect((await fetch(service.url, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
		expect(
			(await fetch(`${service.url}sessions/ses_a`, { headers: { ...service.authorization, accept: "text/html" } }))
				.status,
		).toBe(200);
	});

	test("a link with ?token= keeps it as an HttpOnly, SameSite=Strict cookie and goes on without it; a wrong one doesn't", async () => {
		const token = Redacted.value(service.token);
		const response = await fetch(`${service.url}sessions/ses_a?view=all&token=${token}`, { redirect: "manual" });
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("/sessions/ses_a?view=all");
		const cookie = present(response.headers.get("set-cookie"));
		expect(cookie).toStartWith(`${tokenCookie(service.port)}=${token};`);
		expect(cookie).toContain("HttpOnly");
		expect(cookie).toContain("SameSite=Strict");
		expect(cookie).toContain("Path=/");
		expect(cookie).not.toContain("Secure");
		// The cookie it set lets the browser in.
		const kept = present(cookie.split(";")[0]);
		expect(
			(await fetch(`${service.url}sessions/ses_a?view=all`, { headers: { cookie: kept, accept: "text/html" } })).status,
		).toBe(200);

		const wrong = await fetch(`${service.url}sessions/ses_a?token=wrong`, { redirect: "manual" });
		expect(wrong.status).toBe(401);
		expect(wrong.headers.get("set-cookie")).toBeNull();
	});

	test("the store's token: made once, 32 random bytes in base64url, in its secrets under the store's path; kept after", async () => {
		const store = D(await mkdtemp(join(tmpdir(), "desk-")));
		const tokens = await Effect.runPromise(
			Effect.gen(function* () {
				const made = yield* Token.getOrCreate;
				const again = yield* Token.getOrCreate;
				const stored = yield* Secrets.use((secrets) => secrets.get(store));
				return [made, again, stored].map((token) => (token === null ? null : Redacted.value(token)));
			}).pipe(
				Effect.provide(Secrets.memory(Token.keychain)),
				Effect.provide([Settings.layer({ home: store }), BunServices.layer]),
			),
		);
		expect(present(tokens[0])).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(tokens).toEqual([tokens[0], tokens[0], tokens[0]]);
		// A service on a store that has one lets in by that one.
		await service.close();
		service = await startService({ store, token: Redacted.make("kept") });
		expect(Redacted.value(service.token)).toBe("kept");
		expect((await fetch(service.url, { headers: { authorization: "Bearer kept" } })).status).toBe(200);
	});
});

describe("the service's life", () => {
	/** Builds another service on `store`, on `port`; closes it again unless kept. */
	const another = async (store: AbsolutePath, port: Port | 0) => {
		const scope = Effect.runSync(Scope.make());
		const exit = await Effect.runPromiseExit(
			Layer.buildWithScope(
				App.layer({ port, idle: 60_000 }).pipe(
					Layer.provide(Secrets.memory(Token.keychain)),
					Layer.provide(Settings.layer({ home: store })),
					Layer.provideMerge(BunServices.layer),
				),
				scope,
			),
		);
		return { exit, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
	};

	test("one per store: the running service is registered in service.json, and a second one, on any port, refuses to start", async () => {
		const registered = JSON.parse(await readFile(join(service.store, "service.json"), "utf8"));
		expect(registered).toEqual({ pid: process.pid, protocol, url: service.url });
		const second = await another(service.store, 0);
		await second.close();
		expect(Exit.isFailure(second.exit) && String(second.exit.cause)).toContain("AlreadyRunning");
		// It left the first one's registration alone.
		expect(JSON.parse(await readFile(join(service.store, "service.json"), "utf8")).url).toBe(service.url);
	});

	test("a registration whose process is gone is stale and replaced; a stopped service removes its own", async () => {
		const store = D(await mkdtemp(join(tmpdir(), "desk-")));
		await writeFile(join(store, "service.json"), JSON.stringify({ pid: 2 ** 22 + 12345, protocol }));
		const started = await another(store, 0);
		expect(Exit.isSuccess(started.exit)).toBe(true);
		expect(JSON.parse(await readFile(join(store, "service.json"), "utf8")).pid).toBe(process.pid);
		await started.close();
		expect(existsSync(join(store, "service.json"))).toBe(false);
		await rm(store, { recursive: true, force: true });
	});

	test("the service listens on its port and no other: taken by another program, it doesn't start, and leaves the store free", async () => {
		const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("someone else") });
		const store = D(await mkdtemp(join(tmpdir(), "desk-")));
		const started = await another(store, Port.make(present(taken.port)));
		await started.close();
		expect(Exit.isFailure(started.exit) && String(started.exit.cause)).toContain("PortTaken");
		// The registration went with it: the next service on this store takes it.
		expect(existsSync(join(store, "service.json"))).toBe(false);
		// Run as the plugin runs it, it says why, and exits with an error.
		const main = Bun.spawn(["bun", join(import.meta.dir, "../src/service/main.ts")], {
			env: { ...process.env, DESK_HOME: store, DESK_PORT: String(taken.port) },
			stdout: "pipe",
			stderr: "pipe",
		});
		const said = (await new Response(main.stdout).text()) + (await new Response(main.stderr).text());
		expect(await main.exited).toBe(1);
		expect(said).toContain(`desk: port ${taken.port} is taken by another program`);
		expect(said).not.toContain("EADDRINUSE");
		taken.stop(true);
		await rm(store, { recursive: true, force: true });
	});

	/** `bun src/service/main.ts`, as the plugin starts it with its `options`, in `env`; what it said and how it exited. */
	const runMain = (options: Record<string, unknown> | undefined, env: Record<string, string> = {}) => {
		const main = Bun.spawn(
			[
				"bun",
				join(import.meta.dir, "../src/service/main.ts"),
				...(options ? ["--options", JSON.stringify(options)] : []),
			],
			{ env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" },
		);
		const said = Promise.all([new Response(main.stdout).text(), new Response(main.stderr).text()]).then(
			([out, err]) => out + err,
		);
		return { main, said };
	};
	/** A port nothing listens on, just now. */
	const freePort = () => {
		const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
		const port = present(probe.port);
		probe.stop(true);
		return port;
	};

	test("started with the plugin's options, it uses exactly those, ahead of the environment", async () => {
		const [mine, env] = [await mkdtemp(join(tmpdir(), "desk-")), await mkdtemp(join(tmpdir(), "desk-"))];
		const [port, envPort] = [freePort(), freePort()];
		const { main } = runMain({ home: mine, port }, { DESK_HOME: env, DESK_PORT: String(envPort) });
		const registered = await eventually(
			async () => JSON.parse(await readFile(join(mine, "service.json"), "utf8").catch(() => "{}")).url,
			5000,
		);
		expect(registered).toBe(`http://127.0.0.1:${port}/`);
		expect((await fetch(registered, { headers: { authorization: `Bearer ${testToken}` } })).status).toBe(200);
		expect(existsSync(join(env, "service.json"))).toBe(false);
		await expect(fetch(`http://127.0.0.1:${envPort}/`)).rejects.toThrow();
		main.kill("SIGTERM");
		await main.exited;
		for (const store of [mine, env]) await rm(store, { recursive: true, force: true });
	});

	test("a setting given but not valid stops it, saying which, whether in its options or the environment", async () => {
		const store = await mkdtemp(join(tmpdir(), "desk-"));
		const invalid = [
			[runMain({ home: store, port: "nope" }), "desk: the port setting isn't valid"],
			[runMain({ home: store, port: freePort() }, { DESK_IDLE: "soon" }), "desk: the idle setting isn't valid"],
			[
				runMain(undefined, { DESK_HOME: "relative/store", DESK_PORT: String(freePort()) }),
				"desk: the home setting isn't valid",
			],
		] as const;
		for (const [{ main, said }, why] of invalid) {
			expect(await main.exited).toBe(1);
			expect(await said).toContain(why);
		}

		const notJson = Bun.spawn(["bun", join(import.meta.dir, "../src/service/main.ts"), "--options", "{home"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await notJson.exited).toBe(1);
		expect(await new Response(notJson.stdout).text()).toContain(
			"--options (the plugin's options, as JSON) isn't valid",
		);
		// Stopped before it took the store.
		expect(existsSync(join(store, "service.json"))).toBe(false);
		await rm(store, { recursive: true, force: true });
	});

	test("the protocol version is the build id: a hash of the code on disk; the service is outdated once that changes", async () => {
		expect(protocol).toMatch(/^[0-9a-z]+$/);
		expect(await Effect.runPromise(Effect.provide(build, BunServices.layer))).toBe(protocol);
		expect(await Effect.runPromise(Effect.provide(changedOnDisk, BunServices.layer))).toBe(false);
	});

	test("the service is outdated when the contract on disk differs or is gone (moved), not when it can't be read", async () => {
		const failing = (tag: "NotFound" | "PermissionDenied") =>
			Effect.fail(PlatformError.systemError({ _tag: tag, module: "FileSystem", method: "readFileString" }));
		expect(await Effect.runPromise(outdatedBy(Effect.succeed(protocol)))).toBe(false);
		expect(await Effect.runPromise(outdatedBy(Effect.succeed(`${protocol}x`)))).toBe(true);
		expect(await Effect.runPromise(outdatedBy(failing("NotFound")))).toBe(true);
		expect(await Effect.runPromise(outdatedBy(failing("PermissionDenied")))).toBe(false);
	});

	test("requests are checked against the protocol: a malformed one is refused, and writes nothing", async () => {
		const post = (path: string, body: unknown) =>
			service.fetch(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const malformed = [
			// The question has no body.
			await post("api/ask", {
				by: { _tag: "Agent", session: "ses_a", directory: "/w" },
				question: { title: "No body" },
			}),
			await post("api/prioritize", { id: "x", priority: "urgent", subtree: false }),
			// Not JSON at all.
			await service.fetch("api/ask", { method: "POST", headers: { "content-type": "application/json" }, body: "{" }),
		];
		expect(malformed.map((response) => response.status)).toEqual([400, 400, 400]);
		expect(await entryFiles()).toEqual([]);
	});

	test("a plugin speaking another protocol: told it's the outdated side while the service is current; once the contract changed on disk, the service is, and retires", async () => {
		await service.close();
		let changed = false;
		service = await startService({ outdated: Effect.sync(() => changed) });
		expect(await loose(service, (client) => client.hello({ protocol }))).toEqual({ url: service.url });
		await expect(loose(service, (client) => client.hello({ protocol: "2.old" }))).rejects.toMatchObject({
			_tag: "Outdated",
			side: "plugin",
		});
		changed = true;
		await expect(loose(service, (client) => client.hello({ protocol: "5.new" }))).rejects.toMatchObject({
			_tag: "Outdated",
			side: "service",
		});
		const { Clients } = await import("../src/service/clients");
		await Effect.runPromise(
			Effect.provideContext(
				Clients.use((clients) => clients.idle),
				service.services as never,
			).pipe(Effect.timeout("2 seconds")),
		);
	});

	test("plugin instances and open pages are its clients; it's idle once the last one has been gone a while", async () => {
		await service.close();
		service = await startService({ idle: 150 });
		const plugin = service.plugin();
		await plugin.url();
		await eventually(async () => (await service.clients()) === 1);
		const page = service.rpc((client) => client.view({}).pipe(Stream.take(1), Stream.runDrain));
		await page;
		await plugin.close();
		await eventually(async () => (await service.clients()) === 0);
		const { Clients } = await import("../src/service/clients");
		await Effect.runPromise(
			Effect.provideContext(
				Clients.use((clients) => clients.idle),
				service.services as never,
			).pipe(Effect.timeout("2 seconds")),
		);
	});
});

/**
 * The plugin's live contract with `hello`'s payload let through unchecked, for what the plugin itself never sends: the
 * service checks it all the same.
 */
const Loose = RpcGroup.make(
	Rpc.make("hello", { payload: Schema.Unknown, success: Schema.Struct({ url: Schema.String }), error: Outdated }),
);
const loose = <A, E>(
	service: Service,
	f: (client: RpcClient.FromGroup<typeof Loose, RpcClientError.RpcClientError>) => Effect.Effect<A, E>,
) =>
	Effect.runPromise(
		Effect.flatMap(RpcClient.make(Loose), f).pipe(
			Effect.scoped,
			Effect.provide(
				RpcClient.layerProtocolSocket().pipe(
					Layer.provide(BunSocket.layerWebSocket(wsUrl(service.url), { headers: service.authorization })),
					Layer.provide(RpcSerialization.layerNdjson),
				),
			),
		),
	);

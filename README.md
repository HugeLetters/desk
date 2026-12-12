# Desk

Questions, answers and reviews between the user and OpenCode's agents, kept out of the chat. Agents ask with the
`desk_*` tools; the user answers on a page; each answer goes back into the asking session as a message, once.

## Why

In a chat, questions and answers stop lining up as soon as there's more than one. The agent asks three things. You
answer two straight away; the third needs a look at the code, so you start a subagent on it. Meanwhile the agent asks
something new, a subagent asks something of its own, and a review comes in. Every answer is a chat message, the
questions have scrolled away, and nobody can tell any more which answer belongs to which question, which ones are
still open, or whose turn it is. The longer the session and the more sessions run at once, the more gets lost.

The desk gives every question its own entry: a title, the full question, its status (open, answered, resolved),
whose turn it is, and the thread it belongs to. You answer them on one page, in any order, as drafts sent together
or one at a time; each answer reaches the asking session tagged with the question it answers. Agents ask there
instead of in chat, and refer to an entry by its title.

![The desk of one session](docs/demo/desk-list.png)

![Answering: the answer waits as "not delivered" until that session's OpenCode is connected, then goes out](docs/demo/desk-walk.gif)

More stills in [docs/demo/](docs/demo/), made by `bun run demo`.

## Use it

1. `bun install` in this directory (it also builds the page).
2. Link it from the global OpenCode config, `~/.config/opencode/opencode.json(c)`:

   ```jsonc
   { "plugins": ["/Users/<you>/projects/personal/desk"] }
   ```

   Or with options: `{ "package": "/Users/<you>/projects/personal/desk", "options": { "port": 47400, "home": "~/.local/share/desk" } }`.
   Each option can be set in the environment instead, as `DESK_` and its name (`DESK_HOME`, `DESK_PORT`, `DESK_TIMEOUT`); the options win.
   The page lets in only a browser that has opened one of the plugin's links once (see [Security](#security)).
   The plugin starts the service with its own options (`main.ts --options '<json>'`), read the same way. A setting
   that isn't valid is never replaced by its default: the plugin still loads, but doesn't connect or start a service,
   and `/desk-mode` and the `desk_*` tools say which option to fix (then `/reload`); the TUI's badge stays hidden and
   logs it; and a service started by hand doesn't start, its log (`<store>/service.log`) saying which.
   Edits here apply when OpenCode reloads its plugins; there's no release step.
3. In a session, `/desk-mode` turns desk mode on for it (and its subagents); `/desk-mode` again turns it off. Off by
   default: a session without it doesn't see the `desk_*` tools at all. With it on, agents are told to put every
   question for the user on the desk, not in chat.
4. The page is `http://127.0.0.1:47400/` (or the `port` option's); the badge's link (or the command palette's
   "Open desk" (Session), there only while the session on screen has desk mode on) opens the session's desk there with the
   token that lets your browser in (`/desk-mode` doesn't print it). If
   another program has that port, the service doesn't start and the agents' desk tools say so: set the `port` option. In a session with desk mode on, the TUI's footer shows `desk`, or
   `desk [N]` when N entries of the session's desk wait on you (`[N !M]`, M in red, for critical ones); clicking it
   opens the page. The badge is the plugin's `./tui`
   part, so it loads wherever the plugin does; it gets what it shows from the plugin's server part, over OpenCode's plugin RPC.

## How it fits together

```mermaid
flowchart LR
  subgraph OC[OpenCode, one or more]
    P1[plugin instance] --- P2[plugin instance]
    T[TUI badge] <-- "plugin RPC desk: status of a session, changed" --> P1
  end
  P1 <-- "WebSocket :47400/rpc: hello, attach (calls back: session, prompt), modes, moved; HTTP :47400/api: desk_* requests" --> S
  P2 <--> S
  B[pages in the browser] <-- "the page over HTTP, requests and the user's drafts with their files (/api); WebSocket /rpc: view" --> S
  S[desk service<br/>one per machine]
  S --- F[(~/.local/share/desk/<br/>&lt;id&gt;.md, attachments/)]
```

- **The service** (`src/service/main.ts`, Effect on Bun) is the only thing that touches the store. It has one server,
  on 127.0.0.1 (`host` in `src/api/routes.ts`; not a setting, so the API is never open to other machines) at the
  `port` setting (47400), and no other port: taken by another program, the service doesn't start
  (it logs why). There it serves the page, and the desk's API for the page and the plugins alike in two parts: what
  needs a connection that stays open at `/rpc`, a WebSocket, and every request and answer over HTTP under `/api`,
  including the user's drafts with their files as one multipart `POST /api/reply`, each file streamed to disk (no
  size limit); and it delivers answers.
  One per store: it registers itself in `<store>/service.json` (`{ pid, protocol, url }`, `src/service/storage/registration.ts`),
  created exclusively, like OpenCode's own `service.json`. That's the only lock: a second service finds a live
  registration and exits, a dead one's is replaced. Clients find the service by its port, not there.
  The live part is one `effect/rpc` group, `DeskApi` (`src/api/api.ts`): `hello`, `attach`, what belongs to that
  connection (`reply` to the service's calls, `modes`, `moved`) and `view`. The rest is a declared `effect/http-api`,
  `DeskHttpApi` (`src/api/http-api.ts`: `ask`, `answer`, `resolve`, `adopt`, `prioritize`, `claim`, `list`, `page`,
  `discard`, `reply`), served by `HttpApiBuilder` and called by generated clients. Both are checked on both sides; what the
  desk refuses comes back typed (status 409) and is worded by the plugin or the page (`src/model/wording.ts`). Each request whose rules depend on who's
  calling names its caller (`by`): an agent, in its session and directory, or the user (data, not a credential:
  the credential is the store's token, which every client needs to get in at all; see [Security](#security)). Its version is a hash of the contract's code (`api.ts`, `http-api.ts`, `entry.ts`,
  `errors.ts`, `bun.lock`; `src/api/protocol.ts`), so nothing is bumped by hand. On `hello` with
  another version, a service whose contract on disk changed since it loaded retires (the plugin starts the new one);
  otherwise the plugin is told to `/reload`. So a contract change restarts the service by itself (the plugin reloads
  and says `hello`); after a change to the service's own code, restart it (`kill` the pid in `service.json`). It exits 10 minutes after its last client
  (plugin connection or open page) goes, or on a signal, within about a second even with pages open.
- **A plugin instance** (`src/plugin/`, an Effect plugin: `@opencode/plugin/effect`) is a thin, stateless client, one per
  directory OpenCode works in. While a session in its directory is in desk mode, it connects to
  `ws://127.0.0.1:<port>/rpc` (its requests then go over HTTP to the same port, `/api`, with the same token),
  starting the service detached if nothing listens on the port, with this plugin's options (log:
  `<store>/service.log`; past 1 MiB a start sets it aside as `service.log.1`, replacing the one before), says `hello`, and holds `attach` open with those
  sessions (later changes as `modes`); it hangs up when the last one turns desk mode off. Connected, it reconnects
  (restarting the service) if the connection drops. It is also the service's only way into OpenCode: the service's
  calls (look a session up, prompt one) come on the `attach` stream and the plugin answers each with `reply`; the
  attachment lasts exactly as long as the stream. It reports `session.moved`. So the service needs no OpenCode endpoint or password. If
  something else listens on the port and keeps refusing the WebSocket, the plugin doesn't wait for a service that can't
  start there: `/desk-mode` and the tools say the port is taken, until OpenCode reloads its plugins (or no session in
  that directory is in desk mode any more).
  It also feeds the TUI's badge, over OpenCode's plugin RPC (`desk`): `status({ session })` is that session's desk (its
  top-level session's: the page and its counts, from the service's `view` on its connection while it's live), or
  nothing while that desk isn't in desk mode or the instance isn't connected; `changed` (no data) says to ask again,
  on every new view and whenever the connection comes or goes. Each footer badge asks the instance of its session's
  directory, again on that instance's `changed`; the TUI part never talks to the service, nor starts it.
- **One plugin instance per directory, not per session.** Each instance holds a connection while at least one
  desk-mode session _located in its directory_ exists: desk mode is stored plugin-wide (`on/<session>` in the plugin's
  storage), and `modes.here` keeps the sessions whose location is this directory. It reports exactly those sessions
  (`attach`, then `modes`). Its tools are one list for the whole instance (`tool.transform`'s callback gets no session),
  hidden per session by the `context` hook. The TUI badge asks the instance of the session's directory.
- **Delivery**: the user's text is written to its entries as an outbox (an OpenCode message id, fixed up front), then
  sent with `session.prompt({ id })` through a connected plugin instance whose OpenCode knows the session. OpenCode admits a message id
  once, so retries can't duplicate. With no such OpenCode connected, the entry stays "answered, not delivered" (a
  pill on the page; `outbox:` in its file) and goes out when one connects.
- **Desks**: each top-level session has its own desk; its subagents ask on it too, and it stays the session's through
  moves and worktree changes. Entries store their top-level session, so a desk is simply that session's entries. A
  thread stays on one desk: a `parent` on another session's desk is refused. A desk is named after its session's title
  and folder ("Phantom · phantom-p5"), asked of OpenCode through a plugin and remembered in memory only; asked again
  when the session moves and when a plugin connects. A session no connected OpenCode knows shows as _unknown session_,
  named after its entries' folder; another session can take its desk over with `desk_claim` (refused while that
  session is in desk mode). The page's header says how many sessions are in desk mode. An answer for a session whose
  OpenCode has nothing in desk mode waits until something is. The page shows one desk at a time (`/sessions/<id>`, an
  entry at `/sessions/<id>/questions/<entry id>`); `/` lists the desks.

| Directory                | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/model/`             | the entry and its rules, shared by every side: `entry.ts` (the entry, its file format, whose turn it is, the desk's order), `lifecycle.ts` (what can happen to one entry: a pure `reconcile(entry, event)`, the entry after or why it's refused), `errors.ts` (the refusals), `wording.ts` (how clients word them), `paths.ts` (`AbsolutePath`, `RelativePath`, `Port`: branded, parsed where they come in)                                                                                                                                                                       |
| `src/api/`               | the contract: `api.ts` (the live RPC group, `DeskApi`, for the page and the plugins; the caller named in each request), `http-api.ts` (the requests: `DeskHttpApi`, under `/api`), `protocol.ts` (their version: a hash of the contract's code), `routes.ts` (the page's paths: `/sessions/<id>`, its entries, `/rpc`)                                                                                                                                                                                                                                 |
| `src/service/`           | the service: `main.ts`, `app.ts` (its layers), `desk.ts` (the rules: ask, answer, adopt, prioritize, resolve, reply into the outbox; each change one transaction), `clients.ts` (idle exit; a machine)                                                                                                                                                                                                                                                                                   |
| `src/service/storage/`   | the store, the only part of the service that touches it: `storage.ts` (`Storage`: the entries, one transaction at a time, when to read again, attachments, files of an entry's directory; over a `Backend`, a service), `files.ts` (the backend on disk: the flat directory, the desk's only state, read fresh every time; writes land whole), `memory.ts` (the backend in memory, for tests), `registration.ts` (`service.json`: what's in it, the store's lock, a machine; `Storage.publish` and `Storage.registration`; in memory, the store keeps its own)                                                                                |
| `src/service/delivery/`  | `outbox.ts` (outbox entries → the messages to send), `delivery.ts` (sends them, one machine per due message, retrying on reconnect and every 30 s)                                                                                                                                                                                                                                                                                                                                       |
| `src/service/opencode/`  | OpenCode as the service reaches it: `opencode.ts` (the connected plugin instances), `sessions.ts` (a desk's name: its session's title and folder, cached)                                                                                                                                                                                                                                                                                                                                |
| `src/service/transport/` | `api.ts` (what each request does), `rpc.ts` (the live API over the WebSocket: the version check, the bridge into the plugins' OpenCode), `http.ts` (the one server: the page, `/api`, `/rpc`, attachments and files; the port, and only that one)                                                                                                                                                                                                                                                     |
| `src/plugin/`            | `index.ts` (the assembly), `modes.ts` (desk mode in storage, the connection following it), `command.ts` (`/desk-mode`), `tools.ts` (the tools, hiding them), `sessions.ts` (OpenCode's sessions), `calls.ts` (the service, within the timeout), `connection.ts` (connect to the port or start the service; a machine), `badge.ts` (a session's badge from the live connection's `view`, as an OpenCode plugin RPC), `badge-rpc.ts` (that RPC: `status`, `changed`; shared with the TUI) |
| `src/tui/`               | `index.tsx` (the TUI's footer badge), `badge.ts` (its data: a session's badge, asked of its directory's plugin instance over the plugin RPC, again on `changed`), `rpc-client.ts` (a plugin RPC client from Effect schemas: methods as Effects, events as Streams)                                                                                                                                                                                                                                                                            |
| `src/shared/`            | `machine.ts` (state machines as actors: a pure `reconcile(state, event) → state`, and what each state runs while it lasts), `settings.ts` (the settings as Effect `Config`: the plugin's options, then `DESK_<NAME>`, then the defaults; `files`: the store, its registration and log, read from them where they're used), `process.ts` (what Effect lacks to start the service detached), `secrets.ts` (the Keychain, through `Bun.secrets`; in memory for tests), `token.ts` (the store's token, in it), `type.ts`, `empty.ts`                                                                                                                                                          |
| `page/`                  | the page (Solid, built by Vite into `page/dist/`): `main.tsx` (the router), `shell.tsx` (the layout every route is in: the desk the URL shows, the header) and `pages/` (the desks, a desk, an entry), `components/`, `stores/` (the desk's view, the drafts, their attachments, the toast; composed in `desk.tsx`, per the shell's desk), `database.ts` (IndexedDB); Mermaid renders in the browser, loaded on first use                                                                                                                                                                                                                                                                                                                                                                                   |

## Security

The service listens on 127.0.0.1 only, and lets nothing in without the store's token: 32 random bytes, made by the
service the first time it runs on a store and kept in the macOS Keychain (service `desk`, named by the store's
absolute path; `src/shared/token.ts`), never in a file. A plugin reads it there (macOS may ask once whether OpenCode
may) and sends it as `Authorization: Bearer <token>` on its WebSocket. The links it hands the user (the `/desk-mode`
message's, the footer badge's) carry it as `?token=`: the service keeps it in the browser as an HttpOnly,
SameSite=Strict cookie for that port and sends the browser on to the same address without it. Every route needs it, the
page, `/rpc`, `/api`, `/files/` and `/attachments/` alike; without it, 401 (the page says to open the desk from OpenCode once).
Tokens are compared in constant time and are `Redacted` throughout, so never logged. The Host and Origin checks stay
as they were (`src/service/transport/http.ts`).

That keeps out other local processes that can't read your Keychain, other users on the machine, other sites open in the
browser, and anything that reaches the port through a tunnel or a forwarded port. It doesn't keep out a process that
can read your Keychain: that one can act as you on the desk, as it could in OpenCode. The agent's own copy of the
`/desk-mode` message has the link without the token, so the token doesn't go into the session's history or to its
model. The `token` setting (`DESK_TOKEN`) stands in for the Keychain's, for tests and a service run by hand.

## Entries

One Markdown file per entry, `<store>/<id>.md`, ids random UUIDs never reused. Other files in the store aren't entries.
One codec reads and writes them (`EntryFile` in `src/model/entry.ts`): a YAML header, then the title (one line, so a
title of more than one is refused where it comes in), the question and the answer.

```md
---

parent: 3f2b8c1e-6b1e-4c2a-9d4e-1f2a3b4c5d6e
asker: agent
status: answered
session: ses_…
directory: /Users/me/projects/phantom
labels:
  - design
  - icons
priority: high
created: 2026-11-07T16:30:00.000Z
outbox: msg_…
delivery: queue
---

# Which icon?

The question.

<!-- desk:answer -->

The answer.
```

- **Asker and answerer:** `asker` is `agent` or `user`; the answerer is the other one.
- **Status:** `open` (waiting on the answerer) → `answered` (waiting on the asker) → `resolved` (marked done: by the asker, or by the user, who may close any entry; refused while anything below it is unresolved, or while the user's text on it is undelivered). A resolved entry with no follow-ups leaves the desk, then its parent gets the same check, up the chain; attachments only they referenced go too.
- **Untold:** present only after the user resolved an entry an agent asked: the agent isn't woken. The session hears of it in the user's next message to it (an answer, follow-up or Send now), as a `## <id> Resolved by the user: <title>` section after the answered ones; the entry takes that message as its outbox and, once it's delivered (or discarded), leaves the desk. The user can only message a session through one of its unresolved entries, so once its desk has none left (a resolve, a delivery, a discard or a claim got it there), its untold entries are dropped without telling the agent.
- **Session and directory:** the top-level session the entry belongs to (a subagent's question goes to the session above it) and where it works. Relative paths in the entry's Markdown resolve against the directory (`/files/<id>/<path>` on the page).
- **Outbox and delivery:** present only while the user's text hasn't reached the session. Entries sharing an outbox go out as one message (one per session per Submit).
- **Parents:** set once, never changed, and on the same desk; a top-level entry may be adopted once (`desk_adopt`), never into its own subtree.
- **Priority:** `critical`, `high`, `normal` (absent), `low`. Follow-ups inherit their parent's unless given one.
- **Order:** priority, then each tree post-order (follow-ups before what they hang under), trees by `created`.

The page works as Phantom's did: _Waiting on you_ / _Waiting on the agents_ / _Resolved_, drafts and their
attachments kept in the browser (IndexedDB), **Send & next** (⌘↵), **Next** (⇧⌘↵), **Send now** (steers the session), **Submit**
(every draft, queued). Attachments are stored as `<store>/attachments/<uuid>.<ext>`, linked as `/attachments/…`, and
passed to the session as files.

## Develop

```sh
bun install
bun run test        # builds the page, then all tests (a bare `bun test` uses whatever page/dist/ holds)
bunx tsc --noEmit
bun run lint        # Biome: lint, formatting, import order (`bun run format` applies them)
bun run page        # rebuild the page on save
bun run demo        # docs/demo/: stills and the GIF (needs Google Chrome and ffmpeg)
```

Tests never touch the real store, port or Keychain (the preload, `tests/support/setup.ts`, sets the `token` setting, and the in-process service keeps its token in `Secrets.memory`): the desk's rules run on memory storage (`Storage.layerMemory`); the service runs in-process on a temp store, any free port (port 0, which only
tests can ask for) and fake OpenCode instances behind fake plugin connections (`tests/support/`); the plugin test starts a real service process on a temp store and a free port. To run
a service by hand, set `DESK_HOME` (store), `DESK_PORT` (not 47400, which your own desk uses) and optionally `DESK_IDLE` (a duration such as `"1 minute"`, or ms):
`DESK_HOME=$(mktemp -d) DESK_PORT=47401 bun run service`; its page and API are on that port.

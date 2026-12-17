# CAD-MCP

**Live demo: <https://cad.hardenwallace.dev>** · [Project notes](https://hardenwallace.dev/projects/cad-mcp)

A simulated computer-aided dispatch (CAD) board that AI agents operate over the
[Model Context Protocol](https://modelcontextprotocol.io). Agents can read everything on the board.
Anything that would change it becomes a **proposal** in a human dispatcher's approval queue, and
nothing moves until the dispatcher approves it. Every proposal and decision, including denials, lands in
an append-only audit log with the agent's stated reason.

It runs on Cloudflare Workers with one Durable Object per board, and ships with a small dispatcher web
UI and a scenario generator so the board has something going on. Every visitor to the live demo gets a
private board of their own and can point their own MCP client (Claude Code, Cursor and others) at it.

> Everything here is simulated: a fictional town, a fictional fleet, made-up calls. It is not
> connected to, and is not a substitute for, any real dispatch system.

## Why

In dispatch the pattern that holds up is: the system recommends, a person decides, and the record shows
who did what. Agents are good at the search problems (closest available unit, the right capability for
the call). Judgment stays with the dispatcher.

CAD-MCP makes that pattern structural rather than a prompt instruction. The MCP server is built on an
interface that has no way to apply a change. An agent can only file a proposal and receive a receipt.

## How it works

```
 MCP client (Claude Code, Cursor, ...)            Dispatcher (browser)
        │  streamable HTTP, stateless                  │  JSON API         ▲ WebSocket feed
        ▼                                              ▼                   │
 ┌──────────────────────────── Worker (src/index.ts) ───────────────────────────┐
 │  /boards/:id/mcp               /api/boards/:id/...    POST /api/boards        │
 │  buildMcpServer(AgentBoardPort)  handleApi(DispatcherBoardPort)  createBoard  │
 └───────────────┬──────────────────────────┬──────────────────────────┬────────┘
                 │                           │                          ▼
                 │                           │        BoardQuota (one Durable Object):
                 │                           │        boards opened per client per day
                 │ RPC: snapshot, audit,     │ RPC: + approve, deny,
                 │      propose              │      setScenario, reset
                 ▼                           ▼
 ┌──────────────── BoardObject: one Durable Object per board ───────────────────┐
 │  Board (src/domain): units, incidents, proposals, simulation clock            │
 │  SQLite: board state row + audit table (UPDATE/DELETE blocked by triggers)     │
 │  Alarm: unit arrivals and clears, proposal expiry, scenario calls, cleanup      │
 │  Hibernating WebSockets: pushes state and new audit entries to dispatchers     │
 └───────────────────────────────────────────────────────────────────────────────┘
```

- **One Durable Object per board.** It holds units, incidents, pending proposals and the audit log.
  Requests for a board are processed one at a time and storage is synchronous SQLite, so the check
  "is M4 still available?" and the change "send M4" happen with nothing in between.
- **A stateless MCP server.** A fresh `McpServer` is built per request by `createMcpHandler` from the
  [`agents`](https://www.npmjs.com/package/agents) package, which serves the 2026-07-28 protocol and
  falls back to stateless 2025-era streamable HTTP. Read tools return board state; write tools call
  `propose()` and return a receipt.
- **The agent port has no apply method.** `AgentBoardPort` (`src/server/port.ts`) exposes
  `snapshot`, `audit` and `propose`. The dispatcher API gets `DispatcherBoardPort`, which adds
  `approve`, `deny`, `setScenario` and `reset`. The MCP layer is only ever handed the first.
- **A pure domain core.** `src/domain` is plain synchronous TypeScript with no Workers APIs. The
  Durable Object owns persistence, time and I/O. That keeps the rules unit-testable in Node.
- **A dispatcher view.** Plain HTML and TypeScript, bundled with esbuild and served as static assets
  (the Worker never runs for a page view). The approval queue is front and centre; incidents, units and
  the audit timeline update live over the Durable Object's WebSocket.

## Domain model

All types are in [`src/domain/types.ts`](src/domain/types.ts). Times are epoch milliseconds; distances
are kilometres on a 12 km grid.

| Concept         | What it is                                                                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Unit**        | A resource such as `M4` (medic), `E21` (engine), `L4` (ladder) or `P12` (patrol). Status is `AVL` available, `ENR` en route, `ONS` on scene or `OOS` out of service.                             |
| **Incident**    | A call for service: call type, priority `P1`–`P3`, address, assigned units, and a narrative that records every change.                                                                           |
| **Command**     | The only way the board changes: `create_incident`, `assign_unit`, `change_priority`, `add_narrative`, `set_unit_status`, `close_incident`. Validated against current state before it is applied. |
| **Proposal**    | A command filed by an agent, with its reason. Lifecycle below.                                                                                                                                   |
| **Audit entry** | Who (agent, dispatcher or system), what, when, which proposal, and the stated reason or note. Sequence numbers never repeat, including across board resets.                                      |
| **Call type**   | Default priority, response plan (unit kinds) and typical on-scene time. Generic plans written for the simulation, not taken from any agency or proprietary protocol.                             |

### Proposal lifecycle

```
               approve (command still valid) ──► approved   (command applied)
              ╱
 file ──► pending ── approve with edits ───────► approved   (edited command applied; original kept)
   │          │╲
   │          │ ╲ deny (optional note) ─────────► denied     (nothing applied; note goes back to the agent)
   │          │
   │          ├── time runs out ────────────────► expired
   │          └── board changes so it can no ───► stale      (e.g. the unit was sent elsewhere)
   │              longer apply as filed
   └── command invalid right now ──► rejected (tool error; attempt still logged)
```

- **Filing** checks the command against the board immediately, so an agent gets a specific error
  ("Unit M4 is not available (status ENR)") instead of a proposal that can never be approved. The
  attempt is still written to the audit log. Filing the same command twice returns the same receipt.
- **Edits** are limited to whitelisted fields per command (`assign_unit` can change the unit;
  `change_priority` the priority; and so on). An edit can never retarget a proposal at a different
  incident or turn it into a different action. A bad edit is rejected and the proposal stays pending.
- **The stale rule.** After every change, pending proposals are re-validated. One that could no longer
  apply as filed becomes `stale`, with the reason, and drops out of the queue. Approving one of two
  competing proposals for the same unit retires the other.
- **Expiry.** Proposals expire after `PROPOSAL_TTL_SECONDS` (default 300). The Durable Object alarm
  handles it even if nobody is watching.
- **Limits.** An agent can have 10 proposals pending and a board holds 25. A board holds at most 40 open
  incidents, and agent notes are refused once an incident has 100 narrative entries. Text fields are
  capped (narrative 1,000 characters; reasons, descriptions and dispatcher notes 500). MCP requests are
  rate limited per client address and board (`MCP_RATE_LIMIT_PER_MINUTE`, 60 in `wrangler.jsonc`).

### Simulation

- **Field units** move on their own once dispatched: they arrive after a travel time based on
  straight-line distance at 40 km/h, stay on scene for the call type's scene time, then clear and
  return to quarters. When the last unit clears, the incident closes. These changes are logged as the
  `field` system actor, the way MDT status updates would be.
- **The scenario generator** (off by default; "Start scenario" in the UI) places a new call about every
  `SCENARIO_INTERVAL_SECONDS` (jittered ±50 %), from a seeded PRNG stored with the board, so a board's
  call sequence is reproducible from its seed. It holds off while six incidents have no units, or while
  the board is at its open-incident cap.
- **The scenario only runs while someone is there.** It pauses itself when no dispatcher view is
  connected, and resumes when one reconnects. It also pauses after `SCENARIO_IDLE_MINUTES` (default 30) without dispatcher or agent activity; that pause needs a person to press start again. A browser
  tab that has been hidden for five minutes disconnects its view, so a forgotten tab counts as absent.
- **Time scale.** `SIM_MS_PER_MINUTE` (default 4000) sets how many real milliseconds a simulated minute
  takes, so a 20-minute medical call clears in about 80 seconds.
- **The town** is a grid: north-south streets named Alder through Linden, one kilometre apart, and
  east-west avenues 1st through 12th. "450 Cedar St" is 4.5 km north on Cedar. `create_incident`
  rejects addresses that are not on the grid rather than guessing.

## MCP tools

| Tool                                                                                                      | Kind     | Notes                                                                                        |
| --------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------- |
| `get_board`                                                                                               | read     | Units by status, open and unstaffed incidents, pending proposals, top of the worklist.       |
| `list_incidents`                                                                                          | read     | Open incidents in triage order: priority, then unfilled response, then age.                  |
| `get_incident`                                                                                            | read     | Full incident including narrative.                                                           |
| `list_units`                                                                                              | read     | Filter by status or kind.                                                                    |
| `recommend_units`                                                                                         | read     | Closest available unit for each open slot in the response plan, with distance and ETA; gaps. |
| `list_call_types`                                                                                         | read     | Call types and response plans.                                                               |
| `list_proposals`, `get_proposal`                                                                          | read     | Decision, dispatcher note, and `appliedCommand` if the dispatcher edited it.                 |
| `get_audit_log`                                                                                           | read     | Append-only log, optionally for one proposal.                                                |
| `create_incident`, `assign_unit`, `change_priority`, `add_narrative`, `set_unit_status`, `close_incident` | proposal | Require `reason`. Return a receipt (`proposalId`, `status: pending`, `expiresAt`).           |

Read tools carry `readOnlyHint: true`. Write tools carry `readOnlyHint: false` and
`destructiveHint: false`, because the call itself only adds to the queue.

Agents identify themselves with an `X-Agent-Name` header (or `?agent=` on the URL); the name is shown
to the dispatcher and recorded in the log. It is self-reported, not authenticated.

## Private boards and the public demo

There is no shared board. A visitor who opens the site gets a new board with a server-generated id
(`b-` and 128 random bits in hex), remembered in `localStorage`, and lands on `/boards/<id>`. The
connect page shows MCP config for the same board. A board is reachable only by its id: knowing one id
tells you nothing about any other, and the server accepts no other id shape, so nobody can pick a
memorable shared name.

Earlier versions had a shared `demo` board. It is gone, for three reasons:

- On a shared board any visitor can approve, deny or reset anything, which makes for a confusing first
  impression when two people try the demo at once.
- Agents write free text (narratives, reasons) that every other visitor would see. A private board
  only shows a visitor what they, or someone they shared the link with, put there.
- A board that is always open would keep its simulation and alarms running for whoever last left it.

A periodically reset showcase board was the alternative. It would still have the first two problems,
and a private board starts with two calls already on it, so it shows the same thing on first load.

**Lifecycle.** A board exists only after `POST /api/boards`. Requests for any other id read and write
nothing and get "not found" (a WebSocket is closed with code 4404, which the UI turns into an offer of
a new board). Each board keeps a single alarm: its next simulation event if there is one, otherwise its
cleanup deadline. When a board has had no dispatcher or agent activity for `BOARD_IDLE_DAYS` (default
7), that alarm deletes all of its storage. An abandoned board therefore wakes once, a week later, and
then costs nothing.

**Abuse limits.** Each client address can open `BOARDS_PER_CLIENT_PER_DAY` boards (default 20) and the
deployment `BOARDS_PER_DAY` (default 1,000) per UTC day. The counts live in one small `BoardQuota`
Durable Object as a hash of address and day, never the address, and earlier days' rows are deleted. A
board accepts eight dispatcher views at a time, and the MCP rate limit and the proposal, incident and
text limits above still apply.

## Dispatcher API

`POST /api/boards` (with `Content-Type: application/json`, any JSON body) opens a board and returns
`{ id, dispatcherUrl, mcpUrl }`, or 429 when a daily cap is reached. Everything else is under
`/api/boards/:board`, where `:board` is an id returned by that call; any other id gets 404.

| Method | Path                     | Body                     | Notes                                   |
| ------ | ------------------------ | ------------------------ | --------------------------------------- |
| GET    | `/`                      |                          | State plus the last 100 audit entries.  |
| GET    | `/ws`                    |                          | WebSocket: `hello`, then `update`s.     |
| GET    | `/audit?after=&limit=`   |                          | Audit entries after a sequence number.  |
| POST   | `/proposals/:id/approve` | `{ dispatcher, edits? }` | 409 if already decided, expired, stale. |
| POST   | `/proposals/:id/deny`    | `{ dispatcher, note? }`  |                                         |
| POST   | `/scenario`              | `{ running }`            |                                         |
| POST   | `/reset`                 | `{ dispatcher }`         | New shift; the audit log is kept.       |

POST routes require `Content-Type: application/json` (so a cross-site form cannot reach them), and
`Authorization: Bearer <DISPATCHER_TOKEN>` when that secret is set.

## Running it locally

Requires Node 22.

```sh
npm ci
npm run dev            # wrangler dev on http://localhost:8801 (inspector on 8802)
```

Open <http://localhost:8801>; it opens a board for you and moves to `/boards/<id>`. `/try` has
copy-paste config for that board. To connect Claude Code:

```sh
claude mcp add --transport http cad-mcp http://localhost:8801/boards/<id>/mcp --header "X-Agent-Name: claude-code"
```

Then ask it to work the board and decide its proposals in the browser. Because `wrangler.jsonc` routes
the Worker to its custom domain, `wrangler dev` presents requests to the Worker under that host, so the
absolute URLs in the `POST /api/boards` response read `http://cad.hardenwallace.dev/...` locally. The
pages build their URLs from the address bar and are unaffected.

### Configuration

Variables live in `wrangler.jsonc`:

| Variable                    | Default | Meaning                                      |
| --------------------------- | ------- | -------------------------------------------- |
| `PROPOSAL_TTL_SECONDS`      | 300     | How long a proposal waits before it expires. |
| `MCP_RATE_LIMIT_PER_MINUTE` | 60      | MCP requests per client address per board.   |
| `SIM_MS_PER_MINUTE`         | 4000    | Real milliseconds per simulated minute.      |
| `SCENARIO_INTERVAL_SECONDS` | 45      | Mean time between generated calls.           |
| `SCENARIO_IDLE_MINUTES`     | 30      | Scenario pauses after this long idle.        |
| `BOARD_IDLE_DAYS`           | 7       | Unused boards delete their storage.          |
| `BOARDS_PER_CLIENT_PER_DAY` | 20      | Boards one client address may open per day.  |
| `BOARDS_PER_DAY`            | 1000    | Boards opened per day across the deployment. |

Optional secret: `DISPATCHER_TOKEN`. When set, decision and board-control endpoints require it; the UI
prompts for it once per tab. For local development put it in `.dev.vars` (see `.dev.vars.example`).
It is one shared secret for every board, so the public demo does not set it: there, each visitor
decides the proposals on their own board. It is meant for a private deployment.

This project calls no paid APIs and needs no API keys.

## Testing

```sh
npm run lint        # ESLint (typescript-eslint strict) and Prettier
npm run typecheck   # wrangler types --check, then tsc for the Worker, the UI and the e2e suite
npm test            # Vitest: unit (Node) and integration (workerd) projects
npm run test:e2e    # Playwright against wrangler dev on port 8801
```

- **Unit tests** (`test/unit`, Node): triage and recommendations, command validation and unit status
  transitions, the proposal lifecycle (pending, approved, approved with edits, denied, expired, stale,
  limits), the field simulation and scenario generator (including its pauses and the open-incident
  and narrative caps), geocoding, the rate limiter, and that `public/_headers` matches the headers the
  Worker uses.
- **Integration tests** (`test/integration`, workerd via `@cloudflare/vitest-plugin`): a real MCP
  client from `@modelcontextprotocol/client` talks HTTP to the Worker. They assert the tool surface has
  no approve path; that every write tool returns a pending receipt while units and incidents stay
  byte-for-byte unchanged; that approvals, denial reasons and edits reach the agent; stale and expired
  proposals; the legacy stateless transport; rate limiting; persistence across Durable Object eviction;
  the append-only triggers; the dispatcher API and its token; and the WebSocket feed. A lifecycle suite
  covers board creation and its per-client and daily caps, that unknown ids write no storage, the
  socket cap, the scenario pausing with no dispatcher (and resuming) or after inactivity, the single
  cleanup alarm deleting all storage, activity pushing the deadline back, and response headers.
- **End-to-end tests** (`e2e`, Playwright + Chromium): agents connect over MCP while the browser
  approves, denies with a reason, edits a proposal, watches a competing proposal go stale and toggles
  the scenario. A second spec covers landing on a private board and keeping it, the connect page
  config for that board, boards that no longer exist, page headers with no CSP violations, and that one
  visitor's board is unreachable from another's browser.

On a local dev run (Linux, Node 22) the suite was 106 Vitest tests (68 unit, 38 integration) and 11
Playwright tests, all passing.
CI (`.github/workflows/ci.yml`) runs lint, typecheck and all three test layers on every push and pull
request.

## Deploying

The live demo runs on the Cloudflare Workers Free plan, on the custom domain `cad.hardenwallace.dev`
(the `hardenwallace.dev` zone is on the same Cloudflare account). `wrangler.jsonc` has everything else:
the route, the Durable Object classes and their migrations, and the production variables. The
`workers.dev` address and preview URLs are turned off, so the custom domain is the only way in.

One-time setup and each deploy, from a clean checkout:

```sh
npm ci
npx wrangler login     # once per machine; opens a browser
npx wrangler deploy    # builds the UI, uploads the Worker and static assets, applies migrations
```

The first deploy creates:

- the Worker `cad-mcp`, with its static assets;
- two SQLite-backed Durable Object classes, `BoardObject` (one per board) and `BoardQuota` (a single
  instance), from migrations `v1` and `v2`;
- the custom domain `cad.hardenwallace.dev`, for which Cloudflare creates the DNS record and
  certificate. A custom domain cannot be created over an existing CNAME record, so check the zone has
  no `cad` record first.

No secrets are needed. Do not set `DISPATCHER_TOKEN` on the public demo (see Configuration). To check
a deploy:

```sh
curl -sI https://cad.hardenwallace.dev/ | grep -i content-security-policy
curl -s -X POST https://cad.hardenwallace.dev/api/boards -H 'content-type: application/json' -d '{}'
```

`npx wrangler rollback` returns to the previous version; `npx wrangler delete` removes the Worker.

### Free-plan budget

The Workers Free plan allows, per account per day: 100,000 Worker requests, and for Durable Objects
100,000 requests, 13,000 GB-s of duration, 5 million SQLite rows read and 100,000 rows written, with 5
GB of Durable Object storage in total ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)).
Alarms count as Durable Object requests, each `setAlarm()` is a row written, incoming WebSocket
messages count at 20 to 1, and runtime auto-responses are free. Requests for static assets that do not
run the Worker are free.

What a visitor costs, worked out from the code paths. These are **estimates**, not measurements from
production:

| Activity                            | Worker requests | DO requests                       | Rows written                |
| ----------------------------------- | --------------- | --------------------------------- | --------------------------- |
| Page views, scripts, styles, images | 0               | 0                                 | 0                           |
| Opening a new board                 | 1               | 2                                 | about 10                    |
| Connecting the dispatcher view      | 1               | 1                                 | 0 to 2                      |
| Keep-alive pings (every 25 s)       | 0               | 0 (auto-response)                 | 0                           |
| One MCP tool call                   | 1               | 2 (admission, then the call)      | 0 for reads, 2 to 3 to file |
| One dispatcher decision             | 1               | 1                                 | 2 to 4                      |
| Simulation running, per minute      | 0               | about 1 to 3 alarms               | about 4 to 8                |
| A board nobody uses                 | 0               | 1 alarm, at the end of its 7 days | the deletion                |

An active session of about 20 minutes (an agent making 60 tool calls, a dispatcher deciding 20
proposals, the scenario running throughout) comes to roughly 90 Worker requests, 200 Durable Object
requests and 300 rows written. Rows written run out first: about 300 such sessions a day. A visitor
who only opens a board and watches the scenario for a few minutes uses about 2 Worker requests, 10 to
20 Durable Object requests and about 50 rows written. Duration is not expected to bind, because a
board with only idle WebSockets hibernates.

An idle board costs nothing until its single cleanup alarm, and then its storage is gone. Measured
locally with `databaseSize` in workerd, a new board takes about 24 KB and one with 200 audit entries
about 110 KB. At the 1,000-boards-a-day cap and 7 days' retention, even if every board were that busy,
storage would stay under about 1 GB (estimate).

The Worker request allowance is shared by every project on the account. Past it, Cloudflare answers
Worker requests on the account with error 1027 until midnight UTC (static pages are unaffected). The
limits here keep ordinary use small, but they do not stop a determined client: at 60 MCP requests a
minute, one address on one board could make about 86,000 requests in a day. See Limitations.

## Design decisions and trade-offs

- **Proposals are validated at filing, while pending, and at approval.** Filing-time validation gives
  the agent fast, specific feedback; approval-time validation is the one that matters, because the
  board keeps moving while a proposal waits.
- **Stale is terminal.** A proposal that stopped being valid is retired rather than parked in case it
  becomes valid again. The agent sees why and can file a fresh one against the current board. This
  keeps the queue honest at the cost of occasional re-filing.
- **Edits are whitelisted, not free-form.** A dispatcher can swap the unit or adjust a priority, but an
  edit cannot change what a proposal is about. The audit entry records both the filed and the applied
  command.
- **State as one JSON row, audit as a table.** The board is small, so the whole state is rewritten on
  each change; old closed incidents and decided proposals are trimmed from live state. History lives
  in the audit table, which SQLite triggers make append-only. The trade-off is write amplification,
  which is irrelevant at this size and would need revisiting for a large board.
- **Errors cross RPC as values.** Durable Object methods return `{ ok, code, message }` results so the
  error code survives serialization and both MCP and HTTP layers map it explicitly.
- **Rate limits live in the board's Durable Object.** That gives one consistent bucket per client per
  board without another binding. Buckets reset if the object is evicted, which is acceptable for abuse
  control on a demo.
- **Pages never run the Worker.** The dispatcher page is `index.html` for any `/boards/<id>` path,
  served by static assets in single-page-application mode, and only `/mcp`, `/boards/*/mcp` and
  `/api/*` run the Worker. Security headers for pages come from `public/_headers`, kept identical to
  the Worker's by a test.
- **One alarm per board, and few writes.** The alarm is the next simulation event or the cleanup
  deadline, and is only rewritten when that time changes. Activity is tracked in memory and written
  at most once a minute. The audit table has no secondary index, because each index adds rows written
  per insert and a per-board log is small enough to scan. All of this is about the free plan's
  rows-written allowance.
- **Board creation is explicit.** Creating a board on first lookup would let any request for a random
  id create storage. Requiring `POST /api/boards` makes creation the one place to count and cap.
- **Straight-line distance stands in for routing.** Recommendations rank by grid distance. A real CAD
  would use a road network, live AVL positions and unit capabilities beyond kind.

## Limitations

- No real authentication. Agent names are self-reported, and dispatcher actions are open unless
  `DISPATCHER_TOKEN` is set, which is a single shared secret rather than per-dispatcher accounts.
- A private board is protected only by its id. Anyone with the link can see the board and act on it,
  and links travel: browser history, screen shares, chat. Do not put anything real on a board.
- The guarantee that agents cannot change the board holds for the MCP surface. An agent that can also
  make arbitrary HTTP requests could call the dispatcher API directly unless `DISPATCHER_TOKEN` is set
  and kept from it.
- The MCP rate limit is kept in the board's memory, and an idle board can be evicted within seconds,
  which resets it. It stops bursts, not sustained abuse: one client working steadily under the limit,
  or many addresses, could still use up the account's daily request allowance. A Cloudflare
  rate-limiting rule in front of `/api/*` and `/boards/*/mcp`, or a daily per-address request budget,
  would be the next step.
- Requests for made-up board ids cost a Worker request and a Durable Object request each before they
  are refused. No storage is written for them.
- The hidden-tab disconnect runs on a five-minute timer and is not covered by the automated tests.
- Recommendations consider unit kind and distance only; no staffing, coverage or mutual aid.
- The UI re-renders lists on each update, which is fine at this board size and would need
  keyed rendering everywhere for a large one.

## Roadmap

- Signed board ids, so the Worker can turn away made-up ids without waking a Durable Object.
- Per-dispatcher sign-in and per-agent credentials (OAuth via the Workers OAuth provider), so both
  sides of the audit log are authenticated.
- Agent-facing notifications when a decision lands, instead of polling `get_proposal`.
- WebMCP tools in the dispatcher page for browser agents.
- An ingestion API so other systems can feed the board: practice calls arriving as incidents, and
  mobile data terminals reporting unit status. The command model already covers both
  (`create_incident`, `set_unit_status`); the missing piece is authenticated, non-agent sources.
- A coverage-aware recommender (keep a medic in each district) and road-network ETAs.

## Project layout

```
src/domain/      pure board model: types, commands, proposals, triage, simulation, views
src/server/      board and quota Durable Objects, MCP server, dispatcher API, config, headers
src/ui/          dispatcher console and connect page (bundled to public/build/)
src/index.ts     Worker entry and routing
public/          static HTML, CSS, _headers, robots.txt and the preview image
test/unit/       Vitest in Node
test/integration Vitest in workerd
e2e/             Playwright
```

## License

[MIT](LICENSE)

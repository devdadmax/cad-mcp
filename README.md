# CAD-MCP

A simulated computer-aided dispatch (CAD) board that AI agents operate over the
[Model Context Protocol](https://modelcontextprotocol.io). Agents can read everything on the board.
Anything that would change it becomes a **proposal** in a human dispatcher's approval queue, and
nothing moves until the dispatcher approves it. Every proposal and decision, including denials, lands in
an append-only audit log with the agent's stated reason.

It runs on Cloudflare Workers with one Durable Object per board, and ships with a small dispatcher web
UI and a scenario generator so the board has something going on.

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
 │  /mcp, /boards/:id/mcp        /api/boards/:id/...         static assets       │
 │  buildMcpServer(AgentBoardPort)  handleApi(DispatcherBoardPort)  (public/)    │
 └───────────────┬──────────────────────────┬───────────────────────────────────┘
                 │ RPC: snapshot, audit,     │ RPC: + approve, deny,
                 │      propose              │      setScenario, reset
                 ▼                           ▼
 ┌──────────────── BoardObject: one Durable Object per board ───────────────────┐
 │  Board (src/domain): units, incidents, proposals, simulation clock            │
 │  SQLite: board state row + audit table (UPDATE/DELETE blocked by triggers)     │
 │  Alarm: unit arrivals and clears, proposal expiry, scenario calls              │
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
- **A dispatcher view.** Plain HTML and TypeScript, bundled with esbuild. The approval queue is front
  and centre; incidents, units and the audit timeline update live over the Durable Object's WebSocket.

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
- **Limits.** An agent can have 10 proposals pending and a board holds 25. MCP requests are rate limited
  per client address and board (`MCP_RATE_LIMIT_PER_MINUTE`, default 120).

### Simulation

- **Field units** move on their own once dispatched: they arrive after a travel time based on
  straight-line distance at 40 km/h, stay on scene for the call type's scene time, then clear and
  return to quarters. When the last unit clears, the incident closes. These changes are logged as the
  `field` system actor, the way MDT status updates would be.
- **The scenario generator** (off by default; "Start scenario" in the UI) places a new call about every
  `SCENARIO_INTERVAL_SECONDS` (jittered ±50 %), from a seeded PRNG stored with the board, so a board's
  call sequence is reproducible from its seed. It holds off while six incidents have no units.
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

## Dispatcher API

All routes are under `/api/boards/:board`. Board ids are 1–40 lowercase letters, digits or dashes.

| Method | Path                     | Body                     | Notes                                   |
| ------ | ------------------------ | ------------------------ | --------------------------------------- |
| GET    | `/`                      |                          | State plus the last 100 audit entries.  |
| GET    | `/ws`                    |                          | WebSocket: `hello`, then `update`s.     |
| GET    | `/audit?after=&limit=`   |                          | Audit entries after a sequence number.  |
| POST   | `/proposals/:id/approve` | `{ dispatcher, edits? }` | 409 if already decided, expired, stale. |
| POST   | `/proposals/:id/deny`    | `{ dispatcher, note? }`  |                                         |
| POST   | `/scenario`              | `{ running }`            |                                         |
| POST   | `/reset`                 | `{ dispatcher }`         | New shift; the audit log is kept.       |

POST routes require `Content-Type: application/json`, and `Authorization: Bearer <DISPATCHER_TOKEN>`
when that secret is set.

## Running it locally

Requires Node 22.

```sh
npm ci
npm run dev            # wrangler dev on http://localhost:8801 (inspector on 8802)
```

Open <http://localhost:8801> for the shared `demo` board, or `/boards/<any-id>` for another board.
`/try` has copy-paste config for MCP clients. To connect Claude Code:

```sh
claude mcp add --transport http cad-mcp http://localhost:8801/mcp --header "X-Agent-Name: claude-code"
```

Then ask it to work the board and decide its proposals in the browser.

### Configuration

Variables live in `wrangler.jsonc`:

| Variable                    | Default | Meaning                                      |
| --------------------------- | ------- | -------------------------------------------- |
| `PROPOSAL_TTL_SECONDS`      | 300     | How long a proposal waits before it expires. |
| `MCP_RATE_LIMIT_PER_MINUTE` | 120     | MCP requests per client address per board.   |
| `SIM_MS_PER_MINUTE`         | 4000    | Real milliseconds per simulated minute.      |
| `SCENARIO_INTERVAL_SECONDS` | 45      | Mean time between generated calls.           |

Optional secret: `DISPATCHER_TOKEN`. When set, decision and board-control endpoints require it; the UI
prompts for it once per tab. For local development put it in `.dev.vars` (see `.dev.vars.example`).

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
  limits), the field simulation and scenario generator, geocoding, the rate limiter.
- **Integration tests** (`test/integration`, workerd via `@cloudflare/vitest-plugin`): a real MCP
  client from `@modelcontextprotocol/client` talks HTTP to the Worker. They assert the tool surface has
  no approve path; that every write tool returns a pending receipt while units and incidents stay
  byte-for-byte unchanged; that approvals, denial reasons and edits reach the agent; stale and expired
  proposals; the legacy stateless transport; rate limiting; persistence across Durable Object eviction;
  the append-only triggers; the dispatcher API and its token; and the WebSocket feed.
- **End-to-end tests** (`e2e`, Playwright + Chromium): agents connect over MCP while the browser
  approves, denies with a reason, edits a proposal, watches a competing proposal go stale, toggles the
  scenario and uses the connect page.

On a local dev run (Linux, Node 22) the suite was 84 Vitest tests (61 unit, 23 integration) and 7 Playwright
tests, all passing.
CI (`.github/workflows/ci.yml`) runs lint, typecheck and all three test layers on every push and pull
request.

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
- **Straight-line distance stands in for routing.** Recommendations rank by grid distance. A real CAD
  would use a road network, live AVL positions and unit capabilities beyond kind.

## Limitations

- No real authentication. Agent names are self-reported, and dispatcher actions are open unless
  `DISPATCHER_TOKEN` is set, which is a single shared secret rather than per-dispatcher accounts.
  Anyone who knows a board's id can open its dispatcher view.
- The guarantee that agents cannot change the board holds for the MCP surface. An agent that can also
  make arbitrary HTTP requests could call the dispatcher API directly unless `DISPATCHER_TOKEN` is set
  and kept from it.
- The shared `demo` board is shared: any visitor can approve anything on it. Private boards rely on an
  unguessable id.
- Recommendations consider unit kind and distance only; no staffing, coverage or mutual aid.
- The UI re-renders lists on each update, which is fine at this board size and would need
  keyed rendering everywhere for a large one.
- Not deployed by this repository. `wrangler deploy` would work with a Cloudflare account, but nothing
  here creates remote resources.

## Roadmap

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
src/server/      Durable Object, MCP server, dispatcher API, config
src/ui/          dispatcher console and connect page (bundled to public/build/)
src/index.ts     Worker entry and routing
public/          static HTML and CSS
test/unit/       Vitest in Node
test/integration Vitest in workerd
e2e/             Playwright
```

## License

[MIT](LICENSE)

# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## 0.2.0 - 2026-12-17

Prepared for the public demo at https://cad.hardenwallace.dev on the Workers Free plan.

### Added

- Private boards: `POST /api/boards` opens a board with a server-generated 128-bit id. The front page
  opens the visitor's remembered board or a new one, and the connect page shows config for it.
- Daily caps on boards opened per client address (20) and in total (1,000), counted in a new
  `BoardQuota` Durable Object that stores hashed client keys.
- Idle handling: the scenario pauses when no dispatcher view is connected (resuming when one returns)
  and after 30 minutes without activity; a board unused for 7 days deletes all of its storage.
- Caps of 40 open incidents per board, 100 narrative entries per incident and 8 dispatcher views per
  board.
- Security headers (CSP, frame-ancestors, nosniff, referrer policy) for pages and API responses,
  sharing metadata, canonical URLs, robots.txt, a favicon and a preview image.
- Custom domain route for `cad.hardenwallace.dev`; `workers.dev` and preview URLs are off.
- README sections on private boards, deploying and the free-plan budget.

### Changed

- Pages are served as static assets without running the Worker; only the MCP endpoint and the API do.
- Keep-alive pings are answered by the runtime's WebSocket auto-response.
- The MCP rate limit is 60 requests a minute per client address and board.
- The audit table no longer has a secondary index, and alarms and activity are written only when
  they change, to save rows written.

### Removed

- The shared `demo` board and the `/mcp` shortcut to it. Board ids other than server-generated ones
  are refused.

## 0.1.0 - 2026-12-14

First working version.

### Added

- Board domain model: units, incidents, commands, call types with response plans, and a fictional
  town grid with geocoding.
- Proposal lifecycle: filing with immediate validation, approval (optionally with whitelisted edits),
  denial with a note returned to the agent, expiry, and the stale rule for proposals the board has
  moved past. Per-agent and per-board pending limits.
- Append-only audit log for every proposal, decision and board change, enforced by SQLite triggers.
- One Durable Object per board with SQLite storage, alarms for the simulation clock, and a
  hibernating WebSocket feed.
- Stateless MCP server with nine read tools and six proposal tools, served by `createMcpHandler` for
  the 2026-07-28 protocol with a stateless 2025-era fallback. Per-client rate limiting.
- Field-unit simulation (travel, on-scene and clear times) and a seeded scenario generator.
- Dispatcher console with the approval queue, incidents, units and audit timeline, plus a
  connect-an-agent page.
- Optional `DISPATCHER_TOKEN` for decision endpoints.
- Unit, integration (workerd) and end-to-end (Playwright) tests, and a CI workflow.

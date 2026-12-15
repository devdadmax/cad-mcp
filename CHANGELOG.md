# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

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

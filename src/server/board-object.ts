import { DurableObject } from 'cloudflare:workers';
import { Board, BoardError } from '../domain/board';
import { RateLimiter } from '../domain/rate-limit';
import { DEFAULT_SETTINGS } from '../domain/scenario';
import type { AuditEntry, BoardState, Command, Proposal } from '../domain/types';
import {
  MAX_SOCKETS_PER_BOARD,
  lifecycleFromEnv,
  rateLimitPerMinute,
  settingsFromEnv,
  type AppEnv,
  type Lifecycle,
} from './config';
import type { AuditQuery, DispatcherBoardPort, Result } from './port';

// The audit table has no secondary index: every index adds rows written on each
// insert, rows written are the tightest Workers Free allowance, and a per-board
// audit log is small enough to scan for the rare per-proposal query.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS board (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  proposal_id TEXT,
  reason TEXT,
  command TEXT
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
  BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
  BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
`;

type AuditRow = {
  seq: number;
  at: number;
  actor_kind: string;
  actor_name: string;
  action: string;
  summary: string;
  proposal_id: string | null;
  reason: string | null;
  command: string | null;
};

export type ServerMessage =
  | { type: 'hello'; state: BoardState; audit: AuditEntry[] }
  | { type: 'update'; state: BoardState; audit: AuditEntry[] };

const INITIAL_AUDIT_ON_CONNECT = 100;
/** Activity is kept in memory and written to storage at most this often. */
const ACTIVITY_SAVE_MS = 60_000;

/** WebSocket close codes the dispatcher view understands. */
export const CLOSE_BOARD_GONE = 4404;
export const CLOSE_TOO_MANY_VIEWS = 4429;

const GONE_MESSAGE =
  'This board does not exist. Boards are deleted after a stretch without activity; open the site for a new one.';

export type Admission =
  { ok: true } | { ok: false; code: 'not_found' } | { ok: false; code: 'rate_limited'; waitMs: number };

/**
 * One instance per board. All reads and writes for a board pass through here,
 * one at a time, which is what makes the approval check and the apply atomic:
 * nothing can change between "is M4 still available?" and "send M4".
 *
 * Storage is synchronous SQLite, so a whole operation (tick, change, audit
 * append, state write) runs without yielding to another request.
 *
 * Lifecycle on a public deployment:
 * - A board exists only after `create()`. Requests for any other id read
 *   nothing, write nothing and get "not found".
 * - The scenario generator pauses when no dispatcher view is connected, and
 *   after `SCENARIO_IDLE_MINUTES` without dispatcher or agent activity.
 * - Once the simulation has nothing left to do, the only alarm left is the
 *   cleanup alarm. If nobody uses the board for `BOARD_IDLE_DAYS`, it fires
 *   once and deletes all of the board's storage.
 */
export class BoardObject extends DurableObject<AppEnv> implements DispatcherBoardPort {
  private board: Board | null = null;
  private readonly limiter: RateLimiter;
  private readonly lifecycle: Lifecycle;
  /** Last dispatcher or agent activity, in memory. */
  private lastActiveAt = 0;
  /** Last activity written to storage; retention is measured from this. */
  private savedActiveAt = 0;
  /** The alarm time this object last set, so unchanged alarms are not rewritten (each set is a row written). */
  private alarmAt: number | null = null;
  /** Replaceable in tests to move the board through time. */
  clock: () => number = () => Date.now();

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    const vars = env as unknown as Record<string, string>;
    const perMinute = rateLimitPerMinute(vars);
    this.limiter = new RateLimiter(perMinute, perMinute);
    this.lifecycle = lifecycleFromEnv(vars);
    // Keep-alive pings are answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.board = this.load();
    void ctx.blockConcurrencyWhile(async () => {
      this.alarmAt = await ctx.storage.getAlarm();
    });
  }

  /** Reads the stored board, if there is one. Never writes for a board that was not created. */
  private load(): Board | null {
    const sql = this.ctx.storage.sql;
    const hasTable = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board'").toArray();
    if (!hasTable.length) return null;
    sql.exec(SCHEMA);
    const row = sql.exec<{ state: string }>('SELECT state FROM board WHERE id = 1').toArray()[0];
    if (!row) return null;
    const state = JSON.parse(row.state) as BoardState;
    state.settings = { ...DEFAULT_SETTINGS, ...state.settings, ...this.envSettings() };
    state.scenario.pausedFor ??= null;
    const saved = sql.exec<{ value: number }>("SELECT value FROM meta WHERE key = 'active_at'").toArray()[0];
    this.lastActiveAt = this.savedActiveAt = saved?.value ?? state.createdAt;
    return new Board(state);
  }

  private envSettings() {
    return settingsFromEnv(this.env as unknown as Record<string, string>);
  }

  // --------------------------------------------------------------- RPC: lifecycle

  /** Creates the board. Returns false if this id already has one. */
  async create(): Promise<boolean> {
    if (this.board) return false;
    const now = this.clock();
    this.ctx.storage.sql.exec(SCHEMA);
    const board = Board.create({ seed: randomSeed(), now, settings: this.envSettings() });
    this.board = board;
    this.persist(board, -1);
    this.noteActivity(now, true);
    this.schedule();
    return true;
  }

  /**
   * Gate for an MCP request: the board must exist and the caller must be inside
   * its rate limit. Counts as activity, so an agent working the board keeps it alive.
   */
  async admit(client: string): Promise<Admission> {
    if (!this.board) return { ok: false, code: 'not_found' };
    const now = this.clock();
    const waitMs = this.limiter.take(client, now);
    if (waitMs > 0) return { ok: false, code: 'rate_limited', waitMs };
    this.noteActivity(now);
    this.schedule();
    return { ok: true };
  }

  // ------------------------------------------------------------------ RPC: reads

  async snapshot(): Promise<BoardState> {
    return this.run((board) => board.state);
  }

  async audit(query: AuditQuery = {}): Promise<AuditEntry[]> {
    this.run(() => undefined);
    return this.readAudit(query);
  }

  async view(query: AuditQuery = {}): Promise<Result<{ state: BoardState; audit: AuditEntry[] }>> {
    if (!this.board) return { ok: false, code: 'not_found', message: GONE_MESSAGE };
    const state = this.run((board) => board.state);
    return { ok: true, value: { state, audit: this.readAudit(query) } };
  }

  // ----------------------------------------------------------------- RPC: agent

  async propose(command: Command, meta: { agent: string; reason: string }): Promise<Result<Proposal>> {
    return this.attempt((board) => board.propose(command, { ...meta, now: this.clock() }));
  }

  // ------------------------------------------------------------ RPC: dispatcher

  async approve(
    id: string,
    meta: { dispatcher: string; edits?: Record<string, unknown> | undefined },
  ): Promise<Result<Proposal>> {
    return this.attempt((board) => board.approve(id, { ...meta, now: this.clock() }));
  }

  async deny(id: string, meta: { dispatcher: string; note?: string | undefined }): Promise<Result<Proposal>> {
    return this.attempt((board) => board.deny(id, { ...meta, now: this.clock() }));
  }

  async setScenario(running: boolean): Promise<Result<BoardState>> {
    return this.attempt((board) => {
      if (running) board.startScenario(this.clock());
      else board.stopScenario(this.clock());
      return board.state;
    });
  }

  async reset(dispatcher: string): Promise<Result<BoardState>> {
    return this.attempt((previous) => {
      previous.stopScenario(this.clock());
      this.persist(previous, -1);
      const fresh = Board.create({
        seed: randomSeed(),
        now: this.clock(),
        settings: previous.state.settings,
        counters: previous.state.counters,
        resetBy: { kind: 'dispatcher', name: dispatcher },
      });
      fresh.state.version = previous.state.version + 1;
      this.board = fresh;
      return fresh.state;
    }, true);
  }

  // ------------------------------------------------------- WebSockets and alarms

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected a WebSocket upgrade', { status: 426 });
    }
    if (!this.board) return refuseSocket(CLOSE_BOARD_GONE, 'board not found');
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS_PER_BOARD) {
      return refuseSocket(CLOSE_TOO_MANY_VIEWS, 'too many dispatcher views on this board');
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    const state = this.run((board) => {
      // A dispatcher is back: a scenario that paused for want of one picks up again.
      if (board.state.scenario.pausedFor === 'no-dispatcher') board.startScenario(this.clock());
      return board.state;
    });
    const hello: ServerMessage = { type: 'hello', state, audit: this.readAudit({ limit: INITIAL_AUDIT_ON_CONNECT }) };
    pair[1].send(JSON.stringify(hello));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // The socket is a one-way feed; decisions go through the HTTP API so they can be authenticated.
    // Pings are normally answered by the auto-response and never get here.
    if (message === 'ping') ws.send('pong');
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, 'closing');
    } catch {
      // already closed
    }
  }

  override async alarm(): Promise<void> {
    this.alarmAt = null;
    if (!this.board) return;
    if (this.clock() >= this.savedActiveAt + this.lifecycle.retentionMs) {
      await this.destroy();
      return;
    }
    // Alarms are the board's own clock, not activity.
    this.run(() => undefined, false, false);
  }

  /** Deletes everything this board stored. Later requests for its id find nothing. */
  private async destroy(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(CLOSE_BOARD_GONE, 'board expired');
      } catch {
        // already closed
      }
    }
    this.board = null;
    this.alarmAt = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // --------------------------------------------------------------------- core

  /**
   * Brings the board up to the current time, runs `operation`, then persists,
   * broadcasts and reschedules the alarm if anything changed.
   */
  private run<T>(operation: (board: Board) => T, forceBroadcast = false, activity = true): T {
    const board = this.board;
    if (!board) throw new BoardError('not_found', GONE_MESSAGE);
    const now = this.clock();
    if (activity) this.noteActivity(now);
    const before = board.state.version;
    this.pauseIfUnattended(board, now);
    board.tick(now);
    const result = operation(board);
    // `reset` swaps in a fresh board.
    const current = this.board ?? board;
    const changed = current.state.version !== before || forceBroadcast;
    const audit = this.persist(current, changed ? 0 : before);
    if (changed) this.broadcast(audit);
    this.schedule();
    return result;
  }

  private attempt<T>(operation: (board: Board) => T, forceBroadcast = false): Result<T> {
    try {
      return { ok: true, value: this.run(operation, forceBroadcast) };
    } catch (error) {
      // Rejections still write audit entries (proposal.rejected, expiry), so flush them.
      if (this.board) {
        const audit = this.persist(this.board, 0);
        if (audit.length) this.broadcast(audit);
      }
      if (error instanceof BoardError) return { ok: false, code: error.code, message: error.message };
      throw error;
    }
  }

  /** The scenario only runs while someone is watching and someone is doing something. */
  private pauseIfUnattended(board: Board, now: number): void {
    if (!board.state.scenario.running) return;
    if (this.ctx.getWebSockets().length === 0) board.pauseScenario(now, 'no-dispatcher');
    else if (now - this.lastActiveAt >= this.lifecycle.scenarioIdleMs) board.pauseScenario(now, 'idle');
  }

  private noteActivity(now: number, save = false): void {
    this.lastActiveAt = Math.max(this.lastActiveAt, now);
    if (save || now - this.savedActiveAt >= ACTIVITY_SAVE_MS) {
      this.ctx.storage.sql.exec(
        "INSERT INTO meta (key, value) VALUES ('active_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        now,
      );
      this.savedActiveAt = now;
    }
  }

  /**
   * Appends drained audit entries and writes state. `unchangedVersion` skips the
   * state write when the version matches it; pass 0 or -1 to always write.
   */
  private persist(board: Board, unchangedVersion: number): AuditEntry[] {
    const audit = board.drainAudit();
    for (const e of audit) {
      this.ctx.storage.sql.exec(
        'INSERT INTO audit (seq, at, actor_kind, actor_name, action, summary, proposal_id, reason, command) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        e.seq,
        e.at,
        e.actor.kind,
        e.actor.name,
        e.action,
        e.summary,
        e.proposalId,
        e.reason,
        e.command ? JSON.stringify(e.command) : null,
      );
    }
    if (board.state.version !== unchangedVersion || audit.length) {
      this.ctx.storage.sql.exec(
        'INSERT INTO board (id, state) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET state = excluded.state',
        JSON.stringify(board.state),
      );
    }
    return audit;
  }

  private readAudit({ afterSeq = 0, limit = 50, proposalId }: AuditQuery): AuditEntry[] {
    const capped = Math.max(1, Math.min(500, Math.floor(limit)));
    const cursor = proposalId
      ? this.ctx.storage.sql.exec<AuditRow>(
          'SELECT * FROM audit WHERE proposal_id = ? AND seq > ? ORDER BY seq DESC LIMIT ?',
          proposalId.toUpperCase(),
          afterSeq,
          capped,
        )
      : this.ctx.storage.sql.exec<AuditRow>(
          'SELECT * FROM audit WHERE seq > ? ORDER BY seq DESC LIMIT ?',
          afterSeq,
          capped,
        );
    return cursor.toArray().reverse().map(toEntry);
  }

  private broadcast(audit: AuditEntry[]): void {
    const message = JSON.stringify({ type: 'update', state: this.board!.state, audit } satisfies ServerMessage);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
      } catch {
        // a socket that cannot take a message is closing; the runtime cleans it up
      }
    }
  }

  /**
   * One alarm covers everything: the next simulation event if there is one,
   * otherwise the cleanup deadline. An idle board therefore wakes exactly once,
   * at the end of its retention period, and deletes itself.
   */
  private schedule(): void {
    if (!this.board) return;
    const cleanupAt = this.savedActiveAt + this.lifecycle.retentionMs;
    const next = this.board.nextWakeAt();
    const target = Math.max(next === null ? cleanupAt : Math.min(next, cleanupAt), Date.now() + 50);
    if (target === this.alarmAt) return;
    this.alarmAt = target;
    void this.ctx.storage.setAlarm(target);
  }
}

/** Completes the upgrade only to close it with a code the dispatcher view can act on. */
function refuseSocket(code: number, reason: string): Response {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(code, reason);
  return new Response(null, { status: 101, webSocket: pair[0] });
}

function toEntry(row: AuditRow): AuditEntry {
  return {
    seq: row.seq,
    at: row.at,
    actor: { kind: row.actor_kind as AuditEntry['actor']['kind'], name: row.actor_name },
    action: row.action as AuditEntry['action'],
    summary: row.summary,
    proposalId: row.proposal_id,
    reason: row.reason,
    command: row.command ? (JSON.parse(row.command) as AuditEntry['command']) : null,
  };
}

function randomSeed(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]! | 0;
}

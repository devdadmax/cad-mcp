import { DurableObject } from 'cloudflare:workers';
import { Board, BoardError } from '../domain/board';
import { RateLimiter } from '../domain/rate-limit';
import type { AuditEntry, BoardState, Command, Proposal } from '../domain/types';
import { rateLimitPerMinute, settingsFromEnv, type AppEnv } from './config';
import type { AuditQuery, DispatcherBoardPort, Result } from './port';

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
CREATE INDEX IF NOT EXISTS audit_proposal ON audit (proposal_id);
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

/**
 * One instance per board. All reads and writes for a board pass through here,
 * one at a time, which is what makes the approval check and the apply atomic:
 * nothing can change between "is M4 still available?" and "send M4".
 *
 * Storage is synchronous SQLite, so a whole operation (tick, change, audit
 * append, state write) runs without yielding to another request.
 */
export class BoardObject extends DurableObject<AppEnv> implements DispatcherBoardPort {
  private board: Board;
  private readonly limiter: RateLimiter;
  /** Replaceable in tests to move the board through time. */
  clock: () => number = () => Date.now();

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.storage.sql.exec(SCHEMA);
    const perMinute = rateLimitPerMinute(env as unknown as Record<string, string>);
    this.limiter = new RateLimiter(perMinute, perMinute);
    this.board = this.load();
  }

  private load(): Board {
    const row = this.ctx.storage.sql.exec<{ state: string }>('SELECT state FROM board WHERE id = 1').toArray()[0];
    const settings = settingsFromEnv(this.env as unknown as Record<string, string>);
    if (row) {
      const state = JSON.parse(row.state) as BoardState;
      state.settings = { ...state.settings, ...settings };
      return new Board(state);
    }
    const board = Board.create({ seed: randomSeed(), now: this.clock(), settings });
    this.persist(board, -1);
    return board;
  }

  // ------------------------------------------------------------------ RPC: reads

  async snapshot(): Promise<BoardState> {
    return this.run(() => this.board.state);
  }

  async audit(query: AuditQuery = {}): Promise<AuditEntry[]> {
    this.run(() => undefined);
    return this.readAudit(query);
  }

  // ----------------------------------------------------------------- RPC: agent

  async propose(command: Command, meta: { agent: string; reason: string }): Promise<Result<Proposal>> {
    return this.attempt(() => this.board.propose(command, { ...meta, now: this.clock() }));
  }

  // ------------------------------------------------------------ RPC: dispatcher

  async approve(
    id: string,
    meta: { dispatcher: string; edits?: Record<string, unknown> | undefined },
  ): Promise<Result<Proposal>> {
    return this.attempt(() => this.board.approve(id, { ...meta, now: this.clock() }));
  }

  async deny(id: string, meta: { dispatcher: string; note?: string | undefined }): Promise<Result<Proposal>> {
    return this.attempt(() => this.board.deny(id, { ...meta, now: this.clock() }));
  }

  async setScenario(running: boolean): Promise<BoardState> {
    return this.run(() => {
      if (running) this.board.startScenario(this.clock());
      else this.board.stopScenario(this.clock());
      return this.board.state;
    });
  }

  async reset(dispatcher: string): Promise<BoardState> {
    return this.run(() => {
      const previous = this.board;
      previous.stopScenario(this.clock());
      this.persist(previous, -1);
      this.board = Board.create({
        seed: randomSeed(),
        now: this.clock(),
        settings: previous.state.settings,
        counters: previous.state.counters,
        resetBy: { kind: 'dispatcher', name: dispatcher },
      });
      this.board.state.version = previous.state.version + 1;
      return this.board.state;
    }, true);
  }

  /** Returns 0 if the caller may proceed, else milliseconds to wait. */
  async rateLimit(key: string): Promise<number> {
    return this.limiter.take(key, this.clock());
  }

  // ------------------------------------------------------- WebSockets and alarms

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected a WebSocket upgrade', { status: 426 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    const state = this.run(() => this.board.state);
    const hello: ServerMessage = { type: 'hello', state, audit: this.readAudit({ limit: INITIAL_AUDIT_ON_CONNECT }) };
    pair[1].send(JSON.stringify(hello));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // The socket is a one-way feed; decisions go through the HTTP API so they can be authenticated.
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
    this.run(() => undefined);
  }

  // --------------------------------------------------------------------- core

  /**
   * Brings the board up to the current time, runs `operation`, then persists,
   * broadcasts and reschedules the alarm if anything changed.
   */
  private run<T>(operation: () => T, forceBroadcast = false): T {
    const before = this.board.state.version;
    this.board.tick(this.clock());
    const result = operation();
    const changed = this.board.state.version !== before || forceBroadcast;
    const audit = this.persist(this.board, changed ? 0 : before);
    if (changed) this.broadcast(audit);
    this.schedule();
    return result;
  }

  private attempt(operation: () => Proposal): Result<Proposal> {
    try {
      return { ok: true, value: this.run(operation) };
    } catch (error) {
      // Rejections still write audit entries (proposal.rejected, expiry), so flush them.
      const audit = this.persist(this.board, 0);
      if (audit.length) this.broadcast(audit);
      if (error instanceof BoardError) return { ok: false, code: error.code, message: error.message };
      throw error;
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
    const message = JSON.stringify({ type: 'update', state: this.board.state, audit } satisfies ServerMessage);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
      } catch {
        // a socket that cannot take a message is closing; the runtime cleans it up
      }
    }
  }

  private schedule(): void {
    const next = this.board.nextWakeAt();
    if (next === null) {
      void this.ctx.storage.deleteAlarm();
      return;
    }
    void this.ctx.storage.setAlarm(Math.max(next, Date.now() + 50));
  }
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

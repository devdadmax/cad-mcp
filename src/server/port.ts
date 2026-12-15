import type { BoardErrorCode } from '../domain/board';
import type { AuditEntry, BoardState, Command, Proposal } from '../domain/types';

/**
 * Errors cross the Durable Object RPC boundary as values, not exceptions, so the
 * error code survives serialization and callers must handle both outcomes.
 */
export type Result<T> = { ok: true; value: T } | { ok: false; code: BoardErrorCode; message: string };

export interface AuditQuery {
  afterSeq?: number;
  limit?: number;
  proposalId?: string;
}

/**
 * What the MCP layer is allowed to do with a board. Note what is missing: there
 * is no approve, deny or apply. The MCP server cannot change the board, only
 * file proposals, and this interface is what enforces that.
 */
export interface AgentBoardPort {
  snapshot(): Promise<BoardState>;
  audit(query: AuditQuery): Promise<AuditEntry[]>;
  propose(command: Command, meta: { agent: string; reason: string }): Promise<Result<Proposal>>;
}

/** What the dispatcher web UI can do, on top of everything an agent can. */
export interface DispatcherBoardPort extends AgentBoardPort {
  approve(
    id: string,
    meta: { dispatcher: string; edits?: Record<string, unknown> | undefined },
  ): Promise<Result<Proposal>>;
  deny(id: string, meta: { dispatcher: string; note?: string | undefined }): Promise<Result<Proposal>>;
  setScenario(running: boolean): Promise<BoardState>;
  reset(dispatcher: string): Promise<BoardState>;
}

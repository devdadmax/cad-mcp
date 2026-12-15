import { describe, expect, it } from 'vitest';
import { BoardError } from '../../src/domain/board';
import { AGENT, SYSTEM, T0, addIncident, emptyBoard, operationalState } from './helpers';

function boardWithFall() {
  const board = emptyBoard({ proposalTtlMs: 60_000 });
  const incidentId = addIncident(board, 'FALL', '300 Cedar St');
  board.drainAudit();
  return { board, incidentId };
}

function expectBoardError(fn: () => unknown, code: BoardError['code'], message?: RegExp) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BoardError);
    expect((error as BoardError).code).toBe(code);
    if (message) expect((error as BoardError).message).toMatch(message);
    return;
  }
  throw new Error(`expected BoardError ${code}`);
}

describe('filing a proposal', () => {
  it('queues the command without touching units or incidents', () => {
    const { board, incidentId } = boardWithFall();
    const before = operationalState(board);

    const proposal = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 });

    expect(proposal).toMatchObject({ id: 'PR-0001', status: 'pending', agent: 'test-agent', expiresAt: T0 + 60_000 });
    expect(operationalState(board)).toBe(before);
    expect(board.unit('M4').status).toBe('AVL');
    expect(board.drainAudit()).toMatchObject([
      { action: 'proposal.filed', actor: { kind: 'agent', name: 'test-agent' }, reason: AGENT.reason },
    ]);
  });

  it('rejects a command that could not apply, and logs the attempt', () => {
    const { board, incidentId } = boardWithFall();
    expectBoardError(
      () => board.propose({ type: 'assign_unit', incidentId, unitId: 'NOPE' }, { ...AGENT, now: T0 }),
      'invalid',
      /does not exist/,
    );
    expect(board.pendingProposals()).toHaveLength(0);
    expect(board.drainAudit()).toMatchObject([{ action: 'proposal.rejected', reason: AGENT.reason }]);
  });

  it('returns the existing receipt when the same agent files the same command twice', () => {
    const { board, incidentId } = boardWithFall();
    const first = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 });
    const second = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 + 5 });
    expect(second.id).toBe(first.id);
    expect(board.pendingProposals()).toHaveLength(1);
  });

  it('caps pending proposals per agent and per board', () => {
    const board = emptyBoard({ maxPendingPerAgent: 2, maxPending: 3 });
    const id = addIncident(board, 'FALL', '300 Cedar St');
    const note = (n: number) => ({ type: 'add_narrative' as const, incidentId: id, text: `note ${n}` });

    board.propose(note(1), { ...AGENT, now: T0 });
    board.propose(note(2), { ...AGENT, now: T0 });
    expectBoardError(() => board.propose(note(3), { ...AGENT, now: T0 }), 'limit', /already have 2/);

    board.propose(note(3), { agent: 'other-agent', reason: 'second opinion', now: T0 });
    expectBoardError(
      () => board.propose(note(4), { agent: 'third-agent', reason: 'third opinion', now: T0 }),
      'limit',
      /queue is full/,
    );
  });
});

describe('approving', () => {
  it('applies the command and records who approved it', () => {
    const { board, incidentId } = boardWithFall();
    const { id } = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 });
    board.drainAudit();

    const decided = board.approve(id, { dispatcher: 'D1', now: T0 + 1_000 });

    expect(decided).toMatchObject({ status: 'approved', decidedBy: 'D1', decidedAt: T0 + 1_000, appliedCommand: null });
    expect(board.unit('M4')).toMatchObject({ status: 'ENR', incidentId });
    expect(board.incident(incidentId).units).toEqual(['M4']);
    expect(board.drainAudit()).toMatchObject([
      { action: 'proposal.approved', actor: { kind: 'dispatcher', name: 'D1' }, proposalId: id },
    ]);
  });

  it('applies dispatcher edits and keeps the original command', () => {
    const { board, incidentId } = boardWithFall();
    const { id } = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 });

    const decided = board.approve(id, { dispatcher: 'D1', now: T0, edits: { unitId: 'm7' } });

    expect(decided.command).toEqual({ type: 'assign_unit', incidentId, unitId: 'M4' });
    expect(decided.appliedCommand).toEqual({ type: 'assign_unit', incidentId, unitId: 'M7' });
    expect(board.unit('M7').status).toBe('ENR');
    expect(board.unit('M4').status).toBe('AVL');
    expect(board.drainAudit().at(-1)?.summary).toMatch(/approved with edits: send M7.*filed as: send M4/);
  });

  it('refuses an edit that retargets the proposal, and leaves it pending', () => {
    const { board, incidentId } = boardWithFall();
    const other = addIncident(board, 'NOISE', '100 Alder St');
    const { id } = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 });

    expectBoardError(
      () => board.approve(id, { dispatcher: 'D1', now: T0, edits: { incidentId: other } }),
      'invalid',
      /cannot be edited/,
    );
    expectBoardError(() => board.approve(id, { dispatcher: 'D1', now: T0, edits: { unitId: 'X9' } }), 'invalid');
    expect(board.proposal(id).status).toBe('pending');
    expect(board.unit('M4').status).toBe('AVL');
  });

  it('cannot decide a proposal twice', () => {
    const { board, incidentId } = boardWithFall();
    const { id } = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 });
    board.approve(id, { dispatcher: 'D1', now: T0 });
    expectBoardError(() => board.approve(id, { dispatcher: 'D1', now: T0 }), 'conflict', /already approved/);
    expectBoardError(() => board.deny(id, { dispatcher: 'D1', now: T0 }), 'conflict');
  });

  it('reports unknown proposals as not found', () => {
    expectBoardError(() => emptyBoard().approve('PR-9999', { dispatcher: 'D1', now: T0 }), 'not_found');
  });
});

describe('denying', () => {
  it('changes nothing and keeps the reason for the agent', () => {
    const { board, incidentId } = boardWithFall();
    const { id } = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 });
    const before = operationalState(board);
    board.drainAudit();

    const decided = board.deny(id, { dispatcher: 'D1', now: T0 + 2_000, note: '  M4 is covering the east side  ' });

    expect(decided).toMatchObject({ status: 'denied', note: 'M4 is covering the east side', decidedBy: 'D1' });
    expect(operationalState(board)).toBe(before);
    expect(board.drainAudit()).toMatchObject([{ action: 'proposal.denied', reason: 'M4 is covering the east side' }]);
  });
});

describe('expiry', () => {
  it('expires pending proposals on tick once their time is up', () => {
    const { board, incidentId } = boardWithFall();
    const { id } = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 });

    board.tick(T0 + 59_999);
    expect(board.proposal(id).status).toBe('pending');

    board.tick(T0 + 60_000);
    expect(board.proposal(id)).toMatchObject({ status: 'expired', note: expect.stringMatching(/expired/) });
    expect(board.unit('M4').status).toBe('AVL');
  });

  it('expires on approval attempt even if no tick ran', () => {
    const { board, incidentId } = boardWithFall();
    const { id } = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 });
    expectBoardError(() => board.approve(id, { dispatcher: 'D1', now: T0 + 61_000 }), 'conflict', /already expired/);
    expect(board.unit('M4').status).toBe('AVL');
  });
});

describe('the stale rule', () => {
  it('retires competing proposals when one of them is approved', () => {
    const { board, incidentId } = boardWithFall();
    const other = addIncident(board, 'BREATHING', '100 Alder St');
    const a = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 });
    const b = board.propose(
      { type: 'assign_unit', incidentId: other, unitId: 'M4' },
      { agent: 'b', reason: 'closest', now: T0 },
    );

    board.approve(a.id, { dispatcher: 'D1', now: T0 });

    expect(board.proposal(b.id)).toMatchObject({
      status: 'stale',
      note: expect.stringMatching(/board changed.*M4 is not available/),
    });
    expectBoardError(() => board.approve(b.id, { dispatcher: 'D1', now: T0 }), 'conflict', /already stale/);
    expect(board.unit('M4').incidentId).toBe(incidentId);
  });

  it('goes stale when the field changes the board under a pending proposal', () => {
    const { board, incidentId } = boardWithFall();
    const { id } = board.propose({ type: 'assign_unit', incidentId, unitId: 'M4' }, { ...AGENT, now: T0 });

    board.apply({ type: 'set_unit_status', unitId: 'M4', status: 'OOS' }, SYSTEM, T0 + 10);

    expect(board.proposal(id).status).toBe('stale');
    expect(board.unit('M4').status).toBe('OOS');
  });
});

describe('pruning', () => {
  it('keeps live state bounded while the audit sequence keeps counting', () => {
    const board = emptyBoard({ maxPendingPerAgent: 1000, maxPending: 1000 });
    const id = addIncident(board, 'FALL', '300 Cedar St');
    for (let n = 0; n < 60; n++) {
      const p = board.propose({ type: 'add_narrative', incidentId: id, text: `n${n}` }, { ...AGENT, now: T0 });
      board.deny(p.id, { dispatcher: 'D1', now: T0 });
    }
    expect(board.state.proposals.length).toBeLessThanOrEqual(50);
    expect(board.state.counters.audit).toBeGreaterThanOrEqual(121);
  });
});

import { describe, expect, it } from 'vitest';
import { Board } from '../../src/domain/board';
import { RateLimiter } from '../../src/domain/rate-limit';
import { generateCall } from '../../src/domain/scenario';
import { Rng } from '../../src/domain/rng';
import { boardSummary, listIncidents } from '../../src/domain/views';
import { SYSTEM, T0, addIncident, emptyBoard } from './helpers';

const MS_PER_MIN = 1_000;

describe('field units', () => {
  it('arrive after travel time, clear after scene time, and the incident closes', () => {
    const board = emptyBoard({ msPerSimMinute: MS_PER_MIN });
    // 300 Cedar St is 1 km from Station 1: 1.5 simulated minutes at 40 km/h.
    const id = addIncident(board, 'FALL', '300 Cedar St');
    board.apply({ type: 'assign_unit', incidentId: id, unitId: 'M4' }, SYSTEM, T0);

    expect(board.nextWakeAt()).toBe(T0 + 1_500);
    board.tick(T0 + 1_499);
    expect(board.unit('M4').status).toBe('ENR');

    board.tick(T0 + 1_500);
    expect(board.unit('M4')).toMatchObject({ status: 'ONS', position: { x: 2, y: 3 }, statusSince: T0 + 1_500 });

    // FALL is 20 simulated minutes on scene.
    board.tick(T0 + 1_500 + 20 * MS_PER_MIN);
    expect(board.unit('M4')).toMatchObject({ status: 'AVL', incidentId: null, position: { x: 3, y: 3 } });
    expect(board.incident(id)).toMatchObject({ status: 'closed', disposition: 'All units cleared' });
    expect(board.nextWakeAt()).toBeNull();
  });

  it('catches up on several transitions in one tick after a long sleep', () => {
    const board = emptyBoard({ msPerSimMinute: MS_PER_MIN });
    const id = addIncident(board, 'NOISE', '300 Cedar St');
    board.apply({ type: 'assign_unit', incidentId: id, unitId: 'P12' }, SYSTEM, T0);
    board.drainAudit();

    board.tick(T0 + 60 * 60_000);

    expect(board.unit('P12').status).toBe('AVL');
    expect(board.incident(id).status).toBe('closed');
    expect(board.drainAudit().map((e) => e.summary)).toEqual([
      `P12 on scene at ${id}`,
      `P12 cleared ${id}, available`,
      `${id} closed (All units cleared)`,
    ]);
  });

  it('leaves out-of-service units alone', () => {
    const board = emptyBoard();
    board.apply({ type: 'set_unit_status', unitId: 'E21', status: 'OOS' }, SYSTEM, T0);
    board.tick(T0 + 24 * 3_600_000);
    expect(board.unit('E21').status).toBe('OOS');
  });
});

describe('scenario generator', () => {
  it('produces the same calls from the same seed', () => {
    const a = Board.create({ seed: 99, now: T0, initialCalls: 3 });
    const b = Board.create({ seed: 99, now: T0, initialCalls: 3 });
    const c = Board.create({ seed: 100, now: T0, initialCalls: 3 });
    const calls = (board: Board) => board.state.incidents.map((i) => `${i.callType}@${i.address}`);
    expect(calls(a)).toEqual(calls(b));
    expect(calls(a)).not.toEqual(calls(c));
  });

  it('only generates calls at valid grid addresses with known call types', () => {
    const rng = new Rng(5);
    const board = emptyBoard({ maxOpenIncidents: 1_000 });
    for (let i = 0; i < 200; i++) {
      board.apply(generateCall(rng), SYSTEM, T0);
    }
    expect(board.state.counters.incident).toBe(200);
  });

  it('places calls on its interval while running and stops when asked', () => {
    const board = emptyBoard({ scenarioIntervalMs: 10_000 });
    board.startScenario(T0);
    expect(board.state.scenario.nextCallAt).toBe(T0 + 5_000);

    board.tick(T0 + 5_000);
    expect(board.state.incidents).toHaveLength(1);
    const next = board.state.scenario.nextCallAt!;
    expect(next - (T0 + 5_000)).toBeGreaterThanOrEqual(5_000);
    expect(next - (T0 + 5_000)).toBeLessThanOrEqual(15_000);

    board.stopScenario(T0 + 6_000);
    board.tick(T0 + 600_000);
    expect(board.state.incidents).toHaveLength(1);
    expect(board.drainAudit().map((e) => e.action)).toEqual(['scenario.started', 'board.changed', 'scenario.stopped']);
  });

  it('holds off while too many incidents have no units', () => {
    const board = emptyBoard({ scenarioIntervalMs: 1_000, maxUnstaffedIncidents: 2 });
    board.startScenario(T0);
    for (let t = T0; t < T0 + 60_000; t += 500) board.tick(t);
    expect(board.state.incidents.filter((i) => i.status === 'open')).toHaveLength(2);
  });

  it('holds off while the board is at its open-incident cap', () => {
    const board = emptyBoard({ scenarioIntervalMs: 1_000, maxUnstaffedIncidents: 99, maxOpenIncidents: 3 });
    board.startScenario(T0);
    for (let t = T0; t < T0 + 60_000; t += 500) board.tick(t);
    expect(board.state.incidents.filter((i) => i.status === 'open')).toHaveLength(3);
  });

  it('pauses itself and resumes after a pause for want of a dispatcher', () => {
    const board = emptyBoard({ scenarioIntervalMs: 10_000 });
    board.startScenario(T0);
    board.pauseScenario(T0 + 1_000, 'no-dispatcher');
    expect(board.state.scenario).toMatchObject({ running: false, nextCallAt: null, pausedFor: 'no-dispatcher' });
    expect(board.nextWakeAt()).toBeNull();
    board.tick(T0 + 600_000);
    expect(board.state.incidents).toHaveLength(0);

    board.startScenario(T0 + 700_000);
    expect(board.state.scenario).toMatchObject({ running: true, pausedFor: null });
    expect(board.drainAudit().map((e) => e.summary)).toEqual([
      'scenario started',
      'scenario paused: no dispatcher connected',
      'scenario resumed: a dispatcher is connected',
    ]);
  });

  it('records an idle pause, and a manual stop clears it', () => {
    const board = emptyBoard();
    board.startScenario(T0);
    board.pauseScenario(T0 + 1_000, 'idle');
    board.pauseScenario(T0 + 2_000, 'no-dispatcher');
    expect(board.state.scenario.pausedFor).toBe('idle');
    board.stopScenario(T0 + 3_000);
    expect(board.state.scenario.pausedFor).toBeNull();
    expect(board.drainAudit().map((e) => e.action)).toEqual(['scenario.started', 'scenario.paused']);
  });
});

describe('board creation and reset', () => {
  it('seeds the fleet as available at home', () => {
    const board = Board.create({ seed: 1, now: T0 });
    expect(board.state.units).toHaveLength(10);
    for (const unit of board.state.units) {
      expect(unit.status).toBe('AVL');
      expect(unit.position).toEqual(unit.home);
    }
    expect(board.state.incidents).toHaveLength(2);
  });

  it('carries counters across a reset so ids and audit sequence never repeat', () => {
    const old = Board.create({ seed: 1, now: T0 });
    old.drainAudit();
    const fresh = Board.create({
      seed: 2,
      now: T0,
      counters: old.state.counters,
      resetBy: { kind: 'dispatcher', name: 'D1' },
    });
    const audit = fresh.drainAudit();
    expect(audit[0]).toMatchObject({ action: 'board.reset', seq: 3, actor: { name: 'D1' } });
    expect(fresh.state.incidents.map((i) => i.id)).toEqual(['INC-0003', 'INC-0004']);
  });
});

describe('views', () => {
  it('summarises the board for an agent', () => {
    const board = emptyBoard();
    const id = addIncident(board, 'CARDIAC', '300 Cedar St');
    board.apply({ type: 'assign_unit', incidentId: id, unitId: 'M4' }, SYSTEM, T0);
    board.propose({ type: 'assign_unit', incidentId: id, unitId: 'E21' }, { agent: 'a', reason: 'engine', now: T0 });

    const summary = boardSummary(board.state, T0 + 30_000);
    expect(summary.units.ENR).toEqual(['M4']);
    expect(summary.pendingProposals).toBe(1);
    expect(summary.worklist[0]).toMatchObject({
      id,
      priority: 'P1',
      units: ['M4 ENR'],
      needs: ['engine'],
      ageSeconds: 30,
      pendingProposals: ['PR-0001'],
    });
    expect(listIncidents(board.state, T0, 'closed')).toEqual([]);
  });
});

describe('RateLimiter', () => {
  it('allows a burst up to capacity, then refills over time', () => {
    const limiter = new RateLimiter(3, 60);
    expect([0, 0, 0].map(() => limiter.take('ip', T0))).toEqual([0, 0, 0]);
    expect(limiter.take('ip', T0)).toBe(1_000);
    expect(limiter.take('other', T0)).toBe(0);
    expect(limiter.take('ip', T0 + 1_000)).toBe(0);
  });

  it('forgets the oldest key when full', () => {
    const limiter = new RateLimiter(1, 1, 2);
    limiter.take('a', T0);
    limiter.take('b', T0);
    limiter.take('c', T0);
    expect(limiter.take('a', T0)).toBe(0);
  });
});

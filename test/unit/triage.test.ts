import { describe, expect, it } from 'vitest';
import { CALL_TYPES, findCallType } from '../../src/domain/call-types';
import { neededKinds, recommendUnits, triageOrder } from '../../src/domain/triage';
import { SYSTEM, T0, addIncident, emptyBoard } from './helpers';

describe('call types', () => {
  it('every call type has a priority and a non-empty response plan', () => {
    for (const type of CALL_TYPES) {
      expect([1, 2, 3]).toContain(type.priority);
      expect(type.response.length).toBeGreaterThan(0);
      expect(type.sceneMinutes).toBeGreaterThan(0);
    }
  });

  it('looks up codes case-insensitively and rejects unknown codes', () => {
    expect(findCallType('cardiac')?.label).toBe('Cardiac arrest');
    expect(findCallType(' Fall ')?.code).toBe('FALL');
    expect(findCallType('ALIENS')).toBeUndefined();
  });
});

describe('neededKinds', () => {
  it('subtracts assigned units from the response plan by kind', () => {
    const board = emptyBoard();
    const id = addIncident(board, 'CRASH_INJURY', '450 Cedar St');
    expect(neededKinds(board.incident(id), board.state.units)).toEqual(['medic', 'engine', 'patrol']);

    board.apply({ type: 'assign_unit', incidentId: id, unitId: 'E21' }, SYSTEM, T0);
    expect(neededKinds(board.incident(id), board.state.units)).toEqual(['medic', 'patrol']);
  });

  it('does not let an extra unit of the wrong kind fill a slot', () => {
    const board = emptyBoard();
    const id = addIncident(board, 'FALL', '450 Cedar St');
    board.apply({ type: 'assign_unit', incidentId: id, unitId: 'P12' }, SYSTEM, T0);
    expect(neededKinds(board.incident(id), board.state.units)).toEqual(['medic']);
  });
});

describe('recommendUnits', () => {
  it('recommends the closest available unit of each needed kind', () => {
    const board = emptyBoard();
    // 300 Cedar St is (2, 3): Station 1 at (3, 3) is 1 km away.
    const id = addIncident(board, 'CARDIAC', '300 Cedar St');
    const result = recommendUnits(board.state, id);

    expect(result.needed).toEqual(['medic', 'engine']);
    expect(result.recommendations.map((r) => r.unitId)).toEqual(['M4', 'E21']);
    expect(result.recommendations[0]).toMatchObject({
      distanceKm: 1,
      etaMinutes: 1.5,
      reason: 'closest available medic',
    });
    expect(result.gaps).toEqual([]);
  });

  it('skips units that are not available and never recommends one unit twice', () => {
    const board = emptyBoard();
    const fire = addIncident(board, 'STRUCTURE_FIRE', '300 Cedar St');
    board.apply({ type: 'set_unit_status', unitId: 'E21', status: 'OOS' }, SYSTEM, T0);

    const ids = recommendUnits(board.state, fire).recommendations.map((r) => r.unitId);
    expect(ids).not.toContain('E21');
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(['E22', 'E23', 'L4']);
  });

  it('reports a gap when no unit of a needed kind is free', () => {
    const board = emptyBoard();
    const id = addIncident(board, 'SMOKE', '300 Cedar St');
    board.apply({ type: 'set_unit_status', unitId: 'L4', status: 'OOS' }, SYSTEM, T0);

    const result = recommendUnits(board.state, id);
    expect(result.gaps).toEqual(['ladder']);
    expect(result.recommendations.map((r) => r.kind)).toEqual(['engine']);
  });

  it('recommends nothing for a closed incident', () => {
    const board = emptyBoard();
    const id = addIncident(board, 'NOISE', '300 Cedar St');
    board.apply({ type: 'close_incident', incidentId: id }, SYSTEM, T0);
    expect(recommendUnits(board.state, id)).toMatchObject({ needed: [], recommendations: [], gaps: [] });
  });

  it('throws for an unknown incident', () => {
    expect(() => recommendUnits(emptyBoard().state, 'INC-9999')).toThrow(/No incident/);
  });
});

describe('triageOrder', () => {
  it('orders open incidents by priority, then unfilled slots, then age', () => {
    const board = emptyBoard();
    const noise = addIncident(board, 'NOISE', '100 Alder St', T0);
    const fall = addIncident(board, 'FALL', '100 Alder St', T0 + 1);
    const crash = addIncident(board, 'CRASH_INJURY', '100 Alder St', T0 + 2);
    const cardiacOld = addIncident(board, 'CARDIAC', '100 Alder St', T0 + 3);
    const cardiacNew = addIncident(board, 'CARDIAC', '100 Alder St', T0 + 4);
    board.apply({ type: 'assign_unit', incidentId: cardiacOld, unitId: 'M4' }, SYSTEM, T0 + 5);

    // Both cardiacs are P1; the newer one has two open slots, the older one only one.
    expect(triageOrder(board.state).map((i) => i.id)).toEqual([cardiacNew, cardiacOld, crash, fall, noise]);
  });

  it('leaves closed incidents out', () => {
    const board = emptyBoard();
    const id = addIncident(board, 'NOISE', '100 Alder St');
    board.apply({ type: 'close_incident', incidentId: id }, SYSTEM, T0);
    expect(triageOrder(board.state)).toEqual([]);
  });
});

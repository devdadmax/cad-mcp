import { describe, expect, it } from 'vitest';
import { CommandError, describeCommand, editCommand, validateCommand } from '../../src/domain/commands';
import { commandSchema } from '../../src/domain/schema';
import type { UnitStatus } from '../../src/domain/types';
import { SYSTEM, T0, addIncident, emptyBoard } from './helpers';

describe('validateCommand', () => {
  it('rejects unknown call types and off-grid addresses', () => {
    const { state } = emptyBoard();
    expect(validateCommand(state, { type: 'create_incident', callType: 'ALIENS', address: '100 Alder St' })).toMatch(
      /Unknown call type/,
    );
    expect(validateCommand(state, { type: 'create_incident', callType: 'FALL', address: '1 Main St' })).toMatch(
      /not on the town grid/,
    );
    expect(validateCommand(state, { type: 'create_incident', callType: 'fall', address: '100 Alder St' })).toBeNull();
  });

  it('only assigns available units to open incidents', () => {
    const board = emptyBoard();
    const id = addIncident(board, 'FALL', '100 Alder St');
    expect(validateCommand(board.state, { type: 'assign_unit', incidentId: 'INC-9999', unitId: 'M4' })).toMatch(
      /does not exist/,
    );
    expect(validateCommand(board.state, { type: 'assign_unit', incidentId: id, unitId: 'X1' })).toMatch(
      /Unit X1 does not exist/,
    );
    board.apply({ type: 'assign_unit', incidentId: id, unitId: 'M4' }, SYSTEM, T0);
    expect(validateCommand(board.state, { type: 'assign_unit', incidentId: id, unitId: 'M4' })).toMatch(
      /not available \(status ENR\)/,
    );
  });

  it('refuses a no-op priority change and empty notes', () => {
    const board = emptyBoard();
    const id = addIncident(board, 'FALL', '100 Alder St');
    expect(validateCommand(board.state, { type: 'change_priority', incidentId: id, priority: 2 })).toMatch(
      /already P2/,
    );
    expect(validateCommand(board.state, { type: 'add_narrative', incidentId: id, text: '   ' })).toMatch(/empty/);
  });

  it('will not close an incident that still has units', () => {
    const board = emptyBoard();
    const id = addIncident(board, 'FALL', '100 Alder St');
    board.apply({ type: 'assign_unit', incidentId: id, unitId: 'M4' }, SYSTEM, T0);
    expect(validateCommand(board.state, { type: 'close_incident', incidentId: id })).toMatch(/still has units/);
  });

  it.each<[UnitStatus, UnitStatus, boolean]>([
    ['AVL', 'OOS', true],
    ['OOS', 'AVL', true],
    ['AVL', 'ENR', false],
    ['AVL', 'ONS', false],
    ['OOS', 'ENR', false],
  ])('unit status %s to %s allowed: %s', (from, to, allowed) => {
    const board = emptyBoard();
    if (from === 'OOS') board.apply({ type: 'set_unit_status', unitId: 'M4', status: 'OOS' }, SYSTEM, T0);
    const problem = validateCommand(board.state, { type: 'set_unit_status', unitId: 'M4', status: to });
    expect(problem === null).toBe(allowed);
  });

  it('lets an en route unit arrive or clear, and an on-scene unit clear', () => {
    const board = emptyBoard();
    const id = addIncident(board, 'FALL', '100 Alder St');
    board.apply({ type: 'assign_unit', incidentId: id, unitId: 'M4' }, SYSTEM, T0);
    expect(validateCommand(board.state, { type: 'set_unit_status', unitId: 'M4', status: 'ONS' })).toBeNull();
    expect(validateCommand(board.state, { type: 'set_unit_status', unitId: 'M4', status: 'AVL' })).toBeNull();
    expect(validateCommand(board.state, { type: 'set_unit_status', unitId: 'M4', status: 'OOS' })).toMatch(
      /cannot go from ENR to OOS/,
    );
  });
});

describe('size limits', () => {
  it('refuses new incidents once the board is at its open-incident cap', () => {
    const board = emptyBoard({ maxOpenIncidents: 2 });
    addIncident(board, 'FALL', '300 Cedar St');
    addIncident(board, 'FALL', '400 Cedar St');
    expect(
      validateCommand(board.state, { type: 'create_incident', callType: 'FALL', address: '500 Cedar St' }),
    ).toMatch(/2 open incidents/);
  });

  it('refuses agent notes once a narrative is full', () => {
    const board = emptyBoard({ maxNarrativeEntries: 3 });
    const id = addIncident(board, 'FALL', '300 Cedar St');
    const note = { type: 'add_narrative', incidentId: id, text: 'Caller called back.' } as const;
    board.apply(note, SYSTEM, T0);
    expect(validateCommand(board.state, note)).toBeNull();
    board.apply(note, SYSTEM, T0);
    expect(validateCommand(board.state, note)).toMatch(/3 narrative entries/);
  });
});

describe('editCommand', () => {
  it('changes whitelisted fields only', () => {
    const command = { type: 'assign_unit' as const, incidentId: 'INC-0001', unitId: 'M4' };
    expect(editCommand(command, { unitId: 'M7' })).toEqual({ ...command, unitId: 'M7' });
    expect(() => editCommand(command, { incidentId: 'INC-0002' })).toThrow(CommandError);
    expect(() => editCommand(command, { type: 'close_incident' })).toThrow(/cannot be edited/);
  });

  it('ignores undefined values', () => {
    const command = { type: 'change_priority' as const, incidentId: 'INC-0001', priority: 1 as const };
    expect(editCommand(command, { priority: undefined })).toEqual(command);
  });
});

describe('commandSchema', () => {
  it('normalises ids to upper case', () => {
    expect(commandSchema.parse({ type: 'assign_unit', incidentId: 'inc-0001', unitId: 'm4' })).toEqual({
      type: 'assign_unit',
      incidentId: 'INC-0001',
      unitId: 'M4',
    });
  });

  it('rejects bad priorities, statuses and unknown command types', () => {
    expect(commandSchema.safeParse({ type: 'change_priority', incidentId: 'INC-1', priority: 0 }).success).toBe(false);
    expect(commandSchema.safeParse({ type: 'set_unit_status', unitId: 'M4', status: 'GONE' }).success).toBe(false);
    expect(commandSchema.safeParse({ type: 'delete_board' }).success).toBe(false);
  });
});

describe('describeCommand', () => {
  it('reads like a dispatcher would say it', () => {
    expect(describeCommand({ type: 'assign_unit', incidentId: 'INC-0001', unitId: 'm4' })).toBe('send M4 to INC-0001');
    expect(describeCommand({ type: 'create_incident', callType: 'FALL', address: '100 Alder St' })).toBe(
      'create fall, conscious at 100 Alder St',
    );
    expect(describeCommand({ type: 'close_incident', incidentId: 'INC-0001', disposition: 'Unfounded' })).toBe(
      'close INC-0001 (Unfounded)',
    );
  });
});

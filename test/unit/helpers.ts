import { Board } from '../../src/domain/board';
import type { Actor, Command } from '../../src/domain/types';

export const T0 = Date.UTC(2026, 0, 1, 8, 0, 0);
export const SYSTEM: Actor = { kind: 'system', name: 'test' };
export const AGENT = { agent: 'test-agent', reason: 'closest unit by distance' };

export function emptyBoard(settings: Parameters<typeof Board.create>[0]['settings'] = {}): Board {
  return Board.create({ seed: 42, now: T0, initialCalls: 0, settings });
}

/** Creates an incident through the normal command path and returns its id. */
export function addIncident(board: Board, callType: string, address: string, now = T0): string {
  const command: Command = { type: 'create_incident', callType, address };
  board.apply(command, SYSTEM, now);
  return board.state.incidents.at(-1)!.id;
}

/** Units and incidents only, for asserting that something did not change the board. */
export function operationalState(board: Board): string {
  return JSON.stringify({ units: board.state.units, incidents: board.state.incidents });
}

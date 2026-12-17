import { findCallType } from './call-types';
import { geocode } from './geo';
import type { BoardState, Command, Incident, Unit } from './types';

export class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandError';
  }
}

export const MAX_NARRATIVE_LENGTH = 1000;

function openIncident(state: BoardState, id: string): Incident | string {
  const incident = state.incidents.find((i) => i.id === id.toUpperCase());
  if (!incident) return `Incident ${id} does not exist.`;
  if (incident.status !== 'open') return `Incident ${id} is closed.`;
  return incident;
}

function unit(state: BoardState, id: string): Unit | string {
  return state.units.find((u) => u.id === id.toUpperCase()) ?? `Unit ${id} does not exist.`;
}

/**
 * Checks a command against the current board. Returns a human-readable problem,
 * or null if the command could be applied right now. The same check runs when a
 * proposal is filed, while it waits, and again at the moment of approval.
 */
export function validateCommand(state: BoardState, command: Command): string | null {
  switch (command.type) {
    case 'create_incident': {
      if (!findCallType(command.callType)) return `Unknown call type ${command.callType}. Use list_call_types.`;
      if (!geocode(command.address)) {
        return `Address "${command.address}" is not on the town grid. Use "<number> <Street> St" (Alder..Linden) or "<number> <1st..12th> Ave".`;
      }
      const open = state.incidents.filter((i) => i.status === 'open').length;
      if (open >= state.settings.maxOpenIncidents) {
        return `The board already has ${open} open incidents, the most it holds. Close some first.`;
      }
      return null;
    }
    case 'assign_unit': {
      const incident = openIncident(state, command.incidentId);
      if (typeof incident === 'string') return incident;
      const u = unit(state, command.unitId);
      if (typeof u === 'string') return u;
      if (u.status !== 'AVL') return `Unit ${u.id} is not available (status ${u.status}).`;
      return null;
    }
    case 'change_priority': {
      const incident = openIncident(state, command.incidentId);
      if (typeof incident === 'string') return incident;
      if (incident.priority === command.priority) return `Incident ${incident.id} is already P${command.priority}.`;
      return null;
    }
    case 'add_narrative': {
      const incident = openIncident(state, command.incidentId);
      if (typeof incident === 'string') return incident;
      const text = command.text.trim();
      if (!text) return 'Narrative text is empty.';
      if (text.length > MAX_NARRATIVE_LENGTH) return `Narrative text is over ${MAX_NARRATIVE_LENGTH} characters.`;
      if (incident.narrative.length >= state.settings.maxNarrativeEntries) {
        return `Incident ${incident.id} already has ${incident.narrative.length} narrative entries, the most it holds.`;
      }
      return null;
    }
    case 'set_unit_status': {
      const u = unit(state, command.unitId);
      if (typeof u === 'string') return u;
      return transitionProblem(u, command.status);
    }
    case 'close_incident': {
      const incident = openIncident(state, command.incidentId);
      if (typeof incident === 'string') return incident;
      if (incident.units.length > 0) {
        return `Incident ${incident.id} still has units assigned (${incident.units.join(', ')}). Clear them first.`;
      }
      return null;
    }
  }
}

/**
 * Status changes a unit can make on its own. Going en route only happens through
 * assign_unit, because a unit cannot be en route to nothing.
 */
function transitionProblem(u: Unit, to: Unit['status']): string | null {
  if (u.status === to) return `Unit ${u.id} is already ${to}.`;
  const allowed: Record<Unit['status'], Unit['status'][]> = {
    AVL: ['OOS'],
    OOS: ['AVL'],
    ENR: ['ONS', 'AVL'],
    ONS: ['AVL'],
  };
  if (!allowed[u.status].includes(to)) {
    const hint = to === 'ENR' ? ' Use assign_unit to send a unit to an incident.' : '';
    return `Unit ${u.id} cannot go from ${u.status} to ${to}.${hint}`;
  }
  return null;
}

export function describeCommand(command: Command): string {
  switch (command.type) {
    case 'create_incident':
      return `create ${findCallType(command.callType)?.label.toLowerCase() ?? command.callType} at ${command.address}`;
    case 'assign_unit':
      return `send ${command.unitId.toUpperCase()} to ${command.incidentId}`;
    case 'change_priority':
      return `make ${command.incidentId} P${command.priority}`;
    case 'add_narrative':
      return `add a note to ${command.incidentId}`;
    case 'set_unit_status':
      return `set ${command.unitId.toUpperCase()} ${command.status}`;
    case 'close_incident':
      return `close ${command.incidentId}${command.disposition ? ` (${command.disposition})` : ''}`;
  }
}

/** Fields a dispatcher may change before approving, per command type. */
export const EDITABLE_FIELDS: { [K in Command['type']]: readonly (keyof Extract<Command, { type: K }>)[] } = {
  create_incident: ['callType', 'address', 'description', 'priority'],
  assign_unit: ['unitId'],
  change_priority: ['priority'],
  add_narrative: ['text'],
  set_unit_status: ['status'],
  close_incident: ['disposition'],
};

/**
 * Applies a dispatcher's edits to a filed command. Only whitelisted fields can
 * change, so an edit can never retarget a proposal at a different incident or
 * turn it into a different kind of action.
 */
export function editCommand(command: Command, edits: Record<string, unknown>): Command {
  const allowed = EDITABLE_FIELDS[command.type] as readonly string[];
  const next: Record<string, unknown> = { ...command };
  for (const [key, value] of Object.entries(edits)) {
    if (value === undefined) continue;
    if (!allowed.includes(key)) throw new CommandError(`Field "${key}" cannot be edited on ${command.type}.`);
    next[key] = value;
  }
  return next as Command;
}

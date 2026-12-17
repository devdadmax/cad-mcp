/**
 * Domain model for one simulated dispatch board.
 *
 * Everything here is plain data so a board can be serialized into Durable Object
 * storage, sent over a WebSocket, and returned from MCP tools without mapping.
 * Times are epoch milliseconds. Distances are kilometres on a flat town grid.
 */

export type UnitKind = 'medic' | 'engine' | 'ladder' | 'patrol';

/** AVL available, ENR en route, ONS on scene, OOS out of service. */
export type UnitStatus = 'AVL' | 'ENR' | 'ONS' | 'OOS';

export type Priority = 1 | 2 | 3;

export interface Point {
  x: number;
  y: number;
}

export interface Unit {
  id: string;
  kind: UnitKind;
  status: UnitStatus;
  station: string;
  /** Where the unit returns when it clears a call. */
  home: Point;
  position: Point;
  incidentId: string | null;
  statusSince: number;
}

export interface NarrativeEntry {
  at: number;
  author: string;
  text: string;
}

export type IncidentStatus = 'open' | 'closed';

export interface Incident {
  id: string;
  callType: string;
  priority: Priority;
  description: string;
  address: string;
  location: Point;
  status: IncidentStatus;
  /** Units currently committed to the incident. */
  units: string[];
  /** Every unit that has ever been assigned, in order. */
  unitHistory: string[];
  narrative: NarrativeEntry[];
  createdAt: number;
  closedAt: number | null;
  disposition: string | null;
}

/**
 * A command is the only way board state changes. Agents never apply commands;
 * they file proposals that wrap one. Dispatchers approve proposals, and the
 * simulation (field units, scenario generator) applies commands as the system.
 */
export type Command =
  | {
      type: 'create_incident';
      callType: string;
      address: string;
      description?: string | undefined;
      priority?: Priority | undefined;
    }
  | { type: 'assign_unit'; incidentId: string; unitId: string }
  | { type: 'change_priority'; incidentId: string; priority: Priority }
  | { type: 'add_narrative'; incidentId: string; text: string }
  | { type: 'set_unit_status'; unitId: string; status: UnitStatus }
  | { type: 'close_incident'; incidentId: string; disposition?: string | undefined };

export type CommandType = Command['type'];

export type ProposalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'stale';

export interface Proposal {
  id: string;
  /** The command as the agent filed it. Never modified. */
  command: Command;
  /** The command that was applied, if the dispatcher edited it before approving. */
  appliedCommand: Command | null;
  agent: string;
  reason: string;
  status: ProposalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  decidedBy: string | null;
  /** Denial reason, or the explanation for expired/stale. Returned to the agent. */
  note: string | null;
}

export type ActorKind = 'agent' | 'dispatcher' | 'system';

export interface Actor {
  kind: ActorKind;
  name: string;
}

export type AuditAction =
  | 'proposal.filed'
  | 'proposal.rejected'
  | 'proposal.approved'
  | 'proposal.denied'
  | 'proposal.expired'
  | 'proposal.stale'
  | 'board.changed'
  | 'scenario.started'
  | 'scenario.stopped'
  | 'scenario.paused'
  | 'board.reset';

export interface AuditEntry {
  seq: number;
  at: number;
  actor: Actor;
  action: AuditAction;
  summary: string;
  proposalId: string | null;
  /** The agent's stated reason, or the dispatcher's note. */
  reason: string | null;
  command: Command | null;
}

export interface BoardSettings {
  proposalTtlMs: number;
  maxPending: number;
  maxPendingPerAgent: number;
  /** Real milliseconds per simulated minute. Drives travel and on-scene times. */
  msPerSimMinute: number;
  /** Mean real milliseconds between generated calls while the scenario runs. */
  scenarioIntervalMs: number;
  /** The generator holds off while this many incidents have no units. */
  maxUnstaffedIncidents: number;
  /** New incidents are refused while this many are open. */
  maxOpenIncidents: number;
  /** Agent notes are refused once an incident's narrative has this many entries. */
  maxNarrativeEntries: number;
}

/**
 * Why the scenario generator stopped on its own: nobody had the dispatcher view
 * open, or nobody had done anything for a while. A board that nobody watches
 * should not keep generating calls (and waking its Durable Object) forever.
 */
export type ScenarioPause = 'no-dispatcher' | 'idle';

export interface ScenarioState {
  running: boolean;
  nextCallAt: number | null;
  rngState: number;
  /** Set when the generator paused itself; null when it is running or was stopped by hand. */
  pausedFor: ScenarioPause | null;
}

export interface BoardState {
  /** Increments on every persisted change; lets clients discard out-of-order updates. */
  version: number;
  createdAt: number;
  seed: number;
  counters: { incident: number; proposal: number; audit: number };
  units: Unit[];
  incidents: Incident[];
  proposals: Proposal[];
  scenario: ScenarioState;
  settings: BoardSettings;
}

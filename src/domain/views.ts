import { findCallType } from './call-types';
import { describeCommand } from './commands';
import { neededKinds, triageOrder } from './triage';
import type { BoardState, Incident, Proposal, Unit, UnitStatus } from './types';

/**
 * Read-side projections. MCP tools return these rather than raw state so the
 * agent sees what a dispatcher sees: labels, open slots and ages, not internals.
 */

export interface IncidentSummary {
  id: string;
  priority: string;
  callType: string;
  callTypeLabel: string;
  address: string;
  status: Incident['status'];
  units: string[];
  needs: string[];
  ageSeconds: number;
  pendingProposals: string[];
}

export function incidentSummary(state: BoardState, incident: Incident, now: number): IncidentSummary {
  return {
    id: incident.id,
    priority: `P${incident.priority}`,
    callType: incident.callType,
    callTypeLabel: findCallType(incident.callType)?.label ?? incident.callType,
    address: incident.address,
    status: incident.status,
    units: incident.units.map((id) => `${id} ${state.units.find((u) => u.id === id)?.status ?? '?'}`),
    needs: incident.status === 'open' ? neededKinds(incident, state.units) : [],
    ageSeconds: Math.max(0, Math.round((now - incident.createdAt) / 1000)),
    pendingProposals: state.proposals
      .filter((p) => p.status === 'pending' && 'incidentId' in p.command && p.command.incidentId === incident.id)
      .map((p) => p.id),
  };
}

export function listIncidents(
  state: BoardState,
  now: number,
  filter: 'open' | 'closed' | 'all' = 'open',
): IncidentSummary[] {
  const ordered =
    filter === 'open'
      ? triageOrder(state)
      : state.incidents
          .filter((i) => filter === 'all' || i.status === filter)
          .sort((a, b) => b.createdAt - a.createdAt);
  return ordered.map((i) => incidentSummary(state, i, now));
}

export interface UnitSummary {
  id: string;
  kind: Unit['kind'];
  status: UnitStatus;
  station: string;
  incidentId: string | null;
  position: { x: number; y: number };
  statusForSeconds: number;
}

export function unitSummary(unit: Unit, now: number): UnitSummary {
  return {
    id: unit.id,
    kind: unit.kind,
    status: unit.status,
    station: unit.station,
    incidentId: unit.incidentId,
    position: { x: Math.round(unit.position.x * 10) / 10, y: Math.round(unit.position.y * 10) / 10 },
    statusForSeconds: Math.max(0, Math.round((now - unit.statusSince) / 1000)),
  };
}

export interface ProposalView extends Proposal {
  summary: string;
}

export function proposalView(proposal: Proposal): ProposalView {
  return { ...proposal, summary: describeCommand(proposal.appliedCommand ?? proposal.command) };
}

export function boardSummary(state: BoardState, now: number) {
  const byStatus = (s: UnitStatus) => state.units.filter((u) => u.status === s).map((u) => u.id);
  const open = state.incidents.filter((i) => i.status === 'open');
  return {
    version: state.version,
    openIncidents: open.length,
    unstaffedIncidents: open.filter((i) => i.units.length === 0).length,
    units: { AVL: byStatus('AVL'), ENR: byStatus('ENR'), ONS: byStatus('ONS'), OOS: byStatus('OOS') },
    pendingProposals: state.proposals.filter((p) => p.status === 'pending').length,
    scenarioRunning: state.scenario.running,
    worklist: triageOrder(state)
      .slice(0, 5)
      .map((i) => incidentSummary(state, i, now)),
  };
}

import { findCallType } from './call-types';
import { distanceKm, travelMinutes } from './geo';
import type { BoardState, Incident, Priority, Unit, UnitKind } from './types';

export interface Recommendation {
  unitId: string;
  kind: UnitKind;
  distanceKm: number;
  etaMinutes: number;
  reason: string;
}

export interface RecommendationResult {
  incidentId: string;
  /** Unit kinds the response plan still needs after counting units already assigned. */
  needed: UnitKind[];
  recommendations: Recommendation[];
  /** Kinds the plan needs but no available unit can fill. */
  gaps: UnitKind[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Kinds still missing from an incident's response plan. Units already assigned
 * fill slots of their own kind first, so a crash with a medic on it still needs
 * an engine and a patrol unit.
 */
export function neededKinds(incident: Incident, units: readonly Unit[]): UnitKind[] {
  const plan = findCallType(incident.callType)?.response ?? [];
  const remaining = [...plan];
  for (const id of incident.units) {
    const unit = units.find((u) => u.id === id);
    if (!unit) continue;
    const slot = remaining.indexOf(unit.kind);
    if (slot !== -1) remaining.splice(slot, 1);
  }
  return remaining;
}

/**
 * Closest-available-unit recommendation for each open slot in the response plan.
 * Straight-line distance on the grid is a stand-in for drive time; a real CAD
 * would use a road network and live AVL positions.
 */
export function recommendUnits(state: BoardState, incidentId: string): RecommendationResult {
  const incident = state.incidents.find((i) => i.id === incidentId);
  if (!incident) throw new Error(`No incident ${incidentId}`);
  const needed = incident.status === 'open' ? neededKinds(incident, state.units) : [];

  const taken = new Set<string>();
  const recommendations: Recommendation[] = [];
  const gaps: UnitKind[] = [];

  for (const kind of needed) {
    const candidate = state.units
      .filter((u) => u.kind === kind && u.status === 'AVL' && !taken.has(u.id))
      .map((u) => ({ unit: u, distance: distanceKm(u.position, incident.location) }))
      .sort((a, b) => a.distance - b.distance || a.unit.id.localeCompare(b.unit.id))[0];
    if (!candidate) {
      gaps.push(kind);
      continue;
    }
    taken.add(candidate.unit.id);
    recommendations.push({
      unitId: candidate.unit.id,
      kind,
      distanceKm: round1(candidate.distance),
      etaMinutes: round1(travelMinutes(candidate.unit.position, incident.location)),
      reason: `closest available ${kind}`,
    });
  }

  return { incidentId, needed, recommendations, gaps };
}

/**
 * Order in which open incidents should be worked: priority first, then the
 * incidents with the most unfilled response slots, then oldest first.
 */
export function triageOrder(state: BoardState): Incident[] {
  const open = state.incidents.filter((i) => i.status === 'open');
  const unfilled = new Map(open.map((i) => [i.id, neededKinds(i, state.units).length]));
  return [...open].sort(
    (a, b) =>
      a.priority - b.priority || (unfilled.get(b.id) ?? 0) - (unfilled.get(a.id) ?? 0) || a.createdAt - b.createdAt,
  );
}

export function isPriority(value: unknown): value is Priority {
  return value === 1 || value === 2 || value === 3;
}

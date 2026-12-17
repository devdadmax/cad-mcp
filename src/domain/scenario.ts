import { CALL_TYPES } from './call-types';
import { GRID_SIZE_KM, formatAddress } from './geo';
import type { Rng } from './rng';
import type { BoardSettings, Command, Point, Unit, UnitKind } from './types';

interface UnitSeed {
  id: string;
  kind: UnitKind;
  station: string;
  home: Point;
}

/** The fleet every new board starts with: three fire stations and three patrol beats. */
export const FLEET: readonly UnitSeed[] = [
  { id: 'E21', kind: 'engine', station: 'Station 1', home: { x: 3, y: 3 } },
  { id: 'M4', kind: 'medic', station: 'Station 1', home: { x: 3, y: 3 } },
  { id: 'E22', kind: 'engine', station: 'Station 2', home: { x: 9, y: 4 } },
  { id: 'L4', kind: 'ladder', station: 'Station 2', home: { x: 9, y: 4 } },
  { id: 'M7', kind: 'medic', station: 'Station 2', home: { x: 9, y: 4 } },
  { id: 'E23', kind: 'engine', station: 'Station 3', home: { x: 6, y: 9 } },
  { id: 'M9', kind: 'medic', station: 'Station 3', home: { x: 6, y: 9 } },
  { id: 'P12', kind: 'patrol', station: 'West beat', home: { x: 2, y: 8 } },
  { id: 'P15', kind: 'patrol', station: 'East beat', home: { x: 9, y: 9 } },
  { id: 'P18', kind: 'patrol', station: 'South beat', home: { x: 6, y: 2 } },
];

export function seedUnits(now: number): Unit[] {
  return FLEET.map((u) => ({
    ...u,
    home: { ...u.home },
    position: { ...u.home },
    status: 'AVL',
    incidentId: null,
    statusSince: now,
  }));
}

export const DEFAULT_SETTINGS: BoardSettings = {
  proposalTtlMs: 5 * 60_000,
  maxPending: 25,
  maxPendingPerAgent: 10,
  msPerSimMinute: 4_000,
  scenarioIntervalMs: 45_000,
  maxUnstaffedIncidents: 6,
  maxOpenIncidents: 40,
  maxNarrativeEntries: 100,
};

/** Relative call frequency. Low-acuity calls dominate, as they do on a real floor. */
const CALL_WEIGHTS: Record<string, number> = {
  CARDIAC: 2,
  BREATHING: 3,
  STRUCTURE_FIRE: 1,
  SMOKE: 2,
  CRASH_INJURY: 3,
  FALL: 4,
  COMMERCIAL_ALARM: 3,
  WELFARE_CHECK: 4,
  TRAFFIC_HAZARD: 3,
  NOISE: 3,
  BURGLAR_ALARM: 3,
};

const DETAILS: Record<string, readonly string[]> = {
  CARDIAC: ['Caller reports male not breathing, CPR in progress.', 'Female collapsed at work, unresponsive.'],
  BREATHING: ['Elderly female, short of breath, history of COPD.', 'Child with asthma attack, inhaler not helping.'],
  STRUCTURE_FIRE: ['Smoke and flames from second floor window.', 'Neighbour reports fire in detached garage.'],
  SMOKE: ['Odour of smoke on third floor, no flames seen.', 'Light smoke in hallway, source unknown.'],
  CRASH_INJURY: ['Two vehicles, one driver complaining of neck pain.', 'Car versus pole, airbag deployed.'],
  FALL: ['Elderly male fell in kitchen, conscious, hip pain.', 'Female fell down three stairs, alert.'],
  COMMERCIAL_ALARM: [
    'Alarm company reports general fire alarm, no keyholder.',
    'Pull station activation, building evacuating.',
  ],
  WELFARE_CHECK: [
    'Daughter unable to reach mother since yesterday.',
    'Neighbour has not seen resident in several days.',
  ],
  TRAFFIC_HAZARD: ['Mattress in the eastbound lane.', 'Traffic light out at intersection.'],
  NOISE: ['Loud music from apartment, ongoing for two hours.', 'Construction noise after hours.'],
  BURGLAR_ALARM: ['Rear door alarm, homeowner out of town.', 'Motion alarm, alarm company unable to reach owner.'],
};

/** A random point on the grid, snapped to a street or avenue so it has an address. */
export function randomStreetPoint(rng: Rng): Point {
  const along = rng.int(2, GRID_SIZE_KM * 10 - 2) / 10;
  if (rng.next() < 0.5) return { x: rng.int(0, 11), y: along };
  return { x: along, y: rng.int(1, 12) };
}

/** Produces the next simulated 911 call as a create_incident command. */
export function generateCall(rng: Rng): Extract<Command, { type: 'create_incident' }> {
  const callType = rng.weighted(CALL_TYPES.map((t) => [t.code, CALL_WEIGHTS[t.code] ?? 1] as const));
  const address = formatAddress(randomStreetPoint(rng));
  const description = rng.pick(DETAILS[callType] ?? ['Caller requests assistance.']);
  return { type: 'create_incident', callType, address, description };
}

/** Next call time: the mean interval, jittered by plus or minus half. */
export function nextCallDelay(rng: Rng, meanMs: number): number {
  return Math.round(meanMs * (0.5 + rng.next()));
}

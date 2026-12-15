import type { Priority, UnitKind } from './types';

/**
 * The response plan for each call type: default priority, the units a full
 * response needs, and how long units typically spend on scene (simulated minutes).
 *
 * These are generic, made-up plans for a simulation. They are not taken from
 * any agency's run cards or from proprietary call-taking protocols.
 */
export interface CallType {
  code: string;
  label: string;
  priority: Priority;
  response: UnitKind[];
  sceneMinutes: number;
}

export const CALL_TYPES: readonly CallType[] = [
  { code: 'CARDIAC', label: 'Cardiac arrest', priority: 1, response: ['medic', 'engine'], sceneMinutes: 25 },
  { code: 'BREATHING', label: 'Difficulty breathing', priority: 1, response: ['medic', 'engine'], sceneMinutes: 20 },
  {
    code: 'STRUCTURE_FIRE',
    label: 'Structure fire',
    priority: 1,
    response: ['engine', 'engine', 'ladder'],
    sceneMinutes: 45,
  },
  { code: 'SMOKE', label: 'Smoke in building', priority: 1, response: ['engine', 'ladder'], sceneMinutes: 20 },
  {
    code: 'CRASH_INJURY',
    label: 'Crash with injury',
    priority: 2,
    response: ['medic', 'engine', 'patrol'],
    sceneMinutes: 30,
  },
  { code: 'FALL', label: 'Fall, conscious', priority: 2, response: ['medic'], sceneMinutes: 20 },
  { code: 'COMMERCIAL_ALARM', label: 'Commercial fire alarm', priority: 2, response: ['engine'], sceneMinutes: 15 },
  { code: 'WELFARE_CHECK', label: 'Welfare check', priority: 3, response: ['patrol'], sceneMinutes: 15 },
  { code: 'TRAFFIC_HAZARD', label: 'Traffic hazard', priority: 3, response: ['patrol'], sceneMinutes: 10 },
  { code: 'NOISE', label: 'Noise complaint', priority: 3, response: ['patrol'], sceneMinutes: 10 },
  { code: 'BURGLAR_ALARM', label: 'Residential burglar alarm', priority: 3, response: ['patrol'], sceneMinutes: 12 },
];

const BY_CODE = new Map(CALL_TYPES.map((t) => [t.code, t]));

export function findCallType(code: string): CallType | undefined {
  return BY_CODE.get(code.trim().toUpperCase());
}

export function getCallType(code: string): CallType {
  const type = findCallType(code);
  if (!type) throw new Error(`Unknown call type: ${code}`);
  return type;
}

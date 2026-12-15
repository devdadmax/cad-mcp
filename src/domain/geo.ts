import type { Point } from './types';

/**
 * A fictional town on a 12 km x 12 km grid. North-south streets are named after
 * trees and sit one kilometre apart; east-west avenues are numbered. Block
 * numbers run 100 per kilometre, so "450 Cedar St" is 4.5 km north on Cedar.
 */
export const GRID_SIZE_KM = 12;

export const STREETS = [
  'Alder',
  'Birch',
  'Cedar',
  'Dogwood',
  'Elm',
  'Fir',
  'Gum',
  'Hazel',
  'Ironwood',
  'Juniper',
  'Kauri',
  'Linden',
] as const;

export const AVENUES = Array.from({ length: GRID_SIZE_KM }, (_, i) => ordinal(i + 1));

function ordinal(n: number): string {
  const suffix =
    n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th';
  return `${n}${suffix}`;
}

export const TOWN_CENTER: Point = { x: GRID_SIZE_KM / 2, y: GRID_SIZE_KM / 2 };

export function distanceKm(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Emergency response speed on town streets, including turnout. */
export const RESPONSE_SPEED_KMH = 40;

export function travelMinutes(from: Point, to: Point): number {
  return (distanceKm(from, to) / RESPONSE_SPEED_KMH) * 60;
}

export function formatAddress(point: Point): string {
  const streetIndex = Math.round(point.x);
  if (streetIndex >= 0 && streetIndex < STREETS.length && Math.abs(point.x - streetIndex) < 0.05) {
    return `${blockNumber(point.y)} ${STREETS[streetIndex]} St`;
  }
  const avenueIndex = Math.round(point.y) - 1;
  return `${blockNumber(point.x)} ${AVENUES[Math.max(0, Math.min(AVENUES.length - 1, avenueIndex))]} Ave`;
}

function blockNumber(km: number): number {
  return Math.max(100, Math.round(km * 10) * 10);
}

const ADDRESS_PATTERN = /^\s*(\d{1,5})\s+([a-z0-9]+)\s+(st|street|ave|avenue)\b/i;

/**
 * Resolves an address on the town grid. Returns null for anything that is not
 * a recognised "<number> <street> St|Ave" form, so callers can say so rather
 * than guess.
 */
export function geocode(address: string): Point | null {
  const match = ADDRESS_PATTERN.exec(address);
  if (!match) return null;
  const [, numberText, name, kind] = match as unknown as [string, string, string, string];
  const along = clamp(Number(numberText) / 100);
  if (kind.toLowerCase().startsWith('st')) {
    const x = STREETS.findIndex((s) => s.toLowerCase() === name.toLowerCase());
    return x === -1 ? null : { x, y: along };
  }
  const y = AVENUES.findIndex((a) => a.toLowerCase() === name.toLowerCase());
  return y === -1 ? null : { x: along, y: y + 1 };
}

function clamp(km: number): number {
  return Math.max(0, Math.min(GRID_SIZE_KM, km));
}

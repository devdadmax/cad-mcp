import { describe, expect, it } from 'vitest';
import { formatAddress, geocode, travelMinutes } from '../../src/domain/geo';
import { Rng } from '../../src/domain/rng';
import { randomStreetPoint } from '../../src/domain/scenario';

describe('geocode', () => {
  it('places streets by name and block number', () => {
    expect(geocode('450 Cedar St')).toEqual({ x: 2, y: 4.5 });
    expect(geocode('1200 linden street')).toEqual({ x: 11, y: 12 });
  });

  it('places avenues by number and block number', () => {
    expect(geocode('820 3rd Ave')).toEqual({ x: 8.2, y: 3 });
    expect(geocode('100 12th Avenue, apt 4')).toEqual({ x: 1, y: 12 });
  });

  it('clamps block numbers to the edge of town', () => {
    expect(geocode('9900 Alder St')).toEqual({ x: 0, y: 12 });
  });

  it('returns null for addresses that are not on the grid', () => {
    expect(geocode('450 Main St')).toBeNull();
    expect(geocode('820 13th Ave')).toBeNull();
    expect(geocode('Cedar St')).toBeNull();
    expect(geocode('')).toBeNull();
  });
});

describe('formatAddress', () => {
  it('round-trips every generated street point through geocode', () => {
    const rng = new Rng(7);
    for (let i = 0; i < 500; i++) {
      const point = randomStreetPoint(rng);
      const back = geocode(formatAddress(point));
      expect(back, formatAddress(point)).not.toBeNull();
      expect(back!.x).toBeCloseTo(point.x, 5);
      expect(back!.y).toBeCloseTo(point.y, 5);
    }
  });
});

describe('travelMinutes', () => {
  it('uses straight-line distance at response speed', () => {
    // 40 km/h: 10 km takes 15 minutes.
    expect(travelMinutes({ x: 0, y: 0 }, { x: 6, y: 8 })).toBeCloseTo(15);
    expect(travelMinutes({ x: 3, y: 3 }, { x: 3, y: 3 })).toBe(0);
  });
});

describe('Rng', () => {
  it('is deterministic for a seed', () => {
    const a = new Rng(123);
    const b = new Rng(123);
    const seqA = Array.from({ length: 5 }, () => a.next());
    const seqB = Array.from({ length: 5 }, () => b.next());
    expect(seqA).toEqual(seqB);
    for (const n of seqA) expect(n).toBeGreaterThanOrEqual(0);
    for (const n of seqA) expect(n).toBeLessThan(1);
  });

  it('respects integer bounds and weights', () => {
    const rng = new Rng(1);
    for (let i = 0; i < 200; i++) {
      const n = rng.int(2, 4);
      expect(n).toBeGreaterThanOrEqual(2);
      expect(n).toBeLessThanOrEqual(4);
    }
    expect(rng.weighted([['never', 0] as const, ['always', 1] as const])).toBe('always');
  });
});

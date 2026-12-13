import { autoPlace, isLongStay, isReservedSoon, isoToZoned, minutesUntil, zonedToIso, type PlanTable } from './floor-shared';

describe('floor helpers', () => {
  it('converts branch wall-clock time to an instant and back', () => {
    expect(zonedToIso('2026-12-13', '19:30', 'Asia/Karachi')).toBe('2026-12-13T14:30:00.000Z');
    expect(zonedToIso('2026-07-01', '19:30', 'Europe/London')).toBe('2026-07-01T18:30:00.000Z'); // summer time
    expect(zonedToIso('2026-12-13', '00:15', 'UTC')).toBe('2026-12-13T00:15:00.000Z');
    expect(isoToZoned('2026-12-13T14:30:00.000Z', 'Asia/Karachi')).toEqual({ date: '2026-12-13', time: '19:30' });
  });

  it('knows when a booking makes a free table "reserved"', () => {
    const now = Date.parse('2026-12-13T12:00:00Z');
    expect(minutesUntil('2026-12-13T12:45:00Z', now)).toBe(45);
    expect(isReservedSoon('2026-12-13T12:45:00Z', now)).toBe(true);
    expect(isReservedSoon('2026-12-13T14:00:00Z', now)).toBe(false); // two hours away
    expect(isReservedSoon('2026-12-13T11:40:00Z', now)).toBe(true); // 20 min late, still held
    expect(isReservedSoon('2026-12-13T11:00:00Z', now)).toBe(false); // an hour late
    expect(isReservedSoon(null, now)).toBe(false);
  });

  it('flags long stays against the usual dining time', () => {
    const now = Date.parse('2026-12-13T12:00:00Z');
    expect(isLongStay('2026-12-13T10:00:00Z', 60, now)).toBe(true);
    expect(isLongStay('2026-12-13T11:10:00Z', 60, now)).toBe(false);
    expect(isLongStay('2026-12-13T08:00:00Z', null, now)).toBe(false); // no history yet
  });

  it('lays out unplaced tables in a grid and keeps placed ones', () => {
    const t = (id: string, x: number | null = null, y: number | null = null): PlanTable => ({ id, label: id, seats: 4, shape: 'square', x, y, state: 'free' });
    const pos = autoPlace([t('a'), t('b'), t('c'), t('d', 10, 20)]);
    expect(pos.get('d')).toEqual({ x: 10, y: 20 });
    const placed = ['a', 'b', 'c'].map((id) => pos.get(id) ?? { x: -1, y: -1 });
    expect(new Set(placed.map((p) => `${p.x},${p.y}`)).size).toBe(3);
    for (const p of placed) {
      expect(p.x).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(100);
      expect(p.y).toBeGreaterThan(0);
      expect(p.y).toBeLessThan(100);
    }
  });
});

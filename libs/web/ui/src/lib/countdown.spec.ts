import { timeLeft } from './countdown';

describe('timeLeft', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  it.each([
    ['2026-12-24T12:00:00Z', 'in 7 days'], ['2026-12-19T12:00:00Z', 'in 2 days'], ['2026-12-18T12:00:00Z', 'in 24 hours'],
    ['2026-12-17T13:00:00Z', 'in an hour'], ['2026-12-17T12:12:00Z', 'in 12 minutes'], ['2026-12-17T12:00:30Z', 'in a minute'], ['2026-12-17T11:00:00Z', 'now'],
  ])('%s is %s', (at, text) => expect(timeLeft(at, now)).toBe(text));
});

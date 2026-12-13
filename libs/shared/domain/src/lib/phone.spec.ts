import { phoneHint, toE164 } from './phone';

describe('toE164', () => {
  it('accepts the ways people type numbers', () => {
    expect(toE164('+92 300 1234567', '92')).toBe('+923001234567');
    expect(toE164('0092-300-1234567', '92')).toBe('+923001234567');
    expect(toE164('0300 1234567', '92')).toBe('+923001234567');
    expect(toE164('300 1234567', '92')).toBe('+923001234567');
    expect(toE164('923001234567', '92')).toBe('+923001234567');
    expect(toE164('(020) 7946 0958', '44')).toBe('+442079460958');
    expect(toE164('+1 (415) 555-2671', '92')).toBe('+14155552671');
  });

  it('rejects things that cannot be a phone number', () => {
    expect(toE164('', '92')).toBeNull();
    expect(toE164('12345', '92')).toBeNull();
    expect(toE164('call me', '92')).toBeNull();
    expect(toE164('+0 300 1234567', '92')).toBeNull();
    expect(toE164('+92 300 1234567 8901 2345', '92')).toBeNull();
  });

  it('masks for display', () => {
    expect(phoneHint('+923001234567')).toBe('…4567');
  });
});

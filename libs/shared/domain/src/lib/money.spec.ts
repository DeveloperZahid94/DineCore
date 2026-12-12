import { describe, expect, it } from 'vitest';
import { formatMoney, fromMinor, toMinor } from './money';

describe('money', () => {
  it('parses decimal strings to minor units', () => {
    expect(toMinor('1250')).toBe(125000);
    expect(toMinor('1250.5')).toBe(125050);
    expect(toMinor('0.07')).toBe(7);
  });

  it('avoids floating point errors', () => {
    expect(fromMinor(toMinor('0.1') + toMinor('0.2'))).toBe('0.30');
  });

  it('rejects malformed input', () => {
    expect(() => toMinor('12.345')).toThrow();
    expect(() => toMinor('-5')).toThrow();
    expect(() => toMinor('abc')).toThrow();
    expect(() => fromMinor(1.5)).toThrow();
  });

  it('formats for display', () => {
    expect(formatMoney(125000, 'USD', 'en-US')).toBe('$1,250');
    expect(formatMoney(125050, 'USD', 'en-US')).toBe('$1,250.50');
  });
});

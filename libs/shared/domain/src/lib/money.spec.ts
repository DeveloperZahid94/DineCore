import { describe, expect, it } from 'vitest';
import { formatMoney, fromMinor, rateLabel, signedFromMinor, signedMinor, toMinor } from './money';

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

  it('handles signed amounts exactly', () => {
    expect(signedMinor('-12.5')).toBe(-1250);
    expect(signedMinor(' 7.05 ')).toBe(705);
    expect(signedMinor('')).toBe(0);
    expect(signedMinor(null)).toBe(0);
    expect(signedFromMinor(-1250)).toBe('-12.50');
    expect(signedFromMinor(705)).toBe('7.05');
  });

  it('trims rate labels', () => {
    expect(rateLabel('16.00')).toBe('16');
    expect(rateLabel('7.50')).toBe('7.5');
    expect(rateLabel('15')).toBe('15');
    expect(rateLabel('100')).toBe('100');
  });

  it('formats for display', () => {
    expect(formatMoney(125000, 'USD', 'en-US')).toBe('$1,250');
    expect(formatMoney(125050, 'USD', 'en-US')).toBe('$1,250.50');
  });
});

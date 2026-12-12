import { resolveApiUrl } from './config';

describe('resolveApiUrl', () => {
  it('keeps the configured API on the computer itself', () =>
    expect(resolveApiUrl('http://localhost:3000', 'localhost')).toBe('http://localhost:3000'));
  it('points a phone on the Wi-Fi at the same computer', () =>
    expect(resolveApiUrl('http://localhost:3000', '192.168.1.14')).toBe('http://192.168.1.14:3000'));
  it('never rewrites a real API host', () =>
    expect(resolveApiUrl('https://api.dinecore.app', '192.168.1.14')).toBe('https://api.dinecore.app'));
  it('falls back to the configured value when it is not a URL', () =>
    expect(resolveApiUrl('not a url', '192.168.1.14')).toBe('not a url'));
});

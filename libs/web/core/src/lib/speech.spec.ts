import { fillTemplate, pickVoice } from './speech';

describe('speech', () => {
  const voices = [
    { name: 'Microsoft David - English (United States)', lang: 'en-US' },
    { name: 'Microsoft Zira - English (United States)', lang: 'en-US' },
    { name: 'Microsoft Aria Online (Natural) - English (United States)', lang: 'en-US' },
    { name: 'Google UK English Male', lang: 'en-GB' },
    { name: 'Microsoft Heera - English (India)', lang: 'en-IN' },
    { name: 'Microsoft Ravi - English (India)', lang: 'en-IN' },
  ];

  it('prefers a smooth female voice for the language', () => {
    expect(pickVoice(voices, 'en-US', true)?.name).toContain('Aria');
    expect(pickVoice(voices, 'en-IN', true)?.name).toContain('Heera');
    expect(pickVoice(voices, 'en-US', false)?.name).toContain('David');
  });

  it('falls back to the same language, then to nothing', () => {
    expect(pickVoice(voices, 'en-AU', true)?.lang.startsWith('en')).toBe(true);
    expect(pickVoice(voices, 'ur-PK', true)).toBeNull();
    expect(pickVoice([{ name: 'Google UK English Male', lang: 'en-GB' }], 'en-GB', true)?.name).toBe('Google UK English Male');
  });

  it('fills placeholders and tidies the sentence', () => {
    expect(fillTemplate('Your order {order} will be ready in about {minutes} minutes.', { order: 12, minutes: 15 }))
      .toBe('Your order 12 will be ready in about 15 minutes.');
    expect(fillTemplate('Thanks {name}! Order {order}.', { order: 3 })).toBe('Thanks! Order 3.');
  });
});

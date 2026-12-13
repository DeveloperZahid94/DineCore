import { speak as say } from '@dinecore/web-core';

/** Kitchen voice announcements, spoken by the browser (Web Speech API): nothing leaves the device. */

export interface VoiceSettings { enabled: boolean; template: string; lang: string; rate: number; version: number }
export interface SpokenDish { name: string; quantity: number }
export interface Announcement { order: number; table: string; station: string | null; dishes: SpokenDish[] }

export const DEFAULT_VOICE: VoiceSettings = { enabled: true, template: 'New order {order} for table {table}. {items}.', lang: 'en-US', rate: 1, version: 0 };

/** Languages offered in settings (the device must have a voice for it; otherwise its default voice is used). */
export const VOICE_LANGUAGES: { code: string; label: string }[] = [
  { code: 'en-US', label: 'English (US)' }, { code: 'en-GB', label: 'English (UK)' }, { code: 'en-IN', label: 'English (India)' },
  { code: 'ur-PK', label: 'Urdu' }, { code: 'hi-IN', label: 'Hindi' }, { code: 'ar-SA', label: 'Arabic' },
  { code: 'pa-IN', label: 'Punjabi' }, { code: 'bn-BD', label: 'Bengali' }, { code: 'tr-TR', label: 'Turkish' },
  { code: 'fr-FR', label: 'French' }, { code: 'es-ES', label: 'Spanish' }, { code: 'de-DE', label: 'German' },
];

/** "2 Garlic Naan, 1 Seekh Kebab and 3 more dishes" (at most four read out). */
export function dishList(dishes: SpokenDish[]): string {
  if (!dishes.length) return '';
  const said = dishes.slice(0, 4).map((d) => `${d.quantity} ${d.name}`);
  const rest = dishes.length - said.length;
  if (rest > 0) return `${said.join(', ')} and ${rest} more ${rest === 1 ? 'dish' : 'dishes'}`;
  return said.length > 1 ? `${said.slice(0, -1).join(', ')} and ${said[said.length - 1]}` : said[0];
}

/** Fill the restaurant's message: {order} {table} {items} {count} {station}. */
export function renderAnnouncement(template: string, a: Announcement): string {
  const count = a.dishes.reduce((n, d) => n + d.quantity, 0);
  return template
    .replace(/\{order\}/g, String(a.order))
    .replace(/\{table\}/g, a.table)
    .replace(/\{items\}/g, dishList(a.dishes))
    .replace(/\{count\}/g, String(count))
    .replace(/\{station\}/g, a.station ?? '')
    .replace(/\s+([.,!?])/g, '$1')
    .replace(/\.{2,}/g, '.')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export { speechAvailable } from '@dinecore/web-core';

/** Speak once; queued after anything already being said. Returns false if the device cannot speak. */
export function speak(text: string, lang: string, rate: number): boolean {
  return say(text, { lang, rate });
}

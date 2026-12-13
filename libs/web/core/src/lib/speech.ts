/**
 * Spoken messages with the browser's own speech engine (Web Speech API).
 * Nothing is sent anywhere; the voices are the ones installed on the device.
 */

export interface VoiceLike { name: string; lang: string; localService?: boolean }
export interface SpeakOptions { lang: string; rate?: number; pitch?: number; preferFemale?: boolean }

/** Well-known female system voices (Windows, macOS/iOS, Android/Chrome, Edge). */
const FEMALE = /female|woman|zira|aria|jenny|sonia|libby|natasha|clara|heera|neerja|swara|kalpana|uzma|gul|salma|samantha|victoria|karen|moira|tessa|fiona|veena|lekha|serena|allison|ava|susan|zoe|google uk english female|google us english/i;
const MALE = /\bmale\b|david|mark|guy|ryan|george|daniel|alex|fred|ravi|prabhat|asad|hemant|google uk english male/i;

/** Best voice for the language: same locale first, then same language; female first when asked. */
export function pickVoice<T extends VoiceLike>(voices: readonly T[], lang: string, preferFemale = false): T | null {
  const base = lang.split('-')[0].toLowerCase();
  const norm = (l: string) => l.replace('_', '-').toLowerCase();
  const exact = voices.filter((v) => norm(v.lang) === lang.toLowerCase());
  const same = voices.filter((v) => norm(v.lang).split('-')[0] === base);
  for (const pool of [exact, same]) {
    if (!pool.length) continue;
    if (preferFemale) {
      const female = pool.filter((v) => FEMALE.test(v.name) && !/\bmale\b/i.test(v.name.replace(/female/i, '')));
      // Natural/online voices sound smoother than the robotic local ones.
      const smooth = female.find((v) => /natural|neural|online|google/i.test(v.name));
      if (smooth ?? female[0]) return smooth ?? female[0];
      const notMale = pool.find((v) => !MALE.test(v.name));
      if (notMale) return notMale;
    }
    return pool[0];
  }
  return null;
}

/** Fill {placeholders}; unknown ones become empty. Tidies spaces and punctuation left behind. */
export function fillTemplate(template: string, values: Record<string, string | number | null | undefined>): string {
  return template
    .replace(/\{(\w+)\}/g, (_, k: string) => (values[k] == null ? '' : String(values[k])))
    .replace(/\s+([.,!?،۔])/g, '$1')
    .replace(/\.{2,}/g, '.')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export const speechAvailable = (): boolean => typeof window !== 'undefined' && 'speechSynthesis' in window;

/** Speak once (queued after anything already being said). Returns false if the device cannot speak. */
export function speak(text: string, o: SpeakOptions): boolean {
  if (!speechAvailable() || !text) return false;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = o.lang;
  u.rate = o.rate ?? 1;
  u.pitch = o.pitch ?? 1;
  u.volume = 1;
  u.voice = pickVoice(window.speechSynthesis.getVoices(), o.lang, o.preferFemale);
  window.speechSynthesis.speak(u);
  return true;
}

/** Voices load asynchronously in Chrome; call once early so the first message gets the right voice. */
export function warmUpVoices(): void {
  if (speechAvailable()) window.speechSynthesis.getVoices();
}

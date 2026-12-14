/**
 * Pure game rules for the "play while you wait" games (no DOM), so they can be
 * unit-tested and kept separate from drawing.
 */

/** Fisher–Yates shuffle (returns a new array). */
export function shuffle<T>(items: readonly T[], rand: () => number = Math.random): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------------------------------------------------------------- memory

export interface MemoryFace { key: string; label: string; image: string | null; emoji: string }
export interface MemoryCard { id: number; face: MemoryFace; open: boolean; matched: boolean }

export const FOOD_EMOJI = ['🍕', '🍔', '🌮', '🍜', '🍣', '🥗', '🍩', '🍦', '🥟', '🍛', '🧁', '🥞'];

/**
 * Pairs for the board: the restaurant's own dish photos first, topped up with
 * food emoji so there are always `pairs` pairs.
 */
export function memoryDeck(dishes: { id: string; name: string; imageUrl: string | null }[], pairs = 6,
                           rand: () => number = Math.random): MemoryCard[] {
  const photos = shuffle(dishes.filter((d) => !!d.imageUrl), rand).slice(0, pairs)
    .map((d, i) => ({ key: `d${d.id}`, label: d.name, image: d.imageUrl, emoji: FOOD_EMOJI[i % FOOD_EMOJI.length] }));
  const extra = shuffle(FOOD_EMOJI, rand).slice(0, pairs - photos.length)
    .map((e) => ({ key: `e${e}`, label: 'Food', image: null, emoji: e }));
  const faces = [...photos, ...extra];
  return shuffle([...faces, ...faces], rand).map((face, id) => ({ id, face, open: false, matched: false }));
}

/** Result of turning one card: the new deck and whether two open cards must be turned back. */
export function memoryFlip(deck: MemoryCard[], id: number): { deck: MemoryCard[]; turned: boolean; matched: boolean; mismatch: boolean } {
  const card = deck.find((c) => c.id === id);
  const open = deck.filter((c) => c.open && !c.matched);
  if (!card || card.open || card.matched || open.length >= 2) return { deck, turned: false, matched: false, mismatch: false };
  let next = deck.map((c) => (c.id === id ? { ...c, open: true } : c));
  if (open.length === 1) {
    if (open[0].face.key === card.face.key) {
      next = next.map((c) => (c.id === id || c.id === open[0].id ? { ...c, matched: true } : c));
      return { deck: next, turned: true, matched: true, mismatch: false };
    }
    return { deck: next, turned: true, matched: false, mismatch: true };
  }
  return { deck: next, turned: true, matched: false, mismatch: false };
}

/** Turn back every open card that is not matched. */
export const memoryHide = (deck: MemoryCard[]) => deck.map((c) => (c.matched ? c : { ...c, open: false }));
export const memoryDone = (deck: MemoryCard[]) => deck.length > 0 && deck.every((c) => c.matched);

// ---------------------------------------------------------------- tic-tac-toe

export type Mark = 'X' | 'O' | null;
const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];

/** 'X' / 'O' when someone has three in a row, 'draw' when the board is full, else null. */
export function tttWinner(b: Mark[]): { winner: 'X' | 'O' | 'draw' | null; line: number[] | null } {
  for (const l of LINES) {
    const [x, y, z] = l;
    if (b[x] && b[x] === b[y] && b[x] === b[z]) return { winner: b[x] as 'X' | 'O', line: l };
  }
  return { winner: b.every((c) => c) ? 'draw' : null, line: null };
}

/**
 * The phone's move: win if it can, block if it must, else centre, corner,
 * anything. `slip` (0–1) is the chance of a random move, so children can win.
 */
export function tttMove(b: Mark[], me: 'X' | 'O', slip = 0.2, rand: () => number = Math.random): number {
  const free = b.map((c, i) => (c ? -1 : i)).filter((i) => i >= 0);
  if (!free.length) return -1;
  if (rand() < slip) return free[Math.floor(rand() * free.length)];
  const them = me === 'X' ? 'O' : 'X';
  const finishing = (who: 'X' | 'O') => free.find((i) => tttWinner(b.map((c, j) => (j === i ? who : c))).winner === who);
  const win = finishing(me);
  if (win !== undefined) return win;
  const block = finishing(them);
  if (block !== undefined) return block;
  if (free.includes(4)) return 4;
  const corners = [0, 2, 6, 8].filter((i) => free.includes(i));
  if (corners.length) return corners[Math.floor(rand() * corners.length)];
  return free[Math.floor(rand() * free.length)];
}

// ---------------------------------------------------------------- catch

export interface Faller { x: number; y: number; size: number; speed: number; emoji: string; bad: boolean }
export const GOOD_FOOD = ['🥕', '🍅', '🧅', '🥔', '🌽', '🥦', '🍋', '🧄', '🍄', '🫑'];
export const BAD_FOOD = '🌶️';

/** Does a falling item touch the pot (pot centred at potX, top at potY)? */
export function caught(f: Faller, potX: number, potY: number, potW: number): boolean {
  const bottom = f.y + f.size / 2;
  return bottom >= potY && bottom <= potY + f.size && Math.abs(f.x - potX) <= potW / 2 + f.size / 3;
}

/** Fall speed and spawn gap get harder as the score rises, up to a limit. */
export function catchPace(score: number): { speed: number; gapMs: number; badChance: number } {
  const level = Math.min(score / 10, 8);
  return { speed: 150 + level * 28, gapMs: Math.max(900 - level * 70, 380), badChance: Math.min(0.18 + level * 0.025, 0.35) };
}

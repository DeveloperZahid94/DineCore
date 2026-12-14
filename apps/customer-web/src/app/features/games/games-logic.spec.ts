import { caught, catchPace, memoryDeck, memoryDone, memoryFlip, memoryHide, shuffle, tttMove, tttWinner, type Mark } from './games-logic';

/** Repeatable "random" numbers for tests. */
function seeded(seed = 7) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
}

describe('shuffle', () => {
  it('keeps every item', () => {
    expect(shuffle([1, 2, 3, 4, 5], seeded()).sort()).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('memory', () => {
  const dishes = [
    { id: '1', name: 'Biryani', imageUrl: '/b.jpg' },
    { id: '2', name: 'Karahi', imageUrl: '/k.jpg' },
    { id: '3', name: 'Naan', imageUrl: null },
  ];

  it('uses dish photos first and tops up with emoji to 6 pairs', () => {
    const deck = memoryDeck(dishes, 6, seeded());
    expect(deck).toHaveLength(12);
    const keys = new Set(deck.map((c) => c.face.key));
    expect(keys.size).toBe(6);
    expect(deck.filter((c) => c.face.image).length).toBe(4); // two photos, twice each
  });

  it('matches a pair and turns back a mismatch', () => {
    let deck = memoryDeck(dishes, 6, seeded());
    const a = deck[0];
    const twin = deck.find((c) => c.id !== a.id && c.face.key === a.face.key);
    const other = deck.find((c) => c.face.key !== a.face.key);
    if (!twin || !other) throw new Error('deck should hold pairs');

    let r = memoryFlip(deck, a.id);
    r = memoryFlip(r.deck, other.id);
    expect(r.mismatch).toBe(true);
    expect(memoryFlip(r.deck, twin.id).turned).toBe(false); // two cards open: wait
    deck = memoryHide(r.deck);
    expect(deck.filter((c) => c.open)).toHaveLength(0);

    r = memoryFlip(deck, a.id);
    r = memoryFlip(r.deck, twin.id);
    expect(r.matched).toBe(true);
    expect(memoryDone(r.deck)).toBe(false);
  });
});

describe('tic-tac-toe', () => {
  const B = (s: string): Mark[] => [...s].map((c) => (c === 'X' || c === 'O' ? c : null));

  it('finds a winner, a draw, or nothing yet', () => {
    expect(tttWinner(B('XXX......')).winner).toBe('X');
    expect(tttWinner(B('O...O...O')).line).toEqual([0, 4, 8]);
    expect(tttWinner(B('XOXXOOOXX')).winner).toBe('draw');
    expect(tttWinner(B('X........')).winner).toBeNull();
  });

  it('the phone wins when it can and blocks when it must', () => {
    expect(tttMove(B('OO.XX....'), 'O', 0)).toBe(2);
    expect(tttMove(B('XX..O....'), 'O', 0)).toBe(2);
    expect(tttMove(B('X........'), 'O', 0)).toBe(4);
  });
});

describe('catch', () => {
  it('counts an item that lands in the pot, not one beside it', () => {
    const f = { x: 100, y: 0, size: 40, speed: 0, emoji: '🥕', bad: false };
    expect(caught({ ...f, y: 290 }, 100, 300, 80)).toBe(true);
    expect(caught({ ...f, y: 290 }, 250, 300, 80)).toBe(false);
    expect(caught({ ...f, y: 100 }, 100, 300, 80)).toBe(false);
  });

  it('gets harder with the score but stays playable', () => {
    expect(catchPace(50).speed).toBeGreaterThan(catchPace(0).speed);
    expect(catchPace(10_000).gapMs).toBeGreaterThanOrEqual(380);
  });
});

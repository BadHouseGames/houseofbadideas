// Deterministic unit tests of every payout and edge case, written against the
// design brief (the expected values below are typed from the brief or computed
// independently, never read back from the code under test).
import { describe, expect, it } from 'vitest';
import { CFG, GAME_IDS, GAME_INFO, ITEM_INFO, TOTAL_DAYS } from '../src/config';
import { cryptoRng, type Rng } from '../src/shared/rng';
import * as L from '../src/shared/logic';

/** Card with the given rank (1 = Ace .. 13 = King) and suit 0..3. */
const card = (rank: number, suit = 0): number => suit * 13 + (rank - 1);
const A = 1, J = 11, Q = 12, K = 13;
const hand = (...ranks: number[]): number[] => ranks.map((r, i) => card(r, i % 4));

/** Rng that replays a fixed list of integers (each must be valid for the n requested). */
function scripted(values: number[]): Rng & { used: () => number } {
  let i = 0;
  return {
    int(n: number): number {
      if (i >= values.length) throw new Error('scripted rng exhausted');
      const v = values[i++];
      if (v < 0 || v >= n) throw new Error(`scripted value ${v} invalid for n=${n}`);
      return v;
    },
    float: () => 0,
    used: () => i,
  };
}
/** A draw() that deals the given cards in order and counts calls. */
function deck(cards: number[]): { draw: () => number; count: () => number } {
  let i = 0;
  return {
    draw: () => {
      if (i >= cards.length) throw new Error('unexpected extra draw #' + (i + 1));
      return cards[i++];
    },
    count: () => i,
  };
}
const binom = (n: number, k: number): bigint => {
  let r = 1n;
  for (let i = 0; i < k; i++) r = (r * BigInt(n - i)) / BigInt(i + 1);
  return r;
};

// ------------------------------------------------------------------ config
describe('config matches the design brief', () => {
  it('game tables', () => {
    expect(CFG.blackjack).toMatchObject({ decks: 6, win: 2, natural: 2.5, push: 1 });
    expect(CFG.roulette).toMatchObject({ straight: 36, even: 2, dozen: 3 });
    expect([...CFG.slots.symbols]).toEqual(['cherry', 'lemon', 'bell', 'star', 'seven', 'skull']);
    expect(CFG.slots.weights).toEqual([7, 5, 4, 2, 1, 1]);
    expect(CFG.slots.three).toEqual([5, 10, 15, 60, 400, 0]);
    expect(CFG.slots.twoCherries).toBe(1.5);
    expect(CFG.crash).toMatchObject({ houseFactor: 0.97, cap: 50, growth: 0.12 });
    expect(CFG.plinko.rows).toBe(12);
    expect(CFG.plinko.low).toEqual([8, 3, 1.6, 1.3, 1.1, 1, 0.5, 1, 1.1, 1.3, 1.6, 3, 8]);
    expect(CFG.plinko.high).toEqual([100, 20, 6, 2, 0.7, 0.4, 0.3, 0.4, 0.7, 2, 6, 20, 100]);
    expect(CFG.duck.chance).toEqual([30, 22, 18, 14, 10, 6]);
    expect(CFG.duck.returns).toEqual([3.2, 4.3, 5.3, 6.8, 9.5, 16]);
    expect(CFG.duck.names.length).toBe(6);
    expect(CFG.baccarat).toMatchObject({ decks: 8, player: 2, banker: 1.95, tie: 9 });
    expect(CFG.keno).toMatchObject({ numbers: 40, picks: 4, draws: 10 });
    expect(CFG.keno.returns).toEqual([0, 0, 1.8, 9, 100]);
    expect(CFG.mines).toMatchObject({ size: 25, options: [3, 5, 10], houseFactor: 0.97 });
    expect(CFG.tower.rows).toBe(8);
    expect(CFG.tower.tiles).toEqual({ easy: 4, medium: 3, hard: 2 });
    expect(CFG.tower.houseFactor).toBe(0.97);
    expect(CFG.wheel.counts).toEqual([24, 12, 8, 4, 2]);
    expect(CFG.wheel.returns).toEqual([2, 4, 6, 12, 24]);
    expect(CFG.wheel.colors).toEqual(['Grey', 'Blue', 'Green', 'Purple', 'Gold']);
    expect(CFG.wheel.spinSeconds).toBe(5);
    expect(CFG.hilo).toMatchObject({ houseFactor: 0.98, maxGuesses: 10 });
  });

  it('run structure, bets, loan, tickets and items', () => {
    expect(CFG.maxPlayers).toBe(8);
    expect(CFG.time.casino).toBe(300);
    expect(CFG.minBet).toEqual([10, 25, 100, 250]);
    expect(CFG.daysPerFloor).toBe(3);
    expect(CFG.floors).toBe(4);
    expect(TOTAL_DAYS).toBe(12);
    expect(CFG.quotas.length).toBe(TOTAL_DAYS);
    expect(CFG.gamesPerFloor).toBe(6);
    expect(CFG.maxBetFraction).toBe(0.5);
    expect(CFG.loan).toEqual({ fraction: 0.5, interest: 0.2 });
    expect(CFG.tickets).toEqual({ perDay: 3, firstWin: 1 });
    expect(CFG.shop).toEqual({ slots: 4, maxCarry: 2 });
    expect(CFG.item).toEqual({
      insuranceRefund: 0.5, sockBonus: 0.25, brakeSeconds: 15, coffeeSeconds: 30, secondCapOfQuota: 0.1, bribeCut: 0.15,
    });
    const cost = Object.fromEntries(Object.entries(ITEM_INFO).map(([k, v]) => [k, v.cost]));
    expect(cost).toEqual({
      insurance: 3, sock: 4, allin: 3, brake: 3, coffee: 4, second: 6, crystal: 5, detector: 4, bribe: 7, megaphone: 1,
    });
    expect(GAME_IDS.length).toBe(12);
    expect(new Set(GAME_IDS).size).toBe(12);
    for (const q of CFG.quotas) expect(Number.isInteger(q) && q > 0).toBe(true);
  });
});

// ------------------------------------------------------------------ payout
describe('payout (integer dollars, rounded down, return includes the stake)', () => {
  it('the example from the brief and binary-float traps', () => {
    expect(L.payout(100, 2)).toBe(200);
    expect(L.payout(100, 2.3)).toBe(230); // 100 * 2.3 = 229.99999999999997
    expect(L.payout(3, 1.5)).toBe(4); // 4.5 rounds down
    expect(L.payout(7, 1.95)).toBe(13); // 13.65
    expect(L.payout(1, 1.5)).toBe(1);
    expect(L.payout(1, 1.95)).toBe(1);
    expect(L.payout(20, 1.95)).toBe(39);
    expect(L.payout(100, 1.95)).toBe(195);
    expect(L.payout(25, 1.95)).toBe(48); // 48.75
    expect(L.payout(10, 1.8)).toBe(18);
    expect(L.payout(5, 1.8)).toBe(9);
    expect(L.payout(10, 1.1)).toBe(11);
    expect(L.payout(100, 1.1)).toBe(110);
    expect(L.payout(100, 1.3)).toBe(130);
    expect(L.payout(100, 1.6)).toBe(160);
    expect(L.payout(10, 0.7)).toBe(7);
    expect(L.payout(100, 0.7)).toBe(70);
    expect(L.payout(10, 0.3)).toBe(3);
    expect(L.payout(3, 0.3)).toBe(0); // 0.9
    expect(L.payout(10, 0.4)).toBe(4);
    expect(L.payout(10, 0.5)).toBe(5);
    expect(L.payout(11, 0.5)).toBe(5);
    expect(L.payout(10, 3.2)).toBe(32);
    expect(L.payout(10, 4.3)).toBe(43);
    expect(L.payout(10, 5.3)).toBe(53);
    expect(L.payout(10, 6.8)).toBe(68);
    expect(L.payout(10, 9.5)).toBe(95);
    expect(L.payout(100, 2.5)).toBe(250);
    expect(L.payout(25, 2.5)).toBe(62); // 62.5
    expect(L.payout(100, 1.15)).toBe(115); // 114.99999999999999
    expect(L.payout(100, 1.01)).toBe(101);
    expect(L.payout(100, 4.35)).toBe(435); // 434.99999999999994
    expect(L.payout(0, 400)).toBe(0);
    expect(L.payout(250, 0)).toBe(0);
    expect(L.payout(250, 400)).toBe(100000);
  });

  it('matches exact integer arithmetic for every table multiplier and stakes 1..3000', () => {
    const mults = new Set<number>([
      0, 1, 2, 2.5, 3, 36, 1.5, 1.95, 9, 1.8, 100,
      ...CFG.slots.three, ...CFG.plinko.low, ...CFG.plinko.high, ...CFG.duck.returns, ...CFG.wheel.returns,
    ]);
    for (const m of mults) {
      const cents = BigInt(Math.round(m * 100));
      for (let s = 1; s <= 3000; s++) {
        const want = Number((BigInt(s) * cents) / 100n);
        if (L.payout(s, m) !== want) throw new Error(`payout(${s}, ${m}) = ${L.payout(s, m)}, want ${want}`);
      }
    }
  });

  it('matches exact integer arithmetic for every two-decimal multiplier 0.01..50.00 (crash, mines, tower)', () => {
    const stakes = [1, 3, 7, 10, 25, 33, 99, 100, 101, 250, 999, 1000, 12345, 100000, 999999, 5000000];
    for (let c = 1; c <= 5000; c++) {
      const m = c / 100;
      for (const s of stakes) {
        const want = Number((BigInt(s) * BigInt(c)) / 100n);
        if (L.payout(s, m) !== want) throw new Error(`payout(${s}, ${m}) = ${L.payout(s, m)}, want ${want}`);
      }
    }
    // large mines/tower multipliers
    for (const c of [24832, 223100, 5153610, 317069720]) {
      for (const s of [1, 7, 10, 25, 250, 999]) {
        expect(L.payout(s, c / 100)).toBe(Number((BigInt(s) * BigInt(c)) / 100n));
      }
    }
  });

  it('floor2 keeps two decimals, rounding down, without float noise', () => {
    expect(L.floor2(1)).toBe(1);
    expect(L.floor2(1.1)).toBe(1.1);
    expect(L.floor2(1.15)).toBe(1.15);
    expect(L.floor2(1.159)).toBe(1.15);
    expect(L.floor2(1.999)).toBe(1.99);
    expect(L.floor2(2.3)).toBe(2.3);
    expect(L.floor2(4.35)).toBe(4.35);
    expect(L.floor2(49.999)).toBe(49.99);
    for (let c = 100; c <= 5000; c++) expect(L.floor2(c / 100)).toBe(c / 100);
  });
});

// ------------------------------------------------------------------ cards / shoe
describe('cards and shoe', () => {
  it('rank and suit of all 52 cards', () => {
    const seen = new Set<string>();
    for (let c = 0; c < 52; c++) {
      const r = L.rankOf(c);
      const s = L.suitOf(c);
      expect(r >= 1 && r <= 13).toBe(true);
      expect(s >= 0 && s <= 3).toBe(true);
      seen.add(r + ':' + s);
    }
    expect(seen.size).toBe(52);
    expect(L.rankOf(card(A))).toBe(1);
    expect(L.rankOf(card(K, 3))).toBe(13);
    expect(L.suitOf(card(K, 3))).toBe(3);
  });

  it.each([1, 6, 8])('a %i-deck shoe deals every card exactly once per deck, then is empty', (decks) => {
    for (let rep = 0; rep < 20; rep++) {
      const shoe = new L.Shoe(decks, cryptoRng());
      const counts = new Array<number>(52).fill(0);
      for (let i = 0; i < 52 * decks; i++) {
        const c = shoe.draw();
        expect(Number.isInteger(c) && c >= 0 && c < 52).toBe(true);
        counts[c]++;
      }
      expect(counts.every((x) => x === decks)).toBe(true);
      expect(() => shoe.draw()).toThrow();
    }
  });

  it('shoe order follows the rng (first card uniform over the shoe)', () => {
    // int(n) = 0 always: cards come out in construction order
    const zero: Rng = { int: () => 0, float: () => 0 };
    const s = new L.Shoe(1, zero);
    expect([s.draw(), s.draw(), s.draw()]).toEqual([0, 1, 2]);
    // picking the last index first deals the last card
    const s2 = new L.Shoe(1, scripted([51, 0]));
    expect(s2.draw()).toBe(51);
    expect(s2.draw()).toBe(1);
  });
});

// ------------------------------------------------------------------ blackjack
describe('blackjack', () => {
  it('card values: numbers at face value, J/Q/K = 10, Ace counted 1 here', () => {
    const want = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 10, 10];
    for (let r = 1; r <= 13; r++) for (let s = 0; s < 4; s++) expect(L.bjCardValue(card(r, s))).toBe(want[r]);
  });

  it('hand values, soft and hard', () => {
    expect(L.bjValue([])).toEqual({ total: 0, soft: false });
    expect(L.bjValue(hand(A, K))).toEqual({ total: 21, soft: true });
    expect(L.bjValue(hand(A, A))).toEqual({ total: 12, soft: true });
    expect(L.bjValue(hand(A, A, 9))).toEqual({ total: 21, soft: true });
    expect(L.bjValue(hand(A, 6))).toEqual({ total: 17, soft: true });
    expect(L.bjValue(hand(A, 6, 10))).toEqual({ total: 17, soft: false });
    expect(L.bjValue(hand(10, 6, A))).toEqual({ total: 17, soft: false });
    expect(L.bjValue(hand(A, 5, 5))).toEqual({ total: 21, soft: true });
    expect(L.bjValue(hand(A, 5, 6))).toEqual({ total: 12, soft: false });
    expect(L.bjValue(hand(10, J, A))).toEqual({ total: 21, soft: false });
    expect(L.bjValue(hand(A, A, A, A, 7))).toEqual({ total: 21, soft: true });
    expect(L.bjValue(hand(A, A, A, A, 8))).toEqual({ total: 12, soft: false });
    expect(L.bjValue(hand(K, Q))).toEqual({ total: 20, soft: false });
    expect(L.bjValue(hand(K, Q, 2))).toEqual({ total: 22, soft: false });
    expect(L.bjValue(hand(9, 7, 5))).toEqual({ total: 21, soft: false });
    expect(L.bjValue(hand(2, 3))).toEqual({ total: 5, soft: false });
    expect(L.bjValue(hand(A))).toEqual({ total: 11, soft: true });
  });

  it('natural blackjack only with two cards and not after a split', () => {
    for (const ten of [10, J, Q, K]) {
      expect(L.bjIsNatural(hand(A, ten), false)).toBe(true);
      expect(L.bjIsNatural(hand(ten, A), false)).toBe(true);
      expect(L.bjIsNatural(hand(A, ten), true)).toBe(false);
    }
    expect(L.bjIsNatural(hand(7, 7, 7), false)).toBe(false);
    expect(L.bjIsNatural(hand(A, 5, 5), false)).toBe(false);
    expect(L.bjIsNatural(hand(K, Q), false)).toBe(false);
    expect(L.bjIsNatural(hand(A, 9), false)).toBe(false);
    expect(L.bjIsNatural(hand(A), false)).toBe(false);
  });

  it('dealer stands on every 17+, including soft 17, and draws below', () => {
    const none = deck([]);
    expect(L.bjDealerPlay(hand(A, 6), none.draw)).toEqual(hand(A, 6)); // soft 17 stands
    expect(L.bjDealerPlay(hand(10, 7), none.draw)).toEqual(hand(10, 7));
    expect(L.bjDealerPlay(hand(A, 7), none.draw)).toEqual(hand(A, 7));
    expect(L.bjDealerPlay(hand(A, K), none.draw)).toEqual(hand(A, K));
    expect(L.bjDealerPlay(hand(K, Q), none.draw)).toEqual(hand(K, Q));
    expect(none.count()).toBe(0);

    const d1 = deck([card(5)]);
    expect(L.bjDealerPlay(hand(10, 6), d1.draw)).toEqual([...hand(10, 6), card(5)]); // 16 -> 21
    expect(d1.count()).toBe(1);

    const d2 = deck([card(K)]);
    expect(L.bjValue(L.bjDealerPlay(hand(10, 6), d2.draw)).total).toBe(26); // busts and stops
    expect(d2.count()).toBe(1);

    // soft 16 -> hard 16 -> 18
    const d3 = deck([card(K), card(2)]);
    const r3 = L.bjDealerPlay(hand(A, 5), d3.draw);
    expect(r3.length).toBe(4);
    expect(L.bjValue(r3)).toEqual({ total: 18, soft: false });

    // A,2 (soft 13) + 4 = soft 17: stands
    const d4 = deck([card(4)]);
    const r4 = L.bjDealerPlay(hand(A, 2), d4.draw);
    expect(L.bjValue(r4)).toEqual({ total: 17, soft: true });
    expect(d4.count()).toBe(1);

    // many small cards: 2,2 + 2,2,2,2,2,3 = 17
    const d5 = deck([card(2, 1), card(2, 2), card(2, 3), card(2), card(2, 1), card(3)]);
    const r5 = L.bjDealerPlay(hand(2, 2), d5.draw);
    expect(L.bjValue(r5).total).toBe(17);
    expect(d5.count()).toBe(6);

    // input is not mutated
    const start = hand(10, 6);
    L.bjDealerPlay(start, deck([card(2)]).draw);
    expect(start.length).toBe(2);
  });

  it('dealer final total is always 17..26 and the dealer never draws at 17+ (random shoes)', () => {
    const rng = cryptoRng();
    for (let i = 0; i < 20000; i++) {
      const shoe = new L.Shoe(6, rng);
      const d = L.bjDealerPlay([shoe.draw(), shoe.draw()], () => shoe.draw());
      const t = L.bjValue(d).total;
      expect(t >= 17 && t <= 26).toBe(true);
      if (d.length > 2) expect(L.bjValue(d.slice(0, -1)).total).toBeLessThan(17);
    }
  });

  it('settle: every branch', () => {
    const d20 = hand(K, Q);
    const d17 = hand(10, 7);
    const dNat = hand(A, K);
    const d21x3 = hand(7, 7, 7);
    const dBust = hand(10, 6, K);
    // player bust always loses, even when the dealer busts too
    expect(L.bjSettle(hand(K, Q, 2), false, dBust)).toBe(0);
    expect(L.bjSettle(hand(K, Q, 2), false, d17)).toBe(0);
    expect(L.bjSettle(hand(K, Q, 2), true, dBust)).toBe(0);
    // natural pays 2.5x
    expect(L.bjSettle(hand(A, K), false, d20)).toBe(2.5);
    expect(L.bjSettle(hand(Q, A), false, d17)).toBe(2.5);
    expect(L.bjSettle(hand(A, 10), false, dBust)).toBe(2.5);
    // natural beats a dealer 21 made with three cards
    expect(L.bjSettle(hand(A, K), false, d21x3)).toBe(2.5);
    // natural against natural is a push
    expect(L.bjSettle(hand(A, K), false, dNat)).toBe(1);
    // dealer natural beats everything else, including 21s
    expect(L.bjSettle(hand(K, Q), false, dNat)).toBe(0);
    expect(L.bjSettle(hand(7, 7, 7), false, dNat)).toBe(0);
    expect(L.bjSettle(hand(A, K), true, dNat)).toBe(0); // split 21 is not a natural
    expect(L.bjSettle(hand(5, 6, K), false, dNat)).toBe(0);
    // a 21 after a split is a normal 21
    expect(L.bjSettle(hand(A, K), true, d20)).toBe(2);
    expect(L.bjSettle(hand(A, K), true, d21x3)).toBe(1);
    expect(L.bjSettle(hand(A, K), true, dBust)).toBe(2);
    // ordinary comparisons
    expect(L.bjSettle(hand(10, 9), false, dBust)).toBe(2);
    expect(L.bjSettle(hand(2, 3), false, dBust)).toBe(2);
    expect(L.bjSettle(hand(K, Q), false, d17)).toBe(2);
    expect(L.bjSettle(hand(7, 7, 7), false, d20)).toBe(2);
    expect(L.bjSettle(hand(K, Q), false, d20)).toBe(1);
    expect(L.bjSettle(hand(10, 7), false, d17)).toBe(1);
    expect(L.bjSettle(hand(7, 7, 7), false, d21x3)).toBe(1);
    expect(L.bjSettle(hand(A, 6), false, d17)).toBe(1); // soft 17 = hard 17
    expect(L.bjSettle(hand(10, 6), false, d17)).toBe(0);
    expect(L.bjSettle(hand(10, 9), false, d20)).toBe(0);
    expect(L.bjSettle(hand(K, Q), false, d21x3)).toBe(0);
  });

  it('settle over all totals: independent reference', () => {
    // hands by total, no naturals involved
    const mk = (t: number): number[] => (t <= 11 ? hand(t - 2, 2) : t <= 20 ? hand(10, t - 10) : t === 21 ? hand(10, 5, 6) : hand(10, 9, t - 19));
    for (let p = 4; p <= 26; p++) {
      for (let d = 17; d <= 26; d++) {
        const ph = mk(p);
        const dh = mk(d);
        expect(L.bjValue(ph).total).toBe(p);
        expect(L.bjValue(dh).total).toBe(d);
        const want = p > 21 ? 0 : d > 21 ? 2 : p > d ? 2 : p === d ? 1 : 0;
        expect(L.bjSettle(ph, false, dh), `player ${p} vs dealer ${d}`).toBe(want);
      }
    }
  });

  it('split is allowed for two cards of equal value (K + 10 counts)', () => {
    expect(L.bjCanSplit(hand(8, 8))).toBe(true);
    expect(L.bjCanSplit(hand(A, A))).toBe(true);
    expect(L.bjCanSplit(hand(K, 10))).toBe(true);
    expect(L.bjCanSplit(hand(K, Q))).toBe(true);
    expect(L.bjCanSplit(hand(J, J))).toBe(true);
    expect(L.bjCanSplit(hand(8, 9))).toBe(false);
    expect(L.bjCanSplit(hand(A, K))).toBe(false);
    expect(L.bjCanSplit(hand(8, 8, 8))).toBe(false);
    expect(L.bjCanSplit(hand(8))).toBe(false);
    expect(L.bjCanSplit([])).toBe(false);
  });
});

// ------------------------------------------------------------------ roulette
describe('roulette', () => {
  // Independent colour rule: in 1-10 and 19-28 odd numbers are red; in 11-18 and 29-36 even numbers are red.
  const isRed = (n: number): boolean =>
    n >= 1 && n <= 36 && ((n <= 10 || (n >= 19 && n <= 28)) ? n % 2 === 1 : n % 2 === 0);
  const outside: Record<string, [number, (n: number) => boolean]> = {
    red: [2, (n) => isRed(n)],
    black: [2, (n) => !isRed(n)],
    odd: [2, (n) => n % 2 === 1],
    even: [2, (n) => n % 2 === 0],
    low: [2, (n) => n >= 1 && n <= 18],
    high: [2, (n) => n >= 19 && n <= 36],
    d1: [3, (n) => n >= 1 && n <= 12],
    d2: [3, (n) => n >= 13 && n <= 24],
    d3: [3, (n) => n >= 25 && n <= 36],
    c1: [3, (n) => [1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 31, 34].includes(n)],
    c2: [3, (n) => [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35].includes(n)],
    c3: [3, (n) => [3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36].includes(n)],
  };
  const invalid = [
    'n37', 'n38', 'n99', 'n01', 'n00', 'n007', 'n-1', 'n', 'n1.0', 'n1e1', 'n 1', ' n1', 'n1 ', 'N1', 'nn1', 'n+1',
    '', '0', '17', 'Red', 'RED', 'reds', 'd0', 'd4', 'c0', 'c4', 'zero', 'first', 'nope', 'n0x', 'n100', 'n3.5',
  ];

  it('18 red and 18 black numbers; the red set matches the standard layout', () => {
    expect(L.ROULETTE_RED.size).toBe(18);
    for (let n = 0; n <= 36; n++) expect(L.ROULETTE_RED.has(n), 'n=' + n).toBe(isRed(n));
  });

  it('the wheel order is a permutation of 0..36 with alternating colours', () => {
    expect(L.ROULETTE_WHEEL.length).toBe(37);
    expect(L.ROULETTE_WHEEL.slice().sort((a, b) => a - b)).toEqual(Array.from({ length: 37 }, (_, i) => i));
    expect(L.ROULETTE_WHEEL[0]).toBe(0);
    for (let i = 1; i < 36; i++) {
      expect(isRed(L.ROULETTE_WHEEL[i])).not.toBe(isRed(L.ROULETTE_WHEEL[i + 1]));
    }
    expect(L.ROULETTE_WHEEL.slice(1, 6)).toEqual([32, 15, 19, 4, 21]);
    expect(L.ROULETTE_WHEEL[36]).toBe(26);
  });

  it('key validation', () => {
    for (let n = 0; n <= 36; n++) expect(L.isRouletteKey('n' + n)).toBe(true);
    for (const k of Object.keys(outside)) expect(L.isRouletteKey(k)).toBe(true);
    for (const k of invalid) expect(L.isRouletteKey(k), JSON.stringify(k)).toBe(false);
    for (const k of [null, undefined, 5, 0, {}, [], ['red'], true, NaN]) expect(L.isRouletteKey(k)).toBe(false);
  });

  it('straight bets: every number key against every result 0..37', () => {
    for (let b = 0; b <= 36; b++) {
      for (let n = 0; n <= 37; n++) {
        expect(L.rouletteMult('n' + b, n), `n${b} vs ${n}`).toBe(b === n && n <= 36 ? 36 : 0);
      }
    }
  });

  it('outside bets: every key against every result 0..37; zero loses them all', () => {
    for (const [k, [mult, wins]] of Object.entries(outside)) {
      expect(L.rouletteMult(k, 0), k + ' vs 0').toBe(0);
      expect(L.rouletteMult(k, 37), k + ' vs 37 (impossible result)').toBe(0);
      let winners = 0;
      for (let n = 1; n <= 36; n++) {
        const want = wins(n) ? mult : 0;
        if (want) winners++;
        expect(L.rouletteMult(k, n), `${k} vs ${n}`).toBe(want);
      }
      expect(winners).toBe(mult === 2 ? 18 : 12);
    }
    expect(L.rouletteMult('n0', 0)).toBe(36);
  });

  it('invalid keys and impossible results never pay', () => {
    for (const k of invalid) {
      for (let n = 0; n <= 37; n++) expect(L.rouletteMult(k, n), `${JSON.stringify(k)} vs ${n}`).toBe(0);
    }
    for (const k of ['red', 'n5', 'n0', 'high', 'odd', 'd3', 'c1']) {
      for (const n of [-1, 37, 38, 100, 5.5, NaN, Infinity]) expect(L.rouletteMult(k, n)).toBe(0);
    }
  });

  it('spin uses 37 equally likely pockets', () => {
    for (let v = 0; v <= 36; v++) {
      const r = scripted([v]);
      expect(L.rouletteSpin(r)).toBe(v);
    }
    expect(() => L.rouletteSpin(scripted([37]))).toThrow(); // the rng was asked for int(37)
  });
});

// ------------------------------------------------------------------ slots
describe('slots', () => {
  const [CH, LE, BE, ST, SE, SK] = [0, 1, 2, 3, 4, 5];

  it('all 216 symbol triples', () => {
    const three = [5, 10, 15, 60, 400, 0];
    let paying = 0;
    for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) for (let c = 0; c < 6; c++) {
      const cherries = [a, b, c].filter((x) => x === CH).length;
      const want = a === b && b === c ? three[a] : cherries === 2 ? 1.5 : 0;
      if (want > 0) paying++;
      expect(L.slotsMult([a, b, c]), `${a},${b},${c}`).toBe(want);
    }
    expect(paying).toBe(5 + 15); // five triples and 3 positions x 5 other symbols
  });

  it('named cases', () => {
    expect(L.slotsMult([CH, CH, CH])).toBe(5);
    expect(L.slotsMult([LE, LE, LE])).toBe(10);
    expect(L.slotsMult([BE, BE, BE])).toBe(15);
    expect(L.slotsMult([ST, ST, ST])).toBe(60);
    expect(L.slotsMult([SE, SE, SE])).toBe(400);
    expect(L.slotsMult([SK, SK, SK])).toBe(0); // three skulls lose
    expect(L.slotsMult([CH, CH, SK])).toBe(1.5);
    expect(L.slotsMult([CH, SK, CH])).toBe(1.5);
    expect(L.slotsMult([SE, CH, CH])).toBe(1.5);
    expect(L.slotsMult([CH, LE, BE])).toBe(0); // one cherry pays nothing
    expect(L.slotsMult([SE, SE, ST])).toBe(0);
    expect(L.slotsMult([LE, LE, CH])).toBe(0);
  });

  it('alarm only on three skulls', () => {
    expect(L.SLOT_SKULL).toBe(5);
    for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) for (let c = 0; c < 6; c++) {
      expect(L.slotsIsAlarm([a, b, c])).toBe(a === SK && b === SK && c === SK);
    }
  });

  it('each reel has 20 stops with weights 7/5/4/2/1/1 and the reels are independent draws', () => {
    expect(L.SLOT_STRIP_LEN).toBe(20);
    for (let reel = 0; reel < 3; reel++) {
      const counts = [0, 0, 0, 0, 0, 0];
      for (let stop = 0; stop < 20; stop++) {
        const v = [0, 0, 0];
        v[reel] = stop;
        const r = scripted(v);
        const out = L.slotsSpin(r);
        expect(r.used()).toBe(3);
        counts[out[reel]]++;
        for (let other = 0; other < 3; other++) if (other !== reel) expect(out[other]).toBe(CH); // stop 0 is a cherry
      }
      expect(counts).toEqual([7, 5, 4, 2, 1, 1]);
    }
    expect(() => L.slotsSpin(scripted([20, 0, 0]))).toThrow(); // asked for int(20)
  });
});

// ------------------------------------------------------------------ crash
describe('crash', () => {
  it('edge values of the crash point', () => {
    expect(L.crashPoint(0)).toBe(1); // floor(97)/100 = 0.97 -> max with 1.00
    expect(L.crashPoint(0.01)).toBe(1);
    expect(L.crashPoint(0.03)).toBe(1); // 0.97 / 0.97 = 1.00
    expect(L.crashPoint(0.0396)).toBe(1); // 97 / 0.9604 = 100.9996
    expect(L.crashPoint(0.04)).toBe(1.01); // 97 / 0.96 = 101.04
    expect(L.crashPoint(0.25)).toBe(1.29); // 129.33
    expect(L.crashPoint(0.5)).toBe(1.94);
    expect(L.crashPoint(0.75)).toBe(3.88);
    expect(L.crashPoint(0.91)).toBe(10.77); // 1077.78
    expect(L.crashPoint(0.951)).toBe(19.79); // 1979.59
    expect(L.crashPoint(0.976)).toBe(40.41); // 4041.67
    expect(L.crashPoint(0.98)).toBeGreaterThanOrEqual(48.49); // 48.50 up to float noise in 1 - u
    expect(L.crashPoint(0.98)).toBeLessThanOrEqual(48.5);
    expect(L.crashPoint(0.9805)).toBe(49.74);
    expect(L.crashPoint(0.9807)).toBe(50); // 50.26 capped
    expect(L.crashPoint(0.99)).toBe(50);
    expect(L.crashPoint(0.999999)).toBe(50);
    expect(L.crashPoint(1 - 2 ** -53)).toBe(50); // largest float below 1
  });

  it('is monotonic, on the cent grid, and inside [1.00, 50.00] for a fine grid of u', () => {
    let prev = 1;
    const N = 400_000;
    for (let i = 0; i < N; i++) {
      const c = L.crashPoint(i / N);
      if (!(c >= prev)) throw new Error(`not monotonic at u=${i / N}: ${c} < ${prev}`);
      if (!(c >= 1 && c <= 50)) throw new Error('out of range ' + c);
      if (Math.abs(c * 100 - Math.round(c * 100)) > 1e-9) throw new Error('not on the cent grid ' + c);
      prev = c;
    }
    expect(prev).toBe(50);
  });

  it('thresholds: crash >= t exactly when u >= 1 - 0.97/t, for every cent t in 1.01..50.00', () => {
    for (let cents = 101; cents <= 5000; cents++) {
      const t = cents / 100;
      const u = 1 - 0.97 / t;
      if (!(L.crashPoint(u - 1e-7) < t)) throw new Error(`t=${t}: just below the threshold still reaches t`);
      if (!(L.crashPoint(u + 1e-7) >= t)) throw new Error(`t=${t}: just above the threshold does not reach t`);
    }
  });

  it('displayed multiplier is exp(0.12 * seconds) and crashMsFor is its inverse', () => {
    expect(L.crashMultAt(0)).toBe(1);
    expect(L.crashMultAt(-500)).toBe(1);
    expect(L.crashMultAt(1000)).toBeCloseTo(Math.E ** 0.12, 12);
    expect(L.crashMultAt(1000)).toBeCloseTo(1.127496851579, 9);
    expect(L.crashMultAt(10000)).toBeCloseTo(3.320116922737, 9);
    expect(L.crashMsFor(1)).toBe(0);
    expect(L.crashMsFor(0.5)).toBe(0);
    expect(L.crashMsFor(2)).toBeCloseTo(5776.226504666, 6); // ln 2 / 0.12 s
    expect(L.crashMsFor(50)).toBeCloseTo(32600.19171, 3); // ln 50 / 0.12 s: the longest flight
    for (let cents = 100; cents <= 5000; cents += 7) {
      const m = cents / 100;
      expect(L.crashMultAt(L.crashMsFor(m))).toBeCloseTo(m, 9);
    }
    for (let ms = 0; ms <= 32000; ms += 250) expect(L.crashMsFor(L.crashMultAt(ms))).toBeCloseTo(ms, 6);
    let prev = 0;
    for (let ms = 0; ms <= 33000; ms += 100) {
      const m = L.crashMultAt(ms);
      expect(m).toBeGreaterThan(prev);
      prev = m;
    }
  });
});

// ------------------------------------------------------------------ plinko
describe('plinko', () => {
  it('path has 12 fair moves and the slot is the number of right moves', () => {
    for (let mask = 0; mask < 4096; mask += 13) {
      const bits = Array.from({ length: 12 }, (_, i) => (mask >> i) & 1);
      const r = scripted(bits);
      const p = L.plinkoPath(r);
      expect(p).toEqual(bits);
      expect(r.used()).toBe(12);
      expect(L.plinkoSlot(p)).toBe(bits.reduce((a, b) => a + b, 0));
    }
    expect(L.plinkoSlot(new Array(12).fill(0))).toBe(0);
    expect(L.plinkoSlot(new Array(12).fill(1))).toBe(12);
    expect(() => L.plinkoPath(scripted([2]))).toThrow(); // asked for int(2)
  });

  it('multipliers for all 13 slots, both risks, symmetric', () => {
    const low = [8, 3, 1.6, 1.3, 1.1, 1, 0.5, 1, 1.1, 1.3, 1.6, 3, 8];
    const high = [100, 20, 6, 2, 0.7, 0.4, 0.3, 0.4, 0.7, 2, 6, 20, 100];
    for (let s = 0; s <= 12; s++) {
      expect(L.plinkoMult('low', s)).toBe(low[s]);
      expect(L.plinkoMult('high', s)).toBe(high[s]);
      expect(L.plinkoMult('low', s)).toBe(L.plinkoMult('low', 12 - s));
      expect(L.plinkoMult('high', s)).toBe(L.plinkoMult('high', 12 - s));
    }
  });
});

// ------------------------------------------------------------------ duck race
describe('duck race', () => {
  it('the 100 equally likely rolls give 30/22/18/14/10/6 wins', () => {
    const wins = [0, 0, 0, 0, 0, 0];
    const bounds = [30, 52, 70, 84, 94, 100];
    for (let x = 0; x < 100; x++) {
      const w = L.duckWinner(scripted([x]));
      expect(w).toBe(bounds.findIndex((b) => x < b));
      wins[w]++;
    }
    expect(wins).toEqual([30, 22, 18, 14, 10, 6]);
    expect(() => L.duckWinner(scripted([100]))).toThrow(); // asked for int(100)
  });

  it('pays only the winning duck', () => {
    const ret = [3.2, 4.3, 5.3, 6.8, 9.5, 16];
    for (let b = 0; b < 6; b++) for (let w = 0; w < 6; w++) expect(L.duckMult(b, w)).toBe(b === w ? ret[b] : 0);
  });
});

// ------------------------------------------------------------------ baccarat
describe('baccarat', () => {
  it('card values and scores', () => {
    const want = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 0, 0, 0];
    for (let r = 1; r <= 13; r++) for (let s = 0; s < 4; s++) expect(L.baccCardValue(card(r, s))).toBe(want[r]);
    expect(L.baccScore(hand(7, 8))).toBe(5);
    expect(L.baccScore(hand(K, Q))).toBe(0);
    expect(L.baccScore(hand(9, 9, 9))).toBe(7);
    expect(L.baccScore(hand(A, K))).toBe(1);
    expect(L.baccScore(hand(5, 5))).toBe(0);
    expect(L.baccScore(hand(4, 5))).toBe(9);
    expect(L.baccScore([])).toBe(0);
  });

  it('banker third-card table: every banker total x every player third card', () => {
    // rows = banker total 0..7, columns = player third card value 0..9 ('1' = banker draws)
    const table = [
      '1111111111', // 0
      '1111111111', // 1
      '1111111111', // 2
      '1111111101', // 3: unless T = 8
      '0011111100', // 4: T 2-7
      '0000111100', // 5: T 4-7
      '0000001100', // 6: T 6-7
      '0000000000', // 7: never
    ];
    for (let b = 0; b <= 7; b++) {
      for (let t = 0; t <= 9; t++) {
        expect(L.baccBankerDraws(b, t), `banker ${b}, T=${t}`).toBe(table[b][t] === '1');
      }
      // player stood: banker draws on 0-5
      expect(L.baccBankerDraws(b, null), `banker ${b}, player stood`).toBe(b <= 5);
    }
  });

  // deal order: P1, B1, P2, B2, [P3], [B3]
  const deal = (cards: number[]) => {
    const d = deck(cards.map((r, i) => card(r, i % 4)));
    const out = L.baccDeal(d.draw);
    return { ...out, drawn: d.count(), p: L.baccScore(out.P), b: L.baccScore(out.B) };
  };

  it('naturals: nobody draws when either side has 8 or 9', () => {
    let r = deal([4, 2, 5, 3]); // P 9, B 5
    expect(r).toMatchObject({ drawn: 4, p: 9, b: 5, win: 'P' });
    r = deal([2, 4, 3, 4]); // P 5, B 8: player may not draw
    expect(r).toMatchObject({ drawn: 4, p: 5, b: 8, win: 'B' });
    r = deal([K, 9, Q, K]); // P 0, B 9
    expect(r).toMatchObject({ drawn: 4, p: 0, b: 9, win: 'B' });
    r = deal([4, 9, 4, K]); // P 8, B 9
    expect(r).toMatchObject({ drawn: 4, p: 8, b: 9, win: 'B' });
    r = deal([4, 5, 4, 3]); // 8 v 8
    expect(r).toMatchObject({ drawn: 4, p: 8, b: 8, win: 'T' });
    r = deal([8, 2, K, A]); // P 8, B 3: banker may not draw
    expect(r).toMatchObject({ drawn: 4, p: 8, b: 3, win: 'P' });
  });

  it('player stands on 6-7; banker then draws on 0-5 and stands on 6-7', () => {
    let r = deal([3, 2, 3, 3, 4]); // P 6 stands, B 5 draws 4 -> 9
    expect(r).toMatchObject({ drawn: 5, p: 6, b: 9, win: 'B' });
    expect(r.P.length).toBe(2);
    expect(r.B.length).toBe(3);
    r = deal([3, 3, 4, 3]); // P 7 stands, B 6 stands
    expect(r).toMatchObject({ drawn: 4, p: 7, b: 6, win: 'P' });
    r = deal([3, 3, 3, 4]); // P 6, B 7
    expect(r).toMatchObject({ drawn: 4, p: 6, b: 7, win: 'B' });
    r = deal([3, K, 3, Q, 6]); // P 6 stands, B 0 draws 6 -> tie
    expect(r).toMatchObject({ drawn: 5, p: 6, b: 6, win: 'T' });
    r = deal([4, 2, 3, 2, K]); // P 7 stands, B 4 draws K -> 4
    expect(r).toMatchObject({ drawn: 5, p: 7, b: 4, win: 'P' });
  });

  it('player draws on 0-5; banker follows the table', () => {
    let r = deal([2, 2, 3, A, 8]); // P 5 draws 8 -> 3; B 3 with T=8 stands
    expect(r).toMatchObject({ drawn: 5, p: 3, b: 3, win: 'T' });
    r = deal([2, 2, 3, A, 9, 5]); // P 5 draws 9 -> 4; B 3 with T=9 draws 5 -> 8
    expect(r).toMatchObject({ drawn: 6, p: 4, b: 8, win: 'B' });
    r = deal([K, 3, K, 3, 6, 2]); // P 0 draws 6 -> 6; B 6 with T=6 draws 2 -> 8
    expect(r).toMatchObject({ drawn: 6, p: 6, b: 8, win: 'B' });
    r = deal([K, 3, K, 3, 5]); // P 0 draws 5; B 6 with T=5 stands
    expect(r).toMatchObject({ drawn: 5, p: 5, b: 6, win: 'B' });
    r = deal([K, 3, K, 4, 9]); // P 0 draws 9 -> 9; B 7 never draws
    expect(r).toMatchObject({ drawn: 5, p: 9, b: 7, win: 'P' });
    r = deal([K, 2, Q, 2, A]); // P 0 draws A -> 1; B 4 with T=1 stands
    expect(r).toMatchObject({ drawn: 5, p: 1, b: 4, win: 'B' });
    r = deal([K, 2, Q, 2, 2, 7]); // B 4 with T=2 draws 7 -> 1
    expect(r).toMatchObject({ drawn: 6, p: 2, b: 1, win: 'P' });
    r = deal([K, 2, Q, 3, 3]); // B 5 with T=3 stands
    expect(r).toMatchObject({ drawn: 5, p: 3, b: 5, win: 'B' });
    r = deal([K, 2, Q, 3, 4, 5]); // B 5 with T=4 draws 5 -> 0
    expect(r).toMatchObject({ drawn: 6, p: 4, b: 0, win: 'P' });
    r = deal([K, K, Q, 2, 10, J]); // P 0 draws 10 (T=0) -> 0; B 2 always draws -> 2
    expect(r).toMatchObject({ drawn: 6, p: 0, b: 2, win: 'B' });
    r = deal([K, K, Q, 4, J]); // T=0 with banker 4: stands
    expect(r).toMatchObject({ drawn: 5, p: 0, b: 4, win: 'B' });
  });

  it('scripted deals for every two-card total pair and third card follow the brief', () => {
    // card ranks giving a two-card total: (K, t) for t >= 1, (K, Q) for 0
    const two = (t: number): [number, number] => [K, t === 0 ? Q : t];
    for (let p0 = 0; p0 <= 9; p0++) for (let b0 = 0; b0 <= 9; b0++) for (let t = 0; t <= 9; t++) {
      const [p1, p2] = two(p0);
      const [b1, b2] = two(b0);
      const third = t === 0 ? J : t;
      const r = deal([p1, b1, p2, b2, third, 9]);
      let wantP = p0;
      let wantB = b0;
      let wantDrawn = 4;
      if (p0 < 8 && b0 < 8) {
        if (p0 <= 5) {
          wantP = (p0 + t) % 10;
          wantDrawn = 5;
          const bankerDraws =
            b0 <= 2 ? true : b0 === 3 ? t !== 8 : b0 === 4 ? t >= 2 && t <= 7 : b0 === 5 ? t >= 4 && t <= 7 : b0 === 6 ? t === 6 || t === 7 : false;
          if (bankerDraws) {
            wantB = (b0 + 9) % 10;
            wantDrawn = 6;
          }
        } else if (b0 <= 5) {
          // player stood: the fifth card goes to the banker
          wantB = (b0 + t) % 10;
          wantDrawn = 5;
        }
      }
      const wantWin = wantP > wantB ? 'P' : wantB > wantP ? 'B' : 'T';
      expect(r, `P ${p0}, B ${b0}, next card ${t}`).toMatchObject({ drawn: wantDrawn, p: wantP, b: wantB, win: wantWin });
    }
  });

  it('returns: Player 2x, Banker 1.95x, Tie 9x; a tie returns Player and Banker bets', () => {
    expect(L.baccMult('P', 'P')).toBe(2);
    expect(L.baccMult('P', 'B')).toBe(0);
    expect(L.baccMult('P', 'T')).toBe(1);
    expect(L.baccMult('B', 'B')).toBe(1.95);
    expect(L.baccMult('B', 'P')).toBe(0);
    expect(L.baccMult('B', 'T')).toBe(1);
    expect(L.baccMult('T', 'T')).toBe(9);
    expect(L.baccMult('T', 'P')).toBe(0);
    expect(L.baccMult('T', 'B')).toBe(0);
    expect(L.payout(100, L.baccMult('B', 'B'))).toBe(195);
    expect(L.payout(10, L.baccMult('B', 'B'))).toBe(19); // 19.5 rounds down
  });
});

// ------------------------------------------------------------------ keno
describe('keno', () => {
  it('pick validation: exactly 4 different integers in 1..40', () => {
    expect(L.isKenoPick([1, 2, 3, 4])).toBe(true);
    expect(L.isKenoPick([40, 1, 20, 7])).toBe(true);
    expect(L.isKenoPick([1, 2, 3])).toBe(false);
    expect(L.isKenoPick([1, 2, 3, 4, 5])).toBe(false);
    expect(L.isKenoPick([])).toBe(false);
    expect(L.isKenoPick([1, 1, 2, 3])).toBe(false);
    expect(L.isKenoPick([0, 1, 2, 3])).toBe(false);
    expect(L.isKenoPick([1, 2, 3, 41])).toBe(false);
    expect(L.isKenoPick([1, 2, 3, -4])).toBe(false);
    expect(L.isKenoPick([1, 2, 3, 4.5])).toBe(false);
    expect(L.isKenoPick([1, 2, 3, NaN])).toBe(false);
    expect(L.isKenoPick([1, 2, 3, '4'])).toBe(false);
    expect(L.isKenoPick([1, 2, 3, null])).toBe(false);
    expect(L.isKenoPick('1234')).toBe(false);
    expect(L.isKenoPick(null)).toBe(false);
    expect(L.isKenoPick(undefined)).toBe(false);
    expect(L.isKenoPick({ length: 4, 0: 1, 1: 2, 2: 3, 3: 4 })).toBe(false);
  });

  it('matches and returns', () => {
    const draw = [3, 7, 11, 15, 19, 23, 27, 31, 35, 39];
    expect(L.kenoMatches([3, 7, 11, 15], draw)).toBe(4);
    expect(L.kenoMatches([3, 7, 11, 16], draw)).toBe(3);
    expect(L.kenoMatches([39, 1, 35, 2], draw)).toBe(2);
    expect(L.kenoMatches([1, 2, 4, 31], draw)).toBe(1);
    expect(L.kenoMatches([1, 2, 4, 5], draw)).toBe(0);
    expect(L.kenoMult(4)).toBe(100);
    expect(L.kenoMult(3)).toBe(9);
    expect(L.kenoMult(2)).toBe(1.8);
    expect(L.kenoMult(1)).toBe(0);
    expect(L.kenoMult(0)).toBe(0);
    expect(L.kenoMult(5)).toBe(0);
    expect(L.kenoMult(-1)).toBe(0);
  });

  it('draw is 10 different numbers from 1..40; quick pick is a valid sorted pick', () => {
    const rng = cryptoRng();
    const seen = new Set<number>();
    for (let i = 0; i < 5000; i++) {
      const d = L.kenoDraw(rng);
      expect(d.length).toBe(10);
      expect(new Set(d).size).toBe(10);
      for (const n of d) {
        expect(Number.isInteger(n) && n >= 1 && n <= 40).toBe(true);
        seen.add(n);
      }
      const q = L.kenoQuickPick(rng);
      expect(L.isKenoPick(q)).toBe(true);
      expect(q.slice().sort((a, b) => a - b)).toEqual(q);
    }
    expect(seen.size).toBe(40);
    // scripted: always index 0 -> first ten numbers in order
    const zero: Rng = { int: () => 0, float: () => 0 };
    expect(L.kenoDraw(zero)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

// ------------------------------------------------------------------ mines
describe('mines', () => {
  it('hand-computed values', () => {
    expect(L.minesMult(0, 3)).toBe(1);
    expect(L.minesMult(1, 3)).toBe(1.1); // 97 * 25/22 = 110.22
    expect(L.minesMult(1, 5)).toBe(1.21); // 97 * 25/20 = 121.25
    expect(L.minesMult(1, 10)).toBe(1.61); // 97 * 25/15 = 161.67
    expect(L.minesMult(2, 3)).toBe(1.25); // 97 * 600/462 = 125.97
    expect(L.minesMult(2, 10)).toBe(2.77); // 97 * 600/210 = 277.14
    expect(L.minesMult(22, 3)).toBe(2231); // 97 * C(25,22) = 97 * 2300
    expect(L.minesMult(20, 5)).toBe(51536.1); // 97 * 53130
    expect(L.minesMult(15, 10)).toBe(3170697.2); // 97 * 3268760
  });

  it('formula floor(100 * 0.97 * C(25,k) / C(25-m,k)) / 100 for every valid k', () => {
    for (const m of [3, 5, 10]) {
      let prev = 1;
      for (let k = 1; k <= 25 - m; k++) {
        const cents = (97n * binom(25, k)) / binom(25 - m, k);
        const got = L.minesMult(k, m);
        expect(got, `k=${k}, m=${m}`).toBe(Number(cents) / 100);
        expect(Math.round(got * 100)).toBe(Number(cents));
        expect(got).toBeGreaterThan(prev);
        prev = got;
        // float cross-check, independent of BigInt
        let f = 0.97;
        for (let i = 0; i < k; i++) f *= (25 - i) / (25 - m - i);
        expect(Math.abs(got - f)).toBeLessThan(0.0100001 + f * 1e-12);
        expect(got).toBeLessThanOrEqual(f * (1 + 1e-12));
      }
      expect(() => L.minesMult(25 - m + 1, m)).toThrow();
      expect(() => L.minesMult(25, m)).toThrow();
    }
  });

  it('mine placement: m different tiles in 0..24, sorted', () => {
    const rng = cryptoRng();
    const hits = new Array<number>(25).fill(0);
    for (const m of [3, 5, 10]) {
      for (let i = 0; i < 3000; i++) {
        const mines = L.minesPlace(m, rng);
        expect(mines.length).toBe(m);
        expect(new Set(mines).size).toBe(m);
        for (let j = 0; j < m; j++) {
          expect(Number.isInteger(mines[j]) && mines[j] >= 0 && mines[j] <= 24).toBe(true);
          if (j > 0) expect(mines[j]).toBeGreaterThan(mines[j - 1]);
          hits[mines[j]]++;
        }
      }
    }
    expect(hits.every((h) => h > 0)).toBe(true);
  });
});

// ------------------------------------------------------------------ cursed tower
describe('cursed tower', () => {
  it('hand-computed values', () => {
    expect(L.towerMult(0, 2)).toBe(1);
    expect(L.towerMult(1, 2)).toBe(1.94);
    expect(L.towerMult(2, 2)).toBe(3.88);
    expect(L.towerMult(8, 2)).toBe(248.32); // 97 * 256
    expect(L.towerMult(1, 3)).toBe(1.45); // 145.5
    expect(L.towerMult(2, 3)).toBe(2.18); // 218.25
    expect(L.towerMult(8, 3)).toBe(24.86); // 97 * 6561/256 = 2486.004
    expect(L.towerMult(1, 4)).toBe(1.29); // 129.33
    expect(L.towerMult(2, 4)).toBe(1.72); // 172.44
    expect(L.towerMult(8, 4)).toBe(9.68); // 97 * 65536/6561 = 968.906
  });

  it('formula floor(100 * 0.97 * (n/(n-1))^k) / 100 for every row and difficulty', () => {
    for (const n of [4, 3, 2]) {
      let num = 1n;
      let den = 1n;
      let prev = 1;
      for (let k = 1; k <= 8; k++) {
        num *= BigInt(n);
        den *= BigInt(n - 1);
        const cents = (97n * num) / den;
        const got = L.towerMult(k, n);
        expect(got, `k=${k}, n=${n}`).toBe(Number(cents) / 100);
        expect(got).toBeGreaterThan(prev);
        prev = got;
        const f = 0.97 * Math.pow(n / (n - 1), k);
        expect(Math.abs(got - f)).toBeLessThan(0.0100001);
      }
    }
  });

  it('exactly one trap per row, 8 rows, trap index inside the row', () => {
    const rng = cryptoRng();
    for (const n of [4, 3, 2]) {
      const seen = new Set<number>();
      for (let i = 0; i < 2000; i++) {
        const t = L.towerTraps(n, rng);
        expect(t.length).toBe(8);
        for (const x of t) {
          expect(Number.isInteger(x) && x >= 0 && x < n).toBe(true);
          seen.add(x);
        }
      }
      expect(seen.size).toBe(n);
    }
    const r = scripted([1, 0, 1, 0, 1, 0, 1, 0]);
    expect(L.towerTraps(2, r)).toEqual([1, 0, 1, 0, 1, 0, 1, 0]);
    expect(r.used()).toBe(8);
  });
});

// ------------------------------------------------------------------ money wheel
describe('money wheel', () => {
  it('50 segments: Grey 24, Blue 12, Green 8, Purple 4, Gold 2', () => {
    expect(L.WHEEL_LAYOUT.length).toBe(50);
    const counts = [0, 0, 0, 0, 0];
    for (const c of L.WHEEL_LAYOUT) counts[c]++;
    expect(counts).toEqual([24, 12, 8, 4, 2]);
  });

  it('colours are spread: no two adjacent segments share a non-grey colour, rare colours far apart', () => {
    const n = 50;
    for (let i = 0; i < n; i++) {
      const a = L.WHEEL_LAYOUT[i];
      const b = L.WHEEL_LAYOUT[(i + 1) % n];
      if (a !== 0) expect(a === b, `segments ${i} and ${(i + 1) % n}`).toBe(false);
    }
    // never three greys in a row
    for (let i = 0; i < n; i++) {
      const g = [0, 1, 2].every((d) => L.WHEEL_LAYOUT[(i + d) % n] === 0);
      expect(g, `three greys from ${i}`).toBe(false);
    }
    // minimum circular gap between two segments of the same colour
    const minGap = (color: number): number => {
      const idx = L.WHEEL_LAYOUT.map((c, i) => (c === color ? i : -1)).filter((i) => i >= 0);
      let g = n;
      for (let i = 0; i < idx.length; i++) {
        const d = (idx[(i + 1) % idx.length] - idx[i] + n) % n;
        g = Math.min(g, d);
      }
      return g;
    };
    expect(minGap(4)).toBe(25); // the two golds are opposite each other
    expect(minGap(3)).toBeGreaterThanOrEqual(10);
    expect(minGap(2)).toBeGreaterThanOrEqual(5);
    expect(minGap(1)).toBeGreaterThanOrEqual(2);
  });

  it('pays the colour of the segment only', () => {
    const ret = [2, 4, 6, 12, 24];
    for (let seg = 0; seg < 50; seg++) {
      for (let c = 0; c < 5; c++) {
        expect(L.wheelMult(c, seg)).toBe(L.WHEEL_LAYOUT[seg] === c ? ret[c] : 0);
      }
      expect(L.wheelSpin(scripted([seg]))).toBe(seg);
    }
    expect(() => L.wheelSpin(scripted([50]))).toThrow(); // asked for int(50)
  });
});

// ------------------------------------------------------------------ higher or lower
describe('higher or lower', () => {
  it('options for every rank', () => {
    for (let r = 1; r <= 13; r++) {
      const o = L.hiloOptions(r);
      expect(o.length).toBe(2);
      if (r === 1) {
        expect(o.map((x) => x.o)).toEqual(['hi', 'same']);
        expect(o[0].p).toBe(12 / 13);
        expect(o[1].p).toBe(1 / 13);
        expect(o[0].label).toBe('Higher');
        expect(o[1].label).toBe('Same');
      } else if (r === 13) {
        expect(o.map((x) => x.o)).toEqual(['lo', 'same']);
        expect(o[0].p).toBe(12 / 13);
        expect(o[1].p).toBe(1 / 13);
        expect(o[0].label).toBe('Lower');
        expect(o[1].label).toBe('Same');
      } else {
        expect(o.map((x) => x.o)).toEqual(['hi', 'lo']);
        expect(o[0].p).toBe((14 - r) / 13);
        expect(o[1].p).toBe(r / 13);
        expect(o[0].label.toLowerCase()).toContain('higher or same');
        expect(o[1].label.toLowerCase()).toContain('lower or same');
      }
    }
  });

  it('win rule for all 13 x 13 x offered choices, and the stated probability equals the win count / 13', () => {
    for (let r = 1; r <= 13; r++) {
      for (const opt of L.hiloOptions(r)) {
        let wins = 0;
        for (let next = 1; next <= 13; next++) {
          let want: boolean;
          if (opt.o === 'same') want = next === r;
          else if (r === 1) want = next > 1; // Ace: strictly higher
          else if (r === 13) want = next < 13; // King: strictly lower
          else want = opt.o === 'hi' ? next >= r : next <= r;
          expect(L.hiloWins(opt.o, r, next), `rank ${r}, ${opt.o}, next ${next}`).toBe(want);
          if (want) wins++;
        }
        expect(wins).toBe(Math.round(opt.p * 13));
        expect(Math.abs(opt.p - wins / 13)).toBeLessThan(1e-15);
        expect(L.hiloStep(r, opt.o)).toBeCloseTo((0.98 * 13) / wins, 12);
      }
    }
  });

  it('choices that are not offered never win or are refused', () => {
    for (let next = 1; next <= 13; next++) {
      expect(L.hiloWins('lo', 1, next)).toBe(false);
      expect(L.hiloWins('hi', 13, next)).toBe(false);
    }
    expect(() => L.hiloStep(1, 'lo')).toThrow();
    expect(() => L.hiloStep(13, 'hi')).toThrow();
    for (let r = 2; r <= 12; r++) expect(() => L.hiloStep(r, 'same')).toThrow();
    expect(() => L.hiloStep(5, 'x' as L.HiloChoice)).toThrow();
  });

  it('step multipliers: spot values', () => {
    expect(L.hiloStep(1, 'hi')).toBeCloseTo(1.0616666667, 9); // 0.98 * 13/12
    expect(L.hiloStep(1, 'same')).toBeCloseTo(12.74, 12);
    expect(L.hiloStep(13, 'lo')).toBeCloseTo(1.0616666667, 9);
    expect(L.hiloStep(13, 'same')).toBeCloseTo(12.74, 12);
    expect(L.hiloStep(7, 'hi')).toBeCloseTo(1.82, 12); // 0.98 * 13/7
    expect(L.hiloStep(7, 'lo')).toBeCloseTo(1.82, 12);
    expect(L.hiloStep(2, 'hi')).toBeCloseTo(1.0616666667, 9);
    expect(L.hiloStep(2, 'lo')).toBeCloseTo(6.37, 12);
    expect(L.hiloStep(12, 'hi')).toBeCloseTo(6.37, 12);
    expect(L.hiloStep(12, 'lo')).toBeCloseTo(1.0616666667, 9);
    expect(L.payout(100, L.hiloStep(7, 'hi'))).toBe(182);
    expect(L.payout(100, L.hiloStep(1, 'same'))).toBe(1274);
  });

  it('rank draw is uniform over 1..13', () => {
    for (let v = 0; v < 13; v++) expect(L.hiloRank(scripted([v]))).toBe(v + 1);
    expect(() => L.hiloRank(scripted([13]))).toThrow(); // asked for int(13)
  });
});

// ------------------------------------------------------------------ run helpers
describe('floors, bets and loan', () => {
  it('each floor offers 6 different games with at least one shared and one solo game', () => {
    const rng = cryptoRng();
    const seen = new Map<string, number>();
    let sharedMin = 6;
    let soloMin = 6;
    const N = 30000;
    for (let i = 0; i < N; i++) {
      const g = L.pickFloorGames(rng);
      expect(g.length).toBe(6);
      expect(new Set(g).size).toBe(6);
      let shared = 0;
      for (const id of g) {
        expect(GAME_IDS.includes(id)).toBe(true);
        if (GAME_INFO[id].shared) shared++;
        seen.set(id, (seen.get(id) ?? 0) + 1);
      }
      sharedMin = Math.min(sharedMin, shared);
      soloMin = Math.min(soloMin, 6 - shared);
    }
    expect(sharedMin).toBeGreaterThanOrEqual(1);
    expect(soloMin).toBeGreaterThanOrEqual(1);
    expect(soloMin).toBe(1); // the constraint is not stricter than needed
    expect(seen.size).toBe(12);
    // every game appears in a healthy share of floors (unconstrained share would be 50%)
    for (const [id, c] of seen) expect(c / N, id).toBeGreaterThan(0.4);
    for (const [id, c] of seen) expect(c / N, id).toBeLessThan(0.6);
  });

  it('an all-shared first pick is rejected and re-drawn', () => {
    // A Fisher-Yates driven by int(i+1) = i leaves the list in its original order.
    const sharedFirst = GAME_IDS.filter((g) => GAME_INFO[g].shared);
    expect(sharedFirst.length).toBeGreaterThanOrEqual(6); // otherwise the constraint is automatic
    let calls = 0;
    const real = cryptoRng();
    // first shuffle: force the order to start with six shared games by trying identity-like picks
    const firstSix = GAME_IDS.slice(0, 6);
    const identity: Rng = {
      int(n: number): number {
        calls++;
        return calls <= 11 ? n - 1 : real.int(n);
      },
      float: () => 0,
    };
    const g = L.pickFloorGames(identity);
    expect(g.some((x) => GAME_INFO[x].shared) && g.some((x) => !GAME_INFO[x].shared)).toBe(true);
    if (firstSix.every((x) => GAME_INFO[x].shared) || firstSix.every((x) => !GAME_INFO[x].shared)) {
      expect(calls).toBeGreaterThan(11); // the identity order was invalid, so a second shuffle happened
    } else {
      expect(g).toEqual(firstSix);
    }
  });

  it('minimum bet by floor: $10, $25, $100, $250, three days each', () => {
    const want = [10, 10, 10, 25, 25, 25, 100, 100, 100, 250, 250, 250];
    for (let day = 1; day <= 12; day++) {
      expect(L.floorOfDay(day)).toBe(Math.floor((day - 1) / 3));
      expect(L.minBetForDay(day)).toBe(want[day - 1]);
    }
  });

  it('maximum single bet = max(minimum bet, 50% of the bank)', () => {
    expect(L.maxBetFor(1000, 10)).toBe(500);
    expect(L.maxBetFor(1001, 10)).toBe(500);
    expect(L.maxBetFor(101, 10)).toBe(50);
    expect(L.maxBetFor(21, 10)).toBe(10);
    expect(L.maxBetFor(20, 10)).toBe(10);
    expect(L.maxBetFor(15, 10)).toBe(10);
    expect(L.maxBetFor(0, 10)).toBe(10);
    expect(L.maxBetFor(51, 25)).toBe(25);
    expect(L.maxBetFor(52, 25)).toBe(26);
    expect(L.maxBetFor(999, 250)).toBe(499);
    expect(L.maxBetFor(400, 250)).toBe(250);
    expect(L.maxBetFor(1_000_001, 250)).toBe(500_000);
    for (let bank = 0; bank <= 3000; bank++) {
      for (const min of [10, 25, 100, 250]) {
        expect(L.maxBetFor(bank, min)).toBe(Math.max(min, (bank - (bank % 2)) / 2));
      }
    }
  });

  it('emergency loan: receive 50% of the quota, owe that plus 20%', () => {
    expect(L.loanAmount(300)).toEqual({ receive: 150, owe: 180 });
    expect(L.loanAmount(500)).toEqual({ receive: 250, owe: 300 });
    expect(L.loanAmount(1200)).toEqual({ receive: 600, owe: 720 });
    expect(L.loanAmount(28000)).toEqual({ receive: 14000, owe: 16800 });
    expect(L.loanAmount(255)).toEqual({ receive: 127, owe: 152 }); // 300 after a Bribe: 127.5 and 25.4 round down
    expect(L.loanAmount(1)).toEqual({ receive: 0, owe: 0 });
    expect(L.loanAmount(0)).toEqual({ receive: 0, owe: 0 });
    for (const q of CFG.initialQuotas) {
      const l = L.loanAmount(q);
      expect(l.receive).toBe(Math.floor(q / 2));
      expect(l.owe * 10).toBe(l.receive * 12); // exactly +20% for the brief's quotas
    }
    for (const q of CFG.quotas) { // tuned quotas are small: the 20% rounds down to whole dollars
      const l = L.loanAmount(q);
      expect(l.receive).toBe(Math.floor(q / 2));
      expect(l.owe).toBe(l.receive + Math.floor(l.receive / 5));
    }
    // integer arithmetic reference for every quota up to 60000 (float 0.2 must not misround)
    for (let q = 0; q <= 60000; q++) {
      const receive = (q - (q % 2)) / 2;
      const owe = receive + (receive - (receive % 5)) / 5;
      const l = L.loanAmount(q);
      if (l.receive !== receive || l.owe !== owe) throw new Error(`loanAmount(${q}) = ${JSON.stringify(l)}`);
    }
  });
});

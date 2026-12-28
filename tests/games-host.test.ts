// The 12 station modules driven through the host engine: real bets against the
// shared bank, results forced through the scripted rng, and the bank delta
// checked against the rules of the brief (payout = floor(stake x return)).
import { describe, expect, it } from 'vitest';
import { CFG, type GameId } from '../src/config';
import {
  LOCAL, Rig, casino, duckRoll, kenoDrawScript, kenoQuickScript, minesScript, openStakes, shoeScript, slotStrip, uForCrash,
} from './helpers';

const yes = (a: any): void => { expect(a, 'no ack').toBeTruthy(); expect(a.ok, a.err).toBe(true); };
const no = (a: any): void => { expect(a, 'no ack').toBeTruthy(); expect(a.ok).toBe(false); expect(typeof a.err).toBe('string'); };
/** floor(stake x return) with the return given in exact hundredths. */
const pay = (stake: number, cents: number): number => Math.floor((stake * cents) / 100);
/** floor(stake x return) for a return with at most 2 decimals. */
const payX = (stake: number, mult: number): number => pay(stake, Math.round(mult * 100));
/** The multiplier the brief gives a crash cash-out after `ms` of flight: exp(0.12 * s), floored to 2 decimals (in hundredths). */
const crashCents = (ms: number): number => Math.floor(Math.exp(0.12 * (ms / 1000)) * 100 + 1e-9);
/** Mines: floor(100 * 0.97 * C(25,k) / C(25-m,k)) in hundredths, exact. */
function minesCents(k: number, m: number): number {
  let num = 97n;
  let den = 1n;
  for (let i = 0; i < k; i++) { num *= BigInt(25 - i); den *= BigInt(25 - m - i); }
  return Number(num / den);
}
/** Tower: floor(100 * 0.97 * (n/(n-1))^k) in hundredths, exact. */
function towerCents(k: number, n: number): number {
  return Number((97n * BigInt(n) ** BigInt(k)) / BigInt(n - 1) ** BigInt(k));
}
const A = 1, K = 13;
const fill = (g: GameId): GameId[] => {
  const rest: GameId[] = (['slots', 'mines', 'tower', 'hilo', 'plinko', 'roulette'] as GameId[]).filter((x) => x !== g);
  return [g, ...rest.slice(0, 5)];
};
/** n players, all seated at station 0 which is game g. */
function table(g: GameId, n: number, duck = 0): Rig {
  const r = casino(n, fill(g), duck);
  for (let s = 0; s < n; s++) yes(r.goto(s, 0));
  r.step = 0;
  return r;
}
const confirmAll = (r: Rig, n: number): void => { for (let s = 0; s < n; s++) r.game(s, 'confirm'); };

// =====================================================================================
describe('shared rounds: betting window and early start', () => {
  it('the round starts 10 s after the FIRST bet; later bets do not extend the window', () => {
    const r = table('roulette', 3);
    const t = r.now;
    yes(r.game(0, 'bet', { key: 'red', amt: 10 }));
    expect(r.pub(0)).toMatchObject({ ph: 'bet', end: t + 10_000 });
    r.advance(5000);
    yes(r.game(1, 'bet', { key: 'black', amt: 10 }));
    expect(r.pub(0).end).toBe(t + 10_000);
    r.advance(4900);
    expect(r.pub(0).ph).toBe('bet');
    yes(r.game(2, 'bet', { key: 'n0', amt: 10 })); // last-moment bet still gets in
    r.rng.push(0);
    r.advance(100);
    expect(r.pub(0)).toMatchObject({ ph: 'run', res: 0, t0: t + 10_000 });
    no(r.game(2, 'bet', { key: 'n1', amt: 10 }));
    r.advance(CFG.roulette.spinSeconds * 1000);
    expect(r.pub(0).ph).toBe('res');
    expect(r.bank).toBe(1000 - 30 + 360);
    no(r.game(2, 'bet', { key: 'n1', amt: 10 })); // results are on screen for a moment
    r.advance(CFG.time.resultHold * 1000);
    expect(r.pub(0)).toMatchObject({ ph: 'idle', bets: [], res: null });
    yes(r.game(2, 'bet', { key: 'n1', amt: 10 }));
  });

  it('early start only when EVERYONE at the table has confirmed (bettors or not); players elsewhere do not count', () => {
    const r = casino(4, fill('roulette'));
    r.goto(0, 0); r.goto(1, 0); r.goto(2, 0); r.goto(3, 1); // player 3 is at another table
    r.step = 0;
    no(r.game(0, 'confirm')); // nothing to confirm yet
    yes(r.game(0, 'bet', { key: 'red', amt: 10 }));
    yes(r.game(0, 'confirm'));
    expect(r.pub(0)).toMatchObject({ ph: 'bet', conf: [0] });
    yes(r.game(1, 'bet', { key: 'red', amt: 10 }));
    yes(r.game(1, 'confirm'));
    expect(r.pub(0).ph).toBe('bet'); // player 2 stands at the table and has not confirmed
    r.rng.push(1);
    yes(r.game(2, 'confirm'));
    expect(r.pub(0)).toMatchObject({ ph: 'run', res: 1 });
    r.advance(CFG.roulette.spinSeconds * 1000);
    expect(r.bank).toBe(1000 - 20 + 40);
  });

  it('when the last unconfirmed player walks away or disconnects, the round starts', () => {
    for (const how of ['leave', 'disconnect']) {
      const r = table('roulette', 3);
      yes(r.game(0, 'bet', { key: 'red', amt: 10 }));
      yes(r.game(0, 'confirm'));
      yes(r.game(1, 'confirm'));
      expect(r.pub(0).ph).toBe('bet');
      r.rng.push(2);
      if (how === 'leave') yes(r.act(2, 'leave')); else r.engine.onDisconnect('c2');
      expect(r.pub(0).ph, how).toBe('run');
    }
  });

  it('clearing every bet closes the window again and refunds the chips', () => {
    const r = table('roulette', 2);
    yes(r.game(0, 'bet', { key: 'red', amt: 100 }));
    yes(r.game(0, 'bet', { key: 'n3', amt: 50 }));
    yes(r.game(1, 'bet', { key: 'n4', amt: 50 }));
    expect([r.bank, r.stakes]).toEqual([800, 200]);
    yes(r.game(0, 'clear'));
    expect([r.bank, r.stakes]).toEqual([950, 50]);
    expect(r.pub(0).ph).toBe('bet');
    yes(r.game(1, 'clear'));
    expect([r.bank, r.stakes]).toEqual([1000, 0]);
    expect(r.pub(0).ph).toBe('idle');
    r.advance(11_000);
    expect(r.pub(0).ph).toBe('idle');
    expect(r.bank).toBe(1000);
  });

  it('solo games need no window: the bet is live at once', () => {
    const r = casino(1, ['slots', 'mines', 'tower', 'hilo', 'plinko', 'roulette']);
    r.goto(0, 0);
    yes(r.game(0, 'spin', { amt: 10 }));
    expect(r.pub(0).ses[0]).toMatchObject({ a: 10, done: false });
    r.goto(0, 1);
    yes(r.game(0, 'start', { amt: 10, mines: 3 }));
    expect(r.pub(1).ses[0]).toMatchObject({ a: 10, over: null, open: [] });
    r.goto(0, 4);
    yes(r.game(0, 'drop', { amt: 10, risk: 'low' }));
    expect(r.pub(4).balls).toHaveLength(1);
  });
});

// =====================================================================================
describe('blackjack', () => {
  /** Seat n players with their stakes, script the shoe and deal. */
  function deal(ranks: number[], stakes: number[] = [100]): Rig {
    const n = stakes.length;
    const r = table('blackjack', n);
    for (let s = 0; s < n; s++) yes(r.game(s, 'bet', { amt: stakes[s] }));
    r.rng.push(...shoeScript(CFG.blackjack.decks, ranks));
    confirmAll(r, n);
    expect(r.rng.ints.length).toBe(Math.max(0, ranks.length - 2 * n - 2));
    return r;
  }
  const ranksOf = (cards: number[]): number[] => cards.map((c) => (c % 13) + 1);

  it('deals two cards each, dealer shows one; stand and win pays 2x', () => {
    const r = deal([10, 10, 9, 8]);
    const v = r.pub(0);
    expect(v.ph).toBe('run');
    expect(ranksOf(v.seats[0].hands[0].c)).toEqual([10, 9]);
    expect(ranksOf(v.dealer)).toEqual([10]);
    expect(r.bank).toBe(900);
    yes(r.game(0, 'stand'));
    expect(r.pub(0).ph).toBe('res');
    expect(ranksOf(r.pub(0).dealer)).toEqual([10, 8]);
    expect(r.pub(0).seats[0].hands[0].m).toBe(2);
    expect(r.bank).toBe(1100);
    expect(r.stakes).toBe(0);
    no(r.game(0, 'hit'));
    r.advance(CFG.blackjack.dealerHold * 1000);
    expect(r.pub(0)).toMatchObject({ ph: 'idle', seats: [], dealer: [] });
  });

  it('hit to 21 ends the hand automatically', () => {
    const r = deal([5, 10, 6, 7, 10]);
    yes(r.game(0, 'hit'));
    expect(r.pub(0).ph).toBe('res');
    expect(r.bank).toBe(1100);
  });

  it('hit and bust loses the stake; the dealer does not draw', () => {
    const r = deal([10, 10, 6, 6, 10, 10]);
    yes(r.game(0, 'hit'));
    expect(r.pub(0).ph).toBe('res');
    expect(r.pub(0).dealer).toHaveLength(2); // 16, but nobody is left to beat
    expect(r.bank).toBe(900);
    expect(r.rng.ints).toHaveLength(1);
  });

  it('several hits, then stand; lower total than the dealer loses', () => {
    const r = deal([2, 10, 3, 9, 4, 5]);
    yes(r.game(0, 'hit')); // 9
    yes(r.game(0, 'hit')); // 14
    expect(r.pub(0).ph).toBe('run');
    yes(r.game(0, 'stand'));
    expect(r.bank).toBe(900); // 14 against 19
  });

  it('double: the stake doubles, exactly one card, then the hand stands', () => {
    const r = deal([5, 10, 6, 8, 9]);
    yes(r.game(0, 'double'));
    expect(r.pub(0).ph).toBe('res');
    expect(r.pub(0).seats[0].hands[0]).toMatchObject({ a: 200, m: 2 });
    expect(ranksOf(r.pub(0).seats[0].hands[0].c)).toEqual([5, 6, 9]);
    expect(r.bank).toBe(1000 - 200 + 400);
  });

  it('double is refused after a hit and when the bank cannot cover it', () => {
    const r = deal([5, 10, 4, 8, 2, 10]);
    r.core.bank = 99;
    no(r.game(0, 'double'));
    expect([r.bank, r.stakes]).toEqual([99, 100]);
    r.core.bank = 900;
    yes(r.game(0, 'hit')); // 11
    no(r.game(0, 'double'));
    expect([r.bank, r.stakes]).toEqual([900, 100]);
    yes(r.game(0, 'hit')); // 21
    expect(r.bank).toBe(1100);
  });

  it('a lost double loses both stakes', () => {
    const r = deal([10, 10, 5, 9, 10]);
    yes(r.game(0, 'double')); // 25
    expect(r.bank).toBe(800);
  });

  it('split: two hands with one stake each, played left to right', () => {
    const r = deal([8, 10, 8, 7, 3, 10, 10]);
    yes(r.game(0, 'split'));
    expect([r.bank, r.stakes]).toEqual([800, 200]);
    let seat = r.pub(0).seats[0];
    expect(seat.hands.map((h: any) => ranksOf(h.c))).toEqual([[8, 3], [8, 10]]);
    expect(seat.cur).toBe(0);
    no(r.game(0, 'split')); // once only
    yes(r.game(0, 'hit')); // 8+3+10 = 21: first hand done
    seat = r.pub(0).seats[0];
    expect(seat.cur).toBe(1);
    expect(r.pub(0).ph).toBe('run');
    yes(r.game(0, 'stand'));
    expect(r.pub(0).ph).toBe('res');
    expect(r.bank).toBe(800 + 400); // 21 and 18 against 17
    expect(r.stakes).toBe(0);
  });

  it('split is refused for two different values and when the bank cannot cover the second stake', () => {
    const r = deal([8, 10, 9, 7]);
    no(r.game(0, 'split'));
    const r2 = deal([8, 10, 8, 7]);
    r2.core.bank = 99;
    no(r2.game(0, 'split'));
    expect([r2.bank, r2.stakes]).toEqual([99, 100]);
    // King + Queen have the same value and may be split
    const r3 = deal([13, 10, 12, 7, 5, 6]);
    yes(r3.game(0, 'split'));
    expect(r3.stakes).toBe(200);
  });

  it('21 after a split is NOT a natural: it pays 2x, not 2.5x', () => {
    const r = deal([A, 10, A, 8, K, 9]);
    yes(r.game(0, 'split'));
    const seat = r.pub(0).seats[0];
    expect(seat.hands.map((h: any) => ranksOf(h.c))).toEqual([[A, K], [A, 9]]);
    expect(seat.cur).toBe(1); // the 21 needs no decision
    yes(r.game(0, 'stand'));
    expect(r.pub(0).seats[0].hands.map((h: any) => h.m)).toEqual([2, 2]);
    expect(r.bank).toBe(800 + 200 + 200);
  });

  it('a natural pays 2.5x at once (rounded down)', () => {
    const r = deal([A, 10, K, 9]);
    expect(r.pub(0).ph).toBe('res'); // no decision to make
    expect(r.bank).toBe(900 + 250);
    const r2 = deal([K, 10, A, 9], [15]);
    expect(r2.bank).toBe(985 + 37); // floor(37.5)
  });

  it('dealer natural: everyone without a natural loses immediately; natural against natural is a push', () => {
    const r = deal([10, A, 10, K]);
    expect(r.pub(0).ph).toBe('res');
    expect(ranksOf(r.pub(0).dealer)).toEqual([A, K]);
    expect(r.bank).toBe(900);
    const r2 = deal([A, A, K, K]);
    expect(r2.pub(0).ph).toBe('res');
    expect(r2.bank).toBe(1000);
    // a three-card 21 still loses to a dealer natural... which cannot happen (no play), but 21 vs dealer 21 in 3 cards pushes
    const r3 = deal([10, 10, 6, 6, 5, 5]);
    yes(r3.game(0, 'hit')); // 21
    expect(r3.bank).toBe(1000); // dealer 10+6+5 = 21
  });

  it('equal totals push: the stake comes back', () => {
    const r = deal([10, 10, 8, 8]);
    yes(r.game(0, 'stand'));
    expect(r.pub(0).seats[0].hands[0].m).toBe(1);
    expect(r.bank).toBe(1000);
  });

  it('the dealer draws to 17 and stands on soft 17', () => {
    const r = deal([10, 10, 8, 6, 5]);
    yes(r.game(0, 'stand'));
    expect(ranksOf(r.pub(0).dealer)).toEqual([10, 6, 5]);
    expect(r.bank).toBe(900);
    const r2 = deal([10, A, 8, 6, 10]);
    yes(r2.game(0, 'stand'));
    expect(ranksOf(r2.pub(0).dealer)).toEqual([A, 6]); // soft 17 stands
    expect(r2.bank).toBe(1100);
    const r3 = deal([10, 10, 8, 2, 4, 10]);
    yes(r3.game(0, 'stand'));
    expect(ranksOf(r3.pub(0).dealer)).toEqual([10, 2, 4, 10]); // 16 must draw, busts
    expect(r3.bank).toBe(1100);
  });

  it('12 s without a decision = stand', () => {
    const r = deal([10, 10, 2, 6, 10]);
    const t = r.now;
    expect(r.pub(0).seats[0].dl).toBe(t + 12_000);
    r.advance(11_900);
    expect(r.pub(0).ph).toBe('run');
    expect(r.stakes).toBe(100);
    r.advance(100);
    expect(r.pub(0).ph).toBe('res');
    expect(ranksOf(r.pub(0).seats[0].hands[0].c)).toEqual([10, 2]); // stood on 12
    expect(r.bank).toBe(1100); // dealer 16 drew a 10
  });

  it('every decision restarts the 12 s clock', () => {
    const r = deal([2, 10, 2, 7, 2, 2]);
    r.advance(10_000);
    yes(r.game(0, 'hit'));
    r.advance(10_000);
    expect(r.pub(0).ph).toBe('run');
    yes(r.game(0, 'hit'));
    r.advance(11_900);
    expect(r.pub(0).ph).toBe('run');
    r.advance(100);
    expect(r.pub(0).ph).toBe('res');
    expect(r.bank).toBe(900); // 8 against 17
  });

  it('several players play at the same time, in any order, each against the same dealer', () => {
    // P0 10,10   P1 A,K (natural)   P2 10,6   dealer 10,9
    const r = deal([10, A, 10, 10, 10, K, 6, 9, 10], [100, 100, 100]);
    expect(r.bank).toBe(700);
    const v = r.pub(0);
    expect(v.ph).toBe('run');
    expect(v.seats.map((s: any) => ranksOf(s.hands[0].c))).toEqual([[10, 10], [A, K], [10, 6]]);
    expect(v.seats[1].hands[0].done).toBe(true); // the natural waits for the others
    no(r.game(1, 'hit'));
    yes(r.game(2, 'hit')); // player 2 acts before player 0: bust
    expect(r.pub(0).ph).toBe('run');
    yes(r.game(0, 'stand'));
    expect(r.pub(0).ph).toBe('res');
    expect(r.pub(0).seats.map((s: any) => s.hands[0].m)).toEqual([2, 2.5, 0]);
    expect(r.bank).toBe(700 + 200 + 250);
    // each player got a personal result
    expect(r.events(LOCAL, 'res').pop()).toMatchObject({ g: 'blackjack', stake: 100, paid: 200 });
    expect(r.events('c1', 'res').pop()).toMatchObject({ stake: 100, paid: 250 });
    expect(r.events('c2', 'res').pop()).toMatchObject({ stake: 100, paid: 0 });
  });

  it('one hand per player per round; no bets once the cards are out; up to 8 seats', () => {
    const r = table('blackjack', 8);
    for (let s = 0; s < 8; s++) yes(r.game(s, 'bet', { amt: 10 }));
    no(r.game(0, 'bet', { amt: 10 }));
    expect(r.stakes).toBe(80);
    confirmAll(r, 8);
    expect(r.pub(0).seats).toHaveLength(8);
    if (r.pub(0).ph === 'run') no(r.game(0, 'bet', { amt: 10 }));
    r.advance(12_100);
    expect(r.pub(0).ph).toBe('res');
    expect(r.stakes).toBe(0);
    // 8 hands + dealer came out of one shoe without repeating more than 6 copies of a card
    const all: number[] = [...r.pub(0).dealer, ...r.pub(0).seats.flatMap((s: any) => s.hands.flatMap((h: any) => h.c))];
    for (const c of all) { expect(Number.isInteger(c) && c >= 0 && c < 52).toBe(true); expect(all.filter((x) => x === c).length).toBeLessThanOrEqual(6); }
  });

  it('walking away or disconnecting mid-hand = stand (the other players carry on)', () => {
    for (const how of ['leave', 'disconnect']) {
      // P0 10,2   P1 10,5   dealer 10,6 then 10 (bust)
      const r = deal([10, 10, 10, 2, 5, 6, 10], [100, 100]);
      if (how === 'leave') yes(r.act(1, 'leave')); else r.engine.onDisconnect('c1');
      expect(r.pub(0).ph).toBe('run');
      expect(r.pub(0).seats[1].hands[0].done).toBe(true);
      expect(ranksOf(r.pub(0).seats[1].hands[0].c)).toEqual([10, 5]);
      yes(r.game(0, 'stand'));
      expect(r.pub(0).ph).toBe('res');
      expect(r.bank, how).toBe(800 + 400); // dealer busts: both win, also the absent one
    }
  });
});

// =====================================================================================
describe('roulette', () => {
  const spin = (r: Rig, n: number, players: number): void => {
    r.rng.push(n);
    confirmAll(r, players);
    expect(r.pub(0)).toMatchObject({ ph: 'run', res: n });
    r.advance(CFG.roulette.spinSeconds * 1000 - 100);
    expect(r.pub(0).ph).toBe('run');
    r.advance(100);
    expect(r.pub(0).ph).toBe('res');
  };

  it('several players, several chips each: straight 36x, even-money 2x, dozens/columns 3x', () => {
    const r = table('roulette', 3);
    yes(r.game(0, 'bet', { key: 'n7', amt: 100 }));
    yes(r.game(0, 'bet', { key: 'red', amt: 50 }));
    yes(r.game(0, 'bet', { key: 'even', amt: 25 }));
    yes(r.game(1, 'bet', { key: 'black', amt: 40 }));
    yes(r.game(1, 'bet', { key: 'd1', amt: 30 }));
    yes(r.game(1, 'bet', { key: 'n0', amt: 10 }));
    yes(r.game(2, 'bet', { key: 'c1', amt: 11 }));
    yes(r.game(2, 'bet', { key: 'odd', amt: 13 }));
    yes(r.game(2, 'bet', { key: 'low', amt: 17 }));
    yes(r.game(2, 'bet', { key: 'high', amt: 19 }));
    const staked = 100 + 50 + 25 + 40 + 30 + 10 + 11 + 13 + 17 + 19;
    expect([r.bank, r.stakes]).toEqual([1000 - staked, staked]);
    expect(r.pub(0).bets).toHaveLength(10);
    spin(r, 7, 3); // red, odd, low, 1st dozen, 1st column
    const won = 100 * 36 + 50 * 2 + 30 * 3 + 11 * 3 + 13 * 2 + 17 * 2;
    expect(r.bank).toBe(1000 - staked + won);
    expect(r.stakes).toBe(0);
    expect(r.pub(0).hist[0]).toBe(7);
    expect(r.events(LOCAL, 'res').pop()).toMatchObject({ stake: 175, paid: 3700 });
    expect(r.events('c1', 'res').pop()).toMatchObject({ stake: 80, paid: 90 });
    expect(r.events('c2', 'res').pop()).toMatchObject({ stake: 60, paid: 93 });
  });

  it('zero: only the straight bet on 0 wins, every outside bet loses', () => {
    const r = table('roulette', 2);
    for (const key of ['red', 'black', 'odd', 'even', 'low', 'high', 'd1', 'd2', 'd3', 'c1', 'c2', 'c3']) yes(r.game(0, 'bet', { key, amt: 10 }));
    yes(r.game(1, 'bet', { key: 'n0', amt: 10 }));
    yes(r.game(1, 'bet', { key: 'n36', amt: 10 }));
    expect(r.bank).toBe(1000 - 140);
    spin(r, 0, 2);
    expect(r.bank).toBe(1000 - 140 + 360);
  });

  it('36: red, even, high, 3rd dozen, 3rd column', () => {
    const r = table('roulette', 1);
    for (const key of ['red', 'black', 'odd', 'even', 'low', 'high', 'd1', 'd2', 'd3', 'c1', 'c2', 'c3', 'n36', 'n35']) yes(r.game(0, 'bet', { key, amt: 10 }));
    spin(r, 36, 1);
    expect(r.bank).toBe(1000 - 140 + 20 + 20 + 20 + 30 + 30 + 360);
  });

  it('black / 2nd dozen / 2nd column (17), and every chip obeys min, max and the bank', () => {
    const r = table('roulette', 1);
    no(r.game(0, 'bet', { key: 'black', amt: 9 }));
    no(r.game(0, 'bet', { key: 'black', amt: 501 }));
    yes(r.game(0, 'bet', { key: 'black', amt: 500 }));
    no(r.game(0, 'bet', { key: 'd2', amt: 251 })); // the maximum follows the bank
    yes(r.game(0, 'bet', { key: 'd2', amt: 250 }));
    yes(r.game(0, 'bet', { key: 'c2', amt: 125 }));
    spin(r, 17, 1);
    expect(r.bank).toBe(125 + 1000 + 750 + 375);
  });

  it('a player may place at most 24 chips per spin', () => {
    const r = table('roulette', 2);
    for (let n = 0; n < 24; n++) yes(r.game(0, 'bet', { key: 'n' + n, amt: 10 }));
    no(r.game(0, 'bet', { key: 'n30', amt: 10 }));
    yes(r.game(1, 'bet', { key: 'n30', amt: 10 })); // another player still can
    expect(r.stakes).toBe(250);
  });

  it('with the real rng the result is a number 0..36 and exactly the matching chips are paid', () => {
    const r = table('roulette', 1);
    const seen = new Set<number>();
    for (let round = 0; round < 40; round++) {
      r.keepOpen();
      r.core.bank = 1000;
      for (const key of ['red', 'black', 'n0']) yes(r.game(0, 'bet', { key, amt: 10 }));
      yes(r.game(0, 'confirm'));
      const n = r.pub(0).res;
      expect(Number.isInteger(n) && n >= 0 && n <= 36).toBe(true);
      seen.add(n);
      r.advance(CFG.roulette.spinSeconds * 1000);
      expect(r.bank).toBe(n === 0 ? 970 + 360 : 970 + 20);
      r.advance(CFG.time.resultHold * 1000);
    }
    expect(seen.size).toBeGreaterThan(15);
  });
});

// =====================================================================================
describe('slots', () => {
  const reels = (r: Rig, a: number, b: number, c: number): void => { r.rng.push(slotStrip(a), slotStrip(b), slotStrip(c)); };

  it('the payout arrives when the reels stop, about 2 s after the spin', () => {
    const r = table('slots', 1);
    reels(r, 0, 0, 0);
    yes(r.game(0, 'spin', { amt: 100 }));
    expect([r.bank, r.stakes]).toEqual([900, 100]);
    no(r.game(0, 'spin', { amt: 10 })); // still spinning
    r.advance(1900);
    expect([r.bank, r.stakes]).toEqual([900, 100]);
    expect(r.pub(0).ses[0].done).toBe(false);
    r.advance(100);
    expect([r.bank, r.stakes]).toEqual([1400, 0]); // three cherries: 5x
    expect(r.pub(0).ses[0]).toMatchObject({ done: true, r: [0, 0, 0], m: 5 });
    yes(r.game(0, 'spin', { amt: 10 }));
  });

  it('pay table: three of a kind 5/10/15/60/400x, two cherries 1.5x (rounded down), anything else nothing', () => {
    const cases: [number[], number, number][] = [
      [[0, 0, 0], 10, 50], [[1, 1, 1], 10, 100], [[2, 2, 2], 10, 150], [[3, 3, 3], 10, 600], [[4, 4, 4], 10, 4000],
      [[0, 0, 1], 15, 22], [[0, 2, 0], 15, 22], [[4, 0, 0], 11, 16], [[0, 1, 2], 10, 0], [[1, 1, 2], 10, 0], [[4, 4, 3], 10, 0], [[0, 5, 5], 10, 0],
    ];
    const r = table('slots', 1);
    for (const [sym, stake, paid] of cases) {
      r.core.bank = 1000;
      reels(r, sym[0], sym[1], sym[2]);
      yes(r.game(0, 'spin', { amt: stake }));
      r.advance(2000);
      expect(r.bank, sym.join()).toBe(1000 - stake + paid);
    }
  });

  it('three skulls pay nothing and ring an alarm on EVERY screen', () => {
    const r = casino(4, fill('slots'));
    r.goto(2, 0);
    reels(r, 5, 5, 5);
    const mark = r.mark();
    yes(r.game(2, 'spin', { amt: 50 }));
    r.advance(1900);
    for (let s = 0; s < 4; s++) expect(r.events(r.connName(s), 'alarm', mark)).toHaveLength(0);
    r.advance(100);
    expect(r.bank).toBe(950);
    for (let s = 0; s < 4; s++) {
      const ev = r.events(r.connName(s), 'alarm', mark);
      expect(ev).toHaveLength(1);
      expect(ev[0].slot).toBe(2);
    }
    // two skulls are just a loss
    reels(r, 5, 5, 0);
    const m2 = r.mark();
    yes(r.game(2, 'spin', { amt: 50 }));
    r.advance(2100);
    expect(r.events('c1', 'alarm', m2)).toHaveLength(0);
    expect(r.bank).toBe(900);
  });

  it('every player has their own machine state', () => {
    const r = table('slots', 3);
    reels(r, 0, 0, 0); yes(r.game(0, 'spin', { amt: 10 }));
    reels(r, 1, 1, 1); yes(r.game(1, 'spin', { amt: 10 }));
    reels(r, 0, 1, 2); yes(r.game(2, 'spin', { amt: 10 }));
    r.advance(2000);
    expect(r.bank).toBe(1000 - 30 + 50 + 100);
    expect(Object.keys(r.pub(0).ses)).toHaveLength(3);
  });
});

// =====================================================================================
describe('crash', () => {
  /** Bets (amount, auto) for players 0..n-1, a forced crash point, launched by everyone confirming. Returns launch time. */
  function launch(point: number, bets: [number, number?][]): { r: Rig; t0: number } {
    const r = table('crash', bets.length);
    bets.forEach(([amt, auto], s) => yes(r.game(s, 'bet', auto ? { amt, auto } : { amt })));
    r.rng.pushFloat(uForCrash(point));
    confirmAll(r, bets.length);
    expect(r.pub(0).ph).toBe('run');
    expect(r.station(0).point).toBe(point);
    return { r, t0: r.pub(0).t0 };
  }
  const at = (r: Rig, t: number): void => { r.now = t; };

  it('auto cash-out must be between 1.01x and 50x', () => {
    const r = table('crash', 6);
    no(r.game(0, 'bet', { amt: 10, auto: 1 }));
    no(r.game(0, 'bet', { amt: 10, auto: 1.009 }));
    no(r.game(0, 'bet', { amt: 10, auto: 50.01 }));
    no(r.game(0, 'bet', { amt: 10, auto: 1000 }));
    expect(r.bank).toBe(1000);
    yes(r.game(0, 'bet', { amt: 10, auto: 1.01 }));
    yes(r.game(1, 'bet', { amt: 10, auto: 50 }));
    yes(r.game(2, 'bet', { amt: 10 })); // no auto cash-out
    yes(r.game(3, 'bet', { amt: 10, auto: 2.5 }));
    no(r.game(3, 'bet', { amt: 10 })); // one bet per rocket
    expect(r.pub(0).bets.map((b: any) => b.auto)).toEqual([1.01, 50, 0, 2.5]);
    // it can be changed until launch
    yes(r.game(3, 'auto', { auto: 3 }));
    no(r.game(3, 'auto', { auto: 1 }));
    no(r.game(4, 'auto', { auto: 3 })); // no bet
    expect(r.pub(0).bets[3].auto).toBe(3);
    expect(r.stakes).toBe(40);
  });

  it('auto cash-out, manual cash-out at the host-clock multiplier, no cash-out, and a late request', () => {
    const { r, t0 } = launch(2, [[100, 1.5], [100], [50], [50]]);
    expect(r.bank).toBe(700);
    no(r.game(0, 'bet', { amt: 10 })); // the rocket has left
    no(r.game(1, 'auto', { auto: 1.2 }));
    at(r, t0 + 3000);
    yes(r.game(1, 'cash')); // exp(0.36) = 1.4333 -> 1.43
    expect(crashCents(3000)).toBe(143);
    expect(r.bank).toBe(700 + 143);
    expect(r.pub(0).bets[1].out).toBe(1.43);
    no(r.game(1, 'cash')); // already out
    at(r, t0 + 3300); r.tick();
    expect(r.pub(0).bets[0].out).toBe(0); // exp(0.396) = 1.486: not yet
    at(r, t0 + 3400); r.tick();
    expect(r.pub(0).bets[0].out).toBe(1.5); // paid at the auto value, not at the tick's multiplier
    expect(r.bank).toBe(843 + 150);
    at(r, t0 + 5700); r.tick();
    expect(r.pub(0).ph).toBe('run'); // 1.98x
    at(r, t0 + 6000);
    no(r.game(3, 'cash')); // exp(0.72) = 2.05 > 2.00: too late, although no tick has shown the explosion yet
    expect(r.pub(0)).toMatchObject({ ph: 'res', point: 2 });
    expect(r.bank).toBe(993);
    expect(r.stakes).toBe(0);
    expect(r.pub(0).hist[0]).toBe(2);
    expect(r.events('c1', 'res').pop()).toMatchObject({ stake: 100, paid: 143 });
    expect(r.events('c3', 'res').pop()).toMatchObject({ stake: 50, paid: 0 });
  });

  it('manual cash-outs pay exp(0.12 * seconds) floored to 2 decimals, at many moments', () => {
    for (const ms of [0, 1, 82, 83, 500, 1000, 2500, 5776, 10_000, 19_999, 25_000, 32_000]) {
      const { r, t0 } = launch(50, [[100]]);
      at(r, t0 + ms);
      yes(r.game(0, 'cash'));
      expect(r.pub(0).bets[0].out * 100, `${ms} ms`).toBeCloseTo(crashCents(ms), 6);
      expect(r.bank, `${ms} ms`).toBe(900 + pay(100, crashCents(ms)));
    }
    expect(crashCents(0)).toBe(100);
    expect(crashCents(82)).toBe(100); // 1.01x is reached after ln(1.01)/0.12 = 82.9 ms
    expect(crashCents(83)).toBe(101);
    expect(crashCents(10_000)).toBe(332);
  });

  it('requests are handled in order of arrival against the host clock', () => {
    // 2.00x is reached after ln(2)/0.12 = 5.7762 s
    const { r, t0 } = launch(2, [[100], [100], [100]]);
    at(r, t0 + 5776);
    yes(r.game(1, 'cash'));
    yes(r.game(0, 'cash')); // same millisecond, arrived second: same multiplier
    expect(r.pub(0).bets.map((b: any) => b.out)).toEqual([1.99, 1.99, 0]);
    at(r, t0 + 5777);
    no(r.game(2, 'cash')); // one millisecond after the explosion
    expect(r.bank).toBe(700 + 199 + 199);
    expect(r.pub(0).ph).toBe('res');
  });

  it('an auto cash-out above the crash point loses, one below it wins; exactly at the point the books still balance', () => {
    const { r, t0 } = launch(2, [[100, 2.01], [100, 1.99], [100, 2]]);
    at(r, t0 + 7000); r.tick();
    expect(r.pub(0).ph).toBe('res');
    const outs = r.pub(0).bets.map((b: any) => b.out);
    expect(outs[0]).toBe(0);
    expect(outs[1]).toBe(1.99);
    // The brief does not say who wins the tie at exactly the crash point; whatever the host decides, the bank must match it.
    expect([0, 2]).toContain(outs[2]);
    expect(r.bank).toBe(700 + 199 + outs[2] * 100);
  });

  it('a crash at 1.00x is instant: every bet loses, even auto 1.01x and an immediate manual request', () => {
    const { r, t0 } = launch(1, [[100, 1.01], [100], [100]]);
    no(r.game(1, 'cash')); // the very same millisecond
    expect(r.pub(0)).toMatchObject({ ph: 'res', point: 1 });
    expect(r.bank).toBe(700);
    expect(r.stakes).toBe(0);
    expect(r.now).toBe(t0);
    const b = launch(1, [[100, 1.01]]);
    b.r.advance(100); // or simply at the next tick
    expect(b.r.pub(0).ph).toBe('res');
    expect(b.r.bank).toBe(900);
  });

  it('the 50x cap pays everyone still on board', () => {
    const { r, t0 } = launch(50, [[10], [10, 50], [10, 10], [10]]);
    at(r, t0 + 20_000);
    yes(r.game(3, 'cash')); // exp(2.4) = 11.02; the 10x auto cash-out of player 2 is settled first
    expect(r.pub(0).bets[2].out).toBe(10);
    expect(r.bank).toBe(960 + 100 + pay(10, 1102));
    at(r, t0 + 32_500); r.tick();
    expect(r.pub(0).ph).toBe('run'); // exp(3.9) = 49.4
    at(r, t0 + 32_700); r.tick();
    expect(r.pub(0)).toMatchObject({ ph: 'res', point: 50 });
    expect(r.pub(0).bets.map((b: any) => b.out)).toEqual([50, 50, 10, 11.02]);
    expect(r.bank).toBe(960 + 500 + 500 + 100 + 110);
  });

  it('leaving or disconnecting during the flight cashes out at the current multiplier', () => {
    for (const how of ['leave', 'disconnect']) {
      const { r, t0 } = launch(10, [[100], [100]]);
      at(r, t0 + 4000);
      if (how === 'leave') yes(r.act(1, 'leave')); else r.engine.onDisconnect('c1');
      expect(r.pub(0).bets[1].out, how).toBe(crashCents(4000) / 100);
      expect(r.bank).toBe(800 + pay(100, crashCents(4000)));
      at(r, t0 + 60_000); r.tick();
      expect(r.bank).toBe(800 + pay(100, crashCents(4000))); // player 0 rode it into the ground
    }
  });

  it('leaving after the explosion time is too late, even before a tick has shown it', () => {
    const { r, t0 } = launch(2, [[100], [100]]);
    at(r, t0 + 9000);
    r.engine.onDisconnect('c1');
    expect(r.pub(0).ph).toBe('res');
    expect(r.bank).toBe(800);
  });

  it('disconnecting before launch arms the safest auto cash-out (1.01x); an existing auto is kept', () => {
    const r = table('crash', 3);
    yes(r.game(0, 'bet', { amt: 100 }));
    yes(r.game(1, 'bet', { amt: 100 }));
    yes(r.game(2, 'bet', { amt: 100, auto: 3 }));
    r.engine.onDisconnect('c1');
    r.engine.onDisconnect('c2');
    expect(r.pub(0).bets.map((b: any) => b.auto)).toEqual([0, 1.01, 3]);
    r.rng.pushFloat(uForCrash(2));
    yes(r.game(0, 'confirm'));
    const t0 = r.pub(0).t0;
    at(r, t0 + 1000); r.tick();
    expect(r.pub(0).bets[1].out).toBe(1.01);
    expect(r.bank).toBe(700 + 101);
    at(r, t0 + 10_000); r.tick();
    expect(r.bank).toBe(801); // 3x was never reached
  });

  it('with the real rng: the point is within 1.00..50.00 and nobody is ever paid above it', () => {
    const r = table('crash', 2);
    for (let round = 0; round < 60; round++) {
      r.keepOpen();
      r.core.bank = 1000;
      yes(r.game(0, 'bet', { amt: 10, auto: 1.5 }));
      yes(r.game(1, 'bet', { amt: 10 }));
      confirmAll(r, 2);
      const point: number = r.station(0).point;
      expect(point).toBeGreaterThanOrEqual(1);
      expect(point).toBeLessThanOrEqual(50);
      expect(Math.abs(point * 100 - Math.round(point * 100))).toBeLessThan(1e-6);
      r.advance(40_000);
      expect(r.pub(0).ph === 'res' || r.pub(0).ph === 'idle').toBe(true);
      expect(r.bank).toBe(980 + (point >= 1.5 ? 15 : 0) + (point >= 50 ? 500 : 0));
      r.advance(CFG.time.resultHold * 1000);
    }
  });
});

// =====================================================================================
describe('plinko', () => {
  const path = (rights: number): number[] => Array.from({ length: 12 }, (_, i) => (i < rights ? 1 : 0));

  it('the slot is the number of right moves; the ball pays when it lands (3.6 s)', () => {
    const r = table('plinko', 1);
    r.rng.push(1, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0);
    yes(r.game(0, 'drop', { amt: 100, risk: 'low' }));
    expect(r.pub(0).balls[0]).toMatchObject({ s: 0, a: 100, risk: 'low', path: [1, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0] });
    expect([r.bank, r.stakes]).toEqual([900, 100]);
    r.advance(CFG.plinko.dropSeconds * 1000 - 100);
    expect(r.bank).toBe(900);
    r.advance(100);
    expect(r.pub(0).balls).toEqual([]);
    expect(r.pub(0).hist[0]).toMatchObject({ slot: 3, m: 1.3 });
    expect([r.bank, r.stakes]).toEqual([900 + 130, 0]);
  });

  it('13 slots, symmetric tables, 12 fair rows', () => {
    expect(CFG.plinko.rows).toBe(12);
    for (const t of [CFG.plinko.low, CFG.plinko.high]) {
      expect(t).toHaveLength(13);
      for (let i = 0; i < 13; i++) expect(t[i]).toBe(t[12 - i]);
    }
  });

  it('every slot of both risk tables pays floor(stake x table value)', () => {
    const r = table('plinko', 1);
    for (const risk of ['low', 'high'] as const) {
      for (let slot = 0; slot <= 12; slot++) {
        for (const stake of [10, 15, 33]) {
          r.keepOpen();
          r.core.bank = 1000;
          r.rng.push(...path(slot));
          yes(r.game(0, 'drop', { amt: stake, risk }));
          r.advance(CFG.plinko.dropSeconds * 1000);
          expect(r.bank, `${risk} slot ${slot} stake ${stake}`).toBe(1000 - stake + payX(stake, CFG.plinko[risk][slot]));
        }
      }
    }
    // spot values typed from the table
    expect(payX(15, CFG.plinko.low[6])).toBe(7); // 0.5x
    expect(payX(10, CFG.plinko.high[6])).toBe(3); // 0.3x
    expect(payX(10, CFG.plinko.high[12])).toBe(1000); // 100x
    expect(payX(10, CFG.plinko.low[0])).toBe(80); // 8x
  });

  it('at most 5 balls per player in the air; other players are not affected; a landed ball frees a place', () => {
    const r = table('plinko', 2);
    for (let b = 0; b < 5; b++) { yes(r.game(0, 'drop', { amt: 10, risk: b % 2 ? 'low' : 'high' })); r.advance(200); }
    no(r.game(0, 'drop', { amt: 10, risk: 'low' }));
    expect(r.stakes).toBe(50);
    yes(r.game(1, 'drop', { amt: 10, risk: 'low' }));
    expect(r.pub(0).balls).toHaveLength(6);
    r.advance(CFG.plinko.dropSeconds * 1000 - 1000); // the first ball has landed
    expect(r.pub(0).balls.filter((b: any) => b.s === 0)).toHaveLength(4);
    yes(r.game(0, 'drop', { amt: 10, risk: 'low' }));
    no(r.game(0, 'drop', { amt: 10, risk: 'low' }));
    r.advance(4000);
    expect(r.stakes).toBe(0);
    expect(r.pub(0).balls).toEqual([]);
  });

  it('the risk level must be low or high', () => {
    const r = table('plinko', 1);
    for (const risk of [undefined, 'medium', 'LOW', 0, null]) no(r.game(0, 'drop', { amt: 10, risk }));
    expect(r.bank).toBe(1000);
  });
});

// =====================================================================================
describe('duck race', () => {
  it('six ducks; the pre-drawn winner pays its return, the race lasts 12 s', () => {
    expect(CFG.duck.names).toHaveLength(6);
    expect(CFG.duck.chance.reduce((a, b) => a + b, 0)).toBe(100);
    for (let d = 0; d < 6; d++) {
      for (const roll of [duckRoll(d), duckRoll(d + 1) - 1]) { // both ends of the duck's share of the 100
        const r = table('duck', 2, 0);
        r.station(0).winner = undefined; // replaced below through the same code path as a new race
        r.rng.push(roll);
        (r.station(0) as any).clear();
        for (let k = 0; k < 6; k++) yes(r.game(0, 'bet', { key: k, amt: 10 }));
        no(r.game(0, 'bet', { key: 0, amt: 10 })); // six tickets at most
        yes(r.game(1, 'bet', { key: (d + 1) % 6, amt: 20 }));
        expect(r.bank).toBe(1000 - 80);
        confirmAll(r, 2);
        expect(r.pub(0).ph).toBe('run');
        r.advance(CFG.duck.raceSeconds * 1000 - 100);
        expect(r.pub(0).ph).toBe('run');
        expect(r.bank).toBe(920);
        r.advance(100);
        expect(r.pub(0)).toMatchObject({ ph: 'res', res: d });
        expect(r.bank, `duck ${d}`).toBe(920 + payX(10, CFG.duck.returns[d]));
        expect(r.stakes).toBe(0);
      }
    }
  });

  it('the first race uses the winner drawn when the table opened; each new race draws a new one', () => {
    const r = table('duck', 1, 3);
    yes(r.game(0, 'bet', { key: 3, amt: 100 }));
    yes(r.game(0, 'confirm'));
    r.advance(CFG.duck.raceSeconds * 1000);
    expect(r.pub(0).res).toBe(3);
    expect(r.bank).toBe(900 + payX(100, CFG.duck.returns[3]));
    r.rng.push(duckRoll(5));
    r.advance(CFG.time.resultHold * 1000);
    expect(r.pub(0)).toMatchObject({ ph: 'idle', res: null, out: [] });
    const bank = r.bank;
    yes(r.game(0, 'bet', { key: 5, amt: 10 }));
    yes(r.game(0, 'bet', { key: 3, amt: 10 }));
    yes(r.game(0, 'confirm'));
    r.advance(CFG.duck.raceSeconds * 1000);
    expect(r.pub(0).res).toBe(5);
    expect(r.bank).toBe(bank - 20 + payX(10, CFG.duck.returns[5]));
  });

  it('only ducks 0..5 can be backed', () => {
    const r = table('duck', 1);
    for (const key of [6, -1, 1.5, '1', null, undefined]) no(r.game(0, 'bet', { key, amt: 10 }));
    expect(r.bank).toBe(1000);
  });
});

// =====================================================================================
describe('baccarat', () => {
  /** P1, B1, P2, B2, then third cards as the rules ask for them. */
  function deal(ranks: number[], bets: [string, number][]): Rig {
    const r = table('baccarat', bets.length);
    bets.forEach(([key, amt], s) => yes(r.game(s, 'bet', { key, amt })));
    r.rng.push(...shoeScript(CFG.baccarat.decks, ranks));
    confirmAll(r, bets.length);
    expect(r.rng.ints).toEqual([]);
    expect(r.pub(0).ph).toBe('run');
    r.advance(CFG.baccarat.dealSeconds * 1000 - 100);
    expect(r.pub(0).ph).toBe('run');
    r.advance(100);
    expect(r.pub(0).ph).toBe('res');
    return r;
  }

  it('Player wins: Player bets pay 2x, Banker and Tie bets lose', () => {
    const r = deal([K, K, 9, 7], [['P', 100], ['B', 100], ['T', 100]]);
    expect(r.pub(0).res.win).toBe('P');
    expect(r.pub(0).res.P).toHaveLength(2); // naturals: no third card
    expect(r.bank).toBe(700 + 200);
  });

  it('Banker wins: Banker bets pay 1.95x (rounded down)', () => {
    const r = deal([K, K, 6, 7], [['P', 100], ['B', 100], ['B', 10], ['T', 10]]);
    expect(r.pub(0).res.win).toBe('B');
    expect(r.bank).toBe(780 + 195 + 19);
  });

  it('Tie: Tie pays 9x and Player/Banker bets are returned', () => {
    const r = deal([K, K, 7, 7], [['P', 100], ['B', 50], ['T', 10]]);
    expect(r.pub(0).res.win).toBe('T');
    expect(r.bank).toBe(840 + 100 + 50 + 90);
    // a returned stake is neither a win nor a loss
    expect(r.events(LOCAL, 'res').pop()).toMatchObject({ stake: 100, paid: 100 });
  });

  it('third-card rules: the Player draws on 0-5; the Banker follows the table', () => {
    // Player 2+3 = 5 draws an 8 -> 3. Banker K+4 = 4 does not draw against an 8.
    const a = deal([2, K, 3, 4, 8], [['B', 100]]);
    expect([a.pub(0).res.P.length, a.pub(0).res.B.length, a.pub(0).res.win]).toEqual([3, 2, 'B']);
    expect(a.bank).toBe(900 + 195);
    // Player 2+3 = 5 draws a 5 -> 0. Banker K+5 = 5 draws against a 5 and gets 2 -> 7.
    const b = deal([2, K, 3, 5, 5, 2], [['P', 100]]);
    expect([b.pub(0).res.P.length, b.pub(0).res.B.length, b.pub(0).res.win]).toEqual([3, 3, 'B']);
    expect(b.bank).toBe(900);
    // Player stands on 6; Banker K+5 = 5 draws (player stood) and gets a 4 -> 9.
    const c = deal([K, K, 6, 5, 4], [['P', 100]]);
    expect([c.pub(0).res.P.length, c.pub(0).res.B.length, c.pub(0).res.win]).toEqual([2, 3, 'B']);
    // Player stands on 7; Banker stands on 6 -> Player wins.
    const d = deal([K, K, 7, 6], [['P', 100]]);
    expect(d.pub(0).res.win).toBe('P');
    expect(d.bank).toBe(1100);
  });

  it('only P, B or T', () => {
    const r = table('baccarat', 1);
    for (const key of ['X', 'p', '', 0, null, undefined, ['P']]) no(r.game(0, 'bet', { key, amt: 10 }));
    expect(r.bank).toBe(1000);
  });
});

// =====================================================================================
describe('keno', () => {
  it('a ticket is exactly 4 different numbers from 1..40', () => {
    const r = table('keno', 2);
    for (const key of [[1, 2, 3], [1, 2, 3, 4, 5], [1, 2, 3, 3], [0, 1, 2, 3], [1, 2, 3, 41], [1, 2, 3, 4.5], ['1', '2', '3', '4'], '1234', 1234, null, undefined, [], [[1, 2, 3, 4]]]) {
      no(r.game(0, 'bet', { key, amt: 10 }));
    }
    expect(r.bank).toBe(1000);
    yes(r.game(0, 'bet', { key: [40, 1, 20, 7], amt: 10 }));
    expect(r.pub(0).bets[0].k).toEqual([1, 7, 20, 40]);
    no(r.game(0, 'bet', { key: [2, 3, 4, 5], amt: 10 })); // one ticket per draw
    expect(r.bank).toBe(990);
  });

  it('10 numbers are drawn; 4 / 3 / 2 matches pay 100x / 9x / 1.8x, fewer pay nothing', () => {
    const r = table('keno', 5);
    yes(r.game(0, 'bet', { key: [1, 2, 3, 4], amt: 10 })); // 4 matches
    yes(r.game(1, 'bet', { key: [1, 2, 3, 40], amt: 10 })); // 3
    yes(r.game(2, 'bet', { key: [1, 2, 39, 40], amt: 15 })); // 2
    yes(r.game(3, 'bet', { key: [1, 38, 39, 40], amt: 10 })); // 1
    yes(r.game(4, 'bet', { key: [37, 38, 39, 40], amt: 10 })); // 0
    r.rng.push(...kenoDrawScript([9, 1, 8, 2, 7, 3, 6, 4, 5, 10]));
    confirmAll(r, 5);
    expect(r.rng.ints).toEqual([]);
    const v = r.pub(0);
    expect(v.ph).toBe('run');
    expect(v.res).toEqual([9, 1, 8, 2, 7, 3, 6, 4, 5, 10]);
    expect(r.bank).toBe(1000 - 55);
    r.advance(CFG.keno.drawSeconds * 1000);
    expect(r.pub(0).ph).toBe('res');
    expect(r.bank).toBe(945 + 1000 + 90 + 27);
    expect(r.stakes).toBe(0);
  });

  it('quick pick chooses a valid random ticket on the host', () => {
    const r = table('keno', 1);
    r.rng.push(...kenoQuickScript([33, 4, 17, 40]));
    yes(r.game(0, 'bet', { quick: true, amt: 10 }));
    expect(r.pub(0).bets[0].k).toEqual([4, 17, 33, 40]);
    r.rng.push(...kenoDrawScript([4, 17, 33, 1, 2, 3, 5, 6, 7, 8]));
    yes(r.game(0, 'confirm'));
    r.advance(CFG.keno.drawSeconds * 1000);
    expect(r.bank).toBe(990 + 90);
    r.advance(CFG.time.resultHold * 1000);
    const seen = new Set<number>();
    for (let k = 0; k < 60; k++) {
      r.keepOpen();
      r.core.bank = 1000;
      yes(r.game(0, 'bet', { quick: true, amt: 10 }));
      const t: number[] = r.pub(0).bets[0].k;
      expect(t).toHaveLength(4);
      expect(new Set(t).size).toBe(4);
      for (const n of t) { expect(Number.isInteger(n) && n >= 1 && n <= 40).toBe(true); seen.add(n); }
      yes(r.game(0, 'confirm'));
      const draw: number[] = r.pub(0).res;
      expect(draw).toHaveLength(10);
      expect(new Set(draw).size).toBe(10);
      for (const n of draw) expect(Number.isInteger(n) && n >= 1 && n <= 40).toBe(true);
      const hits = t.filter((n) => draw.includes(n)).length;
      r.advance(CFG.keno.drawSeconds * 1000);
      expect(r.bank).toBe(990 + [0, 0, 18, 90, 1000][hits]);
      r.advance(CFG.time.resultHold * 1000);
    }
    expect(seen.size).toBeGreaterThan(30);
  });
});

// =====================================================================================
describe('mines', () => {
  function start(mines: number[], amt = 100, n = 1): Rig {
    const r = table('mines', n);
    r.rng.push(...minesScript(mines));
    yes(r.game(0, 'start', { amt, mines: mines.length }));
    expect(r.rng.ints).toEqual([]);
    expect(r.station(0).ses.get(0).mines).toEqual(mines.slice().sort((a, b) => a - b));
    return r;
  }
  const safeTiles = (mines: number[]): number[] => Array.from({ length: 25 }, (_, i) => i).filter((i) => !mines.includes(i));

  it('only 3, 5 or 10 mines', () => {
    const r = table('mines', 1);
    for (const m of [0, 1, 2, 4, 6, 9, 11, 24, 25, -3, 3.5, '3', null, undefined]) no(r.game(0, 'start', { amt: 10, mines: m }));
    expect(r.bank).toBe(1000);
    for (const m of [3, 5, 10]) {
      yes(r.game(0, 'start', { amt: 10, mines: m }));
      expect(r.station(0).ses.get(0).mines).toHaveLength(m);
      expect(new Set(r.station(0).ses.get(0).mines).size).toBe(m);
      no(r.game(0, 'start', { amt: 10, mines: m })); // one game at a time
      yes(r.act(0, 'leave'));
      r.goto(0, 0);
    }
    expect(r.bank).toBe(1000);
  });

  it('multiplier table: floor(100 * 0.97 * C(25,k) / C(25-m,k)) / 100', () => {
    expect(minesCents(1, 3)).toBe(110);
    expect(minesCents(2, 3)).toBe(125);
    expect(minesCents(1, 5)).toBe(121);
    expect(minesCents(1, 10)).toBe(161);
    expect(minesCents(15, 10)).toBe(317069720);
    for (const m of [3, 5, 10]) {
      const mines = Array.from({ length: m }, (_, i) => i * 2);
      const r = start(mines, 10);
      const safe = safeTiles(mines);
      for (let k = 1; k <= 25 - m; k++) {
        const v = r.pub(0).ses[0];
        expect(Math.round(v.next * 100), `m=${m} k=${k}`).toBe(minesCents(k, m)); // the next return is shown before the pick
        const a = r.game(0, 'pick', { i: safe[k - 1] });
        yes(a);
        if (k < 25 - m) expect(Math.round(r.pub(0).ses[0].mult * 100)).toBe(minesCents(k, m));
      }
      // clearing the last safe tile cashes out automatically
      const over = r.pub(0).ses[0].over;
      expect(over).toMatchObject({ cleared: true });
      expect(r.bank, `m=${m}`).toBe(990 + pay(10, minesCents(25 - m, m)));
      expect(r.stakes).toBe(0);
    }
  });

  it('cash out after one or more safe tiles pays floor(stake x multiplier)', () => {
    for (const [m, k, stake] of [[3, 1, 100], [3, 2, 100], [5, 3, 33], [10, 4, 17], [3, 5, 499]] as [number, number, number][]) {
      const mines = Array.from({ length: m }, (_, i) => 24 - i);
      const r = start(mines, stake);
      no(r.game(0, 'cash')); // nothing revealed yet
      expect(r.bank).toBe(1000 - stake);
      for (let i = 0; i < k; i++) yes(r.game(0, 'pick', { i }));
      no(r.game(0, 'pick', { i: 0 })); // already open
      no(r.game(0, 'pick', { i: 25 }));
      no(r.game(0, 'pick', { i: -1 }));
      no(r.game(0, 'pick', { i: 1.5 }));
      expect(r.pub(0).ses[0].over).toBeNull();
      yes(r.game(0, 'cash'));
      expect(r.bank, `m=${m} k=${k}`).toBe(1000 - stake + pay(stake, minesCents(k, m)));
      expect(r.pub(0).ses[0].over).toMatchObject({ paid: pay(stake, minesCents(k, m)) });
      expect(r.pub(0).ses[0].mines).toEqual(mines.slice().sort((a, b) => a - b));
      no(r.game(0, 'cash'));
      no(r.game(0, 'pick', { i: 9 }));
      yes(r.game(0, 'start', { amt: 10, mines: 3 })); // a new game may start right away
    }
  });

  it('hitting a mine loses the stake, whatever was revealed before', () => {
    const r = start([4, 5, 6]);
    yes(r.game(0, 'pick', { i: 0 }));
    yes(r.game(0, 'pick', { i: 1 }));
    yes(r.game(0, 'pick', { i: 5 }));
    expect(r.pub(0).ses[0].over).toMatchObject({ hit: 5, paid: 0 });
    expect(r.pub(0).ses[0].mines).toEqual([4, 5, 6]);
    expect([r.bank, r.stakes]).toEqual([900, 0]);
    no(r.game(0, 'cash'));
  });

  it('20 s without a move: refund if nothing was revealed', () => {
    const r = start([0, 1, 2]);
    r.advance(19_900);
    expect(r.pub(0).ses[0].over).toBeNull();
    expect(r.bank).toBe(900);
    const mark = r.mark();
    r.advance(100);
    expect(r.pub(0).ses[0].over).toMatchObject({ refund: true });
    expect([r.bank, r.stakes]).toEqual([1000, 0]);
    expect(r.events(LOCAL, 'res', mark)).toEqual([]); // a refund is not a result
    expect(r.player(0).stats.wagered).toBe(0);
  });

  it('20 s without a move: cash out if at least one safe tile is open; every move restarts the clock', () => {
    const r = start([0, 1, 2]);
    r.advance(15_000);
    yes(r.game(0, 'pick', { i: 10 }));
    r.advance(15_000);
    expect(r.pub(0).ses[0].over).toBeNull();
    yes(r.game(0, 'pick', { i: 11 }));
    r.advance(19_900);
    expect(r.pub(0).ses[0].over).toBeNull();
    r.advance(100);
    expect(r.pub(0).ses[0].over).toMatchObject({ auto: true });
    expect(r.bank).toBe(900 + 125);
  });

  it('walking away or disconnecting: cash out if possible, otherwise refund', () => {
    for (const how of ['leave', 'disconnect']) {
      for (const picks of [0, 2]) {
        const r = start([0, 1, 2], 100, 2);
        yes(r.game(1, 'start', { amt: 100, mines: 3 }));
        const safe = safeTiles(r.station(0).ses.get(1).mines);
        for (let k = 0; k < picks; k++) yes(r.game(1, 'pick', { i: safe[k] }));
        if (how === 'leave') yes(r.act(1, 'leave')); else r.engine.onDisconnect('c1');
        expect(r.pub(0).ses[1].over, `${how} ${picks}`).toBeTruthy();
        expect(r.bank).toBe(800 + (picks ? 125 : 100));
        expect(r.pub(0).ses[0].over).toBeNull(); // the neighbour's game is untouched
      }
    }
  });

  it('each player has an independent board', () => {
    const r = start([0, 1, 2], 100, 2);
    r.rng.push(...minesScript([10, 11, 12, 13, 14]));
    yes(r.game(1, 'start', { amt: 50, mines: 5 }));
    yes(r.game(1, 'pick', { i: 0 })); // a mine for player 0, safe for player 1
    yes(r.game(0, 'pick', { i: 10 })); // and the other way round
    expect(r.pub(0).ses[0].over).toBeNull();
    expect(r.pub(0).ses[1].over).toBeNull();
    yes(r.game(0, 'pick', { i: 0 }));
    expect(r.pub(0).ses[0].over).toMatchObject({ hit: 0 });
    yes(r.game(1, 'cash'));
    expect(r.bank).toBe(850 + pay(50, 121));
  });

  it('with the real rng the mines are well spread over the 25 tiles', () => {
    const r = table('mines', 1);
    const count = new Array(25).fill(0);
    for (let k = 0; k < 500; k++) {
      yes(r.game(0, 'start', { amt: 10, mines: 5 }));
      const m: number[] = r.station(0).ses.get(0).mines;
      expect(new Set(m).size).toBe(5);
      for (const x of m) { expect(Number.isInteger(x) && x >= 0 && x < 25).toBe(true); count[x]++; }
      r.act(0, 'leave'); r.goto(0, 0);
      r.advance(50);
    }
    for (const c of count) { expect(c).toBeGreaterThan(50); expect(c).toBeLessThan(160); } // mean 100
    expect(r.bank).toBe(1000);
  });
});

// =====================================================================================
describe('cursed tower', () => {
  function start(diff: string, traps: number[], amt = 100): Rig {
    const r = table('tower', 1);
    r.rng.push(...traps);
    yes(r.game(0, 'start', { amt, diff }));
    expect(r.rng.ints).toEqual([]);
    return r;
  }
  const N: Record<string, number> = { easy: 4, medium: 3, hard: 2 };

  it('8 rows; easy / medium / hard have 4 / 3 / 2 tiles per row with one trap', () => {
    expect(CFG.tower.rows).toBe(8);
    expect(CFG.tower.tiles).toEqual(N);
    const r = table('tower', 1);
    for (const diff of [undefined, 'extreme', 'EASY', 4, null]) no(r.game(0, 'start', { amt: 10, diff }));
    expect(r.bank).toBe(1000);
    for (const diff of ['easy', 'medium', 'hard']) {
      yes(r.game(0, 'start', { amt: 10, diff }));
      const s = r.station(0).ses.get(0);
      expect(s.traps).toHaveLength(8);
      for (const t of s.traps) expect(Number.isInteger(t) && t >= 0 && t < N[diff]).toBe(true);
      expect(r.pub(0).ses[0].n).toBe(N[diff]);
      no(r.game(0, 'pick', { i: N[diff] })); // no such tile in this row
      no(r.game(0, 'pick', { i: -1 }));
      no(r.game(0, 'start', { amt: 10, diff }));
      yes(r.act(0, 'leave')); r.goto(0, 0);
    }
    expect(r.bank).toBe(1000);
  });

  it('multiplier per row: floor(100 * 0.97 * (n/(n-1))^rows) / 100; cash out any time after the first row', () => {
    expect(towerCents(1, 4)).toBe(129);
    expect(towerCents(3, 3)).toBe(327);
    expect(towerCents(8, 2)).toBe(24832);
    for (const diff of ['easy', 'medium', 'hard']) {
      const n = N[diff];
      for (const rows of [1, 2, 5, 7]) {
        const r = start(diff, [0, 0, 0, 0, 0, 0, 0, 0], 37);
        no(r.game(0, 'cash'));
        for (let k = 1; k <= rows; k++) {
          expect(Math.round(r.pub(0).ses[0].next * 100)).toBe(towerCents(k, n));
          yes(r.game(0, 'pick', { i: 1 }));
        }
        expect(r.pub(0).ses[0].picks).toHaveLength(rows);
        yes(r.game(0, 'cash'));
        expect(r.bank, `${diff} ${rows}`).toBe(1000 - 37 + pay(37, towerCents(rows, n)));
        expect(r.pub(0).ses[0].traps).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
      }
    }
  });

  it('the top row pays automatically', () => {
    for (const diff of ['easy', 'medium', 'hard']) {
      const n = N[diff];
      const r = start(diff, [1, 1, 1, 1, 1, 1, 1, 1], 10);
      for (let k = 0; k < 7; k++) yes(r.game(0, 'pick', { i: 0 }));
      expect(r.pub(0).ses[0].over).toBeNull();
      expect(r.bank).toBe(990);
      yes(r.game(0, 'pick', { i: 0 }));
      expect(r.pub(0).ses[0].over).toMatchObject({ top: true });
      expect(r.bank, diff).toBe(990 + pay(10, towerCents(8, n)));
      no(r.game(0, 'pick', { i: 0 }));
    }
  });

  it('a trap loses everything, on any row', () => {
    for (const row of [0, 3, 7]) {
      const traps = [0, 0, 0, 0, 0, 0, 0, 0];
      traps[row] = 1;
      const r = start('hard', traps);
      for (let k = 0; k < row; k++) yes(r.game(0, 'pick', { i: 1 }));
      yes(r.game(0, 'pick', { i: 1 }));
      expect(r.pub(0).ses[0].over).toMatchObject({ hit: 1, row, paid: 0 });
      expect([r.bank, r.stakes]).toEqual([900, 0]);
    }
  });

  it('timeout and walking away work as in Mines: cash out if a row was climbed, otherwise refund', () => {
    const a = start('easy', [0, 0, 0, 0, 0, 0, 0, 0]);
    a.advance(19_900);
    expect(a.bank).toBe(900);
    a.advance(100);
    expect(a.pub(0).ses[0].over).toMatchObject({ refund: true });
    expect(a.bank).toBe(1000);

    const b = start('easy', [0, 0, 0, 0, 0, 0, 0, 0]);
    b.advance(10_000);
    yes(b.game(0, 'pick', { i: 3 }));
    b.advance(19_900);
    expect(b.pub(0).ses[0].over).toBeNull();
    b.advance(100);
    expect(b.bank).toBe(900 + 129);

    const c = start('medium', [0, 0, 0, 0, 0, 0, 0, 0]);
    yes(c.game(0, 'pick', { i: 1 })); yes(c.game(0, 'pick', { i: 2 }));
    yes(c.act(0, 'leave'));
    expect(c.bank).toBe(900 + pay(100, towerCents(2, 3)));

    const d = start('medium', [0, 0, 0, 0, 0, 0, 0, 0]);
    d.engine.onDisconnect(LOCAL);
    expect(d.bank).toBe(1000);
  });
});

// =====================================================================================
describe('money wheel', () => {
  it('50 segments: 24 / 12 / 8 / 4 / 2 paying 2 / 4 / 6 / 12 / 24x - 96% for every colour', () => {
    expect(CFG.wheel.counts).toEqual([24, 12, 8, 4, 2]);
    expect(CFG.wheel.returns).toEqual([2, 4, 6, 12, 24]);
    expect(CFG.wheel.spinSeconds).toBe(5);
    for (let c = 0; c < 5; c++) expect((CFG.wheel.counts[c] * CFG.wheel.returns[c]) / 50).toBeCloseTo(0.96, 12);
  });

  it('every segment pays exactly the bets on its colour, after a 5 s spin', () => {
    const r = table('wheel', 2);
    const colourCount = [0, 0, 0, 0, 0];
    for (let seg = 0; seg < 50; seg++) {
      r.keepOpen();
      r.core.bank = 1000;
      for (let c = 0; c < 5; c++) yes(r.game(0, 'bet', { key: c, amt: 10 + c }));
      yes(r.game(1, 'bet', { key: 0, amt: 25 }));
      r.rng.push(seg);
      confirmAll(r, 2);
      expect(r.pub(0)).toMatchObject({ ph: 'run', res: seg });
      r.advance(4900);
      expect(r.pub(0).ph).toBe('run');
      r.advance(100);
      expect(r.pub(0).ph).toBe('res');
      const colour: number = r.pub(0).hist[0];
      expect(Number.isInteger(colour) && colour >= 0 && colour < 5).toBe(true);
      colourCount[colour]++;
      const staked = 10 + 11 + 12 + 13 + 14 + 25;
      expect(r.bank, `segment ${seg}`).toBe(1000 - staked + (10 + colour) * [2, 4, 6, 12, 24][colour] + (colour === 0 ? 50 : 0));
      r.advance(CFG.time.resultHold * 1000);
    }
    expect(colourCount).toEqual([24, 12, 8, 4, 2]); // the wheel really has the advertised segments
  });

  it('only the five colours can be backed', () => {
    const r = table('wheel', 1);
    for (const key of [5, -1, 0.5, '0', 'Gold', null, undefined]) no(r.game(0, 'bet', { key, amt: 10 }));
    expect(r.bank).toBe(1000);
  });
});

// =====================================================================================
describe('higher or lower', () => {
  /** Start with a given first card (rank 1..13). */
  function start(rank: number, amt = 100): Rig {
    const r = table('hilo', 1);
    r.rng.push(rank - 1, 0);
    yes(r.game(0, 'start', { amt }));
    expect(r.pub(0).ses[0]).toMatchObject({ card: rank, k: 0, mult: 1, a: amt });
    return r;
  }
  const next = (r: Rig, rank: number): void => { r.rng.push(rank - 1, 0); };
  /** Return in hundredths after a chain of probabilities (each step multiplies by 0.98 / p). */
  const chain = (...ps: number[]): number => ps.reduce((m, p) => m * (0.98 / p), 1);

  it('ranks 2-12: "higher or same" has probability (14-r)/13, "lower or same" r/13; "same" is not offered', () => {
    for (let rank = 2; rank <= 12; rank++) {
      for (const [o, p, winCard, loseCard] of [['hi', (14 - rank) / 13, rank, rank - 1], ['lo', rank / 13, rank, rank + 1]] as [string, number, number, number][]) {
        const w = start(rank);
        no(w.game(0, 'guess', { o: 'same' }));
        no(w.game(0, 'guess', { o: 'up' }));
        no(w.game(0, 'guess', {}));
        no(w.game(0, 'cash')); // nothing guessed yet
        next(w, winCard); // the SAME rank counts as correct
        yes(w.game(0, 'guess', { o }));
        expect(w.pub(0).ses[0]).toMatchObject({ card: winCard, k: 1, over: null });
        expect(w.pub(0).ses[0].mult).toBeCloseTo(0.98 / p, 9);
        yes(w.game(0, 'cash'));
        expect(w.bank, `rank ${rank} ${o}`).toBe(900 + Math.floor(100 * chain(p) + 1e-9));
        const l = start(rank);
        next(l, loseCard);
        yes(l.game(0, 'guess', { o }));
        expect(l.pub(0).ses[0].over).toMatchObject({ paid: 0 });
        expect([l.bank, l.stakes]).toEqual([900, 0]);
      }
    }
  });

  it('Ace: "higher" (12/13) or "same" (1/13)', () => {
    const a = start(A);
    no(a.game(0, 'guess', { o: 'lo' }));
    next(a, 2);
    yes(a.game(0, 'guess', { o: 'hi' }));
    yes(a.game(0, 'cash'));
    expect(a.bank).toBe(900 + Math.floor(100 * chain(12 / 13))); // 1.0616 -> $106
    expect(a.bank).toBe(1006);
    const b = start(A);
    next(b, A);
    yes(b.game(0, 'guess', { o: 'hi' })); // another Ace is NOT higher
    expect(b.bank).toBe(900);
    const c = start(A);
    next(c, A);
    yes(c.game(0, 'guess', { o: 'same' }));
    yes(c.game(0, 'cash'));
    expect(c.bank).toBe(900 + 1274); // 0.98 * 13 = 12.74
    const d = start(A);
    next(d, 2);
    yes(d.game(0, 'guess', { o: 'same' }));
    expect(d.bank).toBe(900);
  });

  it('King: "lower" (12/13) or "same" (1/13)', () => {
    const a = start(K);
    no(a.game(0, 'guess', { o: 'hi' }));
    next(a, 12);
    yes(a.game(0, 'guess', { o: 'lo' }));
    yes(a.game(0, 'cash'));
    expect(a.bank).toBe(1006);
    const b = start(K);
    next(b, K);
    yes(b.game(0, 'guess', { o: 'lo' })); // another King is NOT lower
    expect(b.bank).toBe(900);
    const c = start(K);
    next(c, K);
    yes(c.game(0, 'guess', { o: 'same' }));
    yes(c.game(0, 'cash'));
    expect(c.bank).toBe(900 + 1274);
  });

  it('the return compounds over a streak and the stake is lost on the first wrong guess', () => {
    const r = start(7);
    next(r, 9); yes(r.game(0, 'guess', { o: 'hi' })); // p 7/13
    next(r, 3); yes(r.game(0, 'guess', { o: 'lo' })); // p 9/13
    next(r, 11); yes(r.game(0, 'guess', { o: 'hi' })); // p 11/13
    expect(r.pub(0).ses[0].k).toBe(3);
    expect(r.pub(0).ses[0].mult).toBeCloseTo(chain(7 / 13, 9 / 13, 11 / 13), 9);
    yes(r.game(0, 'cash'));
    expect(r.bank).toBe(900 + Math.floor(100 * chain(7 / 13, 9 / 13, 11 / 13))); // 0.98^3 * 2197 / 693 = 2.9838 -> $298
    expect(r.bank).toBe(1198);
    const l = start(7);
    next(l, 9); yes(l.game(0, 'guess', { o: 'hi' }));
    next(l, 10); yes(l.game(0, 'guess', { o: 'lo' }));
    expect(l.bank).toBe(900);
    no(l.game(0, 'cash'));
  });

  it('10 correct guesses cash out automatically', () => {
    const r = start(A);
    for (let k = 1; k <= 10; k++) {
      expect(r.pub(0).ses[0].over).toBeNull();
      expect(r.bank).toBe(900);
      const from = k % 2 === 1 ? A : K;
      next(r, from === A ? K : A);
      yes(r.game(0, 'guess', { o: from === A ? 'hi' : 'lo' }));
    }
    expect(r.pub(0).ses[0].over).toMatchObject({ top: true });
    expect(r.pub(0).ses[0].k).toBe(10);
    const expected = Math.floor(100 * Math.pow((0.98 * 13) / 12, 10)); // 1.819 -> $181
    expect(expected).toBe(181);
    expect([r.bank, r.stakes]).toEqual([900 + expected, 0]);
    no(r.game(0, 'guess', { o: 'hi' }));
  });

  it('timeout and walking away work as in Mines', () => {
    const a = start(7);
    a.advance(19_900);
    expect(a.bank).toBe(900);
    a.advance(100);
    expect(a.pub(0).ses[0].over).toMatchObject({ refund: true });
    expect(a.bank).toBe(1000);

    const b = start(7);
    b.advance(12_000);
    next(b, 7); yes(b.game(0, 'guess', { o: 'hi' }));
    b.advance(19_900);
    expect(b.pub(0).ses[0].over).toBeNull();
    b.advance(100);
    expect(b.pub(0).ses[0].over).toMatchObject({ auto: true });
    expect(b.bank).toBe(900 + 182);

    const c = start(7);
    next(c, 7); yes(c.game(0, 'guess', { o: 'lo' }));
    yes(c.act(0, 'leave'));
    expect(c.bank).toBe(900 + 182);

    const d = start(7);
    yes(d.act(0, 'leave'));
    expect(d.bank).toBe(1000);
  });

  it('with the real rng every new card is a rank 1..13 and all ranks appear', () => {
    const r = table('hilo', 1);
    const seen = new Set<number>();
    for (let k = 0; k < 300; k++) {
      r.core.bank = 1000;
      yes(r.game(0, 'start', { amt: 10 }));
      const c = r.pub(0).ses[0].card;
      expect(Number.isInteger(c) && c >= 1 && c <= 13).toBe(true);
      seen.add(c);
      yes(r.game(0, 'guess', { o: c === 1 ? 'hi' : 'lo' }));
      const s = r.pub(0).ses[0];
      expect(Number.isInteger(s.card) && s.card >= 1 && s.card <= 13).toBe(true);
      const won = c === 1 ? s.card > 1 : c === 13 ? s.card < 13 : s.card <= c;
      expect(!s.over).toBe(won);
      if (!s.over) yes(r.game(0, 'cash'));
      r.advance(40);
    }
    expect(seen.size).toBe(13);
  });
});

// =====================================================================================
describe('closing time', () => {
  it('everything still running is finished by its safe default within 20 s, so nothing is at stake when the quota is paid', () => {
    const r = casino(6, ['crash', 'blackjack', 'mines', 'tower', 'hilo', 'slots']);
    for (let s = 0; s < 6; s++) yes(r.goto(s, s));
    r.step = 0;
    r.jumpTo(r.core.phaseEnd - 2000);
    // P1 blackjack 10,9 against dealer 10,8   P2 mines   P3 tower (untouched)   P4 hilo with one correct guess   P5 slots
    yes(r.game(1, 'bet', { amt: 100 }));
    r.rng.push(...shoeScript(CFG.blackjack.decks, [10, 10, 9, 8]));
    yes(r.game(1, 'confirm'));
    expect(r.pub(1).ph).toBe('run');
    r.rng.push(...minesScript([0, 1, 2]));
    yes(r.game(2, 'start', { amt: 100, mines: 3 }));
    yes(r.game(2, 'pick', { i: 20 }));
    r.rng.push(0, 0, 0, 0, 0, 0, 0, 0);
    yes(r.game(3, 'start', { amt: 100, diff: 'easy' }));
    r.rng.push(6, 0);
    yes(r.game(4, 'start', { amt: 50, }));
    r.rng.push(6, 0);
    yes(r.game(4, 'guess', { o: 'hi' }));
    yes(r.game(0, 'bet', { amt: 30 })); // the crash round is still in its betting window when the casino closes
    r.rng.pushFloat(uForCrash(50));
    r.advance(1500);
    r.rng.push(slotStrip(1), slotStrip(1), slotStrip(1));
    yes(r.game(5, 'spin', { amt: 20 })); // spun half a second before closing
    let bank = 1000 - 100 - 100 - 100 - 50 - 30 - 20;
    expect([r.bank, r.stakes]).toEqual([bank, 400]);
    r.advance(500);
    expect(r.core.phase).toBe('closing');
    const closedAt = r.now;
    expect(r.pub(0)).toMatchObject({ ph: 'run', t0: closedAt }); // pending shared rounds start now
    // no new bets anywhere
    for (const [s, a, extra] of [[0, 'bet', { amt: 10 }], [1, 'bet', { amt: 10 }], [5, 'spin', { amt: 10 }]] as [number, string, any][]) no(r.game(s, a, extra));
    r.advance(1500);
    bank += 200; // slots: three lemons 10x
    expect(r.bank).toBe(bank);
    // decisions inside running games are still allowed while the casino closes
    r.advance(8400);
    yes(r.game(2, 'pick', { i: 21 }));
    expect(r.bank).toBe(bank);
    r.advance(100);
    bank += 200; // blackjack: 12 s without a decision = stand on 19 against 18
    expect(r.pub(1).ph).toBe('res');
    expect(r.bank).toBe(bank);
    r.advance(7900);
    expect(r.bank).toBe(bank);
    r.advance(100);
    bank += 100; // tower: untouched for 20 s -> refund
    bank += 91; // hilo: 20 s after the last guess -> cash out 50 x 1.82
    expect(r.bank).toBe(bank);
    expect(r.core.phase).toBe('closing');
    expect(r.stakes).toBe(130); // mines (moved 10 s ago) and the rocket are still live
    while (r.core.phase === 'closing') r.advance(100);
    const forcedAt = r.now;
    expect(forcedAt - closedAt).toBe(20_000);
    expect(r.core.phase).toBe('payment');
    bank += pay(100, minesCents(2, 3)); // mines: forced cash-out with two safe tiles
    bank += pay(30, crashCents(20_000)); // crash: everybody jumps at the multiplier of the deadline
    expect(r.stakes).toBe(0);
    expect(openStakes(r)).toBe(0);
    for (const st of r.engine.debug().stations) expect(st.active()).toBe(false);
    expect(r.core.paid).toEqual({ quota: CFG.quotas[0], ok: true, bank: bank - CFG.quotas[0] });
    expect(r.bank).toBe(bank - CFG.quotas[0]);
    for (let s = 0; s < 6; s++) expect(r.player(s).st).toBe(-1); // everyone is sent away from the tables
  });

  it('a shared betting window that is open at closing time starts at once; an empty one just closes', () => {
    const r = casino(2, ['roulette', 'wheel', 'slots', 'mines', 'tower', 'hilo']);
    r.goto(0, 0); r.goto(1, 1);
    r.jumpTo(r.core.phaseEnd - 3000);
    yes(r.game(0, 'bet', { key: 'n5', amt: 10 }));
    yes(r.game(1, 'bet', { key: 0, amt: 10 }));
    yes(r.game(1, 'clear'));
    r.rng.push(5);
    r.jumpTo(r.core.phaseEnd);
    expect(r.core.phase).toBe('closing');
    expect(r.pub(0)).toMatchObject({ ph: 'run', res: 5 });
    expect(r.pub(1).ph).toBe('idle');
    r.advance(CFG.roulette.spinSeconds * 1000 - 100);
    expect(r.core.phase).toBe('closing');
    expect(r.bank).toBe(990);
    r.advance(100);
    // the spin pays, and with nothing else running there is no need to wait the full 20 s
    expect(r.core.phase).toBe('payment');
    expect(r.core.paid).toEqual({ quota: CFG.quotas[0], ok: true, bank: 990 + 360 - CFG.quotas[0] });
  });

  it('a disconnected player\'s chips stay on the table and are paid into the shared bank', () => {
    const r = table('roulette', 2);
    yes(r.game(1, 'bet', { key: 'n9', amt: 10 }));
    r.engine.onDisconnect('c1');
    r.rng.push(9);
    r.advance(10_000 + CFG.roulette.spinSeconds * 1000);
    expect(r.bank).toBe(990 + 360);
    expect(r.player(1).stats.returned).toBe(360);
  });
});

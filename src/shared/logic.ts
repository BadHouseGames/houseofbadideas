// Pure rules and payout maths for the 12 games. No DOM, no network, no clock.
// "Return" (mult) is always the TOTAL paid back including the stake.

import { CFG, GAME_IDS, GAME_INFO, type GameId } from '../config';
import { type Rng, shuffle } from './rng';

/** Integer dollars, rounded down. The epsilon absorbs binary float noise (100 * 2.3 = 229.999...). */
export function payout(stake: number, mult: number): number {
  return Math.floor(stake * mult + 1e-7);
}

// ---------------------------------------------------------------- cards
// A card is an integer 0..51: rank = c % 13 + 1 (1 = Ace .. 13 = King), suit = floor(c / 13).
export const rankOf = (c: number): number => (c % 13) + 1;
export const suitOf = (c: number): number => Math.floor(c / 13);

/** A shoe of n decks. Cards are drawn without replacement with a lazy Fisher-Yates. */
export class Shoe {
  private cards: number[];
  private pos = 0;
  constructor(decks: number, private rng: Rng) {
    this.cards = [];
    for (let d = 0; d < decks; d++) for (let c = 0; c < 52; c++) this.cards.push(c);
  }
  draw(): number {
    const n = this.cards.length;
    if (this.pos >= n) throw new Error('shoe empty');
    const j = this.pos + this.rng.int(n - this.pos);
    const t = this.cards[this.pos];
    this.cards[this.pos] = this.cards[j];
    this.cards[j] = t;
    return this.cards[this.pos++];
  }
}

// ---------------------------------------------------------------- blackjack
export function bjCardValue(c: number): number {
  const r = rankOf(c);
  return r >= 10 ? 10 : r; // Ace counted as 1 here
}
export function bjValue(cards: number[]): { total: number; soft: boolean } {
  let total = 0;
  let aces = 0;
  for (const c of cards) {
    const v = bjCardValue(c);
    total += v;
    if (v === 1) aces++;
  }
  if (aces > 0 && total + 10 <= 21) return { total: total + 10, soft: true };
  return { total, soft: false };
}
export function bjIsNatural(cards: number[], fromSplit: boolean): boolean {
  return !fromSplit && cards.length === 2 && bjValue(cards).total === 21;
}
/** Dealer stands on every 17 or higher (including soft 17). */
export function bjDealerPlay(dealer: number[], draw: () => number): number[] {
  const d = dealer.slice();
  while (bjValue(d).total < 17) d.push(draw());
  return d;
}
/** Return multiplier of one finished player hand against the final dealer hand. */
export function bjSettle(cards: number[], fromSplit: boolean, dealer: number[]): number {
  const B = CFG.blackjack;
  const p = bjValue(cards).total;
  if (p > 21) return 0;
  const pNat = bjIsNatural(cards, fromSplit);
  const dNat = bjIsNatural(dealer, false);
  if (dNat) return pNat ? B.push : 0;
  if (pNat) return B.natural;
  const d = bjValue(dealer).total;
  if (d > 21) return B.win;
  if (p > d) return B.win;
  if (p === d) return B.push;
  return 0;
}
export function bjCanSplit(cards: number[]): boolean {
  return cards.length === 2 && bjCardValue(cards[0]) === bjCardValue(cards[1]);
}

// ---------------------------------------------------------------- roulette
export const ROULETTE_RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
/** European single-zero wheel order, used for drawing. */
export const ROULETTE_WHEEL = [
  0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9, 22, 18, 29,
  7, 28, 12, 35, 3, 26,
];
const ROULETTE_OUTSIDE = ['red', 'black', 'odd', 'even', 'low', 'high', 'd1', 'd2', 'd3', 'c1', 'c2', 'c3'];
/** Bet keys: 'n0'..'n36' or one of the outside bets. */
export function isRouletteKey(k: unknown): k is string {
  if (typeof k !== 'string') return false;
  if (ROULETTE_OUTSIDE.includes(k)) return true;
  const m = /^n(\d{1,2})$/.exec(k);
  return !!m && Number(m[1]) <= 36 && String(Number(m[1])) === m[1];
}
export function rouletteSpin(rng: Rng): number {
  return rng.int(37);
}
export function rouletteMult(key: string, n: number): number {
  const R = CFG.roulette;
  // Unknown keys ('n', 'n01', 'n37', ...) and impossible results never pay.
  if (!isRouletteKey(key) || !Number.isInteger(n) || n < 0 || n > 36) return 0;
  if (key[0] === 'n') return Number(key.slice(1)) === n ? R.straight : 0;
  if (n === 0) return 0; // zero loses every outside bet
  switch (key) {
    case 'red': return ROULETTE_RED.has(n) ? R.even : 0;
    case 'black': return ROULETTE_RED.has(n) ? 0 : R.even;
    case 'odd': return n % 2 === 1 ? R.even : 0;
    case 'even': return n % 2 === 0 ? R.even : 0;
    case 'low': return n <= 18 ? R.even : 0;
    case 'high': return n >= 19 ? R.even : 0;
    case 'd1': return n <= 12 ? R.dozen : 0;
    case 'd2': return n >= 13 && n <= 24 ? R.dozen : 0;
    case 'd3': return n >= 25 ? R.dozen : 0;
    case 'c1': return n % 3 === 1 ? R.dozen : 0;
    case 'c2': return n % 3 === 2 ? R.dozen : 0;
    case 'c3': return n % 3 === 0 ? R.dozen : 0;
  }
  return 0;
}

// ---------------------------------------------------------------- slots
const SLOT_STRIP: number[] = [];
CFG.slots.weights.forEach((w, sym) => { for (let i = 0; i < w; i++) SLOT_STRIP.push(sym); });
export const SLOT_STRIP_LEN = SLOT_STRIP.length; // 20
/** Three independent reels; each value is a symbol index into CFG.slots.symbols. */
export function slotsSpin(rng: Rng): [number, number, number] {
  return [SLOT_STRIP[rng.int(SLOT_STRIP_LEN)], SLOT_STRIP[rng.int(SLOT_STRIP_LEN)], SLOT_STRIP[rng.int(SLOT_STRIP_LEN)]];
}
export function slotsMult(r: readonly number[]): number {
  if (r[0] === r[1] && r[1] === r[2]) return CFG.slots.three[r[0]];
  const cherries = (r[0] === 0 ? 1 : 0) + (r[1] === 0 ? 1 : 0) + (r[2] === 0 ? 1 : 0);
  return cherries === 2 ? CFG.slots.twoCherries : 0;
}
export const SLOT_SKULL = CFG.slots.symbols.indexOf('skull');
export function slotsIsAlarm(r: readonly number[]): boolean {
  return r[0] === SLOT_SKULL && r[1] === SLOT_SKULL && r[2] === SLOT_SKULL;
}

// ---------------------------------------------------------------- crash
/** u uniform in [0,1). crash = max(1.00, floor(100 * 0.97 / (1-u)) / 100), capped. */
export function crashPoint(u: number): number {
  const C = CFG.crash;
  const raw = Math.floor((100 * C.houseFactor) / (1 - u)) / 100;
  return Math.min(C.cap, Math.max(1, raw));
}
/** Displayed multiplier after `ms` of flight: exp(0.12 * seconds). */
export function crashMultAt(ms: number): number {
  return Math.exp(CFG.crash.growth * (Math.max(0, ms) / 1000));
}
export function crashMsFor(mult: number): number {
  return (Math.log(Math.max(1, mult)) / CFG.crash.growth) * 1000;
}
export const floor2 = (x: number): number => Math.floor(x * 100 + 1e-9) / 100;

// ---------------------------------------------------------------- plinko
/** 12 independent fair left(0)/right(1) moves. */
export function plinkoPath(rng: Rng): number[] {
  const p: number[] = [];
  for (let i = 0; i < CFG.plinko.rows; i++) p.push(rng.int(2));
  return p;
}
export function plinkoSlot(path: readonly number[]): number {
  let s = 0;
  for (const b of path) s += b;
  return s;
}
export type PlinkoRisk = 'low' | 'high';
export function plinkoMult(risk: PlinkoRisk, slot: number): number {
  return CFG.plinko[risk][slot];
}

// ---------------------------------------------------------------- duck race
export function duckWinner(rng: Rng): number {
  let x = rng.int(100);
  for (let i = 0; i < CFG.duck.chance.length; i++) {
    if (x < CFG.duck.chance[i]) return i;
    x -= CFG.duck.chance[i];
  }
  return CFG.duck.chance.length - 1;
}
export function duckMult(betDuck: number, winner: number): number {
  return betDuck === winner ? CFG.duck.returns[betDuck] : 0;
}

// ---------------------------------------------------------------- baccarat
export function baccCardValue(c: number): number {
  const r = rankOf(c);
  return r >= 10 ? 0 : r;
}
export function baccScore(cards: number[]): number {
  let s = 0;
  for (const c of cards) s += baccCardValue(c);
  return s % 10;
}
export type BaccSide = 'P' | 'B' | 'T';
/** Should the banker draw, given its two-card total and the player's third card value (null = player stood)? */
export function baccBankerDraws(bankerTotal: number, playerThird: number | null): boolean {
  if (playerThird === null) return bankerTotal <= 5;
  const t = playerThird;
  switch (bankerTotal) {
    case 0: case 1: case 2: return true;
    case 3: return t !== 8;
    case 4: return t >= 2 && t <= 7;
    case 5: return t >= 4 && t <= 7;
    case 6: return t === 6 || t === 7;
    default: return false;
  }
}
export function baccDeal(draw: () => number): { P: number[]; B: number[]; win: BaccSide } {
  const P = [draw()];
  const B = [draw()];
  P.push(draw());
  B.push(draw());
  const p0 = baccScore(P);
  const b0 = baccScore(B);
  if (p0 < 8 && b0 < 8) {
    let third: number | null = null;
    if (p0 <= 5) {
      const c = draw();
      P.push(c);
      third = baccCardValue(c);
    }
    if (baccBankerDraws(b0, third)) B.push(draw());
  }
  const p = baccScore(P);
  const b = baccScore(B);
  return { P, B, win: p > b ? 'P' : b > p ? 'B' : 'T' };
}
export function baccMult(bet: BaccSide, win: BaccSide): number {
  const C = CFG.baccarat;
  if (win === 'T') return bet === 'T' ? C.tie : 1; // Player/Banker bets are returned on a tie
  if (bet === win) return bet === 'P' ? C.player : C.banker;
  return 0;
}

// ---------------------------------------------------------------- keno
/** 10 distinct numbers from 1..40 in draw order. */
export function kenoDraw(rng: Rng): number[] {
  const K = CFG.keno;
  const a = Array.from({ length: K.numbers }, (_, i) => i + 1);
  for (let i = 0; i < K.draws; i++) {
    const j = i + rng.int(K.numbers - i);
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  }
  return a.slice(0, K.draws);
}
export function kenoQuickPick(rng: Rng): number[] {
  const K = CFG.keno;
  const a = Array.from({ length: K.numbers }, (_, i) => i + 1);
  shuffle(a, rng);
  return a.slice(0, K.picks).sort((x, y) => x - y);
}
export function isKenoPick(p: unknown): p is number[] {
  const K = CFG.keno;
  if (!Array.isArray(p) || p.length !== K.picks) return false;
  const seen = new Set<number>();
  for (const n of p) {
    if (!Number.isInteger(n) || n < 1 || n > K.numbers || seen.has(n)) return false;
    seen.add(n);
  }
  return true;
}
export function kenoMatches(picks: readonly number[], draw: readonly number[]): number {
  let m = 0;
  for (const n of picks) if (draw.includes(n)) m++;
  return m;
}
export function kenoMult(matches: number): number {
  return CFG.keno.returns[matches] ?? 0;
}

// ---------------------------------------------------------------- mines
/** floor(100 * 0.97 * C(25,k) / C(25-m,k)) / 100, computed exactly with BigInt. */
export function minesMult(k: number, m: number): number {
  const N = CFG.mines.size;
  if (k <= 0) return 1;
  if (k > N - m) throw new Error('mines: too many picks');
  let num = 1n;
  let den = 1n;
  for (let i = 0; i < k; i++) {
    num *= BigInt(N - i);
    den *= BigInt(N - m - i);
  }
  const factor = BigInt(Math.round(CFG.mines.houseFactor * 100));
  return Number((factor * num) / den) / 100;
}
export function minesPlace(m: number, rng: Rng): number[] {
  const N = CFG.mines.size;
  const a = Array.from({ length: N }, (_, i) => i);
  shuffle(a, rng);
  return a.slice(0, m).sort((x, y) => x - y);
}

// ---------------------------------------------------------------- cursed tower
/** floor(100 * 0.97 * (n/(n-1))^k) / 100, computed exactly with BigInt. */
export function towerMult(k: number, n: number): number {
  if (k <= 0) return 1;
  const factor = BigInt(Math.round(CFG.tower.houseFactor * 100));
  const num = BigInt(n) ** BigInt(k);
  const den = BigInt(n - 1) ** BigInt(k);
  return Number((factor * num) / den) / 100;
}
/** One trap index per row. */
export function towerTraps(n: number, rng: Rng): number[] {
  const t: number[] = [];
  for (let i = 0; i < CFG.tower.rows; i++) t.push(rng.int(n));
  return t;
}

// ---------------------------------------------------------------- money wheel
/** 50 segments; value = colour index into CFG.wheel.colors. Rare colours are spread around the wheel. */
export const WHEEL_LAYOUT: number[] = (() => {
  const L = new Array<number>(50).fill(0);
  for (const i of [0, 25]) L[i] = 4; // gold
  for (const i of [6, 18, 31, 43]) L[i] = 3; // purple
  for (const i of [3, 9, 15, 21, 28, 34, 40, 46]) L[i] = 2; // green
  for (const i of [1, 5, 11, 13, 19, 23, 26, 30, 36, 38, 44, 48]) L[i] = 1; // blue
  return L;
})();
export function wheelSpin(rng: Rng): number {
  return rng.int(WHEEL_LAYOUT.length);
}
export function wheelMult(betColor: number, segment: number): number {
  return WHEEL_LAYOUT[segment] === betColor ? CFG.wheel.returns[betColor] : 0;
}

// ---------------------------------------------------------------- higher or lower
export type HiloChoice = 'hi' | 'lo' | 'same';
export interface HiloOption { o: HiloChoice; p: number; label: string }
export function hiloRank(rng: Rng): number {
  return rng.int(13) + 1;
}
export function hiloOptions(rank: number): HiloOption[] {
  if (rank === 1) return [{ o: 'hi', p: 12 / 13, label: 'Higher' }, { o: 'same', p: 1 / 13, label: 'Same' }];
  if (rank === 13) return [{ o: 'lo', p: 12 / 13, label: 'Lower' }, { o: 'same', p: 1 / 13, label: 'Same' }];
  return [
    { o: 'hi', p: (14 - rank) / 13, label: 'Higher or same' },
    { o: 'lo', p: rank / 13, label: 'Lower or same' },
  ];
}
export function hiloWins(choice: HiloChoice, rank: number, next: number): boolean {
  if (choice === 'same') return next === rank;
  if (rank === 1) return choice === 'hi' && next > rank;
  if (rank === 13) return choice === 'lo' && next < rank;
  return choice === 'hi' ? next >= rank : next <= rank;
}
export function hiloStep(rank: number, choice: HiloChoice): number {
  const opt = hiloOptions(rank).find((x) => x.o === choice);
  if (!opt) throw new Error('hilo: bad choice');
  return CFG.hilo.houseFactor / opt.p;
}

// ---------------------------------------------------------------- run helpers
/** 6 of the 12 games with at least one shared-round game and one solo game. */
export function pickFloorGames(rng: Rng): GameId[] {
  for (;;) {
    const g = shuffle(GAME_IDS.slice(), rng).slice(0, CFG.gamesPerFloor);
    if (g.some((x) => GAME_INFO[x].shared) && g.some((x) => !GAME_INFO[x].shared)) return g;
  }
}
export function floorOfDay(day: number): number {
  return Math.floor((day - 1) / CFG.daysPerFloor);
}
export function minBetForDay(day: number): number {
  return CFG.minBet[floorOfDay(day)];
}
/** Maximum single bet: the larger of the minimum bet and 50% of the current bank. */
export function maxBetFor(bank: number, minBet: number): number {
  return Math.max(minBet, Math.floor(bank * CFG.maxBetFraction));
}
export function loanAmount(quota: number): { receive: number; owe: number } {
  const receive = Math.floor(quota * CFG.loan.fraction);
  return { receive, owe: receive + Math.floor(receive * CFG.loan.interest) };
}

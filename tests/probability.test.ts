// Probability tests. Part A computes each game's return-to-player (RTP) exactly
// by enumeration or with exact fractions. Part B plays at least 1,000,000 rounds
// per game through cryptoRng() + the real logic and compares the result with
// the exact value, with a tolerance of 5 standard errors.
import { describe, expect, it } from 'vitest';
import { CFG } from '../src/config';
import { cryptoRng, type Rng } from '../src/shared/rng';
import * as L from '../src/shared/logic';

const ROUNDS = 1_000_000;
const Z = 5; // tolerance in standard errors (a correct game fails about once in 1.7 million checks)

const binom = (n: number, k: number): bigint => {
  let r = 1n;
  for (let i = 0; i < k; i++) r = (r * BigInt(n - i)) / BigInt(i + 1);
  return r;
};
const ratio = (a: bigint, b: bigint): number => Number((a * 10n ** 18n) / b) / 1e18;

/** Exact mean and variance of a payout distribution given as [probability, multiplier] pairs. */
function moments(dist: Array<[number, number]>): { mean: number; variance: number } {
  let m = 0;
  let q = 0;
  let p = 0;
  for (const [pr, x] of dist) {
    m += pr * x;
    q += pr * x * x;
    p += pr;
  }
  if (Math.abs(p - 1) > 1e-9) throw new Error('distribution does not sum to 1: ' + p);
  return { mean: m, variance: q - m * m };
}
/** Win-or-nothing bet: probability p of being paid mult. */
const binary = (p: number, mult: number) => moments([[p, mult], [1 - p, 0]]);

class Acc {
  n = 0;
  s = 0;
  q = 0;
  add(x: number): void {
    this.n++;
    this.s += x;
    this.q += x * x;
  }
  get mean(): number { return this.s / this.n; }
  /** Standard error of the mean from the sample variance. */
  get se(): number { return Math.sqrt(Math.max(0, this.q / this.n - this.mean * this.mean) / this.n); }
}

function check(label: string, simulated: number, exact: number, se: number): void {
  console.log(`RTP ${label}: simulated ${simulated.toFixed(5)}, exact ${exact.toFixed(5)}`);
  expect(Math.abs(simulated - exact), `${label}: simulated ${simulated} vs exact ${exact} (se ${se})`).toBeLessThan(Z * se + 1e-12);
}
function checkFreq(label: string, count: number, n: number, p: number): void {
  const se = Math.sqrt((p * (1 - p)) / n);
  expect(Math.abs(count / n - p), `${label}: frequency ${count / n} vs exact ${p}`).toBeLessThan(Z * se + 1e-12);
}
function chiLimit(df: number, z = 4.75): number {
  const a = 2 / (9 * df);
  return df * Math.pow(1 - a + z * Math.sqrt(a), 3);
}
function chiSquare(counts: ArrayLike<number>, expected: ArrayLike<number>): number {
  let x = 0;
  for (let i = 0; i < counts.length; i++) x += ((counts[i] - expected[i]) * (counts[i] - expected[i])) / expected[i];
  return x;
}
function scripted(values: number[]): Rng {
  let i = 0;
  return { int: () => values[i++], float: () => 0 };
}

const ROULETTE_KEYS = [
  ...Array.from({ length: 37 }, (_, i) => 'n' + i),
  'red', 'black', 'odd', 'even', 'low', 'high', 'd1', 'd2', 'd3', 'c1', 'c2', 'c3',
];

// ============================================================ A. exact values
describe('exact RTP (no simulation)', () => {
  it('slots: all 8000 reel stops give 95.89%', () => {
    let total = 0;
    let wins = 0;
    const hist = new Map<number, number>();
    for (let a = 0; a < 20; a++) for (let b = 0; b < 20; b++) for (let c = 0; c < 20; c++) {
      const m = L.slotsMult(L.slotsSpin(scripted([a, b, c])));
      total += m;
      if (m > 0) wins++;
      hist.set(m, (hist.get(m) ?? 0) + 1);
    }
    // 343 x 5 + 125 x 10 + 64 x 15 + 8 x 60 + 1 x 400 + (3 x 49 x 13) x 1.5 = 7671.5
    expect(total).toBeCloseTo(7671.5, 9);
    expect(total / 8000).toBeCloseTo(0.9589375, 12);
    expect(Object.fromEntries(hist)).toEqual({ 0: 8000 - 343 - 125 - 64 - 8 - 1 - 1911, 5: 343, 10: 125, 15: 64, 60: 8, 400: 1, 1.5: 1911 });
    expect(wins).toBe(2452);
    console.log(`RTP slots: exact ${(total / 8000).toFixed(5)} (hit rate ${(wins / 8000).toFixed(4)})`);
  });

  it('plinko: all 4096 paths give 97.81% (low) and 96.58% (high)', () => {
    const slots = new Array<number>(13).fill(0);
    let low = 0;
    let high = 0;
    for (let mask = 0; mask < 4096; mask++) {
      const path: number[] = [];
      for (let i = 0; i < 12; i++) path.push((mask >> i) & 1);
      const s = L.plinkoSlot(path);
      slots[s]++;
      low += L.plinkoMult('low', s);
      high += L.plinkoMult('high', s);
    }
    expect(slots).toEqual([1, 12, 66, 220, 495, 792, 924, 792, 495, 220, 66, 12, 1]);
    expect(low).toBeCloseTo(4006.2, 8);
    expect(high).toBeCloseTo(3955.8, 8);
    expect(low / 4096).toBeCloseTo(0.978076, 6);
    expect(high / 4096).toBeCloseTo(0.965771, 6);
    console.log(`RTP plinko: exact low ${(low / 4096).toFixed(5)}, high ${(high / 4096).toFixed(5)}`);
  });

  it('roulette: every one of the 49 bets returns exactly 36/37 = 97.30%', () => {
    for (const key of ROULETTE_KEYS) {
      let total = 0;
      let winners = 0;
      for (let n = 0; n <= 36; n++) {
        const m = L.rouletteMult(key, n);
        total += m;
        if (m > 0) winners++;
      }
      expect(total, key).toBe(36);
      expect(winners, key).toBe(key[0] === 'n' ? 1 : key[0] === 'd' || key[0] === 'c' ? 12 : 18);
    }
    // the three dozens (and the three columns) cover 1..36 exactly once
    for (let n = 1; n <= 36; n++) {
      expect(['d1', 'd2', 'd3'].filter((k) => L.rouletteMult(k, n) > 0).length).toBe(1);
      expect(['c1', 'c2', 'c3'].filter((k) => L.rouletteMult(k, n) > 0).length).toBe(1);
      expect(['red', 'black'].filter((k) => L.rouletteMult(k, n) > 0).length).toBe(1);
      expect(['odd', 'even'].filter((k) => L.rouletteMult(k, n) > 0).length).toBe(1);
      expect(['low', 'high'].filter((k) => L.rouletteMult(k, n) > 0).length).toBe(1);
    }
    console.log(`RTP roulette: exact ${(36 / 37).toFixed(5)} for every bet`);
  });

  it('duck race: 30%/3.2x, 22%/4.3x, 18%/5.3x, 14%/6.8x, 10%/9.5x, 6%/16x', () => {
    const wins = [0, 0, 0, 0, 0, 0];
    for (let x = 0; x < 100; x++) wins[L.duckWinner(scripted([x]))]++;
    expect(wins).toEqual([30, 22, 18, 14, 10, 6]);
    const want = [0.96, 0.946, 0.954, 0.952, 0.95, 0.96];
    const rtp = wins.map((w, d) => (w / 100) * L.duckMult(d, d));
    rtp.forEach((r, d) => expect(r).toBeCloseTo(want[d], 12));
    console.log(`RTP duck: exact ${rtp.map((r) => r.toFixed(4)).join(', ')}`);
  });

  it('keno: hypergeometric distribution gives 96.99%', () => {
    const total = binom(40, 4); // by symmetry: which 4 of 40 positions the picks occupy among 10 drawn / 30 not drawn
    expect(total).toBe(91390n);
    const ways = [0, 1, 2, 3, 4].map((m) => binom(10, m) * binom(30, 4 - m));
    expect(ways).toEqual([27405n, 40600n, 19575n, 3600n, 210n]);
    expect(ways.reduce((a, b) => a + b, 0n)).toBe(total);
    let rtp = 0;
    for (let m = 0; m <= 4; m++) rtp += (Number(ways[m]) / Number(total)) * L.kenoMult(m);
    expect(rtp).toBeCloseTo(88635 / 91390, 12);
    expect(rtp).toBeCloseTo(0.969854, 6);
    console.log(`RTP keno: exact ${rtp.toFixed(5)}`);
  });

  it('keno: brute force over all C(40,4) picks against one draw agrees with the formula', () => {
    const draw = L.kenoDraw(cryptoRng());
    const count = [0, 0, 0, 0, 0];
    for (let a = 1; a <= 37; a++) for (let b = a + 1; b <= 38; b++) for (let c = b + 1; c <= 39; c++) for (let d = c + 1; d <= 40; d++) {
      count[L.kenoMatches([a, b, c, d], draw)]++;
    }
    expect(count).toEqual([27405, 40600, 19575, 3600, 210]);
  });

  it('money wheel: every colour returns exactly 96%', () => {
    for (let color = 0; color < 5; color++) {
      let total = 0;
      for (let seg = 0; seg < 50; seg++) total += L.wheelMult(color, seg);
      expect(total / 50, CFG.wheel.colors[color]).toBeCloseTo(0.96, 12);
    }
    console.log('RTP wheel: exact 0.96000 for every colour');
  });

  it('mines: P(k safe tiles) x return is at most 97% and loses less than a cent of multiplier to rounding', () => {
    let min = 1;
    for (const m of [3, 5, 10]) {
      for (let k = 1; k <= 25 - m; k++) {
        const safe = binom(25 - m, k); // P(survive k) = C(25-m,k) / C(25,k)
        const all = binom(25, k);
        const cents = BigInt(Math.round(L.minesMult(k, m) * 100));
        // cents/100 * safe/all <= 0.97  <=>  cents * safe <= 97 * all
        expect(cents * safe <= 97n * all, `m=${m} k=${k} pays more than 97%`).toBe(true);
        // and the multiplier is the largest cent value that does so
        expect((cents + 1n) * safe > 97n * all, `m=${m} k=${k} is rounded down too far`).toBe(true);
        const ev = ratio(cents * safe, 100n * all);
        const p = ratio(safe, all);
        expect(ev).toBeGreaterThan(0.97 - 0.01 * p - 1e-12);
        expect(ev).toBeGreaterThan(0.96);
        min = Math.min(min, ev);
      }
    }
    console.log(`RTP mines: exact between ${min.toFixed(5)} and 0.97000 for every (mines, tiles)`);
  });

  it('cursed tower: P(k rows) x return is at most 97% and loses less than a cent of multiplier to rounding', () => {
    let min = 1;
    for (const n of [4, 3, 2]) {
      for (let k = 1; k <= 8; k++) {
        const num = BigInt(n - 1) ** BigInt(k); // P(survive k rows) = ((n-1)/n)^k
        const den = BigInt(n) ** BigInt(k);
        const cents = BigInt(Math.round(L.towerMult(k, n) * 100));
        expect(cents * num <= 97n * den, `n=${n} k=${k} pays more than 97%`).toBe(true);
        expect((cents + 1n) * num > 97n * den, `n=${n} k=${k} is rounded down too far`).toBe(true);
        const ev = ratio(cents * num, 100n * den);
        expect(ev).toBeGreaterThan(0.96);
        min = Math.min(min, ev);
      }
    }
    console.log(`RTP tower: exact between ${min.toFixed(5)} and 0.97000 for every (tiles, rows)`);
  });

  it('higher or lower: every rank and option has an expected value of exactly 98% per guess', () => {
    for (let rank = 1; rank <= 13; rank++) {
      for (const opt of L.hiloOptions(rank)) {
        let wins = 0;
        for (let next = 1; next <= 13; next++) if (L.hiloWins(opt.o, rank, next)) wins++;
        expect((wins / 13) * L.hiloStep(rank, opt.o), `rank ${rank} ${opt.o}`).toBeCloseTo(0.98, 12);
      }
    }
    console.log(`RTP hilo: exact 0.98000 per guess, ${Math.pow(0.98, 10).toFixed(5)} after 10 guesses`);
  });

  it('crash: P(crash >= t) = 0.97 / t, so cashing out at any t in 1.01..50 returns 97%', () => {
    // floor(97/(1-u)) >= 100t  <=>  97/(1-u) >= 100t (100t is an integer)  <=>  u >= 1 - 0.97/t.
    // Numerical check of the measure of {u : crash >= t} on a fine grid.
    const N = 2_000_000;
    const targets = [1.01, 1.5, 2, 5, 10, 49.99, 50];
    const hits = targets.map(() => 0);
    let ones = 0;
    for (let i = 0; i < N; i++) {
      const c = L.crashPoint((i + 0.5) / N);
      if (c === 1) ones++;
      for (let j = 0; j < targets.length; j++) if (c >= targets[j]) hits[j]++;
    }
    targets.forEach((t, j) => {
      expect(Math.abs(hits[j] / N - 0.97 / t), `t=${t}`).toBeLessThan(2 / N);
      expect((hits[j] / N) * t).toBeCloseTo(0.97, 4);
    });
    // instant crash at 1.00: u < 1 - 97/101
    expect(Math.abs(ones / N - (1 - 97 / 101))).toBeLessThan(2 / N);
    console.log(`RTP crash: exact 0.97000 for every cash-out target; P(crash at 1.00x) = ${(1 - 97 / 101).toFixed(5)}`);
  });

  it('baccarat: exact 8-deck enumeration matches the published probabilities', () => {
    // Enumerate the values of the first six cards; weight = probability of that value sequence from 416 cards.
    const counts = [128, 32, 32, 32, 32, 32, 32, 32, 32, 32]; // value 0 = 10/J/Q/K
    const cardOf = [9, 0, 1, 2, 3, 4, 5, 6, 7, 8]; // a card with that baccarat value
    const seq = [0, 0, 0, 0, 0, 0];
    const prob = { P: 0, B: 0, T: 0 };
    let k = 0;
    const draw = (): number => seq[k++];
    const rec = (depth: number, w: number): void => {
      if (depth === 6) {
        k = 0;
        prob[L.baccDeal(draw).win] += w;
        return;
      }
      for (let v = 0; v < 10; v++) {
        const c = counts[v];
        seq[depth] = cardOf[v];
        counts[v]--;
        rec(depth + 1, (w * c) / (416 - depth));
        counts[v]++;
      }
    };
    rec(0, 1);
    expect(prob.P + prob.B + prob.T).toBeCloseTo(1, 10);
    expect(prob.B).toBeCloseTo(0.458597, 6);
    expect(prob.P).toBeCloseTo(0.446247, 6);
    expect(prob.T).toBeCloseTo(0.095156, 6);
    const rtpP = prob.P * 2 + prob.T;
    const rtpB = prob.B * 1.95 + prob.T;
    const rtpT = prob.T * 9;
    expect(rtpP).toBeCloseTo(0.98765, 5);
    expect(rtpB).toBeCloseTo(0.98942, 5);
    expect(rtpT).toBeCloseTo(0.8564, 4);
    console.log(
      `RTP baccarat: exact P(player) ${prob.P.toFixed(6)}, P(banker) ${prob.B.toFixed(6)}, P(tie) ${prob.T.toFixed(6)}; ` +
        `RTP player ${rtpP.toFixed(5)}, banker ${rtpB.toFixed(5)}, tie ${rtpT.toFixed(5)}`,
    );
    EXACT_BACC.P = prob.P;
    EXACT_BACC.B = prob.B;
    EXACT_BACC.T = prob.T;
  });
});

/** Filled by the exact enumeration above; falls back to the published values. */
const EXACT_BACC = { P: 0.446247, B: 0.458597, T: 0.095156 };

// ============================================================ B. Monte-Carlo
describe(`Monte-Carlo with cryptoRng (at least ${ROUNDS.toLocaleString('en-US')} rounds per game)`, () => {
  it('blackjack: 6 decks, player hits below 17, no double or split', () => {
    const N = ROUNDS;
    const rng = cryptoRng();
    let shoe = new L.Shoe(CFG.blackjack.decks, rng);
    const draw = (): number => shoe.draw();
    const acc = new Acc();
    let naturals = 0;
    let dealerNaturals = 0;
    let dealerBusts = 0;
    let dealerPlayed = 0;
    const outcomes = new Map<number, number>();
    for (let i = 0; i < N; i++) {
      shoe = new L.Shoe(CFG.blackjack.decks, rng); // fresh 6-deck shoe every round
      const player = [draw()];
      let dealer = [draw()];
      player.push(draw());
      dealer.push(draw());
      const pNat = L.bjIsNatural(player, false);
      const dNat = L.bjIsNatural(dealer, false);
      if (pNat) naturals++;
      if (dNat) dealerNaturals++;
      if (!pNat && !dNat) {
        while (L.bjValue(player).total < 17) player.push(draw());
        if (L.bjValue(player).total <= 21) {
          dealer = L.bjDealerPlay(dealer, draw);
          dealerPlayed++;
          if (L.bjValue(dealer).total > 21) dealerBusts++;
        }
      }
      const m = L.bjSettle(player, false, dealer);
      acc.add(m);
      outcomes.set(m, (outcomes.get(m) ?? 0) + 1);
    }
    // only the four documented returns exist
    expect([...outcomes.keys()].sort((a, b) => a - b)).toEqual([0, 1, 2, 2.5]);
    // natural frequency for 6 decks: 2 * (24/312) * (96/311) = 4.749%
    const pNatural = (2 * 24 * 96) / (312 * 311);
    expect(pNatural).toBeCloseTo(0.0474895, 7);
    checkFreq('blackjack player natural', naturals, N, pNatural);
    checkFreq('blackjack dealer natural', dealerNaturals, N, pNatural);
    // a natural is paid 2.5x unless the dealer also has one: P(2.5x) = P(nat) - P(both)
    const pBoth = pNatural * ((2 * 23 * 95) / (310 * 309));
    checkFreq('blackjack 2.5x payouts', outcomes.get(2.5) ?? 0, N, pNatural - pBoth);
    // dealer bust rate when the dealer plays out a hand (stands on all 17s): about 28-29%
    const bust = dealerBusts / dealerPlayed;
    expect(bust).toBeGreaterThan(0.27);
    expect(bust).toBeLessThan(0.3);
    console.log(
      `RTP blackjack mimic-the-dealer: simulated ${acc.mean.toFixed(5)} (se ${acc.se.toFixed(5)}), exact n/a (expected band 0.90-0.96); ` +
        `natural frequency simulated ${(naturals / N).toFixed(5)}, exact ${pNatural.toFixed(5)}; dealer bust ${bust.toFixed(4)}`,
    );
    expect(acc.mean).toBeGreaterThan(0.9);
    expect(acc.mean).toBeLessThan(0.96);
  });

  it('baccarat: 8 decks, outcome frequencies and RTP of the three bets', () => {
    const N = 2 * ROUNDS;
    const rng = cryptoRng();
    let shoe = new L.Shoe(CFG.baccarat.decks, rng);
    const draw = (): number => shoe.draw();
    const wins = { P: 0, B: 0, T: 0 };
    for (let i = 0; i < N; i++) {
      shoe = new L.Shoe(CFG.baccarat.decks, rng);
      wins[L.baccDeal(draw).win]++;
    }
    // published 8-deck values
    expect(Math.abs(wins.P / N - 0.446247)).toBeLessThan(0.002);
    expect(Math.abs(wins.B / N - 0.458597)).toBeLessThan(0.002);
    expect(Math.abs(wins.T / N - 0.095156)).toBeLessThan(0.002);
    checkFreq('baccarat P(player)', wins.P, N, EXACT_BACC.P);
    checkFreq('baccarat P(banker)', wins.B, N, EXACT_BACC.B);
    checkFreq('baccarat P(tie)', wins.T, N, EXACT_BACC.T);
    console.log(
      `RTP baccarat frequencies: simulated P ${(wins.P / N).toFixed(5)} B ${(wins.B / N).toFixed(5)} T ${(wins.T / N).toFixed(5)}, ` +
        `exact P ${EXACT_BACC.P.toFixed(5)} B ${EXACT_BACC.B.toFixed(5)} T ${EXACT_BACC.T.toFixed(5)}`,
    );
    const p = EXACT_BACC;
    for (const bet of ['P', 'B', 'T'] as const) {
      const sim = (wins.P * L.baccMult(bet, 'P') + wins.B * L.baccMult(bet, 'B') + wins.T * L.baccMult(bet, 'T')) / N;
      const ex = moments([[p.P, L.baccMult(bet, 'P')], [p.B, L.baccMult(bet, 'B')], [p.T, L.baccMult(bet, 'T')]]);
      check(`baccarat ${bet === 'P' ? 'player' : bet === 'B' ? 'banker' : 'tie'}`, sim, ex.mean, Math.sqrt(ex.variance / N));
    }
  });

  it('slots', () => {
    const N = 4 * ROUNDS;
    const rng = cryptoRng();
    let sum = 0;
    const sym = [new Int32Array(6), new Int32Array(6), new Int32Array(6)];
    let alarms = 0;
    for (let i = 0; i < N; i++) {
      const r = L.slotsSpin(rng);
      sym[0][r[0]]++;
      sym[1][r[1]]++;
      sym[2][r[2]]++;
      if (L.slotsIsAlarm(r)) alarms++;
      sum += L.slotsMult(r);
    }
    const w = [7, 5, 4, 2, 1, 1];
    const ex = moments([
      [343 / 8000, 5], [125 / 8000, 10], [64 / 8000, 15], [8 / 8000, 60], [1 / 8000, 400], [1911 / 8000, 1.5],
      [(8000 - 343 - 125 - 64 - 8 - 1 - 1911) / 8000, 0],
    ]);
    for (let reel = 0; reel < 3; reel++) {
      expect(chiSquare(sym[reel], w.map((x) => (x / 20) * N)), `reel ${reel}`).toBeLessThan(chiLimit(5));
    }
    checkFreq('slots three skulls', alarms, N, 1 / 8000);
    check('slots', sum / N, ex.mean, Math.sqrt(ex.variance / N));
  });

  it('crash: fixed cash-out targets', () => {
    const N = 2 * ROUNDS;
    const rng = cryptoRng();
    const targets = [1.01, 1.5, 2, 5, 10, 49.99, 50];
    const hits = targets.map(() => 0);
    let ones = 0;
    let caps = 0;
    for (let i = 0; i < N; i++) {
      const c = L.crashPoint(rng.float());
      if (c === 1) ones++;
      if (c === 50) caps++;
      for (let j = 0; j < targets.length; j++) if (c >= targets[j]) hits[j]++;
    }
    checkFreq('crash instant 1.00x', ones, N, 1 - 97 / 101);
    checkFreq('crash capped at 50x', caps, N, 0.97 / 50);
    targets.forEach((t, j) => {
      const ex = binary(0.97 / t, t);
      check(`crash cash-out at ${t.toFixed(2)}x`, (hits[j] / N) * t, ex.mean, Math.sqrt(ex.variance / N));
    });
  });

  it('plinko: low and high risk', () => {
    const N = 2 * ROUNDS;
    const rng = cryptoRng();
    const slots = new Int32Array(13);
    for (let i = 0; i < N; i++) slots[L.plinkoSlot(L.plinkoPath(rng))]++;
    const p = Array.from({ length: 13 }, (_, k) => Number(binom(12, k)) / 4096);
    expect(chiSquare(slots, p.map((x) => x * N))).toBeLessThan(chiLimit(12));
    for (const risk of ['low', 'high'] as const) {
      let sum = 0;
      for (let s = 0; s <= 12; s++) sum += slots[s] * L.plinkoMult(risk, s);
      const ex = moments(p.map((x, s) => [x, L.plinkoMult(risk, s)] as [number, number]));
      check(`plinko ${risk}`, sum / N, ex.mean, Math.sqrt(ex.variance / N));
    }
  });

  it('duck race: every duck', () => {
    const N = 2 * ROUNDS;
    const rng = cryptoRng();
    const wins = new Int32Array(6);
    for (let i = 0; i < N; i++) wins[L.duckWinner(rng)]++;
    const chance = [0.3, 0.22, 0.18, 0.14, 0.1, 0.06];
    const returns = [3.2, 4.3, 5.3, 6.8, 9.5, 16];
    expect(chiSquare(wins, chance.map((c) => c * N))).toBeLessThan(chiLimit(5));
    for (let d = 0; d < 6; d++) {
      const ex = binary(chance[d], returns[d]);
      check(`duck ${d + 1} (${CFG.duck.names[d]})`, (wins[d] / N) * L.duckMult(d, d), ex.mean, Math.sqrt(ex.variance / N));
    }
  });

  it('keno: fixed pick and quick pick', () => {
    const N = ROUNDS;
    const rng = cryptoRng();
    const pm = [27405, 40600, 19575, 3600, 210].map((x) => x / 91390);
    const ex = moments(pm.map((p, m) => [p, [0, 0, 1.8, 9, 100][m]] as [number, number]));
    const fixed = [7, 13, 22, 40];
    const mf = new Int32Array(5);
    const mq = new Int32Array(5);
    const drawn = new Int32Array(41);
    for (let i = 0; i < N; i++) {
      const d = L.kenoDraw(rng);
      for (let j = 0; j < d.length; j++) drawn[d[j]]++;
      mf[L.kenoMatches(fixed, d)]++;
      mq[L.kenoMatches(L.kenoQuickPick(rng), d)]++;
    }
    // each number is drawn 10/40 of the time (variance per cell is N * 1/4 * 3/4, hence the 0.75)
    expect(chiSquare(drawn.subarray(1), new Array(40).fill(N / 4)) / 0.75).toBeLessThan(chiLimit(39));
    for (const [name, mm] of [['fixed pick', mf], ['quick pick', mq]] as const) {
      let sum = 0;
      for (let m = 0; m <= 4; m++) {
        checkFreq(`keno ${name} ${m} matches`, mm[m], N, pm[m]);
        sum += mm[m] * L.kenoMult(m);
      }
      check(`keno ${name}`, sum / N, ex.mean, Math.sqrt(ex.variance / N));
    }
  });

  it('money wheel: every colour', () => {
    const N = 2 * ROUNDS;
    const rng = cryptoRng();
    const seg = new Int32Array(50);
    for (let i = 0; i < N; i++) seg[L.wheelSpin(rng)]++;
    expect(chiSquare(seg, new Array(50).fill(N / 50))).toBeLessThan(chiLimit(49));
    const counts = [24, 12, 8, 4, 2];
    const returns = [2, 4, 6, 12, 24];
    for (let color = 0; color < 5; color++) {
      let sum = 0;
      for (let s = 0; s < 50; s++) sum += seg[s] * L.wheelMult(color, s);
      const ex = binary(counts[color] / 50, returns[color]);
      check(`wheel ${CFG.wheel.colors[color]}`, sum / N, ex.mean, Math.sqrt(ex.variance / N));
    }
  });

  it('roulette: all 49 bets', () => {
    const N = 2 * ROUNDS;
    const rng = cryptoRng();
    const hits = new Int32Array(37);
    for (let i = 0; i < N; i++) hits[L.rouletteSpin(rng)]++;
    expect(chiSquare(hits, new Array(37).fill(N / 37))).toBeLessThan(chiLimit(36));
    const logged = new Set(['n0', 'n17', 'red', 'black', 'odd', 'even', 'low', 'high', 'd1', 'd2', 'd3', 'c1', 'c2', 'c3']);
    let worst = 0;
    for (const key of ROULETTE_KEYS) {
      let sum = 0;
      let winners = 0;
      let mult = 0;
      for (let n = 0; n <= 36; n++) {
        const m = L.rouletteMult(key, n);
        sum += hits[n] * m;
        if (m > 0) {
          winners++;
          mult = m;
        }
      }
      const ex = binary(winners / 37, mult);
      const sim = sum / N;
      const se = Math.sqrt(ex.variance / N);
      worst = Math.max(worst, Math.abs(sim - ex.mean) / se);
      if (logged.has(key)) check(`roulette ${key}`, sim, ex.mean, se);
      else expect(Math.abs(sim - ex.mean), key).toBeLessThan(Z * se);
    }
    console.log(`RTP roulette: largest deviation over all 49 bets = ${worst.toFixed(2)} standard errors`);
  });

  it('higher or lower: three strategies', () => {
    const N = ROUNDS;
    const rng = cryptoRng();
    const rankCount = new Int32Array(14);
    const play = (pick: 'likely' | 'unlikely' | 'random', guesses: number): Acc => {
      const acc = new Acc();
      for (let i = 0; i < N; i++) {
        let rank = L.hiloRank(rng);
        rankCount[rank]++;
        let mult = 1;
        for (let g = 0; g < guesses; g++) {
          const opts = L.hiloOptions(rank);
          const hi = opts[0].p >= opts[1].p ? opts[0] : opts[1];
          const lo = hi === opts[0] ? opts[1] : opts[0];
          const opt = pick === 'likely' ? hi : pick === 'unlikely' ? lo : opts[rng.int(2)];
          const next = L.hiloRank(rng);
          if (!L.hiloWins(opt.o, rank, next)) {
            mult = 0;
            break;
          }
          mult *= L.hiloStep(rank, opt.o);
          rank = next;
        }
        acc.add(mult);
      }
      return acc;
    };
    const a = play('likely', 3);
    check('hilo likeliest option, cash out after 3', a.mean, Math.pow(0.98, 3), a.se);
    const b = play('random', 1);
    check('hilo random option, cash out after 1', b.mean, 0.98, b.se);
    const c = play('unlikely', 1);
    check('hilo least likely option, cash out after 1', c.mean, 0.98, c.se);
    const d = play('likely', CFG.hilo.maxGuesses);
    check('hilo likeliest option, auto cash-out after 10', d.mean, Math.pow(0.98, 10), d.se);
    let total = 0;
    for (let r = 1; r <= 13; r++) total += rankCount[r];
    expect(chiSquare(rankCount.subarray(1), new Array(13).fill(total / 13))).toBeLessThan(chiLimit(12));
  });

  it('mines: 3, 5 and 10 mines, cash out after k tiles', () => {
    const N = ROUNDS;
    const rng = cryptoRng();
    for (const m of [3, 5, 10]) {
      const ks = [1, 2, 3, 5, 8];
      const survive = ks.map(() => 0);
      const mineAt = new Int32Array(25);
      for (let i = 0; i < N; i++) {
        const mines = L.minesPlace(m, rng);
        for (let j = 0; j < m; j++) mineAt[mines[j]]++;
        const first = mines[0]; // sorted: the player opens tiles 0, 1, 2, ... and survives k tiles iff first >= k
        for (let j = 0; j < ks.length; j++) if (first >= ks[j]) survive[j]++;
      }
      // every tile holds a mine m/25 of the time
      for (let t = 0; t < 25; t++) checkFreq(`mines tile ${t}`, mineAt[t], N, m / 25);
      ks.forEach((k, j) => {
        const p = ratio(binom(25 - m, k), binom(25, k));
        const mult = L.minesMult(k, m);
        const ex = binary(p, mult);
        check(`mines ${m} mines, ${k} tiles (${mult}x)`, (survive[j] / N) * mult, ex.mean, Math.sqrt(ex.variance / N));
      });
    }
  });

  it('cursed tower: 4, 3 and 2 tiles per row, cash out after k rows', () => {
    const N = ROUNDS;
    const rng = cryptoRng();
    for (const n of [4, 3, 2]) {
      const reached = new Int32Array(9); // reached[k] = games that survived at least k rows
      const trapAt = new Int32Array(n);
      for (let i = 0; i < N; i++) {
        const traps = L.towerTraps(n, rng);
        let k = 0;
        while (k < 8 && traps[k] !== rng.int(n)) k++; // the player picks a random tile on each row
        for (let j = 0; j < 8; j++) trapAt[traps[j]]++;
        for (let j = 1; j <= k; j++) reached[j]++;
      }
      expect(chiSquare(trapAt, new Array(n).fill((8 * N) / n))).toBeLessThan(chiLimit(n - 1));
      for (let k = 1; k <= 8; k++) {
        const p = Math.pow((n - 1) / n, k);
        const mult = L.towerMult(k, n);
        const ex = binary(p, mult);
        const sim = (reached[k] / N) * mult;
        const se = Math.sqrt(ex.variance / N);
        if (k === 1 || k === 4 || k === 8) check(`tower ${n} tiles, ${k} rows (${mult}x)`, sim, ex.mean, se);
        else expect(Math.abs(sim - ex.mean), `tower n=${n} k=${k}`).toBeLessThan(Z * se);
      }
    }
  });
});

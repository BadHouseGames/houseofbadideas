// Host engine: the shared bank, the day cycle, message validation, items,
// tickets, save/resume and hidden information. Expectations come from the
// design brief; numbers that the brief lets us tune (quotas) are read from CFG.
import { describe, expect, it, vi } from 'vitest';
import { CFG, GAME_IDS, GAME_INFO, ITEM_IDS, ITEM_INFO, TOTAL_DAYS, type GameId, type ItemId } from '../src/config';
import { cryptoRng, shuffle } from '../src/shared/rng';
import * as L from '../src/shared/logic';
import { STATION_POS } from '../src/shared/protocol';
import {
  FLOOR_B, LOCAL, OTHER_SIX, Rig, SHARED_SIX, SOLO_SIX, casino, duckRoll, endDay, leaksIn, leaksInMsgs, ledger, minesScript, openStakes,
  permStartingWith, rouletteWin, shoeScript, shuffleScript, slotStrip, slotsLose, slotsWin, stationViews, uForCrash,
} from './helpers';

const SEC = 1000;
const MIN_BETS = [10, 25, 100, 250]; // from the brief
const yes = (a: any): void => { expect(a, 'no ack').toBeTruthy(); expect(a.ok, a.err).toBe(true); };
const no = (a: any): void => { expect(a, 'no ack').toBeTruthy(); expect(a.ok).toBe(false); expect(typeof a.err).toBe('string'); };

/** Skip whole days with a bank that is always big enough. Ends in 'vote'. */
function fastToVote(rig: Rig): void {
  rig.core.bank = CFG.quotas.reduce((a, b) => a + b, 0) * 3 + 1_000_000;
  for (let d = 1; d <= TOTAL_DAYS; d++) {
    expect(rig.core.day).toBe(d);
    endDay(rig);
  }
  expect(rig.core.phase).toBe('vote');
}

// =====================================================================================
describe('run structure', () => {
  it('the brief: $1,000 start, 12 days on 4 floors of 3 days, min bets 10/25/100/250, 12 quotas', () => {
    expect(CFG.startBank).toBe(1000);
    expect(CFG.floors).toBe(4);
    expect(CFG.daysPerFloor).toBe(3);
    expect(TOTAL_DAYS).toBe(12);
    expect(CFG.minBet).toEqual(MIN_BETS);
    expect(CFG.maxBetFraction).toBe(0.5);
    expect(CFG.quotas).toHaveLength(12);
    for (const q of CFG.quotas) expect(Number.isInteger(q) && q > 0).toBe(true);
    expect(CFG.maxPlayers).toBe(8);
    expect(CFG.time.briefing).toBe(10);
    expect(CFG.time.casino).toBe(300);
    expect(CFG.time.closing).toBe(20);
    expect(CFG.time.shop).toBe(45);
    expect(CFG.time.betWindow).toBe(10);
    expect(CFG.time.soloTimeout).toBe(20);
    expect(CFG.net.rejoinMs).toBe(60_000);
  });

  it('lobby state and day 1 after the host starts', () => {
    const r = new Rig().connect(3);
    expect(r.core.phase).toBe('lobby');
    expect(r.core.bank).toBe(1000);
    expect(r.player(0).host).toBe(true);
    expect(r.player(1).host).toBe(false);
    yes(r.act(0, 'start'));
    expect(r.core.phase).toBe('briefing');
    expect(r.core.day).toBe(1);
    expect(r.core.floor).toBe(0);
    expect(r.core.bank).toBe(1000);
    expect(r.core.quota).toBe(CFG.quotas[0]);
    expect(r.core.minBet).toBe(10);
    expect(r.core.maxBet).toBe(500);
    expect(r.core.games).toHaveLength(6);
    expect(new Set(r.core.games).size).toBe(6);
    for (const g of r.core.games) expect(GAME_IDS).toContain(g);
    // every floor has at least one shared and one solo game
    expect(r.core.games.some((g) => GAME_INFO[g].shared)).toBe(true);
    expect(r.core.games.some((g) => !GAME_INFO[g].shared)).toBe(true);
    expect(r.engine.debug().stations).toHaveLength(6);
  });

  it('solo play: the host alone can start and bet', () => {
    const r = casino(1, SOLO_SIX);
    slotsWin(r, 0, 100, 0);
    expect(r.bank).toBe(1000 - 100 + 500);
  });

  it('phase clock: briefing 10 s -> casino 300 s -> closing -> payment -> shop 45 s -> next day', () => {
    const r = new Rig().connect(1);
    r.forceGames(SOLO_SIX);
    yes(r.act(0, 'start'));
    const t0 = r.now;
    expect(r.core.phaseEnd).toBe(t0 + 10 * SEC);
    r.advance(9900);
    expect(r.core.phase).toBe('briefing');
    r.advance(100);
    expect(r.core.phase).toBe('casino');
    expect(r.core.phaseEnd).toBe(r.now + 300 * SEC);
    r.advance(299_900);
    expect(r.core.phase).toBe('casino');
    r.advance(100);
    expect(r.core.phase).toBe('closing');
    expect(r.core.phaseEnd).toBe(r.now + 20 * SEC);
    r.advance(100); // nothing is running, so the day is paid at once
    expect(r.core.phase).toBe('payment');
    expect(r.core.paid).toEqual({ quota: CFG.quotas[0], ok: true, bank: 1000 - CFG.quotas[0] });
    expect(r.bank).toBe(1000 - CFG.quotas[0]);
    expect(r.core.tickets).toBe(3);
    r.advance(CFG.time.payment * SEC - 100);
    expect(r.core.phase).toBe('payment');
    r.advance(100);
    expect(r.core.phase).toBe('shop');
    expect(r.core.phaseEnd).toBe(r.now + 45 * SEC);
    r.advance(44_900);
    expect(r.core.phase).toBe('shop');
    r.advance(100);
    expect(r.core.phase).toBe('briefing');
    expect(r.core.day).toBe(2);
    expect(r.core.quota).toBe(CFG.quotas[1]);
  });

  it('the shop closes early once every connected player is ready (a disconnected one does not block)', () => {
    const r = casino(3, SOLO_SIX);
    r.skipTo('shop');
    yes(r.act(0, 'shopReady', { v: true }));
    yes(r.act(1, 'shopReady', { v: true }));
    r.advance(1000);
    expect(r.core.phase).toBe('shop');
    yes(r.act(1, 'shopReady', { v: false })); // changed their mind
    yes(r.act(2, 'shopReady', { v: true }));
    r.advance(1000);
    expect(r.core.phase).toBe('shop');
    r.engine.onDisconnect('c1');
    r.advance(100);
    expect(r.core.phase).toBe('briefing');
    expect(r.core.day).toBe(2);
  });

  it('closing: no new bets; a running round gets up to 20 s and is then force-finished', () => {
    const r = casino(2, ['crash', 'slots', 'mines', 'tower', 'hilo', 'roulette']);
    r.goto(0, 0);
    r.goto(1, 1);
    r.rng.pushFloat(uForCrash(CFG.crash.cap)); // a rocket that would fly for ~32 s
    r.jumpTo(r.core.phaseEnd - 500);
    yes(r.game(0, 'bet', { amt: 100 }));
    expect(r.bank).toBe(900);
    r.jumpTo(r.core.phaseEnd);
    expect(r.core.phase).toBe('closing');
    const closeAt = r.now;
    expect(r.pub(0).ph).toBe('run'); // the pending round starts when the casino closes
    no(r.game(1, 'spin', { amt: 10 }));
    no(r.game(0, 'bet', { amt: 10 }));
    expect(r.bank).toBe(900);
    r.advance(19_900);
    expect(r.core.phase).toBe('closing');
    expect(r.stakes).toBe(100);
    r.advance(200);
    expect(r.core.phase).toBe('payment');
    expect(r.stakes).toBe(0);
    expect(openStakes(r)).toBe(0);
    // forced cash-out at the multiplier the host clock shows at the deadline
    expect(r.now - closeAt).toBeLessThan(20_300);
    const lo = Math.floor(100 * Math.floor(Math.exp(0.12 * 19.9) * 100) / 100);
    const hi = Math.floor(100 * Math.floor(Math.exp(0.12 * 20.2) * 100) / 100);
    const got = (r.core.paid as any).bank + CFG.quotas[0] - 900;
    expect(got).toBeGreaterThanOrEqual(lo);
    expect(got).toBeLessThanOrEqual(hi);
  });

  it('min bet per floor, max bet = max(min, floor(50% of bank)), quotas, tickets and saves across a full winning run -> "escaped"', () => {
    const r = new Rig().connect(2);
    r.start(SOLO_SIX);
    const total = CFG.quotas.reduce((a, b) => a + b, 0);
    let external = 0; // quotas paid so far
    let guard = 0;
    while (r.bank < total * 2 + 50_000) { rouletteWin(r); expect(guard++).toBeLessThan(20); }
    let floorGames = r.core.games.slice();
    for (let day = 1; day <= TOTAL_DAYS; day++) {
      const floor = Math.floor((day - 1) / 3);
      expect(r.core.phase).toBe('casino');
      expect(r.core.day).toBe(day);
      expect(r.core.floor).toBe(floor);
      expect(r.core.quota).toBe(CFG.quotas[day - 1]);
      expect(r.core.minBet).toBe(MIN_BETS[floor]);
      expect(r.core.maxBet).toBe(Math.max(MIN_BETS[floor], Math.floor(r.bank / 2)));
      if ((day - 1) % 3 === 0) floorGames = r.core.games.slice();
      else expect(r.core.games).toEqual(floorGames); // the 6 games stay for the whole floor
      // below the floor minimum / above the maximum: refused. Exactly min and exactly max: accepted.
      const i = r.idx('roulette');
      r.goto(1, i);
      const before = r.bank;
      no(r.game(1, 'bet', { key: 'red', amt: MIN_BETS[floor] - 1 }));
      no(r.game(1, 'bet', { key: 'red', amt: r.core.maxBet + 1 }));
      expect(r.bank).toBe(before);
      yes(r.game(1, 'bet', { key: 'red', amt: MIN_BETS[floor] }));
      expect(r.bank).toBe(before - MIN_BETS[floor]);
      yes(r.game(1, 'clear'));
      expect(r.bank).toBe(before);
      const max = r.core.maxBet;
      yes(r.game(1, 'bet', { key: 'red', amt: max }));
      expect(r.bank).toBe(before - max);
      expect(r.stakes).toBe(max);
      yes(r.game(1, 'clear'));
      expect(r.bank).toBe(before);
      expect(r.stakes).toBe(0);
      const tickets = r.core.tickets;
      const bank = r.bank;
      endDay(r);
      external += CFG.quotas[day - 1];
      expect(r.bank).toBe(bank - CFG.quotas[day - 1]);
      expect(r.core.tickets).toBe(tickets + 3);
      if (day < TOTAL_DAYS) {
        const s = r.saves[r.saves.length - 1];
        expect(r.saves).toHaveLength(day);
        expect(s).toMatchObject({ v: 1, day: day + 1, bank: r.bank, tickets: r.core.tickets });
      }
    }
    expect(external).toBe(total);
    expect(r.core.phase).toBe('vote');
    expect(r.saves).toHaveLength(TOTAL_DAYS - 1);
    const bank = r.bank;
    yes(r.act(0, 'vote', { v: 'leave' }));
    yes(r.act(1, 'vote', { v: 'leave' }));
    r.advance(100);
    expect(r.core.phase).toBe('end');
    expect(r.core.end?.ending).toBe('escaped');
    expect(r.core.end?.bank).toBe(bank);
    expect(r.bank).toBe(bank);
    expect(r.saves[r.saves.length - 1]).toBeNull();
    // end screen data
    const end = r.core.end!;
    expect(end.biggestWin?.game).toBe('roulette');
    expect(end.biggestWin!.amount).toBeGreaterThan(0);
    expect(end.favorite).toBe('roulette');
    expect(end.players).toHaveLength(2);
    for (const p of end.players) { expect(p.title.length).toBeGreaterThan(0); expect(p.net).toBe(p.returned - p.wagered); }
    expect(end.players[0].net).toBe(r.bank + total - 1000);
  });

  it('"ruined" when the bank cannot cover the quota (no bets at all, real quotas)', () => {
    const r = casino(1, SOLO_SIX);
    let bank = 1000;
    let day = 1;
    while (bank >= CFG.quotas[day - 1] && day <= TOTAL_DAYS) { bank -= CFG.quotas[day - 1]; day++; }
    expect(day).toBeLessThanOrEqual(TOTAL_DAYS); // $1,000 can never pay all twelve quotas
    for (let d = 1; d < day; d++) endDay(r);
    expect(r.core.day).toBe(day);
    expect(r.bank).toBe(bank);
    r.skipTo('payment');
    expect(r.core.paid).toEqual({ quota: CFG.quotas[day - 1], ok: false, bank });
    expect(r.bank).toBe(bank); // nothing is taken when the quota cannot be paid
    r.jumpTo(r.core.phaseEnd);
    expect(r.core.phase).toBe('end');
    expect(r.core.end?.ending).toBe('ruined');
    expect(r.core.end?.day).toBe(day);
    expect(r.saves[r.saves.length - 1]).toBeNull();
  });

  it('paying with exactly the quota in the bank is enough', () => {
    const r = casino(1, SOLO_SIX);
    r.core.bank = CFG.quotas[0];
    r.skipTo('payment');
    expect(r.core.paid?.ok).toBe(true);
    expect(r.bank).toBe(0);
    const r2 = casino(1, SOLO_SIX);
    r2.core.bank = CFG.quotas[0] - 1;
    r2.skipTo('payment');
    expect(r2.core.paid?.ok).toBe(false);
  });

  it('final vote: a strict majority for the coin is needed; ties and silence mean "leave"', () => {
    const a = new Rig().connect(2); a.start(SOLO_SIX); fastToVote(a);
    const bankA = a.bank;
    yes(a.act(0, 'vote', { v: 'flip' }));
    no(a.act(1, 'vote', { v: 'burn-it' }));
    a.advance(1000);
    expect(a.core.phase).toBe('vote'); // still waiting for player 1
    yes(a.act(1, 'vote', { v: 'leave' }));
    a.advance(100);
    expect(a.core.end?.ending).toBe('escaped'); // 1 of 2 is not a majority
    expect(a.bank).toBe(bankA);

    const b = new Rig().connect(3); b.start(SOLO_SIX); fastToVote(b);
    b.advance(CFG.time.vote * SEC - 200);
    expect(b.core.phase).toBe('vote');
    b.advance(300);
    expect(b.core.end?.ending).toBe('escaped'); // nobody voted within 30 s
  });

  it('coin flip won -> "legendary" and the bank is doubled', () => {
    const r = new Rig().connect(3); r.start(SOLO_SIX); fastToVote(r);
    const bank = r.bank;
    yes(r.act(0, 'vote', { v: 'flip' }));
    yes(r.act(1, 'vote', { v: 'flip' }));
    yes(r.act(2, 'vote', { v: 'leave' }));
    r.rng.push(0);
    r.advance(100);
    expect(r.core.phase).toBe('flip');
    expect(r.core.flip).toEqual({ win: true });
    r.advance(CFG.time.flip * SEC);
    expect(r.core.phase).toBe('end');
    expect(r.core.end?.ending).toBe('legendary');
    expect(r.bank).toBe(bank * 2);
    expect(r.core.end?.bank).toBe(bank * 2);
    expect(r.saves[r.saves.length - 1]).toBeNull();
  });

  it('coin flip lost -> "ruined" and the bank is gone', () => {
    const r = new Rig().connect(1); r.start(SOLO_SIX); fastToVote(r);
    yes(r.act(0, 'vote', { v: 'flip' }));
    r.rng.push(1);
    r.advance(100);
    expect(r.core.flip).toEqual({ win: false });
    r.advance(CFG.time.flip * SEC);
    expect(r.core.end?.ending).toBe('ruined');
    expect(r.bank).toBe(0);
  });

  it('the coin is fair-ish: both sides come up with the real rng', () => {
    let wins = 0;
    const N = 60;
    for (let k = 0; k < N; k++) {
      const r = new Rig().connect(1); r.start(SOLO_SIX); fastToVote(r);
      r.act(0, 'vote', { v: 'flip' });
      r.advance(100);
      if (r.core.flip?.win) wins++;
    }
    expect(wins).toBeGreaterThan(8);
    expect(wins).toBeLessThan(N - 8);
  });

  it('"play again" returns everyone to a clean lobby (host only)', () => {
    const r = new Rig().connect(2); r.start(SOLO_SIX); fastToVote(r);
    r.give(1, 'sock');
    r.advance(CFG.time.vote * SEC + 100);
    expect(r.core.phase).toBe('end');
    no(r.act(1, 'again'));
    expect(r.core.phase).toBe('end');
    yes(r.act(0, 'again'));
    expect(r.core.phase).toBe('lobby');
    expect(r.bank).toBe(1000);
    expect(r.core.tickets).toBe(0);
    expect(r.player(1).items).toEqual([]);
    yes(r.act(0, 'start'));
    expect(r.core.day).toBe(1);
    expect(r.core.quota).toBe(CFG.quotas[0]);
  });
});

// =====================================================================================
describe('the host validates every message', () => {
  const HUGE = 'x'.repeat(1_000_000);
  const BAD_AMOUNTS: unknown[] = [
    NaN, Infinity, -Infinity, -10, -1, 0, 10.5, 99.999, '100', '', null, undefined, {}, [], [100], true, false,
    1e308, 2 ** 53, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1e21, HUGE, { valueOf: () => 100 },
    1, 5, 9, // below the $10 minimum
    501, 999, 1000, // above the $500 maximum
    1001, 5000, // above the bank
  ];
  /** One syntactically valid bet per game (amount filled in by the test). */
  const BET: Record<GameId, { a: string; extra: Record<string, unknown> }> = {
    blackjack: { a: 'bet', extra: {} },
    roulette: { a: 'bet', extra: { key: 'red' } },
    slots: { a: 'spin', extra: {} },
    crash: { a: 'bet', extra: { auto: 2 } },
    plinko: { a: 'drop', extra: { risk: 'low' } },
    duck: { a: 'bet', extra: { key: 0 } },
    baccarat: { a: 'bet', extra: { key: 'P' } },
    keno: { a: 'bet', extra: { key: [1, 2, 3, 4] } },
    mines: { a: 'start', extra: { mines: 3 } },
    tower: { a: 'start', extra: { diff: 'easy' } },
    wheel: { a: 'bet', extra: { key: 0 } },
    hilo: { a: 'start', extra: {} },
  };
  const FLOORS: GameId[][] = [SHARED_SIX, FLOOR_B];

  it('covers all 12 games', () => {
    expect(new Set(FLOORS.flat()).size).toBe(12);
  });

  for (const floor of FLOORS) {
    it(`bad amounts are refused at every table and never move the bank (${floor.join(', ')})`, () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = casino(2, floor);
      let bank = 1000;
      let stakes = 0;
      for (let i = 0; i < 6; i++) {
        const g = r.core.games[i];
        yes(r.goto(1, i));
        for (const amt of BAD_AMOUNTS) {
          const a = r.game(1, BET[g].a, { ...BET[g].extra, amt });
          no(a);
          expect(r.bank, `${g} amt=${String(amt).slice(0, 20)}`).toBe(bank);
          expect(r.stakes).toBe(stakes);
        }
        // the same request with a sane amount IS accepted, so the refusals above were about the amount
        // (no tick happens in this test, so nothing settles and the $10 simply stays on the table)
        yes(r.game(1, BET[g].a, { ...BET[g].extra, amt: 10 }));
        bank -= 10; stakes += 10;
        expect(r.bank).toBe(bank);
        expect(r.stakes).toBe(stakes);
        expect(openStakes(r)).toBe(stakes);
        // walking away from an untouched step-by-step game hands the stake back; other bets stay on the table
        yes(r.act(1, 'leave'));
        if (g === 'mines' || g === 'tower' || g === 'hilo') { bank += 10; stakes -= 10; }
        expect(r.bank).toBe(bank);
        expect(r.stakes).toBe(stakes);
      }
      expect(errors).not.toHaveBeenCalled(); // refusals are clean validations, not caught exceptions
      errors.mockRestore();
    });

    it(`malformed game requests are refused (${floor.join(', ')})`, () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = casino(2, floor);
      const BAD_GAME: Record<string, unknown>[] = [
        {}, { a: 1 }, { a: null }, { a: ['bet'] }, { a: {} }, { a: HUGE }, { a: 'x'.repeat(13) }, { a: '' },
        { a: '__proto__' }, { a: 'constructor' }, { a: 'toString' }, { a: 'nope' },
        { a: 'bet', amt: 10 }, { a: 'bet', amt: 10, key: '__proto__' }, { a: 'bet', amt: 10, key: 'n37' }, { a: 'bet', amt: 10, key: 'n-1' },
        { a: 'bet', amt: 10, key: 'n01' }, { a: 'bet', amt: 10, key: 6 }, { a: 'bet', amt: 10, key: -1 }, { a: 'bet', amt: 10, key: 1.5 },
        { a: 'bet', amt: 10, key: NaN }, { a: 'bet', amt: 10, key: null }, { a: 'bet', amt: 10, key: [1, 2, 3] }, { a: 'bet', amt: 10, key: [1, 2, 3, 3] },
        { a: 'bet', amt: 10, key: [0, 1, 2, 3] }, { a: 'bet', amt: 10, key: [1, 2, 3, 41] }, { a: 'bet', amt: 10, key: [1, 2, 3, 4, 5] },
        { a: 'bet', amt: 10, key: [1, 2, 3, 4.5] }, { a: 'bet', amt: 10, key: ['1', '2', '3', '4'] }, { a: 'bet', amt: 10, key: 'X' },
        { a: 'bet', amt: 10, key: HUGE }, { a: 'bet', amt: 10, auto: 1 }, { a: 'bet', amt: 10, auto: 1.001 }, { a: 'bet', amt: 10, auto: 50.01 },
        { a: 'bet', amt: 10, auto: '2' }, { a: 'bet', amt: 10, auto: NaN }, { a: 'bet', amt: 10, auto: Infinity }, { a: 'bet', amt: 10, auto: -2 },
        { a: 'bet', amt: 10, auto: {} },
        { a: 'drop', amt: 10 }, { a: 'drop', amt: 10, risk: 'medium' }, { a: 'drop', amt: 10, risk: 'constructor' }, { a: 'drop', amt: 10, risk: 1 },
        { a: 'start', amt: 10, mines: 4 }, { a: 'start', amt: 10, mines: '3' }, { a: 'start', amt: 10, mines: 0 }, { a: 'start', amt: 10, mines: 25 },
        { a: 'start', amt: 10, mines: [3] }, { a: 'start', amt: 10, diff: 'insane' }, { a: 'start', amt: 10, diff: '__proto__' },
        { a: 'start', amt: 10, diff: 'constructor' }, { a: 'start', amt: 10, diff: 'toString' }, { a: 'start', amt: 10, diff: 3 },
        { a: 'pick', i: 0 }, { a: 'pick' }, { a: 'cash' }, { a: 'guess', o: 'hi' }, { a: 'hit' }, { a: 'stand' }, { a: 'double' }, { a: 'split' },
        { a: 'auto', auto: 2 }, { a: 'confirm' }, { a: 'clear' },
      ];
      // which of the requests above are legitimately fine at which table
      // (blackjack and crash ignore `key`, higher-or-lower ignores `mines` / `diff`)
      const fine = (g: GameId, m: Record<string, unknown>): boolean =>
        (g === 'blackjack' && m.a === 'bet') || (g === 'crash' && m.a === 'bet' && m.auto === undefined) || (g === 'hilo' && m.a === 'start');
      for (let i = 0; i < 6; i++) {
        const g = r.core.games[i];
        yes(r.goto(1, i));
        for (const m of BAD_GAME) {
          if (fine(g, m)) continue;
          const bank = r.bank;
          const a = r.act(1, 'game', m);
          no(a);
          expect(r.bank, `${g} ${JSON.stringify(m).slice(0, 60)}`).toBe(bank);
          expect(r.stakes).toBe(0);
        }
      }
      expect(r.bank).toBe(1000);
      expect(errors).not.toHaveBeenCalled();
      errors.mockRestore();
    });
  }

  it('garbage on the wire never throws and never changes anything', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = casino(3, SOLO_SIX);
    r.goto(1, r.idx('slots'));
    const before = JSON.stringify(r.core);
    const mark = r.mark();
    const cyclic: any = { t: 'act', id: 'cyclic-0001', k: 'game', a: 'spin' };
    cyclic.amt = cyclic;
    const GARBAGE: unknown[] = [
      null, undefined, 0, 1, -1, NaN, true, false, '', 'act', HUGE, [], [1, 2, 3], [{ t: 'act' }], {}, { t: null }, { t: 1 }, { t: {} }, { t: [] },
      { t: HUGE }, { t: 'act' }, { t: 'act', id: 1 }, { t: 'act', id: null, k: 'game' }, { t: 'act', id: 'abc', k: 'game' }, // id too short
      { t: 'act', id: HUGE, k: 'game', a: 'spin', amt: 10 }, { t: 'act', id: 'garbage-0001' }, { t: 'act', id: 'garbage-0002', k: 7 },
      { t: 'act', id: 'garbage-0003', k: null }, { t: 'act', id: ['garbage-0004'], k: 'game', a: 'spin', amt: 10 },
      { t: 'act', id: { toString: () => 'garbage-0005' }, k: 'game', a: 'spin', amt: 10 },
      { t: 'pos' }, { t: 'pos', x: 'a', y: 1 }, { t: 'pos', x: NaN, y: NaN }, { t: 'pos', x: Infinity, y: 0 }, { t: 'pos', x: null, y: null },
      { t: 'ping' }, { t: 'ping', c: 'x' }, { t: 'ping', c: NaN }, { t: 'ping', c: Infinity, rtt: -5 }, { t: 'ping', c: 1, rtt: 'fast' },
      { t: 'hello', v: 1, pid: 'zzzzzzzzzzzzzzzzzzzz', name: 'Twice' }, // a second hello on a live connection
      { t: 'welcome', slot: 0 }, { t: 'snap', core: { bank: 999999 } }, { t: 'part', core: { bank: 999999 } }, { t: 'ack', id: 'x', ok: true },
      { t: 'bye', reason: 'host-left' }, { t: 'ev', k: 'megaphone' }, { t: '__proto__' }, { t: 'constructor' },
      JSON.parse('{"t":"act","id":"proto-00001","k":"kick","slot":2,"host":true,"__proto__":{"host":true}}'),
      cyclic,
    ];
    for (const g of GARBAGE) {
      for (const slot of [1, 2]) expect(() => r.raw(slot, g)).not.toThrow(); // both are guests
    }
    // acts with unknown or hostile kinds get a clean refusal
    for (const k of ['', 'nope', '__proto__', 'constructor', 'toString', 'hasOwnProperty', HUGE, 'bank', 'setBank', 'settle']) {
      const a = r.act(1, k, { amount: 5000, bank: 999999 });
      no(a);
    }
    for (const extra of [{}, { i: 6 }, { i: -1 }, { i: 1.5 }, { i: '0' }, { i: null }, { i: NaN }, { i: [0] }, { i: 1e9 }, { i: '__proto__' }]) {
      no(r.act(2, 'join', extra)); // unknown station
    }
    for (const extra of [{}, { i: -1 }, { i: 0 }, { i: 99 }, { i: '0' }, { i: null }]) no(r.act(1, 'item', extra)); // has no items
    for (const extra of [{}, { i: 0 }, { i: -1 }, { i: 'x' }]) no(r.act(1, 'buy', extra)); // shop is closed
    no(r.act(1, 'loan'));
    no(r.act(1, 'start'));
    no(r.act(1, 'kick', { slot: 0 }));
    no(r.act(1, 'kick', { slot: 2 }));
    no(r.act(1, 'again'));
    no(r.act(0, 'kick', { slot: 0 })); // the host cannot kick himself
    for (const s of [-1, 8, 1.5, '1', null, undefined, 7, NaN]) no(r.act(0, 'kick', { slot: s })); // nobody there
    r.act(1, 'hidden', { v: true });
    r.act(1, 'vote', { v: 'flip' });
    r.act(1, 'shopReady', { v: true });
    r.act(1, 'ready', { v: true });
    no(r.act(1, 'profile', { name: 'Hacker' })); // only in the lobby
    no(r.act(2, 'game', { a: 'spin', amt: 10 })); // not standing at a table
    expect(JSON.parse(JSON.stringify(r.core))).toEqual(JSON.parse(before));
    expect(r.player(1).name).toBe('P1');
    expect(r.player(1).host).toBe(false);
    expect(r.core.hostHidden).toBe(false);
    expect(r.closed).toEqual([]);
    // nothing the host sent back contains a state change either
    for (const m of r.msgs('c2', mark)) expect(m.t === 'part' && m.core).toBeFalsy();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('only the host may start, kick, hide or restart', () => {
    const r = new Rig().connect(3);
    no(r.act(1, 'start'));
    no(r.act(2, 'start'));
    expect(r.core.phase).toBe('lobby');
    no(r.act(1, 'kick', { slot: 2 }));
    no(r.act(1, 'kick', { slot: 0 }));
    expect(r.player(2)).toBeTruthy();
    r.act(1, 'hidden', { v: true });
    expect(r.core.hostHidden).toBe(false);
    yes(r.act(0, 'kick', { slot: 2 }));
    expect(r.player(2)).toBeNull();
    expect(r.closed).toEqual(['c2']);
    expect(r.msgs('c2').some((m) => m.t === 'bye' && m.reason === 'kicked')).toBe(true);
    // the kicked identity cannot come back, not even on a new connection
    r.hello('c9', r.pid(2), 'Sneaky');
    expect(r.msgs('c9')).toEqual([{ t: 'reject', reason: 'kicked', text: expect.any(String) }]);
    expect(r.closed).toEqual(['c2', 'c9']);
    yes(r.act(0, 'start'));
    no(r.act(0, 'start')); // already started
    expect(r.core.day).toBe(1);
  });

  it('bets are refused outside the open casino: lobby, briefing, closing, payment, shop, vote, end', () => {
    const r = new Rig().connect(2);
    const tryAll = (label: string): void => {
      const bank = r.bank;
      const tries: [number, string, Record<string, unknown>][] = [
        [0, 'spin', { amt: 10 }], [1, 'bet', { amt: 10, key: 'red' }], [2, 'start', { amt: 10, mines: 3 }],
        [3, 'start', { amt: 10, diff: 'easy' }], [4, 'start', { amt: 10 }], [5, 'drop', { amt: 10, risk: 'low' }],
      ];
      for (const [i, a, extra] of tries) {
        const j = r.goto(1, i);
        if (r.core.phase === 'closing') yes(j); else no(j); // you may still walk up to a table while it closes
        no(r.game(1, a, extra));
      }
      expect(r.bank, label).toBe(bank);
      expect(r.stakes, label).toBe(0);
    };
    tryAll('lobby');
    r.forceGames(['slots', 'roulette', 'mines', 'tower', 'hilo', 'plinko']);
    yes(r.act(0, 'start'));
    tryAll('briefing');
    r.skipTo('casino');
    r.jumpTo(r.core.phaseEnd);
    expect(r.core.phase).toBe('closing');
    tryAll('closing');
    r.skipTo('payment'); tryAll('payment');
    r.core.bank = 10_000_000;
    r.skipTo('shop'); tryAll('shop');
    r.skipTo('briefing');
    r.skipTo('casino');
    fastToVoteFrom(r);
    tryAll('vote');
    r.skipTo('end'); tryAll('end');
  });

  it('actions need a table: nothing happens for a player who is not seated, is too far away, or left', () => {
    const r = casino(2, SOLO_SIX);
    const i = r.idx('slots');
    no(r.game(1, 'spin', { amt: 10 }));
    // too far from the table to sit down
    r.raw(1, { t: 'pos', x: STATION_POS[i].x + 400, y: STATION_POS[i].y });
    no(r.act(1, 'join', { i }));
    no(r.game(1, 'spin', { amt: 10 }));
    yes(r.goto(1, i));
    yes(r.game(1, 'spin', { amt: 10 }));
    r.advance(2100);
    yes(r.act(1, 'leave'));
    no(r.game(1, 'spin', { amt: 10 }));
    expect(r.stakes).toBe(0);
  });

  it('hello is validated: version, identity, names are cleaned, positions are clamped to the map', () => {
    const r = new Rig().connect(1);
    r.engine.onMessage('ghost', { t: 'act', id: 'ghost-00001', k: 'start' }); // never said hello
    expect(r.core.phase).toBe('lobby');
    expect(r.msgs('ghost')).toEqual([]);
    r.engine.onMessage('v0', { t: 'hello', v: 0, pid: r.pid(5), name: 'Old' });
    expect(r.msgs('v0')[0]).toMatchObject({ t: 'reject', reason: 'version' });
    for (const pid of [undefined, null, 5, '', 'short', 'UPPERCASEUPPERCASE12', 'has spaces in it 123', 'x'.repeat(41), '<script>alert(1)</script>', {}, ['aaaaaaaaaaaaaaaaaaaa']]) {
      const c = 'bad' + r.mark();
      r.engine.onMessage(c, { t: 'hello', v: 1, pid, name: 'X' });
      expect(r.msgs(c)[0]).toMatchObject({ t: 'reject' });
      expect(r.closed).toContain(c);
    }
    expect(r.engine.debug().players.filter(Boolean)).toHaveLength(1);
    r.hello('c1', r.pid(1), '  <b>Evil&"\'`\u0000  Name</b> that is far too long  ', 99, -3);
    const p = r.player(1);
    expect(p.name.length).toBeLessThanOrEqual(14);
    expect(p.name).not.toMatch(/[<>&"'`\u0000-\u001f]/);
    expect(p.color).toBe(0);
    expect(p.animal).toBe(0);
    r.hello('c2', r.pid(2), 12345 as any);
    expect(typeof r.player(2).name).toBe('string');
    expect(r.player(2).name.length).toBeGreaterThan(0);
    r.conns.push('c1', 'c2');
    r.raw(1, { t: 'pos', x: 1e9, y: -1e9 });
    expect(r.player(1).x).toBeLessThanOrEqual(CFG.map.w);
    expect(r.player(1).x).toBeGreaterThan(CFG.map.w - 100);
    expect(r.player(1).y).toBeGreaterThanOrEqual(0);
    expect(r.player(1).y).toBeLessThan(100);
    const x = r.player(1).x;
    r.raw(1, { t: 'pos', x: NaN, y: 5 });
    r.raw(1, { t: 'pos', x: '5', y: 5 });
    expect(r.player(1).x).toBe(x);
  });

  it("a guest who knows the host's identity cannot take over the host seat", () => {
    const r = new Rig().connect(2);
    r.hello('evil', r.pid(0), 'Evil');
    expect(r.player(0).conn).toBe(LOCAL);
    expect(r.msgs('evil').some((m) => m.t === 'welcome')).toBe(false);
    expect(r.msgs('evil')[0]).toMatchObject({ t: 'reject' });
    expect(r.closed).toContain('evil');
    r.engine.onMessage('evil', { t: 'act', id: 'evil-start-1', k: 'start' });
    expect(r.core.phase).toBe('lobby');
    yes(r.act(0, 'start')); // the real host is still in charge
  });

  it('identities (pids) are never sent to anyone', () => {
    const r = casino(4, SOLO_SIX);
    slotsWin(r, 1, 10);
    r.advance(6000);
    const all = r.log.map((e) => e.json).join('\n');
    for (let i = 0; i < 4; i++) expect(all.includes(r.pid(i))).toBe(false);
  });

  it('flood guard: more than 120 messages per second from one player are dropped, others are unaffected', () => {
    const r = casino(2, SOLO_SIX);
    r.step = 0;
    r.goto(1, r.idx('slots'));
    let acked = 0;
    for (let k = 0; k < 400; k++) if (r.act(1, 'emote', { i: 0 })) acked++;
    expect(acked).toBeLessThanOrEqual(120);
    expect(acked).toBeGreaterThan(50);
    yes(r.act(0, 'emote', { i: 1 }));
    r.advance(1000);
    yes(r.act(1, 'emote', { i: 1 }));
  });
});

/** Like fastToVote, but from whatever day the rig is on. */
function fastToVoteFrom(rig: Rig): void {
  rig.core.bank = CFG.quotas.reduce((a, b) => a + b, 0) * 3 + 1_000_000;
  let guard = 0;
  while (rig.core.phase !== 'vote') { endDay(rig); expect(guard++).toBeLessThan(20); }
}

// =====================================================================================
describe('the shared bank', () => {
  it('the stake leaves the bank the moment a bet is accepted; bank + stakes is conserved until settlement', () => {
    const r = casino(3, ['roulette', 'slots', 'mines', 'tower', 'hilo', 'plinko']);
    r.goto(0, 0); r.goto(1, 0); r.goto(2, 2);
    yes(r.game(0, 'bet', { key: 'red', amt: 200 }));
    expect([r.bank, r.stakes]).toEqual([800, 200]);
    expect(r.core.maxBet).toBe(400); // the max follows the CURRENT bank
    yes(r.game(1, 'bet', { key: 'n7', amt: 400 }));
    expect([r.bank, r.stakes]).toEqual([400, 600]);
    no(r.game(1, 'bet', { key: 'n8', amt: 201 }));
    r.rng.push(...minesScript([0, 1, 2]));
    yes(r.game(2, 'start', { amt: 200, mines: 3 }));
    expect([r.bank, r.stakes]).toEqual([200, 800]);
    expect(openStakes(r)).toBe(800);
    // every client was told at once
    const last = r.msgs('c2').filter((m) => m.t === 'part' && m.core).pop();
    expect(last.core.bank).toBe(200);
    expect(last.core.stakes).toBe(800);
    r.rng.push(8); // black 8: both roulette bets lose
    r.advance(10_000);
    expect(r.pub(0).ph).toBe('run');
    expect(r.bank + r.stakes).toBe(1000);
    r.advance(5000);
    expect([r.bank, r.stakes]).toEqual([200, 200]);
    yes(r.game(2, 'pick', { i: 10 }));
    yes(r.game(2, 'cash'));
    expect(r.stakes).toBe(0);
    expect(r.bank).toBe(200 + 220); // 3 mines, 1 safe tile: 1.10x
    const led = ledger(r);
    expect(r.bank).toBe(1000 - led.wagered + led.returned);
  });

  it('a bet is never paid twice: repeated cash-outs, leaving, timeouts and closing after settlement pay nothing more', () => {
    const r = casino(2, ['mines', 'crash', 'blackjack', 'tower', 'hilo', 'slots']);
    r.goto(0, 0);
    r.rng.push(...minesScript([0, 1, 2]));
    yes(r.game(0, 'start', { amt: 100, mines: 3 }));
    yes(r.game(0, 'pick', { i: 5 }));
    yes(r.game(0, 'cash'));
    expect(r.bank).toBe(1010);
    no(r.game(0, 'cash'));
    no(r.game(0, 'pick', { i: 6 }));
    r.act(0, 'leave');
    r.advance(25_000);
    expect(r.bank).toBe(1010);
    // crash: cash out twice, then leave, then let it explode
    r.goto(1, 1);
    r.rng.pushFloat(uForCrash(3));
    yes(r.game(1, 'bet', { amt: 100 }));
    yes(r.game(1, 'confirm'));
    r.advance(1000);
    yes(r.game(1, 'cash'));
    const bank = r.bank;
    expect(bank).toBeGreaterThan(1010);
    no(r.game(1, 'cash'));
    r.act(1, 'leave');
    r.engine.onDisconnect('c1');
    r.advance(15_000);
    expect(r.bank).toBe(bank);
    // and the forced finish at closing time finds nothing left to pay
    r.skipTo('payment');
    expect(r.core.paid?.bank).toBe(bank - CFG.quotas[0]);
    expect(r.stakes).toBe(0);
  });

  it('8 players bet the maximum in the same tick: handled one at a time, never more than the bank', () => {
    const r = casino(8, SOLO_SIX);
    const i = r.idx('slots');
    for (let s = 0; s < 8; s++) r.goto(s, i);
    r.step = 0; // all eight messages arrive in the same millisecond
    const acks = [];
    for (let s = 0; s < 8; s++) acks.push(r.game(s, 'spin', { amt: 500 }));
    // the first takes half the bank; for everybody else $500 is now above the maximum ($250)
    expect(acks.map((a) => a!.ok)).toEqual([true, false, false, false, false, false, false, false]);
    expect([r.bank, r.stakes]).toEqual([500, 500]);

    const r2 = casino(8, SOLO_SIX);
    for (let s = 0; s < 8; s++) r2.goto(s, r2.idx('slots'));
    r2.step = 0;
    const ok2 = [];
    for (let s = 0; s < 8; s++) ok2.push(r2.game(s, 'spin', { amt: 250 })!.ok);
    // 1000 -> 750 (max 375) -> 500 (max 250) -> 250 (max 125): the fourth $250 is refused
    expect(ok2).toEqual([true, true, true, false, false, false, false, false]);
    expect([r2.bank, r2.stakes]).toEqual([250, 750]);

    // everyone bets whatever the maximum is when their message is processed: the bank halves but never goes negative
    const r3 = casino(8, SOLO_SIX);
    for (let s = 0; s < 8; s++) r3.goto(s, r3.idx('slots'));
    r3.step = 0;
    let expectBank = 1000;
    for (let s = 0; s < 8; s++) {
      const amt = r3.core.maxBet;
      expect(amt).toBe(Math.max(10, Math.floor(expectBank / 2)));
      const a = r3.game(s, 'spin', { amt });
      if (amt <= expectBank) { yes(a); expectBank -= amt; } else no(a);
      expect(r3.bank).toBe(expectBank);
      expect(r3.bank).toBeGreaterThanOrEqual(0);
      expect(r3.bank + r3.stakes).toBe(1000);
    }
  });

  it('the last dollars: a bet above the bank is refused even when it is the minimum bet', () => {
    const r = casino(2, SOLO_SIX);
    r.core.bank = 15;
    r.goto(0, r.idx('slots')); r.goto(1, r.idx('slots'));
    r.rng.push(slotStrip(0), slotStrip(1), slotStrip(2));
    yes(r.game(0, 'spin', { amt: 10 }));
    expect(r.bank).toBe(5);
    no(r.game(1, 'spin', { amt: 10 })); // only $5 left
    no(r.game(1, 'spin', { amt: 5 })); // below the minimum
    expect(r.bank).toBe(5);
    r.advance(2100);
    expect([r.bank, r.stakes]).toEqual([5, 0]);
  });

  it('duplicate messages: the same act id delivered 2-5 times is applied once', () => {
    const r = casino(3, ['slots', 'roulette', 'mines', 'tower', 'hilo', 'plinko']);
    r.goto(0, 0); r.goto(1, 1); r.goto(2, 4);
    for (let copies = 2; copies <= 5; copies++) {
      const bank = r.bank;
      const mark = r.mark();
      const msg = { t: 'act', id: 'dup-spin-' + copies, k: 'game', a: 'spin', amt: 20 };
      r.rng.push(slotStrip(0), slotStrip(1), slotStrip(2));
      for (let c = 0; c < copies; c++) r.raw(0, JSON.parse(JSON.stringify(msg)));
      expect(r.bank).toBe(bank - 20);
      expect(r.stakes).toBe(20);
      // every copy is answered with the SAME ack (a client that lost the first answer still learns the result)
      const acks = r.msgs(LOCAL, mark).filter((m) => m.t === 'ack');
      expect(acks).toHaveLength(copies);
      for (const a of acks) expect(a).toEqual({ t: 'ack', id: 'dup-spin-' + copies, ok: true });
      expect(r.pub(0).hist).toHaveLength(copies - 2); // one spin per id so far
      r.advance(2100);
      for (let c = 0; c < copies; c++) r.raw(0, JSON.parse(JSON.stringify(msg))); // late copies after the round, too
      expect(r.bank).toBe(bank - 20);
      expect(r.stakes).toBe(0);
    }
    // a duplicated chip is one chip
    const bank = r.bank;
    const chip = { t: 'act', id: 'dup-chip-1', k: 'game', a: 'bet', key: 'red', amt: 50 };
    for (let c = 0; c < 5; c++) r.raw(1, { ...chip });
    expect(r.bank).toBe(bank - 50);
    expect(r.pub(1).bets).toHaveLength(1);
    // the id space is per player: another player may use the same id
    r.goto(2, 1);
    r.raw(2, { ...chip });
    expect(r.bank).toBe(bank - 100);
    expect(r.pub(1).bets).toHaveLength(2);
    // duplicates interleaved with other traffic, and a duplicated cash-out
    r.goto(2, 4);
    r.rng.push(6, 0); // a 7
    r.raw(2, { t: 'act', id: 'dup-hilo-start', k: 'game', a: 'start', amt: 10 });
    r.rng.push(6, 0); // next card 7 again: "higher or same" wins
    const guess = { t: 'act', id: 'dup-hilo-guess', k: 'game', a: 'guess', o: 'hi' };
    r.raw(2, { ...guess }); r.raw(2, { ...guess }); r.raw(2, { ...guess });
    expect(r.pub(4).ses[2].k).toBe(1);
    const cash = { t: 'act', id: 'dup-hilo-cash', k: 'game', a: 'cash' };
    const b2 = r.bank;
    r.raw(2, { ...cash }); r.raw(2, { ...cash });
    expect(r.bank).toBe(b2 + 18); // 10 x 1.82
    r.raw(2, { t: 'act', id: 'dup-hilo-start', k: 'game', a: 'start', amt: 10 }); // an old id never starts a new game
    expect(r.bank).toBe(b2 + 18);
    expect(r.rng.ints).toEqual([]);
    // a refused action stays refused, with the same reason, however often it is repeated
    const bad = { t: 'act', id: 'dup-refused-1', k: 'game', a: 'start', amt: 5 };
    const mark = r.mark();
    for (let c = 0; c < 4; c++) r.raw(2, { ...bad });
    const acks = r.msgs('c2', mark).filter((m) => m.t === 'ack');
    expect(acks).toHaveLength(4);
    expect(acks[0].ok).toBe(false);
    for (const a of acks) expect(a).toEqual(acks[0]);
    expect(r.bank).toBe(b2 + 18);
  });

  it('duplicates are still recognised after the player reconnects', () => {
    const r = casino(2, SOLO_SIX);
    r.goto(1, r.idx('slots'));
    const msg = { t: 'act', id: 'dup-reconnect', k: 'game', a: 'spin', amt: 30 };
    r.raw(1, { ...msg });
    expect(r.bank).toBe(970);
    r.engine.onDisconnect('c1');
    r.hello('c1b', r.pid(1), 'P1');
    expect(r.player(1).conn).toBe('c1b');
    r.engine.onMessage('c1b', { ...msg });
    expect(r.bank).toBe(970);
    expect(r.stakes).toBe(30);
    // not applied again, but the new connection is told how it went
    expect(r.msgs('c1b').filter((m) => m.t === 'ack')).toEqual([{ t: 'ack', id: 'dup-reconnect', ok: true }]);
  });
});

// =====================================================================================
describe('property test: thousands of random interleaved actions from 8 players', () => {
  const rnd = cryptoRng();
  const pick = <T,>(a: T[]): T => a[rnd.int(a.length)];
  const chance = (pct: number): boolean => rnd.int(100) < pct;
  const JUNK: unknown[] = [NaN, -5, 0, 1.5, '50', null, undefined, Infinity, 1e15, {}, [], true, 3];

  function amount(r: Rig): unknown {
    const x = rnd.int(100);
    const min = r.core.minBet;
    const max = Math.max(min, r.core.maxBet);
    if (x < 55) return min + rnd.int(Math.max(1, Math.min(max - min + 1, 60)));
    if (x < 70) return min + rnd.int(max - min + 1);
    if (x < 80) return max;
    if (x < 85) return max + 1 + rnd.int(50);
    if (x < 90) return r.bank + 1;
    return pick(JUNK);
  }
  function randomGameMsg(r: Rig, g: GameId): Record<string, unknown> {
    const amt = amount(r);
    switch (g) {
      case 'blackjack': return pick([{ a: 'bet', amt }, { a: 'bet', amt }, { a: 'hit' }, { a: 'stand' }, { a: 'double' }, { a: 'split' }, { a: 'confirm' }]);
      case 'roulette': return pick([{ a: 'bet', amt, key: pick(['red', 'black', 'odd', 'd1', 'c3', 'n0', 'n7', 'n36', 'n37', 'zz', 5]) }, { a: 'confirm' }, { a: 'clear' }]);
      case 'wheel': return pick([{ a: 'bet', amt, key: pick([0, 1, 2, 3, 4, 5, -1, 'x']) }, { a: 'confirm' }, { a: 'clear' }]);
      case 'duck': return pick([{ a: 'bet', amt, key: pick([0, 1, 2, 3, 4, 5, 6, null]) }, { a: 'confirm' }, { a: 'clear' }]);
      case 'baccarat': return pick([{ a: 'bet', amt, key: pick(['P', 'B', 'T', 'X']) }, { a: 'confirm' }, { a: 'clear' }]);
      case 'keno': return pick([{ a: 'bet', amt, quick: true }, { a: 'bet', amt, key: [1 + rnd.int(10), 11 + rnd.int(10), 21 + rnd.int(10), 31 + rnd.int(10)] }, { a: 'bet', amt, key: [1, 1, 2, 3] }, { a: 'confirm' }, { a: 'clear' }]);
      case 'crash': return pick([{ a: 'bet', amt }, { a: 'bet', amt, auto: pick([1.01, 1.5, 2, 10, 50, 0.5, 'x']) }, { a: 'cash' }, { a: 'cash' }, { a: 'auto', auto: pick([1.2, 3, 0, 99]) }, { a: 'confirm' }]);
      case 'slots': return { a: 'spin', amt };
      case 'plinko': return { a: 'drop', amt, risk: pick(['low', 'high', 'low', 'high', 'mid']) };
      case 'mines': return pick([{ a: 'start', amt, mines: pick([3, 5, 10, 4]) }, { a: 'pick', i: rnd.int(26) }, { a: 'pick', i: rnd.int(25) }, { a: 'pick', i: rnd.int(25) }, { a: 'cash' }]);
      case 'tower': return pick([{ a: 'start', amt, diff: pick(['easy', 'medium', 'hard', 'nope']) }, { a: 'pick', i: rnd.int(4) }, { a: 'pick', i: rnd.int(3) }, { a: 'pick', i: rnd.int(2) }, { a: 'cash' }]);
      case 'hilo': return pick([{ a: 'start', amt }, { a: 'guess', o: 'hi' }, { a: 'guess', o: 'lo' }, { a: 'guess', o: 'same' }, { a: 'cash' }]);
    }
  }

  for (const floor of [SHARED_SIX, OTHER_SIX, ['plinko', 'crash', 'blackjack', 'mines', 'duck', 'hilo'] as GameId[]]) {
    it(`invariants hold after every message (${floor.join(', ')})`, () => {
      const r = new Rig();
      r.capture = (c) => c === 'c1' || c === LOCAL;
      r.connect(8);
      r.start(floor);
      for (let s = 0; s < 8; s++) r.goto(s, rnd.int(6));
      r.step = 3;
      let external = 0; // money put in from outside the tables (test top-ups)
      const lastRaw: (any | null)[] = new Array(8).fill(null);
      const lastAck: (any | null)[] = new Array(8).fill(null);
      let accepted = 0;
      let dupes = 0;
      const check = (what: string): void => {
        const c = r.core;
        if (!(Number.isInteger(c.bank) && c.bank >= 0)) throw new Error(`bank ${c.bank} after ${what}`);
        if (!(Number.isInteger(c.stakes) && c.stakes >= 0)) throw new Error(`stakes ${c.stakes} after ${what}`);
        const open = openStakes(r);
        if (open !== c.stakes) throw new Error(`stakes ${c.stakes} != open bets ${open} after ${what}`);
        const led = ledger(r);
        if (c.bank !== 1000 + external - led.wagered + led.returned) throw new Error(`ledger broken after ${what}: bank ${c.bank}, wagered ${led.wagered}, returned ${led.returned}, external ${external}`);
        if (c.stakes > led.wagered) throw new Error('stakes above total wagered after ' + what);
      };
      const N = 4000;
      for (let n = 0; n < N && r.core.phase === 'casino'; n++) {
        const slot = rnd.int(8);
        const p = r.player(slot);
        const x = rnd.int(100);
        let what = '';
        if (x < 4) {
          const ms = 100 + rnd.int(1500);
          r.advance(ms);
          what = `advance ${ms}`;
        } else if (x < 12) {
          const i = rnd.int(7);
          if (i < 6 && chance(85)) r.raw(slot, { t: 'pos', x: STATION_POS[i].x + rnd.int(60), y: STATION_POS[i].y });
          r.act(slot, 'join', { i });
          what = `join ${i}`;
        } else if (x < 14) {
          r.act(slot, 'leave');
          what = 'leave';
        } else if (x < 19 && lastRaw[slot]) {
          // duplicate delivery: must change nothing at all
          const before = JSON.stringify([r.core.bank, r.core.stakes, ledger(r), p.items]);
          const mark = r.mark();
          r.raw(slot, JSON.parse(JSON.stringify(lastRaw[slot])));
          expect(JSON.stringify([r.core.bank, r.core.stakes, ledger(r), p.items])).toBe(before);
          if (slot <= 1 && lastAck[slot]) expect(r.msgs(r.connName(slot), mark).filter((m) => m.t === 'ack')).toEqual([lastAck[slot]]); // the original answer again
          dupes++;
          what = 'duplicate';
        } else if (x < 23) {
          if (p.items.length < 2) r.give(slot, pick(ITEM_IDS), chance(50));
          r.act(slot, 'item', { i: rnd.int(3) });
          what = 'item';
        } else if (x < 24) {
          const conn = p.conn;
          r.engine.onDisconnect(conn);
          check('disconnect');
          r.hello(conn, r.pid(slot), 'P' + slot);
          what = 'reconnect';
        } else if (x < 26) {
          r.raw(slot, pick([null, [], { t: 'act' }, { t: 'act', id: 'junk-' + n, k: 'game' }, { t: 'act', id: 'junk-' + n, k: 'game', a: 'bet', amt: 'all' }, { t: 'pos', x: NaN, y: 0 }]));
          what = 'garbage';
        } else {
          const st = p.st >= 0 ? r.core.games[p.st] : pick(r.core.games);
          const body = randomGameMsg(r, st);
          const id = r.newId();
          const msg = { t: 'act', id, k: 'game', ...body };
          lastRaw[slot] = msg;
          const bank = r.bank;
          const stakes = r.stakes;
          const mark = r.mark();
          r.raw(slot, JSON.parse(JSON.stringify(msg)));
          what = `${st} ${JSON.stringify(body)}`;
          if (slot <= 1) {
            const ack = r.msgs(r.connName(slot), mark).find((m) => m.t === 'ack' && m.id === id);
            lastAck[slot] = ack || null;
            if (ack?.ok && ['bet', 'spin', 'drop', 'start'].includes(body.a as string)) {
              accepted++;
              // an accepted bet takes exactly its (valid, integer) stake out of the bank at once
              const amt = body.amt as number;
              expect(Number.isInteger(amt)).toBe(true);
              expect(amt).toBeGreaterThanOrEqual(r.core.minBet);
              expect(amt).toBeLessThanOrEqual(bank);
              expect(r.stakes - stakes).toBe(amt);
              expect(bank - r.bank).toBe(amt);
            }
          }
        }
        check(what);
        if (r.bank < 300 && chance(30)) { r.core.bank += 5000; external += 5000; } // keep the tables busy
      }
      expect(accepted).toBeGreaterThan(10);
      expect(dupes).toBeGreaterThan(50);
      // close the day: everything must be settled before the loan shark is paid
      const quota = r.core.quota;
      r.core.bank += quota; external += quota; // make sure the day can be paid
      r.skipTo('payment');
      expect(r.stakes).toBe(0);
      expect(openStakes(r)).toBe(0);
      for (const st of r.engine.debug().stations) expect(st.active()).toBe(false);
      const led = ledger(r);
      expect(r.core.paid?.ok).toBe(true);
      expect(r.bank).toBe(1000 + external - led.wagered + led.returned - quota);
      // and nothing hidden was ever sent to the guest we recorded
      const msgs = r.msgs('c1');
      expect(msgs.length).toBeGreaterThan(1000);
      expect(leaksInMsgs(msgs)).toEqual([]);
    });
  }
});

// =====================================================================================
describe('emergency loan', () => {
  it('is offered only when the bank is below the minimum bet and no bet is active; once per run', () => {
    const r = casino(2, SOLO_SIX);
    const quota = r.core.quota;
    expect(r.core.loan).toBe('no');
    no(r.act(0, 'loan'));
    // lose the bank organically
    let guard = 0;
    while (r.bank >= 10) { slotsLose(r, 0, Math.min(r.core.maxBet, r.bank)); expect(guard++).toBeLessThan(30); }
    expect(r.stakes).toBe(0);
    expect(r.core.loan).toBe('offer');
    const bank = r.bank;
    const receive = Math.floor(quota * 0.5);
    yes(r.act(1, 'loan')); // any player may take it
    expect(r.bank).toBe(bank + receive);
    expect(r.core.loan).toBe('used');
    expect(r.core.nextExtra).toBe(receive + Math.floor(receive * 0.2));
    expect(r.core.quota).toBe(quota); // today's quota is untouched
    no(r.act(1, 'loan'));
    // broke again: no second loan in this run
    r.core.bank = 3;
    r.advance(100);
    expect(r.core.loan).toBe('used');
    no(r.act(0, 'loan'));
    expect(r.bank).toBe(3);
    // tomorrow's quota carries the loan + 20%, the day after is normal again
    r.core.bank = 1_000_000;
    endDay(r);
    expect(r.core.day).toBe(2);
    expect(r.core.quota).toBe(CFG.quotas[1] + receive + Math.floor(receive * 0.2));
    expect(r.core.nextExtra).toBe(0);
    r.core.bank = 2;
    r.advance(100);
    no(r.act(0, 'loan'));
    r.core.bank = 1_000_000;
    endDay(r);
    expect(r.core.quota).toBe(CFG.quotas[2]);
    expect(r.core.loan).toBe('used');
  });

  it('is not offered while a bet is still on a table, nor outside the open casino', () => {
    const r = new Rig().connect(1);
    r.forceGames(SOLO_SIX);
    r.act(0, 'start');
    r.core.bank = 5;
    r.advance(100);
    expect(r.core.phase).toBe('briefing');
    expect(r.core.loan).toBe('no');
    no(r.act(0, 'loan'));
    r.skipTo('casino');
    r.core.bank = 15;
    r.goto(0, r.idx('mines'));
    yes(r.game(0, 'start', { amt: 10, mines: 3 }));
    expect(r.bank).toBe(5);
    expect(r.core.loan).toBe('no'); // $10 is still in play
    no(r.act(0, 'loan'));
    expect(r.bank).toBe(5);
    r.advance(20_100); // the untouched game times out and is refunded
    expect(r.bank).toBe(15);
    expect(r.core.loan).toBe('no'); // 15 >= minimum bet
    r.core.bank = 9;
    r.advance(100);
    expect(r.core.loan).toBe('offer');
    r.jumpTo(r.core.phaseEnd);
    expect(r.core.phase).toBe('closing');
    r.advance(0);
    no(r.act(0, 'loan'));
    expect(r.bank).toBe(9);
  });

  it('exactly the minimum bet in the bank is not "broke"', () => {
    const r = casino(1, SOLO_SIX);
    r.core.bank = 10;
    r.advance(100);
    expect(r.core.loan).toBe('no');
    no(r.act(0, 'loan'));
    r.core.bank = 9;
    r.advance(100);
    expect(r.core.loan).toBe('offer');
  });
});

// =====================================================================================
describe('tickets and shop', () => {
  it('+3 per completed day, +1 for the first win at each different game each day', () => {
    const r = casino(2, ['slots', 'roulette', 'mines', 'tower', 'hilo', 'plinko']);
    expect(r.core.tickets).toBe(0);
    slotsLose(r, 0, 10);
    expect(r.core.tickets).toBe(0); // a loss earns nothing
    slotsWin(r, 0, 10);
    expect(r.core.tickets).toBe(1);
    slotsWin(r, 0, 10);
    slotsWin(r, 1, 10); // another player, same game, same day
    expect(r.core.tickets).toBe(1);
    rouletteWin(r, 1, 10);
    expect(r.core.tickets).toBe(2);
    rouletteWin(r, 0, 10);
    expect(r.core.tickets).toBe(2);
    // a refunded game is not a win
    r.goto(0, 2);
    yes(r.game(0, 'start', { amt: 10, mines: 3 }));
    r.advance(20_100);
    expect(r.core.tickets).toBe(2);
    expect(r.core.won.slice().sort()).toEqual(['roulette', 'slots']);
    expect(r.events('c1', 'feed').filter((e) => e.kind === 'ticket')).toHaveLength(2);
    endDay(r);
    expect(r.core.day).toBe(2);
    expect(r.core.tickets).toBe(5);
    expect(r.core.won).toEqual([]);
    slotsWin(r, 0, 10); // a new day: the first win counts again
    expect(r.core.tickets).toBe(6);
  });

  it('an unpaid day earns no tickets', () => {
    const r = casino(1, SOLO_SIX);
    r.core.bank = 5;
    r.skipTo('payment');
    expect(r.core.paid?.ok).toBe(false);
    expect(r.core.tickets).toBe(0);
  });

  it('item prices match the brief', () => {
    const price: Record<ItemId, number> = { insurance: 3, sock: 4, allin: 3, brake: 3, coffee: 4, second: 6, crystal: 5, detector: 4, bribe: 7, megaphone: 1 };
    expect(ITEM_IDS.slice().sort()).toEqual(Object.keys(price).sort());
    for (const id of ITEM_IDS) expect(ITEM_INFO[id].cost, id).toBe(price[id]);
  });

  it('the shop shows 4 different random items; buying costs tickets; at most 2 items per player', () => {
    const r = casino(2, SOLO_SIX);
    r.skipTo('payment');
    const want: ItemId[] = ['megaphone', 'insurance', 'bribe', 'sock'];
    r.rng.push(...shuffleScript(ITEM_IDS, permStartingWith(ITEM_IDS, want)));
    r.jumpTo(r.core.phaseEnd);
    expect(r.core.phase).toBe('shop');
    expect(r.core.shop).toEqual(want);
    expect(r.core.tickets).toBe(3);
    no(r.act(0, 'buy', { i: 2 })); // Bribe costs 7
    expect(r.core.tickets).toBe(3);
    yes(r.act(0, 'buy', { i: 0 })); // Megaphone 1
    expect(r.core.tickets).toBe(2);
    expect(r.core.shop).toEqual([null, 'insurance', 'bribe', 'sock']);
    expect(r.player(0).items).toEqual([{ id: 'megaphone', armed: false }]);
    no(r.act(1, 'buy', { i: 0 })); // sold out
    no(r.act(1, 'buy', { i: 1 })); // Insurance 3 > 2 tickets
    r.core.tickets = 20;
    yes(r.act(0, 'buy', { i: 1 }));
    expect(r.core.tickets).toBe(17);
    no(r.act(0, 'buy', { i: 3 })); // already carries two
    expect(r.core.tickets).toBe(17);
    expect(r.player(0).items).toHaveLength(2);
    yes(r.act(1, 'buy', { i: 3 }));
    yes(r.act(1, 'buy', { i: 2 }));
    expect(r.core.tickets).toBe(17 - 4 - 7);
    expect(r.core.shop).toEqual([null, null, null, null]);
    for (const i of [4, -1, 1.5, '1', null]) no(r.act(1, 'buy', { i }));
    // the purchases are part of what every client sees
    const pl = r.msgs('c1').filter((m) => m.t === 'part' && m.players).pop().players;
    expect(pl[1].items.map((x: any) => x.id)).toEqual(['sock', 'bribe']);
    r.skipTo('casino');
    no(r.act(1, 'buy', { i: 0 })); // closed
    expect(r.player(1).items).toHaveLength(2); // items are carried into the next day
  });

  it('with the real rng the shop always holds 4 distinct valid items and every item shows up', () => {
    const seen = new Set<string>();
    for (let k = 0; k < 40; k++) {
      const r = casino(1, SOLO_SIX);
      r.skipTo('shop');
      expect(r.core.shop).toHaveLength(4);
      expect(new Set(r.core.shop).size).toBe(4);
      for (const id of r.core.shop) { expect(ITEM_IDS).toContain(id); seen.add(id as string); }
    }
    expect(seen.size).toBe(10);
  });
});

// =====================================================================================
describe('items', () => {
  const armed = (r: Rig, slot: number, id: ItemId): void => { r.give(slot, id, true); };

  it('arming is a toggle through the item action', () => {
    const r = casino(1, SOLO_SIX);
    r.give(0, 'insurance');
    yes(r.act(0, 'item', { i: 0 }));
    expect(r.player(0).items).toEqual([{ id: 'insurance', armed: true }]);
    yes(r.act(0, 'item', { i: 0 }));
    expect(r.player(0).items).toEqual([{ id: 'insurance', armed: false }]);
    no(r.act(0, 'item', { i: 1 }));
  });

  it('Insurance refunds 50% of the next loss, is consumed then, and survives wins and pushes', () => {
    const r = casino(2, SOLO_SIX);
    armed(r, 0, 'insurance');
    slotsWin(r, 0, 100); // +400
    expect(r.bank).toBe(1400);
    expect(r.player(0).items).toHaveLength(1);
    slotsLose(r, 1, 100); // somebody else's loss does not use it
    expect(r.bank).toBe(1300);
    expect(r.player(0).items).toHaveLength(1);
    const mark = r.mark();
    slotsLose(r, 0, 101);
    expect(r.bank).toBe(1300 - 101 + 50); // floor(101 * 50%)
    expect(r.player(0).items).toEqual([]);
    expect(r.events(LOCAL, 'res', mark)[0]).toMatchObject({ stake: 101, paid: 50 });
    slotsLose(r, 0, 100); // gone: the next loss is a full loss
    expect(r.bank).toBe(1249 - 100);
  });

  it('an item that is not armed does nothing and is kept', () => {
    const r = casino(1, SOLO_SIX);
    r.give(0, 'insurance'); r.give(0, 'sock');
    slotsLose(r, 0, 100);
    slotsWin(r, 0, 100);
    expect(r.bank).toBe(1000 - 100 + 400);
    expect(r.player(0).items).toHaveLength(2);
  });

  it('Lucky Sock adds 25% to the PROFIT of the next win and survives losses', () => {
    const r = casino(1, SOLO_SIX);
    armed(r, 0, 'sock');
    slotsLose(r, 0, 100);
    expect(r.bank).toBe(900);
    expect(r.player(0).items).toHaveLength(1);
    slotsWin(r, 0, 30); // 5x: paid 150, profit 120, bonus 30
    expect(r.bank).toBe(900 - 30 + 150 + 30);
    expect(r.player(0).items).toEqual([]);
    slotsWin(r, 0, 30);
    expect(r.bank).toBe(1050 + 120);
  });

  it('Lucky Sock rounds the bonus down', () => {
    const r = casino(1, SOLO_SIX);
    armed(r, 0, 'sock');
    r.goto(0, r.idx('slots'));
    r.rng.push(slotStrip(0), slotStrip(0), slotStrip(1)); // two cherries: 1.5x
    yes(r.game(0, 'spin', { amt: 15 }));
    r.advance(2100);
    // paid floor(22.5) = 22, profit 7, bonus floor(1.75) = 1
    expect(r.bank).toBe(1000 - 15 + 22 + 1);
  });

  it('at most one payout/refund item applies to a bet', () => {
    const r = casino(1, SOLO_SIX);
    armed(r, 0, 'sock'); armed(r, 0, 'insurance');
    slotsLose(r, 0, 100);
    expect(r.bank).toBe(950);
    expect(r.player(0).items).toEqual([{ id: 'sock', armed: true }]);
    slotsWin(r, 0, 100);
    expect(r.bank).toBe(950 + 400 + 100);
    expect(r.player(0).items).toEqual([]);
    // Insurance + Second Chance armed together: one loss uses exactly one of them
    armed(r, 0, 'insurance'); armed(r, 0, 'second');
    const bank = r.bank;
    slotsLose(r, 0, 100);
    expect(r.player(0).items).toHaveLength(1);
    const refund1 = r.bank - (bank - 100);
    expect([50, Math.min(100, Math.floor(r.core.quota * 0.1))]).toContain(refund1);
    const b2 = r.bank;
    slotsLose(r, 0, 100);
    expect(r.player(0).items).toHaveLength(0);
    const refund2 = r.bank - (b2 - 100);
    expect(refund1 + refund2).toBe(50 + Math.min(100, Math.floor(r.core.quota * 0.1)));
  });

  it('Second Chance refunds the next lost stake, capped at 10% of the quota', () => {
    const r = casino(1, SOLO_SIX);
    const cap = Math.floor(r.core.quota * 0.1);
    armed(r, 0, 'second');
    slotsWin(r, 0, 100);
    expect(r.player(0).items).toHaveLength(1);
    const big = cap + 50;
    let bank = r.bank;
    slotsLose(r, 0, big);
    expect(r.bank).toBe(bank - big + cap);
    expect(r.player(0).items).toEqual([]);
    armed(r, 0, 'second');
    const small = Math.max(10, cap - 5);
    bank = r.bank;
    slotsLose(r, 0, small);
    expect(r.bank).toBe(bank - small + Math.min(small, cap)); // a small stake comes back whole
  });

  it('All In removes the maximum on the next bet only (never the bank limit) and is consumed when it activates', () => {
    const r = casino(1, SOLO_SIX);
    r.goto(0, r.idx('slots'));
    r.give(0, 'allin');
    no(r.game(0, 'spin', { amt: 900 })); // not armed
    yes(r.act(0, 'item', { i: 0 }));
    r.rng.push(slotStrip(0), slotStrip(1), slotStrip(2));
    yes(r.game(0, 'spin', { amt: 100 })); // an ordinary bet does not use it up
    r.advance(2100);
    expect(r.player(0).items).toHaveLength(1);
    no(r.game(0, 'spin', { amt: 901 })); // more than the bank
    expect(r.player(0).items).toHaveLength(1);
    r.rng.push(slotStrip(0), slotStrip(0), slotStrip(0));
    yes(r.game(0, 'spin', { amt: 900 }));
    expect([r.bank, r.stakes]).toEqual([0, 900]);
    expect(r.player(0).items).toEqual([]);
    r.advance(2100);
    expect(r.bank).toBe(4500);
    no(r.game(0, 'spin', { amt: 4000 })); // the maximum is back
  });

  it('Brake freezes every new bet for 15 s', () => {
    const r = casino(2, SOLO_SIX);
    r.goto(0, r.idx('slots')); r.goto(1, r.idx('roulette'));
    r.give(1, 'brake');
    yes(r.act(1, 'item', { i: 0 }));
    const t = r.now;
    expect(r.core.freezeUntil).toBe(t + 15_000);
    expect(r.player(1).items).toEqual([]);
    no(r.game(0, 'spin', { amt: 10 }));
    no(r.game(1, 'bet', { key: 'red', amt: 10 }));
    r.jumpTo(t + 14_900);
    no(r.game(0, 'spin', { amt: 10 }));
    expect(r.bank).toBe(1000);
    r.jumpTo(t + 15_000);
    yes(r.game(0, 'spin', { amt: 10 }));
    yes(r.game(1, 'bet', { key: 'red', amt: 10 }));
  });

  it('Brake does not stop a round that is already running', () => {
    const r = casino(1, SOLO_SIX);
    r.goto(0, r.idx('mines'));
    r.rng.push(...minesScript([0, 1, 2]));
    yes(r.game(0, 'start', { amt: 100, mines: 3 }));
    r.give(0, 'brake');
    yes(r.act(0, 'item', { i: 0 }));
    yes(r.game(0, 'pick', { i: 9 }));
    yes(r.game(0, 'cash'));
    expect(r.bank).toBe(1010);
  });

  it('Coffee adds 30 s to the day, once per day', () => {
    const r = casino(2, SOLO_SIX);
    const end = r.core.phaseEnd;
    r.give(0, 'coffee'); r.give(1, 'coffee');
    yes(r.act(0, 'item', { i: 0 }));
    expect(r.core.phaseEnd).toBe(end + 30_000);
    expect(r.core.coffee).toBe(true);
    no(r.act(1, 'item', { i: 0 }));
    expect(r.core.phaseEnd).toBe(end + 30_000);
    expect(r.player(1).items).toHaveLength(1); // not consumed when refused
    r.jumpTo(end + 29_900);
    expect(r.core.phase).toBe('casino');
    r.jumpTo(end + 30_000);
    expect(r.core.phase).toBe('closing');
    no(r.act(1, 'item', { i: 0 })); // too late today
    r.core.bank = 100_000;
    r.skipTo('shop'); r.skipTo('briefing'); r.skipTo('casino');
    const end2 = r.core.phaseEnd;
    yes(r.act(1, 'item', { i: 0 })); // a new day
    expect(r.core.phaseEnd).toBe(end2 + 30_000);
  });

  it("Bribe cuts today's quota by 15%, once per day", () => {
    const r = casino(2, SOLO_SIX);
    const q = r.core.quota;
    r.give(0, 'bribe'); r.give(1, 'bribe');
    yes(r.act(0, 'item', { i: 0 }));
    const cut = q - Math.floor(q * 0.15);
    expect(r.core.quota).toBe(cut);
    no(r.act(1, 'item', { i: 0 }));
    expect(r.core.quota).toBe(cut);
    expect(r.player(1).items).toHaveLength(1);
    r.skipTo('payment');
    expect(r.core.paid).toEqual({ quota: cut, ok: true, bank: 1000 - cut });
    r.core.bank = 100_000;
    r.skipTo('shop'); r.skipTo('briefing'); r.skipTo('casino');
    expect(r.core.quota).toBe(CFG.quotas[1]); // only today's
    yes(r.act(1, 'item', { i: 0 }));
    expect(r.core.quota).toBe(CFG.quotas[1] - Math.floor(CFG.quotas[1] * 0.15));
  });

  it("Megaphone forces a message onto everyone's screen", () => {
    const r = casino(4, SOLO_SIX);
    r.give(2, 'megaphone');
    const mark = r.mark();
    yes(r.act(2, 'item', { i: 0, arg: 3 }));
    expect(r.player(2).items).toEqual([]);
    for (let s = 0; s < 4; s++) {
      const ev = r.events(r.connName(s), 'megaphone', mark);
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ slot: 2, i: 3 });
    }
    r.give(2, 'megaphone');
    const m2 = r.mark();
    yes(r.act(2, 'item', { i: 0, arg: 'DROP TABLE' })); // free text is not possible: a random canned line is used
    const ev = r.events('c1', 'megaphone', m2)[0];
    expect(Number.isInteger(ev.i) && ev.i >= 0 && ev.i < 6).toBe(true);
  });

  it('Crystal Ball eliminates a duck that will NOT win - never the winner (many runs)', () => {
    let eliminated = 0;
    const winners = new Set<number>();
    for (let k = 0; k < 70; k++) {
      const r = new Rig().connect(2);
      r.rng.push(...shuffleScript(GAME_IDS, permStartingWith(GAME_IDS, ['duck', 'slots', 'mines', 'tower', 'hilo', 'plinko'])));
      r.start(); // the first winner is drawn with the real rng
      r.goto(0, 0); r.goto(1, 0);
      const winner: number = r.station(0).winner;
      winners.add(winner);
      // a bet on a duck placed before the ball speaks
      const pre = (winner + 1 + (k % 5)) % 6;
      yes(r.game(1, 'bet', { key: pre, amt: 10 }));
      let refunded = false;
      for (let n = 0; n < 4; n++) {
        r.give(0, 'crystal');
        const mark = r.mark();
        yes(r.act(0, 'item', { i: 0 }));
        eliminated++;
        const out: number[] = r.pub(0).out;
        expect(out).toHaveLength(n + 1);
        expect(out).not.toContain(winner);
        expect(new Set(out).size).toBe(out.length);
        expect(r.player(0).items).toEqual([]);
        // everyone is told which duck is out
        expect(r.events('c1', 'feed', mark).some((e) => e.kind === 'item')).toBe(true);
        const d = out[n];
        no(r.game(1, 'bet', { key: d, amt: 10 })); // nobody can bet on a duck that is out
        if (d === pre && !refunded) { refunded = true; expect(r.bank).toBe(1000); } // the earlier bet on it was handed back
      }
      expect(r.pub(0).out.includes(pre)).toBe(refunded);
      // only the winner and one loser are left: the ball refuses to give the race away
      r.give(0, 'crystal');
      no(r.act(0, 'item', { i: 0 }));
      expect(r.player(0).items).toHaveLength(1);
      const bank = r.bank;
      yes(r.game(0, 'bet', { key: winner, amt: 10 }));
      r.game(0, 'confirm'); r.game(1, 'confirm');
      expect(r.pub(0).ph).toBe('run');
      no(r.act(0, 'item', { i: 0 })); // not during the race
      r.advance(CFG.duck.raceSeconds * 1000 + 100);
      expect(r.pub(0).res).toBe(winner);
      expect(r.bank).toBe(bank - 10 + Math.floor(10 * CFG.duck.returns[winner] + 1e-7));
    }
    expect(eliminated).toBe(280);
    expect(winners.size).toBeGreaterThan(2);
  });

  it('Crystal Ball only works at the Duck Race table', () => {
    const r = casino(1, ['duck', 'slots', 'mines', 'tower', 'hilo', 'plinko']);
    r.give(0, 'crystal');
    no(r.act(0, 'item', { i: 0 }));
    r.goto(0, 1);
    no(r.act(0, 'item', { i: 0 }));
    expect(r.player(0).items).toHaveLength(1);
    r.goto(0, 0);
    yes(r.act(0, 'item', { i: 0 }));
  });

  it('Mine Detector reveals a real mine of YOUR current game (many runs)', () => {
    for (let k = 0; k < 40; k++) {
      const r = casino(2, SOLO_SIX);
      const i = r.idx('mines');
      r.goto(0, i); r.goto(1, i);
      r.give(0, 'detector');
      no(r.act(0, 'item', { i: 0 })); // no game yet
      expect(r.player(0).items).toHaveLength(1);
      const m = [3, 5, 10][k % 3];
      yes(r.game(0, 'start', { amt: 10, mines: m }));
      yes(r.game(1, 'start', { amt: 10, mines: 3 }));
      const truth: number[] = r.station(i).ses.get(0).mines.slice();
      expect(truth).toHaveLength(m);
      yes(r.act(0, 'item', { i: 0 }));
      expect(r.player(0).items).toEqual([]);
      const view = r.pub(i).ses[0];
      expect(view.det).toHaveLength(1);
      expect(truth).toContain(view.det[0]);
      expect(view.mines).toBeUndefined(); // the other mines stay hidden
      expect(r.pub(i).ses[1].det).toEqual([]); // the neighbour learns nothing about their own board
      no(r.game(0, 'pick', { i: view.det[0] })); // a known mine cannot be stepped on
      expect(r.pub(i).ses[0].over).toBeNull();
      // a second detector marks a different mine
      r.give(0, 'detector');
      yes(r.act(0, 'item', { i: 0 }));
      const det: number[] = r.pub(i).ses[0].det;
      expect(new Set(det).size).toBe(2);
      for (const d of det) expect(truth).toContain(d);
    }
  });

  it('Mine Detector cannot be used away from the Mines table and is kept when refused', () => {
    const r = casino(1, SOLO_SIX);
    r.give(0, 'detector');
    no(r.act(0, 'item', { i: 0 }));
    r.goto(0, r.idx('slots'));
    no(r.act(0, 'item', { i: 0 }));
    expect(r.player(0).items).toHaveLength(1);
  });
});

// =====================================================================================
describe('save and resume', () => {
  it('saves at the end of every paid day and clears the save when the run ends', () => {
    const r = casino(2, SOLO_SIX);
    r.give(1, 'sock', true); r.give(1, 'coffee');
    slotsWin(r, 1, 100);
    expect(r.saves).toEqual([]);
    r.skipTo('payment');
    expect(r.saves).toEqual([]);
    r.skipTo('shop');
    expect(r.saves).toHaveLength(1);
    const s = r.saves[0]!;
    expect(s.v).toBe(1);
    expect(s.day).toBe(2);
    expect(s.bank).toBe(r.bank);
    expect(s.tickets).toBe(r.core.tickets);
    expect(s.loanUsed).toBe(false);
    expect(s.games).toEqual(r.core.games);
    expect(s.players[r.pid(1)].items).toEqual([{ id: 'coffee', armed: false }]);
    expect(JSON.parse(JSON.stringify(s))).toEqual(s); // plain JSON, fit for localStorage
    r.skipTo('casino');
    r.core.bank = 1;
    r.skipTo('end');
    expect(r.saves).toHaveLength(2);
    expect(r.saves[1]).toBeNull();
  });

  it('a new host engine resumes at the saved day with the saved bank, tickets, games, items and loan state', () => {
    const a = casino(2, SOLO_SIX);
    a.core.bank = 9;
    a.advance(100);
    yes(a.act(0, 'loan'));
    const extra = a.core.nextExtra;
    expect(extra).toBeGreaterThan(0);
    a.core.bank = 5000;
    a.give(1, 'insurance', true);
    slotsWin(a, 0, 10);
    a.skipTo('shop');
    const save = a.saves[0]!;
    expect(save.nextExtra).toBe(extra);
    expect(save.loanUsed).toBe(true);

    const b = new Rig({ resume: JSON.parse(JSON.stringify(save)), code: 'NEW22' });
    expect(b.core.resume).toEqual({ day: 2, bank: save.bank });
    b.hello(LOCAL, a.pid(0), 'P0'); b.conns.push(LOCAL);
    b.hello('c1', a.pid(1), 'P1'); b.conns.push('c1');
    b.hello('c2', b.pid(7), 'Newbie'); b.conns.push('c2');
    expect(b.core.phase).toBe('lobby');
    expect(b.player(1).items).toEqual([{ id: 'insurance', armed: true }]);
    expect(b.player(2).items).toEqual([]);
    no(b.act(1, 'start'));
    yes(b.act(0, 'start'));
    expect(b.core.resume).toBeNull();
    expect(b.core.phase).toBe('briefing');
    expect(b.core.day).toBe(2);
    expect(b.core.floor).toBe(0);
    expect(b.bank).toBe(save.bank);
    expect(b.core.tickets).toBe(save.tickets);
    expect(b.core.games).toEqual(save.games); // same floor: same six games
    expect(b.core.quota).toBe(CFG.quotas[1] + extra);
    expect(b.player(1).items).toEqual([{ id: 'insurance', armed: true }]);
    b.skipTo('casino');
    b.core.bank = 3;
    b.advance(100);
    expect(b.core.loan).toBe('used'); // the one loan of the run stays used
    no(b.act(0, 'loan'));
    // the resumed run keeps counting stats for the end screen
    b.core.bank = 100_000;
    slotsWin(b, 0, 10);
    b.skipTo('shop');
    expect(b.saves[0]).toMatchObject({ day: 3, tickets: save.tickets + 3 + 1 });
  });

  it('a save taken on the last day of a floor resumes on the next floor with fresh games and the higher minimum', () => {
    const a = casino(1, SOLO_SIX);
    a.core.bank = 1_000_000;
    endDay(a); endDay(a);
    expect(a.core.day).toBe(3);
    a.skipTo('shop');
    const save = a.saves[2]!;
    expect(save.day).toBe(4);
    const b = new Rig({ resume: save });
    b.hello(LOCAL, a.pid(0), 'P0'); b.conns.push(LOCAL);
    b.forceGames(SHARED_SIX);
    yes(b.act(0, 'start'));
    expect(b.core.day).toBe(4);
    expect(b.core.floor).toBe(1);
    expect(b.core.games).toEqual(SHARED_SIX);
    b.skipTo('casino');
    expect(b.core.minBet).toBe(25);
  });

  it('a corrupt or foreign save is ignored instead of crashing the lobby', () => {
    const good = { v: 1, savedAt: 1, day: 2, bank: 700, tickets: 3, loanUsed: false, nextExtra: 0, games: SOLO_SIX, team: {}, players: {} };
    const BAD: any[] = [
      {}, { v: 2, day: 5, bank: 1e9 }, 'nope', 42, [], { v: 1 }, { ...good, day: 0 }, { ...good, day: 13 }, { ...good, day: 2.5 }, { ...good, day: '2' },
      { ...good, bank: -5 }, { ...good, bank: 'lots' }, { ...good, bank: 1.5 }, { ...good, bank: null }, { ...good, tickets: -1 }, { ...good, tickets: NaN },
      { ...good, nextExtra: -100 }, { ...good, nextExtra: 'x' }, { ...good, players: null }, { ...good, players: 'x' }, { ...good, players: undefined },
    ];
    for (const bad of BAD) {
      const r = new Rig({ resume: bad });
      r.connect(2);
      expect(r.core.resume, JSON.stringify(bad)).toBeNull();
      yes(r.act(0, 'start'));
      expect(r.core.day).toBe(1);
      expect(r.bank).toBe(1000);
      expect(r.core.quota).toBe(CFG.quotas[0]);
    }
    // the well-formed one is accepted, even with odd per-player data
    const ok = new Rig({ resume: { ...good, players: { [new Rig().pid(0)]: { name: 'x', items: 'junk', stats: null } } } as any });
    ok.hello(LOCAL, new Rig().pid(0), 'Host'); ok.conns.push(LOCAL);
    expect(ok.core.resume).toEqual({ day: 2, bank: 700 });
    yes(ok.act(0, 'start'));
    expect([ok.core.day, ok.bank, ok.core.tickets]).toEqual([2, 700, 3]);
    expect(ok.player(0).items).toEqual([]);
    ok.skipTo('casino');
    slotsWin(ok, 0, 10);
    expect(ok.bank).toBe(740);
  });
});

// =====================================================================================
describe('hidden information never leaves the host early', () => {
  /** Every message to every connection since `mark`, checked view by view. */
  const scan = (r: Rig, mark: number, extra?: (d: any, conn: string) => void): void => {
    for (let n = mark; n < r.log.length; n++) {
      const m = JSON.parse(r.log[n].json);
      for (const d of stationViews([m])) {
        expect(leaksIn(d)).toEqual([]);
        if (extra) extra(d, r.log[n].conn);
      }
    }
  };

  it('mines: positions are in no message until the game is over', () => {
    const r = casino(8, SOLO_SIX);
    const i = r.idx('mines');
    for (let s = 0; s < 8; s++) r.goto(s, i);
    const mark = r.mark();
    yes(r.game(3, 'start', { amt: 10, mines: 5 }));
    const truth: number[] = r.station(i).ses.get(3).mines.slice();
    expect(truth).toHaveLength(5);
    const safe = Array.from({ length: 25 }, (_, k) => k).filter((k) => !truth.includes(k));
    yes(r.game(3, 'pick', { i: safe[0] }));
    r.advance(6000); // includes a periodic full snapshot
    yes(r.game(3, 'pick', { i: safe[1] }));
    r.give(3, 'detector');
    yes(r.act(3, 'item', { i: 0 }));
    const live = r.mark();
    let views = 0;
    scan(r, mark, (d) => {
      if (d.g !== 'mines' || !d.ses[3]) return;
      views++;
      expect(d.ses[3].mines).toBeUndefined();
      expect('mines' in d.ses[3]).toBe(false);
    });
    expect(views).toBeGreaterThan(8 * 4);
    expect(r.msgs('c5', mark).some((m) => m.t === 'snap')).toBe(true);
    // not even as a substring anywhere (events, players, core...)
    for (let n = mark; n < live; n++) expect(r.log[n].json.includes('"mines":[')).toBe(false);
    yes(r.game(3, 'pick', { i: truth.find((t) => !r.pub(i).ses[3].det.includes(t)) }));
    const over = r.msgs('c7', live).filter((m) => m.t === 'part' && m.st).pop().st.find((s: any) => s.i === i).d.ses[3];
    expect(over.over).toMatchObject({ paid: 0 });
    expect(over.mines).toEqual(truth); // revealed to everyone once it is over
  });

  it('cursed tower: trap positions are in no message until the climb is over', () => {
    const r = casino(4, SOLO_SIX);
    const i = r.idx('tower');
    for (let s = 0; s < 4; s++) r.goto(s, i);
    const mark = r.mark();
    yes(r.game(2, 'start', { amt: 10, diff: 'medium' }));
    const traps: number[] = r.station(i).ses.get(2).traps.slice();
    expect(traps).toHaveLength(8);
    for (let row = 0; row < 3; row++) yes(r.game(2, 'pick', { i: (traps[row] + 1) % 3 }));
    r.advance(6000);
    const live = r.mark();
    scan(r, mark);
    for (let n = mark; n < live; n++) expect(r.log[n].json.includes('"traps"')).toBe(false);
    yes(r.game(2, 'cash'));
    expect(r.pub(i).ses[2].traps).toEqual(traps);
  });

  it('crash: neither the point nor the explosion time is in any message before it explodes', () => {
    const r = casino(4, ['crash', 'slots', 'mines', 'tower', 'hilo', 'plinko']);
    for (let s = 0; s < 4; s++) r.goto(s, 0);
    const mark = r.mark();
    r.rng.pushFloat(uForCrash(3.37));
    yes(r.game(0, 'bet', { amt: 10 }));
    yes(r.game(1, 'bet', { amt: 10, auto: 1.5 }));
    for (let s = 0; s < 4; s++) r.game(s, 'confirm');
    expect(r.pub(0).ph).toBe('run');
    const point: number = r.station(0).point;
    expect(point).toBe(3.37);
    const t0 = r.pub(0).t0;
    const boom = t0 + L.crashMsFor(point);
    r.advance(6000);
    yes(r.game(0, 'cash'));
    r.advance(2000);
    expect(r.pub(0).ph).toBe('run');
    const live = r.mark();
    let runViews = 0;
    scan(r, mark, (d) => {
      if (d.g !== 'crash') return;
      expect(d.point).toBe(0);
      if (d.ph === 'run') {
        runViews++;
        expect(Math.abs(d.end - boom)).toBeGreaterThan(1000);
        expect(JSON.stringify(d).includes('3.37')).toBe(false);
      }
    });
    expect(runViews).toBeGreaterThan(8);
    for (let n = mark; n < live; n++) {
      expect(r.log[n].json.includes('3.37')).toBe(false);
      expect(r.log[n].json.includes(String(Math.round(boom)))).toBe(false);
    }
    r.advance(3000);
    expect(r.pub(0).ph).toBe('res');
    expect(r.pub(0).point).toBe(3.37);
    // after the hold the table is clean again
    r.advance(CFG.time.resultHold * 1000 + 100);
    expect(r.pub(0)).toMatchObject({ ph: 'idle', point: 0, bets: [] });
  });

  it('blackjack: only the dealer up-card is sent while hands are being played', () => {
    const r = casino(3, ['blackjack', 'slots', 'mines', 'tower', 'hilo', 'plinko']);
    for (let s = 0; s < 3; s++) r.goto(s, 0);
    const mark = r.mark();
    yes(r.game(0, 'bet', { amt: 10 }));
    yes(r.game(1, 'bet', { amt: 10 }));
    // P0: 5,6  P1: 10,9  dealer: 9 up, King in the hole
    r.rng.push(...shoeScript(CFG.blackjack.decks, [5, 10, 9, 6, 9, 13, 2]));
    for (let s = 0; s < 3; s++) r.game(s, 'confirm');
    expect(r.pub(0).ph).toBe('run');
    const dealer: number[] = r.station(0).dealer.slice();
    expect(dealer).toHaveLength(2);
    expect(dealer.map((c) => (c % 13) + 1)).toEqual([9, 13]);
    yes(r.game(0, 'hit'));
    r.advance(6000);
    const live = r.mark();
    let runViews = 0;
    scan(r, mark, (d) => {
      if (d.g !== 'blackjack') return;
      if (d.ph === 'run') { runViews++; expect(d.dealer).toEqual([dealer[0]]); expect(d.hole).toBe(true); }
      else expect(d.dealer).toEqual([]);
    });
    expect(runViews).toBeGreaterThan(6);
    for (let n = mark; n < live; n++) expect(r.log[n].json.includes('shoe')).toBe(false); // the shoe is never serialised
    yes(r.game(0, 'stand'));
    yes(r.game(1, 'stand'));
    expect(r.pub(0).ph).toBe('res');
    expect(r.pub(0).dealer).toEqual(dealer);
  });

  it('duck race: the pre-picked winner is unknown to clients while bets are open, even after a Crystal Ball', () => {
    const r = casino(3, ['duck', 'slots', 'mines', 'tower', 'hilo', 'plinko'], 4);
    for (let s = 0; s < 3; s++) r.goto(s, 0);
    expect(r.station(0).winner).toBe(4);
    const mark = r.mark();
    yes(r.game(0, 'bet', { key: 1, amt: 10 }));
    r.give(1, 'crystal');
    r.rng.push(0); // the ball names the first loser: duck 0
    yes(r.act(1, 'item', { i: 0 }));
    expect(r.pub(0).out).toEqual([0]);
    r.advance(6000);
    expect(r.pub(0).ph).toBe('bet');
    scan(r, mark, (d) => {
      if (d.g !== 'duck') return;
      expect(d.res).toBeNull();
      expect(d.seed).toBe(0);
      expect(d.out).not.toContain(4);
    });
    for (let n = mark; n < r.log.length; n++) expect(r.log[n].json.includes('winner')).toBe(false);
    r.advance(4100 + CFG.duck.raceSeconds * 1000);
    expect(r.pub(0).ph).toBe('res');
    expect(r.pub(0).res).toBe(4);
  });

  it('roulette / wheel / baccarat / keno: no result before the bets are closed', () => {
    const r = casino(2, ['roulette', 'wheel', 'baccarat', 'keno', 'slots', 'mines']);
    const mark = r.mark();
    r.goto(0, 0); yes(r.game(0, 'bet', { key: 'red', amt: 10 }));
    r.goto(0, 1); yes(r.game(0, 'bet', { key: 0, amt: 10 }));
    r.goto(0, 2); yes(r.game(0, 'bet', { key: 'P', amt: 10 }));
    r.goto(0, 3); yes(r.game(0, 'bet', { quick: true, amt: 10 }));
    r.advance(9000);
    for (let i = 0; i < 4; i++) { expect(r.pub(i).ph).toBe('bet'); expect(r.pub(i).res).toBeNull(); expect(r.station(i).res).toBeNull(); }
    scan(r, mark);
    r.advance(1100);
    for (let i = 0; i < 4; i++) { expect(r.pub(i).ph).toBe('run'); expect(r.pub(i).res).not.toBeNull(); }
    // once a round runs, nobody can add, change or remove a bet any more
    for (let i = 0; i < 4; i++) {
      r.goto(1, i);
      no(r.game(1, 'bet', { key: i === 0 ? 'red' : i === 2 ? 'P' : 0, quick: true, amt: 10 }));
      r.goto(0, i);
      no(r.game(0, 'clear'));
    }
    expect(r.stakes).toBe(40);
  });
});

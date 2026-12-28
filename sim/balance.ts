// Balance simulator. Simulated teams of 1, 4 and 8 players with cautious,
// average and reckless strategies play whole runs using the REAL game maths
// (src/shared/logic.ts) and the real bank rules (min/max bet, quota, loan,
// Tickets, shop, items). It reports how often each team completes all 12 days.
//
//   npm run balance                      -> current CFG.quotas
//   npm run balance -- --runs=20000
//   npm run balance -- --q=150,200,...   -> try another quota table
//   npm run balance -- --initial         -> the quotas from the design brief
//   npm run balance -- --tickets=3,1     -> perDay,firstWin
//
// This is a model of human behaviour, not a proof: see BALANCE.md for the
// assumptions behind each strategy.

import { CFG, GAME_INFO, ITEM_IDS, ITEM_INFO, TOTAL_DAYS, type GameId, type ItemId } from '../src/config';
import * as L from '../src/shared/logic';
import { cryptoRng, shuffle, type Rng } from '../src/shared/rng';

export interface Strategy {
  name: string;
  /** Variant of each game this style prefers: 0 safe, 1 medium, 2 long shot. */
  style: 0 | 1 | 2;
  /** Fraction of the bank staked on a normal bet. */
  stake: number;
  /** Chance that a player bets when it is their turn. */
  activity: number;
  /** The team stops betting once bank >= today's quota + reserve * tomorrow's quota. */
  reserve: number;
  /** Shop priority. Items not listed are never bought. */
  buy: ItemId[];
}
export const STRATEGIES: Strategy[] = [
  { name: 'cautious', style: 0, stake: 0.04, activity: 0.5, reserve: 0.5, buy: ['bribe', 'insurance', 'second', 'coffee', 'sock'] },
  { name: 'average', style: 1, stake: 0.1, activity: 0.7, reserve: 1, buy: ['bribe', 'insurance', 'sock', 'second', 'coffee', 'crystal', 'detector', 'megaphone'] },
  { name: 'reckless', style: 2, stake: 0.3, activity: 0.9, reserve: 3, buy: ['allin', 'sock', 'megaphone', 'bribe', 'crystal', 'detector', 'insurance', 'brake'] },
];
/** Betting turns per player per 5-minute day (one bet every ~7.5 s). */
const ROUNDS = 40;

interface PlayCtx { crystal: boolean; detector: boolean }
/** One bet. Returns the return multiplier (total paid back / stake). */
export function playGame(g: GameId, style: 0 | 1 | 2, rng: Rng, ctx: PlayCtx = { crystal: false, detector: false }): number {
  switch (g) {
    case 'blackjack': {
      const shoe = new L.Shoe(CFG.blackjack.decks, rng);
      const p = [shoe.draw(), shoe.draw()];
      const d = [shoe.draw(), shoe.draw()];
      if (!L.bjIsNatural(d, false) && !L.bjIsNatural(p, false)) {
        const up = L.bjCardValue(d[0]) === 1 ? 11 : L.bjCardValue(d[0]);
        for (;;) {
          const v = L.bjValue(p);
          const standAt = up >= 7 ? 17 : 12;
          if (v.total >= (v.soft ? 18 : standAt)) break;
          p.push(shoe.draw());
        }
      }
      const dealer = L.bjValue(p).total <= 21 && !L.bjIsNatural(p, false) ? L.bjDealerPlay(d, () => shoe.draw()) : d;
      return L.bjSettle(p, false, dealer);
    }
    case 'roulette': return L.rouletteMult(['red', 'd1', 'n17'][style], L.rouletteSpin(rng));
    case 'slots': return L.slotsMult(L.slotsSpin(rng));
    case 'crash': { const t = [1.5, 2, 5][style]; return L.crashPoint(rng.float()) >= t ? t : 0; }
    case 'plinko': return L.plinkoMult(style === 2 ? 'high' : 'low', L.plinkoSlot(L.plinkoPath(rng)));
    case 'duck': {
      const win = L.duckWinner(rng);
      let pick = [0, 2, 5][style];
      if (ctx.crystal) {
        const losers = [0, 1, 2, 3, 4, 5].filter((x) => x !== win);
        const out = losers[rng.int(losers.length)];
        if (out === pick) pick = pick === 0 ? 1 : 0; // the eliminated duck was ours: switch to a favourite
      }
      return L.duckMult(pick, win);
    }
    case 'baccarat': {
      const shoe = new L.Shoe(CFG.baccarat.decks, rng);
      return L.baccMult((['B', 'P', 'T'] as const)[style], L.baccDeal(() => shoe.draw()).win);
    }
    case 'keno': return L.kenoMult(L.kenoMatches(L.kenoQuickPick(rng), L.kenoDraw(rng)));
    case 'mines': {
      const [m, k] = [[3, 2], [3, 4], [10, 3]][style];
      // A Mine Detector marks one mine: the player then picks among 24 tiles hiding m-1 mines.
      const tiles = ctx.detector ? 24 : 25;
      const mines = ctx.detector ? m - 1 : m;
      for (let i = 0; i < k; i++) if (rng.int(tiles - i) < mines) return 0;
      return L.minesMult(k, m);
    }
    case 'tower': {
      const [n, k] = [[4, 2], [3, 3], [2, 4]][style];
      for (let i = 0; i < k; i++) if (rng.int(n) === 0) return 0;
      return L.towerMult(k, n);
    }
    case 'wheel': return L.wheelMult([0, 1, 4][style], L.wheelSpin(rng));
    case 'hilo': {
      const steps = [1, 3, 6][style];
      let card = L.hiloRank(rng);
      let mult = 1;
      for (let i = 0; i < steps; i++) {
        const opt = L.hiloOptions(card).reduce((a, b) => (b.p > a.p ? b : a));
        const next = L.hiloRank(rng);
        if (!L.hiloWins(opt.o, card, next)) return 0;
        mult *= L.hiloStep(card, opt.o);
        card = next;
      }
      return mult;
    }
  }
}

export interface RunResult { ok: boolean; day: number; bank: number }
export interface SimOpts { quotas: number[]; ticketsPerDay: number; ticketsFirstWin: number }

export function simulateRun(size: number, s: Strategy, rng: Rng, o: SimOpts): RunResult {
  let bank = CFG.startBank;
  let tickets = 0;
  let loanUsed = false;
  let extra = 0;
  let games: GameId[] = [];
  const items: ItemId[][] = Array.from({ length: size }, () => []);
  const take = (p: number, id: ItemId): boolean => {
    const i = items[p].indexOf(id);
    if (i < 0) return false;
    items[p].splice(i, 1);
    return true;
  };
  const order = Array.from({ length: size }, (_, i) => i);

  for (let day = 1; day <= TOTAL_DAYS; day++) {
    if ((day - 1) % CFG.daysPerFloor === 0) games = L.pickFloorGames(rng);
    const min = L.minBetForDay(day);
    let quota = o.quotas[day - 1] + extra;
    extra = 0;
    const tomorrow = day < TOTAL_DAYS ? o.quotas[day] : 0;
    const won = new Set<GameId>();
    let rounds = ROUNDS;
    for (let p = 0; p < size; p++) {
      if (take(p, 'bribe')) { quota -= Math.floor(quota * CFG.item.bribeCut); break; }
    }
    for (let p = 0; p < size; p++) {
      if (take(p, 'coffee')) { rounds += Math.round((ROUNDS * CFG.item.coffeeSeconds) / CFG.time.casino); break; }
    }
    for (let p = 0; p < size; p++) { take(p, 'megaphone'); take(p, 'brake'); } // fun, no money effect in this model

    for (let r = 0; r < rounds; r++) {
      shuffle(order, rng);
      for (const p of order) {
        if (bank < min) {
          if (loanUsed) continue;
          const loan = L.loanAmount(quota);
          loanUsed = true;
          bank += loan.receive;
          if (day >= TOTAL_DAYS) quota += loan.owe; else extra += loan.owe;
          if (bank < min) continue;
        }
        const desperate = bank < quota && r >= rounds * 0.75;
        const goal = quota + s.reserve * tomorrow;
        if (!desperate) {
          if (bank >= goal) continue;
          if (rng.float() > s.activity) continue;
        }
        const g = games[rng.int(games.length)];
        let max = L.maxBetFor(bank, min);
        let style = s.style;
        let stake: number;
        if (desperate) {
          // Everybody agrees on one big swing: the smallest bet that could close the gap.
          stake = Math.min(max, bank, Math.max(min, quota - bank));
          if (bank + stake < quota) style = bank + stake * 3 >= quota ? 1 : 2;
          else style = 0;
          if (bank + stake < quota && take(p, 'allin')) { max = bank; stake = bank; }
        } else {
          stake = Math.floor(bank * s.stake);
          if (s.style === 2 && take(p, 'allin')) { max = bank; stake = bank; } // the reckless friend
        }
        stake = Math.max(min, Math.min(stake, max, bank));
        const ctx: PlayCtx = { crystal: g === 'duck' && take(p, 'crystal'), detector: g === 'mines' && take(p, 'detector') };
        bank -= stake;
        let paid = L.payout(stake, playGame(g, style, rng, ctx));
        if (paid > stake) {
          if (take(p, 'sock')) paid += Math.floor((paid - stake) * CFG.item.sockBonus);
          if (!won.has(g)) { won.add(g); tickets += o.ticketsFirstWin; }
        } else if (paid < stake) {
          const loss = stake - paid;
          if (take(p, 'insurance')) paid += Math.floor(loss * CFG.item.insuranceRefund);
          else if (take(p, 'second')) paid += Math.min(loss, Math.floor(quota * CFG.item.secondCapOfQuota));
        }
        bank += paid;
      }
    }
    if (bank < quota) return { ok: false, day, bank };
    bank -= quota;
    tickets += o.ticketsPerDay;
    if (day < TOTAL_DAYS) {
      const shop: (ItemId | null)[] = shuffle(ITEM_IDS.slice(), rng).slice(0, CFG.shop.slots);
      for (const want of s.buy) {
        const i = shop.indexOf(want);
        if (i < 0 || tickets < ITEM_INFO[want].cost) continue;
        const p = items.findIndex((it) => it.length < CFG.shop.maxCarry);
        if (p < 0) break;
        items[p].push(want);
        tickets -= ITEM_INFO[want].cost;
        shop[i] = null;
      }
    }
  }
  return { ok: true, day: TOTAL_DAYS, bank };
}

export function completionRate(size: number, s: Strategy, runs: number, o: SimOpts, rng: Rng = cryptoRng()): { rate: number; avgDay: number } {
  let ok = 0;
  let days = 0;
  for (let i = 0; i < runs; i++) {
    const r = simulateRun(size, s, rng, o);
    if (r.ok) ok++;
    days += r.ok ? TOTAL_DAYS : r.day - 1;
  }
  return { rate: ok / runs, avgDay: days / runs };
}

function main(): void {
  const arg = (k: string): string | undefined => process.argv.find((a) => a.startsWith('--' + k + '='))?.split('=')[1];
  const runs = Number(arg('runs') || 5000);
  const quotas = arg('q') ? (arg('q') as string).split(',').map(Number) : process.argv.includes('--initial') ? CFG.initialQuotas : CFG.quotas;
  const t = (arg('tickets') || `${CFG.tickets.perDay},${CFG.tickets.firstWin}`).split(',').map(Number);
  const o: SimOpts = { quotas, ticketsPerDay: t[0], ticketsFirstWin: t[1] };
  if (quotas.length !== TOTAL_DAYS || quotas.some((q) => !Number.isFinite(q))) throw new Error('need 12 quotas');
  console.log(`Quotas: ${quotas.join(', ')}  (sum ${quotas.reduce((a, b) => a + b, 0)})`);
  console.log(`Tickets: ${o.ticketsPerDay}/day + ${o.ticketsFirstWin}/first win · ${runs} runs per cell · games known: ${Object.keys(GAME_INFO).length}`);
  console.log('team      | ' + STRATEGIES.map((s) => s.name.padEnd(22)).join('| '));
  let avgSum = 0;
  for (const size of [1, 4, 8]) {
    const cells = STRATEGIES.map((s) => {
      const r = completionRate(size, s, runs, o);
      if (s.name === 'average') avgSum += r.rate;
      return `${(r.rate * 100).toFixed(1).padStart(5)}%  (avg day ${r.avgDay.toFixed(1).padStart(4)})`.padEnd(22);
    });
    console.log(`${String(size).padStart(2)} player${size > 1 ? 's' : ' '} | ${cells.join('| ')}`);
  }
  console.log(`Average-strategy completion, mean of the three team sizes: ${((avgSum / 3) * 100).toFixed(1)}%  (target 20-30%)`);
}
if (process.argv[1] && /balance\.ts$/.test(process.argv[1])) main();

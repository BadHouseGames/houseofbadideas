// Test harness for the host engine: a fake HostIO with a manual clock, captured
// per-connection outboxes, and a scripted Rng that can force any game outcome.
import { CFG, GAME_IDS, GAME_INFO, type GameId, type ItemId } from '../src/config';
import { HostEngine } from '../src/host/engine';
import { cryptoRng, type Rng } from '../src/shared/rng';
import { STATION_POS, type Core, type SavedRun } from '../src/shared/protocol';

// ------------------------------------------------------------------ scripted rng
/** Returns queued values first (ints and floats are separate queues), then real crypto randomness. */
export class ScriptRng implements Rng {
  ints: number[] = [];
  floats: number[] = [];
  private base = cryptoRng();
  int(n: number): number {
    if (this.ints.length) {
      const v = this.ints.shift() as number;
      if (!Number.isInteger(v) || v < 0 || v >= n) throw new Error(`ScriptRng: scripted ${v} is not valid for int(${n})`);
      return v;
    }
    return this.base.int(n);
  }
  float(): number {
    if (this.floats.length) return this.floats.shift() as number;
    return this.base.float();
  }
  push(...v: number[]): this { this.ints.push(...v); return this; }
  pushFloat(...v: number[]): this { this.floats.push(...v); return this; }
  clear(): void { this.ints = []; this.floats = []; }
}

/**
 * The rng.int() values that make the in-place Fisher-Yates `shuffle(a)` of
 * `start` end with `target` (a full permutation of start).
 */
export function shuffleScript<T>(start: T[], target: T[]): number[] {
  const a = start.slice();
  const out: number[] = [];
  for (let i = a.length - 1; i > 0; i--) {
    const j = a.indexOf(target[i]);
    if (j < 0 || j > i) throw new Error('shuffleScript: target is not a permutation');
    out.push(j);
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return out;
}
/** Full permutation of `all` that starts with `first`. */
export function permStartingWith<T>(all: T[], first: T[]): T[] {
  return [...first, ...all.filter((x) => !first.includes(x))];
}
/** Script for pickFloorGames: the floor gets exactly `games` (6 ids, in station order). */
export function gamesScript(games: GameId[]): number[] {
  if (games.length !== CFG.gamesPerFloor || new Set(games).size !== games.length) throw new Error('need 6 different games');
  if (!games.some((g) => GAME_INFO[g].shared) || !games.some((g) => !GAME_INFO[g].shared)) throw new Error('a floor needs a shared and a solo game');
  return shuffleScript(GAME_IDS, permStartingWith(GAME_IDS, games));
}
/** Script for minesPlace(m): mines land exactly on `mines`. */
export function minesScript(mines: number[]): number[] {
  const all = Array.from({ length: CFG.mines.size }, (_, i) => i);
  return shuffleScript(all, permStartingWith(all, mines));
}
/** Script for kenoQuickPick: the ticket is exactly `picks`. */
export function kenoQuickScript(picks: number[]): number[] {
  const all = Array.from({ length: CFG.keno.numbers }, (_, i) => i + 1);
  return shuffleScript(all, permStartingWith(all, picks));
}
/** Script for kenoDraw: the 10 drawn numbers are exactly `draw` (in that order). */
export function kenoDrawScript(draw: number[]): number[] {
  const K = CFG.keno;
  const a = Array.from({ length: K.numbers }, (_, i) => i + 1);
  const out: number[] = [];
  for (let i = 0; i < K.draws; i++) {
    const j = a.indexOf(draw[i]);
    if (j < i) throw new Error('kenoDrawScript: duplicate');
    out.push(j - i);
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return out;
}
/** Card with rank 1 (Ace) .. 13 (King). */
export const card = (rank: number, suit = 0): number => suit * 13 + (rank - 1);
/** Script for a fresh Shoe(decks): the draws return cards with exactly these ranks, in order. */
export function shoeScript(decks: number, ranks: number[]): number[] {
  const cards: number[] = [];
  for (let d = 0; d < decks; d++) for (let c = 0; c < 52; c++) cards.push(c);
  const out: number[] = [];
  let pos = 0;
  for (const r of ranks) {
    let j = -1;
    for (let k = pos; k < cards.length; k++) if ((cards[k] % 13) + 1 === r) { j = k; break; }
    if (j < 0) throw new Error('shoeScript: no such card left');
    out.push(j - pos);
    const t = cards[pos]; cards[pos] = cards[j]; cards[j] = t;
    pos++;
  }
  return out;
}
/** A uniform u for which the crash point is exactly x (x has 2 decimals, 1.00 .. cap). */
export function uForCrash(x: number): number {
  if (x <= 1) return 0;
  return 1 - (100 * CFG.crash.houseFactor) / (100 * x + 0.5);
}
/** First reel-strip index of a slot symbol (0 cherry .. 5 skull). */
export function slotStrip(sym: number): number {
  let i = 0;
  for (let s = 0; s < sym; s++) i += CFG.slots.weights[s];
  return i;
}
/** A roll (rng.int(100)) that makes duck d the winner. */
export function duckRoll(d: number): number {
  let x = 0;
  for (let i = 0; i < d; i++) x += CFG.duck.chance[i];
  return x;
}

// ------------------------------------------------------------------ rig
export interface Ack { t: 'ack'; id: string; ok: boolean; err?: string }
export const LOCAL = 'local';
const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
let rigSeq = 0;

export class Rig {
  now = 1_000_000;
  /** ms added to the clock before every act()/raw() so the flood guard (120 msg/s) never triggers by accident. */
  step = 10;
  rng = new ScriptRng();
  /** Everything the host sent, serialised AT SEND TIME (the engine re-uses live objects). */
  log: { conn: string; json: string }[] = [];
  closed: string[] = [];
  saves: (SavedRun | null)[] = [];
  engine: HostEngine;
  conns: string[] = [];
  private actSeq = 0;
  private tag = (rigSeq++).toString(36);
  /** Optional filter: only log messages for these connections (keeps long fuzz runs small). */
  capture: ((conn: string) => boolean) | null = null;

  constructor(opts: { resume?: SavedRun | null; code?: string } = {}) {
    this.engine = new HostEngine({
      code: opts.code || 'TEST1',
      rng: this.rng,
      localConn: LOCAL,
      resume: opts.resume || null,
      io: {
        now: () => this.now,
        send: (conn, msg) => {
          if (this.capture && !this.capture(conn)) return;
          this.log.push({ conn, json: JSON.stringify(msg) });
        },
        close: (conn) => { this.closed.push(conn); },
        save: (run) => { this.saves.push(run === null ? null : JSON.parse(JSON.stringify(run))); },
      },
    });
  }

  get core(): Core { return this.engine.core; }
  get bank(): number { return this.engine.core.bank; }
  get stakes(): number { return this.engine.core.stakes; }
  player(slot: number): any { return this.engine.debug().players[slot]; }
  station(i: number): any { return this.engine.debug().stations[i]; }
  pub(i: number): any { return JSON.parse(JSON.stringify(this.engine.debug().stations[i].pub())); }

  /** A valid 20-character pid, stable per (rig, index). */
  pid(i: number): string {
    let s = 'p' + this.tag + 'x' + i + 'x';
    let k = i * 7 + 3;
    while (s.length < 20) { s += ALNUM[k % 36]; k = k * 5 + 1; }
    return s.slice(0, 20);
  }
  connName(i: number): string { return i === 0 ? LOCAL : 'c' + i; }
  hello(conn: string, pid: string, name = 'P', color = 0, animal = 0): void {
    this.engine.onConnect(conn);
    this.engine.onMessage(conn, { t: 'hello', v: 1, pid, name, color, animal });
  }
  /** Connect players 0..n-1; player 0 is the host (conn 'local'). */
  connect(n: number): this {
    for (let i = this.conns.length; i < n; i++) {
      const conn = this.connName(i);
      this.conns.push(conn);
      this.hello(conn, this.pid(i), 'P' + i, i % 8, i % 8);
    }
    return this;
  }
  /** Messages (parsed) sent to a connection, optionally only from log index `from`. */
  msgs(conn: string, from = 0): any[] {
    const out: any[] = [];
    for (let i = from; i < this.log.length; i++) if (this.log[i].conn === conn) out.push(JSON.parse(this.log[i].json));
    return out;
  }
  events(conn: string, k: string, from = 0): any[] {
    return this.msgs(conn, from).filter((m) => m.t === 'ev' && m.k === k);
  }
  mark(): number { return this.log.length; }
  newId(): string { return 'a' + this.tag + '-' + (this.actSeq++).toString().padStart(6, '0'); }

  raw(slot: number, msg: unknown): void {
    this.now += this.step;
    this.engine.onMessage(this.connName(slot), msg);
  }
  /** Send an act with a fresh id and return the host's ack (undefined if the host stayed silent). */
  act(slot: number, k: string, extra: Record<string, unknown> = {}, id = this.newId()): Ack | undefined {
    const from = this.log.length;
    const conn = this.connName(slot);
    this.raw(slot, { t: 'act', id, k, ...extra });
    for (let i = from; i < this.log.length; i++) {
      if (this.log[i].conn !== conn || this.log[i].json.indexOf('"ack"') < 0) continue;
      const m = JSON.parse(this.log[i].json);
      if (m.t === 'ack' && m.id === id) return m;
    }
    return undefined;
  }
  game(slot: number, a: string, extra: Record<string, unknown> = {}): Ack | undefined {
    return this.act(slot, 'game', { a, ...extra });
  }
  /** Walk to station i and sit down. */
  goto(slot: number, i: number): Ack | undefined {
    this.raw(slot, { t: 'pos', x: STATION_POS[i].x, y: STATION_POS[i].y });
    return this.act(slot, 'join', { i });
  }
  tick(): void { this.engine.tick(); }
  /** Advance the clock, ticking the engine every `every` ms. */
  advance(ms: number, every = 100): void {
    let left = ms;
    while (left > 0) {
      const d = Math.min(every, left);
      this.now += d;
      left -= d;
      this.engine.tick();
    }
  }
  /** Jump the clock straight to a timestamp and tick once. */
  jumpTo(t: number): void {
    if (t > this.now) this.now = t;
    this.engine.tick();
  }
  /** Force the 6 games of the NEXT floor that gets drawn. If 'duck' is included, `duck` is the first race's winner. */
  forceGames(games: GameId[], duck = 0): void {
    this.rng.push(...gamesScript(games));
    if (games.includes('duck')) this.rng.push(duckRoll(duck));
  }
  /** Host starts the run and the briefing passes: the casino is open. */
  start(games?: GameId[], duck = 0): this {
    if (!this.conns.length) this.connect(1);
    if (games) this.forceGames(games, duck);
    const a = this.act(0, 'start');
    if (!a || !a.ok) throw new Error('start failed: ' + JSON.stringify(a));
    this.advance(CFG.time.briefing * 1000);
    if (this.core.phase !== 'casino') throw new Error('expected casino, got ' + this.core.phase);
    return this;
  }
  /** Jump phase by phase until the engine is in `phase` (ticks once per jump). */
  skipTo(phase: Core['phase'], guard = 50): void {
    while (this.core.phase !== phase) {
      if (guard-- <= 0 || this.core.phase === 'end' || this.core.phase === 'lobby') throw new Error(`skipTo(${phase}) stuck in ${this.core.phase}`);
      this.jumpTo(Math.max(this.now + 100, this.core.phaseEnd));
    }
  }
  /** Push the end of the current phase 5 minutes into the future (for tests that play many rounds in one day). */
  keepOpen(): void { this.core.phaseEnd = this.now + CFG.time.casino * 1000; }
  give(slot: number, id: ItemId, armed = false): void { this.player(slot).items.push({ id, armed }); }
  /** Index of a game on the current floor (-1 if absent). */
  idx(g: GameId): number { return this.core.games.indexOf(g); }
}

export const SOLO_SIX: GameId[] = ['slots', 'plinko', 'mines', 'tower', 'hilo', 'roulette'];
// (every floor needs at least one shared and one solo game, or pickFloorGames draws again)
export const SHARED_SIX: GameId[] = ['blackjack', 'roulette', 'crash', 'duck', 'baccarat', 'slots'];
export const FLOOR_B: GameId[] = ['keno', 'wheel', 'plinko', 'mines', 'tower', 'hilo'];
export const OTHER_SIX: GameId[] = ['wheel', 'keno', 'mines', 'tower', 'hilo', 'slots'];

/** A casino that is open, with n players and exactly these games (station order). */
export function casino(n: number, games: GameId[], duck = 0): Rig {
  const r = new Rig();
  r.connect(n);
  r.start(games, duck);
  return r;
}

/**
 * Sum of all stakes that are still on a table, computed ONLY from the public
 * station views. Must always equal core.stakes.
 */
export function openStakes(rig: Rig): number {
  let sum = 0;
  const sts = rig.engine.debug().stations;
  for (const st of sts) {
    const d: any = st.pub();
    switch (d.g as GameId) {
      case 'roulette': case 'wheel': case 'duck': case 'baccarat': case 'keno':
        if (d.ph === 'bet' || d.ph === 'run') for (const b of d.bets) sum += b.a;
        break;
      case 'crash':
        if (d.ph === 'bet' || d.ph === 'run') for (const b of d.bets) if (!b.out) sum += b.a;
        break;
      case 'blackjack':
        if (d.ph === 'bet' || d.ph === 'run') for (const s of d.seats) for (const h of s.hands) sum += h.a;
        break;
      case 'slots':
        for (const k of Object.keys(d.ses)) if (!d.ses[k].done) sum += d.ses[k].a;
        break;
      case 'plinko':
        for (const b of d.balls) sum += b.a;
        break;
      case 'mines': case 'tower': case 'hilo':
        for (const k of Object.keys(d.ses)) if (!d.ses[k].over) sum += d.ses[k].a;
        break;
    }
  }
  return sum;
}

/**
 * Check one public station view for hidden information. Returns a list of
 * problems (empty = clean). Used on every station view in every message.
 */
export function leaksIn(d: any): string[] {
  const bad: string[] = [];
  if (!d || typeof d !== 'object') return bad;
  const keys = JSON.stringify(d);
  for (const k of ['"winner"', '"shoe"', '"hole":[', '"deck"']) if (keys.includes(k)) bad.push(`${d.g}: forbidden key ${k}`);
  switch (d.g as GameId) {
    case 'crash':
      if (d.ph !== 'res' && d.point !== 0) bad.push('crash: point visible before the explosion');
      if (d.ph === 'run' && d.end > d.t0) bad.push('crash: `end` reveals the explosion time (=> the crash point) during the flight');
      break;
    case 'blackjack':
      if (d.ph === 'run' && d.dealer.length !== 1) bad.push('blackjack: dealer shows ' + d.dealer.length + ' cards during play');
      if ((d.ph === 'idle' || d.ph === 'bet') && d.dealer.length !== 0) bad.push('blackjack: dealer cards before the deal');
      break;
    case 'mines':
      for (const k of Object.keys(d.ses)) if (!d.ses[k].over && d.ses[k].mines !== undefined) bad.push('mines: positions visible in a live game');
      break;
    case 'tower':
      for (const k of Object.keys(d.ses)) if (!d.ses[k].over && d.ses[k].traps !== undefined) bad.push('tower: traps visible in a live climb');
      break;
    case 'duck': case 'roulette': case 'wheel': case 'baccarat': case 'keno':
      if ((d.ph === 'idle' || d.ph === 'bet') && d.res !== null) bad.push(d.g + ': result visible before bets closed');
      break;
  }
  return bad;
}
/** Every station view inside a list of host messages. */
export function stationViews(msgs: any[]): any[] {
  const out: any[] = [];
  for (const m of msgs) {
    if (m.t === 'snap' && Array.isArray(m.stations)) out.push(...m.stations);
    if (m.t === 'part' && Array.isArray(m.st)) for (const s of m.st) out.push(s.d);
  }
  return out;
}
export function leaksInMsgs(msgs: any[]): string[] {
  const bad: string[] = [];
  for (const d of stationViews(msgs)) bad.push(...leaksIn(d));
  return bad;
}

// ------------------------------------------------------------------ run drivers
/** Bet on roulette number 7 and force the ball onto it (36x). Leaves the table idle again. */
export function rouletteWin(rig: Rig, slot = 0, amt?: number): number {
  const i = rig.idx('roulette');
  if (i < 0) throw new Error('no roulette on this floor');
  if (rig.player(slot).st !== i) rig.goto(slot, i);
  const stake = amt ?? rig.core.maxBet;
  const a = rig.game(slot, 'bet', { key: 'n7', amt: stake });
  if (!a || !a.ok) throw new Error('rouletteWin bet refused: ' + JSON.stringify(a));
  rig.rng.push(7);
  rig.game(slot, 'confirm');
  for (let n = 0; rig.station(i).ph === 'bet' && n < 110; n++) rig.advance(100); // somebody else at the table has not confirmed
  rig.advance(CFG.roulette.spinSeconds * 1000 + 100);
  rig.advance(CFG.time.resultHold * 1000 + 100);
  return stake;
}
/** Lose `amt` on the slot machine (cherry / lemon / bell pays nothing). */
export function slotsLose(rig: Rig, slot: number, amt: number): void {
  const i = rig.idx('slots');
  if (rig.player(slot).st !== i) rig.goto(slot, i);
  rig.rng.push(slotStrip(0), slotStrip(1), slotStrip(2));
  const a = rig.game(slot, 'spin', { amt });
  if (!a || !a.ok) throw new Error('slotsLose refused: ' + JSON.stringify(a));
  rig.advance(CFG.slots.spinSeconds * 1000 + 100);
}
/** Win on the slot machine with three of `sym` (0 cherry 5x, 1 lemon 10x, 2 bell 15x, 3 star 60x, 4 seven 400x). */
export function slotsWin(rig: Rig, slot: number, amt: number, sym = 0): void {
  const i = rig.idx('slots');
  if (rig.player(slot).st !== i) rig.goto(slot, i);
  const s = slotStrip(sym);
  rig.rng.push(s, s, s);
  const a = rig.game(slot, 'spin', { amt });
  if (!a || !a.ok) throw new Error('slotsWin refused: ' + JSON.stringify(a));
  rig.advance(CFG.slots.spinSeconds * 1000 + 100);
}
/**
 * From the open casino to the next phase that needs a decision: the next
 * day's casino, or 'vote', or 'end'. `games` are forced when a new floor opens.
 */
export function endDay(rig: Rig, games: GameId[] = SOLO_SIX): void {
  rig.skipTo('payment');
  rig.jumpTo(rig.core.phaseEnd);
  if (rig.core.phase !== 'shop') return; // vote or end
  if (rig.core.day % CFG.daysPerFloor === 0) rig.forceGames(games);
  rig.skipTo('briefing');
  rig.skipTo('casino');
}

/** bank == start - wagered + returned (+ external money in/out), over every player still in the room. */
export function ledger(rig: Rig): { wagered: number; returned: number } {
  let wagered = 0;
  let returned = 0;
  for (const p of rig.engine.debug().players) if (p) { wagered += (p as any).stats.wagered; returned += (p as any).stats.returned; }
  return { wagered, returned };
}

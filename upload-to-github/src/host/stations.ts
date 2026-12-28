// Host-side game stations. Each station owns its private state (including
// anything hidden) and exposes pub(): the view that is safe to send to guests.

import { CFG, type GameId } from '../config';
import type { Rng } from '../shared/rng';
import * as L from '../shared/logic';
import { isInt } from '../shared/protocol';

export interface Bet { id: number; slot: number; game: GameId; stake: number; open: boolean }
export interface PlayerRef { slot: number; name: string }

/** What a station may ask of the engine. The engine owns the bank. */
export interface Ctx {
  now(): number;
  rng: Rng;
  /** A new bet: validates phase, freeze, amount, min, max and balance, then deducts the stake at once. */
  bet(p: PlayerRef, amount: unknown, game: GameId): Bet | string;
  /** Extra stake inside a running round (blackjack double / split). Only the balance is checked. */
  sideBet(p: PlayerRef, amount: number, game: GameId): Bet | string;
  raise(bet: Bet, extra: number): string | null;
  /** Close a bet and pay floor(stake * mult) into the bank. A bet can be settled only once. */
  settle(bet: Bet, mult: number): number;
  /** Close a bet and give the stake back (no win, no loss, no items). */
  refund(bet: Bet): void;
  /** Connected players currently at station i. */
  members(i: number): PlayerRef[];
  dirty(i: number): void;
  fx(ev: Record<string, unknown>): void;
}

const S = (sec: number): number => sec * 1000;

export abstract class Station {
  hist: any[] = [];
  constructor(public i: number, public g: GameId, protected c: Ctx) {}
  abstract pub(): any;
  abstract action(p: PlayerRef, a: string, m: any): string | void;
  abstract active(): boolean;
  tick(_now: number): void {}
  /** The player walked away or disconnected: apply the safe default to anything unattended. */
  leave(_p: PlayerRef): void {}
  /** The casino closed: no new bets, start whatever is pending. */
  closing(): void {}
  /** The closing deadline passed: finish right now. */
  force(): void {}
  protected push(x: any): void {
    this.hist.unshift(x);
    if (this.hist.length > 10) this.hist.length = 10;
  }
  protected touch(): void { this.c.dirty(this.i); }
}

// ================================================================ shared rounds
export abstract class Shared extends Station {
  ph: 'idle' | 'bet' | 'run' | 'res' = 'idle';
  end = 0;
  t0 = 0;
  conf = new Set<number>();
  protected abstract hasBets(): boolean;
  protected abstract start(now: number): void;
  protected abstract finish(now: number): void;
  protected abstract clear(): void;

  protected reset(): void {
    this.ph = 'idle';
    this.conf.clear();
    this.clear();
    this.touch();
  }
  /** Back to idle when a betting window ends with no bets (nothing to clear, nothing re-drawn). */
  protected toIdle(): void {
    this.ph = 'idle';
    this.conf.clear();
    this.touch();
  }
  protected open(): void {
    if (this.ph === 'idle') {
      this.ph = 'bet';
      this.end = this.c.now() + S(CFG.time.betWindow);
      this.conf.clear();
    }
    this.touch();
  }
  protected betErr(): string | null {
    return this.ph === 'idle' || this.ph === 'bet' ? null : 'Round in progress - wait for the next one';
  }
  protected confirm(p: PlayerRef): string | void {
    if (this.ph !== 'bet') return 'Place a bet first';
    this.conf.add(p.slot);
    this.touch();
    this.early();
  }
  /** Start early when everyone at the station has confirmed. */
  protected early(): void {
    if (this.ph !== 'bet' || !this.hasBets()) return;
    const m = this.c.members(this.i);
    if (m.length > 0 && m.every((q) => this.conf.has(q.slot))) this.begin();
  }
  protected begin(): void {
    const now = this.c.now();
    this.ph = 'run';
    this.t0 = now;
    this.start(now);
    this.touch();
  }
  protected toResult(now: number): void {
    this.ph = 'res';
    this.end = now + S(CFG.time.resultHold);
    this.touch();
  }
  tick(now: number): void {
    if (this.ph === 'bet' && now >= this.end) {
      if (this.hasBets()) this.begin(); else this.toIdle();
    } else if (this.ph === 'run' && now >= this.end) {
      this.finish(now);
    } else if (this.ph === 'res' && now >= this.end) {
      this.reset();
    }
  }
  leave(_p: PlayerRef): void { this.early(); }
  closing(): void {
    if (this.ph === 'bet') { if (this.hasBets()) this.begin(); else this.toIdle(); }
  }
  active(): boolean { return (this.ph === 'bet' && this.hasBets()) || this.ph === 'run'; }
  force(): void {
    this.closing();
    if (this.ph === 'run') this.finish(this.c.now());
  }
  protected base(): any {
    return { g: this.g, ph: this.ph, end: this.end, t0: this.t0, conf: [...this.conf], hist: this.hist };
  }
}

// ---------------------------------------------------------------- pool games
// Roulette, Money Wheel, Duck Race, Baccarat and Keno share one shape: players
// place keyed bets, the host draws one result, every bet is paid by a table.
interface PoolBet { s: number; k: any; a: number; bet: Bet }
abstract class Pool<R> extends Shared {
  bets: PoolBet[] = [];
  res: R | null = null;
  protected abstract key(m: any): any; // normalised key or undefined when invalid
  protected abstract draw(): R;
  protected abstract mult(k: any, r: R): number;
  protected abstract runMs: number;
  protected abstract maxBets: number;
  protected abstract histOf(r: R): any;
  protected hasBets(): boolean { return this.bets.length > 0; }
  protected clear(): void { this.bets = []; this.res = null; }

  action(p: PlayerRef, a: string, m: any): string | void {
    if (a === 'confirm') return this.confirm(p);
    if (a === 'bet') {
      const e = this.betErr();
      if (e) return e;
      const k = this.key(m);
      if (k === undefined) return 'Invalid bet';
      if (this.bets.filter((b) => b.s === p.slot).length >= this.maxBets) return 'Bet limit reached for this round';
      const bet = this.c.bet(p, m.amt, this.g);
      if (typeof bet === 'string') return bet;
      this.bets.push({ s: p.slot, k, a: bet.stake, bet });
      this.open();
      return;
    }
    if (a === 'clear') {
      if (this.ph !== 'bet') return 'Too late to change bets';
      for (const b of this.bets) if (b.s === p.slot) this.c.refund(b.bet);
      this.bets = this.bets.filter((b) => b.s !== p.slot);
      this.conf.delete(p.slot);
      if (!this.hasBets()) this.toIdle(); else this.touch();
      return;
    }
    return 'Unknown action';
  }
  protected start(now: number): void {
    if (this.res === null) this.res = this.draw();
    this.end = now + this.runMs;
  }
  protected finish(now: number): void {
    const r = this.res as R;
    for (const b of this.bets) this.c.settle(b.bet, this.mult(b.k, r));
    this.push(this.histOf(r));
    this.toResult(now);
  }
  protected shown(): boolean { return this.ph === 'run' || this.ph === 'res'; }
  pub(): any {
    return { ...this.base(), bets: this.bets.map((b) => ({ s: b.s, k: b.k, a: b.a })), res: this.shown() ? this.res : null };
  }
}

class Roulette extends Pool<number> {
  protected runMs = S(CFG.roulette.spinSeconds);
  protected maxBets = CFG.roulette.maxChips;
  protected key(m: any): any { return L.isRouletteKey(m.key) ? m.key : undefined; }
  protected draw(): number { return L.rouletteSpin(this.c.rng); }
  protected mult(k: string, r: number): number { return L.rouletteMult(k, r); }
  protected histOf(r: number): any { return r; }
}

class Wheel extends Pool<number> {
  protected runMs = S(CFG.wheel.spinSeconds);
  protected maxBets = 10;
  protected key(m: any): any { return isInt(m.key, 0, CFG.wheel.colors.length - 1) ? m.key : undefined; }
  protected draw(): number { return L.wheelSpin(this.c.rng); }
  protected mult(k: number, r: number): number { return L.wheelMult(k, r); }
  protected histOf(r: number): any { return L.WHEEL_LAYOUT[r]; }
}

class Baccarat extends Pool<{ P: number[]; B: number[]; win: L.BaccSide }> {
  protected runMs = S(CFG.baccarat.dealSeconds);
  protected maxBets = 6;
  protected key(m: any): any { return m.key === 'P' || m.key === 'B' || m.key === 'T' ? m.key : undefined; }
  protected draw() {
    const shoe = new L.Shoe(CFG.baccarat.decks, this.c.rng);
    return L.baccDeal(() => shoe.draw());
  }
  protected mult(k: L.BaccSide, r: { win: L.BaccSide }): number { return L.baccMult(k, r.win); }
  protected histOf(r: { win: L.BaccSide }): any { return r.win; }
}

class Keno extends Pool<number[]> {
  protected runMs = S(CFG.keno.drawSeconds);
  protected maxBets = 1;
  protected key(m: any): any {
    if (m.quick === true) return L.kenoQuickPick(this.c.rng);
    return L.isKenoPick(m.key) ? (m.key as number[]).slice().sort((x, y) => x - y) : undefined;
  }
  protected draw(): number[] { return L.kenoDraw(this.c.rng); }
  protected mult(k: number[], r: number[]): number { return L.kenoMult(L.kenoMatches(k, r)); }
  protected histOf(r: number[]): any { return r.slice().sort((x, y) => x - y); }
}

class Duck extends Pool<number> {
  protected runMs = S(CFG.duck.raceSeconds);
  protected maxBets = 6;
  out: number[] = []; // ducks eliminated by a Crystal Ball (public once revealed)
  seed = 0;
  private winner: number; // picked before betting so the Crystal Ball can be honest; never sent early
  constructor(i: number, g: GameId, c: Ctx) {
    super(i, g, c);
    this.winner = L.duckWinner(c.rng);
  }
  protected key(m: any): any {
    return isInt(m.key, 0, CFG.duck.names.length - 1) && !this.out.includes(m.key) ? m.key : undefined;
  }
  protected draw(): number { return this.winner; }
  protected mult(k: number, r: number): number { return L.duckMult(k, r); }
  protected histOf(r: number): any { return r; }
  protected start(now: number): void {
    this.seed = this.c.rng.int(4294967296);
    super.start(now);
  }
  protected clear(): void {
    super.clear();
    this.out = [];
    this.winner = L.duckWinner(this.c.rng);
  }
  /** Crystal Ball: publicly eliminate one duck that will not win. */
  crystal(): string | number {
    if (this.ph !== 'idle' && this.ph !== 'bet') return 'The race has already started';
    const losers: number[] = [];
    for (let d = 0; d < CFG.duck.names.length; d++) if (d !== this.winner && !this.out.includes(d)) losers.push(d);
    if (losers.length <= 1) return 'The ball has nothing more to say';
    const d = losers[this.c.rng.int(losers.length)];
    this.out.push(d);
    // Bets already placed on the eliminated duck are handed back.
    for (const b of this.bets) if (b.k === d) this.c.refund(b.bet);
    this.bets = this.bets.filter((b) => b.k !== d);
    if (this.ph === 'bet' && !this.hasBets()) this.toIdle(); else this.touch();
    return d;
  }
  pub(): any { return { ...super.pub(), out: this.out, seed: this.seed }; }
}

// ---------------------------------------------------------------- crash
interface CrashBet { s: number; a: number; auto: number; out: number; bet: Bet }
class Crash extends Shared {
  bets: CrashBet[] = [];
  private point = 0; // hidden until the explosion
  private shownPoint = 0;
  protected hasBets(): boolean { return this.bets.length > 0; }
  protected clear(): void { this.bets = []; this.point = 0; this.shownPoint = 0; }
  private autoOf(v: unknown): number | null {
    if (v === undefined || v === null || v === 0) return 0;
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    const a = L.floor2(v);
    return a >= CFG.crash.minAuto && a <= CFG.crash.cap ? a : null;
  }
  action(p: PlayerRef, a: string, m: any): string | void {
    if (a === 'confirm') return this.confirm(p);
    const mine = this.bets.find((b) => b.s === p.slot);
    if (a === 'bet') {
      const e = this.betErr();
      if (e) return e;
      if (mine) return 'You already have a bet on this rocket';
      const auto = this.autoOf(m.auto);
      if (auto === null) return `Auto cash-out must be between ${CFG.crash.minAuto}x and ${CFG.crash.cap}x`;
      const bet = this.c.bet(p, m.amt, this.g);
      if (typeof bet === 'string') return bet;
      this.bets.push({ s: p.slot, a: bet.stake, auto, out: 0, bet });
      this.open();
      return;
    }
    if (a === 'auto') {
      if (this.ph !== 'bet' || !mine) return 'Auto cash-out can only be set before launch';
      const auto = this.autoOf(m.auto);
      if (auto === null) return 'Invalid auto cash-out';
      mine.auto = auto;
      this.touch();
      return;
    }
    if (a === 'cash') {
      if (this.ph !== 'run' || !mine) return 'Nothing to cash out';
      // Requests are handled strictly in arrival order against the host clock.
      this.advance(this.c.now());
      if (this.ph !== 'run' || mine.out) return mine.out ? 'Already cashed out' : 'Too late - it exploded';
      this.cashAt(mine, L.floor2(L.crashMultAt(this.c.now() - this.t0)));
      return;
    }
    return 'Unknown action';
  }
  private cashAt(b: CrashBet, mult: number): void {
    b.out = Math.max(1, mult);
    this.c.settle(b.bet, b.out);
    this.touch();
  }
  protected start(now: number): void {
    this.point = L.crashPoint(this.c.rng.float());
    this.end = now + L.crashMsFor(this.point);
  }
  private advance(now: number): void {
    if (this.ph !== 'run') return;
    const m = L.crashMultAt(now - this.t0);
    const reached = Math.min(m, this.point);
    for (const b of this.bets) if (!b.out && b.auto && b.auto <= reached) this.cashAt(b, b.auto);
    if (m >= this.point) this.explode(now);
  }
  private explode(now: number): void {
    const capped = this.point >= CFG.crash.cap;
    for (const b of this.bets) {
      if (b.out) continue;
      if (capped) this.cashAt(b, CFG.crash.cap); // at 50x everyone is paid
      else this.c.settle(b.bet, 0);
    }
    this.shownPoint = this.point;
    this.push(this.point);
    this.toResult(now);
  }
  protected finish(now: number): void { this.advance(now); }
  tick(now: number): void {
    if (this.ph === 'run') this.advance(now); else super.tick(now);
  }
  leave(p: PlayerRef): void {
    const mine = this.bets.find((b) => b.s === p.slot);
    if (mine && !mine.out) {
      if (this.ph === 'run') {
        this.advance(this.c.now());
        if (this.ph === 'run' && !mine.out) this.cashAt(mine, L.floor2(L.crashMultAt(this.c.now() - this.t0)));
      } else if (this.ph === 'bet' && !mine.auto) {
        mine.auto = CFG.crash.minAuto; // unattended: take the safest exit
        this.touch();
      }
    }
    super.leave(p);
  }
  force(): void {
    this.closing();
    if (this.ph !== 'run') return;
    const now = this.c.now();
    this.advance(now);
    if (this.ph !== 'run') return;
    const m = L.floor2(L.crashMultAt(now - this.t0));
    for (const b of this.bets) if (!b.out) this.cashAt(b, m); // closing time: everybody jumps
    this.shownPoint = this.point;
    this.push(this.point);
    this.toResult(now);
  }
  pub(): any {
    return {
      ...this.base(),
      // During the flight `end` is the explosion time, i.e. the crash point in disguise: never send it.
      end: this.ph === 'run' ? 0 : this.end,
      bets: this.bets.map((b) => ({ s: b.s, a: b.a, auto: b.auto, out: b.out })),
      point: this.ph === 'res' ? this.shownPoint : 0,
    };
  }
}

// ---------------------------------------------------------------- blackjack
interface BjHand { cards: number[]; bet: Bet; done: boolean; split: boolean; mult: number }
interface BjSeat { s: number; hands: BjHand[]; cur: number; dl: number }
class Blackjack extends Shared {
  seats: BjSeat[] = [];
  private dealer: number[] = []; // dealer[1] is the hole card: hidden until the reveal
  private shoe: L.Shoe | null = null;
  protected hasBets(): boolean { return this.seats.length > 0; }
  protected clear(): void { this.seats = []; this.dealer = []; this.shoe = null; }
  private draw = (): number => (this.shoe as L.Shoe).draw();

  action(p: PlayerRef, a: string, m: any): string | void {
    if (a === 'confirm') return this.confirm(p);
    if (a === 'bet') {
      const e = this.betErr();
      if (e) return e;
      if (this.seats.some((s) => s.s === p.slot)) return 'You already have a hand this round';
      if (this.seats.length >= CFG.blackjack.seats) return 'The table is full';
      const bet = this.c.bet(p, m.amt, this.g);
      if (typeof bet === 'string') return bet;
      this.seats.push({ s: p.slot, hands: [{ cards: [], bet, done: false, split: false, mult: -1 }], cur: 0, dl: 0 });
      this.open();
      return;
    }
    if (a === 'hit' || a === 'stand' || a === 'double' || a === 'split') {
      if (this.ph !== 'run') return 'No hand to play';
      const seat = this.seats.find((s) => s.s === p.slot);
      const hand = seat?.hands[seat.cur];
      if (!seat || !hand || hand.done) return 'Not your turn';
      if (a === 'hit') {
        hand.cards.push(this.draw());
        if (L.bjValue(hand.cards).total >= 21) hand.done = true;
      } else if (a === 'stand') {
        hand.done = true;
      } else if (a === 'double') {
        if (hand.cards.length !== 2) return 'Double is only allowed on the first two cards';
        const err = this.c.raise(hand.bet, hand.bet.stake);
        if (err) return err;
        hand.cards.push(this.draw());
        hand.done = true;
      } else {
        if (seat.hands.length !== 1 || !L.bjCanSplit(hand.cards)) return 'Split needs two cards of equal value, once';
        const nb = this.c.sideBet(p, hand.bet.stake, this.g);
        if (typeof nb === 'string') return nb;
        const [c0, c1] = hand.cards;
        seat.hands = [
          { cards: [c0, this.draw()], bet: hand.bet, done: false, split: true, mult: -1 },
          { cards: [c1, this.draw()], bet: nb, done: false, split: true, mult: -1 },
        ];
        for (const h of seat.hands) if (L.bjValue(h.cards).total >= 21) h.done = true;
      }
      this.step(seat);
      return;
    }
    return 'Unknown action';
  }
  private step(seat: BjSeat): void {
    while (seat.cur < seat.hands.length && seat.hands[seat.cur].done) seat.cur++;
    seat.dl = this.c.now() + S(CFG.blackjack.decisionSeconds);
    this.touch();
    this.maybeDealer();
  }
  private maybeDealer(): void {
    if (this.ph === 'run' && this.seats.every((s) => s.cur >= s.hands.length)) this.finish(this.c.now());
  }
  protected start(now: number): void {
    this.shoe = new L.Shoe(CFG.blackjack.decks, this.c.rng);
    for (const s of this.seats) s.hands[0].cards = [this.draw()];
    this.dealer = [this.draw()];
    for (const s of this.seats) s.hands[0].cards.push(this.draw());
    this.dealer.push(this.draw());
    this.end = now + S(CFG.blackjack.decisionSeconds);
    const dealerNatural = L.bjIsNatural(this.dealer, false); // the dealer checks for blackjack first
    for (const s of this.seats) {
      const h = s.hands[0];
      if (dealerNatural || L.bjIsNatural(h.cards, false)) h.done = true;
      while (s.cur < s.hands.length && s.hands[s.cur].done) s.cur++;
      s.dl = this.end;
    }
    this.maybeDealer();
  }
  protected finish(now: number): void {
    for (const s of this.seats) { for (const h of s.hands) h.done = true; s.cur = s.hands.length; }
    const live = this.seats.some((s) => s.hands.some((h) => L.bjValue(h.cards).total <= 21 && !L.bjIsNatural(h.cards, h.split)));
    if (live && !L.bjIsNatural(this.dealer, false)) this.dealer = L.bjDealerPlay(this.dealer, this.draw);
    for (const s of this.seats) {
      for (const h of s.hands) {
        h.mult = L.bjSettle(h.cards, h.split, this.dealer);
        this.c.settle(h.bet, h.mult);
      }
    }
    const d = L.bjValue(this.dealer).total;
    this.push(L.bjIsNatural(this.dealer, false) ? 'BJ' : d > 21 ? 'bust' : d);
    this.ph = 'res';
    this.end = now + S(CFG.blackjack.dealerHold);
    this.touch();
  }
  tick(now: number): void {
    if (this.ph === 'run') {
      let changed = false;
      for (const s of this.seats) {
        if (s.cur < s.hands.length && now >= s.dl) { // timeout = Stand
          for (const h of s.hands) h.done = true;
          s.cur = s.hands.length;
          changed = true;
        }
      }
      if (changed) { this.touch(); this.maybeDealer(); }
      return;
    }
    super.tick(now);
  }
  leave(p: PlayerRef): void {
    const seat = this.seats.find((s) => s.s === p.slot);
    if (this.ph === 'run' && seat && seat.cur < seat.hands.length) {
      for (const h of seat.hands) h.done = true; // unattended hand stands
      seat.cur = seat.hands.length;
      this.touch();
      this.maybeDealer();
    }
    super.leave(p);
  }
  pub(): any {
    const reveal = this.ph === 'res';
    return {
      ...this.base(),
      seats: this.seats.map((s) => ({
        s: s.s, cur: s.cur, dl: s.dl,
        hands: s.hands.map((h) => ({ c: h.cards, a: h.bet.stake, done: h.done, m: reveal ? h.mult : -1 })),
      })),
      dealer: reveal ? this.dealer : this.ph === 'run' ? [this.dealer[0]] : [],
      hole: this.ph === 'run',
    };
  }
}

// ================================================================ solo games
class Slots extends Station {
  private ses = new Map<number, { r: number[]; a: number; m: number; t0: number; bet: Bet; done: boolean }>();
  action(p: PlayerRef, a: string, m: any): string | void {
    if (a !== 'spin') return 'Unknown action';
    const cur = this.ses.get(p.slot);
    if (cur && !cur.done) return 'The reels are still spinning';
    const bet = this.c.bet(p, m.amt, this.g);
    if (typeof bet === 'string') return bet;
    const r = L.slotsSpin(this.c.rng);
    this.ses.set(p.slot, { r, a: bet.stake, m: L.slotsMult(r), t0: this.c.now(), bet, done: false });
    this.touch();
  }
  private land(slot: number): void {
    const s = this.ses.get(slot);
    if (!s || s.done) return;
    s.done = true;
    this.c.settle(s.bet, s.m);
    this.push({ s: slot, m: s.m, r: s.r });
    if (L.slotsIsAlarm(s.r)) this.c.fx({ k: 'alarm', slot });
    this.touch();
  }
  tick(now: number): void {
    for (const [slot, s] of this.ses) if (!s.done && now >= s.t0 + S(CFG.slots.spinSeconds)) this.land(slot);
  }
  active(): boolean { for (const s of this.ses.values()) if (!s.done) return true; return false; }
  force(): void { for (const slot of [...this.ses.keys()]) this.land(slot); }
  pub(): any {
    const ses: any = {};
    for (const [slot, s] of this.ses) ses[slot] = { r: s.r, a: s.a, m: s.m, t0: s.t0, done: s.done };
    return { g: this.g, hist: this.hist, ses };
  }
}

class Plinko extends Station {
  private balls: { id: number; s: number; path: number[]; risk: L.PlinkoRisk; a: number; t0: number; bet: Bet }[] = [];
  private seq = 1;
  action(p: PlayerRef, a: string, m: any): string | void {
    if (a !== 'drop') return 'Unknown action';
    if (m.risk !== 'low' && m.risk !== 'high') return 'Pick a risk level';
    if (this.balls.filter((b) => b.s === p.slot).length >= CFG.plinko.maxBalls) return `Up to ${CFG.plinko.maxBalls} balls at once`;
    const bet = this.c.bet(p, m.amt, this.g);
    if (typeof bet === 'string') return bet;
    // The path is decided here by the host RNG; the falling ball is only an animation of it.
    this.balls.push({ id: this.seq++, s: p.slot, path: L.plinkoPath(this.c.rng), risk: m.risk, a: bet.stake, t0: this.c.now(), bet });
    this.touch();
  }
  private land(now: number, all: boolean): void {
    const keep: typeof this.balls = [];
    for (const b of this.balls) {
      if (all || now >= b.t0 + S(CFG.plinko.dropSeconds)) {
        const slot = L.plinkoSlot(b.path);
        const mult = L.plinkoMult(b.risk, slot);
        this.c.settle(b.bet, mult);
        this.push({ s: b.s, m: mult, slot, risk: b.risk });
        this.touch();
      } else keep.push(b);
    }
    this.balls = keep;
  }
  tick(now: number): void { if (this.balls.length) this.land(now, false); }
  active(): boolean { return this.balls.length > 0; }
  force(): void { this.land(this.c.now(), true); }
  pub(): any {
    return { g: this.g, hist: this.hist, balls: this.balls.map((b) => ({ id: b.id, s: b.s, path: b.path, risk: b.risk, a: b.a, t0: b.t0 })) };
  }
}

/** Step-by-step solo games with a 20 s decision timer: Mines, Cursed Tower, Higher or Lower. */
interface Ses { a: number; bet: Bet; dl: number; over: any | null }
abstract class Interactive<T extends Ses> extends Station {
  protected ses = new Map<number, T>();
  protected abstract steps(s: T): number;
  protected abstract multOf(s: T): number;
  protected abstract view(s: T): any;
  protected live(p: PlayerRef): T | null {
    const s = this.ses.get(p.slot);
    return s && !s.over ? s : null;
  }
  protected bump(s: T): void { s.dl = this.c.now() + S(CFG.time.soloTimeout); this.touch(); }
  protected lose(slot: number, s: T, info: any): void {
    this.c.settle(s.bet, 0);
    s.over = { ...info, paid: 0, mult: 0 };
    this.push({ s: slot, m: 0 });
    this.touch();
  }
  protected cash(slot: number, s: T, info: any = {}): void {
    const mult = this.multOf(s);
    const paid = this.c.settle(s.bet, mult);
    s.over = { ...info, paid, mult };
    this.push({ s: slot, m: mult });
    this.touch();
  }
  /** Safe default: cash out if possible, otherwise refund. */
  protected safe(slot: number, s: T): void {
    if (this.steps(s) >= 1) this.cash(slot, s, { auto: true });
    else { this.c.refund(s.bet); s.over = { refund: true, paid: s.a, mult: 1 }; this.touch(); }
  }
  tick(now: number): void {
    for (const [slot, s] of this.ses) if (!s.over && now >= s.dl) this.safe(slot, s);
  }
  leave(p: PlayerRef): void { const s = this.live(p); if (s) this.safe(p.slot, s); }
  active(): boolean { for (const s of this.ses.values()) if (!s.over) return true; return false; }
  force(): void { for (const [slot, s] of this.ses) if (!s.over) this.safe(slot, s); }
  pub(): any {
    const ses: any = {};
    for (const [slot, s] of this.ses) ses[slot] = { a: s.a, dl: s.dl, over: s.over, ...this.view(s) };
    return { g: this.g, hist: this.hist, ses };
  }
}

interface MinesSes extends Ses { m: number; mines: number[]; open: number[]; det: number[] }
class Mines extends Interactive<MinesSes> {
  protected steps(s: MinesSes): number { return s.open.length; }
  protected multOf(s: MinesSes): number { return L.minesMult(s.open.length, s.m); }
  protected view(s: MinesSes): any {
    const safeLeft = CFG.mines.size - s.m - s.open.length;
    return {
      m: s.m, open: s.open, det: s.det, mult: this.multOf(s),
      next: safeLeft > 0 ? L.minesMult(s.open.length + 1, s.m) : 0,
      mines: s.over ? s.mines : undefined, // positions are revealed only when the game is over
    };
  }
  action(p: PlayerRef, a: string, m: any): string | void {
    const s = this.live(p);
    if (a === 'start') {
      if (s) return 'Finish your current game first';
      if (!CFG.mines.options.includes(m.mines)) return 'Choose 3, 5 or 10 mines';
      const bet = this.c.bet(p, m.amt, this.g);
      if (typeof bet === 'string') return bet;
      const n: MinesSes = { a: bet.stake, bet, dl: 0, over: null, m: m.mines, mines: L.minesPlace(m.mines, this.c.rng), open: [], det: [] };
      this.ses.set(p.slot, n);
      this.bump(n);
      return;
    }
    if (!s) return 'Start a game first';
    if (a === 'pick') {
      if (!isInt(m.i, 0, CFG.mines.size - 1) || s.open.includes(m.i)) return 'Pick a hidden tile';
      if (s.det.includes(m.i)) return 'That tile is a known mine';
      if (s.mines.includes(m.i)) return this.lose(p.slot, s, { hit: m.i });
      s.open.push(m.i);
      if (s.open.length === CFG.mines.size - s.m) return this.cash(p.slot, s, { cleared: true });
      this.bump(s);
      return;
    }
    if (a === 'cash') {
      if (s.open.length < 1) return 'Reveal at least one safe tile first';
      return this.cash(p.slot, s);
    }
    return 'Unknown action';
  }
  /** Mine Detector item. */
  detector(p: PlayerRef): string | void {
    const s = this.live(p);
    if (!s) return 'Start a Mines game first';
    const hidden = s.mines.filter((x) => !s.det.includes(x));
    if (!hidden.length) return 'Every mine is already marked';
    s.det.push(hidden[this.c.rng.int(hidden.length)]);
    this.bump(s);
  }
}

interface TowerSes extends Ses { diff: string; n: number; traps: number[]; picks: number[] }
class Tower extends Interactive<TowerSes> {
  protected steps(s: TowerSes): number { return s.picks.length; }
  protected multOf(s: TowerSes): number { return L.towerMult(s.picks.length, s.n); }
  protected view(s: TowerSes): any {
    return {
      diff: s.diff, n: s.n, picks: s.picks, mult: this.multOf(s),
      next: s.picks.length < CFG.tower.rows ? L.towerMult(s.picks.length + 1, s.n) : 0,
      traps: s.over ? s.traps : undefined,
    };
  }
  action(p: PlayerRef, a: string, m: any): string | void {
    const s = this.live(p);
    if (a === 'start') {
      if (s) return 'Finish your current climb first';
      const n = typeof m.diff === 'string' && Object.prototype.hasOwnProperty.call(CFG.tower.tiles, m.diff) ? CFG.tower.tiles[m.diff] : 0;
      if (!n) return 'Choose easy, medium or hard';
      const bet = this.c.bet(p, m.amt, this.g);
      if (typeof bet === 'string') return bet;
      const t: TowerSes = { a: bet.stake, bet, dl: 0, over: null, diff: m.diff, n, traps: L.towerTraps(n, this.c.rng), picks: [] };
      this.ses.set(p.slot, t);
      this.bump(t);
      return;
    }
    if (!s) return 'Start a climb first';
    if (a === 'pick') {
      if (!isInt(m.i, 0, s.n - 1)) return 'Pick a tile in the current row';
      const row = s.picks.length;
      if (s.traps[row] === m.i) return this.lose(p.slot, s, { hit: m.i, row });
      s.picks.push(m.i);
      if (s.picks.length === CFG.tower.rows) return this.cash(p.slot, s, { top: true }); // the top row pays automatically
      this.bump(s);
      return;
    }
    if (a === 'cash') {
      if (s.picks.length < 1) return 'Climb at least one row first';
      return this.cash(p.slot, s);
    }
    return 'Unknown action';
  }
}

interface HiloSes extends Ses { card: number; suit: number; k: number; mult: number; trail: number[] }
class Hilo extends Interactive<HiloSes> {
  protected steps(s: HiloSes): number { return s.k; }
  protected multOf(s: HiloSes): number { return s.mult; }
  protected view(s: HiloSes): any { return { card: s.card, suit: s.suit, k: s.k, mult: s.mult, trail: s.trail }; }
  action(p: PlayerRef, a: string, m: any): string | void {
    const s = this.live(p);
    if (a === 'start') {
      if (s) return 'Finish your current streak first';
      const bet = this.c.bet(p, m.amt, this.g);
      if (typeof bet === 'string') return bet;
      const h: HiloSes = { a: bet.stake, bet, dl: 0, over: null, card: L.hiloRank(this.c.rng), suit: this.c.rng.int(4), k: 0, mult: 1, trail: [] };
      this.ses.set(p.slot, h);
      this.bump(h);
      return;
    }
    if (!s) return 'Start a game first';
    if (a === 'guess') {
      const opt = L.hiloOptions(s.card).find((x) => x.o === m.o);
      if (!opt) return 'That guess is not available for this card';
      const next = L.hiloRank(this.c.rng); // every new rank is independent and uniform
      const won = L.hiloWins(opt.o, s.card, next);
      s.trail.push(s.card);
      if (s.trail.length > 10) s.trail.shift();
      const prev = s.card;
      s.card = next;
      s.suit = this.c.rng.int(4);
      if (!won) return this.lose(p.slot, s, { prev, guess: opt.o });
      s.mult *= L.hiloStep(prev, opt.o);
      s.k++;
      if (s.k >= CFG.hilo.maxGuesses) return this.cash(p.slot, s, { top: true });
      this.bump(s);
      return;
    }
    if (a === 'cash') {
      if (s.k < 1) return 'Guess right at least once first';
      return this.cash(p.slot, s);
    }
    return 'Unknown action';
  }
}

export function makeStation(i: number, g: GameId, c: Ctx): Station {
  switch (g) {
    case 'blackjack': return new Blackjack(i, g, c);
    case 'roulette': return new Roulette(i, g, c);
    case 'slots': return new Slots(i, g, c);
    case 'crash': return new Crash(i, g, c);
    case 'plinko': return new Plinko(i, g, c);
    case 'duck': return new Duck(i, g, c);
    case 'baccarat': return new Baccarat(i, g, c);
    case 'keno': return new Keno(i, g, c);
    case 'mines': return new Mines(i, g, c);
    case 'tower': return new Tower(i, g, c);
    case 'wheel': return new Wheel(i, g, c);
    case 'hilo': return new Hilo(i, g, c);
  }
}
export type { Duck, Mines };
export const isDuck = (s: Station): s is Duck => s.g === 'duck';
export const isMines = (s: Station): s is Mines => s.g === 'mines';

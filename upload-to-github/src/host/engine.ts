// The authoritative host. It owns the bank, the timers, every bet, every
// random result, the items and the payouts. Guests only send intentions and
// every message is validated here. JavaScript runs this single-threaded, so
// messages - and therefore bets - are processed strictly one at a time.
//
// The engine has no DOM and no real clock: time comes from io.now() and
// progress from tick(), so it runs unchanged in the browser and in tests.

import { CFG, GAME_INFO, ITEM_IDS, ITEM_INFO, MEGAPHONE_LINES, QUICK_MESSAGES, EMOTES, TOTAL_DAYS, type GameId, type ItemId } from '../config';
import { type Rng, shuffle } from '../shared/rng';
import { floorOfDay, loanAmount, maxBetFor, minBetForDay, payout, pickFloorGames } from '../shared/logic';
import {
  PROTOCOL_VERSION, SPAWN_POS, STATION_POS, cleanName, isInt, isObj,
  type Core, type EndPlayer, type EndSummary, type Ending, type Extreme, type PubItem, type PubPlayer, type SavedRun, type Snapshot,
} from '../shared/protocol';
import { makeStation, isDuck, isMines, type Bet, type Ctx, type PlayerRef, type Station } from './stations';

export interface HostIO {
  now(): number;
  send(conn: string, msg: any): void;
  close(conn: string): void;
  /** Persist the run (or clear it with null). The browser host writes localStorage. */
  save(run: SavedRun | null): void;
}
export interface EngineOpts {
  code: string; rng: Rng; io: HostIO; localConn: string; resume?: SavedRun | null;
  /** Development/test hook only: fixed games instead of a random floor. Never set in production builds. */
  forceGames?: GameId[];
}

interface Stats {
  wagered: number; returned: number; bets: number;
  games: Record<string, number>;
  bigWin: { amount: number; game: GameId } | null;
  worst: { amount: number; game: GameId } | null;
}
interface P extends PlayerRef {
  pid: string; conn: string | null; host: boolean;
  color: number; animal: number; ready: boolean; ping: number;
  items: PubItem[]; st: number; x: number; y: number;
  lostAt: number; seen: Map<string, { ok: boolean; err?: string }>; seenQ: string[];
  stats: Stats; lastChat: number; rateAt: number; rateN: number;
}
const newStats = (): Stats => ({ wagered: 0, returned: 0, bets: 0, games: {}, bigWin: null, worst: null });
const S = (sec: number): number => sec * 1000;

/** A save comes from localStorage, so it may be truncated, edited or from another version: use it only if it is sane. */
function validSave(r: unknown): r is SavedRun {
  return isObj(r) && r.v === 1 && isInt(r.day, 1, TOTAL_DAYS) && isInt(r.bank, 0, Number.MAX_SAFE_INTEGER)
    && isInt(r.tickets, 0, 1_000_000) && isInt(r.nextExtra, 0, Number.MAX_SAFE_INTEGER) && isObj(r.players) && Array.isArray(r.games);
}

export class HostEngine {
  readonly core: Core;
  private players: (P | null)[] = new Array(CFG.maxPlayers).fill(null);
  private byConn = new Map<string, P>();
  private banned = new Set<string>();
  private ghosts: { name: string; color: number; animal: number; stats: Stats }[] = [];
  private stations: Station[] = [];
  private dirtySt = new Set<number>();
  private lastCore = '';
  private lastPlayers = '';
  private pending = new Map<string, { slot: number; g: GameId; stake: number; paid: number; notes: string[] }>();
  private events: any[] = [];
  private betSeq = 1;
  private loanUsed = false;
  private team = { bigWin: null as Extreme | null, worst: null as Extreme | null, games: {} as Record<string, number> };
  private lastSnap = 0;
  private lastPos = 0;
  private posDirty = false;
  private resume: SavedRun | null;
  private rng: Rng;
  private io: HostIO;
  private ctx: Ctx;

  constructor(private opts: EngineOpts) {
    this.rng = opts.rng;
    this.io = opts.io;
    this.resume = validSave(opts.resume) ? opts.resume : null;
    this.core = {
      code: opts.code, phase: 'lobby', day: 0, floor: 0, bank: CFG.startBank, quota: 0, nextExtra: 0,
      tickets: 0, stakes: 0, phaseEnd: 0, freezeUntil: 0, coffee: false, bribe: false, games: [],
      minBet: CFG.minBet[0], maxBet: 0, loan: 'no', shop: [], shopReady: [], paid: null, votes: {},
      flip: null, end: null, hostHidden: false,
      resume: this.resume ? { day: this.resume.day, bank: this.resume.bank } : null, won: [],
    };
    this.ctx = {
      now: () => this.io.now(),
      rng: this.rng,
      bet: (p, amount, game) => this.placeBet(p as P, amount, game, true),
      sideBet: (p, amount, game) => this.placeBet(p as P, amount, game, false),
      raise: (bet, extra) => this.raiseBet(bet, extra),
      settle: (bet, mult) => this.settle(bet, mult),
      refund: (bet) => this.refund(bet),
      members: (i) => this.connected().filter((p) => p.st === i),
      dirty: (i) => { this.dirtySt.add(i); },
      fx: (ev) => { this.events.push({ t: 'ev', ...ev }); },
    };
  }

  // ------------------------------------------------------------ helpers
  private all(): P[] { return this.players.filter((p): p is P => !!p); }
  private connected(): P[] { return this.all().filter((p) => p.conn !== null); }
  private broadcast(msg: any): void { for (const p of this.connected()) this.io.send(p.conn as string, msg); }
  private feed(text: string, kind = 'info'): void { this.events.push({ t: 'ev', k: 'feed', text, kind }); }
  private pubPlayers(): PubPlayer[] {
    return this.all().map((p) => ({
      slot: p.slot, name: p.name, color: p.color, animal: p.animal, host: p.host, ready: p.ready,
      conn: p.conn !== null, ping: p.ping, items: p.items, st: p.st,
    }));
  }
  private snapshot(): Snapshot {
    return { core: this.core, players: this.pubPlayers(), stations: this.stations.map((s) => s.pub()) };
  }
  private derive(): void {
    const c = this.core;
    c.minBet = minBetForDay(Math.max(1, c.day));
    c.maxBet = maxBetFor(c.bank, c.minBet);
    c.loan = this.loanUsed ? 'used' : c.phase === 'casino' && c.bank < c.minBet && c.stakes === 0 ? 'offer' : 'no';
  }
  /** Send whatever changed, immediately. */
  private flush(): void {
    this.flushResults();
    this.derive();
    const msg: any = { t: 'part', now: this.io.now() };
    let any = false;
    const cj = JSON.stringify(this.core);
    if (cj !== this.lastCore) { this.lastCore = cj; msg.core = this.core; any = true; }
    const pl = this.pubPlayers();
    const pj = JSON.stringify(pl);
    if (pj !== this.lastPlayers) { this.lastPlayers = pj; msg.players = pl; any = true; }
    if (this.dirtySt.size) {
      msg.st = [...this.dirtySt].filter((i) => this.stations[i]).map((i) => ({ i, d: this.stations[i].pub() }));
      this.dirtySt.clear();
      any = true;
    }
    if (any) this.broadcast(msg);
    if (this.events.length) {
      const ev = this.events;
      this.events = [];
      for (const e of ev) {
        if (typeof e.to === 'number') {
          const p = this.players[e.to];
          if (p?.conn) this.io.send(p.conn, e);
        } else this.broadcast(e);
      }
    }
  }
  private sendSnap(conn?: string): void {
    const msg = { t: 'snap', now: this.io.now(), ...this.snapshot() };
    if (conn) this.io.send(conn, msg); else this.broadcast(msg);
  }

  // ------------------------------------------------------------ the bank
  private placeBet(p: P, amount: unknown, game: GameId, full: boolean): Bet | string {
    const c = this.core;
    if (!isInt(amount, 1, Number.MAX_SAFE_INTEGER)) return 'Invalid amount';
    if (full) {
      if (c.phase !== 'casino') return 'Betting is closed';
      if (this.io.now() < c.freezeUntil) return 'Bets are frozen (Brake!)';
      const min = minBetForDay(c.day);
      if (amount < min) return `Minimum bet is $${min}`;
    } else if (c.phase !== 'casino' && c.phase !== 'closing') return 'Betting is closed';
    if (amount > c.bank) return 'Not enough money in the bank';
    if (full) {
      const max = maxBetFor(c.bank, minBetForDay(c.day));
      if (amount > max) {
        const i = p.items.findIndex((it) => it.id === 'allin' && it.armed);
        if (i < 0) return `Maximum bet is $${max}`;
        p.items.splice(i, 1); // All In activates: consumed
        this.feed(`${p.name} goes ALL IN with $${amount}!`, 'item');
      }
    }
    // The stake leaves the bank at once, so it can never be spent twice.
    c.bank -= amount;
    c.stakes += amount;
    p.stats.wagered += amount;
    p.stats.bets++;
    p.stats.games[game] = (p.stats.games[game] || 0) + 1;
    this.team.games[game] = (this.team.games[game] || 0) + 1;
    return { id: this.betSeq++, slot: p.slot, game, stake: amount, open: true };
  }
  private raiseBet(bet: Bet, extra: number): string | null {
    const c = this.core;
    if (!bet.open || !isInt(extra, 1, Number.MAX_SAFE_INTEGER)) return 'Invalid amount';
    if (c.phase !== 'casino' && c.phase !== 'closing') return 'Betting is closed';
    if (extra > c.bank) return 'Not enough money in the bank';
    c.bank -= extra;
    c.stakes += extra;
    bet.stake += extra;
    const p = this.players[bet.slot];
    if (p) p.stats.wagered += extra;
    return null;
  }
  private refund(bet: Bet): void {
    if (!bet.open) return;
    bet.open = false;
    this.core.stakes -= bet.stake;
    this.core.bank += bet.stake;
    const p = this.players[bet.slot];
    if (p) { p.stats.wagered -= bet.stake; p.stats.bets--; }
  }
  private settle(bet: Bet, mult: number): number {
    if (!bet.open) return 0; // a bet can never be paid twice
    bet.open = false;
    const c = this.core;
    c.stakes -= bet.stake;
    let paid = payout(bet.stake, mult);
    const p = this.players[bet.slot];
    const notes: string[] = [];
    if (p) {
      // At most ONE payout/refund item applies to a bet; it is consumed when it activates.
      if (paid > bet.stake) {
        const i = p.items.findIndex((it) => it.armed && it.id === 'sock');
        if (i >= 0) {
          const bonus = Math.floor((paid - bet.stake) * CFG.item.sockBonus);
          paid += bonus;
          p.items.splice(i, 1);
          notes.push(`Lucky Sock +$${bonus}`);
        }
      } else if (paid < bet.stake) {
        const loss = bet.stake - paid;
        const i = p.items.findIndex((it) => it.armed && (it.id === 'insurance' || it.id === 'second'));
        if (i >= 0) {
          const id = p.items[i].id;
          const back = id === 'insurance'
            ? Math.floor(loss * CFG.item.insuranceRefund)
            : Math.min(loss, Math.floor(c.quota * CFG.item.secondCapOfQuota));
          paid += back;
          p.items.splice(i, 1);
          notes.push(`${ITEM_INFO[id].name} +$${back}`);
        }
      }
    }
    c.bank += paid;
    const key = bet.slot + ':' + bet.game;
    const agg = this.pending.get(key) || { slot: bet.slot, g: bet.game, stake: 0, paid: 0, notes: [] };
    agg.stake += bet.stake;
    agg.paid += paid;
    agg.notes.push(...notes);
    this.pending.set(key, agg);
    if (p) p.stats.returned += paid;
    return paid;
  }
  /** One feed line and one personal result per player per game per round. */
  private flushResults(): void {
    if (!this.pending.size) return;
    for (const r of this.pending.values()) {
      const p = this.players[r.slot];
      const name = p ? p.name : 'Someone';
      const net = r.paid - r.stake;
      const gname = GAME_INFO[r.g].name;
      if (net > 0) {
        this.feed(`${name} won $${net} on ${gname}`, 'win');
        if (p && (!p.stats.bigWin || net > p.stats.bigWin.amount)) p.stats.bigWin = { amount: net, game: r.g };
        if (!this.team.bigWin || net > this.team.bigWin.amount) this.team.bigWin = { name, amount: net, game: r.g };
        if (!this.core.won.includes(r.g)) {
          this.core.won.push(r.g);
          this.core.tickets += CFG.tickets.firstWin;
          this.feed(`+${CFG.tickets.firstWin} Ticket: first win at ${gname} today`, 'ticket');
        }
      } else if (net < 0) {
        this.feed(`${name} lost $${-net} on ${gname}`, 'loss');
        if (p && (!p.stats.worst || -net > p.stats.worst.amount)) p.stats.worst = { amount: -net, game: r.g };
        if (!this.team.worst || -net > this.team.worst.amount) this.team.worst = { name, amount: -net, game: r.g };
      } else this.feed(`${name} broke even on ${gname}`, 'info');
      this.events.push({ t: 'ev', k: 'res', to: r.slot, g: r.g, stake: r.stake, paid: r.paid, notes: r.notes });
    }
    this.pending.clear();
  }

  // ------------------------------------------------------------ connections
  onConnect(_conn: string): void { /* nothing until a valid hello arrives */ }

  onDisconnect(conn: string): void {
    const p = this.byConn.get(conn);
    if (!p) return;
    this.byConn.delete(conn);
    if (p.conn !== conn) return; // an older connection that was already replaced
    p.conn = null;
    p.lostAt = this.io.now();
    p.ready = false;
    this.unattend(p);
    if (this.core.phase === 'lobby') this.remove(p);
    else this.feed(`${p.name} disconnected (${CFG.net.rejoinMs / 1000}s to rejoin)`, 'info');
    this.flush();
  }
  /** Safe default for whatever the player left on a table. */
  private unattend(p: P): void {
    if (p.st >= 0 && this.stations[p.st]) {
      const st = this.stations[p.st];
      p.st = -1;
      st.leave(p);
    } else p.st = -1;
  }
  private remove(p: P): void {
    this.unattend(p);
    if (p.stats.bets > 0) this.ghosts.push({ name: p.name, color: p.color, animal: p.animal, stats: p.stats });
    if (p.conn) this.byConn.delete(p.conn);
    this.players[p.slot] = null;
    delete this.core.votes[p.slot];
    this.core.shopReady = this.core.shopReady.filter((s) => s !== p.slot);
  }

  onMessage(conn: string, raw: unknown): void {
    if (!isObj(raw) || typeof raw.t !== 'string') return;
    const p = this.byConn.get(conn);
    if (!p) {
      if (raw.t === 'hello') { this.hello(conn, raw); this.flush(); }
      return;
    }
    if (p.conn !== conn) return;
    // Flood guard.
    const now = this.io.now();
    if (now - p.rateAt >= 1000) { p.rateAt = now; p.rateN = 0; }
    if (++p.rateN > 120) return;
    switch (raw.t) {
      case 'ping':
        if (typeof raw.c === 'number' && Number.isFinite(raw.c)) {
          if (isInt(raw.rtt, 0, 60_000)) p.ping = raw.rtt;
          this.io.send(conn, { t: 'pong', c: raw.c, h: now });
        }
        return;
      case 'pos':
        if (typeof raw.x === 'number' && typeof raw.y === 'number' && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
          p.x = Math.min(CFG.map.w - 30, Math.max(30, raw.x));
          p.y = Math.min(CFG.map.h - 30, Math.max(30, raw.y));
          this.posDirty = true;
        }
        return;
      case 'act':
        this.act(p, raw);
        this.flush();
        return;
    }
  }

  private hello(conn: string, m: Record<string, any>): void {
    const reject = (reason: string, text: string): void => {
      this.io.send(conn, { t: 'reject', reason, text });
      this.io.close(conn);
    };
    if (m.v !== PROTOCOL_VERSION) return reject('version', 'This room runs a different version of the game. Reload the page.');
    if (typeof m.pid !== 'string' || !/^[a-z0-9]{12,40}$/.test(m.pid)) return reject('bad', 'Invalid player identity.');
    if (this.banned.has(m.pid)) return reject('kicked', 'The host removed you from this room.');
    const name = cleanName(m.name) || 'Player';
    const color = isInt(m.color, 0, 7) ? m.color : 0;
    const animal = isInt(m.animal, 0, 7) ? m.animal : 0;
    let p = this.all().find((q) => q.pid === m.pid) || null;
    if (p) {
      // The host seat belongs to the local connection only: nobody can take it over from the network.
      if (p.host && conn !== this.opts.localConn) return reject('bad', 'Invalid player identity.');
      // Same identity: this is a rejoin. The newest connection wins.
      if (p.conn && p.conn !== conn) {
        this.io.send(p.conn, { t: 'bye', reason: 'replaced' });
        this.io.close(p.conn);
        this.byConn.delete(p.conn);
      }
      p.conn = conn;
      p.lostAt = 0;
      this.feed(`${p.name} is back`, 'info');
    } else {
      const slot = this.players.findIndex((q) => q === null);
      if (slot < 0) return reject('full', `This room is full (${CFG.maxPlayers}/${CFG.maxPlayers} players).`);
      const saved = this.resume?.players[m.pid];
      p = {
        slot, pid: m.pid, conn, host: conn === this.opts.localConn, name, color, animal, ready: false, ping: 0,
        items: [], st: -1, x: SPAWN_POS.x + (slot - 3.5) * 46, y: SPAWN_POS.y + (slot % 2) * 40,
        lostAt: 0, seen: new Map(), seenQ: [], stats: newStats(), lastChat: 0, rateAt: 0, rateN: 0,
      };
      if (isObj(saved) && this.core.phase === 'lobby') {
        const items: PubItem[] = Array.isArray(saved.items) ? saved.items : [];
        p.items = items.filter((it) => isObj(it) && ITEM_IDS.includes(it.id)).slice(0, CFG.shop.maxCarry).map((it) => ({ id: it.id, armed: !!it.armed }));
        p.stats = { ...newStats(), ...(isObj(saved.stats) ? saved.stats : {}) };
      }
      this.players[slot] = p;
      if (this.core.phase !== 'lobby') this.feed(`${p.name} joined the run`, 'info');
    }
    this.byConn.set(conn, p);
    this.io.send(conn, { t: 'welcome', slot: p.slot, code: this.core.code });
    this.flushResults();
    this.derive();
    this.sendSnap(conn);
    this.posDirty = true;
  }

  // ------------------------------------------------------------ actions
  private act(p: P, m: Record<string, any>): void {
    if (typeof m.id !== 'string' || m.id.length < 6 || m.id.length > 40 || typeof m.k !== 'string') return;
    const dup = p.seen.get(m.id);
    if (dup) {
      // Duplicate delivery: never applied twice. The ORIGINAL answer is repeated, because a
      // client that lost its link re-sends in-flight actions and still needs to learn the result.
      if (p.conn) this.io.send(p.conn, { t: 'ack', id: m.id, ok: dup.ok, err: dup.err });
      return;
    }
    const res: { ok: boolean; err?: string } = { ok: false, err: 'Invalid request' };
    p.seen.set(m.id, res);
    p.seenQ.push(m.id);
    if (p.seenQ.length > 2000) p.seen.delete(p.seenQ.shift() as string);
    let err: string | void;
    try {
      err = this.doAct(p, m);
    } catch (e) {
      err = 'Invalid request';
      console.error('[host] action failed', e);
    }
    res.ok = !err;
    res.err = err || undefined;
    if (p.conn) this.io.send(p.conn, { t: 'ack', id: m.id, ok: !err, err: err || undefined });
  }

  private doAct(p: P, m: Record<string, any>): string | void {
    const c = this.core;
    const now = this.io.now();
    switch (m.k) {
      case 'profile': {
        if (c.phase !== 'lobby') return 'You can only change this in the lobby';
        const name = cleanName(m.name);
        if (name) p.name = name;
        if (isInt(m.color, 0, 7)) p.color = m.color;
        if (isInt(m.animal, 0, 7)) p.animal = m.animal;
        return;
      }
      case 'ready':
        if (c.phase !== 'lobby') return;
        p.ready = m.v === true;
        return;
      case 'start':
        if (!p.host) return 'Only the host can start';
        if (c.phase !== 'lobby') return 'The run has already started';
        this.startRun();
        return;
      case 'kick': {
        if (!p.host) return 'Only the host can kick';
        const q = isInt(m.slot, 0, CFG.maxPlayers - 1) ? this.players[m.slot] : null;
        if (!q || q.host) return 'No such player';
        this.banned.add(q.pid);
        if (q.conn) { this.io.send(q.conn, { t: 'bye', reason: 'kicked' }); this.io.close(q.conn); }
        this.feed(`${q.name} was kicked by the host`, 'info');
        this.remove(q);
        return;
      }
      case 'hidden':
        if (p.host) c.hostHidden = m.v === true;
        return;
      case 'again':
        if (!p.host) return 'Only the host can do that';
        if (c.phase !== 'end') return;
        this.toLobby();
        return;
      case 'join': {
        if (c.phase !== 'casino' && c.phase !== 'closing') return 'The tables are closed';
        if (!isInt(m.i, 0, this.stations.length - 1)) return 'No such table';
        const pos = STATION_POS[m.i];
        if (Math.hypot(p.x - pos.x, p.y - pos.y) > CFG.map.reach * 2.2) return 'Walk closer to the table';
        if (p.st === m.i) return;
        this.unattend(p);
        p.st = m.i;
        return;
      }
      case 'leave':
        this.unattend(p);
        return;
      case 'game': {
        if (c.phase !== 'casino' && c.phase !== 'closing') return 'The tables are closed';
        const st = this.stations[p.st];
        if (!st) return 'Walk up to a table first';
        if (typeof m.a !== 'string' || m.a.length > 12) return 'Invalid request';
        return st.action(p, m.a, m);
      }
      case 'item': return this.useItem(p, m);
      case 'buy': {
        if (c.phase !== 'shop') return 'The shop is closed';
        if (!isInt(m.i, 0, c.shop.length - 1) || !c.shop[m.i]) return 'Sold out';
        const id = c.shop[m.i] as ItemId;
        if (p.items.length >= CFG.shop.maxCarry) return `You can carry at most ${CFG.shop.maxCarry} items`;
        if (c.tickets < ITEM_INFO[id].cost) return 'Not enough Tickets';
        c.tickets -= ITEM_INFO[id].cost;
        c.shop[m.i] = null;
        p.items.push({ id, armed: false });
        this.feed(`${p.name} bought ${ITEM_INFO[id].name}`, 'item');
        return;
      }
      case 'shopReady':
        if (c.phase !== 'shop') return;
        c.shopReady = c.shopReady.filter((s) => s !== p.slot);
        if (m.v === true) c.shopReady.push(p.slot);
        return;
      case 'loan': {
        this.derive();
        if (c.loan !== 'offer') return 'The loan shark is not offering right now';
        const last = c.day >= TOTAL_DAYS;
        const { receive, owe } = loanAmount(c.quota);
        this.loanUsed = true;
        c.bank += receive;
        if (last) c.quota += owe; else c.nextExtra += owe; // no tomorrow on the last day
        this.feed(`${p.name} took the emergency loan: +$${receive} now, +$${owe} on ${last ? "today's" : "tomorrow's"} quota`, 'item');
        return;
      }
      case 'vote':
        if (c.phase !== 'vote') return;
        if (m.v !== 'leave' && m.v !== 'flip') return 'Invalid vote';
        c.votes[p.slot] = m.v;
        return;
      case 'emote':
      case 'quick': {
        if (now - p.lastChat < 400) return;
        const max = m.k === 'emote' ? EMOTES.length : QUICK_MESSAGES.length;
        if (!isInt(m.i, 0, max - 1)) return;
        p.lastChat = now;
        this.events.push({ t: 'ev', k: m.k, slot: p.slot, i: m.i });
        return;
      }
    }
    return 'Unknown request';
  }

  private useItem(p: P, m: Record<string, any>): string | void {
    const c = this.core;
    const now = this.io.now();
    if (!isInt(m.i, 0, p.items.length - 1)) return 'No such item';
    const it = p.items[m.i];
    const info = ITEM_INFO[it.id];
    if (info.kind === 'armed') { it.armed = !it.armed; return; }
    const inRun = c.phase === 'casino' || c.phase === 'closing' || c.phase === 'briefing';
    switch (it.id) {
      case 'brake':
        if (c.phase !== 'casino') return 'Use the Brake while the casino is open';
        c.freezeUntil = now + S(CFG.item.brakeSeconds);
        break;
      case 'coffee':
        if (c.phase !== 'casino') return 'Drink it while the casino is open';
        if (c.coffee) return 'Only one Coffee per day';
        c.coffee = true;
        c.phaseEnd += S(CFG.item.coffeeSeconds);
        break;
      case 'bribe':
        if (!inRun) return 'Nobody to bribe right now';
        if (c.bribe) return 'Only one Bribe per day';
        c.bribe = true;
        c.quota -= Math.floor(c.quota * CFG.item.bribeCut);
        break;
      case 'megaphone':
        if (c.phase === 'lobby' || c.phase === 'end') return 'Nobody is listening';
        this.events.push({ t: 'ev', k: 'megaphone', slot: p.slot, i: isInt(m.arg, 0, MEGAPHONE_LINES.length - 1) ? m.arg : this.rng.int(MEGAPHONE_LINES.length) });
        break;
      case 'crystal': {
        const st = this.stations[p.st];
        if (c.phase !== 'casino' || !st || !isDuck(st)) return 'Use it at the Duck Race table before a race';
        const d = st.crystal();
        if (typeof d === 'string') return d;
        this.feed(`Crystal Ball: ${CFG.duck.names[d]} will NOT win the next race`, 'item');
        break;
      }
      case 'detector': {
        const st = this.stations[p.st];
        if (!st || !isMines(st)) return 'Use it during your Mines game';
        const e = st.detector(p);
        if (e) return e;
        break;
      }
      default: return 'That item cannot be used like this';
    }
    p.items.splice(m.i, 1); // consumed on activation
    this.feed(`${p.name} used ${info.name}`, 'item');
  }

  // ------------------------------------------------------------ run flow
  private setPhase(phase: Core['phase'], seconds: number): void {
    this.core.phase = phase;
    this.core.phaseEnd = seconds > 0 ? this.io.now() + S(seconds) : 0;
  }
  private startRun(): void {
    const c = this.core;
    const r = this.resume;
    this.ghosts = [];
    if (r) {
      c.bank = r.bank; c.tickets = r.tickets; c.nextExtra = r.nextExtra;
      this.loanUsed = r.loanUsed;
      this.team = r.team && typeof r.team === 'object' ? { bigWin: null, worst: null, games: {}, ...r.team } : this.team;
      c.games = r.games;
      this.resume = null;
      c.resume = null;
      this.startDay(r.day, r.games);
    } else {
      c.bank = CFG.startBank; c.tickets = 0; c.nextExtra = 0;
      this.loanUsed = false;
      this.team = { bigWin: null, worst: null, games: {} };
      for (const p of this.all()) { p.items = []; p.stats = newStats(); }
      this.startDay(1);
    }
  }
  private startDay(day: number, keepGames?: GameId[]): void {
    const c = this.core;
    const floor = floorOfDay(day);
    const firstOfFloor = (day - 1) % CFG.daysPerFloor === 0;
    c.day = day;
    c.floor = floor;
    if (this.stations.length === 0 || firstOfFloor) {
      // A resumed run keeps the floor's games unless the saved day opens a new floor.
      const valid = !firstOfFloor && !!keepGames && keepGames.length === CFG.gamesPerFloor && keepGames.every((g) => g in GAME_INFO);
      c.games = valid ? (keepGames as GameId[]) : this.opts.forceGames?.length === CFG.gamesPerFloor ? this.opts.forceGames.slice() : pickFloorGames(this.rng);
      this.stations = c.games.map((g, i) => makeStation(i, g, this.ctx));
    }
    for (let i = 0; i < this.stations.length; i++) this.dirtySt.add(i);
    c.quota = CFG.quotas[day - 1] + c.nextExtra;
    c.nextExtra = 0;
    c.coffee = false; c.bribe = false; c.freezeUntil = 0;
    c.won = []; c.paid = null; c.shop = []; c.shopReady = []; c.votes = {}; c.flip = null; c.end = null;
    for (const p of this.all()) p.st = -1;
    this.setPhase('briefing', CFG.time.briefing);
  }
  private toPayment(): void {
    const c = this.core;
    for (const st of this.stations) st.force();
    this.flushResults();
    for (const p of this.all()) p.st = -1;
    const ok = c.bank >= c.quota;
    if (ok) {
      c.bank -= c.quota; // the loan shark takes the quota
      c.tickets += CFG.tickets.perDay;
    }
    c.paid = { quota: c.quota, ok, bank: c.bank };
    this.feed(ok ? `Day ${c.day} paid: -$${c.quota}. +${CFG.tickets.perDay} Tickets` : `Day ${c.day}: could not pay $${c.quota}`, ok ? 'ticket' : 'loss');
    this.setPhase('payment', CFG.time.payment);
  }
  private afterPayment(): void {
    const c = this.core;
    if (!c.paid?.ok) return this.finish('ruined');
    if (c.day >= TOTAL_DAYS) { c.votes = {}; return this.setPhase('vote', CFG.time.vote); }
    c.shop = shuffle(ITEM_IDS.slice(), this.rng).slice(0, CFG.shop.slots);
    c.shopReady = [];
    this.setPhase('shop', CFG.time.shop);
    this.io.save(this.buildSave(c.day + 1)); // the run is saved at the end of every day
  }
  private buildSave(nextDay: number): SavedRun {
    const players: SavedRun['players'] = {};
    for (const p of this.all()) players[p.pid] = { name: p.name, items: p.items, stats: p.stats };
    const c = this.core;
    return {
      v: 1, savedAt: this.io.now(), day: nextDay, bank: c.bank, tickets: c.tickets, loanUsed: this.loanUsed,
      nextExtra: c.nextExtra, games: c.games, team: this.team, players: JSON.parse(JSON.stringify(players)),
    };
  }
  private resolveVote(): void {
    const c = this.core;
    const voters = this.connected();
    let flip = 0;
    for (const p of voters) if (c.votes[p.slot] === 'flip') flip++;
    if (flip * 2 > voters.length) {
      c.flip = { win: this.rng.int(2) === 0 }; // decided now by the host, animated on every client
      this.setPhase('flip', CFG.time.flip);
    } else this.finish('escaped');
  }
  private finish(ending: Ending): void {
    const c = this.core;
    if (ending === 'legendary') c.bank *= 2;
    if (ending === 'ruined' && c.flip) c.bank = 0;
    c.end = this.summary(ending);
    this.setPhase('end', 0);
    this.io.save(null);
  }
  private summary(ending: Ending): EndSummary {
    const rows = [
      ...this.all().map((p) => ({ name: p.name, color: p.color, animal: p.animal, stats: p.stats })),
      ...this.ghosts,
    ];
    const list: EndPlayer[] = rows.map((r) => ({
      name: r.name, color: r.color, animal: r.animal, wagered: r.stats.wagered, returned: r.stats.returned,
      net: r.stats.returned - r.stats.wagered, bets: r.stats.bets, title: '',
    }));
    const take = (title: string, pick: (a: EndPlayer, b: EndPlayer) => boolean, ok: (a: EndPlayer) => boolean = () => true): void => {
      let best: EndPlayer | null = null;
      for (const e of list) if (!e.title && ok(e) && (!best || pick(e, best))) best = e;
      if (best) best.title = title;
    };
    if (list.length === 1) list[0].title = list[0].net >= 0 ? 'One-Person Syndicate' : 'Solo Catastrophe';
    else {
      take('Team Saviour', (a, b) => a.net > b.net, (a) => a.net > 0);
      take('Financial Disaster', (a, b) => a.net < b.net, (a) => a.net < 0);
      const big = this.team.bigWin?.name;
      take('Luckiest Paws', () => false, (a) => a.name === big);
      take('Button Masher', (a, b) => a.bets > b.bets, (a) => a.bets > 0);
      take('Professional Spectator', (a, b) => a.bets < b.bets);
      for (const e of list) if (!e.title) e.title = e.net >= 0 ? 'Quietly Competent' : 'Innocent Bystander';
    }
    let favorite: GameId | null = null;
    let most = 0;
    for (const g of Object.keys(this.team.games) as GameId[]) if (this.team.games[g] > most) { most = this.team.games[g]; favorite = g; }
    return { ending, bank: this.core.bank, day: this.core.day, biggestWin: this.team.bigWin, worstBet: this.team.worst, favorite, players: list };
  }
  private toLobby(): void {
    const c = this.core;
    this.stations = [];
    this.ghosts = [];
    c.phase = 'lobby'; c.day = 0; c.floor = 0; c.bank = CFG.startBank; c.quota = 0; c.tickets = 0; c.stakes = 0;
    c.games = []; c.end = null; c.paid = null; c.flip = null; c.votes = {}; c.shop = []; c.nextExtra = 0; c.won = [];
    for (const p of this.all()) {
      if (!p.conn) { this.remove(p); continue; }
      p.ready = false; p.items = []; p.st = -1; p.stats = newStats();
    }
    this.sendSnap();
  }

  /** Call about 10 times per second. All timers compare timestamps, so a throttled tab only gets coarser, never wrong. */
  tick(): void {
    const now = this.io.now();
    const c = this.core;
    switch (c.phase) {
      case 'briefing':
        if (now >= c.phaseEnd) this.setPhase('casino', CFG.time.casino);
        break;
      case 'casino':
        for (const st of this.stations) st.tick(now);
        if (now >= c.phaseEnd) {
          this.setPhase('closing', CFG.time.closing); // no new bets; active rounds get up to 20 s
          for (const st of this.stations) st.closing();
        }
        break;
      case 'closing':
        for (const st of this.stations) st.tick(now);
        if (now >= c.phaseEnd || !this.stations.some((st) => st.active())) this.toPayment();
        break;
      case 'payment':
        if (now >= c.phaseEnd) this.afterPayment();
        break;
      case 'shop': {
        const conn = this.connected();
        if (now >= c.phaseEnd || (conn.length > 0 && conn.every((p) => c.shopReady.includes(p.slot)))) this.startDay(c.day + 1);
        break;
      }
      case 'vote': {
        const conn = this.connected();
        if (now >= c.phaseEnd || (conn.length > 0 && conn.every((p) => c.votes[p.slot]))) this.resolveVote();
        break;
      }
      case 'flip':
        if (now >= c.phaseEnd) this.finish(c.flip?.win ? 'legendary' : 'ruined');
        break;
    }
    // A disconnected guest keeps the seat for 60 s.
    for (const p of this.all()) {
      if (!p.conn && p.lostAt && now - p.lostAt >= CFG.net.rejoinMs) {
        this.feed(`${p.name} did not come back`, 'info');
        this.remove(p);
      }
    }
    this.flush();
    if (this.posDirty && now - this.lastPos >= 1000 / CFG.net.posHz - 5) {
      this.lastPos = now;
      this.posDirty = false;
      this.broadcast({ t: 'pos', p: this.connected().map((p) => [p.slot, Math.round(p.x), Math.round(p.y)]) });
    }
    if (now - this.lastSnap >= CFG.net.snapshotMs) {
      this.lastSnap = now;
      this.sendSnap();
    }
  }

  /** The host is closing the room. */
  shutdown(): void { this.broadcast({ t: 'bye', reason: 'host-left' }); }

  // ------------------------------------------------------------ test / debug access
  debug(): { players: (P | null)[]; stations: Station[]; snapshot: Snapshot } {
    return { players: this.players, stations: this.stations, snapshot: this.snapshot() };
  }
}

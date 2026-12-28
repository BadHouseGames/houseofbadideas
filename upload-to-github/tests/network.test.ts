// HostSession + GameClient over the in-memory Transport: the same code path a
// browser uses, minus WebRTC. Timers are faked, message delivery is the real
// asynchronous (microtask) delivery of MemoryTransport.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CFG, type GameId } from '../src/config';
import { NET } from '../src/netconfig';
import { GameClient } from '../src/net/client';
import { HostSession } from '../src/net/session';
import { MemoryTransport, TransportError, type GuestHandlers, type GuestLink } from '../src/net/transport';
import { STATION_POS, type SavedRun } from '../src/shared/protocol';
import { ScriptRng, gamesScript, minesScript, slotStrip } from './helpers';

const CODE = 'ROOM7';
const GAMES: GameId[] = ['slots', 'mines', 'roulette', 'tower', 'hilo', 'plinko'];
const clock = (): number => Date.now();
const flush = async (): Promise<void> => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
const pidOf = (i: number): string => ('netplayer' + String(i).padStart(3, '0') + 'abcdefghij').slice(0, 20);

/** What the test can do to one guest's network link. */
interface Wire {
  link: GuestLink | null;
  handlers: GuestHandlers | null;
  /** While true every (re)connection attempt fails. */
  offline: boolean;
  /** Number of the link (1 = first connection) on which everything the host sends is lost; 0 = none. */
  deafLink: number;
  inbox: any[];
  opens: number;
}
interface Room {
  transport: MemoryTransport;
  session: HostSession;
  rng: ScriptRng;
  saves: (SavedRun | null)[];
  clients: GameClient[];
  wires: Wire[];
  /** Advance fake time, ticking the host every `every` ms and letting messages flow. */
  step(ms: number, every?: number): Promise<void>;
  addGuest(i: number, pid?: string): Promise<GameClient>;
  /** Cut a guest's link the way a dead Wi-Fi does: both ends notice. */
  drop(i: number, stayOffline?: boolean): Promise<void>;
  /** Host starts and the briefing passes. */
  open(): Promise<void>;
  /** Walk a client to a station and sit down. */
  seat(i: number, station: number): Promise<void>;
}

let rooms: Room[] = [];

async function makeRoom(n: number): Promise<Room> {
  const transport = new MemoryTransport();
  const rng = new ScriptRng();
  const saves: (SavedRun | null)[] = [];
  const session = await HostSession.open(transport, { autoTick: false, now: clock, rng, code: CODE, save: (s) => saves.push(s) });
  const clients: GameClient[] = [];
  const wires: Wire[] = [];
  const room: Room = {
    transport, session, rng, saves, clients, wires,
    async step(ms, every = 100) {
      for (let t = 0; t < ms; t += every) {
        await vi.advanceTimersByTimeAsync(every);
        session.tick();
        await flush();
      }
    },
    async addGuest(i, pid = pidOf(i)) {
      const w: Wire = { link: null, handlers: null, offline: false, deafLink: 0, inbox: [], opens: 0 };
      wires[i] = w;
      const c = new GameClient(async (h) => {
        if (w.offline) throw new TransportError('network', 'offline');
        const my = w.opens + 1;
        const wrapped: GuestHandlers = {
          onMessage: (d) => { if (w.deafLink === my) return; w.inbox.push(d); h.onMessage(d); },
          onClose: () => h.onClose(),
        };
        const link = await transport.join(CODE, wrapped);
        w.link = link; w.handlers = wrapped; w.opens++;
        return link;
      }, { name: 'Guest' + i, color: i % 8, animal: (i * 3) % 8 }, pid, clock);
      clients[i] = c;
      await c.connect();
      await flush();
      return c;
    },
    async drop(i, stayOffline = false) {
      const w = wires[i];
      w.offline = stayOffline;
      const { link, handlers } = w;
      w.link = null;
      link?.close();
      handlers?.onClose();
      await flush();
    },
    async open() {
      rng.push(...gamesScript(GAMES));
      const a = await clients[0].act('start');
      expect(a).toEqual({ ok: true, err: undefined });
      await room.step(CFG.time.briefing * 1000);
      expect(session.engine.core.phase).toBe('casino');
      expect(session.engine.core.games).toEqual(GAMES);
    },
    async seat(i, station) {
      clients[i].sendPos(STATION_POS[station].x, STATION_POS[station].y);
      const a = await clients[i].act('join', { i: station });
      expect(a.ok, a.err).toBe(true);
    },
  };
  wires[0] = { link: null, handlers: null, offline: false, deafLink: 0, inbox: [], opens: 1 };
  const host = new GameClient(session.joinLocal, { name: 'Host', color: 0, animal: 0 }, pidOf(0), clock);
  clients[0] = host;
  await host.connect();
  await flush();
  for (let i = 1; i < n; i++) await room.addGuest(i);
  await flush();
  rooms.push(room);
  return room;
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
  rooms = [];
});
afterEach(async () => {
  for (const r of rooms) {
    for (const c of r.clients) c?.close();
    r.session.close();
  }
  await vi.advanceTimersByTimeAsync(500);
  vi.clearAllTimers();
  vi.useRealTimers();
});

const coreOf = (c: GameClient): any => JSON.parse(JSON.stringify(c.core));

// =====================================================================================
describe('lobby', () => {
  it('8 clients (the host locally + 7 over the transport) reach the lobby and see the same room', async () => {
    const r = await makeRoom(8);
    expect(r.session.code).toBe(CODE);
    expect(r.clients).toHaveLength(8);
    expect(r.clients.map((c) => c.status)).toEqual(new Array(8).fill('online'));
    expect(r.clients.map((c) => c.slot)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    await r.step(200);
    const ref = coreOf(r.clients[0]);
    expect(ref).toMatchObject({ code: CODE, phase: 'lobby', bank: 1000, day: 0 });
    for (const c of r.clients) {
      expect(c.players).toHaveLength(8);
      expect(c.players.map((p) => p.name)).toEqual(['Host', 'Guest1', 'Guest2', 'Guest3', 'Guest4', 'Guest5', 'Guest6', 'Guest7']);
      expect(c.players.filter((p) => p.host).map((p) => p.slot)).toEqual([0]);
      expect(c.players.every((p) => p.conn)).toBe(true);
      expect(coreOf(c)).toEqual(ref);
      expect(c.core!.bank).toBe(1000);
      expect(c.me()?.slot).toBe(c.slot);
    }
  });

  it('a 9th client is rejected with reason "full" and a clear text; the 8 inside are not disturbed', async () => {
    const r = await makeRoom(8);
    const ninth = await r.addGuest(8);
    expect(ninth.status).toBe('closed');
    expect(ninth.closeReason).toBe('full');
    expect(ninth.closeText).toMatch(/full/i);
    expect(ninth.closeText).toContain('8');
    expect(ninth.slot).toBe(-1);
    expect(await ninth.act('start')).toEqual({ ok: false, err: 'Disconnected' });
    await r.step(15_000); // and it does not keep knocking
    expect(r.wires[8].opens).toBe(1);
    expect(r.session.engine.debug().players.filter(Boolean)).toHaveLength(8);
    for (const c of r.clients.slice(0, 8)) { expect(c.status).toBe('online'); expect(c.players).toHaveLength(8); }
    // when somebody leaves, the place is free again
    r.clients[5].close();
    await r.step(200);
    const late = await r.addGuest(9);
    expect(late.status).toBe('online');
    expect(late.slot).toBe(5);
  });

  it('solo play: the host alone can start a run and bet', async () => {
    const r = await makeRoom(1);
    await r.open();
    const host = r.clients[0];
    expect(host.core).toMatchObject({ phase: 'casino', day: 1, bank: 1000, quota: CFG.quotas[0] });
    await r.seat(0, 0);
    r.rng.push(slotStrip(0), slotStrip(0), slotStrip(0));
    expect((await host.game('spin', { amt: 100 })).ok).toBe(true);
    expect(host.core!.bank).toBe(900);
    await r.step(2100);
    expect(host.core!.bank).toBe(1400);
  });

  it('only the host can start or kick; a kicked client is closed with reason "kicked" and cannot come back', async () => {
    const r = await makeRoom(4);
    expect(await r.clients[1].act('start')).toMatchObject({ ok: false });
    expect(await r.clients[2].act('kick', { slot: 3 })).toMatchObject({ ok: false });
    expect(await r.clients[2].act('kick', { slot: 0 })).toMatchObject({ ok: false });
    await r.step(200);
    expect(r.clients[0].core!.phase).toBe('lobby');
    expect(r.clients[0].players).toHaveLength(4);

    expect(await r.clients[0].act('kick', { slot: 2 })).toMatchObject({ ok: true });
    await r.step(200);
    expect(r.clients[2].status).toBe('closed');
    expect(r.clients[2].closeReason).toBe('kicked');
    expect(r.clients[2].closeText).toMatch(/host/i);
    for (const i of [0, 1, 3]) {
      expect(r.clients[i].status).toBe('online');
      expect(r.clients[i].players.map((p) => p.slot)).toEqual([0, 1, 3]);
    }
    await r.step(10_000);
    expect(r.wires[2].opens).toBe(1); // no automatic retry after a kick
    const again = await r.addGuest(2); // same identity, new connection
    expect(again.status).toBe('closed');
    expect(again.closeReason).toBe('kicked');
    expect(r.clients[0].players).toHaveLength(3);
    const other = await r.addGuest(4); // somebody else may take the seat
    expect(other.status).toBe('online');
    expect(other.slot).toBe(2);
  });

  it('profile changes and ready flags are shared in the lobby', async () => {
    const r = await makeRoom(3);
    expect((await r.clients[1].act('profile', { name: '  <i>Zoë</i>  ', color: 5, animal: 6 })).ok).toBe(true);
    expect((await r.clients[2].act('ready', { v: true })).ok).toBe(true);
    await r.step(100);
    for (const c of r.clients) {
      expect(c.player(1)).toMatchObject({ color: 5, animal: 6 });
      expect(c.player(1)!.name).not.toMatch(/[<>]/);
      expect(c.player(2)!.ready).toBe(true);
    }
  });

  it('the same identity in a second tab replaces the first one (same slot)', async () => {
    const r = await makeRoom(3);
    const first = r.clients[2];
    const second = await r.addGuest(7, pidOf(2));
    await r.step(200);
    expect(second.status).toBe('online');
    expect(second.slot).toBe(2);
    expect(first.status).toBe('closed');
    expect(first.closeReason).toBe('replaced');
    expect(first.closeText.length).toBeGreaterThan(10);
    expect(r.clients[0].players).toHaveLength(3);
  });

  it('joining a room that does not exist fails with a clear transport error', async () => {
    const t = new MemoryTransport();
    const c = new GameClient((h) => t.join('NOPE1', h), { name: 'X', color: 0, animal: 0 }, pidOf(1), clock);
    await expect(c.connect()).rejects.toMatchObject({ kind: 'not-found' });
    c.close();
    const s1 = await HostSession.open(t, { autoTick: false, code: 'SAME1' });
    await expect(HostSession.open(t, { autoTick: false, code: 'SAME1' })).rejects.toMatchObject({ kind: 'code-taken' });
    // without a fixed code the host simply gets another one
    const s2 = await HostSession.open(t, { autoTick: false });
    expect(s2.code).toMatch(/^[A-Z2-9]{5}$/);
    expect(s2.code).not.toBe('SAME1');
    s1.close(); s2.close();
  });
});

// =====================================================================================
describe('playing over the network', () => {
  it('a burst of simultaneous bets from all 8 clients: one at a time on the host, and everybody converges', async () => {
    const r = await makeRoom(8);
    await r.open();
    for (let i = 0; i < 8; i++) await r.seat(i, 0);
    // everyone bets the maximum they can see ($500) at the same moment
    const res = await Promise.all(r.clients.map((c) => c.game('spin', { amt: c.core!.maxBet })));
    expect(res.filter((x) => x.ok)).toHaveLength(1);
    for (const x of res.filter((y) => !y.ok)) expect(x.err).toMatch(/maximum/i);
    await flush();
    const engine = r.session.engine;
    expect([engine.core.bank, engine.core.stakes]).toEqual([500, 500]);
    // a second burst of small bets while the first reel still spins
    const res2 = await Promise.all(r.clients.map((c) => c.game('spin', { amt: 10 })));
    expect(res2.filter((x) => x.ok)).toHaveLength(7); // the first winner's machine is busy
    await flush();
    expect([engine.core.bank, engine.core.stakes]).toEqual([430, 570]);
    const sameEverywhere = (): void => {
      const ref = JSON.parse(JSON.stringify(engine.core));
      const pl = JSON.parse(JSON.stringify(r.clients[0].players));
      const st = JSON.parse(JSON.stringify(engine.debug().snapshot.stations));
      for (const c of r.clients) {
        expect(coreOf(c)).toEqual(ref);
        expect(JSON.parse(JSON.stringify(c.players))).toEqual(pl);
        expect(JSON.parse(JSON.stringify(c.stations))).toEqual(st);
      }
    };
    sameEverywhere();
    expect(r.clients[3].core).toMatchObject({ bank: 430, stakes: 570, phase: 'casino', day: 1 });
    await r.step(2200);
    expect(engine.core.stakes).toBe(0);
    expect(engine.core.bank).toBeGreaterThanOrEqual(430);
    sameEverywhere();
    // a third burst mixing valid and invalid amounts
    const amounts = [10, -5, 10, 1e9, 10, 0, 10, 10.5];
    const before = engine.core.bank;
    const res3 = await Promise.all(r.clients.map((c, i) => c.game('spin', { amt: amounts[i] })));
    expect(res3.map((x) => x.ok)).toEqual([true, false, true, false, true, false, true, false]);
    await flush();
    expect(engine.core.bank).toBe(before - 40);
    sameEverywhere();
    await r.step(6000); // includes the periodic full snapshot
    sameEverywhere();
  });

  it('duplicate delivery on the wire: the same raw action sent twice is applied once', async () => {
    const r = await makeRoom(3);
    await r.open();
    await r.seat(1, 0);
    const msg = { t: 'act', id: 'wire-dup-000001', k: 'game', a: 'spin', amt: 50 };
    r.rng.push(slotStrip(1), slotStrip(1), slotStrip(1));
    r.clients[1].raw(msg);
    r.clients[1].raw(msg);
    r.clients[1].raw({ ...msg });
    await flush();
    expect(r.session.engine.core.bank).toBe(950);
    expect(r.session.engine.core.stakes).toBe(50);
    const acks = r.wires[1].inbox.filter((m) => m.t === 'ack' && m.id === msg.id);
    expect(acks.length).toBeGreaterThanOrEqual(1);
    for (const a of acks) expect(a).toEqual({ t: 'ack', id: msg.id, ok: true }); // every copy gets the same answer
    await r.step(2100);
    r.clients[1].raw(msg);
    await flush();
    for (const c of r.clients) expect(c.core!.bank).toBe(950 + 500); // one spin, one 10x payout
    expect(r.rng.ints).toEqual([]);
  });

  it('positions are relayed to the other players about 10 times per second and clamped to the map', async () => {
    const r = await makeRoom(4);
    await r.open();
    const mover = r.clients[2];
    const before = r.wires[3].inbox.filter((m) => m.t === 'pos').length;
    for (let ms = 0; ms < 1000; ms += 20) { // the client moves every 20 ms; the host is ticked just as often
      mover.sendPos(400 + ms / 5, 300);
      await r.step(20, 20);
    }
    const got = r.wires[3].inbox.filter((m) => m.t === 'pos').length - before;
    expect(got).toBeGreaterThanOrEqual(8);
    expect(got).toBeLessThanOrEqual(11);
    for (const i of [0, 1, 3]) {
      const m = r.clients[i].movers.get(2)!;
      expect(m.tx).toBeGreaterThanOrEqual(570); // last sent x is 596; the relay may lag one 100 ms beat (20 px)
      expect(m.tx).toBeLessThanOrEqual(596);
      expect(m.ty).toBe(300);
    }
    mover.sendPos(99_999, -500);
    await r.step(200);
    for (const i of [0, 1, 3]) {
      const m = r.clients[i].movers.get(2)!;
      expect(m.tx).toBeLessThanOrEqual(CFG.map.w);
      expect(m.tx).toBeGreaterThan(CFG.map.w - 100);
      expect(m.ty).toBeGreaterThanOrEqual(0);
      expect(m.ty).toBeLessThan(100);
    }
    // nobody moves: nothing is sent
    const idle = r.wires[3].inbox.filter((m) => m.t === 'pos').length;
    await r.step(1000);
    expect(r.wires[3].inbox.filter((m) => m.t === 'pos').length).toBe(idle);
  });

  it('ping and host-clock estimate work', async () => {
    const r = await makeRoom(2);
    await r.step(5000);
    for (const c of r.clients) {
      expect(c.ping).toBeGreaterThanOrEqual(0);
      expect(c.ping).toBeLessThan(50);
      expect(Math.abs(c.hostNow() - Date.now())).toBeLessThan(50);
    }
    expect(r.wires[1].inbox.some((m) => m.t === 'pong')).toBe(true);
  });

  it('a whole day over the network: every client follows the phases, the run is saved, the shop closes when all are ready', async () => {
    const r = await makeRoom(3);
    const phases: string[][] = [['lobby'], ['lobby'], ['lobby']];
    r.clients.forEach((c, i) => c.on('state', () => { const p = c.core!.phase; if (phases[i][phases[i].length - 1] !== p) phases[i].push(p); }));
    await r.open();
    await r.seat(2, 0);
    r.rng.push(slotStrip(0), slotStrip(0), slotStrip(0));
    expect((await r.clients[2].game('spin', { amt: 100 })).ok).toBe(true);
    await r.step(CFG.time.casino * 1000 + 3000, 500);
    for (const c of r.clients) expect(c.core).toMatchObject({ phase: 'payment', bank: 1400 - CFG.quotas[0], tickets: 4 });
    expect(r.saves).toEqual([]);
    await r.step(CFG.time.payment * 1000, 500);
    for (const c of r.clients) { expect(c.core!.phase).toBe('shop'); expect(c.core!.shop).toHaveLength(4); }
    expect(r.saves).toHaveLength(1);
    expect(r.saves[0]).toMatchObject({ v: 1, day: 2, bank: 1400 - CFG.quotas[0], tickets: 4 });
    expect(Object.keys(r.saves[0]!.players).sort()).toEqual([pidOf(0), pidOf(1), pidOf(2)].sort());
    for (const c of r.clients) expect((await c.act('shopReady', { v: true })).ok).toBe(true);
    await r.step(200);
    for (const c of r.clients) expect(c.core).toMatchObject({ phase: 'briefing', day: 2, quota: CFG.quotas[1] });
    for (const p of phases) expect(p).toEqual(['lobby', 'briefing', 'casino', 'closing', 'payment', 'shop', 'briefing']);
    // nobody was dropped for silence during those five minutes
    expect(r.clients.map((c) => c.status)).toEqual(['online', 'online', 'online']);
    expect(r.wires.map((w) => w.opens)).toEqual([1, 1, 1]);
  });

  it('a guest who joins in the middle of a run gets the full state at once', async () => {
    const r = await makeRoom(2);
    await r.open();
    await r.seat(1, 1);
    r.rng.push(...minesScript([0, 1, 2]));
    expect((await r.clients[1].game('start', { amt: 100, mines: 3 })).ok).toBe(true);
    const late = await r.addGuest(2);
    expect(late.status).toBe('online');
    expect(late.core).toMatchObject({ phase: 'casino', bank: 900, stakes: 100, day: 1 });
    expect(late.players).toHaveLength(3);
    expect(late.stations).toHaveLength(6);
    expect(late.stations[1].ses[1]).toMatchObject({ a: 100, over: null });
    expect(JSON.stringify(r.wires[2].inbox)).not.toContain('"mines":['); // and no secrets with it
  });
});

// =====================================================================================
describe('disconnection and reconnection', () => {
  it('a guest drops during a bet: the bet resolves by the safe default; the guest returns to the same slot with items intact', async () => {
    const r = await makeRoom(4);
    await r.open();
    const engine = r.session.engine;
    await r.seat(3, 1);
    engine.debug().players[3]!.items.push({ id: 'coffee', armed: false }, { id: 'sock', armed: false });
    r.rng.push(...minesScript([0, 1, 2]));
    expect((await r.clients[3].game('start', { amt: 100, mines: 3 })).ok).toBe(true);
    expect((await r.clients[3].game('pick', { i: 7 })).ok).toBe(true);
    expect((await r.clients[3].game('pick', { i: 8 })).ok).toBe(true);
    expect(engine.core.bank).toBe(900);
    const statuses: string[] = [];
    r.clients[3].on('status', (s: string) => statuses.push(s));

    await r.drop(3, true);
    await r.step(100);
    expect(r.clients[3].status).toBe('reconnecting');
    // safe default for Mines: cash out what was earned (two safe tiles with 3 mines = 1.25x)
    expect(engine.core.bank).toBe(1025);
    expect(engine.core.stakes).toBe(0);
    for (const i of [0, 1, 2]) {
      expect(r.clients[i].core!.bank).toBe(1025);
      expect(r.clients[i].player(3)).toMatchObject({ conn: false, st: -1 });
      expect(r.clients[i].stations[1].ses[3].over).toMatchObject({ auto: true, paid: 125 });
    }
    // 40 s later the Wi-Fi is back: the client's own retry loop gets it in
    await r.step(40_000, 500);
    expect(r.clients[3].status).toBe('reconnecting');
    expect(engine.debug().players[3]).toBeTruthy(); // the seat is being held
    r.wires[3].offline = false;
    await r.step(3000, 500);
    expect(r.clients[3].status).toBe('online');
    expect(statuses).toEqual(['reconnecting', 'online']);
    expect(r.clients[3].slot).toBe(3);
    expect(r.clients[3].me()).toMatchObject({ slot: 3, name: 'Guest3', conn: true });
    expect(r.clients[3].me()!.items).toEqual([{ id: 'coffee', armed: false }, { id: 'sock', armed: false }]);
    expect(r.clients[3].core).toMatchObject({ bank: 1025, phase: 'casino' });
    for (const i of [0, 1, 2]) expect(r.clients[i].player(3)!.conn).toBe(true);
    expect(r.clients[0].players).toHaveLength(4);
    // and it can play again
    await r.seat(3, 0);
    expect((await r.clients[3].game('spin', { amt: 10 })).ok).toBe(true);
  });

  it('dropping with an untouched game refunds the stake; chips on a shared table stay and are paid', async () => {
    const r = await makeRoom(3);
    await r.open();
    await r.seat(1, 1);
    await r.seat(2, 2);
    expect((await r.clients[1].game('start', { amt: 200, mines: 5 })).ok).toBe(true);
    expect((await r.clients[2].game('bet', { key: 'n11', amt: 20 })).ok).toBe(true);
    expect(r.session.engine.core.bank).toBe(780);
    await r.drop(1, true);
    await r.drop(2, true);
    await r.step(100);
    expect(r.session.engine.core.bank).toBe(980); // mines refunded, the roulette chip is still down
    expect(r.session.engine.core.stakes).toBe(20);
    r.rng.push(11);
    await r.step(10_000 + CFG.roulette.spinSeconds * 1000 + 1000, 500);
    expect(r.clients[0].core!.bank).toBe(980 + 720);
    expect(r.clients[0].core!.stakes).toBe(0);
  });

  it('after 60 s the slot is freed; the late returner is a new player', async () => {
    const r = await makeRoom(3);
    await r.open();
    r.session.engine.debug().players[2]!.items.push({ id: 'bribe', armed: false });
    await r.drop(2, true);
    await r.step(59_000, 500);
    expect(r.session.engine.debug().players[2]).toBeTruthy();
    expect(r.clients[0].players).toHaveLength(3);
    await r.step(1500, 500);
    expect(r.session.engine.debug().players[2]).toBeNull();
    for (const i of [0, 1]) expect(r.clients[i].players.map((p) => p.slot)).toEqual([0, 1]);
    // the client itself gave up as well and says why
    await r.step(3000, 500);
    expect(r.clients[2].status).toBe('closed');
    expect(r.clients[2].closeReason).toBe('lost');
    expect(r.clients[2].closeText).toMatch(/connection/i);
    const opens = r.wires[2].opens;
    await r.step(10_000, 500);
    expect(r.wires[2].opens).toBe(opens);
    // coming back later with the same identity: a fresh player without the old items
    const back = await r.addGuest(2);
    expect(back.status).toBe('online');
    expect(back.slot).toBe(2);
    expect(back.me()!.items).toEqual([]);
    expect(r.clients[0].players).toHaveLength(3);
  });

  it('an action whose answer was lost with the link is re-sent after the rejoin and applied exactly once', async () => {
    const r = await makeRoom(2);
    await r.open();
    await r.seat(1, 0);
    r.rng.push(slotStrip(2), slotStrip(2), slotStrip(2));
    r.wires[1].deafLink = 1; // on this link the host hears the guest, the guest hears nothing
    const pending = r.clients[1].game('spin', { amt: 40 });
    await flush();
    expect(r.session.engine.core.bank).toBe(960); // the host did take the bet
    let answer: any = null;
    void pending.then((x) => { answer = x; });
    await flush();
    expect(answer).toBeNull();
    await r.drop(1); // the link dies; the client reconnects right away
    await flush();
    expect(r.clients[1].status).toBe('online');
    expect(r.wires[1].opens).toBe(2);
    expect(answer).toEqual({ ok: true, err: undefined }); // the re-sent action got the original answer
    expect(r.session.engine.core.bank).toBe(960); // and was not applied a second time
    expect(r.session.engine.core.stakes).toBe(40);
    await r.step(2100);
    expect(r.clients[1].core!.bank).toBe(960 + 600);
  });

  it('a link that goes silent is noticed by both sides within about 10 s, and the client recovers by itself', async () => {
    const r = await makeRoom(3);
    await r.open();
    // 1) the host hears nothing from guest 2 any more (the guest's messages vanish)
    const realLink = r.wires[2].link!;
    const send = realLink.send;
    realLink.send = () => {};
    await r.step(NET.silenceMs + 1000, 500);
    realLink.send = send;
    // the host dropped that link (everybody saw the player go offline) ...
    expect(r.wires[1].inbox.some((m) => m.t === 'part' && Array.isArray(m.players) && m.players.some((p: any) => p.slot === 2 && !p.conn))).toBe(true);
    // ... the client noticed and rejoined with the same identity on a new link
    await r.step(3000, 500);
    expect(r.wires[2].opens).toBe(2);
    expect(r.clients[2].status).toBe('online');
    expect(r.clients[2].slot).toBe(2);
    expect(r.clients[0].player(2)!.conn).toBe(true);
    // 2) the guest hears nothing from the host any more
    r.wires[1].deafLink = 1;
    await r.step(NET.silenceMs + 2500, 500);
    await r.step(3000, 500);
    expect(r.wires[1].opens).toBe(2); // it reconnected on its own
    expect(r.clients[1].status).toBe('online');
    expect(r.clients[1].slot).toBe(1);
    expect(r.clients[0].players.filter((p) => p.conn)).toHaveLength(3);
  });

  it('a link that opens but never answers does not hang the client forever', async () => {
    const dead: GuestLink = { send: () => {}, close: () => {} };
    let opens = 0;
    const c = new GameClient(async () => { opens++; return dead; }, { name: 'Lonely', color: 0, animal: 0 }, pidOf(1), clock);
    await c.connect();
    expect(c.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(NET.silenceMs + 2500);
    expect(c.status).toBe('reconnecting');
    expect(opens).toBeGreaterThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(CFG.net.rejoinMs + NET.silenceMs + 5000);
    expect(c.status).toBe('closed');
    expect(c.closeReason).toBe('lost');
    expect(c.closeText.length).toBeGreaterThan(10);
    const n = opens;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(opens).toBe(n);
  });
});

// =====================================================================================
describe('host exit', () => {
  it('when the host closes the room every guest ends "closed" with reason "host-left" and a clear text', async () => {
    const r = await makeRoom(8);
    await r.open();
    await r.seat(4, 0);
    expect((await r.clients[4].game('spin', { amt: 10 })).ok).toBe(true);
    const pending = r.clients[5].act('join', { i: 0 }); // something still in flight
    r.session.close();
    await flush();
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    for (let i = 1; i < 8; i++) {
      const c = r.clients[i];
      expect(c.status, 'guest ' + i).toBe('closed');
      expect(c.closeReason).toBe('host-left');
      expect(c.closeText).toMatch(/host/i);
      expect(c.closeText).toMatch(/closed|left/i);
      expect(c.closeText.length).toBeGreaterThan(30);
    }
    expect((await pending).ok).toBe(false);
    // nobody tries to reconnect to a room that is gone, and the code is free again
    const opens = r.wires.map((w) => w.opens);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.wires.map((w) => w.opens)).toEqual(opens);
    expect(await r.clients[3].act('ready', { v: true })).toEqual({ ok: false, err: 'Disconnected' });
    const c = new GameClient((h) => r.transport.join(CODE, h), { name: 'Late', color: 0, animal: 0 }, pidOf(9), clock);
    await expect(c.connect()).rejects.toMatchObject({ kind: 'not-found' });
    c.close();
    const again = await HostSession.open(r.transport, { autoTick: false, code: CODE });
    expect(again.code).toBe(CODE);
    again.close();
  });

  it('the run saved at the end of the last completed day can be resumed in a new room by the same people', async () => {
    const r = await makeRoom(3);
    await r.open();
    r.session.engine.core.bank = 5000;
    r.session.engine.debug().players[1]!.items.push({ id: 'insurance', armed: true });
    await r.step(CFG.time.casino * 1000 + CFG.time.payment * 1000 + 4000, 500);
    expect(r.clients[1].core!.phase).toBe('shop');
    const save = r.saves[0]!;
    expect(save).toMatchObject({ day: 2, bank: 5000 - CFG.quotas[0], tickets: 3 });
    r.session.close();
    await vi.advanceTimersByTimeAsync(300);
    expect(r.clients[1].closeReason).toBe('host-left');

    // the host creates a new room from the save; guest 1 comes back with the same identity
    const t2 = new MemoryTransport();
    const s2 = await HostSession.open(t2, { autoTick: false, now: clock, code: 'ROOM8', resume: JSON.parse(JSON.stringify(save)) });
    const host = new GameClient(s2.joinLocal, { name: 'Host', color: 0, animal: 0 }, pidOf(0), clock);
    await host.connect();
    const g1 = new GameClient((h) => t2.join('ROOM8', h), { name: 'Guest1', color: 1, animal: 3 }, pidOf(1), clock);
    await g1.connect();
    await flush();
    expect(host.core!.resume).toEqual({ day: 2, bank: 5000 - CFG.quotas[0] });
    expect(g1.me()!.items).toEqual([{ id: 'insurance', armed: true }]);
    expect((await g1.act('start')).ok).toBe(false);
    expect((await host.act('start')).ok).toBe(true);
    await flush();
    expect(g1.core).toMatchObject({ phase: 'briefing', day: 2, bank: 5000 - CFG.quotas[0], tickets: 3, quota: CFG.quotas[1] });
    host.close(); g1.close(); s2.close();
  });
});

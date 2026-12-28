// GameClient: one per player (the host's own player uses it too, over a local
// link). It mirrors the host state, sends intentions with unique ids, measures
// ping / clock offset and rejoins with the same identity after a drop.

import { CFG } from '../config';
import { NET } from '../netconfig';
import { randomId } from '../shared/rng';
import { PROTOCOL_VERSION, isObj, type Core, type PubPlayer } from '../shared/protocol';
import type { GuestHandlers, GuestLink } from './transport';

export interface Profile { name: string; color: number; animal: number }
export type ClientStatus = 'connecting' | 'online' | 'reconnecting' | 'closed';
export interface ActResult { ok: boolean; err?: string }
export interface Mover { x: number; y: number; fx: number; fy: number; tx: number; ty: number; t0: number }

type Listener = (...a: any[]) => void;

export class GameClient {
  core: Core | null = null;
  players: PubPlayer[] = [];
  stations: any[] = [];
  slot = -1;
  status: ClientStatus = 'connecting';
  closeReason = '';
  closeText = '';
  ping = 0;
  /** host clock minus local clock, in ms */
  offset = 0;
  movers = new Map<number, Mover>();

  private link: GuestLink | null = null;
  private listeners = new Map<string, Listener[]>();
  private pending = new Map<string, { msg: any; resolve: (r: ActResult) => void; tries: number; timer: any }>();
  private pingTimer: any = null;
  private lastHeard = 0;
  private lostAt = 0;
  private bestRtt = Infinity;
  private dead = false;

  constructor(
    private connectFn: (h: GuestHandlers) => Promise<GuestLink>,
    public profile: Profile,
    public pid: string,
    private clock: () => number = () => Date.now(),
  ) {}

  on(evt: 'state' | 'ev' | 'status', fn: Listener): void {
    const l = this.listeners.get(evt) || [];
    l.push(fn);
    this.listeners.set(evt, l);
  }
  private emit(evt: string, ...a: any[]): void { for (const fn of this.listeners.get(evt) || []) fn(...a); }
  private setStatus(s: ClientStatus): void { this.status = s; this.emit('status', s); }

  hostNow(): number { return this.clock() + this.offset; }
  me(): PubPlayer | null { return this.players.find((p) => p.slot === this.slot) || null; }
  player(slot: number): PubPlayer | null { return this.players.find((p) => p.slot === slot) || null; }

  /** First connection. Throws if the room cannot be reached. */
  async connect(): Promise<void> {
    this.setStatus('connecting');
    await this.open();
    if (!this.pingTimer) this.pingTimer = setInterval(() => this.beat(), CFG.net.pingMs);
  }
  private async open(): Promise<void> {
    const link = await this.connectFn({
      onMessage: (d) => this.onMessage(d),
      onClose: () => { if (this.link === link) this.onLost(); },
    });
    this.link = link;
    this.lastHeard = this.clock();
    link.send({ t: 'hello', v: PROTOCOL_VERSION, pid: this.pid, name: this.profile.name, color: this.profile.color, animal: this.profile.animal });
    this.sendPing();
  }

  private onLost(): void {
    if (this.dead || this.status === 'closed') return;
    this.link = null;
    if (this.status !== 'reconnecting') {
      this.lostAt = this.clock();
      this.setStatus('reconnecting');
      this.retry();
    } else {
      // A link that opened and died again before the host welcomed us: wait, do not spin.
      setTimeout(() => this.retry(), 2500);
    }
  }
  private retry(): void {
    if (this.dead || this.status !== 'reconnecting' || this.link) return;
    if (this.clock() - this.lostAt > CFG.net.rejoinMs) return this.finish('lost', 'Connection lost. The host may have closed the room.');
    this.open().catch(() => setTimeout(() => this.retry(), 2500));
  }
  private finish(reason: string, text: string): void {
    this.closeReason = reason;
    this.closeText = text;
    this.dead = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.resolve({ ok: false, err: 'Disconnected' }); }
    this.pending.clear();
    const l = this.link;
    this.link = null;
    try { l?.close(); } catch { /* ignore */ }
    this.setStatus('closed');
  }
  /** Leave the room on purpose. */
  close(): void { this.finish('left', ''); }

  private beat(): void {
    if (this.dead) return;
    // Also while connecting / reconnecting: a link that opened but never answers must not hang forever.
    if (this.link && this.clock() - this.lastHeard > NET.silenceMs) {
      const l = this.link;
      this.link = null;
      try { l.close(); } catch { /* ignore */ }
      this.onLost();
      return;
    }
    this.sendPing();
  }
  private sendPing(): void { this.link?.send({ t: 'ping', c: this.clock(), rtt: Math.round(this.ping) }); }

  private onMessage(m: unknown): void {
    if (this.dead || !isObj(m)) return;
    this.lastHeard = this.clock();
    switch (m.t) {
      case 'welcome':
        this.slot = m.slot;
        this.bestRtt = Infinity;
        this.setStatus('online');
        // Anything that was in flight when the link dropped is re-sent with the SAME id: the host ignores duplicates.
        for (const p of this.pending.values()) this.link?.send(p.msg);
        break;
      case 'reject':
        this.finish(String(m.reason || 'rejected'), String(m.text || 'The host refused the connection.'));
        break;
      case 'bye': {
        const texts: Record<string, string> = {
          'host-left': 'The host left, so this room is closed. The run was saved on the host’s device at the end of the last completed day - ask them to create a new room and resume it.',
          kicked: 'The host removed you from the room.',
          replaced: 'You joined this room from another tab or device, so this one was disconnected.',
        };
        this.finish(String(m.reason), texts[String(m.reason)] || 'Disconnected by the host.');
        break;
      }
      case 'snap':
        this.core = m.core;
        this.players = m.players;
        this.stations = m.stations;
        this.emit('state', { core: true, players: true, st: 'all' });
        break;
      case 'part': {
        const ch: any = {};
        if (m.core) { this.core = m.core; ch.core = true; }
        if (m.players) { this.players = m.players; ch.players = true; }
        if (Array.isArray(m.st)) {
          ch.st = [];
          for (const s of m.st) { this.stations[s.i] = s.d; ch.st.push(s.i); }
        }
        this.emit('state', ch);
        break;
      }
      case 'pos':
        if (Array.isArray(m.p)) {
          const now = this.clock();
          for (const [slot, x, y] of m.p as [number, number, number][]) {
            const o = this.movers.get(slot);
            if (!o) this.movers.set(slot, { x, y, fx: x, fy: y, tx: x, ty: y, t0: now });
            else { o.fx = o.x; o.fy = o.y; o.tx = x; o.ty = y; o.t0 = now; }
          }
        }
        break;
      case 'pong':
        if (typeof m.c === 'number' && typeof m.h === 'number') {
          const now = this.clock();
          const rtt = Math.max(0, now - m.c);
          this.ping = this.ping ? this.ping * 0.7 + rtt * 0.3 : rtt;
          // The sample with the smallest round trip gives the best clock estimate.
          if (rtt <= this.bestRtt + 15) {
            this.bestRtt = Math.min(this.bestRtt, rtt);
            this.offset = m.h - (m.c + rtt / 2);
          }
        }
        break;
      case 'ack': {
        const p = this.pending.get(m.id);
        if (p) {
          clearTimeout(p.timer);
          this.pending.delete(m.id);
          p.resolve({ ok: !!m.ok, err: m.err });
        }
        break;
      }
      case 'ev':
        this.emit('ev', m);
        break;
    }
  }

  /** Send an intention. Every action carries a unique id; re-sends reuse it. */
  act(k: string, extra: Record<string, unknown> = {}): Promise<ActResult> {
    if (this.dead) return Promise.resolve({ ok: false, err: 'Disconnected' });
    const id = randomId(14);
    const msg = { t: 'act', id, k, ...extra };
    return new Promise((resolve) => {
      const entry = { msg, resolve, tries: 0, timer: null as any };
      const arm = (): void => {
        entry.timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          if (++entry.tries > 3) { this.pending.delete(id); resolve({ ok: false, err: 'No answer from the host' }); return; }
          this.link?.send(msg);
          arm();
        }, 2500);
      };
      this.pending.set(id, entry);
      this.link?.send(msg);
      arm();
    });
  }
  game(a: string, extra: Record<string, unknown> = {}): Promise<ActResult> { return this.act('game', { a, ...extra }); }
  sendPos(x: number, y: number): void { if (this.status === 'online') this.link?.send({ t: 'pos', x: Math.round(x), y: Math.round(y) }); }
  /** Test hook: send a raw message. */
  raw(msg: unknown): void { this.link?.send(msg); }
}

export function newPid(): string { return randomId(20); }

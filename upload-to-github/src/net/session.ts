// HostSession glues a Transport to the HostEngine: it opens the room, runs the
// tick loop, drops silent links and gives the host's own player a local link.

import { CFG } from '../config';
import { NET } from '../netconfig';
import { HostEngine } from '../host/engine';
import { cryptoRng, type Rng } from '../shared/rng';
import type { SavedRun } from '../shared/protocol';
import { TransportError, type GuestHandlers, type GuestLink, type HostLink, type Transport } from './transport';

export interface HostSessionOpts {
  resume?: SavedRun | null;
  save?: (run: SavedRun | null) => void;
  onNotice?: (text: string) => void;
  now?: () => number;
  rng?: Rng;
  /** Set false to drive tick() by hand (tests). */
  autoTick?: boolean;
  code?: string;
  /** Development/test hook: fixed games per floor. */
  forceGames?: import('../config').GameId[];
}

export function makeRoomCode(rng: Rng = cryptoRng()): string {
  let s = '';
  for (let i = 0; i < NET.codeLength; i++) s += NET.codeAlphabet[rng.int(NET.codeAlphabet.length)];
  return s;
}
export function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, NET.codeLength);
}

const LOCAL = 'local';
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

export class HostSession {
  engine!: HostEngine;
  code = '';
  private link!: HostLink;
  private localHandlers: GuestHandlers | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private seen = new Map<string, number>();
  private now: () => number;
  private closed = false;

  private constructor(private opts: HostSessionOpts) {
    this.now = opts.now || (() => Date.now());
  }

  static async open(transport: Transport, opts: HostSessionOpts = {}): Promise<HostSession> {
    const s = new HostSession(opts);
    const rng = opts.rng || cryptoRng();
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      const code = opts.code || makeRoomCode(rng);
      try {
        s.link = await transport.host(code, {
          onConnect: (conn) => { s.seen.set(conn, s.now()); s.engine.onConnect(conn); },
          onMessage: (conn, data) => { s.seen.set(conn, s.now()); s.engine.onMessage(conn, data); },
          onDisconnect: (conn) => { s.seen.delete(conn); s.engine.onDisconnect(conn); },
          onNotice: (text) => opts.onNotice?.(text),
        });
        s.code = code;
        break;
      } catch (e) {
        lastErr = e;
        if (!(e instanceof TransportError) || e.kind !== 'code-taken' || opts.code) throw e;
      }
    }
    if (!s.code) throw lastErr;
    s.engine = new HostEngine({
      code: s.code,
      rng,
      localConn: LOCAL,
      resume: opts.resume || null,
      forceGames: opts.forceGames,
      io: {
        now: s.now,
        send: (conn, msg) => {
          if (conn === LOCAL) {
            const d = clone(msg);
            queueMicrotask(() => s.localHandlers?.onMessage(d));
          } else s.link.send(conn, msg);
        },
        close: (conn) => { if (conn !== LOCAL) { s.seen.delete(conn); s.link.close(conn); } },
        save: (run) => opts.save?.(run),
      },
    });
    if (opts.autoTick !== false) s.timer = setInterval(() => s.tick(), CFG.net.tickMs);
    return s;
  }

  tick(): void {
    if (this.closed) return;
    const now = this.now();
    for (const [conn, at] of this.seen) {
      if (now - at > NET.silenceMs) { // nothing heard for 10 s: treat the link as lost
        this.seen.delete(conn);
        this.link.close(conn);
        this.engine.onDisconnect(conn);
      }
    }
    this.engine.tick();
  }

  /** The host's own player: same messages as a guest, without the network. */
  joinLocal = (h: GuestHandlers): Promise<GuestLink> => {
    this.localHandlers = h;
    this.engine.onConnect(LOCAL);
    return Promise.resolve({
      send: (data: unknown) => {
        const d = clone(data);
        queueMicrotask(() => { if (!this.closed) this.engine.onMessage(LOCAL, d); });
      },
      close: () => { /* the host player leaves by closing the room */ },
    });
  };

  /** Close the room. Guests are told the host left. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    try { this.engine.shutdown(); } catch { /* ignore */ }
    setTimeout(() => this.link.destroy(), 200);
  }
}

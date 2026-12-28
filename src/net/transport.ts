// The game never talks to PeerJS directly. It talks to this interface, so the
// network can be swapped (Firebase, WebSockets, ...) by writing one new class
// that implements Transport. Topology is a star: guests only talk to the host.
// Payloads are plain JSON-serialisable objects.

export interface HostHandlers {
  onConnect(conn: string): void;
  onMessage(conn: string, data: unknown): void;
  onDisconnect(conn: string): void;
  /** Non-fatal trouble worth showing to the host (e.g. signalling server unreachable). */
  onNotice?(text: string): void;
}
export interface HostLink {
  send(conn: string, data: unknown): void;
  /** Host-initiated close. Does NOT call onDisconnect: the caller already knows. */
  close(conn: string): void;
  destroy(): void;
}
export interface GuestHandlers {
  onMessage(data: unknown): void;
  onClose(): void;
}
export interface GuestLink {
  send(data: unknown): void;
  close(): void;
}
export class TransportError extends Error {
  constructor(public kind: 'code-taken' | 'not-found' | 'timeout' | 'network' | 'unsupported', message: string) {
    super(message);
  }
}
export interface Transport {
  /** Open a room. Rejects with TransportError('code-taken') if the code is in use. */
  host(code: string, h: HostHandlers): Promise<HostLink>;
  /** Connect to a room's host. Rejects with TransportError('not-found' | 'timeout' | ...). */
  join(code: string, h: GuestHandlers): Promise<GuestLink>;
}

/**
 * In-process transport. Used for the host's own player (no network hop), for
 * unit tests, and as the reference implementation of the interface.
 * Messages are JSON-cloned and delivered asynchronously, like a real network.
 */
export class MemoryTransport implements Transport {
  private rooms = new Map<string, { h: HostHandlers; conns: Map<string, GuestHandlers> }>();
  private seq = 1;
  /** When true, deliver synchronously (deterministic tests). */
  constructor(private sync = false) {}
  private later(fn: () => void): void { if (this.sync) fn(); else queueMicrotask(fn); }
  private clone<T>(x: T): T { return JSON.parse(JSON.stringify(x)); }

  /** Guest ends that hung up themselves: nothing more is delivered to them. */
  private hungUp = new WeakSet<GuestHandlers>();

  async host(code: string, h: HostHandlers): Promise<HostLink> {
    if (this.rooms.has(code)) throw new TransportError('code-taken', 'Room code already in use');
    const room = { h, conns: new Map<string, GuestHandlers>() };
    this.rooms.set(code, room);
    return {
      send: (conn, data) => {
        const g = room.conns.get(conn);
        if (!g) return;
        const d = this.clone(data);
        // What was sent before a host-side close still arrives (a "reject" or "bye" followed by
        // close must reach the guest, and before its onClose); only a guest that hung up gets nothing.
        this.later(() => { if (!this.hungUp.has(g)) g.onMessage(d); });
      },
      close: (conn) => {
        const g = room.conns.get(conn);
        if (!g) return;
        room.conns.delete(conn);
        this.later(() => g.onClose());
      },
      destroy: () => {
        this.rooms.delete(code);
        for (const g of room.conns.values()) this.later(() => g.onClose());
        room.conns.clear();
      },
    };
  }

  async join(code: string, g: GuestHandlers): Promise<GuestLink> {
    const room = this.rooms.get(code);
    if (!room) throw new TransportError('not-found', 'Room not found');
    const conn = 'm' + this.seq++;
    room.conns.set(conn, g);
    room.h.onConnect(conn);
    return {
      send: (data) => {
        const d = this.clone(data);
        this.later(() => { if (room.conns.get(conn) === g) room.h.onMessage(conn, d); });
      },
      close: () => {
        this.hungUp.add(g);
        if (room.conns.get(conn) !== g) return;
        room.conns.delete(conn);
        this.later(() => room.h.onDisconnect(conn));
      },
    };
  }
}

// PeerJS (WebRTC data channels) implementation of Transport.
// The room creator registers the PeerJS id "<prefix><CODE>"; guests connect to it.

import { Peer, type DataConnection, type PeerOptions } from 'peerjs';
import { NET } from '../netconfig';
import { TransportError, type GuestHandlers, type GuestLink, type HostHandlers, type HostLink, type Transport } from './transport';

function peerOptions(): PeerOptions {
  const s = NET.peerServer;
  return {
    host: s.host, port: s.port, path: s.path, secure: s.secure, key: s.key,
    config: { iceServers: NET.iceServers as RTCIceServer[] },
    debug: 1,
  };
}
const CONN_OPTS = { reliable: true, serialization: 'json' as const };

export class PeerTransport implements Transport {
  host(code: string, h: HostHandlers): Promise<HostLink> {
    return new Promise((resolve, reject) => {
      if (typeof RTCPeerConnection === 'undefined') return reject(new TransportError('unsupported', 'This browser does not support WebRTC.'));
      const peer = new Peer(NET.idPrefix + code, peerOptions());
      const conns = new Map<string, DataConnection>();
      let opened = false;
      let dead = false;
      let seq = 1;
      const timer = setTimeout(() => {
        if (!opened) { peer.destroy(); reject(new TransportError('timeout', 'Could not reach the matchmaking server.')); }
      }, NET.connectTimeoutMs);

      peer.on('open', () => {
        opened = true;
        clearTimeout(timer);
        resolve({
          send: (conn, data) => { const c = conns.get(conn); if (c && c.open) { try { c.send(data); } catch { /* closing */ } } },
          close: (conn) => { const c = conns.get(conn); if (c) { conns.delete(conn); setTimeout(() => c.close(), 250); } },
          destroy: () => { dead = true; peer.destroy(); },
        });
      });
      peer.on('connection', (c) => {
        const id = 'p' + seq++;
        let closed = false;
        const drop = (): void => {
          if (closed) return;
          closed = true;
          if (conns.get(id) === c) { conns.delete(id); h.onDisconnect(id); }
        };
        c.on('open', () => {
          conns.set(id, c);
          h.onConnect(id);
          // Detect a dead link quickly instead of waiting for the data channel to notice.
          const pc = c.peerConnection;
          pc?.addEventListener('iceconnectionstatechange', () => {
            if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') drop();
          });
        });
        c.on('data', (d) => { if (conns.get(id) === c) h.onMessage(id, d); });
        c.on('close', drop);
        c.on('error', drop);
      });
      peer.on('disconnected', () => {
        // Lost the signalling server. Existing players stay connected; new ones cannot join until we are back.
        if (dead) return;
        h.onNotice?.('Lost contact with the matchmaking server - reconnecting. Current players are not affected.');
        const retry = (): void => { if (!dead && peer.disconnected && !peer.destroyed) { try { peer.reconnect(); } catch { /* retry */ } setTimeout(retry, 5000); } };
        setTimeout(retry, 1500);
      });
      peer.on('error', (e: any) => {
        if (!opened) {
          clearTimeout(timer);
          peer.destroy();
          if (e?.type === 'unavailable-id') reject(new TransportError('code-taken', 'Room code already in use.'));
          else if (e?.type === 'browser-incompatible') reject(new TransportError('unsupported', 'This browser does not support WebRTC.'));
          else reject(new TransportError('network', 'Could not reach the matchmaking server (' + (e?.type || 'error') + ').'));
        }
      });
    });
  }

  join(code: string, g: GuestHandlers): Promise<GuestLink> {
    return new Promise((resolve, reject) => {
      if (typeof RTCPeerConnection === 'undefined') return reject(new TransportError('unsupported', 'This browser does not support WebRTC.'));
      const peer = new Peer(peerOptions());
      let done = false;
      let closed = false;
      const fail = (err: TransportError): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        peer.destroy();
        reject(err);
      };
      const close = (): void => {
        if (closed) return;
        closed = true;
        peer.destroy();
        if (done) g.onClose();
      };
      const timer = setTimeout(() => fail(new TransportError('timeout',
        'Timed out. The room exists but a direct connection could not be made - usually a strict firewall or mobile network. A TURN server fixes this (see README).')),
      NET.connectTimeoutMs);

      peer.on('open', () => {
        const c = peer.connect(NET.idPrefix + code, CONN_OPTS);
        c.on('open', () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          const pc = c.peerConnection;
          pc?.addEventListener('iceconnectionstatechange', () => {
            if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') close();
          });
          resolve({
            send: (data) => { if (c.open) { try { c.send(data); } catch { /* closing */ } } },
            close: () => { closed = true; setTimeout(() => peer.destroy(), 150); },
          });
        });
        c.on('data', (d) => { if (!closed) g.onMessage(d); });
        c.on('close', close);
        c.on('error', close);
      });
      peer.on('error', (e: any) => {
        if (e?.type === 'peer-unavailable') fail(new TransportError('not-found', 'Room not found. Check the code - or the host closed the room.'));
        else if (e?.type === 'browser-incompatible') fail(new TransportError('unsupported', 'This browser does not support WebRTC.'));
        else if (!done) fail(new TransportError('network', 'Could not reach the matchmaking server (' + (e?.type || 'error') + ').'));
      });
    });
  }
}

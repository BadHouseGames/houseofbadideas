// ALL network settings live here: the PeerJS signalling server, STUN and TURN.
//
// IMPORTANT: this is a static site. Everything in this file (and every VITE_*
// variable) ends up in public JavaScript that anyone can read. NEVER put a
// permanent TURN password here or in the repository. Use short-lived TURN
// credentials (most TURN providers can issue them) and pass them at build time
// through repository "Actions variables/secrets" -> VITE_TURN_* (see README).

const env = (import.meta as any).env || {};

export interface IceServer { urls: string | string[]; username?: string; credential?: string }

function turnFromEnv(): IceServer[] {
  // VITE_TURN_URLS: comma-separated, e.g. "turn:turn.example.com:3478,turns:turn.example.com:5349"
  const urls = String(env.VITE_TURN_URLS || '').split(',').map((s: string) => s.trim()).filter(Boolean);
  if (!urls.length) return [];
  return [{ urls, username: env.VITE_TURN_USERNAME || undefined, credential: env.VITE_TURN_CREDENTIAL || undefined }];
}

export const NET = {
  /** PeerJS signalling server. Default: the free public PeerJS cloud. */
  peerServer: {
    host: (env.VITE_PEER_HOST as string) || '0.peerjs.com',
    port: Number(env.VITE_PEER_PORT || 443),
    path: (env.VITE_PEER_PATH as string) || '/',
    secure: env.VITE_PEER_SECURE ? env.VITE_PEER_SECURE === 'true' : true,
    key: (env.VITE_PEER_KEY as string) || 'peerjs',
  },
  /** STUN finds your public address (free). TURN relays traffic when a direct link is impossible. */
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
    ...turnFromEnv(),
  ] as IceServer[],
  /** Rooms are PeerJS ids: prefix + 5-character room code. */
  idPrefix: 'hobi1-',
  codeAlphabet: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',
  codeLength: 5,
  connectTimeoutMs: 20_000,
  /** A link with no traffic for this long is treated as lost. */
  silenceMs: 10_000,
};

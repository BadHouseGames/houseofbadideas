// Randomness. Game RESULTS always come from cryptoRng() on the host:
// crypto.getRandomValues + rejection sampling (no modulo bias, no Math.random).
// seededVisual() is ONLY for cosmetic animation that every client must draw
// identically (duck wobble, confetti); it never decides an outcome.

export interface Rng {
  /** Uniform integer in [0, n). n must be an integer in 1..2^32. */
  int(n: number): number;
  /** Uniform float in [0, 1) with 53 bits. */
  float(): number;
}

export function cryptoRng(): Rng {
  const buf = new Uint32Array(1024);
  let pos = buf.length;
  const next32 = (): number => {
    if (pos >= buf.length) {
      globalThis.crypto.getRandomValues(buf);
      pos = 0;
    }
    return buf[pos++];
  };
  return {
    int(n: number): number {
      if (!Number.isInteger(n) || n < 1 || n > 4294967296) throw new Error('rng.int: bad n ' + n);
      if (n === 1) return 0;
      // Largest multiple of n that fits in 2^32; values at or above it are rejected.
      const limit = Math.floor(4294967296 / n) * n;
      for (;;) {
        const x = next32();
        if (x < limit) return x % n;
      }
    },
    float(): number {
      const hi = next32() >>> 5; // 27 bits
      const lo = next32() >>> 6; // 26 bits
      return (hi * 67108864 + lo) / 9007199254740992;
    },
  };
}

/** In-place Fisher-Yates shuffle. */
export function shuffle<T>(a: T[], rng: Rng): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  }
  return a;
}

/** k distinct integers from [0, n), in random order. */
export function sampleDistinct(n: number, k: number, rng: Rng): number[] {
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = 0; i < k; i++) {
    const j = i + rng.int(n - i);
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  }
  return a.slice(0, k);
}

/** Random id for rooms, actions and identities (not for game results). */
export function randomId(len: number, alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'): string {
  const r = cryptoRng();
  let s = '';
  for (let i = 0; i < len; i++) s += alphabet[r.int(alphabet.length)];
  return s;
}

/** Cosmetic-only deterministic generator (mulberry32). */
export function seededVisual(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

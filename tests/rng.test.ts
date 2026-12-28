// Tests for the host random source: range, absence of modulo bias, shuffles.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cryptoRng, randomId, sampleDistinct, seededVisual, shuffle } from '../src/shared/rng';

/** Upper chi-square quantile (Wilson-Hilferty) at z standard deviations; z = 4.75 is about p = 1e-6. */
function chiLimit(df: number, z = 4.75): number {
  const a = 2 / (9 * df);
  return df * Math.pow(1 - a + z * Math.sqrt(a), 3);
}
function chiSquare(counts: ArrayLike<number>, total: number): number {
  const e = total / counts.length;
  let x = 0;
  for (let i = 0; i < counts.length; i++) x += ((counts[i] - e) * (counts[i] - e)) / e;
  return x;
}

/** Makes crypto.getRandomValues return a scripted list of 32-bit words. */
function scriptWords(words: number[]): void {
  let k = 0;
  vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(((buf: Uint32Array) => {
    for (let i = 0; i < buf.length; i++) buf[i] = words[k++ % words.length];
    return buf;
  }) as never);
}

afterEach(() => vi.restoreAllMocks());

describe('cryptoRng.int', () => {
  it('rejects every n that is not an integer in 1..2^32', () => {
    const r = cryptoRng();
    for (const bad of [0, -1, 1.5, NaN, Infinity, -Infinity, 4294967297, 2 ** 40]) {
      expect(() => r.int(bad)).toThrow();
    }
    expect(() => r.int('3' as unknown as number)).toThrow();
    expect(() => r.int(undefined as unknown as number)).toThrow();
  });

  it('int(1) is always 0 and never out of range for many n', () => {
    const r = cryptoRng();
    for (let i = 0; i < 1000; i++) expect(r.int(1)).toBe(0);
    for (const n of [2, 3, 5, 7, 37, 52, 100, 312, 416, 1000, 65537, 2 ** 31 + 1, 2 ** 32]) {
      for (let i = 0; i < 5000; i++) {
        const x = r.int(n);
        if (!(Number.isInteger(x) && x >= 0 && x < n)) throw new Error(`int(${n}) returned ${x}`);
      }
    }
  });

  it('is uniform (chi-square) for powers of two and for non-powers of two', () => {
    const r = cryptoRng();
    for (const n of [2, 3, 6, 13, 20, 37, 50, 52, 100, 1000]) {
      const N = Math.max(400_000, n * 1000);
      const counts = new Int32Array(n);
      for (let i = 0; i < N; i++) counts[r.int(n)]++;
      const x = chiSquare(counts, N);
      expect(x, `chi-square for n=${n}`).toBeLessThan(chiLimit(n - 1));
      // every value is reachable
      for (let i = 0; i < n; i++) expect(counts[i]).toBeGreaterThan(0);
    }
  });

  it('uses rejection sampling: words at or above the largest multiple of n are discarded', () => {
    // n = 3: limit = 4294967295, so the single word 0xFFFFFFFF must be rejected.
    scriptWords([0xffffffff, 5, 0xfffffffe, 0xffffffff, 0xffffffff, 7]);
    const r = cryptoRng();
    expect(r.int(3)).toBe(5 % 3);
    expect(r.int(3)).toBe(0xfffffffe % 3);
    expect(r.int(3)).toBe(7 % 3);
  });

  it('rejection limit is exact for a large n (2^31 + 1) and for 2^32', () => {
    const n = 2 ** 31 + 1;
    scriptWords([n, 0xffffffff, n - 1, 0, 123456789]);
    const r = cryptoRng();
    expect(r.int(n)).toBe(n - 1); // n and 0xFFFFFFFF are >= limit (= n) and are rejected
    expect(r.int(n)).toBe(0);
    expect(r.int(2 ** 32)).toBe(123456789);
    expect(r.int(2 ** 32)).toBe(n); // every word is accepted for 2^32
    expect(r.int(2 ** 32)).toBe(0xffffffff);
  });

  it('would be biased with plain modulo (sanity check of the test itself)', () => {
    // With n = 3 * 2^30 a naive x % n maps 2^32 - n = 2^30 extra words onto [0, 2^30).
    const n = 3 * 2 ** 30;
    const r = cryptoRng();
    const N = 300_000;
    let low = 0;
    for (let i = 0; i < N; i++) if (r.int(n) < 2 ** 30) low++;
    // unbiased: 1/3; naive modulo would give 1/2
    const p = low / N;
    const se = Math.sqrt((1 / 3) * (2 / 3) / N);
    expect(Math.abs(p - 1 / 3)).toBeLessThan(5 * se);
  });
});

describe('cryptoRng.float', () => {
  it('is in [0,1) with mean 0.5, variance 1/12 and uniform deciles', () => {
    const r = cryptoRng();
    const N = 1_000_000;
    let sum = 0;
    let sq = 0;
    const bins = new Int32Array(10);
    for (let i = 0; i < N; i++) {
      const x = r.float();
      if (!(x >= 0 && x < 1)) throw new Error('float out of range: ' + x);
      sum += x;
      sq += x * x;
      bins[Math.floor(x * 10)]++;
    }
    const mean = sum / N;
    const variance = sq / N - mean * mean;
    expect(Math.abs(mean - 0.5)).toBeLessThan(5 * Math.sqrt(1 / 12 / N));
    expect(Math.abs(variance - 1 / 12)).toBeLessThan(0.001);
    expect(chiSquare(bins, N)).toBeLessThan(chiLimit(9));
  });

  it('extreme words give exactly 0 and 1 - 2^-53', () => {
    scriptWords([0]);
    expect(cryptoRng().float()).toBe(0);
    vi.restoreAllMocks();
    scriptWords([0xffffffff]);
    const top = cryptoRng().float();
    expect(top).toBe(1 - 2 ** -53);
    expect(top).toBeLessThan(1);
  });
});

describe('shuffle', () => {
  it('returns the same array, permuted, with no element lost or duplicated', () => {
    const r = cryptoRng();
    for (let t = 0; t < 2000; t++) {
      const n = t % 60;
      const a = Array.from({ length: n }, (_, i) => i * 3);
      const out = shuffle(a, r);
      expect(out).toBe(a);
      expect(a.slice().sort((x, y) => x - y)).toEqual(Array.from({ length: n }, (_, i) => i * 3));
    }
    expect(shuffle([], r)).toEqual([]);
    expect(shuffle([42], r)).toEqual([42]);
  });

  it('every element is equally likely in every position (n = 8)', () => {
    const r = cryptoRng();
    const n = 8;
    const N = 240_000;
    const counts = Array.from({ length: n }, () => new Int32Array(n));
    const a = new Array<number>(n);
    for (let t = 0; t < N; t++) {
      for (let i = 0; i < n; i++) a[i] = i;
      shuffle(a, r);
      for (let pos = 0; pos < n; pos++) counts[pos][a[pos]]++;
    }
    for (let pos = 0; pos < n; pos++) {
      expect(chiSquare(counts[pos], N), `position ${pos}`).toBeLessThan(chiLimit(n - 1));
    }
  });

  it('all 24 permutations of 4 elements are equally likely', () => {
    const r = cryptoRng();
    const N = 480_000;
    const seen = new Map<string, number>();
    for (let t = 0; t < N; t++) {
      const k = shuffle([0, 1, 2, 3], r).join('');
      seen.set(k, (seen.get(k) ?? 0) + 1);
    }
    expect(seen.size).toBe(24);
    expect(chiSquare([...seen.values()], N)).toBeLessThan(chiLimit(23));
  });
});

describe('sampleDistinct', () => {
  it('returns k distinct integers in [0, n)', () => {
    const r = cryptoRng();
    for (let t = 0; t < 3000; t++) {
      const n = 1 + (t % 50);
      const k = t % (n + 1);
      const s = sampleDistinct(n, k, r);
      expect(s.length).toBe(k);
      expect(new Set(s).size).toBe(k);
      for (const x of s) expect(Number.isInteger(x) && x >= 0 && x < n).toBe(true);
    }
    expect(sampleDistinct(10, 0, r)).toEqual([]);
    expect(sampleDistinct(10, 10, r).sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('includes each value with probability k/n and is uniform in the first slot', () => {
    const r = cryptoRng();
    const n = 25;
    const k = 5;
    const N = 300_000;
    const incl = new Int32Array(n);
    const first = new Int32Array(n);
    for (let t = 0; t < N; t++) {
      const s = sampleDistinct(n, k, r);
      first[s[0]]++;
      for (const x of s) incl[x]++;
    }
    expect(chiSquare(first, N)).toBeLessThan(chiLimit(n - 1));
    const p = k / n;
    const se = Math.sqrt((p * (1 - p)) / N);
    for (let i = 0; i < n; i++) expect(Math.abs(incl[i] / N - p)).toBeLessThan(5 * se);
  });
});

describe('helpers', () => {
  it('randomId has the requested length and alphabet', () => {
    for (let i = 0; i < 200; i++) {
      expect(randomId(6)).toMatch(/^[a-z0-9]{6}$/);
      expect(randomId(12, 'AB')).toMatch(/^[AB]{12}$/);
    }
    expect(randomId(0)).toBe('');
    expect(new Set(Array.from({ length: 500 }, () => randomId(10))).size).toBe(500);
  });

  it('seededVisual is deterministic per seed and stays in [0,1)', () => {
    const a = seededVisual(1234);
    const b = seededVisual(1234);
    const c = seededVisual(1235);
    let differs = false;
    for (let i = 0; i < 1000; i++) {
      const x = a();
      expect(x).toBe(b());
      expect(x >= 0 && x < 1).toBe(true);
      if (x !== c()) differs = true;
    }
    expect(differs).toBe(true);
  });
});

/**
 * 세계의 흐름 — deterministic PRNG + seed helpers (Dev-W).
 * Pure ESM, zero dependencies, works in browser and Node.
 */

const TWO_POW_32 = 4294967296;

/**
 * hashSeed(value) — string | number → uint32.
 * Numbers are folded and avalanched (murmur3 fmix32); strings use FNV-1a + avalanche.
 * @param {string|number} value
 * @returns {number} uint32
 */
export function hashSeed(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const intPart = Math.floor(Math.abs(value));
    const lo = intPart >>> 0;
    const hiBits = Math.floor(intPart / TWO_POW_32) >>> 0;
    const frac = Math.abs(value - Math.floor(value));
    const hi = Math.floor(frac * TWO_POW_32) >>> 0;
    let h = (lo ^ Math.imul(hi, 0x9e3779b1) ^ Math.imul(hiBits + 1, 0x85ebca6b)) >>> 0;
    if (value < 0) h = (h ^ 0xc2b2ae35) >>> 0;
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return h >>> 0;
  }
  const s = String(value);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * makeSeed() — new random seed number (10000..999999).
 * Uses Web Crypto when available; the Math.random() fallback is only for this helper.
 * @returns {number}
 */
export function makeSeed() {
  let r = 0;
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  try {
    if (g.crypto && typeof g.crypto.getRandomValues === 'function') {
      const a = new Uint32Array(2);
      g.crypto.getRandomValues(a);
      r = (a[0] ^ Math.imul(a[1], 0x9e3779b1)) >>> 0;
    }
  } catch {
    r = 0;
  }
  if (!r) {
    const t = Date.now() >>> 0;
    const p = g.performance && typeof g.performance.now === 'function'
      ? Math.floor(g.performance.now() * 1000) >>> 0
      : 0;
    r = (t ^ Math.imul(p, 0x85ebca6b) ^ Math.floor(Math.random() * TWO_POW_32)) >>> 0;
  }
  return 10000 + (r % 990000);
}

/**
 * Deterministic PRNG (mulberry32 with seed hashing).
 * All methods advance the same internal state; `fork()` derives an independent child stream.
 */
export class RNG {
  /** @param {number|string} [seed=1] */
  constructor(seed = 1) {
    this.seed = seed;
    this.state = (hashSeed(seed) ^ 0x9e3779b9) >>> 0;
  }

  /** @returns {number} float in [0, 1) */
  next() {
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / TWO_POW_32;
  }

  /** @returns {number} float in [min, max) */
  range(min, max) {
    return min + (max - min) * this.next();
  }

  /** @returns {number} integer in [min, max] (inclusive) */
  int(min, max) {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  /** @returns {*} random element (undefined for empty array) */
  pick(arr) {
    if (!arr || arr.length === 0) return undefined;
    return arr[Math.floor(this.next() * arr.length)];
  }

  /** @returns {boolean} true with probability p */
  chance(p) {
    return this.next() < p;
  }

  /** Fisher–Yates shuffle, in place; returns the same array. */
  shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.next() * (i + 1));
      const t = arr[i];
      arr[i] = arr[j];
      arr[j] = t;
    }
    return arr;
  }

  /** @returns {RNG} independent child generator seeded from this stream */
  fork() {
    return new RNG(this.int(0, 0xffffffff));
  }
}

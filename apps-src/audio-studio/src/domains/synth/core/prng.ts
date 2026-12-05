/**
 * Deterministic PRNG (xorshift32) and seed helpers for the audio DSP core.
 * No Math.random, no clocks — identical seeds produce bit-identical sequences.
 */
export class Xorshift32 {
  private state: number;

  constructor(seed: number) {
    const s = seed | 0;
    this.state = s === 0 ? 0x6d2b79f5 : s;
  }

  /** Returns an unsigned 32-bit integer in [0, 0xffffffff]. */
  nextUint32(): number {
    let x = this.state | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x | 0;
    return x >>> 0;
  }

  /** Returns a float64 in [0, 1). */
  nextFloat(): number {
    return this.nextUint32() / 4294967296;
  }

  /** Returns a bipolar float64 in [-1, 1). */
  nextBipolar(): number {
    return this.nextFloat() * 2.0 - 1.0;
  }
}

/** Deterministic FNV-1a 32-bit string hash, never returns 0. */
export function hashString(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const u = h >>> 0;
  return u === 0 ? 0x6d2b79f5 : u;
}

/** Derive an independent non-zero 32-bit seed from a base seed and integer salt. */
export function deriveSeed(baseSeed: number, salt: number): number {
  let z = ((baseSeed | 0) + Math.imul(salt | 0, 0x9e3779b9)) | 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
  z = (z ^ (z >>> 16)) >>> 0;
  return z === 0 ? 0x9e3779b9 : z;
}

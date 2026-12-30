/**
 * 세계의 흐름 — deterministic world generation (Dev-W).
 *
 * Pipeline (all seeded, no Math.random):
 *   1. Seeded 2D gradient noise + fBm / ridged fBm.
 *   2. Continental potential: one large main continent + three secondary
 *      continents (the two polar ones reach the top/bottom map edge) + medium
 *      islands. Bays, an inland sea and sea straits are subtracted as negative
 *      blobs; the whole field is domain-warped. Multi-octave noise, masked by
 *      blob proximity, roughens coastlines without ever turning open ocean
 *      into land. Land = top quantile of the potential → landRatio 40.5–43.2%.
 *   3. BFS distances to land/water → coast flag, ocean depth bands, interiorness.
 *   4. Climate: latitude temperature (altitude cooling), moisture from coastal
 *      proximity + ITCZ / subtropical dry belt / mid-latitude storm belt +
 *      warped fBm. Relief from ridged noise concentrated in orogenic belts,
 *      with height quantiles for hill / mountain bands.
 *   5. Rivers: priority-flood drainage graph → flow accumulation from rainfall →
 *      width-graded river tiles, guaranteed ≥ 10 rivers and at least one river
 *      on every sizeable landmass, as smoothed tile-coordinate polylines that
 *      end in the sea.
 *   6. Terrain classification (all 14 types), fresh-water halo, suitability 0..1.
 *
 * World archetypes: the default `classic` layout is byte-for-byte identical to
 * the original four-continent generator. Other archetypes (`pangaea`,
 * `archipelago`, `twin`, `fractured`) replace only the layout step (positive
 * land blobs / negative sea blobs) with the same deterministic pipeline for
 * warp, climate, relief, rivers and quality gates.
 *
 * Public API: generateWorld(seed = DEFAULT_SEED, options = {}),
 *             tileIndex(x, y), isInside(x, y).
 * Pure ESM, zero dependencies, works in browser and Node.
 */
import {
  WORLD_WIDTH,
  WORLD_HEIGHT,
  DEFAULT_SEED,
  TERRAIN,
  TERRAIN_META,
  WORLD_ARCHETYPES,
  WORLD_ARCHETYPE_BY_KEY,
} from './config.js';
import { RNG, hashSeed } from './rng.js';

const W = WORLD_WIDTH;
const H = WORLD_HEIGHT;
const N = W * H;
const TAU = Math.PI * 2;
const SEA_LEVEL = 0.42;

/**
 * Tile index helper.
 * @param {number} x
 * @param {number} y
 * @returns {number} y * WORLD_WIDTH + x
 */
export function tileIndex(x, y) {
  return y * W + x;
}

/**
 * Whether integer tile coordinates lie inside the map.
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
export function isInside(x, y) {
  return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < W && y >= 0 && y < H;
}

/* ------------------------------------------------------------------ */
/* Small math helpers                                                  */
/* ------------------------------------------------------------------ */

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(e0, e1, x) {
  let t = (x - e0) / (e1 - e0);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
}

/**
 * Chaikin corner-cutting: turns a tile-step path into a smooth curve while
 * keeping the first and last point exact. Collinear runs stay collinear.
 * @param {Array<{x:number,y:number}>} src
 * @param {number} iterations
 */
function smoothPolyline(src, iterations) {
  let pts = src;
  for (let it = 0; it < iterations; it += 1) {
    if (pts.length < 3) break;
    const out = [pts[0]];
    for (let k = 0; k < pts.length - 1; k += 1) {
      const a = pts[k];
      const b = pts[k + 1];
      out.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 });
      out.push({ x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 });
    }
    out.push(pts[pts.length - 1]);
    pts = out;
  }
  return pts;
}

function normalizeSeed(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed)) return seed;
  if (typeof seed === 'string' && seed.trim() !== '') {
    const n = Number(seed);
    if (Number.isFinite(n)) return n;
  }
  return DEFAULT_SEED;
}

/* ------------------------------------------------------------------ */
/* Seeded 2D gradient (Perlin) noise                                   */
/* ------------------------------------------------------------------ */

const GRAD_X = new Float32Array(16);
const GRAD_Y = new Float32Array(16);
for (let i = 0; i < 16; i += 1) {
  const a = (i + 0.5) * (TAU / 16);
  GRAD_X[i] = Math.cos(a) * Math.SQRT2;
  GRAD_Y[i] = Math.sin(a) * Math.SQRT2;
}

class Noise2D {
  constructor(rng) {
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) p[i] = i;
    rng.shuffle(p);
    const perm = new Uint8Array(512);
    for (let i = 0; i < 512; i += 1) perm[i] = p[i & 255];
    this.perm = perm;
  }

  /** Gradient noise, roughly in [-1, 1]. */
  noise(x, y) {
    const X = Math.floor(x);
    const Y = Math.floor(y);
    const xf = x - X;
    const yf = y - Y;
    const xi = X & 255;
    const yi = Y & 255;
    const perm = this.perm;
    const a = perm[xi] + yi;
    const b = perm[xi + 1] + yi;
    const h00 = perm[a] & 15;
    const h01 = perm[a + 1] & 15;
    const h10 = perm[b] & 15;
    const h11 = perm[b + 1] & 15;
    const n00 = GRAD_X[h00] * xf + GRAD_Y[h00] * yf;
    const n10 = GRAD_X[h10] * (xf - 1) + GRAD_Y[h10] * yf;
    const n01 = GRAD_X[h01] * xf + GRAD_Y[h01] * (yf - 1);
    const n11 = GRAD_X[h11] * (xf - 1) + GRAD_Y[h11] * (yf - 1);
    const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
    const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
    const nx0 = n00 + u * (n10 - n00);
    const nx1 = n01 + u * (n11 - n01);
    return nx0 + v * (nx1 - nx0);
  }
}

/** Fractal Brownian motion, roughly [-1, 1]. */
function fbm(noise, x, y, octaves, gain = 0.5, lacunarity = 2.03) {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let px = x;
  let py = y;
  for (let i = 0; i < octaves; i += 1) {
    sum += amp * noise.noise(px, py);
    norm += amp;
    amp *= gain;
    px = px * lacunarity + 11.7;
    py = py * lacunarity + 7.3;
  }
  return sum / norm;
}

/** Ridged multifractal noise, in [0, 1]; high values form connected ridge lines. */
function ridged(noise, x, y, octaves) {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let px = x;
  let py = y;
  for (let i = 0; i < octaves; i += 1) {
    let v = 1 - Math.abs(noise.noise(px, py));
    if (v < 0) v = 0;
    v *= v;
    sum += v * amp;
    norm += amp;
    amp *= 0.5;
    px = px * 2.07 + 5.3;
    py = py * 2.07 + 9.1;
  }
  return sum / norm;
}

/* ------------------------------------------------------------------ */
/* Min-heap keyed by an external Float32Array (for priority-flood)     */
/* ------------------------------------------------------------------ */

class MinHeap {
  constructor(capacity, keys) {
    this.keys = keys;
    this.items = new Int32Array(capacity);
    this.size = 0;
  }

  push(v) {
    const keys = this.keys;
    const items = this.items;
    const kv = keys[v];
    let i = this.size;
    this.size += 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      const pv = items[p];
      const kp = keys[pv];
      if (kp < kv || (kp === kv && pv < v)) break;
      items[i] = pv;
      i = p;
    }
    items[i] = v;
  }

  pop() {
    const keys = this.keys;
    const items = this.items;
    const top = items[0];
    const n = this.size - 1;
    this.size = n;
    if (n > 0) {
      const v = items[n];
      const kv = keys[v];
      let i = 0;
      const half = n >> 1;
      while (i < half) {
        let c = (i << 1) + 1;
        let cv = items[c];
        let ck = keys[cv];
        const r = c + 1;
        if (r < n) {
          const rv = items[r];
          const rk = keys[rv];
          if (rk < ck || (rk === ck && rv < cv)) {
            c = r;
            cv = rv;
            ck = rk;
          }
        }
        if (kv < ck || (kv === ck && v < cv)) break;
        items[i] = cv;
        i = c;
      }
      items[i] = v;
    }
    return top;
  }
}

/* ------------------------------------------------------------------ */
/* Continent layout                                                    */
/* ------------------------------------------------------------------ */

function makeEllipse(cx, cy, rx, ry, rot, amp) {
  return {
    cx, cy, rx, ry,
    cos: Math.cos(rot),
    sin: Math.sin(rot),
    amp,
  };
}

function ellipseLocal(b, x, y) {
  const dx = x - b.cx;
  const dy = y - b.cy;
  return {
    lx: (dx * b.cos + dy * b.sin) / b.rx,
    ly: (-dx * b.sin + dy * b.cos) / b.ry,
  };
}

function ellipsePoint(b, lx, ly) {
  return {
    x: b.cx + lx * b.rx * b.cos - ly * b.ry * b.sin,
    y: b.cy + lx * b.rx * b.sin + ly * b.ry * b.cos,
  };
}

/** Distance from an ellipse's center to its boundary in the direction of (tx, ty). */
function ellipseRadiusToward(b, tx, ty) {
  const dx = tx - b.cx;
  const dy = ty - b.cy;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return Math.min(b.rx, b.ry);
  const ux = dx / len;
  const uy = dy / len;
  const lx = ux * b.cos + uy * b.sin;
  const ly = -ux * b.sin + uy * b.cos;
  return 1 / Math.sqrt((lx * lx) / (b.rx * b.rx) + (ly * ly) / (b.ry * b.ry));
}

/* ------------------------------------------------------------------ */
/* World generation                                                    */
/* ------------------------------------------------------------------ */

const MAX_WORLD_ATTEMPTS = 5; // RNG layout attempts: 0 = default, 1..4 = recovery
const SAFE_LAYOUT_STEPS = 6; // fixed balanced-layout fallback ladder

/**
 * Fixed, balanced continent layout used only by the last-resort fallback.
 * Deliberately conservative: four landmasses with generous open-sea gaps,
 * polar tips touching the top/bottom edges, fixed islands, an inland sea, a bay
 * and three straits. Each ladder step grows the positive blobs slightly and
 * slides the secondary continents outward, adding land-potential margin while
 * keeping the landmasses apart. Seed-specific domain warp, climate, relief and
 * rivers are still generated by the normal pipeline.
 */
function makeSafeLayout(step, blobAmp, tipAmp) {
  const k = step | 0;
  const s = 1 + 0.04 * k;
  const push = 2.0 * k;
  const main = makeEllipse(84, 52, 48 * s, 34.5 * s, 0, blobAmp);
  const west = makeEllipse(15 - push, 50, 16.5 * s, 22.5 * s, 0, blobAmp);
  const northEast = makeEllipse(
    Math.min(W - 17, 147 + push),
    Math.max(12, 18 - 0.6 * push),
    23.5 * s, 17.5 * s, 0.1, blobAmp,
  );
  const southEast = makeEllipse(
    Math.min(W - 17, 145 + push),
    Math.min(H - 12, 86 + 0.6 * push),
    23.5 * s, 17.5 * s, -0.1, blobAmp,
  );
  const tipN = makeEllipse(Math.min(W - 10, northEast.cx + 1), -1.2, 15 * s, 12 * s, -0.15, tipAmp);
  const tipS = makeEllipse(Math.min(W - 10, southEast.cx - 1), H + 1.2, 15 * s, 12 * s, 0.15, tipAmp);
  const islands = [
    makeEllipse(29, 17, 5.6 * s, 4.2 * s, 0.4, blobAmp),
    makeEllipse(157, 51, 6.0 * s, 4.9 * s, 1.1, blobAmp),
    makeEllipse(24, 89, 5.0 * s, 3.7 * s, -0.3, blobAmp),
    makeEllipse(56, 95, 4.8 * s, 3.6 * s, 0.8, blobAmp),
  ];
  const blobs = [main, west, northEast, southEast, tipN, tipS, ...islands];
  const seaBlobs = [];
  const addSea = (cx, cy, r, amp) => {
    seaBlobs.push(makeEllipse(cx, cy, r, r, 0, amp));
  };
  addSea(95, 46, 10 * s, -4.2); // inland sea inside the main continent
  addSea(78, 79, 8 * s, -3.0); // bay on the southern coast of the main continent
  for (const other of [northEast, southEast, west]) {
    const dx = other.cx - main.cx;
    const dy = other.cy - main.cy;
    const len = Math.hypot(dx, dy) || 1;
    const reach = ellipseRadiusToward(main, other.cx, other.cy) * 0.88;
    addSea(
      main.cx + (dx / len) * reach,
      main.cy + (dy / len) * reach,
      9 + 1.2 * k,
      -3.0 - 0.1 * k,
    );
  }
  return { main, west, northEast, southEast, blobs, seaBlobs };
}

/* ------------------------------------------------------------------ */
/* Archetype layouts (non-classic)                                     */
/* ------------------------------------------------------------------ */

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Gap in pixels between two ellipse boundaries (negative = overlap). */
function ellipseGap(a, b) {
  const dist = Math.hypot(b.cx - a.cx, b.cy - a.cy);
  return dist - ellipseRadiusToward(a, b.cx, b.cy) - ellipseRadiusToward(b, a.cx, a.cy);
}

/**
 * Carve a strait sea blob in the gap between two facing land blobs.
 * Also widens naturally narrow channels so landmasses stay separate.
 */
function addStraitBetween(seaBlobs, a, b, extraR, amp) {
  const dx = b.cx - a.cx;
  const dy = b.cy - a.cy;
  const len = Math.hypot(dx, dy) || 1e-9;
  const ux = dx / len;
  const uy = dy / len;
  const ra = ellipseRadiusToward(a, b.cx, b.cy);
  const rb = ellipseRadiusToward(b, a.cx, a.cy);
  const gap = len - ra - rb;
  const p1x = a.cx + ux * ra;
  const p1y = a.cy + uy * ra;
  const p2x = b.cx - ux * rb;
  const p2y = b.cy - uy * rb;
  const mx = (p1x + p2x) * 0.5;
  const my = (p1y + p2y) * 0.5;
  let r;
  if (gap >= 0) {
    r = Math.min(10, gap * 0.5 + 3.2 + extraR);
  } else {
    r = Math.min(13, -gap * 0.5 + 4.5 + extraR);
  }
  if (r < 4) r = 4;
  seaBlobs.push(makeEllipse(mx, my, r, r, 0, amp));
}

/** Whether a candidate island ellipse clears all land/sea blobs. */
function pointClearOf(blobs, seaBlobs, cx, cy, rx, ry, pad) {
  const rmax = Math.max(rx, ry);
  for (let i = 0; i < blobs.length; i += 1) {
    const other = blobs[i];
    const dist = Math.hypot(cx - other.cx, cy - other.cy);
    const reach = ellipseRadiusToward(other, cx, cy);
    if (dist - reach < rmax + pad) return false;
  }
  for (let i = 0; i < seaBlobs.length; i += 1) {
    const other = seaBlobs[i];
    const dist = Math.hypot(cx - other.cx, cy - other.cy);
    if (dist < other.rx + rmax + pad * 0.3) return false;
  }
  return true;
}

/** Place a scattered island with rejection sampling; returns null if none fit. */
function addScatteredIsland(blobs, seaBlobs, rng, rxMin, rxMax, ratioMin, ratioMax, pad, triesMax, amp) {
  for (let tries = 0; tries < triesMax; tries += 1) {
    const relax = tries > Math.floor(triesMax * 0.55);
    const rx = rng.range(rxMin, rxMax);
    const ry = rx * rng.range(ratioMin, ratioMax);
    const rot = rng.range(0, Math.PI);
    const boundX = rx * 1.08 + 2.5;
    const boundY = ry * 1.15 + 2.5;
    if (boundX * 2 >= W || boundY * 2 >= H) continue;
    const cx = rng.range(boundX, W - boundX);
    const cy = rng.range(boundY, H - boundY);
    const effPad = relax ? pad * 0.55 : pad;
    if (!pointClearOf(blobs, seaBlobs, cx, cy, rx, ry, effPad)) continue;
    const blob = makeEllipse(cx, cy, rx, ry, rot, amp);
    blobs.push(blob);
    return blob;
  }
  return null;
}

/** Carve a bay into the coast of an ellipse blob. */
function addRandomBay(seaBlobs, rng, target, aMin, aMax, tMin, tMax, rMin, rMax, amp) {
  const a = rng.range(aMin, aMax);
  const t = rng.range(tMin, tMax);
  const p = ellipsePoint(target, Math.cos(a) * t, Math.sin(a) * t);
  const rr = rng.range(rMin, rMax);
  seaBlobs.push(makeEllipse(p.x, p.y, rr, rr, 0, amp));
}

function makePangaeaLayout(rng, attempt, blobAmp, tipAmp) {
  const s = 1 + 0.032 * attempt;
  const straitExtra = 1.3 * attempt;
  const straitAmp = -3.1 - 0.12 * attempt;
  const blobs = [];
  const seaBlobs = [];

  const mainCx = W * rng.range(0.355, 0.385);
  const mainCy = H * rng.range(0.47, 0.55);
  const main = makeEllipse(
    mainCx, mainCy,
    rng.range(32, 35) * s, rng.range(32, 35.5) * s,
    rng.range(-0.35, 0.35), blobAmp,
  );
  blobs.push(main);

  // Composite supercontinent: overlapping lobes around the core.
  const northLobe = makeEllipse(
    mainCx + rng.range(-5, 6),
    mainCy - main.ry * rng.range(0.78, 1.0),
    rng.range(25, 29) * s, rng.range(20, 22.5) * s,
    rng.range(-0.5, 0.5), blobAmp,
  );
  const southLobe = makeEllipse(
    mainCx + rng.range(-6, 5),
    mainCy + main.ry * rng.range(0.7, 0.92),
    rng.range(25, 29) * s, rng.range(17.5, 21) * s,
    rng.range(-0.5, 0.5), blobAmp,
  );
  const eastUpper = makeEllipse(
    mainCx + main.rx * rng.range(0.62, 0.82),
    mainCy - main.ry * rng.range(0.30, 0.52),
    rng.range(20, 24) * s, rng.range(20, 23) * s,
    rng.range(-0.6, 0.6), blobAmp,
  );
  const eastLower = makeEllipse(
    mainCx + main.rx * rng.range(0.58, 0.78),
    mainCy + main.ry * rng.range(0.34, 0.56),
    rng.range(20, 24) * s, rng.range(18, 21) * s,
    rng.range(-0.6, 0.6), blobAmp,
  );
  const westLobe = makeEllipse(
    mainCx - main.rx * rng.range(0.62, 0.82),
    mainCy + rng.range(-5, 5),
    rng.range(18.5, 22) * s, rng.range(23, 27) * s,
    rng.range(-0.4, 0.4), blobAmp,
  );
  blobs.push(northLobe, southLobe, eastUpper, eastLower, westLobe);

  // Polar cap + neck connect the supercontinent to the northern map edge.
  const tip = makeEllipse(
    clamp(northLobe.cx + rng.range(-4, 4), 22, W - 22),
    rng.range(-2.2, -0.6),
    rng.range(16, 19) * s, rng.range(11.5, 13.5) * s,
    rng.range(-0.35, 0.35), tipAmp,
  );
  const neck = makeEllipse(
    northLobe.cx + rng.range(-3, 3),
    H * rng.range(0.09, 0.12),
    rng.range(15, 18) * s, rng.range(11, 13.5) * s,
    rng.range(-0.3, 0.3), blobAmp,
  );
  blobs.push(tip, neck);

  // Two distant secondary continents beyond the eastern ocean.
  const ne = makeEllipse(
    clamp(W * rng.range(0.86, 0.905), W - 24, W - 15),
    H * rng.range(0.16, 0.24),
    rng.range(16.5, 19) * s, rng.range(13.5, 15.5) * s,
    rng.range(-0.6, 0.15), blobAmp,
  );
  const se = makeEllipse(
    clamp(W * rng.range(0.84, 0.895), W - 25, W - 16),
    H * rng.range(0.74, 0.82),
    rng.range(16, 18.5) * s, rng.range(13, 15.5) * s,
    rng.range(-0.15, 0.6), blobAmp,
  );
  blobs.push(ne, se);

  // Straits between the supercontinent and the secondary continents.
  addStraitBetween(seaBlobs, eastUpper, ne, straitExtra, straitAmp);
  addStraitBetween(seaBlobs, eastLower, se, straitExtra, straitAmp);

  // Internal sea, big coastal bay and a secondary bay.
  addRandomBay(seaBlobs, rng, main, -0.6, 0.6, 0.25, 0.45, 9, 12.5, -4.1 - 0.08 * attempt);
  const bayTarget = rng.pick([northLobe, southLobe, westLobe, eastLower]);
  addRandomBay(seaBlobs, rng, bayTarget, 0, TAU, 0.72, 0.86, 6, 9, -3.2);
  if (rng.chance(0.7)) {
    addRandomBay(seaBlobs, rng, rng.chance(0.5) ? ne : se, 0, TAU, 0.66, 0.84, 4.5, 6.5, -2.8);
  }

  // Islands in the distant ocean.
  addScatteredIsland(blobs, seaBlobs, rng, 6, 7.8, 0.65, 0.82, 6.5, 260, blobAmp);
  addScatteredIsland(blobs, seaBlobs, rng, 6, 7.8, 0.65, 0.82, 6.5, 260, blobAmp);
  for (let i = 0; i < 3; i += 1) {
    addScatteredIsland(blobs, seaBlobs, rng, 3.8, 5.2, 0.62, 0.82, 4.5, 180, blobAmp);
  }
  return { blobs, seaBlobs };
}

function makeTwinLayout(rng, attempt, blobAmp, tipAmp) {
  const s = 1 + 0.032 * attempt;
  const straitExtra = 1.2 * attempt;
  const straitAmp = -3.1 - 0.12 * attempt;
  const blobs = [];
  const seaBlobs = [];

  const leftCx = W * rng.range(0.198, 0.232);
  const rightCx = clamp(W - leftCx + rng.range(-2.5, 2.5), W * 0.755, W * 0.81);
  const leftCy = H * rng.range(0.48, 0.54);
  const rightCy = clamp(H - leftCy + rng.range(-2.5, 2.5), H * 0.46, H * 0.54);
  const leftRx = rng.range(33, 36.5) * s;
  const leftRy = rng.range(36, 39.5) * s;
  const rightRx = leftRx * rng.range(0.95, 1.05);
  const rightRy = leftRy * rng.range(0.95, 1.05);
  const left = makeEllipse(
    leftCx, clamp(leftCy, H * 0.46, H * 0.54),
    leftRx, leftRy, rng.range(-0.2, 0.2), blobAmp,
  );
  const right = makeEllipse(
    rightCx, rightCy,
    rightRx, rightRy, rng.range(-0.2, 0.2), blobAmp,
  );
  blobs.push(left, right);

  // Medium polar continent at the northern edge (also guarantees edge land).
  const medium = makeEllipse(
    clamp(W * rng.range(0.46, 0.54), 64, W - 64),
    H * rng.range(0.045, 0.078),
    rng.range(22, 25) * s, rng.range(13, 16) * s,
    rng.range(-0.25, 0.25), blobAmp,
  );
  blobs.push(medium);

  // Central sea/strait between the facing twins.
  const midX = (left.cx + left.rx + right.cx - right.rx) * 0.5;
  const midY = (left.cy + right.cy) * 0.5;
  const midR = rng.range(7.5, 10) + straitExtra;
  seaBlobs.push(makeEllipse(midX, midY, midR, midR, 0, straitAmp));

  // Bays on the outer coasts of each twin.
  addRandomBay(seaBlobs, rng, left, Math.PI * 0.58, Math.PI * 1.42, 0.7, 0.86, 5.5, 8, -3.0);
  addRandomBay(seaBlobs, rng, right, -Math.PI * 0.42, Math.PI * 0.42, 0.7, 0.86, 5.5, 8, -3.0);
  if (rng.chance(0.65)) {
    addRandomBay(seaBlobs, rng, rng.chance(0.5) ? left : right, 0, TAU, 0.7, 0.85, 4.5, 6.5, -2.8);
  }

  // A few islands: outer corners and the central sea ends.
  for (let i = 0; i < 4; i += 1) {
    addScatteredIsland(blobs, seaBlobs, rng, 5.5, 7.5, 0.62, 0.82, 6.5, 240, blobAmp);
  }
  for (let i = 0; i < 2; i += 1) {
    addScatteredIsland(blobs, seaBlobs, rng, 3.6, 4.8, 0.62, 0.82, 4.5, 180, blobAmp);
  }
  return { blobs, seaBlobs };
}

function makeArchipelagoLayout(rng, attempt, blobAmp, tipAmp) {
  const s = 1 + 0.032 * attempt;
  const straitExtra = 1.2 * attempt;
  const straitAmp = -3.0 - 0.12 * attempt;
  const blobs = [];
  const seaBlobs = [];

  const bigs = [];
  const addBig = (rx, ry, rot, cxWant, cyWant) => {
    const marginX = rx * 1.06 + 2.5;
    const marginY = ry * 1.14 + 2.5;
    const cx = clamp(cxWant, marginX, W - marginX);
    const cy = clamp(cyWant, marginY, H - marginY);
    const b = makeEllipse(cx, cy, rx, ry, rot, blobAmp);
    blobs.push(b);
    bigs.push(b);
    return b;
  };

  // Four large corner islands + one smaller central island (no dominant
  // central continent: every major island carries a modest share of land).
  const cornerBase = [
    [W * rng.range(0.17, 0.21), H * rng.range(0.21, 0.27)],
    [W * rng.range(0.775, 0.82), H * rng.range(0.185, 0.235)],
    [W * rng.range(0.225, 0.27), H * rng.range(0.735, 0.79)],
    [W * rng.range(0.745, 0.79), H * rng.range(0.73, 0.785)],
  ];
  let ne = null;
  for (let i = 0; i < 4; i += 1) {
    const rx = rng.range(24, 27.5) * s;
    const ry = rng.range(17.5, 21) * s;
    const b = addBig(rx, ry, rng.range(-0.65, 0.65), cornerBase[i][0], cornerBase[i][1]);
    if (i === 1) ne = b;
  }

  const midRx = rng.range(17, 19.5) * s;
  const midRy = rng.range(12.5, 15) * s;
  addBig(midRx, midRy, rng.range(-0.8, 0.8),
    W * rng.range(0.475, 0.535), H * rng.range(0.45, 0.55));

  // Northern polar cape attached to the north-east island -> edge land.
  const tip = makeEllipse(
    clamp(ne.cx + rng.range(-3, 3), 18, W - 18),
    rng.range(2, 4),
    rng.range(13, 16) * s, rng.range(12, 14.5) * s,
    rng.range(-0.3, 0.3), tipAmp,
  );
  blobs.push(tip);

  // Narrow channels between close major islands become real straits.
  const bigAll = [...bigs, tip];
  for (let i = 0; i < bigAll.length; i += 1) {
    for (let j = i + 1; j < bigAll.length; j += 1) {
      if (ellipseGap(bigAll[i], bigAll[j]) < 9) {
        addStraitBetween(seaBlobs, bigAll[i], bigAll[j], straitExtra, straitAmp);
      }
    }
  }

  // A few bays and lots of medium/small islands scattered across the sea.
  for (let i = 0; i < 4; i += 1) {
    addRandomBay(seaBlobs, rng, rng.pick(bigs), 0, TAU, 0.72, 0.86, 3.5, 5.5, -2.7);
  }
  for (let i = 0; i < 8; i += 1) {
    addScatteredIsland(blobs, seaBlobs, rng, 9, 11.5, 0.62, 0.82, 2.8, 900, blobAmp);
  }
  for (let i = 0; i < 6; i += 1) {
    addScatteredIsland(blobs, seaBlobs, rng, 3.8, 5.2, 0.65, 0.85, 2.5, 500, blobAmp);
  }
  return { blobs, seaBlobs };
}

function makeFracturedLayout(rng, attempt, blobAmp, tipAmp) {
  const s = 1 + 0.032 * attempt;
  const straitExtra = 1.2 * attempt;
  const straitAmp = -3.0 - 0.12 * attempt;
  const blobs = [];
  const seaBlobs = [];

  const cx = W * rng.range(0.49, 0.525);
  const cy = H * rng.range(0.485, 0.535);

  const northRx = rng.range(31, 35) * s;
  const northRy = rng.range(20, 23) * s;
  const north = makeEllipse(
    clamp(cx + rng.range(-4, 4), W * 0.35, W * 0.65),
    cy - H * rng.range(0.292, 0.322),
    northRx, northRy, rng.range(-0.18, 0.18), blobAmp,
  );
  const southRx = rng.range(29, 33) * s;
  const southRy = rng.range(18, 21) * s;
  const south = makeEllipse(
    clamp(cx + rng.range(-4, 4), W * 0.35, W * 0.65),
    cy + H * rng.range(0.285, 0.315),
    southRx, southRy, rng.range(-0.18, 0.18), blobAmp,
  );
  const westCx = W * rng.range(0.145, 0.175);
  const westRx = rng.range(25, 29) * s;
  const westRy = rng.range(25, 29) * s;
  const west = makeEllipse(
    westCx, cy + rng.range(-3, 3),
    westRx, westRy, rng.range(-0.22, 0.22), blobAmp,
  );
  const east = makeEllipse(
    clamp(W - westCx + rng.range(-2.5, 2.5), W * 0.79, W * 0.87),
    cy + rng.range(-3, 3),
    westRx * rng.range(0.94, 1.06), westRy * rng.range(0.94, 1.06),
    rng.range(-0.22, 0.22), blobAmp,
  );
  blobs.push(north, south, west, east);

  // Northern polar cap attached to the north continent -> edge land.
  const tip = makeEllipse(
    clamp(north.cx + rng.range(-3, 3), 20, W - 20),
    rng.range(-1.0, 1.0),
    rng.range(12, 15) * s, rng.range(10, 12.5) * s,
    rng.range(-0.3, 0.3), tipAmp,
  );
  blobs.push(tip);

  // Diagonal straits keep the four pieces separate around the central sea.
  addStraitBetween(seaBlobs, north, west, straitExtra, straitAmp);
  addStraitBetween(seaBlobs, north, east, straitExtra, straitAmp);
  addStraitBetween(seaBlobs, south, west, straitExtra, straitAmp);
  addStraitBetween(seaBlobs, south, east, straitExtra, straitAmp);

  // Central inland sea and coastal bays.
  const seaR = rng.range(7.5, 10);
  seaBlobs.push(makeEllipse(cx + rng.range(-3, 3), cy + rng.range(-3, 3), seaR, seaR, 0, straitAmp));
  for (const arm of [north, south, west, east]) {
    addRandomBay(seaBlobs, rng, arm, 0, TAU, 0.72, 0.86, 4.5, 7, -2.8);
  }

  // Medium islands in the four outer ocean corners.
  const cornerDefs = [
    [0.05, 0.17, 0.05, 0.20],
    [0.83, 0.95, 0.05, 0.20],
    [0.05, 0.17, 0.80, 0.95],
    [0.83, 0.95, 0.80, 0.95],
  ];
  for (const [x0, x1, y0, y1] of cornerDefs) {
    let placed = null;
    for (let tries = 0; tries < 110 && !placed; tries += 1) {
      const relax = tries > 55;
      const rx = rng.range(10, 12);
      const ry = rx * rng.range(0.62, 0.82);
      const rot = rng.range(0, Math.PI);
      const marginX = rx * 1.08 + 2;
      const marginY = ry * 1.15 + 2;
      const px = clamp(rng.range(x0 * W, x1 * W), marginX, W - marginX);
      const py = clamp(rng.range(y0 * H, y1 * H), marginY, H - marginY);
      const pad = relax ? 2.3 : 5;
      if (!pointClearOf(blobs, seaBlobs, px, py, rx, ry, pad)) continue;
      const b = makeEllipse(px, py, rx, ry, rot, blobAmp);
      blobs.push(b);
      placed = b;
    }
  }
  for (let i = 0; i < 2; i += 1) {
    addScatteredIsland(blobs, seaBlobs, rng, 3.5, 4.8, 0.65, 0.85, 3.5, 180, blobAmp);
  }
  return { blobs, seaBlobs };
}

function makeArchetypeLayout(archetypeKey, rng, attempt, blobAmp, tipAmp) {
  switch (archetypeKey) {
    case 'pangaea': return makePangaeaLayout(rng, attempt, blobAmp, tipAmp);
    case 'archipelago': return makeArchipelagoLayout(rng, attempt, blobAmp, tipAmp);
    case 'twin': return makeTwinLayout(rng, attempt, blobAmp, tipAmp);
    case 'fractured': return makeFracturedLayout(rng, attempt, blobAmp, tipAmp);
    default: return makePangaeaLayout(rng, attempt, blobAmp, tipAmp);
  }
}

function makeSafeArchetypeLayout(archetypeKey, step, blobAmp, tipAmp) {
  const k = step | 0;
  const s = 1 + 0.03 * k;
  const blobs = [];
  const seaBlobs = [];
  const addSea = (cx, cy, r, amp) => {
    seaBlobs.push(makeEllipse(cx, cy, r, r, 0, amp));
  };

  if (archetypeKey === 'pangaea') {
    const main = makeEllipse(62, 52, 33.5 * s, 34 * s, 0.12, blobAmp);
    const north = makeEllipse(64, 23, 27 * s, 21 * s, -0.2, blobAmp);
    const south = makeEllipse(62, 80, 27 * s, 19 * s, 0.18, blobAmp);
    const eastU = makeEllipse(88, 38, 22 * s, 22 * s, 0.35, blobAmp);
    const eastL = makeEllipse(86, 68, 22 * s, 19.5 * s, -0.3, blobAmp);
    const west = makeEllipse(38, 54, 20 * s, 26 * s, -0.15, blobAmp);
    const neck = makeEllipse(64, 11, 16.5 * s, 12 * s, 0, blobAmp);
    const tip = makeEllipse(64, -1.3, 17.5 * s, 12 * s, 0, tipAmp);
    const ne = makeEllipse(147, 23, 18 * s, 15 * s, -0.2, blobAmp);
    const se = makeEllipse(144, 80, 17.5 * s, 14.5 * s, 0.25, blobAmp);
    blobs.push(main, north, south, eastU, eastL, west, neck, tip, ne, se);
    blobs.push(
      makeEllipse(24, 20, 6.2 * s, 4.7 * s, 0.4, blobAmp),
      makeEllipse(154, 52, 5.8 * s, 4.5 * s, 1.0, blobAmp),
      makeEllipse(106, 94, 5.2 * s, 3.9 * s, 0.7, blobAmp),
      makeEllipse(26, 88, 5.0 * s, 3.7 * s, -0.4, blobAmp),
      makeEllipse(118, 12, 4.2 * s, 3.2 * s, 0.2, blobAmp),
    );
    addSea(68, 51, 10.5 * s, -4.1 - 0.08 * k);
    addSea(58, 78, 8 * s, -3.2);
    addSea(120, 30, 8.5 + 1.2 * k, -3.2 - 0.12 * k);
    addSea(121, 71, 8.5 + 1.2 * k, -3.2 - 0.12 * k);
    addSea(157, 43, 5 * s, -2.8);
    return { blobs, seaBlobs };
  }

  if (archetypeKey === 'twin') {
    blobs.push(
      makeEllipse(35, 52, 34.5 * s, 37.5 * s, 0.08, blobAmp),
      makeEllipse(133, 52, 34.5 * s, 37.5 * s, -0.08, blobAmp),
      makeEllipse(84, 6.2, 23.5 * s, 14.5 * s, 0, blobAmp),
      makeEllipse(84, 31, 5.5 * s, 4.2 * s, 0.3, blobAmp),
      makeEllipse(84, 80, 5.8 * s, 4.5 * s, -0.2, blobAmp),
      makeEllipse(18, 14, 5.2 * s, 4.0 * s, 0.5, blobAmp),
      makeEllipse(150, 14, 5.2 * s, 4.0 * s, 1.0, blobAmp),
      makeEllipse(16, 90, 5.0 * s, 3.8 * s, 0.4, blobAmp),
      makeEllipse(151, 91, 5.0 * s, 3.8 * s, -0.4, blobAmp),
    );
    addSea(84, 52, 9.5 + 1.2 * k, -3.2 - 0.12 * k);
    addSea(10, 46, 6.5 * s, -3.0);
    addSea(158, 60, 6.5 * s, -3.0);
    return { blobs, seaBlobs };
  }

  if (archetypeKey === 'archipelago') {
    const ne = makeEllipse(133, 22, 25.5 * s, 19 * s, -0.25, blobAmp);
    blobs.push(
      makeEllipse(31, 25, 25.5 * s, 19 * s, 0.3, blobAmp),
      ne,
      makeEllipse(41, 79, 25.5 * s, 19 * s, -0.2, blobAmp),
      makeEllipse(128, 78, 25.5 * s, 19 * s, 0.25, blobAmp),
      makeEllipse(85, 52, 17.5 * s, 13.5 * s, 0.2, blobAmp),
      makeEllipse(133, 2.5, 13 * s, 12 * s, 0, tipAmp),
      makeEllipse(13, 52, 11 * s, 7.8 * s, 0.5, blobAmp),
      makeEllipse(156, 52, 9.5 * s, 7 * s, -0.3, blobAmp),
      makeEllipse(84, 11, 11 * s, 7.5 * s, 0.2, blobAmp),
      makeEllipse(84, 91, 11 * s, 7.5 * s, -0.2, blobAmp),
      makeEllipse(60, 11, 4.5 * s, 3.5 * s, 0.4, blobAmp),
      makeEllipse(110, 92, 4.5 * s, 3.5 * s, 0.8, blobAmp),
    );
    addSea(62, 49, 6.5 + 1.2 * k, -3.0 - 0.12 * k);
    addSea(108, 50, 6.5 + 1.2 * k, -3.0 - 0.12 * k);
    addSea(66, 78, 6.5 + 1.2 * k, -3.0 - 0.12 * k);
    addSea(104, 77, 6.5 + 1.2 * k, -3.0 - 0.12 * k);
    return { blobs, seaBlobs };
  }

  // fractured
  const north = makeEllipse(84, 20, 31 * s, 20 * s, 0.05, blobAmp);
  const south = makeEllipse(84, 83, 29 * s, 18 * s, -0.05, blobAmp);
  const west = makeEllipse(26, 52, 25 * s, 26 * s, 0.08, blobAmp);
  const east = makeEllipse(142, 52, 25 * s, 26 * s, -0.08, blobAmp);
  blobs.push(
    north, south, west, east,
    makeEllipse(84, -0.5, 12.5 * s, 10 * s, 0, tipAmp),
    makeEllipse(15, 13, 10 * s, 7 * s, 0.4, blobAmp),
    makeEllipse(153, 13, 10 * s, 7 * s, -0.3, blobAmp),
    makeEllipse(15, 91, 10 * s, 7 * s, 0.7, blobAmp),
    makeEllipse(153, 91, 10 * s, 7 * s, -0.6, blobAmp),
    makeEllipse(36, 10, 4.5 * s, 3.5 * s, 0.2, blobAmp),
    makeEllipse(131, 9, 4.5 * s, 3.5 * s, 0.6, blobAmp),
  );
  addSea(84, 52, 9 * s, -3.0 - 0.12 * k);
  addSea(54, 36, 8 + 1.2 * k, -3.2 - 0.12 * k);
  addSea(114, 36, 8 + 1.2 * k, -3.2 - 0.12 * k);
  addSea(54, 68, 8 + 1.2 * k, -3.2 - 0.12 * k);
  addSea(114, 68, 8 + 1.2 * k, -3.2 - 0.12 * k);
  return { blobs, seaBlobs };
}

/**
 * Resolve an archetype option: unknown values fall back to classic; 'random'
 * deterministically hashes the seed to pick one of WORLD_ARCHETYPES.
 */
function resolveArchetype(actualSeed, requested) {
  if (typeof requested === 'string') {
    if (requested === 'random') {
      const n = WORLD_ARCHETYPES.length;
      const idx = hashSeed(`world-archetype:${actualSeed}`) % n;
      return WORLD_ARCHETYPES[idx].key;
    }
    if (Object.prototype.hasOwnProperty.call(WORLD_ARCHETYPE_BY_KEY, requested)) {
      return requested;
    }
  }
  return 'classic';
}

/**
 * Generate a deterministic world for the given seed.
 * Same seed → identical output (typed arrays are bit-identical).
 *
 * Every layout attempt is validated against the full contract gate (sea level
 * above zero, landRatio 0.38–0.46, ≥3 large landmasses of ≥350 tiles, a second
 * landmass of ≥350 tiles, ≥8 rivers, ≥12 terrain types incl. all key biomes,
 * land on the map edge, ≥100 settlement candidates of suitability ≥0.35 / ≥0.5).
 * Attempt 0 is the normal RNG-driven layout (bit-identical to the original
 * generator for seeds that passed before). If it fails the gate, retries grow
 * the positive blob radii (+7% per retry) while sliding the secondary
 * continents outward and widening the straits. If all retries fail, a fixed
 * balanced four-continent layout ladder is used. A world is never returned
 * without passing the gate.
 *
 * Options:
 *   options.archetype — 'classic' (default) | 'pangaea' | 'archipelago' |
 *   'twin' | 'fractured' | 'random'. Unknown values behave as 'classic'.
 *   Other archetypes use their own seeded layout + per-archetype retry and
 *   safe-fallback ladders, while sharing the full terrain/climate/river
 *   pipeline. Returned worlds carry archetype / archetypeName / archetypeDesc.
 *
 * @param {number} [seed=DEFAULT_SEED]
 * @param {{archetype?: string}} [options]
 */
export function generateWorld(seed = DEFAULT_SEED, options = {}) {
  const actualSeed = normalizeSeed(seed);
  const opts = options && typeof options === 'object' ? options : {};
  const archetypeKey = resolveArchetype(actualSeed, opts.archetype);
  const archetypeMeta = WORLD_ARCHETYPE_BY_KEY[archetypeKey] || WORLD_ARCHETYPE_BY_KEY.classic;
  for (let attempt = 0; attempt < MAX_WORLD_ATTEMPTS; attempt += 1) {
    const res = buildWorld(actualSeed, attempt, false, archetypeKey, archetypeMeta);
    if (res.ok) return res.world;
  }
  for (let step = 0; step < SAFE_LAYOUT_STEPS; step += 1) {
    const res = buildWorld(actualSeed, step, true, archetypeKey, archetypeMeta);
    if (res.ok) return res.world;
  }
  // Unreachable in practice (the safe ladder covers the whole contract gate);
  // never return a world that failed validation.
  throw new Error(`generateWorld: no layout satisfied the quality gates for seed ${actualSeed}`);
}

/**
 * One deterministic generation attempt for `actualSeed`.
 * @param {number} actualSeed
 * @param {number} attempt 0-based retry / fallback ladder index
 * @param {boolean} safeLayout use the fixed safe fallback layout
 * @param {string} archetypeKey resolved layout archetype
 * @param {{key:string,name:string,desc:string}} archetypeMeta
 */
function buildWorld(actualSeed, attempt, safeLayout, archetypeKey, archetypeMeta) {
  // Retry adjustments (attempt 0 = none): positive blob radii grow (more land
  // potential, so the quantile sea level stays safely above zero), the
  // secondary continents slide outward and straits widen (keeps the landmasses
  // apart). These resolve both rare failure modes: continents fusing into
  // fewer than three landmasses, and positive blob potential falling short of
  // the target land area (degenerate sea level at zero).
  const retry = attempt | 0;
  const radiusScale = 1 + 0.07 * retry;
  const straitExtra = 2.2 * retry;
  const pushOut = 2.4 * retry;
  const isClassic = archetypeKey === 'classic';
  const master = new RNG(actualSeed);

  const layoutFork = master.fork();
  // Classic keeps the exact original RNG stream. Other archetypes derive an
  // independent layout stream from (seed, archetype), so the same seed still
  // gets different positions/sizes/islands per archetype and per seed.
  const rLayout = isClassic ? layoutFork : new RNG(`${actualSeed}:${archetypeKey}:layout`);
  const rWarp = master.fork();
  const rCont = master.fork();
  const rOcean = master.fork();
  const rRidge = master.fork();
  const rClimate = master.fork();
  const rMisc = master.fork();

  const nWarp = new Noise2D(rWarp.fork());
  const nWarpFine = new Noise2D(rWarp.fork());
  const nCont = new Noise2D(rCont.fork());
  const nOcean = new Noise2D(rOcean.fork());
  const nRidge = new Noise2D(rRidge.fork());
  const nBelt = new Noise2D(rRidge.fork());
  const nRelief = new Noise2D(rRidge.fork());
  const nTemp = new Noise2D(rClimate.fork());
  const nMoist = new Noise2D(rClimate.fork());
  const nBeach = new Noise2D(rClimate.fork());
  const nSuit = new Noise2D(rMisc.fork());

  /* ---------- 1. Layout: continents, islands, seas ---------- */

  // Blob potential: each blob contributes amp * (1 - d²) inside its ellipse
  // (d = normalized radius). Amplitudes are large relative to the continental
  // noise term, so open ocean (blob potential 0) can never turn into land from
  // noise alone; coastline raggedness instead comes from noise *masked by*
  // blob proximity (see the potential field loop below).
  const blobAmp = 4;
  const tipAmp = 3.75;
  /** @type {Array<{cx:number,cy:number,rx:number,ry:number,cos:number,sin:number,amp:number}>} */
  const blobs = [];
  /** @type {Array<{cx:number,cy:number,rx:number,ry:number,cos:number,sin:number,amp:number}>} */
  const seaBlobs = [];

  if (isClassic) {
    // Main continent (large, slightly elongated, gently rotated)
    const mainCx = W * rLayout.range(0.455, 0.525);
    const mainCy = H * rLayout.range(0.46, 0.54);
    const mainRx = rLayout.range(48, 53) * radiusScale;
    const mainRy = rLayout.range(34, 38.5) * radiusScale;
    const mainRot = rLayout.range(-0.28, 0.28);
    const main = makeEllipse(mainCx, mainCy, mainRx, mainRy, mainRot, blobAmp);
    blobs.push(main);

    // West continent
    const westVertical = rLayout.chance(0.3);
    const west = makeEllipse(
      Math.max(W * 0.045, W * rLayout.range(0.055, 0.10) - pushOut),
      H * rLayout.range(0.34, 0.66),
      (westVertical ? rLayout.range(14, 17) : rLayout.range(17.5, 22.5)) * radiusScale,
      (westVertical ? rLayout.range(19.5, 24.5) : rLayout.range(14.5, 18)) * radiusScale,
      rLayout.range(-0.45, 0.45),
      blobAmp,
    );
    blobs.push(west);

    // North-east continent (polar tip reaches / crosses the northern edge)
    const northEast = makeEllipse(
      Math.min(W * 0.905, W * rLayout.range(0.835, 0.885) + pushOut),
      Math.max(H * 0.115, H * rLayout.range(0.14, 0.20) - 0.6 * retry),
      rLayout.range(21.5, 25.5) * radiusScale,
      rLayout.range(16.5, 19.5) * radiusScale,
      rLayout.range(-0.5, 0.15),
      blobAmp,
    );
    blobs.push(northEast);

    // South-east continent (polar tip reaches / crosses the southern edge)
    const southEast = makeEllipse(
      Math.min(W * 0.905, W * rLayout.range(0.83, 0.885) + pushOut),
      Math.min(H * 0.885, H * rLayout.range(0.805, 0.86) + 0.6 * retry),
      rLayout.range(21, 26) * radiusScale,
      rLayout.range(16.5, 19.5) * radiusScale,
      rLayout.range(-0.15, 0.5),
      blobAmp,
    );
    blobs.push(southEast);

    // Polar tips: guarantee both polar continents reach the top / bottom map edge
    blobs.push(makeEllipse(
      Math.min(W - 9, northEast.cx + rLayout.range(-3.5, 3.5)),
      rLayout.range(-2.4, -0.6),
      rLayout.range(13, 16.5) * radiusScale,
      rLayout.range(10, 13) * radiusScale,
      rLayout.range(-0.3, 0.3),
      tipAmp,
    ));
    blobs.push(makeEllipse(
      Math.min(W - 9, southEast.cx + rLayout.range(-3.5, 3.5)),
      H + rLayout.range(0.6, 2.4),
      rLayout.range(13, 16.5) * radiusScale,
      rLayout.range(10, 13) * radiusScale,
      rLayout.range(-0.3, 0.3),
      tipAmp,
    ));

    // Medium islands scattered in open sea. After 120 tries the size and
    // clearance relax slightly (smaller islets) so every seed gets its islands.
    const rIsl = rLayout.fork();
    const islandTarget = rLayout.int(4, 6);
    let islandsAdded = 0;
    for (let tries = 0; tries < 220 && islandsAdded < islandTarget; tries += 1) {
      const relax = tries >= 120;
      const cx = rIsl.range(W * 0.055, W * 0.945);
      const cy = rIsl.range(H * 0.11, H * 0.89);
      const rx = (relax ? rIsl.range(3.4, 4.8) : rIsl.range(4.3, 6.6)) * radiusScale;
      const ry = rx * rIsl.range(0.62, 0.92);
      const rot = rIsl.range(0, Math.PI);
      if (cx - rx * 1.15 < 3 || cx + rx * 1.15 > W - 3 || cy - ry * 1.15 < 3 || cy + ry * 1.15 > H - 3) continue;
      const pad = relax ? 4.5 : 7;
      let ok = true;
      for (let b = 0; b < blobs.length; b += 1) {
        const other = blobs[b];
        const dist = Math.hypot(cx - other.cx, cy - other.cy);
        const otherR = Math.min(other.rx, other.ry);
        const gapPx = (dist / otherR - 1.15) * otherR;
        if (gapPx < rx + pad) {
          ok = false;
          break;
        }
        // Ellipse-aware check as well (guards elongated continents)
        const loc = ellipseLocal(other, cx, cy);
        const d = Math.hypot(loc.lx, loc.ly);
        if (d < 1.12 + (rx + pad * 0.6) / otherR) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      blobs.push(makeEllipse(cx, cy, rx, ry, rot, blobAmp));
      islandsAdded += 1;
    }

    // Negative blobs: bays, inland seas and straits
    const addSea = (cx, cy, r, amp) => {
      seaBlobs.push(makeEllipse(cx, cy, r, r * 1.0, 0, amp));
    };

    // (a) A bay biting into the main continent
    {
      const a = rLayout.range(0, TAU);
      const t = rLayout.range(0.70, 0.86);
      const p = ellipsePoint(main, Math.cos(a) * t, Math.sin(a) * t);
      addSea(p.x, p.y, rLayout.range(6.5, 9.5), -3.0);
    }
    // (b) Optional inland sea inside the main continent
    if (rLayout.chance(0.65)) {
      const a = rLayout.range(0, TAU);
      const t = rLayout.range(0.20, 0.40);
      const p = ellipsePoint(main, Math.cos(a) * t, Math.sin(a) * t);
      addSea(p.x, p.y, rLayout.range(0.12, 0.18) * mainRx, -3.7);
    }
    // (c) Optional bay on a secondary continent
    if (rLayout.chance(0.6)) {
      const target = rLayout.chance(0.5) ? west : southEast;
      const a = rLayout.range(0, TAU);
      const t = rLayout.range(0.68, 0.84);
      const p = ellipsePoint(target, Math.cos(a) * t, Math.sin(a) * t);
      addSea(p.x, p.y, rLayout.range(4.5, 6.5), -2.8);
    }
    // (d) Sea straits between the main continent and its neighbours, so the
    //     landmasses stay distinct (a natural channel instead of a land bridge).
    //     Each strait is carved near the main continent's coast, on the line
    //     toward the neighbour, where the two ellipses would otherwise overlap.
    const addStrait = (other) => {
      const dx = other.cx - main.cx;
      const dy = other.cy - main.cy;
      const len = Math.hypot(dx, dy) || 1;
      const t = rLayout.range(0.84, 0.92);
      const reach = ellipseRadiusToward(main, other.cx, other.cy) * t;
      const px = main.cx + (dx / len) * reach;
      const py = main.cy + (dy / len) * reach;
      addSea(px, py, rLayout.range(8, 10) + straitExtra, -3.0 - 0.15 * retry);
    };
    addStrait(northEast);
    addStrait(southEast);
    addStrait(west);

    // Last-resort fallback: replace the random layout with the fixed balanced
    // layout (the seed still drives warp, climate, relief, rivers and terrain).
    if (safeLayout) {
      const safe = makeSafeLayout(attempt, blobAmp, tipAmp);
      blobs.length = 0;
      for (let i = 0; i < safe.blobs.length; i += 1) blobs.push(safe.blobs[i]);
      seaBlobs.length = 0;
      for (let i = 0; i < safe.seaBlobs.length; i += 1) seaBlobs.push(safe.seaBlobs[i]);
    }
  } else {
    // Non-classic layout: archetype-specific positive/negative blobs, with
    // matching retry and safe-fallback ladders that preserve the archetype.
    const layout = safeLayout
      ? makeSafeArchetypeLayout(archetypeKey, attempt, blobAmp, tipAmp)
      : makeArchetypeLayout(archetypeKey, rLayout, attempt, blobAmp, tipAmp);
    for (let i = 0; i < layout.blobs.length; i += 1) blobs.push(layout.blobs[i]);
    for (let i = 0; i < layout.seaBlobs.length; i += 1) seaBlobs.push(layout.seaBlobs[i]);
  }

  /* ---------- 2. Continental potential field ---------- */

  const score = new Float32Array(N);
  const wxArr = new Float32Array(N);
  const wyArr = new Float32Array(N);

  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = y * W + x;
      // Domain warp (large + fine)
      const wxn = fbm(nWarp, x / 58 + 3.1, y / 58 + 7.7, 3);
      const wyn = fbm(nWarp, x / 58 + 41.3, y / 58 + 19.2, 3);
      const wxf = fbm(nWarpFine, x / 17 + 1.7, y / 17 + 5.3, 2);
      const wyf = fbm(nWarpFine, x / 17 + 29.4, y / 17 + 13.8, 2);
      const wx = x + 13.5 * wxn + 3.6 * wxf;
      const wy = y + 12.0 * wyn + 3.6 * wyf;
      wxArr[i] = wx;
      wyArr[i] = wy;

      const cn = fbm(nCont, wx / 43 + 2.2, wy / 43 + 8.8, 5);

      let pos = 0;
      for (let b = 0; b < blobs.length; b += 1) {
        const bl = blobs[b];
        const dx = wx - bl.cx;
        const dy = wy - bl.cy;
        const lx = (dx * bl.cos + dy * bl.sin) / bl.rx;
        const ly = (-dx * bl.sin + dy * bl.cos) / bl.ry;
        const d2 = lx * lx + ly * ly;
        if (d2 < 1) {
          const v = bl.amp * (1 - d2);
          if (v > pos) pos = v;
        }
      }
      let neg = 0;
      for (let b = 0; b < seaBlobs.length; b += 1) {
        const bl = seaBlobs[b];
        const dx = wx - bl.cx;
        const dy = wy - bl.cy;
        const d2 = (dx * dx + dy * dy) / (bl.rx * bl.rx);
        if (d2 < 1) {
          const v = bl.amp * (1 - d2);
          if (v < neg) neg = v;
        }
      }
      // Noise only roughens coastlines where blob potential already exists;
      // far out at sea (pos = 0) the mask is 0 and the score stays ≤ 0.
      score[i] = pos + neg + 0.75 * cn * clamp01(pos * 2.5);
    }
  }

  /* ---------- 3. Land mask via quantile threshold ---------- */

  const sortedScore = Float64Array.from(score);
  sortedScore.sort();
  const targetRatio = isClassic
    ? rLayout.range(0.405, 0.432)
    : archetypeKey === 'archipelago'
      ? rLayout.range(0.389, 0.401)
      : rLayout.range(0.409, 0.428);
  const thrIdx = Math.min(N - 1, Math.max(0, Math.floor((1 - targetRatio) * N)));
  const threshold = sortedScore[thrIdx];

  // A non-positive threshold means the positive blob potential does not cover
  // the target land area. Open-ocean tiles have score exactly 0, so `>= 0`
  // would turn the whole map into land: reject the attempt instead. The retry
  // ladder in generateWorld() responds by growing the positive blob radii.
  if (!(threshold > 0)) {
    return {
      ok: false, world: null, reason: 'degenerate-sea-level',
      threshold, bigContinents: 0, secondSize: 0, riverCount: 0,
    };
  }

  const land = new Uint8Array(N);
  let landCount = 0;
  for (let i = 0; i < N; i += 1) {
    if (score[i] >= threshold) {
      land[i] = 1;
      landCount += 1;
    }
  }

  /* ---------- 4. BFS distances to land (water) / to water (land) ---------- */

  const queue = new Int32Array(N);
  const distW = new Int16Array(N).fill(-1); // water: 8-neighbor steps to nearest land
  const distL = new Int16Array(N).fill(-1); // land: 8-neighbor steps to nearest water
  {
    let qh = 0;
    let qt = 0;
    for (let i = 0; i < N; i += 1) {
      if (land[i]) {
        distW[i] = 0;
        queue[qt] = i;
        qt += 1;
      }
    }
    while (qh < qt) {
      const c = queue[qh];
      qh += 1;
      const cx = c % W;
      const cy = (c / W) | 0;
      const nd = distW[c] + 1;
      for (let oy = -1; oy <= 1; oy += 1) {
        const ny = cy + oy;
        if (ny < 0 || ny >= H) continue;
        for (let ox = -1; ox <= 1; ox += 1) {
          if (ox === 0 && oy === 0) continue;
          const nx = cx + ox;
          if (nx < 0 || nx >= W) continue;
          const ni = ny * W + nx;
          if (distW[ni] === -1) {
            distW[ni] = nd;
            queue[qt] = ni;
            qt += 1;
          }
        }
      }
    }
    qh = 0;
    qt = 0;
    for (let i = 0; i < N; i += 1) {
      if (!land[i]) {
        distL[i] = 0;
        queue[qt] = i;
        qt += 1;
      }
    }
    while (qh < qt) {
      const c = queue[qh];
      qh += 1;
      const cx = c % W;
      const cy = (c / W) | 0;
      const nd = distL[c] + 1;
      for (let oy = -1; oy <= 1; oy += 1) {
        const ny = cy + oy;
        if (ny < 0 || ny >= H) continue;
        for (let ox = -1; ox <= 1; ox += 1) {
          if (ox === 0 && oy === 0) continue;
          const nx = cx + ox;
          if (nx < 0 || nx >= W) continue;
          const ni = ny * W + nx;
          if (distL[ni] === -1) {
            distL[ni] = nd;
            queue[qt] = ni;
            qt += 1;
          }
        }
      }
    }
  }

  /* ---------- 5. Physical fields (raw), water tiles finalized here ---------- */

  const elevation = new Float32Array(N);
  const moisture = new Float32Array(N);
  const temperature = new Float32Array(N);
  const terrain = new Uint8Array(N);
  const heightRaw = new Float32Array(N);
  const tempBase = new Float32Array(N);
  const moistBase = new Float32Array(N);

  for (let y = 0; y < H; y += 1) {
    const lat = (y + 0.5) / H;
    const pd = Math.abs(2 * lat - 1); // 0 equator → 1 pole
    const tempLat = 1 - Math.pow(pd, 1.18) - 0.02;
    const itcz = Math.exp(-(pd * pd) / 0.030);
    const subtrop = Math.exp(-((pd - 0.31) * (pd - 0.31)) / 0.0225);
    const midlat = Math.exp(-((pd - 0.60) * (pd - 0.60)) / 0.021);
    for (let x = 0; x < W; x += 1) {
      const i = y * W + x;
      const wx = wxArr[i];
      const wy = wyArr[i];
      const tn = fbm(nTemp, x / 27 + 4.1, y / 27 + 9.3, 2);
      const mn = fbm(nMoist, wx / 40 + 13.7, wy / 40 + 2.9, 4);
      const tb = tempLat + 0.05 * tn;

      if (!land[i]) {
        // Water tile
        const dw = distW[i];
        const dn = fbm(nOcean, x / 21 + 5.3, y / 21 + 12.1, 2);
        const depthT = clamp01((dw - 1) / 9);
        let el = SEA_LEVEL * (0.97 - 0.86 * depthT) + 0.01 * dn;
        if (el < 0.02) el = 0.02;
        else if (el > SEA_LEVEL - 0.006) el = SEA_LEVEL - 0.006;
        elevation[i] = el;
        temperature[i] = clamp01(tb);
        moisture[i] = clamp01(0.86 + 0.16 * mn);
        tempBase[i] = clamp01(tb);
        moistBase[i] = moisture[i];
        if (dw === 1) terrain[i] = TERRAIN.COAST;
        else if (dw + dn * 1.8 < 3.4) terrain[i] = TERRAIN.OCEAN;
        else terrain[i] = TERRAIN.DEEP_OCEAN;
      } else {
        // Land tile: relief + raw climate
        const dl = distL[i];
        const interior = smoothstep(0, 12, dl);
        const rg = ridged(nRidge, wx / 31 + 7.3, wy / 31 + 2.9, 4);
        const beltN = fbm(nBelt, wx / 57 + 9.3, wy / 57 + 3.1, 2) * 0.5 + 0.5;
        const belt = smoothstep(0.32, 0.72, beltN);
        const mf = rg * (0.35 + 0.65 * belt);
        const relief = fbm(nRelief, wx / 15 + 3.9, wy / 15 + 6.1, 3) * 0.5 + 0.5;
        const h = 0.05 + 0.26 * interior + 0.04 * interior
          + 0.92 * Math.pow(mf, 1.2) * (0.28 + 0.72 * interior)
          + 0.22 * (relief - 0.5);
        heightRaw[i] = h;
        tempBase[i] = clamp01(tb);
        const coastalWet = Math.exp(-Math.max(0, dl - 1) / 5.5);
        const mb = 0.455 + 0.21 * itcz - 0.30 * subtrop + 0.11 * midlat
          + 0.28 * mn + 0.22 * (coastalWet - 0.30);
        moistBase[i] = clamp01(mb);
      }
    }
  }

  /* ---------- 6. Land heights → quantiles, final climate, terrain ---------- */

  const landHeights = new Float64Array(landCount);
  {
    let k = 0;
    for (let i = 0; i < N; i += 1) {
      if (land[i]) {
        landHeights[k] = heightRaw[i];
        k += 1;
      }
    }
    landHeights.sort();
  }
  const hillT = landHeights[Math.min(landCount - 1, Math.floor(landCount * 0.755))];
  const mountT = landHeights[Math.min(landCount - 1, Math.floor(landCount * 0.922))];
  let hScale = landHeights[Math.min(landCount - 1, Math.floor(landCount * 0.997))];
  if (!(hScale > 0.25)) hScale = 0.8;

  const coast = new Uint8Array(N);
  const hNormArr = new Float32Array(N);

  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = y * W + x;
      if (!land[i]) continue;
      const h = heightRaw[i];
      const hNorm = clamp01(h / hScale);
      hNormArr[i] = hNorm;
      const t = clamp01(tempBase[i] - 0.30 * Math.max(0, hNorm - 0.22));
      const m = moistBase[i];
      elevation[i] = SEA_LEVEL + (1 - SEA_LEVEL) * hNorm;
      temperature[i] = t;
      moisture[i] = m;
      const isCoast = distL[i] === 1;
      coast[i] = isCoast ? 1 : 0;

      let ter;
      if (h >= mountT) {
        ter = TERRAIN.MOUNTAIN;
      } else if (h >= hillT) {
        ter = t < 0.075 ? TERRAIN.SNOW : t < 0.25 ? TERRAIN.TUNDRA : TERRAIN.HILLS;
      } else if (
        isCoast && t > 0.27 && t < 0.86 && h < hillT * 0.66
        && fbm(nBeach, x / 7.3 + 1.1, y / 7.3 + 3.3, 2) > 0.08
      ) {
        ter = TERRAIN.BEACH;
      } else if (t < 0.075) {
        ter = TERRAIN.SNOW;
      } else if (t < 0.25) {
        ter = m > 0.54 ? TERRAIN.FOREST : TERRAIN.TUNDRA;
      } else if (t < 0.45) {
        ter = m < 0.30 ? TERRAIN.STEPPE : m < 0.58 ? TERRAIN.GRASSLAND : TERRAIN.FOREST;
      } else if (t < 0.67) {
        if (m < 0.27) ter = TERRAIN.DESERT;
        else if (m < 0.42) ter = t > 0.60 ? TERRAIN.SAVANNA : TERRAIN.STEPPE;
        else if (m < 0.58) ter = t > 0.62 ? TERRAIN.SAVANNA : TERRAIN.GRASSLAND;
        else ter = TERRAIN.FOREST;
      } else if (m < 0.30) {
        ter = TERRAIN.DESERT;
      } else if (m < 0.44) {
        ter = TERRAIN.STEPPE;
      } else if (m < 0.57) {
        ter = TERRAIN.SAVANNA;
      } else if (m < 0.65) {
        ter = TERRAIN.FOREST;
      } else {
        ter = TERRAIN.JUNGLE;
      }
      terrain[i] = ter;
    }
  }

  /* ---------- 7. Rivers: priority-flood drainage + accumulation ---------- */

  const filled = new Float32Array(N);
  const parent = new Int32Array(N).fill(-1);
  const visited = new Uint8Array(N);
  const order = new Int32Array(N);
  let ordCount = 0;
  {
    const heap = new MinHeap(N + 8, filled);
    for (let i = 0; i < N; i += 1) {
      if (!land[i]) {
        visited[i] = 1;
        filled[i] = elevation[i];
        heap.push(i);
      }
    }
    while (heap.size > 0) {
      const c = heap.pop();
      const cx = c % W;
      const cy = (c / W) | 0;
      const fc = filled[c];
      for (let oy = -1; oy <= 1; oy += 1) {
        const ny = cy + oy;
        if (ny < 0 || ny >= H) continue;
        for (let ox = -1; ox <= 1; ox += 1) {
          if (ox === 0 && oy === 0) continue;
          const nx = cx + ox;
          if (nx < 0 || nx >= W) continue;
          const ni = ny * W + nx;
          if (land[ni] === 0 || visited[ni] === 1) continue;
          visited[ni] = 1;
          parent[ni] = c;
          const e = elevation[ni];
          const f = fc + 1e-5;
          filled[ni] = e > f ? e : f;
          order[ordCount] = ni;
          ordCount += 1;
          heap.push(ni);
        }
      }
    }
  }

  // Rainfall per land cell: wet regions + strong orographic rainfall on
  // hills and mountains, so rivers originate in highlands and grow downstream.
  const acc = new Float32Array(N);
  for (let k = 0; k < ordCount; k += 1) {
    const c = order[k];
    const hn = hNormArr[c];
    acc[c] = 0.15 + 0.75 * moisture[c] + 5.0 * (hn > 0.40 ? hn - 0.40 : 0);
  }
  for (let k = ordCount - 1; k >= 0; k -= 1) {
    const c = order[k];
    const p = parent[c];
    if (p >= 0) acc[p] += acc[c];
  }

  const accList = new Float64Array(ordCount);
  for (let k = 0; k < ordCount; k += 1) accList[k] = acc[order[k]];
  accList.sort();

  const river = new Uint8Array(N);

  // 4-connected land components → guarantee each sizeable landmass has a river
  const compId = new Int32Array(N).fill(-1);
  const compSize = [];
  const compHasRiver = [];
  const compMaxCell = [];
  const compMaxAcc = [];
  const bq = new Int32Array(N);
  for (let s = 0; s < N; s += 1) {
    if (!land[s] || compId[s] !== -1) continue;
    const id = compSize.length;
    let qh = 0;
    let qt = 0;
    bq[qt] = s;
    qt += 1;
    compId[s] = id;
    let size = 0;
    let maxCell = s;
    let maxAcc = acc[s];
    while (qh < qt) {
      const c = bq[qh];
      qh += 1;
      size += 1;
      if (acc[c] > maxAcc) {
        maxAcc = acc[c];
        maxCell = c;
      }
      const cx = c % W;
      const cy = (c / W) | 0;
      if (cx > 0) {
        const nb = c - 1;
        if (land[nb] && compId[nb] === -1) { compId[nb] = id; bq[qt] = nb; qt += 1; }
      }
      if (cx < W - 1) {
        const nb = c + 1;
        if (land[nb] && compId[nb] === -1) { compId[nb] = id; bq[qt] = nb; qt += 1; }
      }
      if (cy > 0) {
        const nb = c - W;
        if (land[nb] && compId[nb] === -1) { compId[nb] = id; bq[qt] = nb; qt += 1; }
      }
      if (cy < H - 1) {
        const nb = c + W;
        if (land[nb] && compId[nb] === -1) { compId[nb] = id; bq[qt] = nb; qt += 1; }
      }
    }
    compSize.push(size);
    compHasRiver.push(0);
    compMaxCell.push(maxCell);
    compMaxAcc.push(maxAcc);
  }

  // River count = number of sources (river cells with no upstream river cell)
  // + one fallback source for every large component without any river.
  const FALLBACK_MIN = 110;
  const upTmp = new Uint8Array(N);
  const countSources = (T) => {
    upTmp.fill(0);
    for (let k = 0; k < ordCount; k += 1) {
      const c = order[k];
      if (acc[c] >= T) {
        const p = parent[c];
        if (p >= 0 && land[p] === 1 && acc[p] >= T) upTmp[p] = 1;
      }
    }
    let n = 0;
    for (let k = 0; k < ordCount; k += 1) {
      const c = order[k];
      if (acc[c] >= T && upTmp[c] === 0) n += 1;
    }
    for (let id = 0; id < compSize.length; id += 1) {
      if (compSize[id] >= FALLBACK_MIN && compMaxAcc[id] < T) n += 1;
    }
    return n;
  };

  const MIN_RIVERS = 12;
  const riverShare = 0.011;
  let riverThr = accList[Math.min(ordCount - 1, Math.max(0, Math.floor((1 - riverShare) * ordCount)))];
  if (riverThr < 16) riverThr = 16;
  // Lower the accumulation threshold if the network would have too few rivers.
  for (let guard = 0; guard < 14 && riverThr > 5 && countSources(riverThr) < MIN_RIVERS; guard += 1) {
    riverThr *= 0.88;
  }

  const r2 = riverThr * 1.75;
  const r3 = riverThr * 3.05;
  for (let i = 0; i < N; i += 1) {
    if (!land[i]) continue;
    const a = acc[i];
    if (a >= r3) river[i] = 3;
    else if (a >= r2) river[i] = 2;
    else if (a >= riverThr) river[i] = 1;
    if (river[i] > 0) compHasRiver[compId[i]] = 1;
  }
  for (let id = 0; id < compSize.length; id += 1) {
    if (compHasRiver[id] || compSize[id] < FALLBACK_MIN) continue;
    let cur = compMaxCell[id];
    while (cur >= 0 && land[cur]) {
      if (river[cur] === 0) river[cur] = 1;
      cur = parent[cur];
    }
  }

  // Sources = river cells with no upstream river cell (via flow tree)
  const hasUp = new Uint8Array(N);
  for (let i = 0; i < N; i += 1) {
    if (river[i] === 0) continue;
    const p = parent[i];
    if (p >= 0 && river[p] > 0) hasUp[p] = 1;
  }
  const riverSources = [];
  for (let s = 0; s < N; s += 1) {
    if (river[s] > 0 && hasUp[s] === 0) riverSources.push(s);
  }

  // Extend every headwater upslope along the highest tributary (up to 16
  // steps), so each river visibly rises in the hills / mountains instead of
  // appearing in the middle of a lowland plain.
  for (let k = 0; k < riverSources.length; k += 1) {
    let cur = riverSources[k];
    for (let step = 0; step < 16; step += 1) {
      const cx = cur % W;
      const cy = (cur / W) | 0;
      let best = -1;
      let bestE = elevation[cur];
      for (let oy = -1; oy <= 1; oy += 1) {
        const ny = cy + oy;
        if (ny < 0 || ny >= H) continue;
        for (let ox = -1; ox <= 1; ox += 1) {
          if (ox === 0 && oy === 0) continue;
          const nx = cx + ox;
          if (nx < 0 || nx >= W) continue;
          const ni = ny * W + nx;
          if (land[ni] === 0 || parent[ni] !== cur || river[ni] !== 0) continue;
          if (elevation[ni] > bestE) {
            bestE = elevation[ni];
            best = ni;
          }
        }
      }
      if (best < 0) break;
      river[best] = 1;
      cur = best;
    }
    riverSources[k] = cur;
  }

  const rivers = [];
  for (let k = 0; k < riverSources.length; k += 1) {
    const s = riverSources[k];
    const landPts = [];
    let cur = s;
    let maxStr = 0;
    let outlet = -1;
    for (let guard = 0; guard < N; guard += 1) {
      landPts.push({ x: (cur % W) + 0.5, y: ((cur / W) | 0) + 0.5 });
      if (river[cur] > maxStr) maxStr = river[cur];
      const p = parent[cur];
      if (p < 0) break;
      if (land[p] === 0) {
        outlet = p; // mouth: sea tile
        break;
      }
      cur = p;
    }
    // Smooth the land course (tile centers kept at source & mouth), then a
    // single straight step from the river mouth into the sea tile.
    const points = smoothPolyline(landPts, 2);
    if (outlet >= 0) {
      points.push({ x: (outlet % W) + 0.5, y: ((outlet / W) | 0) + 0.5 });
    }
    rivers.push({ points, width: 0.4 + 0.25 * maxStr });
  }

  /* ---------- 8. Fresh water halo ---------- */

  const freshWater = new Uint8Array(N);
  for (let i = 0; i < N; i += 1) {
    if (river[i] === 0) continue;
    freshWater[i] = 1;
    const cx = i % W;
    const cy = (i / W) | 0;
    for (let oy = -1; oy <= 1; oy += 1) {
      const ny = cy + oy;
      if (ny < 0 || ny >= H) continue;
      for (let ox = -1; ox <= 1; ox += 1) {
        const nx = cx + ox;
        if (nx < 0 || nx >= W) continue;
        const ni = ny * W + nx;
        if (land[ni]) freshWater[ni] = 1;
      }
    }
  }

  /* ---------- 9. Suitability (0..1, water = 0) ---------- */

  const suitability = new Float32Array(N);
  let suit35Count = 0;
  let suit50Count = 0;
  let suit62Count = 0;
  let suitSum = 0;
  let suitMax = 0;
  let freshLandCount = 0;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = y * W + x;
      if (!land[i]) continue;
      const t = terrain[i];
      let s = TERRAIN_META[t].settle;
      if (t !== TERRAIN.MOUNTAIN && t !== TERRAIN.SNOW) {
        if (freshWater[i]) s += 0.15;
        if (coast[i]) s += 0.07;
        s += 0.06 * (1 - hNormArr[i]);
        s += 0.05 * fbm(nSuit, x / 9.5 + 3.7, y / 9.5 + 8.1, 2);
      }
      const sv = s < 0.02 ? 0.02 : s > 0.99 ? 0.99 : s;
      suitability[i] = sv;
      suitSum += sv;
      if (sv > suitMax) suitMax = sv;
      if (freshWater[i]) freshLandCount += 1;
      if (sv >= 0.35) suit35Count += 1;
      if (sv >= 0.5) suit50Count += 1;
      if (sv >= 0.62) suit62Count += 1;
    }
  }
  let riverTiles = 0;
  const compRiverCells = new Int32Array(compSize.length);
  for (let i = 0; i < N; i += 1) {
    if (river[i] > 0) {
      riverTiles += 1;
      compRiverCells[compId[i]] += 1;
    }
  }
  const compGood = new Int32Array(compSize.length);
  for (let i = 0; i < N; i += 1) {
    if (land[i] && suitability[i] >= 0.62) compGood[compId[i]] += 1;
  }

  /* ---------- 10. Contract quality gate ---------- */

  const landRatio = landCount / N;

  // Terrain variety (all 14 types + the key biomes required by the contract).
  const terrainSeen = new Uint8Array(14);
  for (let i = 0; i < N; i += 1) terrainSeen[terrain[i]] = 1;
  let terrainKinds = 0;
  for (let t = 0; t < 14; t += 1) terrainKinds += terrainSeen[t];
  const keyTerrains = terrainSeen[TERRAIN.MOUNTAIN] && terrainSeen[TERRAIN.DESERT]
    && terrainSeen[TERRAIN.TUNDRA] && terrainSeen[TERRAIN.FOREST] && terrainSeen[TERRAIN.GRASSLAND];

  // Land touching the map edge (the border must not be an all-ocean frame).
  let edgeLand = 0;
  for (let x = 0; x < W; x += 1) {
    edgeLand += land[x] + land[(H - 1) * W + x];
  }
  for (let y = 1; y < H - 1; y += 1) {
    edgeLand += land[y * W] + land[y * W + W - 1];
  }

  // Large landmasses (4-connected components, same definition as the contract
  // checks: ≥ 350 tiles = large continent; second largest ≥ 350 tiles).
  let bigContinents = 0;
  let largest = 0;
  let secondSize = 0;
  for (let id = 0; id < compSize.length; id += 1) {
    const sz = compSize[id];
    if (sz >= 350) bigContinents += 1;
    if (sz > largest) {
      secondSize = largest;
      largest = sz;
    } else if (sz > secondSize) {
      secondSize = sz;
    }
  }

  // Non-classic archetypes additionally enforce the full simulation-facing
  // contract (same invariants the test suite checks for classic worlds), so a
  // rare bad seed retries / uses its own archetype-specific safe layout
  // instead of returning a degenerate world. Classic keeps its original gate
  // untouched for bit-identical regression behaviour.
  let extraOk = true;
  if (!isClassic) {
    let tinyCount = 0;
    for (let id = 0; id < compSize.length; id += 1) {
      const sz = compSize[id];
      if (sz < 12) tinyCount += 1;
      if (sz >= 150 && (compGood[id] < 8 || compRiverCells[id] === 0)) extraOk = false;
    }
    const suitMean = suitSum / landCount;
    extraOk = extraOk
      && tinyCount <= 18
      && suitMean > 0.38 && suitMean < 0.72
      && suitMax > 0.75
      && suit50Count / landCount > 0.25
      && suit62Count >= 150
      && freshLandCount / landCount > 0.045
      && riverTiles > 60;
  }

  const ok = threshold > 0
    && landRatio >= 0.38 && landRatio <= 0.46
    && bigContinents >= 3
    && secondSize >= 350
    && rivers.length >= 8
    && terrainKinds >= 12
    && keyTerrains
    && edgeLand > 0
    && suit35Count >= 100
    && suit50Count >= 100
    && extraOk;

  const world = {
    seed: actualSeed,
    width: W,
    height: H,
    seaLevel: SEA_LEVEL,
    archetype: archetypeKey,
    archetypeName: archetypeMeta.name,
    archetypeDesc: archetypeMeta.desc,
    terrain,
    elevation,
    moisture,
    temperature,
    suitability,
    river,
    freshWater,
    land,
    coast,
    rivers,
    landRatio,
  };
  return {
    ok, world,
    reason: ok ? 'ok' : 'quality-gate',
    bigContinents, secondSize, riverCount: rivers.length,
    landRatio, threshold, terrainKinds, edgeLand, suit35Count, suit50Count,
  };
}

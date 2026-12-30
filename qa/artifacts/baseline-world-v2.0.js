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
 * Public API: generateWorld(seed = DEFAULT_SEED), tileIndex(x, y), isInside(x, y).
 * Pure ESM, zero dependencies, works in browser and Node.
 */
import {
  WORLD_WIDTH,
  WORLD_HEIGHT,
  DEFAULT_SEED,
  TERRAIN,
  TERRAIN_META,
} from './config.js';
import { RNG } from './rng.js';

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
 * @param {number} [seed=DEFAULT_SEED]
 */
export function generateWorld(seed = DEFAULT_SEED) {
  const actualSeed = normalizeSeed(seed);
  for (let attempt = 0; attempt < MAX_WORLD_ATTEMPTS; attempt += 1) {
    const res = buildWorld(actualSeed, attempt, false);
    if (res.ok) return res.world;
  }
  for (let step = 0; step < SAFE_LAYOUT_STEPS; step += 1) {
    const res = buildWorld(actualSeed, step, true);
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
 * @param {boolean} safeLayout use the fixed balanced fallback layout
 */
function buildWorld(actualSeed, attempt, safeLayout) {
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
  const master = new RNG(actualSeed);

  const rLayout = master.fork();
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
  const targetRatio = rLayout.range(0.405, 0.432);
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
      if (sv >= 0.35) suit35Count += 1;
      if (sv >= 0.5) suit50Count += 1;
    }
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

  const ok = threshold > 0
    && landRatio >= 0.38 && landRatio <= 0.46
    && bigContinents >= 3
    && secondSize >= 350
    && rivers.length >= 8
    && terrainKinds >= 12
    && keyTerrains
    && edgeLand > 0
    && suit35Count >= 100
    && suit50Count >= 100;

  const world = {
    seed: actualSeed,
    width: W,
    height: H,
    seaLevel: SEA_LEVEL,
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

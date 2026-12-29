/**
 * Dev-W self tests: js/rng.js + js/world.js
 * Run: node tests/world.test.mjs [--maps] [--verbose] [--map-seeds=1,42,...]
 *   --maps       print ASCII minimaps for seeds 42, 70417, 20261229
 *   --verbose    print terrain mix summary
 *   --map-seeds  print ASCII minimaps for the given (comma-separated) seeds from SEEDS
 */
import assert from 'node:assert/strict';
import {
  WORLD_WIDTH, WORLD_HEIGHT, DEFAULT_SEED, TERRAIN, TERRAIN_META, getEraForTech,
} from '../js/config.js';
import { RNG, hashSeed, makeSeed } from '../js/rng.js';
import * as worldMod from '../js/world.js';
import { generateWorld, tileIndex, isInside } from '../js/world.js';

const SEEDS = [
  1, 42, 70417, 123456, 99999, 20261229,
  7, 2024, 314159, 88888, 13579, 24680,
  1000001, 4294967295, 555, 9001,
  // L-11 regression: seed 1435 used to collapse into a 96.4% single-land world
  // (degenerate quantile sea level at 0). Seed 0 = boundary, seed 93 = QA slowest.
  1435, 0, 93,
];
const SHOW_MAPS = process.argv.includes('--maps');
const VERBOSE = process.argv.includes('--verbose') || SHOW_MAPS;
const MAP_SEED_ARG = process.argv.find((a) => a.startsWith('--map-seeds='));
const EXTRA_MAP_SEEDS = MAP_SEED_ARG
  ? MAP_SEED_ARG.slice('--map-seeds='.length).split(',').map((s) => Number(s.trim())).filter(Number.isFinite)
  : [];

let failures = 0;
let checks = 0;
function test(name, fn) {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures += 1;
    console.error(`  ✗ ${name}\n    ${err && err.message ? err.message : err}`);
  }
}
function section(title) {
  console.log(`\n== ${title} ==`);
}

/* ------------------------------------------------------------------ */
/* 0. Contract exports                                                 */
/* ------------------------------------------------------------------ */
section('0. Exports & contract surface');

test('world module exports generateWorld / tileIndex / isInside', () => {
  assert.equal(typeof worldMod.generateWorld, 'function');
  assert.equal(typeof worldMod.tileIndex, 'function');
  assert.equal(typeof worldMod.isInside, 'function');
});

test('rng module exports RNG / hashSeed / makeSeed', () => {
  assert.equal(typeof RNG, 'function');
  assert.equal(typeof hashSeed, 'function');
  assert.equal(typeof makeSeed, 'function');
});

test('tileIndex & isInside', () => {
  assert.equal(tileIndex(0, 0), 0);
  assert.equal(tileIndex(5, 3), 3 * WORLD_WIDTH + 5);
  assert.equal(tileIndex(167, 103), WORLD_WIDTH * WORLD_HEIGHT - 1);
  assert.equal(isInside(0, 0), true);
  assert.equal(isInside(167, 103), true);
  assert.equal(isInside(-1, 0), false);
  assert.equal(isInside(0, -1), false);
  assert.equal(isInside(168, 0), false);
  assert.equal(isInside(0, 104), false);
  assert.equal(isInside(1.5, 2), false);
  assert.equal(isInside(NaN, 2), false);
});

/* ------------------------------------------------------------------ */
/* 1. RNG                                                              */
/* ------------------------------------------------------------------ */
section('1. RNG / hashSeed / makeSeed');

test('hashSeed deterministic, uint32, distinct', () => {
  for (const v of [0, 1, 2, 42, 70417, 123456, -5, 1.5, 'abc', '세계', '']) {
    const h = hashSeed(v);
    assert.ok(Number.isInteger(h) && h >= 0 && h <= 0xffffffff, `uint32 for ${v}`);
    assert.equal(hashSeed(v), h);
  }
  const seen = new Set();
  for (let i = 0; i < 500; i += 1) seen.add(hashSeed(i));
  assert.ok(seen.size > 495, 'sequential seeds should scatter');
  assert.notEqual(hashSeed(1), hashSeed(2));
  assert.notEqual(hashSeed('1'), hashSeed('2'));
});

test('RNG deterministic streams & method contracts', () => {
  const a = new RNG(42);
  const b = new RNG(42);
  const vals = [];
  for (let i = 0; i < 100; i += 1) {
    const x = a.next();
    vals.push(x);
    assert.equal(x, b.next());
    assert.ok(x >= 0 && x < 1);
  }
  assert.ok(new Set(vals).size > 90);
  const r = new RNG(123);
  for (let i = 0; i < 200; i += 1) {
    const v = r.range(-3, 5);
    assert.ok(v >= -3 && v < 5);
    const n = r.int(2, 6);
    assert.ok(Number.isInteger(n) && n >= 2 && n <= 6);
  }
  const seenInts = new Set();
  for (let i = 0; i < 400; i += 1) seenInts.add(r.int(1, 6));
  for (let k = 1; k <= 6; k += 1) assert.ok(seenInts.has(k), `int covers ${k}`);
  assert.ok(r.chance(1));
  assert.ok(!r.chance(0));
  const arr = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const orig = [...arr];
  const out = r.shuffle(arr);
  assert.equal(out, arr);
  assert.deepEqual([...arr].sort((x, y) => x - y), orig);
  const picks = new Set();
  for (let i = 0; i < 50; i += 1) picks.add(r.pick(['a', 'b', 'c']));
  assert.ok(picks.has('a') && picks.has('b') && picks.has('c'));
  assert.equal(r.pick([]), undefined);
  // fork: independent streams, deterministic for the same parent state
  const parent = new RNG(777);
  const f1 = parent.fork();
  const f2 = parent.fork();
  assert.notEqual(f1.next(), f2.next());
  const p2 = new RNG(777);
  const f3 = p2.fork();
  const p3 = new RNG(777);
  const f4 = p3.fork();
  assert.equal(f4.next(), f3.next());
  // child stream is independent from further parent draws
  const childA = p2.fork();
  parent.next();
  parent.next();
  const childB = p3.fork();
  assert.equal(childA.next(), childB.next());
});

test('makeSeed returns fresh positive integers', () => {
  const a = makeSeed();
  const b = makeSeed();
  assert.ok(Number.isInteger(a) && a > 0);
  assert.ok(Number.isInteger(b) && b > 0);
  // may extremely rarely collide; only check shape
});

/* ------------------------------------------------------------------ */
/* 2. Full world invariants per seed                                   */
/* ------------------------------------------------------------------ */
section('2. World invariants across seeds');

const TIMINGS = [];
const ROWS = [];

function biomeOf(terrain, x, y) {
  const t = terrain[y * WORLD_WIDTH + x];
  switch (t) {
    case TERRAIN.DEEP_OCEAN: return ' ';
    case TERRAIN.OCEAN: return '.';
    case TERRAIN.COAST: return '~';
    case TERRAIN.BEACH: return ':';
    case TERRAIN.DESERT: return 'd';
    case TERRAIN.STEPPE: return 's';
    case TERRAIN.GRASSLAND: return ',';
    case TERRAIN.SAVANNA: return 'v';
    case TERRAIN.FOREST: return 'f';
    case TERRAIN.JUNGLE: return 'j';
    case TERRAIN.HILLS: return 'h';
    case TERRAIN.MOUNTAIN: return 'M';
    case TERRAIN.TUNDRA: return 't';
    case TERRAIN.SNOW: return '*';
    default: return '?';
  }
}

function asciiMap(world) {
  const lines = [];
  for (let y = 0; y < WORLD_HEIGHT; y += 2) {
    let line = '';
    for (let x = 0; x < WORLD_WIDTH; x += 1) {
      // combine two rows: land wins over water, river shown as '='
      const i1 = y * WORLD_WIDTH + x;
      const i2 = Math.min(WORLD_HEIGHT - 1, y + 1) * WORLD_WIDTH + x;
      let ch;
      if (world.land[i1] || world.land[i2]) {
        ch = world.river[i1] ? '=' : world.river[i2] ? '=' : null;
        if (!ch) {
          const t1 = world.terrain[i1];
          const t2 = world.terrain[i2];
          ch = biomeOf(world.terrain, x, world.land[i1] && TERRAIN_META[t1].land ? y : Math.min(WORLD_HEIGHT - 1, y + 1));
          if (!TERRAIN_META[t1].land) ch = biomeOf(world.terrain, x, Math.min(WORLD_HEIGHT - 1, y + 1));
        }
      } else {
        ch = world.terrain[i1] === TERRAIN.COAST || world.terrain[i2] === TERRAIN.COAST ? '~'
          : world.terrain[i1] === TERRAIN.OCEAN || world.terrain[i2] === TERRAIN.OCEAN ? '.' : ' ';
      }
      line += ch;
    }
    lines.push(line);
  }
  return lines.join('\n');
}

for (const seed of SEEDS) {
  // Timing (cold-ish: run once, then average of 3)
  const t0 = performance.now();
  const w1 = generateWorld(seed);
  const dtFirst = performance.now() - t0;
  const t1 = performance.now();
  const w2 = generateWorld(seed);
  const dtSecond = performance.now() - t1;
  TIMINGS.push({ seed, first: dtFirst, second: dtSecond });

  const W = WORLD_WIDTH;
  const H = WORLD_HEIGHT;
  const N = W * H;

  const bytesEqual = (a, b) => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
    return true;
  };

  // --- determinism
  test(`seed ${seed}: deterministic`, () => {
    assert.equal(w2.seed, w1.seed);
    assert.equal(w2.width, W);
    assert.equal(w2.height, H);
    assert.equal(w2.seaLevel, w1.seaLevel);
    assert.equal(w2.landRatio, w1.landRatio);
    for (const key of ['terrain', 'elevation', 'moisture', 'temperature', 'suitability', 'river', 'freshWater', 'land', 'coast']) {
      assert.ok(bytesEqual(w1[key], w2[key]), `mismatch in ${key}`);
    }
    assert.deepEqual(w2.rivers, w1.rivers);
  });

  // --- default seed
  if (seed === DEFAULT_SEED) {
    test('default seed equals DEFAULT_SEED world', () => {
      const d = generateWorld();
      assert.equal(d.seed, DEFAULT_SEED);
      for (const key of ['terrain', 'elevation', 'moisture', 'temperature', 'suitability', 'river', 'freshWater', 'land', 'coast']) {
        assert.ok(bytesEqual(d[key], w1[key]), `default mismatch in ${key}`);
      }
      assert.deepEqual(d.rivers, w1.rivers);
    });
  }

  // --- fields & types
  test(`seed ${seed}: world shape, typed arrays, finite numbers`, () => {
    const w = w1;
    assert.equal(w.seed, seed);
    assert.equal(w.width, W);
    assert.equal(w.height, H);
    assert.ok(typeof w.seaLevel === 'number' && w.seaLevel > 0 && w.seaLevel < 1);
    assert.ok(w.terrain instanceof Uint8Array && w.terrain.length === N);
    assert.ok(w.elevation instanceof Float32Array && w.elevation.length === N);
    assert.ok(w.moisture instanceof Float32Array && w.moisture.length === N);
    assert.ok(w.temperature instanceof Float32Array && w.temperature.length === N);
    assert.ok(w.suitability instanceof Float32Array && w.suitability.length === N);
    assert.ok(w.river instanceof Uint8Array && w.river.length === N);
    assert.ok(w.freshWater instanceof Uint8Array && w.freshWater.length === N);
    assert.ok(w.land instanceof Uint8Array && w.land.length === N);
    assert.ok(w.coast instanceof Uint8Array && w.coast.length === N);
    assert.ok(Array.isArray(w.rivers));
    for (const key of ['elevation', 'moisture', 'temperature', 'suitability']) {
      const arr = w[key];
      for (let i = 0; i < N; i += 1) {
        const v = arr[i];
        if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error(`${key}[${i}]=${v}`);
      }
    }
    for (let i = 0; i < N; i += 1) {
      if (w.terrain[i] > TERRAIN.SNOW) throw new Error(`bad terrain ${w.terrain[i]} @${i}`);
      if (w.river[i] > 3) throw new Error(`bad river ${w.river[i]} @${i}`);
    }
  });

  // --- landRatio
  test(`seed ${seed}: landRatio in 0.38..0.46`, () => {
    assert.ok(w1.landRatio >= 0.38 && w1.landRatio <= 0.46, `landRatio=${w1.landRatio}`);
    let cnt = 0;
    for (let i = 0; i < N; i += 1) cnt += w1.land[i];
    assert.equal(cnt, Math.round(w1.landRatio * N));
  });

  // --- land / terrain / meta consistency
  test(`seed ${seed}: land & terrain & META consistency`, () => {
    const w = w1;
    for (let i = 0; i < N; i += 1) {
      const t = w.terrain[i];
      const meta = TERRAIN_META[t];
      assert.ok(meta, `terrain ${t} has meta`);
      assert.equal(w.land[i], meta.land ? 1 : 0, `land flag vs META @${i} terrain=${t}`);
      if (meta.land) {
        assert.ok(w.elevation[i] > w.seaLevel, `land elevation above sea @${i}`);
        assert.ok(w.suitability[i] > 0, `land suitability > 0 @${i}`);
        if (w.terrain[i] === TERRAIN.MOUNTAIN || w.terrain[i] === TERRAIN.SNOW) {
          assert.ok(w.suitability[i] <= 0.1, `hostile terrain low suitability @${i}`);
        }
      } else {
        assert.equal(w.suitability[i], 0, `sea suitability 0 @${i}`);
        assert.ok(w.elevation[i] < w.seaLevel, `sea elevation below sea @${i}`);
        assert.ok(w.river[i] === 0 && w.freshWater[i] === 0, `no river in sea @${i}`);
        assert.equal(w.coast[i], 0);
      }
    }
  });

  // --- water bands & coast flag
  test(`seed ${seed}: COAST/OCEAN/DEEP & land coast flag`, () => {
    const w = w1;
    const adjacentTo = (x, y, wantLand) => {
      for (let oy = -1; oy <= 1; oy += 1) {
        for (let ox = -1; ox <= 1; ox += 1) {
          if (!ox && !oy) continue;
          const nx = x + ox;
          const ny = y + oy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          if (w.land[ny * W + nx] === (wantLand ? 1 : 0)) return true;
        }
      }
      return false;
    };
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = y * W + x;
        const t = w.terrain[i];
        if (!w.land[i]) {
          const adj = adjacentTo(x, y, true);
          assert.ok(t === TERRAIN.COAST || t === TERRAIN.OCEAN || t === TERRAIN.DEEP_OCEAN, `water terrain ${t} @${x},${y}`);
          if (t === TERRAIN.COAST) assert.ok(adj, `COAST must touch land @${x},${y}`);
          else assert.ok(!adj, `non-COAST water must not touch land @${x},${y} (t=${t})`);
        } else {
          assert.equal(w.coast[i], adjacentTo(x, y, false) ? 1 : 0, `coast flag @${x},${y}`);
          assert.notEqual(t, TERRAIN.COAST);
          assert.notEqual(t, TERRAIN.OCEAN);
          assert.notEqual(t, TERRAIN.DEEP_OCEAN);
        }
      }
    }
  });

  // --- rivers
  test(`seed ${seed}: rivers network & polylines`, () => {
    const w = w1;
    let riverTiles = 0;
    for (let i = 0; i < N; i += 1) if (w.river[i] > 0) riverTiles += 1;
    assert.ok(riverTiles > 60, `river tiles ${riverTiles}`);
    assert.ok(w.rivers.length >= 8, `river count ${w.rivers.length}`);
    // freshWater rule: river or adjacent land tile
    const adjRiver = new Uint8Array(N);
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = y * W + x;
        if (w.river[i] === 0) continue;
        for (let oy = -1; oy <= 1; oy += 1) {
          for (let ox = -1; ox <= 1; ox += 1) {
            const nx = x + ox;
            const ny = y + oy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
            adjRiver[ny * W + nx] = 1;
          }
        }
      }
    }
    for (let i = 0; i < N; i += 1) {
      if (!w.land[i]) continue;
      const near = adjRiver[i] === 1;
      assert.equal(w.freshWater[i], near ? 1 : 0, `freshWater mismatch @${i}`);
      if (w.river[i] > 0) assert.equal(w.freshWater[i], 1);
    }
    // polylines (smoothed tile-center curves)
    const covered = new Uint8Array(N);
    let coveredCount = 0;
    let totalPointCount = 0;
    const nearRiverTile = (px, py) => {
      const cx = Math.floor(px);
      const cy = Math.floor(py);
      let best = Infinity;
      for (let oy = -1; oy <= 1; oy += 1) {
        for (let ox = -1; ox <= 1; ox += 1) {
          const nx = cx + ox;
          const ny = cy + oy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          if (w.river[ny * W + nx] === 0) continue;
          const d = Math.hypot(px - (nx + 0.5), py - (ny + 0.5));
          if (d < best) best = d;
        }
      }
      return best;
    };
    for (const river of w.rivers) {
      const pts = river.points;
      assert.ok(Array.isArray(pts) && pts.length >= 2, 'polyline has >= 2 points');
      assert.ok(typeof river.width === 'number' && river.width > 0 && river.width < 4);
      totalPointCount += pts.length;
      const first = pts[0];
      const last = pts[pts.length - 1];
      const fx = Math.floor(first.x);
      const fy = Math.floor(first.y);
      const lx = Math.floor(last.x);
      const ly = Math.floor(last.y);
      assert.ok(w.land[tileIndex(fx, fy)] === 1, 'river starts on land');
      assert.ok(w.river[tileIndex(fx, fy)] > 0, 'river starts on a river tile');
      assert.ok(Math.abs(first.x - (fx + 0.5)) < 1e-6 && Math.abs(first.y - (fy + 0.5)) < 1e-6, 'source at tile center');
      assert.ok(w.land[tileIndex(lx, ly)] === 0, `river ends in water (seed ${seed}, ${lx},${ly})`);
      assert.ok(w.freshWater[tileIndex(fx, fy)] === 1);
      for (let k = 0; k < pts.length; k += 1) {
        const p = pts[k];
        assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
        assert.ok(p.x >= 0.5 && p.x <= W - 0.5 && p.y >= 0.5 && p.y <= H - 0.5, 'point in bounds');
        if (k < pts.length - 1) {
          const q = pts[k + 1];
          assert.ok(Math.abs(q.x - p.x) <= 1.0001 && Math.abs(q.y - p.y) <= 1.0001, 'consecutive points adjacent');
        }
        if (k < pts.length - 1) {
          const d = nearRiverTile(p.x, p.y);
          assert.ok(d <= 0.56, `polyline point (${p.x.toFixed(2)},${p.y.toFixed(2)}) near river tile (d=${d.toFixed(2)})`);
        }
        // mark river tiles within 0.56 of this point as covered
        const cx = Math.floor(p.x);
        const cy = Math.floor(p.y);
        for (let oy = -1; oy <= 1; oy += 1) {
          for (let ox = -1; ox <= 1; ox += 1) {
            const nx = cx + ox;
            const ny = cy + oy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
            const ti = ny * W + nx;
            if (w.river[ti] === 0 || covered[ti]) continue;
            if (Math.hypot(p.x - (nx + 0.5), p.y - (ny + 0.5)) <= 0.56) {
              covered[ti] = 1;
              coveredCount += 1;
            }
          }
        }
      }
    }
    assert.equal(coveredCount, riverTiles, 'every river tile is drawn by a polyline');
    assert.ok(totalPointCount > riverTiles, 'polylines have smooth resampled points');
  });

  // --- terrain diversity
  const counts = new Array(14).fill(0);
  for (let i = 0; i < N; i += 1) counts[w1.terrain[i]] += 1;
  const kindsPresent = counts.map((c, t) => (c > 0 ? TERRAIN_META[t].key : null)).filter(Boolean);
  test(`seed ${seed}: terrain diversity >= 12 types`, () => {
    assert.ok(kindsPresent.length >= 12, `only ${kindsPresent.length}: ${kindsPresent.join(',')}`);
  });

  // --- suitability stats
  let landN = 0;
  let suitSum = 0;
  let suit50 = 0;
  let suit62 = 0;
  let suitMax = 0;
  let freshLand = 0;
  for (let i = 0; i < N; i += 1) {
    if (!w1.land[i]) continue;
    landN += 1;
    const s = w1.suitability[i];
    suitSum += s;
    if (s >= 0.5) suit50 += 1;
    if (s >= 0.62) suit62 += 1;
    if (s > suitMax) suitMax = s;
    if (w1.freshWater[i]) freshLand += 1;
  }
  const suitMean = suitSum / landN;
  test(`seed ${seed}: suitability statistics`, () => {
    assert.ok(suitMean > 0.38 && suitMean < 0.72, `mean ${suitMean.toFixed(3)}`);
    assert.ok(suitMax > 0.75, `max ${suitMax.toFixed(3)}`);
    assert.ok(suit50 / landN > 0.25, `>=0.5 share ${(suit50 / landN).toFixed(3)}`);
    assert.ok(suit62 >= 150, `>=0.62 count ${suit62}`);
    assert.ok(freshLand / landN > 0.045, `fresh water share ${(freshLand / landN).toFixed(3)}`);
  });

  // --- components
  const comps = [];
  {
    const seen = new Uint8Array(N);
    const q = new Int32Array(N);
    for (let s = 0; s < N; s += 1) {
      if (!w1.land[s] || seen[s]) continue;
      let qh = 0;
      let qt = 0;
      q[qt] = s;
      qt += 1;
      seen[s] = 1;
      let size = 0;
      let good = 0;
      let riverCells = 0;
      let hasCoast = 0;
      const cells = [];
      while (qh < qt) {
        const c = q[qh];
        qh += 1;
        size += 1;
        cells.push(c);
        if (w1.suitability[c] >= 0.62) good += 1;
        if (w1.river[c] > 0) riverCells += 1;
        if (w1.coast[c]) hasCoast += 1;
        const cx = c % W;
        const cy = (c / W) | 0;
        const push = (nb) => {
          if (w1.land[nb] && !seen[nb]) {
            seen[nb] = 1;
            q[qt] = nb;
            qt += 1;
          }
        };
        if (cx > 0) push(c - 1);
        if (cx < W - 1) push(c + 1);
        if (cy > 0) push(c - W);
        if (cy < H - 1) push(c + W);
      }
      comps.push({ size, good, riverCells, hasCoast, cells });
    }
    comps.sort((a, b) => b.size - a.size);
  }
  const bigComps = comps.filter((c) => c.size >= 150);
  test(`seed ${seed}: >= 3 large connected landmasses, each with river & good sites`, () => {
    assert.ok(bigComps.length >= 3, `large components ${bigComps.length} (sizes ${comps.slice(0, 8).map((c) => c.size).join(',')})`);
    for (const c of bigComps) {
      assert.ok(c.riverCells > 0, `component size ${c.size} has a river`);
      assert.ok(c.good >= 8, `component size ${c.size} has good sites (${c.good})`);
    }
    // not too fragmented: small islets (< 12 tiles) should stay limited
    const tiny = comps.filter((c) => c.size < 12).length;
    assert.ok(tiny <= 18, `tiny islets ${tiny}`);
  });

  // --- edges not all water
  let borderLand = 0;
  for (let x = 0; x < W; x += 1) {
    borderLand += w1.land[x] + w1.land[(H - 1) * W + x];
  }
  for (let y = 0; y < H; y += 1) {
    borderLand += w1.land[y * W] + w1.land[y * W + W - 1];
  }

  // --- timing
  test(`seed ${seed}: generation time < 400ms`, () => {
    assert.ok(dtSecond < 400, `second run ${dtSecond.toFixed(1)}ms, first ${dtFirst.toFixed(1)}ms`);
  });

  const compSizes = comps.slice(0, 6).map((c) => c.size).join('/');
  ROWS.push({
    seed,
    landRatio: w1.landRatio,
    kinds: kindsPresent.length,
    missing: counts.map((c, t) => (c === 0 ? TERRAIN_META[t].key : null)).filter(Boolean).join(',') || '-',
    rivers: w1.rivers.length,
    maxRivLen: Math.max(...w1.rivers.map((r) => r.points.length)),
    riverTiles: (() => { let c = 0; for (let i = 0; i < N; i += 1) if (w1.river[i] > 0) c += 1; return c; })(),
    freshShare: (freshLand / landN),
    suitMean,
    suit62,
    comps: comps.length,
    big: bigComps.length,
    compSizes,
    tiny: comps.filter((c) => c.size < 12).length,
    borderLand,
    msFirst: dtFirst,
    msSecond: dtSecond,
    counts,
  });

  if ((SHOW_MAPS && (seed === 70417 || seed === 42 || seed === 20261229)) || EXTRA_MAP_SEEDS.includes(seed)) {
    console.log(`\n--- ASCII map: seed ${seed} (land ${(w1.landRatio * 100).toFixed(1)}%) ---`);
    console.log('  legend: ~ coast, . ocean, (space) deep | , grass f forest j jungle v savanna d desert s steppe : beach h hills M mountain t tundra * snow = river');
    console.log(asciiMap(w1));
  }
}

/* ------------------------------------------------------------------ */
/* 3. Additional edge cases                                            */
/* ------------------------------------------------------------------ */
section('3. Edge cases');

test('string/numeric seed normalization & determinism', () => {
  const a = generateWorld('12345');
  const b = generateWorld(12345);
  assert.equal(a.seed, 12345);
  assert.deepEqual(a.rivers, b.rivers);
  assert.ok(a.landRatio >= 0.38 && a.landRatio <= 0.46);
  const c = generateWorld(undefined);
  assert.equal(c.seed, DEFAULT_SEED);
  const d = generateWorld(NaN);
  assert.equal(d.seed, DEFAULT_SEED);
});

test('config helper untouched sanity', () => {
  assert.equal(getEraForTech(0), 0);
  assert.equal(WORLD_WIDTH * WORLD_HEIGHT, 17472);
});

/* ------------------------------------------------------------------ */
/* 4. L-11 regression — seed 1435 (degenerate sea level at zero)       */
/* ------------------------------------------------------------------ */
section('4. L-11 regression — seed 1435');

test('L-11: generateWorld(1435) is not a degenerate single-land world', () => {
  const W = WORLD_WIDTH;
  const H = WORLD_HEIGHT;
  const N = W * H;
  const w = generateWorld(1435);
  assert.equal(w.seed, 1435);
  // Contract land ratio (previously 0.9637 = 16,838 land tiles).
  assert.ok(w.landRatio >= 0.38 && w.landRatio <= 0.46, `landRatio ${w.landRatio}`);
  let landTiles = 0;
  for (let i = 0; i < N; i += 1) landTiles += w.land[i];
  assert.ok(landTiles > 6500 && landTiles < 8100, `land tiles ${landTiles}`);
  assert.ok(Math.abs(w.landRatio - landTiles / N) <= 1e-12);
  // 4-connected land components: ≥3 large continents (≥350 tiles) + 2nd ≥350.
  const seen = new Uint8Array(N);
  const q = new Int32Array(N);
  const sizes = [];
  for (let s = 0; s < N; s += 1) {
    if (!w.land[s] || seen[s]) continue;
    let qh = 0;
    let qt = 0;
    q[qt] = s;
    qt += 1;
    seen[s] = 1;
    let size = 0;
    while (qh < qt) {
      const c = q[qh];
      qh += 1;
      size += 1;
      const cx = c % W;
      const cy = (c / W) | 0;
      const push = (nb) => {
        if (w.land[nb] && !seen[nb]) {
          seen[nb] = 1;
          q[qt] = nb;
          qt += 1;
        }
      };
      if (cx > 0) push(c - 1);
      if (cx < W - 1) push(c + 1);
      if (cy > 0) push(c - W);
      if (cy < H - 1) push(c + W);
    }
    sizes.push(size);
  }
  sizes.sort((a, b) => b - a);
  const big = sizes.filter((s) => s >= 350).length;
  assert.ok(big >= 3, `large continents ${big} (sizes ${sizes.slice(0, 6).join('/')})`);
  assert.ok(sizes[1] >= 350, `second continent ${sizes[1]}`);
  assert.ok(sizes[0] / landTiles < 0.7, `largest share ${(sizes[0] / landTiles).toFixed(2)}`);
  // Border must not be 100% land; rivers / terrain variety intact.
  let edge = 0;
  let edgeLand = 0;
  for (let x = 0; x < W; x += 1) {
    for (const y of [0, H - 1]) {
      edge += 1;
      edgeLand += w.land[y * W + x];
    }
  }
  for (let y = 1; y < H - 1; y += 1) {
    for (const x of [0, W - 1]) {
      edge += 1;
      edgeLand += w.land[y * W + x];
    }
  }
  assert.ok(edgeLand > 0 && edgeLand < edge, `edge land ${edgeLand}/${edge}`);
  assert.ok(w.rivers.length >= 8 && w.rivers.length <= 400, `rivers ${w.rivers.length}`);
  assert.ok(new Set(w.terrain).size >= 12, 'terrain kinds');
  // Determinism.
  const w2 = generateWorld(1435);
  assert.equal(w2.landRatio, w.landRatio);
  for (const key of ['terrain', 'elevation', 'moisture', 'temperature', 'suitability', 'river', 'freshWater', 'land', 'coast']) {
    assert.equal(w2[key].length, w[key].length);
    for (let i = 0; i < N; i += 1) {
      if (w2[key][i] !== w[key][i]) throw new Error(`non-deterministic ${key}[${i}]`);
    }
  }
  assert.deepEqual(w2.rivers, w.rivers);
});

test('L-11 guard: low-seed sample never returns a degenerate world', () => {
  // Quick guard over a sparse low-seed sample (full 0..5000 sweep is run as a
  // one-off verification; keep this test fast).
  for (const seed of [1434, 1435, 1436, 2869, 2870, 4305, 5739, 7180]) {
    const w = generateWorld(seed);
    assert.ok(w.landRatio >= 0.38 && w.landRatio <= 0.46, `seed ${seed} landRatio ${w.landRatio}`);
    let landTiles = 0;
    for (let i = 0; i < WORLD_WIDTH * WORLD_HEIGHT; i += 1) landTiles += w.land[i];
    assert.ok(landTiles < 8500, `seed ${seed} land tiles ${landTiles}`);
  }
});

/* ------------------------------------------------------------------ */
/* Summary                                                             */
/* ------------------------------------------------------------------ */
console.log('\n== Per-seed summary ==');
const header = ['seed', 'land%', 'kinds', 'miss', 'rivers', 'rivTiles', 'maxPts', 'fresh%', 'suitAvg', 'suit62', 'comps', 'big', 'top comps', 'tiny', 'borderLand', 'ms(1st/2nd)'];
console.log(header.join('\t'));
for (const r of ROWS) {
  console.log([
    r.seed,
    (r.landRatio * 100).toFixed(2),
    r.kinds,
    r.missing,
    r.rivers,
    r.riverTiles,
    r.maxRivLen,
    (r.freshShare * 100).toFixed(1),
    r.suitMean.toFixed(3),
    r.suit62,
    r.comps,
    r.big,
    r.compSizes,
    r.tiny,
    r.borderLand,
    `${r.msFirst.toFixed(1)}/${r.msSecond.toFixed(1)}`,
  ].join('\t'));
}

const avgMs = TIMINGS.reduce((s, t) => s + t.second, 0) / TIMINGS.length;
const maxMs = Math.max(...TIMINGS.map((t) => t.second));
const maxFirst = Math.max(...TIMINGS.map((t) => t.first));
console.log(`\nTiming: avg ${avgMs.toFixed(1)}ms, max(2nd) ${maxMs.toFixed(1)}ms, max(1st) ${maxFirst.toFixed(1)}ms`);
console.log(`Checks: ${checks - failures}/${checks} passed, failures: ${failures}`);
if (VERBOSE) {
  const agg = new Array(14).fill(0);
  for (const r of ROWS) for (let t = 0; t < 14; t += 1) agg[t] += r.counts[t];
  const total = agg.reduce((a, b) => a + b, 0);
  console.log('Terrain mix (all seeds): ' + agg.map((c, t) => `${TERRAIN_META[t].key} ${(c / total * 100).toFixed(1)}%`).join(', '));
}
if (failures > 0) process.exit(1);

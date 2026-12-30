/**
 * 세계의 흐름 — simulation contract, invariants, balance & providence tests (Dev-S)
 * Run: node tests/simulation.test.mjs
 *
 * Uses the real js/world.js (Dev-W) with several seeds.
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { generateWorld } from '../js/world.js';
import {
  WORLD_WIDTH, WORLD_HEIGHT, TICK_YEARS, BASE_TICKS_PER_SECOND, SPEED_OPTIONS,
  MAX_ACTIVE_CIVS, INITIAL_CIVS, WARM_START_YEARS,
  MAX_PROVIDENCE, START_PROVIDENCE, PROVIDENCE_REGEN,
  TERRAIN_META, ERAS, getEraForTech, CIV_PALETTE, CIV_NAMES, CITY_NAMES,
  INTERVENTIONS, INTERVENTION_LIST, EVENT_META, EVENT_TYPES, DEFAULT_SEED,
  BUILDING_TYPES, BUILDING_BY_KEY, LEADER_NAMES,
} from '../js/config.js';
import { Simulation, TUNING } from '../js/simulation.js';

const SEEDS = [70417, 12345, 987654, 424242, 2026];
const RUN_YEARS = 1000;

let passed = 0;
let failed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed += 1;
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${String(err && err.message ? err.message : err).split('\n')[0]}`);
  }
}

const fmt = (n) => Math.round(n).toLocaleString('en-US');

/* ------------------------------------------------------------------ */
/* Chronicle text checks (mirrors QA-L's text audit)                   */
/* ------------------------------------------------------------------ */

const DIGIT_BATCHIM = [true, true, false, true, false, false, true, true, true, false];
function hasBatchim(word) {
  const s = String(word);
  for (let i = s.length - 1; i >= 0; i -= 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xac00 && code <= 0xd7a3) return (code - 0xac00) % 28 !== 0;
    if (code >= 48 && code <= 57) return DIGIT_BATCHIM[code - 48];
    if (code === 32 || code === 41 || code === 93 || code === 125) continue;
    if (code >= 0x3131 && code <= 0x318e) return false;
    if (code < 0x80) return false;
  }
  return false;
}
const JOSA_PAIRS = [['을', '를'], ['이', '가'], ['은', '는'], ['과', '와']];
function josaMismatches(text, names) {
  const bad = [];
  for (const name of names) {
    let idx = text.indexOf(name);
    while (idx !== -1) {
      const after = text.slice(idx + name.length);
      const b = hasBatchim(name);
      for (const [pWith, pWithout] of JOSA_PAIRS) {
        if (after.startsWith(pWith) && !b) bad.push(`${name}+${pWith}`);
        if (after.startsWith(pWithout) && b) bad.push(`${name}+${pWithout}`);
      }
      idx = text.indexOf(name, idx + 1);
    }
  }
  return bad;
}
/** Returns a list of text problems for the given events (empty = clean). */
function checkEventText(events, names) {
  const issues = [];
  for (const e of events) {
    const full = `${e.title}||${e.text}`;
    if (/\b(?:undefined|null|NaN)\b|\[object/.test(full)) issues.push(`leftover in #${e.id}`);
    if (/\s{2,}/.test(e.title) || /^\s|\s$/.test(e.title) || /^\s|\s$/.test(e.text)) issues.push(`whitespace in #${e.id}`);
    if (e.involved === undefined || e.x === undefined || e.y === undefined) issues.push(`missing involved/x/y in #${e.id} (${e.type})`);
    if (e.title.length > 80 || e.text.length > 200) issues.push(`too long #${e.id}`);
    if (e.title.length < 4 || e.text.length < 10) issues.push(`too short #${e.id}`);
    if (/(?:^|[^0-9])0년간/.test(e.text)) issues.push(`zero-year wording in #${e.id}: ${e.text}`);
    const bad = josaMismatches(`${e.title} ${e.text}`, names);
    if (bad.length) issues.push(`josa mismatch in #${e.id}: ${[...new Set(bad)].join(',')} :: ${e.title}`);
    if (issues.length > 8) break;
  }
  return issues;
}

/* ------------------------------------------------------------------ */
/* Living-world helpers (buildings / roads / cohorts / armies)         */
/* ------------------------------------------------------------------ */

const AGENT_STAT_KEYS = [
  'buildingsCompleted', 'buildingsDamaged', 'buildingsRepaired', 'roadsCompleted', 'caravanTrips',
  'campaigns', 'campaignsWon', 'campaignsLost', 'citiesStormed', 'rebellions',
];
const MERCHANT_CARGO = ['곡물', '포도주', '직물', '도자기', '무기', '자재'];
const BUILDING_STATUSES = ['building', 'active', 'damaged', 'ruined'];
const COHORT_KINDS = ['builder', 'merchant', 'rebel'];
const ALLOWED_CARGO = ['자재', '곡물', '포도주', '직물', '도자기', '무기', '민병대'];

function buildingFactor(status) {
  return status === 'active' ? 1 : status === 'damaged' ? 0.5 : 0;
}

/** Contract capacity formula, recomputed independently from sim state. */
function calcExpectedCapacity(sim, city, civ, opts = {}) {
  let housing = 0;
  let aqueduct = 0;
  let harbor = 0;
  for (const b of sim.buildings) {
    if (b.cityId !== city.id || city.ownerId !== b.civId) continue;
    const f = buildingFactor(b.status);
    if (b.type === 'housing') housing += f;
    else if (b.type === 'aqueduct') aqueduct += f;
    else if (b.type === 'harbor') harbor += f;
  }
  let mult = 1 + TUNING.CAP_ERA * civ.era;
  if (!opts.ignoreBless && civ._blessUntil > sim.year) mult *= TUNING.BLESS_CAP;
  if (city.calUntil > sim.year) {
    mult *= TUNING.CALAMITY_CAP + TUNING.BUILDING_AQUEDUCT_CAL_BONUS * aqueduct;
  }
  mult *=
    1 +
    TUNING.BUILDING_HOUSING_CAP * housing +
    TUNING.BUILDING_AQUEDUCT_CAP * aqueduct +
    TUNING.BUILDING_HARBOR_CAP * harbor;
  return Math.max(40, Math.round(city.baseCapacity * mult));
}

/** White-box helper: attach a synthetic building on a unique free land tile. */
function addTestBuilding(sim, city, civ, typeKey, status = 'active') {
  const def = BUILDING_BY_KEY[typeKey];
  assert.ok(def, `addTestBuilding: unknown type ${typeKey}`);
  let tile = null;
  for (let i = 0; i < sim.N; i += 1) {
    if (!sim._land[i] || sim._buildingTileSet.has(i) || sim._cityCenterTiles.has(i)) continue;
    tile = { tx: i % sim.W, ty: (i / sim.W) | 0 };
    break;
  }
  assert.ok(tile, 'addTestBuilding: free land tile');
  const b = {
    id: sim._nextBuildingId++,
    cityId: city.id,
    civId: civ.id,
    type: typeKey,
    name: def.name,
    x: tile.tx + 0.5,
    y: tile.ty + 0.5,
    tx: tile.tx,
    ty: tile.ty,
    status,
    progress: status === 'active' ? 1 : 0,
    yearsTotal: 3,
    builtYear: status === 'active' ? sim.year : null,
    hp: status === 'active' ? 100 : status === 'damaged' ? 55 : status === 'ruined' ? 15 : 0,
    maxHp: 100,
    eraStyle: civ.era,
    _isRepair: false,
    _wasRuined: false,
  };
  sim._addBuilding(b);
  return b;
}

/** White-box helper: add a second city near `civ`'s capital whose straight road samples are land. */
function addRoadTestCity(sim, world, civ) {
  const cap = sim.cities[civ.capitalCityId];
  const W = sim.W;
  const H = sim.H;
  for (let r = 4; r <= 11 && r < 12; r += 1) {
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = cap.x + dx;
        const y = cap.y + dy;
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const idx = y * W + x;
        if (!world.land[idx] || sim.tileOwner[idx] !== -1) continue;
        if (world.suitability[idx] < 0.35) continue;
        let ok = true;
        for (const t of [0.25, 0.5, 0.75]) {
          const sx = Math.floor(cap.x + 0.5 + dx * t);
          const sy = Math.floor(cap.y + 0.5 + dy * t);
          if (!world.land[sy * W + sx]) { ok = false; break; }
        }
        if (!ok) continue;
        if (sim._tooCloseToCity(x, y, 3.5)) continue;
        // Ensure 3x3-ish land around the site for claimed tiles is not required; just found the city.
        const city = sim._foundCity(civ, x, y, 150, {});
        for (let k = 0; k < 4; k += 1) sim._claimOne(civ, city.id);
        sim._recalcCiv(civ);
        return city;
      }
    }
  }
  return null;
}

function checkEntityDetailsShape(d, label, expectedKind) {
  assert.ok(d && typeof d === 'object', `${label}: details object`);
  assert.equal(d.kind, expectedKind, `${label}: kind`);
  assert.ok(Number.isInteger(d.id), `${label}: id integer`);
  assert.equal(typeof d.title, 'string', `${label}: title string`);
  assert.ok(d.title.length > 0, `${label}: title non-empty`);
  assert.equal(typeof d.subtitle, 'string', `${label}: subtitle string`);
  assert.ok(d.civId === null || (Number.isInteger(d.civId) && d.civId >= 0), `${label}: civId`);
  assert.ok(Number.isFinite(d.x) && Number.isFinite(d.y), `${label}: x,y finite`);
  assert.equal(typeof d.status, 'string', `${label}: status string`);
  assert.ok(d.status.length > 0, `${label}: status non-empty`);
  assert.ok(['ok', 'info', 'warn', 'bad'].includes(d.statusKind), `${label}: statusKind ${d.statusKind}`);
  assert.equal(typeof d.note, 'string', `${label}: note string`);
  assert.ok(d.note.length > 0, `${label}: note non-empty`);
  assert.ok(d.progress === null || (typeof d.progress === 'object' && typeof d.progress.label === 'string' && d.progress.value >= 0 && d.progress.value <= 1), `${label}: progress shape`);
  assert.ok(Array.isArray(d.rows) && d.rows.length >= 3 && d.rows.length <= 8, `${label}: rows 3..8 (${Array.isArray(d.rows) ? d.rows.length : 'n/a'})`);
  for (const r of d.rows) {
    assert.equal(typeof r.label, 'string', `${label}: row label string`);
    assert.equal(typeof r.value, 'string', `${label}: row value string`);
    assert.ok(r.label.length > 0 && r.value.length > 0, `${label}: row non-empty`);
  }
  if (d.color !== undefined) assert.match(d.color, /^#[0-9a-f]{6}$/i, `${label}: color hex`);
  if (d.leaderName !== undefined) assert.equal(typeof d.leaderName, 'string', `${label}: leaderName`);
}

/* ------------------------------------------------------------------ */
/* Territory audit helpers (Dev-S5 connected city territory)           */
/* ------------------------------------------------------------------ */

const TERRITORY_AUDIT_SCRATCH = new Map();
function getTerritoryAuditScratch(n) {
  let s = TERRITORY_AUDIT_SCRATCH.get(n);
  if (!s) {
    s = { mark: new Int32Array(n), queue: new Int32Array(n), gen: 0 };
    TERRITORY_AUDIT_SCRATCH.set(n, s);
  }
  return s;
}

/** Full public-state territory audit: every owned tile belongs to a living city, every city
 * is 8-connected to its center, centers are owned by themselves, counters match exactly. */
function auditTerritory(sim, world, label) {
  const W = sim.W;
  const H = sim.H;
  const N = W * H;
  const owner = sim.tileOwner;
  const ct = sim.cityTile;
  const fail = (msg) => {
    throw new Error(`TERRITORY INVARIANT ${label} @${sim.year}: ${msg}`);
  };
  const counts = new Int32Array(sim.cities.length);
  let owned = 0;
  for (let i = 0; i < N; i += 1) {
    const o = owner[i];
    const cid = ct[i];
    if (o < 0) {
      if (cid !== -1) fail(`unowned tile ${i} has cityTile ${cid}`);
      continue;
    }
    if (o >= sim.civs.length) fail(`tile ${i} owner id ${o} invalid`);
    const civ = sim.civs[o];
    if (!civ || !civ.alive) fail(`tile ${i} owned by dead civ ${o}`);
    if (cid < 0 || cid >= sim.cities.length) fail(`owned tile ${i} has invalid city ${cid}`);
    const city = sim.cities[cid];
    if (!city || !city.alive || city.ownerId !== o) fail(`tile ${i} city ${cid} invalid/owner mismatch`);
    if (world.land[i] !== 1) fail(`water tile ${i} is owned`);
    counts[cid] += 1;
    owned += 1;
  }
  const scratch = getTerritoryAuditScratch(N);
  const mark = scratch.mark;
  const q = scratch.queue;
  for (let ci = 0; ci < sim.cities.length; ci += 1) {
    const city = sim.cities[ci];
    if (!city.alive) {
      if (counts[ci] !== 0) fail(`dead city ${ci} still has ${counts[ci]} tiles`);
      if (city.tiles !== 0) fail(`dead city ${ci} tiles ${city.tiles}`);
      if (city.isExclave !== false) fail(`dead city ${ci} isExclave must be false`);
      continue;
    }
    if (city.tiles !== counts[ci]) fail(`city ${city.id} tiles=${city.tiles} vs array ${counts[ci]}`);
    if (city.tiles < 1) fail(`city ${city.id} has no territory`);
    if (typeof city.isExclave !== 'boolean') fail(`city ${city.id} isExclave not boolean`);
    if (city.isCapital && city.isExclave) fail(`capital city ${city.id} flagged as exclave`);
    if (
      !Number.isInteger(city.influenceTarget) ||
      city.influenceTarget < TUNING.INFLUENCE_MIN ||
      city.influenceTarget > TUNING.INFLUENCE_MAX
    ) {
      fail(`city ${city.id} influenceTarget ${city.influenceTarget} out of range`);
    }
    const center = city.y * W + city.x;
    if (owner[center] !== city.ownerId) fail(`city ${city.id} center tile owner mismatch`);
    if (ct[center] !== city.id) fail(`city ${city.id} center tile city mismatch`);
    scratch.gen += 1;
    const gen = scratch.gen;
    let head = 0;
    let tail = 0;
    let reached = 0;
    mark[center] = gen;
    q[tail] = center;
    tail += 1;
    reached += 1;
    while (head < tail) {
      const cur = q[head];
      head += 1;
      const base = cur * 8;
      for (let d = 0; d < 8; d += 1) {
        const ni = sim._nbr[base + d];
        if (ni < 0 || mark[ni] === gen || ct[ni] !== city.id) continue;
        mark[ni] = gen;
        q[tail] = ni;
        tail += 1;
        reached += 1;
      }
    }
    if (reached !== counts[ci]) {
      fail(`city ${city.id}(${city.name}) territory disconnected (${reached}/${counts[ci]} connected)`);
    }
  }
  for (const civ of sim.getActiveCivs()) {
    let land = 0;
    const civCities = [];
    for (const cid of civ.cityIds) {
      const c = sim.cities[cid];
      if (!c || !c.alive || c.ownerId !== civ.id) fail(`civ ${civ.id} cityIds entry ${cid} invalid`);
      land += c.tiles;
      civCities.push(c);
    }
    if (civ.land !== land) fail(`civ ${civ.id} land=${civ.land} vs city tiles ${land}`);
    // Independent tile flood from the capital: non-reached city centers must be marked exclaves.
    const cap = sim.cities[civ.capitalCityId];
    for (const c of civCities) {
      if (typeof c.isExclave !== 'boolean') fail(`city ${c.id} isExclave not boolean`);
      if (c.id === civ.capitalCityId && c.isExclave) fail(`capital ${c.id} flagged exclave`);
    }
    if (civCities.length <= 1) {
      if (civCities[0] && civCities[0].isExclave) fail(`single-city civ ${civ.id} has exclave`);
      continue;
    }
    if (!cap || !cap.alive || cap.ownerId !== civ.id) continue;
    const capIdx = cap.y * W + cap.x;
    if (owner[capIdx] !== civ.id) fail(`capital city ${cap.id} center not owned by civ ${civ.id}`);
    scratch.gen += 1;
    const exGen = scratch.gen;
    let head = 0;
    let tail = 0;
    mark[capIdx] = exGen;
    q[tail] = capIdx;
    tail += 1;
    while (head < tail) {
      const cur = q[head];
      head += 1;
      const base = cur * 8;
      for (let d = 0; d < 8; d += 1) {
        const ni = sim._nbr[base + d];
        if (ni < 0 || mark[ni] === exGen || owner[ni] !== civ.id) continue;
        mark[ni] = exGen;
        q[tail] = ni;
        tail += 1;
      }
    }
    for (const c of civCities) {
      const ci = c.y * W + c.x;
      const expected = c.id !== cap.id && mark[ci] !== exGen;
      if (c.isExclave !== expected) {
        fail(`city ${c.id}(${c.name}) isExclave=${c.isExclave} expected ${expected}`);
      }
    }
  }
  return owned;
}

/** Independent re-computation of the contract influence-target formula. */
function calcExpectedInfluenceTarget(sim, city, civ) {
  let active = 0;
  for (const b of sim.buildings) {
    if (b.cityId === city.id && b.status === 'active') active += 1;
  }
  const stabAdj = Math.max(
    -TUNING.INFLUENCE_STAB_MAX,
    Math.min(TUNING.INFLUENCE_STAB_MAX, (civ.stability - 50) * TUNING.INFLUENCE_STAB),
  );
  const raw =
    TUNING.INFLUENCE_BASE +
    Math.sqrt(Math.max(0, city.pop)) * TUNING.INFLUENCE_POP_SQRT +
    civ.era * TUNING.INFLUENCE_ERA +
    active * TUNING.INFLUENCE_BUILDING +
    (city.isCapital ? TUNING.INFLUENCE_CAPITAL : 0) +
    stabAdj;
  return Math.max(TUNING.INFLUENCE_MIN, Math.min(TUNING.INFLUENCE_MAX, Math.round(raw)));
}

/** BFS hop distance from city center across cityTile===city.id (8-neighbour). */
function territoryBfsDistances(sim, city) {
  const W = sim.W;
  const center = city.y * W + city.x;
  const dist = new Map();
  if (sim.cityTile[center] !== city.id) return dist;
  dist.set(center, 0);
  const q = [center];
  let head = 0;
  while (head < q.length) {
    const cur = q[head];
    head += 1;
    const d = dist.get(cur) + 1;
    const base = cur * 8;
    for (let k = 0; k < 8; k += 1) {
      const ni = sim._nbr[base + k];
      if (ni < 0 || dist.has(ni) || sim.cityTile[ni] !== city.id) continue;
      dist.set(ni, d);
      q.push(ni);
    }
  }
  return dist;
}

/** Deterministically force the first RNG draw to 0 (probability gate) and then spread draws. */
function withForcedRng(sim, fn) {
  const rng = sim.rng;
  const orig = rng.next;
  let k = 0;
  rng.next = () => {
    k += 1;
    if (k === 1) return 0;
    return (k * 0.61803398875) % 1;
  };
  try {
    return fn();
  } finally {
    rng.next = orig;
  }
}

/* ------------------------------------------------------------------ */
/* Invariant checker                                                   */
/* ------------------------------------------------------------------ */

function checkState(sim, world, label, full = true, historyMatchesNow = true) {
  const W = world.width;
  const H = world.height;
  const N = W * H;
  const year = sim.year;
  const ctx = (msg) => `${label} @year ${year}: ${msg}`;

  assert.ok(Number.isInteger(year) && year >= 0, ctx('year must be a non-negative integer'));
  assert.ok(Number.isInteger(sim.version) && sim.version >= 0, ctx('version integer'));

  // --- history
  assert.equal(sim.history.length, year + 1, ctx('history.length === year + 1'));
  assert.equal(sim.history[0].year, 0, ctx('history[0].year === 0'));
  assert.equal(sim.history[sim.history.length - 1].year, year, ctx('last history year'));

  // --- events
  assert.ok(Array.isArray(sim.events), ctx('events array'));
  let prevId = 0;
  let prevYear = -1;
  for (let i = 0; i < sim.events.length; i += 1) {
    const e = sim.events[i];
    assert.equal(e.id, prevId + 1, ctx(`event id sequential (got ${e.id} after ${prevId})`));
    prevId = e.id;
    assert.ok(Number.isInteger(e.year) && e.year >= prevYear, ctx(`event year non-decreasing (event ${e.id})`));
    assert.ok(e.year <= year, ctx(`event year <= sim.year (event ${e.id})`));
    prevYear = e.year;
    assert.ok(EVENT_META[e.type], ctx(`event type valid (${e.type})`));
    assert.equal(typeof e.title, 'string', ctx('event title string'));
    assert.ok(e.title.length > 0, ctx('event title non-empty'));
    assert.equal(typeof e.text, 'string', ctx('event text string'));
    assert.ok(e.text.length > 0, ctx('event text non-empty'));
    assert.ok([1, 2, 3].includes(e.importance), ctx(`event importance 1..3 (${e.importance})`));
    if (e.x !== undefined) assert.ok(Number.isFinite(e.x) && e.x >= 0 && e.x < W, ctx(`event x in bounds (${e.id})`));
    if (e.y !== undefined) assert.ok(Number.isFinite(e.y) && e.y >= 0 && e.y < H, ctx(`event y in bounds (${e.id})`));
    if (e.civId !== undefined) assert.ok(Number.isInteger(e.civId) && e.civId >= 0 && e.civId < sim.civs.length, ctx(`event civId valid (${e.id})`));
    if (e.cityId !== undefined) assert.ok(Number.isInteger(e.cityId) && e.cityId >= 0 && e.cityId < sim.cities.length, ctx(`event cityId valid (${e.id})`));
    if (e.involved !== undefined) {
      assert.ok(Array.isArray(e.involved), ctx('event involved array'));
      for (const id of e.involved) assert.ok(Number.isInteger(id) && id >= 0 && id < sim.civs.length, ctx(`event involved id valid (${e.id})`));
    }
    // L-02 lineage semantics: collapse carries heirIds (new successors or absorbing neighbours);
    // no other event type carries heirIds.
    if (e.type === 'collapse') {
      const old = e.civId !== undefined ? sim.civs[e.civId] : null;
      if (old && old.causeOfDeath === '정복') {
        assert.equal(e.successorIds, undefined, ctx(`conquest collapse has no successorIds (${e.id})`));
        assert.ok(e.heirIds === undefined || (Array.isArray(e.heirIds) && e.heirIds.length === 0), ctx(`conquest collapse heirIds empty (${e.id})`));
      } else if (old) {
        assert.ok(Array.isArray(e.successorIds), ctx(`internal collapse has successorIds (${e.id})`));
        assert.ok(Array.isArray(e.heirIds), ctx(`internal collapse has heirIds (${e.id})`));
        if (e.heirIds.length > 0 && e.successorIds.length === 0) {
          assert.deepEqual(e.involved, [old.id, ...e.heirIds], ctx(`absorption involved = old civ + heirs (${e.id})`));
          assert.deepEqual(old.heirIds, e.heirIds, ctx(`absorbed civ heirIds match event (${e.id})`));
          assert.equal(old.successorIds.length, 0, ctx(`absorbed civ has no new successors (${e.id})`));
          assert.ok(e.heirIds.every((hid) => Number.isInteger(hid) && hid >= 0 && hid < sim.civs.length && hid !== old.id), ctx(`heir ids valid (${e.id})`));
        } else {
          assert.ok(e.successorIds.length >= 1 && e.successorIds.length <= 3, ctx(`internal collapse 1..3 successors (${e.id})`));
          assert.deepEqual(e.heirIds, e.successorIds, ctx(`successor collapse heirIds = successorIds (${e.id})`));
          assert.deepEqual(e.involved, [old.id, ...e.successorIds], ctx(`successor collapse involved = old + successors (${e.id})`));
          assert.deepEqual(old.heirIds, e.successorIds, ctx(`collapsed civ heirIds = successorIds (${e.id})`));
        }
      }
    } else {
      assert.equal(e.heirIds, undefined, ctx(`non-collapse event has no heirIds (${e.id})`));
    }
  }

  // --- civs
  assert.ok(sim.civs.length <= 500, ctx('civ count sane'));
  const colorNames = new Set();
  const civNames = new Set();
  const active = [];
  for (let i = 0; i < sim.civs.length; i += 1) {
    const c = sim.civs[i];
    const cc = (msg) => ctx(`civ ${c.id}(${c.name}): ${msg}`);
    assert.equal(c.id, i, cc('id === index'));
    assert.equal(typeof c.name, 'string', cc('name'));
    assert.ok(c.name.length > 0 && !civNames.has(c.name), cc('unique non-empty name'));
    civNames.add(c.name);
    assert.ok(c.color && /^#[0-9a-f]{6}$/i.test(c.color.main) && /^#[0-9a-f]{6}$/i.test(c.color.bright) && /^#[0-9a-f]{6}$/i.test(c.color.dark), cc('color hex'));
    assert.equal(typeof c.colorName, 'string', cc('colorName'));
    assert.equal(typeof c.alive, 'boolean', cc('alive boolean'));
    assert.ok(Number.isInteger(c.bornYear) && c.bornYear >= 0 && c.bornYear <= year, cc('bornYear'));
    assert.ok(c.tech >= 0 && Number.isFinite(c.tech), cc('tech'));
    assert.ok(c.culture >= 0 && Number.isFinite(c.culture), cc('culture'));
    assert.ok(c.stability >= 0 && c.stability <= 100, cc(`stability 0..100 (${c.stability})`));
    assert.ok(Number.isInteger(c.era) && c.era >= 0 && c.era < ERAS.length, cc('era valid index'));
    assert.equal(c.era, getEraForTech(c.tech), cc('era === getEraForTech(tech)'));
    assert.ok(Number.isFinite(c.goldenAgeUntil), cc('goldenAgeUntil'));
    assert.ok(Number.isInteger(c.capitalCityId) && c.capitalCityId >= -1, cc('capitalCityId'));
    assert.ok(Number.isInteger(c.capitalX) && c.capitalX >= 0 && c.capitalX < W, cc('capitalX'));
    assert.ok(Number.isInteger(c.capitalY) && c.capitalY >= 0 && c.capitalY < H, cc('capitalY'));
    assert.ok(Array.isArray(c.cityIds), cc('cityIds array'));
    assert.equal(c.cityCount, c.cityIds.length, cc('cityCount === cityIds.length'));
    assert.ok(c.pop >= 0 && Number.isFinite(c.pop), cc(`pop >= 0 (${c.pop})`));
    assert.ok(c.land >= 0 && Number.isInteger(c.land), cc('land integer >= 0'));
    assert.ok(c.power >= 0 && Number.isFinite(c.power), cc('power >= 0'));
    assert.ok(c.peakPop >= 0 && c.peakLand >= 0 && c.peakPower >= 0, cc('peak* >= 0'));
    assert.ok(c.peakPop >= c.pop - 1e-6 && c.peakLand >= c.land && c.peakPower >= c.power - 1e-6, cc('peak* >= current'));
    assert.ok(c.trait && ['expansion', 'militarism', 'ingenuity', 'spirituality'].every((k) => typeof c.trait[k] === 'number' && c.trait[k] >= 0 && c.trait[k] <= 1), cc('trait shape'));
    assert.equal(typeof c.traitLabel, 'string', cc('traitLabel'));
    assert.ok(c.traitLabel.length > 0, cc('traitLabel non-empty'));
    assert.ok(Array.isArray(c.wars), cc('wars array'));
    for (const w of c.wars) assert.ok(c.alive && Number.isInteger(w) && w >= 0 && w < sim.civs.length && w !== c.id, cc('wars entries valid'));
    // Dev-S7 public crisis state (additive): booleans/ints always present and self-consistent.
    assert.equal(typeof c.inCrisis, 'boolean', cc('inCrisis boolean'));
    assert.ok(Number.isInteger(c.crisisYears) && c.crisisYears >= 0, cc('crisisYears non-negative integer'));
    assert.ok(Number.isInteger(c.recoveryCount) && c.recoveryCount >= 0, cc('recoveryCount non-negative integer'));
    assert.equal(c._crisisYears, c.crisisYears, cc('legacy _crisisYears mirrors crisisYears'));
    if (c.inCrisis) assert.ok(c.crisisYears >= 1, cc('inCrisis has crisisYears >= 1'));
    else assert.equal(c.crisisYears, 0, cc('not inCrisis has crisisYears 0'));
    // Lineage fields: every civ (founder, seed, rebirth, breakaway, successor) carries both.
    assert.ok(
      c.predecessorId === null || (Number.isInteger(c.predecessorId) && c.predecessorId >= 0 && c.predecessorId < sim.civs.length && c.predecessorId !== c.id),
      cc('predecessorId null or valid civ id'),
    );
    assert.ok(Array.isArray(c.successorIds), cc('successorIds array'));
    assert.equal(new Set(c.successorIds).size, c.successorIds.length, cc('successorIds unique'));
    for (const sid of c.successorIds) {
      assert.ok(Number.isInteger(sid) && sid >= 0 && sid < sim.civs.length && sid !== c.id, cc('successorIds entries valid'));
      assert.equal(sim.civs[sid].predecessorId, c.id, cc(`successor ${sid} mirrors predecessorId`));
    }
    if (c.predecessorId !== null) {
      const pred = sim.civs[c.predecessorId];
      assert.ok(pred && pred.successorIds.includes(c.id), cc('predecessor lists this civ in successorIds'));
    }
    // L-02 heirIds: parallel inheritance list (new successor ids OR absorbing neighbour ids).
    assert.ok(Array.isArray(c.heirIds), cc('heirIds array'));
    assert.equal(new Set(c.heirIds).size, c.heirIds.length, cc('heirIds unique'));
    for (const hid of c.heirIds) {
      assert.ok(Number.isInteger(hid) && hid >= 0 && hid < sim.civs.length && hid !== c.id, cc('heirIds entries valid'));
    }
    const deadCap = !c.alive && c.capitalCityId === -1;
    if (c.alive) {
      active.push(c);
      assert.equal(c.heirIds.length, 0, cc('alive civ heirIds empty'));
      assert.ok(!colorNames.has(c.colorName), cc('active color unique'));
      colorNames.add(c.colorName);
      assert.equal(c.diedYear, null, cc('alive diedYear null'));
      assert.equal(c.causeOfDeath, null, cc('alive causeOfDeath null'));
      assert.ok(c.cityCount >= 1, cc('alive civ has >= 1 city'));
      const cap = sim.cities[c.capitalCityId];
      assert.ok(cap && cap.alive && cap.ownerId === c.id, cc('capital city alive & owned'));
      assert.ok(c.cityIds.includes(c.capitalCityId), cc('capital in cityIds'));
      assert.equal(c.capitalX, cap.x, cc('capitalX matches capital city'));
      assert.equal(c.capitalY, cap.y, cc('capitalY matches capital city'));
    } else {
      assert.ok(Number.isInteger(c.diedYear) && c.diedYear >= c.bornYear && c.diedYear <= year, cc('dead diedYear valid'));
      assert.equal(typeof c.causeOfDeath, 'string', cc('dead causeOfDeath'));
      assert.ok(c.causeOfDeath.length > 0, cc('causeOfDeath non-empty'));
      assert.equal(c.cityIds.length, 0, cc('dead cityIds empty'));
      assert.equal(c.cityCount, 0, cc('dead cityCount 0'));
      assert.equal(c.pop, 0, cc('dead pop 0'));
      assert.equal(c.land, 0, cc('dead land 0'));
      assert.equal(c.power, 0, cc('dead power 0'));
      assert.equal(c.wars.length, 0, cc('dead wars empty'));
      assert.ok(deadCap || c.capitalCityId === -1, cc('dead capitalCityId -1'));
      if (c.causeOfDeath === '정복') {
        assert.equal(c.successorIds.length, 0, cc('conquest dead successorIds empty'));
        assert.equal(c.heirIds.length, 0, cc('conquest dead heirIds empty'));
      } else {
        assert.ok(c.successorIds.length + c.heirIds.length >= 1, cc('internal collapse records successorIds or heirIds'));
        if (c.heirIds.length > 0 && c.successorIds.length > 0) {
          assert.deepEqual(c.heirIds, c.successorIds, cc('internal collapse heirIds = successorIds when new successors are created'));
        }
      }
    }
  }
  assert.ok(active.length <= MAX_ACTIVE_CIVS, ctx(`active civs <= ${MAX_ACTIVE_CIVS} (${active.length})`));
  assert.deepEqual(sim.getActiveCivs().map((c) => c.id), active.map((c) => c.id), ctx('getActiveCivs id order'));

  // --- cities
  const cityNames = new Set();
  for (let i = 0; i < sim.cities.length; i += 1) {
    const c = sim.cities[i];
    const cc = (msg) => ctx(`city ${c.id}(${c.name}): ${msg}`);
    assert.equal(c.id, i, cc('id === index'));
    assert.equal(typeof c.name, 'string', cc('name'));
    assert.ok(c.name.length > 0 && !cityNames.has(c.name), cc('unique city name'));
    cityNames.add(c.name);
    assert.ok(Number.isInteger(c.x) && c.x >= 0 && c.x < W && Number.isInteger(c.y) && c.y >= 0 && c.y < H, cc('coords in bounds'));
    assert.ok(c.pop >= 0 && Number.isFinite(c.pop), cc(`pop >= 0 (${c.pop})`));
    assert.ok(Number.isInteger(c.foundedYear) && c.foundedYear >= 0 && c.foundedYear <= year, cc('foundedYear'));
    assert.equal(typeof c.alive, 'boolean', cc('alive boolean'));
    assert.ok(c.capacity >= 0 && Number.isFinite(c.capacity), cc('capacity'));
    assert.ok(c.quality > 0 && Number.isFinite(c.quality), cc('quality'));
    assert.ok(Number.isInteger(c.ownerId), cc('ownerId integer'));
    assert.ok(Number.isInteger(c.lastOwnerId) && c.lastOwnerId >= 0 && c.lastOwnerId < sim.civs.length, cc('lastOwnerId valid'));
    if (c.alive) {
      const owner = sim.civs[c.ownerId];
      assert.ok(owner && owner.alive, cc('owner civ alive'));
      assert.ok(owner.cityIds.includes(c.id), cc('city listed in owner.cityIds'));
      assert.ok(c.pop > 0, cc('alive city pop > 0'));
      assert.ok(c.tiles >= 1, cc('alive city owns >= 1 tile'));
      assert.ok(
        Number.isInteger(c.influenceTarget) &&
          c.influenceTarget >= TUNING.INFLUENCE_MIN &&
          c.influenceTarget <= TUNING.INFLUENCE_MAX,
        cc(`alive city influenceTarget in range (${c.influenceTarget})`),
      );
      assert.equal(c.isCapital, owner.capitalCityId === c.id, cc('isCapital consistent'));
      assert.equal(typeof c.isExclave, 'boolean', cc('isExclave boolean'));
      if (c.isCapital) assert.equal(c.isExclave, false, cc('capital city is never an exclave'));
      assert.ok(c.capacity > 0, cc('alive city capacity > 0'));
    } else {
      assert.equal(c.pop, 0, cc('dead city pop 0'));
      assert.equal(c.tiles, 0, cc('dead city tiles 0'));
      assert.equal(c.isExclave, false, cc('dead city isExclave false'));
    }
  }

  // --- ruins
  assert.ok(Array.isArray(sim.ruins) && sim.ruins.length <= 60, ctx('ruins <= 60'));
  for (const r of sim.ruins) {
    assert.ok(Number.isInteger(r.x) && r.x >= 0 && r.x < W && Number.isInteger(r.y) && r.y >= 0 && r.y < H, ctx('ruin coords'));
    assert.equal(typeof r.name, 'string', ctx('ruin name'));
    assert.ok(Number.isInteger(r.year) && r.year >= 0 && r.year <= year, ctx('ruin year'));
    assert.equal(typeof r.ownerName, 'string', ctx('ruin ownerName'));
  }

  // --- providence
  assert.ok(sim.providence >= 0 && sim.providence <= sim.maxProvidence + 1e-9, ctx('providence 0..max'));
  assert.equal(sim.maxProvidence, MAX_PROVIDENCE, ctx('maxProvidence constant'));
  assert.equal(sim.providenceRegen, PROVIDENCE_REGEN, ctx('providenceRegen constant'));

  // --- summary consistency
  const summary = sim.getSummary();
  assert.equal(summary.year, year, ctx('summary.year'));
  assert.equal(summary.activeCivs, active.length, ctx('summary.activeCivs'));
  assert.equal(summary.totalPop, active.reduce((s, c) => s + c.pop, 0), ctx('summary.totalPop'));
  assert.equal(summary.totalCities, active.reduce((s, c) => s + c.cityCount, 0), ctx('summary.totalCities'));
  assert.equal(summary.totalLand, active.reduce((s, c) => s + c.land, 0), ctx('summary.totalLand'));
  assert.equal(summary.wars, sim.getWarPairs().length, ctx('summary.wars'));
  assert.equal(summary.eraCounts.length, ERAS.length, ctx('summary.eraCounts length'));
  assert.equal(summary.eraCounts.reduce((a, b) => a + b, 0), active.length, ctx('summary.eraCounts sum'));
  assert.equal(summary.topEra, Math.max(...active.map((c) => c.era)), ctx('summary.topEra'));

  // --- wars consistency
  const pairs = sim.getWarPairs();
  const seenPairs = new Set();
  for (const p of pairs) {
    const A = sim.civs[p.a];
    const B = sim.civs[p.b];
    assert.ok(A && B && A.alive && B.alive && p.a !== p.b, ctx('war pair alive civs'));
    assert.ok(A.wars.includes(p.b) && B.wars.includes(p.a), ctx('civ.wars mirrors getWarPairs'));
    assert.ok(p.years >= 0 && Number.isFinite(p.score), ctx('war pair fields'));
    assert.ok(!seenPairs.has(`${p.a}-${p.b}`), ctx('war pair unique'));
    seenPairs.add(`${p.a}-${p.b}`);
    const wa = sim.getWarsOf(p.a).find((w) => w.enemyId === p.b);
    assert.ok(wa && wa.winning === (wa.score > 0.05) && wa.losing === (wa.score < -0.05), ctx('getWarsOf shape/perspective'));
    const wb = sim.getWarsOf(p.b).find((w) => w.enemyId === p.a);
    assert.ok(wb, ctx('getWarsOf(b) entry exists'));
    // L-10: both perspectives must be exact negatives of the same canonical value.
    assert.equal(wa.score, p.score, ctx(`getWarsOf(a).score === getWarPairs score (${wa.score} vs ${p.score})`));
    assert.ok(wa.score === -wb.score, ctx(`getWarsOf scores exactly antisymmetric (${wa.score} vs ${wb.score})`));
    assert.equal(wa.winning, wb.losing, ctx('winning/losing symmetric (1)'));
    assert.equal(wa.losing, wb.winning, ctx('winning/losing symmetric (2)'));
    assert.equal(wa.years, p.years, ctx('getWarsOf years === getWarPairs years'));
    assert.equal(wb.years, p.years, ctx('getWarsOf(b) years === getWarPairs years'));
  }
  for (const c of active) {
    const expected = pairs.filter((p) => p.a === c.id || p.b === c.id).map((p) => (p.a === c.id ? p.b : p.a)).sort((x, y) => x - y);
    assert.deepEqual(c.wars, expected, ctx(`civ ${c.id} wars cache matches war pairs`));
  }

  // --- history last point matches current state (only right after a tick;
  //     interventions can change the current year's state without adding a snapshot)
  const hp = sim.history[year];
  assert.equal(typeof hp.totalPop, 'number', ctx('history totalPop number'));
  assert.ok(Array.isArray(hp.civs), ctx('history civs array'));
  if (historyMatchesNow) {
    assert.equal(hp.totalPop, active.reduce((s, c) => s + Math.round(c.pop), 0), ctx('history totalPop'));
    assert.equal(hp.civs.length, active.length, ctx('history civs count'));
    for (let i = 0; i < active.length; i += 1) {
      const hc = hp.civs[i];
      assert.equal(hc.id, active[i].id, ctx('history civ id'));
      assert.equal(hc.pop, Math.round(active[i].pop), ctx('history civ pop'));
      assert.equal(hc.land, active[i].land, ctx('history civ land'));
      assert.equal(hc.cities, active[i].cityCount, ctx('history civ cities'));
      assert.ok(Math.abs(hc.power - active[i].power) < 0.06, ctx('history civ power'));
    }
  }

  // --- tile ownership (expensive: full scan)
  if (full) {
    assert.ok(sim.tileOwner instanceof Int16Array, ctx('tileOwner Int16Array'));
    assert.equal(sim.tileOwner.length, N, ctx('tileOwner length W*H'));
    const tileCounts = new Int32Array(sim.cities.length);
    let owned = 0;
    for (let i = 0; i < N; i += 1) {
      const o = sim.tileOwner[i];
      const cid = sim.cityTile[i];
      if (o < 0) {
        assert.equal(cid, -1, ctx(`tile ${i}: unowned tile has no city`));
        assert.equal(cid, -1);
        continue;
      }
      assert.ok(o < sim.civs.length, ctx(`tile ${i}: owner id valid (${o})`));
      const civ = sim.civs[o];
      assert.ok(civ.alive, ctx(`tile ${i}: owner civ ${o} alive`));
      assert.ok(cid >= 0 && cid < sim.cities.length, ctx(`tile ${i}: owned tile has city`));
      const city = sim.cities[cid];
      assert.ok(city.alive && city.ownerId === o, ctx(`tile ${i}: city ${cid} alive & owned by ${o}`));
      assert.equal(world.land[i], 1, ctx(`tile ${i}: only land can be owned`));
      tileCounts[cid] += 1;
      owned += 1;
    }
    for (const c of sim.cities) {
      assert.equal(c.tiles, tileCounts[c.id], ctx(`city ${c.id}(${c.name}) tiles counter (${c.tiles} vs ${tileCounts[c.id]})`));
    }
    for (const c of active) {
      let land = 0;
      let pop = 0;
      for (const cid of c.cityIds) {
        const city = sim.cities[cid];
        assert.ok(city && city.alive && city.ownerId === c.id, ctx(`civ ${c.id} cityIds entry ${cid} valid`));
        land += city.tiles;
        pop += city.pop;
      }
      assert.equal(c.land, land, ctx(`civ ${c.id} land === sum(city.tiles) (${c.land} vs ${land})`));
      assert.equal(c.pop, Math.round(pop), ctx(`civ ${c.id} pop === sum(city.pop)`));
    }
    assert.equal(summary.totalLand, owned, ctx('summary.totalLand === owned tile count'));
    auditTerritory(sim, world, label);
  }

  // --- living world: buildings, roads, cohorts, armies, battles, unrest
  assert.ok(Array.isArray(sim.buildings) && Array.isArray(sim.roads) && Array.isArray(sim.cohorts) && Array.isArray(sim.armies) && Array.isArray(sim.battles), ctx('living-world arrays'));
  assert.ok(sim.agentStats && typeof sim.agentStats === 'object', ctx('agentStats object'));
  for (const k of AGENT_STAT_KEYS) {
    assert.ok(Number.isInteger(sim.agentStats[k]) && sim.agentStats[k] >= 0, ctx(`agentStats.${k} non-negative integer (${sim.agentStats[k]})`));
  }
  assert.ok(sim.agentStats.buildingsRepaired <= sim.agentStats.buildingsDamaged, ctx('buildingsRepaired <= buildingsDamaged'));
  assert.ok(sim.agentStats.citiesStormed <= sim.agentStats.campaignsWon, ctx('citiesStormed <= campaignsWon'));
  assert.ok(sim.agentStats.campaignsWon + sim.agentStats.campaignsLost <= sim.agentStats.campaigns, ctx('campaign results <= campaigns'));
  const indepEvents = sim.events.filter((e) => e.type === 'independence').length;
  assert.equal(sim.agentStats.rebellions, indepEvents, ctx(`agentStats.rebellions === independence events (${sim.agentStats.rebellions} vs ${indepEvents})`));
  for (const c of active) {
    assert.ok(c.trade !== undefined && Number.isFinite(c.trade) && c.trade >= 0, ctx(`civ ${c.id} trade finite >= 0`));
    assert.ok(c.founderLeader === null || LEADER_NAMES.includes(c.founderLeader), ctx(`civ ${c.id} founderLeader valid (${c.founderLeader})`));
  }

  // Building invariants
  const buildingTiles = new Map();
  const cityBuildingTypes = new Set();
  const cityProjects = new Map();
  const buildingIds = new Set();
  for (const b of sim.buildings) {
    const bb = (msg) => ctx(`building ${b.id}(${b.type}): ${msg}`);
    assert.ok(Number.isInteger(b.id) && b.id > 0 && !buildingIds.has(b.id), bb('unique integer id'));
    buildingIds.add(b.id);
    assert.equal(sim.getBuilding(b.id), b, bb('getBuilding(id) lookup'));
    assert.ok(BUILDING_BY_KEY[b.type], bb('type in BUILDING_TYPES'));
    assert.equal(b.name, BUILDING_BY_KEY[b.type].name, bb('name from config'));
    assert.ok(BUILDING_STATUSES.includes(b.status), bb(`status valid (${b.status})`));
    assert.ok(b.progress >= 0 && b.progress <= 1, bb(`progress 0..1 (${b.progress})`));
    assert.ok(b.hp >= 0 && b.hp <= b.maxHp && b.maxHp === 100, bb(`hp 0..100 (${b.hp}/${b.maxHp})`));
    assert.equal(b.tx, Math.floor(b.x), bb('tx === floor(x)'));
    assert.equal(b.ty, Math.floor(b.y), bb('ty === floor(y)'));
    assert.ok(Number.isInteger(b.tx) && b.tx >= 0 && b.tx < W && Number.isInteger(b.ty) && b.ty >= 0 && b.ty < H, bb('tile in bounds'));
    const idx = b.ty * W + b.tx;
    assert.equal(world.land[idx], 1, bb('building never on water'));
    assert.ok(!sim._cityCenterTiles.has(idx), bb('building never on a city-center tile'));
    const tileKey = `${b.tx},${b.ty}`;
    assert.equal(buildingTiles.has(tileKey), false, bb(`unique tile (${tileKey})`));
    buildingTiles.set(tileKey, b.id);
    const bCity = sim.cities[b.cityId];
    assert.ok(bCity && bCity.alive, bb('belongs to an alive city'));
    assert.equal(b.civId, bCity.ownerId, bb('civId follows city owner'));
    const ctKey = `${b.cityId}:${b.type}`;
    assert.equal(cityBuildingTypes.has(ctKey), false, bb(`at most one ${b.type} per city ${b.cityId}`));
    cityBuildingTypes.add(ctKey);
    if (b.status === 'building') {
      assert.equal(b.progress < 1 || b._isRepair, true, bb('unfinished project progress < 1'));
      cityProjects.set(b.cityId, (cityProjects.get(b.cityId) || 0) + 1);
    }
    if (b.status === 'active') {
      assert.ok(Number.isInteger(b.builtYear) && b.builtYear <= year, bb('active building has builtYear <= year'));
    }
  }
  for (const [cid, n] of cityProjects) assert.ok(n <= 1, ctx(`city ${cid} has at most one building project (${n})`));
  for (const city of sim.cities) {
    if (!city.alive) continue;
    const hasHousing = sim.buildings.some((b) => b.cityId === city.id && b.type === 'housing');
    assert.ok(hasHousing, ctx(`alive city ${city.id} keeps its housing building record`));
    const owner = sim.civs[city.ownerId];
    const expectedCap = calcExpectedCapacity(sim, city, owner);
    assert.ok(Math.abs(city.capacity - expectedCap) <= 1, ctx(`city ${city.id} capacity reflects building/calamity state (${city.capacity} vs ${expectedCap})`));
  }

  // Road invariants
  const roadPairs = new Set();
  const roadIds = new Set();
  const buildingRoadsPerCiv = new Map();
  for (const r of sim.roads) {
    const rr = (msg) => ctx(`road ${r.id}: ${msg}`);
    assert.ok(Number.isInteger(r.id) && r.id > 0 && !roadIds.has(r.id), rr('unique integer id'));
    roadIds.add(r.id);
    assert.equal(sim.getRoad(r.id), r, rr('getRoad(id) lookup'));
    const a = sim.cities[r.fromCityId];
    const b = sim.cities[r.toCityId];
    assert.ok(a && b && a.alive && b.alive && a.id !== b.id, rr('both endpoint cities alive and distinct'));
    assert.equal(a.ownerId, b.ownerId, rr('endpoints share an owner civilization'));
    assert.equal(r.civId, a.ownerId, rr('civId matches endpoint owner'));
    assert.ok(r.status === 'building' || r.status === 'active', rr(`status valid (${r.status})`));
    assert.ok(r.progress >= 0 && r.progress <= 1, rr(`progress 0..1 (${r.progress})`));
    assert.ok(r.length > 0 && r.length <= TUNING.ROAD_MAX_LENGTH + 1e-6, rr(`length <= 12 (${r.length})`));
    assert.ok(Math.abs(r.ax - (a.x + 0.5)) < 1e-9 && Math.abs(r.ay - (a.y + 0.5)) < 1e-9, rr('ax/ay endpoint center'));
    assert.ok(Math.abs(r.bx - (b.x + 0.5)) < 1e-9 && Math.abs(r.by - (b.y + 0.5)) < 1e-9, rr('bx/by endpoint center'));
    assert.ok(Number.isInteger(r.yearsTotal) && r.yearsTotal >= 1, rr('yearsTotal'));
    if (r.status === 'building') {
      assert.equal(r.builtYear, null, rr('building road builtYear null'));
      buildingRoadsPerCiv.set(r.civId, (buildingRoadsPerCiv.get(r.civId) || 0) + 1);
    } else {
      assert.ok(Number.isInteger(r.builtYear) && r.builtYear <= year, rr('active road builtYear <= year'));
    }
    const pairKey = `${Math.min(a.id, b.id)}-${Math.max(a.id, b.id)}`;
    assert.equal(roadPairs.has(pairKey), false, rr(`unique city pair ${pairKey}`));
    roadPairs.add(pairKey);
    for (const t of [0.25, 0.5, 0.75]) {
      const sx = Math.floor(r.ax + (r.bx - r.ax) * t);
      const sy = Math.floor(r.ay + (r.by - r.ay) * t);
      assert.equal(world.land[sy * W + sx], 1, rr(`straight-line sample ${t} is land`));
    }
  }
  for (const [cid, n] of buildingRoadsPerCiv) assert.ok(n <= 1, ctx(`civ ${cid} has at most one building road at a time (${n})`));

  // Cohort invariants
  const cohortIds = new Set();
  const merchantsByCity = new Map();
  let merchantTotal = 0;
  const rebelsByCiv = new Map();
  for (const c of sim.cohorts) {
    const cc = (msg) => ctx(`cohort ${c.id}(${c.kind}): ${msg}`);
    assert.ok(Number.isInteger(c.id) && c.id > 0 && !cohortIds.has(c.id), cc('unique integer id'));
    cohortIds.add(c.id);
    assert.equal(sim.getCohort(c.id), c, cc('getCohort(id) lookup'));
    assert.ok(COHORT_KINDS.includes(c.kind), cc(`kind valid (${c.kind})`));
    assert.ok(civExists(sim, c.civId), cc('civId alive'));
    assert.equal(typeof c.label, 'string', cc('label string'));
    assert.ok(c.label.length > 0, cc('label non-empty'));
    assert.ok(c.cargo === null || ALLOWED_CARGO.includes(c.cargo), cc(`cargo allowed (${c.cargo})`));
    assert.ok(Number.isInteger(c.count) && c.count > 0, cc(`count integer > 0 (${c.count})`));
    assert.ok(Number.isInteger(c.figures) && c.figures >= 2 && c.figures <= 6, cc(`figures 2..6 (${c.figures})`));
    assert.ok(Number.isFinite(c.x) && Number.isFinite(c.y) && c.x >= 0 && c.x <= W && c.y >= 0 && c.y <= H, cc('position in map bounds'));
    assert.ok(Array.isArray(c.path), cc('path array'));
    for (const p of c.path) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= W && p.y >= 0 && p.y <= H, cc('path point in bounds'));
    assert.ok(Number.isFinite(c.speed) && c.speed > 0, cc(`speed > 0 (${c.speed})`));
    assert.ok(c.phase >= 0 && c.phase <= 1, cc(`phase 0..1 (${c.phase})`));
    assert.ok(['travel', 'working', 'returning'].includes(c.state), cc(`state valid (${c.state})`));
    const home = sim.cities[c.homeCityId];
    assert.ok(home && home.alive && home.ownerId === c.civId, cc('home city alive and owned by cohort civ'));
    if (c.kind === 'builder') {
      assert.equal(c.label, '인부', cc('builder label'));
      assert.equal(c.cargo, '자재', cc('builder cargo'));
      assert.ok(c.figures >= 2 && c.figures <= 4, cc('builder figures 2..4'));
      assert.ok(c.count >= 20 && c.count <= 80, cc(`builder count 20..80 (${c.count})`));
      const hasB = c.targetBuildingId !== null && c.targetBuildingId !== undefined;
      const hasR = c.targetRoadId !== null && c.targetRoadId !== undefined;
      assert.ok(hasB !== hasR, cc('builder targets exactly one building or road'));
      if (c.state !== 'returning') {
        if (hasB) {
          const b = sim.getBuilding(c.targetBuildingId);
          assert.ok(b && b.civId === c.civId && b.status === 'building' && b.cityId === home.id, cc('builder building target is an active project in home city'));
        } else {
          const r = sim.getRoad(c.targetRoadId);
          assert.ok(r && r.civId === c.civId && r.status === 'building', cc('builder road target is a building road'));
        }
      } else {
        assert.ok(c.path.length >= 1, cc('returning builder has home path'));
      }
    } else if (c.kind === 'merchant') {
      assert.equal(c.label, '상인 대상', cc('merchant label'));
      assert.ok(MERCHANT_CARGO.includes(c.cargo), cc('merchant cargo'));
      assert.ok(c.figures >= 2 && c.figures <= 3, cc('merchant figures 2..3'));
      assert.ok(c.count >= 8 && c.count <= 18, cc('merchant count 8..18'));
      assert.equal(c.state, 'travel', cc('merchant always travelling'));
      const target = sim.cities[c.targetCityId];
      const road = sim.getRoad(c.targetRoadId);
      assert.ok(target && target.alive && target.ownerId === c.civId, cc('merchant target city alive & owned'));
      assert.notEqual(target.id, home.id, cc('merchant target differs from home'));
      assert.ok(road && road.status === 'active' && road.civId === c.civId, cc('merchant uses active road of same civ'));
      assert.ok(
        (road.fromCityId === home.id && road.toCityId === target.id) ||
        (road.fromCityId === target.id && road.toCityId === home.id),
        cc('merchant road connects home & target'),
      );
      assert.ok(c.path.length >= 1, cc('merchant has route path'));
      const dest = c.path[c.path.length - 1];
      assert.ok(Math.abs(dest.x - (target.x + 0.5)) < 1e-9 && Math.abs(dest.y - (target.y + 0.5)) < 1e-9, cc('merchant path ends at target center'));
      merchantTotal += 1;
      merchantsByCity.set(home.id, (merchantsByCity.get(home.id) || 0) + 1);
      merchantsByCity.set(target.id, (merchantsByCity.get(target.id) || 0) + 1);
    } else {
      assert.equal(c.label, '반란 민병대', cc('rebel label'));
      assert.equal(c.cargo, '민병대', cc('rebel cargo'));
      assert.ok(c.figures >= 4 && c.figures <= 6, cc('rebel figures 4..6'));
      assert.ok(c.count >= 100 && c.count <= 300, cc(`rebel count 100..300 (${c.count})`));
      assert.ok(c.speed >= 1.5 - 1e-9 && c.speed <= 1.8 + 1e-9, cc(`rebel speed 1.5..1.8 (${c.speed})`));
      assert.ok(LEADER_NAMES.includes(c.leaderName), cc(`rebel leaderName from LEADER_NAMES (${c.leaderName})`));
      assert.ok(c.state === 'travel' || c.state === 'working', cc('rebel state travel/working'));
      const target = sim.cities[c.targetCityId];
      assert.ok(target && target.alive && target.ownerId === c.civId, cc('rebel target city alive & owned by parent'));
      assert.equal(c.homeCityId, target.id, cc('rebel homeCityId is target'));
      rebelsByCiv.set(c.civId, (rebelsByCiv.get(c.civId) || 0) + 1);
    }
  }
  for (const [cid, n] of merchantsByCity) assert.ok(n <= 1, ctx(`city ${cid} has at most one merchant cohort (${n})`));
  assert.ok(merchantTotal <= TUNING.MERCHANT_MAX, ctx(`merchant cohorts <= ${TUNING.MERCHANT_MAX} (${merchantTotal})`));
  for (const [cid, n] of rebelsByCiv) assert.ok(n <= 1, ctx(`civ ${cid} has at most one rebel cohort at a time (${n})`));

  // Army & battle invariants
  const armyIds = new Set();
  const activeArmiesByCiv = new Map();
  const activeCampaignByWarCiv = new Set();
  for (const a of sim.armies) {
    const aa = (msg) => ctx(`army ${a.id}(${a.name}): ${msg}`);
    assert.ok(Number.isInteger(a.id) && a.id > 0 && !armyIds.has(a.id), aa('unique integer id'));
    armyIds.add(a.id);
    assert.equal(sim.getArmy(a.id), a, aa('getArmy(id) lookup'));
    assert.ok(civExists(sim, a.civId), aa('civId alive'));
    assert.equal(typeof a.name, 'string', aa('name string'));
    assert.ok(/^제\d+군단$/.test(a.name), aa(`army name format (${a.name})`));
    assert.ok(LEADER_NAMES.includes(a.leaderName), aa(`leaderName from LEADER_NAMES (${a.leaderName})`));
    assert.ok(['marching', 'sieging', 'returning'].includes(a.state), aa(`state valid (${a.state})`));
    assert.ok(Number.isInteger(a.strength) && a.strength >= 0, aa(`strength non-negative integer (${a.strength})`));
    assert.ok(Number.isInteger(a.initialStrength) && a.initialStrength > 0, aa(`initialStrength positive integer (${a.initialStrength})`));
    assert.ok(a.morale >= 0.5 - 1e-9 && a.morale <= 1 + 1e-9, aa(`morale 0.5..1 (${a.morale})`));
    assert.ok(Number.isFinite(a.x) && a.x >= 0 && a.x <= W && Number.isFinite(a.y) && a.y >= 0 && a.y <= H, aa('position in bounds'));
    assert.ok(Array.isArray(a.path) && a.path.length >= 1, aa('path array non-empty'));
    for (const p of a.path) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= W && p.y >= 0 && p.y <= H, aa('path point in bounds'));
    assert.ok(Number.isInteger(a.pathIndex) && a.pathIndex >= 0 && a.pathIndex <= a.path.length, aa(`pathIndex 0..path.length (${a.pathIndex}/${a.path.length})`));
    assert.ok(Number.isInteger(a.figures) && a.figures >= 4 && a.figures <= 8, aa(`figures 4..8 (${a.figures})`));
    assert.ok(Number.isInteger(a.createdYear) && a.createdYear >= 0 && a.createdYear <= year, aa('createdYear valid'));
    assert.ok(Number.isFinite(a.speed) && a.speed > 0, aa('speed > 0'));
    assert.ok(Number.isInteger(a.warKey), aa('warKey integer'));
    if (a.state === 'returning') {
      assert.equal(a.battleId, null, aa('returning army has no battle'));
    } else {
      activeArmiesByCiv.set(a.civId, (activeArmiesByCiv.get(a.civId) || 0) + 1);
      const war = sim._wars.get(a.warKey);
      assert.ok(war, aa('active army belongs to an ongoing war'));
      const dirKey = `${a.warKey}:${a.civId}`;
      assert.equal(activeCampaignByWarCiv.has(dirKey), false, aa('one active campaign per war direction'));
      activeCampaignByWarCiv.add(dirKey);
      const target = sim.cities[a.targetCityId];
      assert.ok(target && target.alive && target.ownerId === a.targetCivId, aa('target city alive and owned by targetCivId'));
      assert.ok(civExists(sim, a.targetCivId), aa('target civ alive'));
      if (a.state === 'marching') {
        assert.equal(a.battleId, null, aa('marching army has no battle'));
      } else {
        const b = sim.getBattle(a.battleId);
        assert.ok(b && b.armyId === a.id && b.cityId === a.targetCityId, aa('sieging army has matching battle'));
      }
    }
  }
  for (const [cid, n] of activeArmiesByCiv) assert.ok(n <= TUNING.ARMY_MAX_ACTIVE_PER_CIV, ctx(`civ ${cid} active armies <= ${TUNING.ARMY_MAX_ACTIVE_PER_CIV} (${n})`));

  const battleIds = new Set();
  const battleCities = new Set();
  for (const b of sim.battles) {
    const bb = (msg) => ctx(`battle ${b.id}: ${msg}`);
    assert.ok(Number.isInteger(b.id) && b.id > 0 && !battleIds.has(b.id), bb('unique integer id'));
    battleIds.add(b.id);
    assert.equal(sim.getBattle(b.id), b, bb('getBattle(id) lookup'));
    const army = sim.getArmy(b.armyId);
    const city = sim.cities[b.cityId];
    assert.ok(army && army.state === 'sieging' && army.battleId === b.id, bb('battle army is sieging with battleId'));
    assert.equal(army.civId, b.attackerCivId, bb('attackerCivId matches army'));
    assert.ok(city && city.alive, bb('battle city alive'));
    assert.equal(city.ownerId, b.defenderCivId, bb('defenderCivId matches city owner'));
    assert.ok(civExists(sim, b.attackerCivId) && civExists(sim, b.defenderCivId), bb('both battle civs alive'));
    assert.equal(b.cityId, army.targetCityId, bb('battle city === army target'));
    assert.ok(Number.isFinite(b.x) && Number.isFinite(b.y), bb('battle x/y finite'));
    assert.ok(b.progress >= 0 && b.progress < 1, bb(`battle progress 0..<1 (${b.progress})`));
    assert.ok(Number.isInteger(b.years) && b.years >= 0, bb(`battle years integer >= 0 (${b.years})`));
    assert.ok(Number.isFinite(b.atkStart) && b.atkStart > 0, bb('atkStart > 0'));
    assert.ok(Number.isFinite(b.defStart) && b.defStart > 0, bb('defStart > 0'));
    assert.ok(city.underSiege && city.underSiege.attackerCivId === b.attackerCivId && city.underSiege.armyId === b.armyId && city.underSiege.leaderName === army.leaderName, bb('city.underSiege mirrors battle'));
    assert.ok(city.underSiege.progress >= 0 && city.underSiege.progress <= 1, bb('city.underSiege.progress 0..1'));
    assert.equal(battleCities.has(b.cityId), false, bb('at most one battle per city'));
    battleCities.add(b.cityId);
  }

  for (const c of sim.cities) {
    const ccc = (msg) => ctx(`city ${c.id}(${c.name}): ${msg}`);
    assert.ok(Number.isFinite(c.unrest) && c.unrest >= 0 && c.unrest <= 100, ccc(`unrest 0..100 (${c.unrest})`));
    assert.ok(Array.isArray(c.unrestReasons) && c.unrestReasons.length <= 4, ccc(`unrestReasons array <= 4 (${Array.isArray(c.unrestReasons) ? c.unrestReasons.length : 'n/a'})`));
    for (const r of c.unrestReasons) {
      assert.equal(typeof r, 'string', ccc('unrestReasons entries strings'));
      assert.ok(r.length > 0, ccc('unrestReasons non-empty strings'));
    }
    assert.ok(c.capturedYear === null || (Number.isInteger(c.capturedYear) && c.capturedYear >= 0 && c.capturedYear <= year), ccc(`capturedYear valid (${c.capturedYear})`));
    if (c.alive) {
      if (battleCities.has(c.id)) {
        assert.ok(c.underSiege && Number.isInteger(c.underSiege.armyId), ccc('besieged city has underSiege'));
      } else {
        assert.equal(c.underSiege, null, ccc('non-besieged city underSiege null'));
      }
    } else {
      assert.equal(c.underSiege, null, ccc('dead city underSiege null'));
    }
  }
}

function civExists(sim, id) {
  return Number.isInteger(id) && id >= 0 && id < sim.civs.length && sim.civs[id].alive;
}

/* ------------------------------------------------------------------ */
/* Section 0: config & static contract                                 */
/* ------------------------------------------------------------------ */

console.log('\n[0] Config / static contract');
test('config exports match contract', () => {
  assert.equal(WORLD_WIDTH, 168);
  assert.equal(WORLD_HEIGHT, 104);
  assert.equal(TICK_YEARS, 1);
  assert.equal(BASE_TICKS_PER_SECOND, 2);
  assert.deepEqual(SPEED_OPTIONS, [1, 2, 4, 8]);
  assert.equal(INITIAL_CIVS, 6);
  assert.equal(MAX_ACTIVE_CIVS, 24);
  assert.equal(WARM_START_YEARS, 100);
  assert.equal(MAX_PROVIDENCE, 100);
  assert.equal(typeof DEFAULT_SEED, 'number');
  assert.ok(Array.isArray(ERAS) && ERAS.length >= 5);
  assert.ok(Array.isArray(CIV_PALETTE) && CIV_PALETTE.length >= MAX_ACTIVE_CIVS);
  assert.ok(Array.isArray(CIV_NAMES) && CIV_NAMES.length >= 20);
  assert.ok(Array.isArray(CITY_NAMES) && CITY_NAMES.length >= 50);
  assert.equal(INTERVENTION_LIST.length, 5);
  for (const id of ['bless', 'reveal', 'peace', 'calamity', 'seed']) assert.ok(INTERVENTIONS[id], `intervention ${id}`);
  for (const id of ['found', 'city', 'era', 'golden', 'war', 'conquest', 'peace', 'collapse', 'independence', 'disaster', 'intervene']) {
    assert.ok(EVENT_META[id], `event meta ${id}`);
  }
  assert.deepEqual(Object.keys(EVENT_META).sort(), [...EVENT_TYPES].sort());
  assert.ok(typeof TERRAIN_META[0] === 'object');
  // L-02 / L-12 tuning contract ranges + Dev-S7 gradual crisis contract
  assert.ok(TUNING.ABSORB_CHANCE_ONE >= 0.30 && TUNING.ABSORB_CHANCE_ONE <= 0.40, 'absorption chance (1 neighbour) in 0.30..0.40');
  assert.ok(TUNING.ABSORB_CHANCE_MANY >= 0.50 && TUNING.ABSORB_CHANCE_MANY <= 0.60, 'absorption chance (2+ neighbours) in 0.50..0.60');
  assert.ok(TUNING.COLLAPSE_GRACE_MIN >= 18 && TUNING.COLLAPSE_GRACE_MAX <= 25 && TUNING.COLLAPSE_GRACE_MAX >= TUNING.COLLAPSE_GRACE_MIN, 'collapse grace 18..25y');
  assert.equal(TUNING.COLLAPSE_STAB, 24);
  assert.ok(TUNING.RECOVERY_STAB >= 35 && TUNING.RECOVERY_STAB <= 38, 'recovery threshold 35..38');
  assert.ok(TUNING.RECOVERY_STREAK >= 1 && TUNING.RECOVERY_STREAK <= 2, 'recovery streak 1..2y');
  assert.ok(TUNING.REBEL_CRISIS_COOLDOWN_MIN >= 5 && TUNING.REBEL_CRISIS_COOLDOWN_MAX <= 15, 'crisis rebel cooldown shortened');
  assert.ok(TUNING.REBEL_CRISIS_COOLDOWN_MIN < TUNING.REBEL_COOLDOWN_MIN, 'crisis cooldown shorter than normal');
  assert.ok(TUNING.REBEL_RELIEF_STAB >= 0, 'breakaway relief non-negative');
  assert.ok(TUNING.UNREST_CRISIS > 0, 'crisis adds city unrest pressure');
});
test('Simulation prototype exposes every contract method', () => {
  for (const m of ['tick', 'getActiveCivs', 'getCiv', 'getCity', 'getCivAtTile', 'getCityAtTile', 'getWarPairs', 'getWarsOf', 'getPower', 'getInterventionValidity', 'intervene', 'getSummary']) {
    assert.equal(typeof Simulation.prototype[m], 'function', `method ${m}`);
  }
});

/* ------------------------------------------------------------------ */
/* Sections 1 & 2: warm start + 1000-year runs across seeds            */
/* ------------------------------------------------------------------ */

const perfRows = [];
const balanceRows = [];

for (const seed of SEEDS) {
  console.log(`\n[seed ${seed}] warm start + ${RUN_YEARS} years`);

  const tWorld0 = performance.now();
  const world = generateWorld(seed);
  const tWorld1 = performance.now();
  assert.equal(world.width, WORLD_WIDTH);
  assert.equal(world.height, WORLD_HEIGHT);
  assert.equal(world.land.length, WORLD_WIDTH * WORLD_HEIGHT);
  assert.ok(world.landRatio >= 0.36 && world.landRatio <= 0.48, `world landRatio ${world.landRatio}`);

  const tWarm0 = performance.now();
  const sim = new Simulation(world);
  const tWarm1 = performance.now();
  const msWarm = tWarm1 - tWarm0;

  let warmOk = true;
  let warmErr = '';
  try {
    // contract fields
    assert.equal(sim.world, world, 'sim.world');
    assert.equal(sim.year, WARM_START_YEARS, 'year after warm start');
    assert.ok(Number.isInteger(sim.version) && sim.version > 0, 'version after warm start');
    assert.ok(sim.rng && typeof sim.rng.next === 'function', 'sim.rng');
    assert.ok(Array.isArray(sim.civs) && Array.isArray(sim.cities) && Array.isArray(sim.events) && Array.isArray(sim.history) && Array.isArray(sim.ruins), 'arrays');
    assert.equal(sim.providence, START_PROVIDENCE, 'warm start keeps START_PROVIDENCE (no regen)');
    assert.equal(sim.maxProvidence, MAX_PROVIDENCE);
    assert.equal(sim.providenceRegen, PROVIDENCE_REGEN);

    checkState(sim, world, `warm seed ${seed}`, true);

    const active = sim.getActiveCivs();
    assert.ok(active.length >= 5 && active.length <= 8, `warm active civs 5..8 (got ${active.length})`);
    for (const c of active) {
      assert.ok(c.cityCount >= 1, `${c.name} has a capital`);
      assert.ok(c.land >= 25, `${c.name} has distinct territory (land ${c.land})`);
      const traitSum = c.trait.expansion + c.trait.militarism + c.trait.ingenuity + c.trait.spirituality;
      assert.ok(traitSum > 0.8, 'trait values meaningful');
      assert.ok(CIV_NAMES.includes(c.name) || /제\d+기/.test(c.name), 'civ name from config or fallback');
    }
    for (const city of sim.cities) {
      if (!city.alive) continue;
      assert.ok(city.tiles >= 3, `city ${city.name} has a few tiles (${city.tiles})`);
      assert.ok(CITY_NAMES.includes(city.name) || /신시/.test(city.name), 'city name from config or fallback');
    }
    const types = new Set(sim.events.map((e) => e.type));
    assert.ok(sim.events.length >= 12, `warm events rich (${sim.events.length})`);
    assert.ok(types.has('found'), 'warm has found events');
    assert.ok(types.has('city'), 'warm has city events');
    assert.ok(types.has('era'), 'warm has era events');
    assert.ok(sim.events.some((e) => e.year === 0 && e.type === 'found'), 'founding events at year 0');
    for (const c of active) {
      assert.ok(sim.events.some((e) => e.civId === c.id || (e.involved && e.involved.includes(c.id))), `${c.name} appears in chronicle`);
    }
    assert.equal(sim.history[0].civs.length, active.length, 'history[0] records founders');
    assert.equal(sim.history[0].year, 0);
  } catch (err) {
    warmOk = false;
    warmErr = err.message;
  }
  test(`seed ${seed}: warm start state valid (year ${sim.year}, active ${sim.getActiveCivs().length}, events ${sim.events.length})`, () => {
    if (!warmOk) throw new Error(warmErr);
    assert.ok(sim.events.length >= 12);
  });

  // helpers on warm state
  test(`seed ${seed}: getCivAtTile / getCityAtTile / getPower`, () => {
    const c = sim.getActiveCivs()[0];
    const cap = sim.getCity(c.capitalCityId);
    assert.equal(sim.getCivAtTile(cap.x, cap.y), c, 'getCivAtTile at capital');
    assert.equal(sim.getCityAtTile(cap.x + 0.2, cap.y - 0.1), cap, 'getCityAtTile at capital');
    assert.equal(sim.getCityAtTile(-50, -50), null, 'getCityAtTile outside');
    assert.equal(sim.getCivAtTile(-1, 0), null, 'getCivAtTile out of bounds');
    assert.equal(sim.getCivAtTile(WORLD_WIDTH, 0), null, 'getCivAtTile out of bounds x');
    // a water tile is unowned
    let waterX = -1;
    let waterY = -1;
    for (let i = 0; i < world.land.length; i += 1) {
      if (!world.land[i]) { waterX = i % WORLD_WIDTH; waterY = (i / WORLD_WIDTH) | 0; break; }
    }
    assert.equal(sim.getCivAtTile(waterX, waterY), null, 'water tile is unowned');
    assert.equal(sim.getCiv(0), sim.civs[0]);
    assert.equal(sim.getCity(0), sim.cities[0]);
    assert.equal(sim.getCiv(9999), undefined);
    assert.equal(sim.getCity(9999), undefined);
    assert.ok(sim.getPower(c) > 0);
    assert.equal(sim.getPower(c.id), sim.getPower(c));
    for (const dead of sim.civs) if (!dead.alive) assert.equal(sim.getPower(dead), 0);
  });

  // ---------------- 1000 year run with yearly invariant checks ----------------
  const tRun0 = performance.now();
  let runErr = null;
  let minActive = 99;
  let maxActive = 0;
  let minActiveYear = 0;
  let maxActiveYear = 0;
  let maxPopShare = 0;
  let maxPopShareYear = 0;
  let maxPopShareCiv = '';
  let maxLandShare = 0;
  let maxLandShareYear = 0;
  let maxLandShareCiv = '';
  let topPopYears = 0;
  let cur12 = 0;
  let max12Streak = 0;
  let max12Range = null;
  let cur12Start = 0;
  let capRegimeTurns = 0; // last-city citizen revolutions that swap a regime while at the cap
  let capEntries = 0;
  let capExits = 0;
  let absorbEvents = 0;
  let naturalSplitEvents = 0;
  let revolutionEvents = 0;
  let nonConquestCollapseEvents = 0;
  let evCursor = sim.events.length;
  let prevActiveCount = sim.history[sim.year].civs.length;
  const leadersPop = new Map();
  const leadersLand = new Map();
  const activeHist = new Map();
  const deadOnce = new Set();
  let deadRevived = false;
  let popDroppedNegative = false;
  try {
    for (let y = 0; y < RUN_YEARS; y += 1) {
      const before = sim.year;
      const vBefore = sim.version;
      sim.tick(1);
      assert.equal(sim.year, before + 1, 'tick advances year by 1');
      assert.ok(sim.version > vBefore, 'version increases on tick');
      assert.equal(sim.history[sim.history.length - 1].year, sim.year, 'history pushed each year');
      // dead civs never revive
      for (const c of sim.civs) {
        if (!c.alive) deadOnce.add(c.id);
        else if (deadOnce.has(c.id)) deadRevived = true;
      }
      // lightweight invariants each year
      for (const c of sim.civs) {
        assert.ok(c.stability >= 0 && c.stability <= 100, `stability bounds y${sim.year} ${c.name}`);
        assert.ok(c.pop >= 0, `pop >= 0 y${sim.year} ${c.name}`);
      }
      for (const c of sim.cities) if (c.pop < 0) popDroppedNegative = true;
      // stats from this year's history
      const hp = sim.history[sim.year];
      const n = hp.civs.length;
      activeHist.set(n, (activeHist.get(n) || 0) + 1);
      if (n < minActive) { minActive = n; minActiveYear = sim.year; }
      if (n > maxActive) { maxActive = n; maxActiveYear = sim.year; }
      if (n >= MAX_ACTIVE_CIVS) {
        if (cur12 === 0) cur12Start = sim.year;
        cur12 += 1;
        if (cur12 > max12Streak) { max12Streak = cur12; max12Range = [cur12Start, sim.year]; }
      } else {
        cur12 = 0;
      }
      // At the cap an internal collapse either swaps the regime in place (1 successor) or is
      // absorbed by neighbours (heirIds, successorIds=[]); both count as cap turnover (L-02).
      for (let ei = evCursor; ei < sim.events.length; ei += 1) {
        const e = sim.events[ei];
        if (e.type !== 'collapse') continue;
        const old = sim.civs[e.civId];
        const cause = old ? old.causeOfDeath : null;
        if (cause === '시민 혁명') {
          revolutionEvents += 1;
          if (prevActiveCount >= MAX_ACTIVE_CIVS) capRegimeTurns += 1;
        } else if (cause !== '정복') {
          nonConquestCollapseEvents += 1;
        }
        if (Array.isArray(e.heirIds) && e.heirIds.length > 0 && (!Array.isArray(e.successorIds) || e.successorIds.length === 0)) {
          absorbEvents += 1;
        } else if (Array.isArray(e.successorIds) && e.successorIds.length >= 2) {
          naturalSplitEvents += 1;
        }
      }
      evCursor = sim.events.length;
      if (prevActiveCount < MAX_ACTIVE_CIVS && n >= MAX_ACTIVE_CIVS) capEntries += 1;
      if (prevActiveCount >= MAX_ACTIVE_CIVS && n < MAX_ACTIVE_CIVS) capExits += 1;
      prevActiveCount = n;
      if (hp.totalPop > 0) {
        let topPop = hp.civs[0];
        let topLand = hp.civs[0];
        for (const hc of hp.civs) {
          if (hc.pop > topPop.pop) topPop = hc;
          if (hc.land > topLand.land) topLand = hc;
        }
        const ps = topPop.pop / hp.totalPop;
        if (sim.year > 100 && ps > maxPopShare) { maxPopShare = ps; maxPopShareYear = sim.year; maxPopShareCiv = sim.civs[topPop.id].name; }
        const totalLand = hp.civs.reduce((s, hc) => s + hc.land, 0) || 1;
        const ls = topLand.land / totalLand;
        if (sim.year > 100 && ls > maxLandShare) { maxLandShare = ls; maxLandShareYear = sim.year; maxLandShareCiv = sim.civs[topLand.id].name; }
        if (sim.year > 100) {
          leadersPop.set(topPop.id, (leadersPop.get(topPop.id) || 0) + 1);
          leadersLand.set(topLand.id, (leadersLand.get(topLand.id) || 0) + 1);
          topPopYears += 1;
        }
      }
      // full invariant scan every 25 years + the final year
      if ((y + 1) % 25 === 0 || y === RUN_YEARS - 1) {
        checkState(sim, world, `run seed ${seed}`, true);
      }
    }
    assert.equal(sim.year, 100 + RUN_YEARS, 'final year');
    assert.equal(sim.history.length, sim.year + 1, 'final history length');
    assert.equal(sim.providence, MAX_PROVIDENCE, 'providence fully regenerated long before end');
    checkState(sim, world, `final seed ${seed}`, true);
    assert.equal(deadRevived, false, 'dead civilizations never revive');
    assert.equal(popDroppedNegative, false, 'no negative city pop');
    // history/invariant edge checks
    assert.equal(minActive >= 3, true, `active civs never collapse below 3 (min ${minActive} @${minActiveYear})`);
    assert.ok(maxActive <= MAX_ACTIVE_CIVS, `active civs <= MAX (${maxActive})`);
  } catch (err) {
    runErr = err;
  }
  const tRun1 = performance.now();
  const msRun = tRun1 - tRun0;

  test(`seed ${seed}: ${RUN_YEARS}-year run invariants (${msRun.toFixed(0)}ms)`, () => {
    if (runErr) throw runErr;
  });

  const count = (type) => sim.events.filter((e) => e.type === type).length;
  // `war` events now cover declarations, campaign launches ("장군 …") and failed campaigns ("원정 실패 — …").
  // Balance assertions about war frequency count declarations only; campaign counts come from agentStats.
  const warEventKind = (e) => {
    if (e.type !== 'war') return null;
    if (e.title.startsWith('장군 ')) return 'campaign';
    if (e.title.startsWith('원정 실패 — ')) return 'failure';
    return 'declaration';
  };
  const counts = {
    found: count('found'), city: count('city'), era: count('era'), golden: count('golden'),
    war: sim.events.filter((e) => warEventKind(e) === 'declaration').length,
    warTotal: count('war'),
    campaignLaunches: sim.events.filter((e) => warEventKind(e) === 'campaign').length,
    campaignFailures: sim.events.filter((e) => warEventKind(e) === 'failure').length,
    conquest: count('conquest'), peace: count('peace'), collapse: count('collapse'),
    indep: count('independence'), disaster: count('disaster'), intervene: count('intervene'),
  };
  const alive = sim.getActiveCivs();
  const summary = sim.getSummary();
  const initialSurvivors = alive.filter((c) => c.bornYear === 0).length;
  const deadCivs = sim.civs.filter((c) => !c.alive);
  const rebirths = sim.civs.filter((c) => c.bornYear > 0).length;

  // ---------------- post-run derived metrics (after warm start, year > 100) ----------------
  const eventsAfter = sim.events.filter((e) => e.year > WARM_START_YEARS);
  const firstWarEv = eventsAfter.find((e) => warEventKind(e) === 'declaration');
  const firstWarYear = firstWarEv ? firstWarEv.year : null;
  const evYears = Array.from(new Set(eventsAfter.map((e) => e.year))).sort((a, b) => a - b);
  let maxEventGap = 0;
  let maxEventGapRange = null;
  let prevE = WARM_START_YEARS;
  for (const y of evYears) {
    const g = y - prevE - 1;
    if (g > maxEventGap) { maxEventGap = g; maxEventGapRange = [prevE + 1, y - 1]; }
    prevE = y;
  }
  if (sim.year - prevE > maxEventGap) { maxEventGap = sim.year - prevE; maxEventGapRange = [prevE + 1, sim.year]; }
  const newCivs = sim.civs.filter((c) => c.bornYear > WARM_START_YEARS);
  const birthYears = newCivs.map((c) => c.bornYear).sort((a, b) => a - b);
  let maxBirthGap = 0;
  let maxBirthGapRange = null;
  let prevB = WARM_START_YEARS;
  for (const b of birthYears) {
    if (b - prevB > maxBirthGap) { maxBirthGap = b - prevB; maxBirthGapRange = [prevB, b]; }
    prevB = b;
  }
  if (sim.year - prevB > maxBirthGap) { maxBirthGap = sim.year - prevB; maxBirthGapRange = [prevB, sim.year]; }
  const goldenByCiv = new Map();
  for (const e of sim.events) {
    if (e.type !== 'golden') continue;
    if (!goldenByCiv.has(e.civId)) goldenByCiv.set(e.civId, []);
    goldenByCiv.get(e.civId).push(e);
  }
  let maxGoldenPerCiv = 0;
  let maxGoldenSameText = 0;
  let goldenConsecutiveSame = 0;
  for (const list of goldenByCiv.values()) {
    if (list.length > maxGoldenPerCiv) maxGoldenPerCiv = list.length;
    const m = new Map();
    for (let i = 0; i < list.length; i += 1) {
      const k = `${list[i].title}||${list[i].text}`;
      m.set(k, (m.get(k) || 0) + 1);
      if (i > 0 && `${list[i - 1].title}||${list[i - 1].text}` === k) goldenConsecutiveSame += 1;
    }
    for (const v of m.values()) if (v > maxGoldenSameText) maxGoldenSameText = v;
  }
  const warByPair = new Map();
  for (const e of eventsAfter) {
    if (e.type !== 'war' || !e.involved || e.involved.length < 2) continue;
    const key = `${Math.min(e.involved[0], e.involved[1])}-${Math.max(e.involved[0], e.involved[1])}`;
    if (!warByPair.has(key)) warByPair.set(key, []);
    warByPair.get(key).push(e);
  }
  let maxWarPair = 0;
  let maxWarSameText = 0;
  for (const list of warByPair.values()) {
    if (list.length > maxWarPair) maxWarPair = list.length;
    const m = new Map();
    for (const e of list) {
      const k = `${e.title}||${e.text}`;
      m.set(k, (m.get(k) || 0) + 1);
    }
    for (const v of m.values()) if (v > maxWarSameText) maxWarSameText = v;
  }
  const suffixCount = sim.cities.filter((c) => /신시/.test(c.name)).length;
  const textNames = [...new Set([...sim.civs.map((c) => c.name), ...sim.cities.map((c) => c.name)])];
  const textIssues = checkEventText(sim.events, textNames);

  // ---------------- balance assertions ----------------
  let balanceErr = '';
  try {
    assert.equal(counts.intervene, 0, 'no interventions in pure run');
    assert.ok(counts.found >= INITIAL_CIVS + 2, `rebirth occurred (found ${counts.found})`);
    assert.ok(rebirths >= 2, `new civs born after year 0 (${rebirths})`);
    assert.ok(counts.collapse >= 2, `collapses occurred (${counts.collapse})`);
    assert.ok(counts.indep >= 2, `independence/splits occurred (${counts.indep})`);
    assert.ok(counts.collapse + counts.indep >= 6, `rise & fall churn (collapse+indep = ${counts.collapse + counts.indep})`);
    assert.ok(counts.war >= 25, `wars happened often enough (${counts.war})`);
    assert.ok(counts.war <= 160, `wars not too frequent in a 24-polity world (${counts.war} ≤ 160)`);
    assert.ok(counts.conquest >= 3, `conquests happened (${counts.conquest})`);
    assert.equal(sim.agentStats.citiesStormed, counts.conquest, 'every natural conquest was stormed by a real army');
    assert.equal(sim.agentStats.campaignsWon, counts.conquest, 'stormed cities match won campaigns');
    assert.ok(sim.agentStats.campaigns >= counts.conquest, `campaigns launched cover stormed cities (${sim.agentStats.campaigns} >= ${counts.conquest})`);
    assert.equal(counts.campaignLaunches, sim.agentStats.campaigns, 'each campaign launch emits exactly one war event');
    assert.equal(counts.campaignFailures, sim.agentStats.campaignsLost, 'each failed campaign emits exactly one war event');
    assert.ok(sim.agentStats.roadsCompleted >= 5, `roads were actually built (${sim.agentStats.roadsCompleted})`);
    assert.ok(sim.agentStats.buildingsCompleted >= 20, `buildings were actually built (${sim.agentStats.buildingsCompleted})`);
    assert.ok(sim.buildings.length >= 50, `standing buildings (${sim.buildings.length})`);
    assert.ok(sim.agentStats.caravanTrips >= 50, `merchant caravans completed trips (${sim.agentStats.caravanTrips})`);
    assert.ok(counts.peace >= 10, `wars ended in peace (${counts.peace})`);
    assert.ok(counts.era >= 10, `era advances (${counts.era})`);
    assert.ok(counts.golden >= 2, `golden ages (${counts.golden})`);
    assert.ok(counts.disaster >= 10, `disasters (${counts.disaster})`);
    assert.ok(counts.city >= 40, `cities founded (${counts.city})`);
    // No single-civ monopoly: population share, land share, and leadership turnover.
    assert.ok(maxPopShare < 0.35, `no pop monopoly (max top pop share ${(maxPopShare * 100).toFixed(0)}% ${maxPopShareCiv}@${maxPopShareYear})`);
    assert.ok(maxLandShare < 0.35, `no land monopoly (max top land share ${(maxLandShare * 100).toFixed(0)}% ${maxLandShareCiv}@${maxLandShareYear})`);
    // L-02 / L-03 observability targets adapted to persistent society: internal collapse now
    // replaces a polity in place at the cap, so the active count can stay at 12 for long stretches.
    // Require the cap not to be frozen (regime turnover at 12) and keep a bounded streak.
    assert.ok(max12Streak <= 750, `cap streak bounded (max consecutive years at ${MAX_ACTIVE_CIVS}: ${max12Streak} ${JSON.stringify(max12Range)})`);
    // Dev-S7: natural internal decline never collapses/splits/absorbs a polity in one year.
    assert.equal(nonConquestCollapseEvents, 0, `no natural nationwide internal collapse (${nonConquestCollapseEvents})`);
    assert.equal(absorbEvents, 0, `no natural neighbour absorption (${absorbEvents})`);
    assert.equal(naturalSplitEvents, 0, `no natural multi-successor split (${naturalSplitEvents})`);
    assert.equal(sim.ruins.length, 0, `collapses do not create ruins (${sim.ruins.length})`);
    assert.ok(maxBirthGap <= 400, `new-civ birth gap bounded (${maxBirthGap}y ${JSON.stringify(maxBirthGapRange)})`);
    assert.ok(maxEventGap <= 25, `event gap bounded (${maxEventGap}y ${JSON.stringify(maxEventGapRange)})`);
    assert.ok(firstWarYear !== null && firstWarYear >= 90 && firstWarYear <= 270, `first war in the early era (year ${firstWarYear})`);
    // L-05 / L-06: text variety, cooldown, city-name generator, chronicle text quality.
    assert.equal(goldenConsecutiveSame, 0, 'consecutive golden ages of one civ never repeat the same text');
    assert.ok(maxGoldenSameText <= 8, `golden text repetition limited (max ${maxGoldenSameText})`);
    assert.ok(maxWarSameText <= 3, `war declaration text repetition limited (max ${maxWarSameText})`);
    assert.ok(TUNING.GOLDEN_COOLDOWN >= 55, 'golden cooldown raised');
    assert.equal(suffixCount, 0, `no "신시" fallback city names (${suffixCount})`);
    assert.deepEqual(textIssues, [], `chronicle text clean: ${textIssues.join(' | ')}`);
    assert.ok(leadersPop.size >= 2 || leadersLand.size >= 2, `leadership changes over time (pop leaders ${leadersPop.size}, land leaders ${leadersLand.size})`);
    // Not a wasteland: civilization keeps thriving at the end.
    assert.ok(alive.length >= 4, `still alive civs at end (${alive.length})`);
    assert.ok(alive.length <= MAX_ACTIVE_CIVS);
    assert.ok(summary.totalPop >= 8000, `world population healthy (${summary.totalPop})`);
    assert.ok(summary.totalLand >= 800, `settled land healthy (${summary.totalLand})`);
    assert.ok(summary.totalCities >= 20, `cities alive (${summary.totalCities})`);
    assert.ok(summary.topEra >= 3, `era progress by ${sim.year} (topEra ${summary.topEra})`);
    // Dead civs: causes recorded; with gradual decline only conquest or citizen revolution can
    // end a polity naturally (never an internal nationwide collapse).
    for (const d of deadCivs) {
      assert.ok(d.diedYear !== null && d.diedYear >= d.bornYear, `${d.name} diedYear valid`);
      assert.ok(d.causeOfDeath, `${d.name} causeOfDeath`);
      assert.ok(
        d.causeOfDeath === '정복' || d.causeOfDeath === '시민 혁명',
        `${d.name} natural death cause is conquest or citizen revolution (${d.causeOfDeath})`,
      );
    }
    assert.ok(deadCivs.some((d) => d.causeOfDeath === '정복' || d.causeOfDeath === '시민 혁명') || counts.indep >= 3, 'polities fall by conquest/revolution or cities break away');
    // Rise & fall cycle: at least one original founder falls (conquest/revolution) or fractures /
    // loses cities through gradual breakaway — founders surviving as smaller rump states is valid.
    const founderIds = new Set(sim.history[0].civs.map((hc) => hc.id));
    const founderFractured = sim.events.some((e) => e.type === 'independence' && founderIds.has(e.civId));
    const founderFell = deadCivs.some((d) => founderIds.has(d.id));
    assert.ok(
      initialSurvivors <= 5 || founderFractured || founderFell,
      `at least one founder fell or fractured (survivors ${initialSurvivors}/6, fractured ${founderFractured}, fell ${founderFell})`,
    );
    // History years strictly increasing and civ ids in each snapshot are the alive ones at that time.
    for (let y = 1; y < sim.history.length; y += 1) {
      assert.equal(sim.history[y].year, y, 'history year sequence');
    }
  } catch (err) {
    balanceErr = err.message;
  }
  test(`seed ${seed}: balance & rise-and-fall quality`, () => {
    if (balanceErr) throw new Error(balanceErr);
  });

  const row = {
    seed, msWorld: tWorld1 - tWorld0, msWarm, msRun,
    warmCivs: sim.history[0].civs.length,
    active: alive.length, totalPop: summary.totalPop, totalLand: summary.totalLand, totalCities: summary.totalCities, topEra: summary.topEra,
    ...counts,
    minActive, maxActive, minActiveYear, maxActiveYear,
    maxPopShare, maxLandShare, survivors: initialSurvivors, totalCivs: sim.civs.length,
    historyLen: sim.history.length, events: sim.events.length,
    max12Streak, max12Range, capRegimeTurns, capEntries, capExits, absorbEvents, naturalSplitEvents, revolutionEvents, nonConquestCollapseEvents, maxBirthGap, maxBirthGapRange, maxEventGap, maxEventGapRange, firstWarYear,
    maxGoldenPerCiv, maxGoldenSameText, goldenConsecutiveSame, maxWarPair, maxWarSameText, suffixCount,
    textIssueCount: textIssues.length,
    campaigns: sim.agentStats.campaigns, campaignsWon: sim.agentStats.campaignsWon, campaignsLost: sim.agentStats.campaignsLost,
    citiesStormed: sim.agentStats.citiesStormed, rebellions: sim.agentStats.rebellions,
    buildings: sim.buildings.length, roads: sim.roads.length, cohorts: sim.cohorts.length,
    buildingsCompleted: sim.agentStats.buildingsCompleted, buildingsDamaged: sim.agentStats.buildingsDamaged,
    buildingsRepaired: sim.agentStats.buildingsRepaired, roadsCompleted: sim.agentStats.roadsCompleted,
    caravanTrips: sim.agentStats.caravanTrips, tradeTotal: alive.reduce((s, c) => s + (c.trade || 0), 0),
  };
  perfRows.push({ seed, msWorld: row.msWorld, msWarm, msRun });
  balanceRows.push(row);
}

/* ------------------------------------------------------------------ */
/* Section 3: determinism & options                                    */
/* ------------------------------------------------------------------ */

console.log('\n[3] Determinism & options');
test('same world + seed → identical evolution (300 years)', () => {
  const seed = 70417;
  const w1 = generateWorld(seed);
  const w2 = generateWorld(seed);
  const a = new Simulation(w1);
  const b = new Simulation(w2);
  a.tick(300);
  b.tick(300);
  assert.equal(a.year, b.year);
  assert.deepEqual(a.getSummary(), b.getSummary());
  assert.equal(a.events.length, b.events.length);
  for (let i = 0; i < a.events.length; i += 1) {
    assert.equal(a.events[i].id, b.events[i].id);
    assert.equal(a.events[i].year, b.events[i].year);
    assert.equal(a.events[i].type, b.events[i].type);
    assert.equal(a.events[i].title, b.events[i].title);
  }
  assert.deepEqual(Array.from(a.tileOwner), Array.from(b.tileOwner));
  assert.deepEqual(a.history[a.history.length - 1], b.history[b.history.length - 1]);
});
test('options.seed changes the simulation stream; options.warmStartYears=0 starts at year 0', () => {
  const world = generateWorld(70417);
  const zero = new Simulation(world, { warmStartYears: 0 });
  assert.equal(zero.year, 0);
  assert.equal(zero.history.length, 1);
  assert.equal(zero.history[0].year, 0);
  assert.equal(zero.getActiveCivs().length, INITIAL_CIVS);
  assert.equal(zero.providence, START_PROVIDENCE);
  checkState(zero, world, 'warmStartYears=0', true);
  const s42 = new Simulation(world, { seed: 42, warmStartYears: 40 });
  const s42b = new Simulation(world, { seed: 42, warmStartYears: 40 });
  const s43 = new Simulation(world, { seed: 43, warmStartYears: 40 });
  assert.equal(s42.year, 40);
  assert.equal(s42.history.length, 41);
  const sig = (s) => s.events.map((e) => `${e.year}:${e.type}:${e.title}`).join('|');
  assert.equal(sig(s42), sig(s42b), 'same options.seed is deterministic');
  assert.notEqual(sig(s42), sig(s43), 'different options.seed changes evolution');
});
test('tick(n) advances n years and increments version; tick(0) does nothing', () => {
  const world = generateWorld(70417);
  const sim = new Simulation(world);
  const y0 = sim.year;
  const v0 = sim.version;
  sim.tick(0);
  sim.tick(-3);
  assert.equal(sim.year, y0);
  assert.equal(sim.version, v0);
  sim.tick(5);
  assert.equal(sim.year, y0 + 5);
  assert.equal(sim.version, v0 + 5);
  assert.equal(sim.history.length, sim.year + 1);
});
test('tick (L-04): Infinity/NaN/strings/booleans are ignored; huge finite values are capped', () => {
  const world = generateWorld(70417);
  const sim = new Simulation(world);
  const yStart = sim.year;
  sim.tick(undefined); // default parameter → 1 year
  assert.equal(sim.year, yStart + 1, 'tick(undefined) uses default 1');
  const snap = { y: sim.year, v: sim.version, h: sim.history.length, e: sim.events.length, p: sim.providence };
  for (const bad of [Infinity, -Infinity, NaN, '2', 'abc', true, false, null, {}, [], [3], Symbol('x')]) {
    let threw = null;
    try {
      sim.tick(bad);
    } catch (err) {
      threw = err;
    }
    assert.equal(threw, null, `tick(${String(bad)}) must not throw`);
    assert.equal(sim.year, snap.y, `tick(${String(bad)}) year unchanged`);
    assert.equal(sim.version, snap.v, `tick(${String(bad)}) version unchanged`);
    assert.equal(sim.history.length, snap.h, `tick(${String(bad)}) history unchanged`);
    assert.equal(sim.events.length, snap.e, `tick(${String(bad)}) events unchanged`);
    assert.equal(sim.providence, snap.p, `tick(${String(bad)}) providence unchanged`);
  }
  // huge finite value: capped at TUNING.MAX_TICK_YEARS (verified without running 10k real ticks)
  const sim2 = new Simulation(world, { warmStartYears: 0 });
  let calls = 0;
  sim2._tickYear = () => { calls += 1; };
  sim2.tick(1e9);
  assert.equal(calls, TUNING.MAX_TICK_YEARS, `tick(1e9) capped at ${TUNING.MAX_TICK_YEARS} years`);
  assert.ok(TUNING.MAX_TICK_YEARS >= 5000, 'cap allows legitimate long runs (tick(5000))');
  calls = 0;
  sim2.tick(Number.MAX_SAFE_INTEGER);
  assert.equal(calls, TUNING.MAX_TICK_YEARS, 'tick(MAX_SAFE_INTEGER) capped');
  calls = 0;
  sim2.tick(2.9);
  assert.equal(calls, 2, 'tick(2.9) still floors to 2');
});
test('tick(5000) single call: 5,000-year endurance, generated city names & chronicle text (L-06)', () => {
  const seed = 70417;
  const world = generateWorld(seed);
  const sim = new Simulation(world);
  const t0 = performance.now();
  sim.tick(5000);
  const ms = performance.now() - t0;
  assert.equal(sim.year, 5100, 'year after tick(5000)');
  assert.equal(sim.history.length, 5101, 'history length');
  checkState(sim, world, 'tick(5000) final', true);
  const alive = sim.getActiveCivs();
  assert.ok(alive.length >= 3 && alive.length <= MAX_ACTIVE_CIVS, `active ${alive.length}`);
  const hp = sim.history[sim.year];
  const topShare = hp.civs.reduce((m, c) => Math.max(m, c.pop / Math.max(1, hp.totalPop)), 0);
  assert.ok(topShare < 0.5, `no monopoly over 5,000 years (top pop share ${(topShare * 100).toFixed(1)}%)`);
  // city names: globally unique, no "신시" fallback, 2~4 syllables, no collision with civ names.
  // With persistent society, cities are no longer destroyed en masse on collapse, so the living
  // city pool can stay below CITY_NAMES.length (104) even after 5,000 years. Validate any
  // generated names actually used, then stress the generator directly with the pool exhausted.
  const names = sim.cities.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, 'all city names globally unique');
  const suffixed = names.filter((n) => n.includes('신시'));
  assert.equal(suffixed.length, 0, `no "신시" fallback names (${suffixed.slice(0, 3).join(', ')})`);
  assert.ok(names.length >= 60, `living city pool healthy (${names.length})`);
  const generated = names.filter((n) => !CITY_NAMES.includes(n));
  for (const n of generated) {
    assert.ok(n.length >= 2 && n.length <= 4, `generated name length 2..4: ${n}`);
    assert.ok(!CIV_NAMES.includes(n), `generated name does not collide with a civ name: ${n}`);
  }
  const genSim = new Simulation(world, { warmStartYears: 0 });
  for (const n of CITY_NAMES) genSim._usedCityNames.add(n);
  const genNames = new Set();
  for (let i = 0; i < 200; i += 1) {
    const n = genSim._generateCityName();
    assert.ok(n, 'city-name generator returns a name when the config pool is exhausted');
    assert.ok(n.length >= 2 && n.length <= 4, `generated name length 2..4: ${n}`);
    assert.ok(!CIV_NAMES.includes(n), `generated name does not collide with a civ name: ${n}`);
    assert.ok(!n.includes('신시'), `generated name has no fallback suffix: ${n}`);
    assert.ok(!genNames.has(n), `generated name unique: ${n}`);
    genNames.add(n);
    genSim._usedCityNames.add(n);
  }
  // chronicle text audit over the whole 5,000-year run
  const textNames = [...new Set([...sim.civs.map((c) => c.name), ...names])];
  const issues = checkEventText(sim.events, textNames);
  assert.deepEqual(issues, [], `chronicle text clean over 5,000y: ${issues.join(' | ')}`);
  // golden ages of the same civ never repeat the same text back-to-back
  const goldenByCiv = new Map();
  for (const e of sim.events) {
    if (e.type !== 'golden') continue;
    if (!goldenByCiv.has(e.civId)) goldenByCiv.set(e.civId, []);
    goldenByCiv.get(e.civId).push(e);
  }
  for (const list of goldenByCiv.values()) {
    for (let i = 1; i < list.length; i += 1) {
      assert.notEqual(`${list[i - 1].title}||${list[i - 1].text}`, `${list[i].title}||${list[i].text}`, 'consecutive golden texts differ');
    }
  }
  console.log(`       tick(5000) seed ${seed}: ${(ms / 1000).toFixed(2)}s, active=${alive.length}, cities=${sim.cities.length}, generatedNamesUsed=${generated.length}, generatorStress=${genNames.size}, events=${sim.events.length}`);
});

/* ------------------------------------------------------------------ */
/* Section 4: interventions (섭리)                                     */
/* ------------------------------------------------------------------ */

console.log('\n[4] Providence interventions');

function findTile(predicate) {
  const world = findTile.world;
  const W = world.width;
  const H = world.height;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (predicate(x, y, y * W + x)) return { x, y };
    }
  }
  return null;
}
function nearestCityDist(sim, x, y) {
  let best = Infinity;
  for (const c of sim.cities) {
    if (!c.alive) continue;
    const d = Math.hypot(c.x - x, c.y - y);
    if (d < best) best = d;
  }
  return best;
}
function ownedTileOf(sim, civ) {
  for (const cid of civ.cityIds) {
    const c = sim.cities[cid];
    if (c && c.alive) return { x: c.x, y: c.y };
  }
  return null;
}
function seedToCap(sim, w) {
  let guard = 0;
  while (sim.getActiveCivs().length < MAX_ACTIVE_CIVS && guard < 60) {
    guard += 1;
    sim.providence = sim.maxProvidence;
    const site = findTile((x, y, i) => w.land[i] === 1 && sim.tileOwner[i] === -1 && w.suitability[i] >= 0.35 && nearestCityDist(sim, x, y) >= 5);
    if (!site) break;
    const r = sim.intervene('seed', site);
    assert.equal(r.ok, true, r.message);
  }
}

{
  const world = generateWorld(70417);
  findTile.world = world;
  const fresh = new Simulation(world);

  test('bless: valid target → cost deducted, stability/capacity up, event+effects, version++', () => {
    const sim = new Simulation(world);
    const civ = sim.getActiveCivs().find((c) => c.stability < 96) || sim.getActiveCivs()[0];
    const city = sim.getCity(civ.capitalCityId);
    const tile = { x: city.x, y: city.y };
    const prov0 = sim.providence;
    const ver0 = sim.version;
    const stab0 = civ.stability;
    const cap0 = city.capacity;
    const evCount0 = sim.events.length;
    const v = sim.getInterventionValidity('bless', tile);
    assert.equal(v.ok, true, `validity ok (${v.reason})`);
    const res = sim.intervene('bless', tile);
    assert.equal(res.ok, true, res.message);
    assert.equal(typeof res.message, 'string');
    assert.ok(res.message.length > 0);
    assert.equal(sim.providence, prov0 - INTERVENTIONS.bless.cost, 'cost deducted');
    assert.equal(sim.version, ver0 + 1, 'version incremented');
    assert.equal(civ.stability, Math.min(100, stab0 + 6), 'stability +6');
    assert.ok(city.capacity > cap0, 'city capacity boosted by blessing');
    assert.equal(sim.events.length, evCount0 + 1, 'intervene event recorded');
    assert.equal(res.event, sim.events[sim.events.length - 1]);
    assert.equal(res.event.type, 'intervene');
    assert.equal(res.event.civId, civ.id);
    assert.ok(res.event.title.includes('축복'));
    assert.equal(res.effects.type, 'bless');
    assert.equal(res.effects.x, tile.x);
    assert.equal(res.effects.y, tile.y);
    assert.equal(res.effects.civId, civ.id);
    // ~30 years later the capacity bonus is gone (building multipliers still apply)
    sim.tick(TUNING.BLESS_YEARS + 2);
    assert.ok(civ._blessUntil <= sim.year, 'blessing window expired');
    if (city.alive && sim.civs[city.ownerId] === civ) {
      const expected = calcExpectedCapacity(sim, city, civ);
      assert.ok(Math.abs(city.capacity - expected) <= 1, `blessing expired (${city.capacity} vs ${expected.toFixed(0)})`);
    }
  });

  test('bless overlap (L-07): re-casting extends the remaining blessing by +30 years', () => {
    const sim = new Simulation(world);
    const civ = sim.getActiveCivs()[0];
    const city = sim.getCity(civ.capitalCityId);
    const tile = { x: city.x, y: city.y };
    sim.providence = 100;
    const y0 = sim.year;
    const r1 = sim.intervene('bless', tile);
    assert.equal(r1.ok, true);
    assert.equal(civ._blessUntil, y0 + 30, 'single cast: Y + 30');
    const r2 = sim.intervene('bless', tile);
    assert.equal(r2.ok, true);
    assert.equal(civ._blessUntil, y0 + 60, 'second cast extends existing end by +30 (60 total)');
    assert.ok(r2.message.includes('연장'), `message mentions extension (${r2.message})`);
    // 10 years later, a third cast still extends from the existing end (not from "now")
    sim.tick(10);
    sim.providence = 100;
    const endBefore = civ._blessUntil;
    const r3 = sim.intervene('bless', tile);
    assert.equal(r3.ok, true);
    assert.equal(civ._blessUntil, endBefore + 30, 'third cast extends previous end');
    // observable: still boosted at year Y+55 (single cast would have expired at Y+30)
    sim.tick(45); // year Y+55
    assert.ok(civ._blessUntil > sim.year, 'still inside extended blessing at Y+55');
    if (city.alive && sim.civs[city.ownerId] === civ) {
      const boosted = calcExpectedCapacity(sim, city, civ);
      const withoutBless = calcExpectedCapacity(sim, city, civ, { ignoreBless: true });
      assert.ok(boosted > withoutBless, `blessing multiplier raises capacity (${boosted} > ${withoutBless})`);
      assert.ok(Math.abs(city.capacity - boosted) <= 1, `still blessed at Y+55 (${city.capacity} vs ${boosted})`);
    }
    sim.tick(36); // year Y+91 > Y+90
    assert.ok(civ._blessUntil <= sim.year, 'extended blessing expired after Y+90');
    if (city.alive && sim.civs[city.ownerId] === civ) {
      const normal = calcExpectedCapacity(sim, city, civ);
      assert.ok(Math.abs(city.capacity - normal) <= 1, `blessing expired after extended window (${city.capacity} vs ${normal})`);
    }
    checkState(sim, world, 'after bless overlap', true);
  });

  test('bless/reveal/peace: invalid on water/unowned tile, no cost, no version bump', () => {
    const sim = new Simulation(world);
    const water = findTile((x, y, i) => !world.land[i] && sim.tileOwner[i] === -1);
    assert.ok(water, 'found a water tile');
    for (const tool of ['bless', 'reveal', 'peace']) {
      const prov0 = sim.providence;
      const ver0 = sim.version;
      const ev0 = sim.events.length;
      const v = sim.getInterventionValidity(tool, water);
      assert.equal(v.ok, false, `${tool} invalid on water`);
      assert.ok(v.reason.length > 0, `${tool} has reason`);
      const res = sim.intervene(tool, water);
      assert.equal(res.ok, false);
      assert.equal(typeof res.message, 'string');
      assert.ok(res.message.length > 0);
      assert.equal(res.event, undefined);
      assert.equal(sim.providence, prov0, `${tool} failed: no cost`);
      assert.equal(sim.version, ver0, `${tool} failed: version unchanged`);
      assert.equal(sim.events.length, ev0, `${tool} failed: no event`);
    }
    // out of bounds / malformed targets
    for (const bad of [{ x: -1, y: 0 }, { x: WORLD_WIDTH, y: 5 }, { x: NaN, y: 3 }, null, {}]) {
      const v = sim.getInterventionValidity('bless', bad);
      assert.equal(v.ok, false, 'bad target invalid');
      assert.ok(v.reason.length > 0);
    }
    const unknown = sim.getInterventionValidity('nope', { x: 0, y: 0 });
    assert.equal(unknown.ok, false);
  });

  test('reveal: tech/culture/stability/golden age jump, era advance recorded naturally', () => {
    const sim = new Simulation(world);
    const civ = sim.getActiveCivs().sort((a, b) => b.tech - a.tech)[0];
    const city = sim.getCity(civ.capitalCityId);
    const tile = { x: city.x, y: city.y };
    const prov0 = sim.providence;
    const ver0 = sim.version;
    const tech0 = civ.tech;
    const culture0 = civ.culture;
    const stab0 = civ.stability;
    const era0 = civ.era;
    const wasGolden = civ.goldenAgeUntil > sim.year;
    const ev0 = sim.events.length;
    const res = sim.intervene('reveal', tile);
    assert.equal(res.ok, true, res.message);
    assert.equal(sim.providence, prov0 - INTERVENTIONS.reveal.cost);
    assert.equal(sim.version, ver0 + 1);
    assert.ok(civ.tech >= tech0 + 30, `tech jumped (${tech0.toFixed(1)} → ${civ.tech.toFixed(1)})`);
    assert.ok(civ.culture >= culture0 + 18 - 1e-9, 'culture +18');
    assert.ok(civ.stability >= Math.min(100, stab0) - 1e-9, 'stability not reduced');
    assert.ok(civ.goldenAgeUntil >= sim.year + 20, 'golden age for 20 years');
    assert.equal(civ.era, getEraForTech(civ.tech), 'era synced with tech');
    assert.ok(civ.era >= era0, 'era never regresses');
    const newEvents = sim.events.slice(ev0);
    assert.equal(newEvents[0], res.event);
    assert.equal(newEvents[0].type, 'intervene');
    if (!wasGolden) assert.ok(newEvents.some((e) => e.type === 'golden'), 'golden event recorded');
    if (civ.era > era0) {
      const eraEv = newEvents.find((e) => e.type === 'era');
      assert.ok(eraEv, 'era event recorded on era jump');
      assert.ok(eraEv.importance >= 2);
      assert.ok(eraEv.title.includes(ERAS[civ.era].name));
    }
    assert.equal(res.effects.type, 'reveal');
    checkState(sim, world, 'after reveal', true, false);
  });

  test('reveal overlap (L-07): re-casting extends the remaining golden age by +20 years (same policy as bless)', () => {
    // (a) already golden with 28 years left → +20 extension, no extra golden event
    const sim = new Simulation(world);
    const civ = sim.getActiveCivs()[0];
    const tile = ownedTileOf(sim, civ);
    sim.providence = 100;
    const existing = sim.year + 28;
    civ.goldenAgeUntil = existing;
    const ev0 = sim.events.length;
    const r1 = sim.intervene('reveal', tile);
    assert.equal(r1.ok, true, r1.message);
    assert.equal(civ.goldenAgeUntil, existing + 20, 'existing golden end extended by +20');
    const fresh1 = sim.events.slice(ev0);
    assert.equal(fresh1.some((e) => e.type === 'golden'), false, 'no new golden event when already golden');
    assert.ok(r1.message.includes('연장'), `message mentions extension (${r1.message})`);
    // (b) shorter remaining golden (5 years) → +20 on top of the remaining 5
    const sim2 = new Simulation(world);
    const civ2 = sim2.getActiveCivs()[0];
    sim2.providence = 100;
    civ2.goldenAgeUntil = sim2.year + 5;
    const r2 = sim2.intervene('reveal', ownedTileOf(sim2, civ2));
    assert.equal(r2.ok, true);
    assert.equal(civ2.goldenAgeUntil, sim2.year + 25, 'remaining 5 years + 20 = year + 25');
    // (c) expired golden age → behaves like a fresh cast (year + 20) and emits a golden event
    const sim3 = new Simulation(world);
    const civ3 = sim3.getActiveCivs()[0];
    sim3.providence = 100;
    civ3.goldenAgeUntil = sim3.year - 3;
    const ev3 = sim3.events.length;
    const r3 = sim3.intervene('reveal', ownedTileOf(sim3, civ3));
    assert.equal(r3.ok, true);
    assert.equal(civ3.goldenAgeUntil, sim3.year + 20, 'expired golden → year + 20');
    assert.ok(sim3.events.slice(ev3).some((e) => e.type === 'golden'), 'golden event emitted for expired golden');
    // (d) single-cast duration: active at Y..Y+19, expired at Y+20
    const sim4 = new Simulation(world);
    const civ4 = sim4.getActiveCivs()[0];
    sim4.providence = 100;
    const y0 = sim4.year;
    assert.equal(sim4.intervene('reveal', ownedTileOf(sim4, civ4)).ok, true);
    assert.equal(civ4.goldenAgeUntil, y0 + 20, 'single cast goldenAgeUntil = Y + 20');
    sim4.tick(19);
    assert.equal(civ4.goldenAgeUntil > sim4.year, true, 'golden active at Y+19');
    sim4.tick(1);
    assert.equal(civ4.goldenAgeUntil > sim4.year, false, 'golden expired at Y+20');
  });

  test('peace: rejects civ not at war; ends all wars of target civ with peace events', () => {
    const sim = new Simulation(world);
    // run until at least one war is active
    let guard = 0;
    while (sim.getWarPairs().length === 0 && guard < 600) { sim.tick(1); guard += 1; }
    const pairs = sim.getWarPairs();
    assert.ok(pairs.length > 0, 'found an ongoing war within 600 years');
    sim.providence = sim.maxProvidence;
    const war = pairs[0];
    const targetCiv = sim.civs[war.a];
    // a civ that is not at war at all → arbitration must be rejected
    const idleCiv = sim.getActiveCivs().find((c) => c.wars.length === 0);
    if (idleCiv) {
      const t = ownedTileOf(sim, idleCiv);
      const v = sim.getInterventionValidity('peace', t);
      assert.equal(v.ok, false, 'civ not at war → invalid');
      assert.ok(v.reason.includes('전쟁'), `reason mentions war (${v.reason})`);
      const prov0 = sim.providence;
      const ver0 = sim.version;
      const r = sim.intervene('peace', t);
      assert.equal(r.ok, false);
      assert.equal(sim.providence, prov0, 'no cost on invalid peace');
      assert.equal(sim.version, ver0);
    }
    const tile = ownedTileOf(sim, targetCiv);
    const warsBefore = sim.getWarsOf(targetCiv.id).length;
    assert.ok(warsBefore > 0, 'target civ is at war');
    const prov0 = sim.providence;
    const ver0 = sim.version;
    const ev0 = sim.events.length;
    const peaceEv0 = sim.events.filter((e) => e.type === 'peace').length;
    const v = sim.getInterventionValidity('peace', tile);
    assert.equal(v.ok, true, v.reason);
    const res = sim.intervene('peace', tile);
    assert.equal(res.ok, true, res.message);
    assert.equal(sim.providence, prov0 - INTERVENTIONS.peace.cost);
    assert.equal(sim.version, ver0 + 1);
    assert.equal(sim.getWarsOf(targetCiv.id).length, 0, 'all wars of target civ ended');
    assert.equal(targetCiv.wars.length, 0);
    for (const p of sim.getWarPairs()) assert.ok(p.a !== targetCiv.id && p.b !== targetCiv.id, 'no war pairs with target civ');
    const newEvents = sim.events.slice(ev0);
    assert.equal(newEvents[0], res.event);
    assert.equal(newEvents[0].type, 'intervene');
    assert.ok(sim.events.filter((e) => e.type === 'peace').length >= peaceEv0 + warsBefore, 'peace events emitted');
    assert.equal(res.effects.type, 'peace');
    // truce protects from immediate re-declaration by the old enemy
    const enemyId = war.a === targetCiv.id ? war.b : war.a;
    const key = targetCiv.id < enemyId ? targetCiv.id * 100000 + enemyId : enemyId * 100000 + targetCiv.id;
    assert.ok((sim._truce.get(key) || -1) >= sim.year + 25, 'truce after arbitration');
    checkState(sim, world, 'after peace', true, false);
  });

  test('peace (L-05): arbitrating a war in its declaration year never says "0년간"', () => {
    const sim = new Simulation(world);
    let declared = null;
    let guard = 0;
    while (!declared && guard < 700) {
      const ev0 = sim.events.length;
      sim.tick(1);
      guard += 1;
      declared = sim.events.slice(ev0).find((e) => e.type === 'war') || null;
    }
    assert.ok(declared, 'found a war declaration within 700 years');
    const attacker = sim.civs[declared.civId];
    assert.ok(attacker && attacker.alive);
    sim.providence = 100;
    const ev0 = sim.events.length;
    const res = sim.intervene('peace', { x: attacker.capitalX, y: attacker.capitalY });
    assert.equal(res.ok, true, res.message);
    const fresh = sim.events.slice(ev0);
    const peaceEvs = fresh.filter((e) => e.type === 'peace');
    assert.ok(peaceEvs.length >= 1, 'peace event emitted');
    for (const e of peaceEvs) {
      assert.equal(/(?:^|[^0-9])0년간/.test(e.text), false, `no "0년간" wording: ${e.text}`);
      assert.ok(e.text.includes('막 시작된'), `same-year peace uses natural wording: ${e.text}`);
      assert.ok(e.title.startsWith('평화 — '), 'peace title kept');
    }
    // a long war keeps the year-count wording
    const sim2 = new Simulation(world);
    let warEv = null;
    guard = 0;
    while (!warEv && guard < 700) {
      const e0 = sim2.events.length;
      sim2.tick(1);
      guard += 1;
      warEv = sim2.events.slice(e0).find((e) => e.type === 'war') || null;
    }
    assert.ok(warEv);
    sim2.tick(8); // war still running (min duration 13 years)
    const attacker2 = sim2.civs[warEv.civId];
    if (attacker2 && attacker2.alive && attacker2.wars.length > 0) {
      sim2.providence = 100;
      const e0 = sim2.events.length;
      const r2 = sim2.intervene('peace', { x: attacker2.capitalX, y: attacker2.capitalY });
      assert.equal(r2.ok, true, r2.message);
      const pe = sim2.events.slice(e0).find((e) => e.type === 'peace');
      assert.ok(pe && /\d+년간 이어진/.test(pe.text), `multi-year war keeps year count: ${pe && pe.text}`);
    }
  });

  test('calamity: valid target → pop -25~30%, stability -16, capacity down 10y, event; nearest city within 12', () => {
    const sim = new Simulation(world);
    // pick a city whose owner has enough stability to survive without collapsing
    const candidates = sim.cities.filter((c) => c.alive && sim.civs[c.ownerId].stability > 40 && c.pop > 100);
    assert.ok(candidates.length > 0);
    const city = candidates[0];
    const civ = sim.civs[city.ownerId];
    // make sure it does not collapse from the blow
    civ.stability = Math.max(civ.stability, 45);
    const pop0 = city.pop;
    const stab0 = civ.stability;
    const cap0 = city.capacity;
    const prov0 = sim.providence;
    const ver0 = sim.version;
    const ev0 = sim.events.length;
    const tile = { x: city.x, y: city.y };
    const v = sim.getInterventionValidity('calamity', tile);
    assert.equal(v.ok, true, v.reason);
    const res = sim.intervene('calamity', tile);
    assert.equal(res.ok, true, res.message);
    // if it collapsed, that is also valid, but with stability 45 it should not be deterministic
    assert.ok(civ.alive, 'civ with 45 stability survives one calamity');
    const ratio = city.pop / pop0;
    assert.ok(ratio >= 0.70 - 1e-9 && ratio <= 0.75 + 1e-9, `pop loss 25~30% (ratio ${ratio.toFixed(3)})`);
    assert.ok(Math.abs(civ.stability - (stab0 - 16)) < 1e-6, `stability -16 (${stab0} → ${civ.stability})`);
    assert.ok(city.capacity < cap0 * 0.75, `capacity reduced (~${(city.capacity / cap0).toFixed(2)}x)`);
    assert.equal(sim.providence, prov0 - INTERVENTIONS.calamity.cost);
    assert.equal(sim.version, ver0 + 1);
    assert.equal(sim.events.length, ev0 + 1);
    assert.equal(res.event, sim.events[ev0]);
    assert.equal(res.event.type, 'intervene');
    assert.equal(res.event.title, '재앙: 하늘에서 불이 떨어지다');
    assert.equal(res.event.cityId, city.id);
    assert.equal(res.event.civId, civ.id);
    assert.deepEqual(res.effects, { type: 'calamity', x: city.x, y: city.y, civId: civ.id, cityId: city.id, radius: 12 });
    // nearest city within 12 tiles of an arbitrary tile (ocean tile near a city) is also a valid target
    const near = findTile((x, y, i) => {
      if (world.land[i] || sim.tileOwner[i] !== -1) return false;
      const d = Math.hypot(x - city.x, y - city.y);
      return d > 1 && d <= 11;
    });
    if (near) {
      const v2 = sim.getInterventionValidity('calamity', near);
      assert.equal(v2.ok, true, `ocean tile within 12 of a city valid (${v2.reason})`);
      assert.ok(Number.isInteger(v2.cityId));
    }
    // invalid: a tile farther than 12 from every living city
    const far = findTile((x, y) => nearestCityDist(sim, x, y) > 13);
    assert.ok(far, 'found tile far from every city');
    const prov1 = sim.providence;
    const ver1 = sim.version;
    const v3 = sim.getInterventionValidity('calamity', far);
    assert.equal(v3.ok, false);
    assert.ok(v3.reason.includes('12'), `reason mentions radius 12 (${v3.reason})`);
    const r3 = sim.intervene('calamity', far);
    assert.equal(r3.ok, false);
    assert.equal(sim.providence, prov1);
    assert.equal(sim.version, ver1);
    // calamity capacity penalty expires after 10 years (building state still applies)
    sim.tick(TUNING.CALAMITY_YEARS + 1);
    assert.ok(city.calUntil <= sim.year, 'calamity window expired');
    if (civ.alive && city.alive && sim.civs[city.ownerId] === civ) {
      const expectedBase = calcExpectedCapacity(sim, city, civ);
      assert.ok(Math.abs(city.capacity - expectedBase) <= 1, `capacity reflects buildings after calamity window (${city.capacity} vs ${expectedBase.toFixed(0)})`);
    }
    checkState(sim, world, 'after calamity', true);
  });

  test('calamity on a fragile civilization enters crisis, spikes unrest and later peels one city gradually (no instant collapse)', () => {
    const sim = new Simulation(world);
    // White-box setup: build a fresh 3-city polity on free fertile land.
    const home = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.5 && nearestCityDist(sim, x, y) >= 6);
    assert.ok(home, 'setup: found free fertile land for a 3-city test polity');
    const { civ } = sim._createCiv({ x: home.x, y: home.y, tech: 20, initialPop: 200, initialTiles: 10 });
    civ.culture = 12;
    let extraTries = 0;
    while (civ.cityIds.length < 3 && extraTries < 20) {
      extraTries += 1;
      const site = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.45 && nearestCityDist(sim, x, y) >= 5);
      if (!site) break;
      const extra = sim._foundCity(civ, site.x, site.y, 120, {});
      for (let k = 0; k < 3; k += 1) sim._claimOne(civ, extra.id);
    }
    sim._recalcCiv(civ);
    sim._normalizeTerritories();
    sim._recalcCiv(civ);
    assert.equal(civ.cityCount, 3, 'setup: 3-city polity');
    civ.stability = 10; // after -16 this is deep in crisis, not an instant collapse
    const city = sim.getCity(civ.capitalCityId);
    const tile = { x: city.x, y: city.y };
    const ev0 = sim.events.length;
    const oldCities = civ.cityIds.slice();
    const oldLand = civ.land;
    const activeBefore = sim.getActiveCivs().length;
    const pop0 = city.pop;
    const cap0 = city.capacity;
    const unrest0 = city.unrest || 0;
    const damaged0 = sim.agentStats.buildingsDamaged;
    const res = sim.intervene('calamity', tile);
    assert.equal(res.ok, true, res.message);
    // No instant collapse, no successors, no absorption: just one intervene event.
    const newEvents = sim.events.slice(ev0);
    assert.deepEqual(newEvents.map((e) => e.type), ['intervene'], 'only one intervene event, no collapse/successors');
    assert.equal(civ.alive, true, 'fragile polity survives the calamity');
    assert.equal(civ.diedYear, null);
    assert.equal(civ.causeOfDeath, null);
    assert.equal(sim.getActiveCivs().length, activeBefore, 'active count unchanged');
    assert.deepEqual(civ.successorIds, [], 'no successor created');
    assert.deepEqual(civ.heirIds, [], 'no heir/absorption');
    // Crisis state and unrest spike replace the old collapse cascade.
    assert.equal(civ.stability, 0, 'stability -16 clamped to 0');
    assert.equal(civ.inCrisis, true, 'fragile polity enters crisis');
    assert.ok(civ.crisisYears >= 1 && civ.crisisYears === civ._crisisYears, 'crisisYears initialized');
    assert.equal(city.unrest, Math.min(100, unrest0 + TUNING.CALAMITY_UNREST_SPIKE), 'stricken city unrest spikes');
    assert.ok(city.unrestReasons.some((r) => r.includes('재앙')), 'unrest reason mentions calamity shock');
    assert.ok(res.message.includes(city.name) && res.message.includes(civ.name));
    assert.ok(res.message.includes('흔들리고'), `message expresses crisis/shake: ${res.message}`);
    assert.ok(!res.message.includes('무너졌'), 'message no longer says the polity collapsed');
    // Existing calamity effects preserved: pop loss 25~30%, capacity down, building damage, 10y scar.
    const ratio = city.pop / pop0;
    assert.ok(ratio >= 0.70 - 1e-9 && ratio <= 0.75 + 1e-9, `pop loss 25~30% (ratio ${ratio.toFixed(3)})`);
    assert.ok(city.capacity < cap0 * 0.75, 'capacity reduced while calamity-struck');
    assert.ok(city.calUntil > sim.year, 'calamity scar active for 10 years');
    assert.ok(sim.agentStats.buildingsDamaged > damaged0, 'one active building damaged/ruined');
    assert.equal(civ.cityCount, 3);
    assert.equal(civ.land, oldLand, 'territory remains with the polity');
    for (const cid of oldCities) assert.equal(sim.cities[cid].ownerId, civ.id, 'old cities remain owned by the same polity');
    checkState(sim, world, 'after crisis calamity', true, false);

    // Gradual aftermath: crisis-driven unrest produces a rebel cohort which peels off one city,
    // leaving the rest of the polity alive (no nationwide collapse, no grouping).
    let indepEv = null;
    let years = 0;
    let prevCityCount = civ.cityCount;
    while (!indepEv && years < 16 && civ.alive) {
      sim.tick(1);
      years += 1;
      indepEv = sim.events.slice(ev0).find((e) => e.type === 'independence' && e.civId === civ.id);
      if (!indepEv) assert.ok(civ.cityCount <= prevCityCount, 'city count never grows during crisis');
      prevCityCount = civ.cityCount;
    }
    assert.ok(indepEv, `gradual crisis rebellion occurred within 16y (years ${years})`);
    assert.equal(civ.alive, true, 'rump polity survives the breakaway');
    assert.ok(civ.cityCount >= 1 && civ.cityCount < 3, `rump keeps remaining cities (${civ.cityCount})`);
    const newIds = indepEv.involved.slice(1);
    assert.equal(newIds.length, 1, 'one new polity per breakaway');
    const nc = sim.civs[newIds[0]];
    assert.equal(nc.cityCount, 1, 'breakaway polity receives exactly one city');
    assert.equal(nc.cityIds[0], indepEv.cityId, 'event city is the breakaway city');
    assert.equal(nc.predecessorId, null, 'breakaway is not legacy succession');
    assert.equal(sim.events.some((e) => e.type === 'collapse' && e.civId === civ.id), false, 'no nationwide collapse event for parent');
    assert.ok(!sim.civs.some((c) => c.causeOfDeath === '대재앙'), 'no calamity death cause exists');
    checkState(sim, world, 'after gradual crisis breakaway', true);
  });

  test('natural gradual breakup: breakaway polities get exactly one city, parent survives, no nationwide collapse path runs', () => {
    const seed = 70417;
    const w = generateWorld(seed);
    const sim = new Simulation(w);
    let nonConquestCollapseCalls = 0;
    let absorbCalls = 0;
    const origCollapse = sim._collapseCiv.bind(sim);
    sim._collapseCiv = (civ, cause, killer, city) => {
      if (cause !== '정복') nonConquestCollapseCalls += 1;
      return origCollapse(civ, cause, killer, city);
    };
    const origAbsorb = sim._tryAbsorbCiv.bind(sim);
    sim._tryAbsorbCiv = (...args) => {
      absorbCalls += 1;
      return origAbsorb(...args);
    };
    let found = null;
    for (let y = 0; y < 1200 && !found; y += 1) {
      const snap = new Map();
      for (const c of sim.getActiveCivs()) {
        snap.set(c.id, {
          cityCount: c.cityCount,
          cityIds: c.cityIds.slice(),
          land: c.land,
          color: { ...c.color },
          colorName: c.colorName,
          capitalCityId: c.capitalCityId,
          successorIds: c.successorIds.slice(),
          predecessorId: c.predecessorId,
        });
      }
      const ev0 = sim.events.length;
      sim.tick(1);
      const newEvs = sim.events.slice(ev0);
      const indep = newEvs.filter((e) => e.type === 'independence');
      if (!indep.length) continue;
      // Keep continuity assertions simple: a year with exactly one breakaway and no conquest.
      if (indep.length !== 1 || newEvs.some((e) => e.type === 'conquest' || e.type === 'collapse')) continue;
      const ev = indep[0];
      const parent = sim.civs[ev.civId];
      const pre = snap.get(ev.civId);
      assert.ok(pre && pre.cityCount >= 2, 'multi-city parent existed before the breakaway');
      assert.ok(ev.title.startsWith('봉기 — '), `breakaway uses 봉기 title: ${ev.title}`);
      const newIds = ev.involved.slice(1);
      assert.equal(newIds.length, 1, 'exactly one new polity per breakaway');
      const nc = sim.civs[newIds[0]];
      found = { year: sim.year, parentName: parent.name, newName: nc.name, cityCount: parent.cityCount };
      // Parent survives with one fewer city; only the target city left.
      assert.equal(parent.alive, true, 'parent polity survives breakaway');
      assert.equal(parent.cityCount, pre.cityCount - 1, 'parent loses exactly one city');
      assert.equal(parent.cityIds.includes(ev.cityId), false, 'breakaway city left parent');
      assert.equal(pre.cityIds.includes(ev.cityId), true, 'event city belonged to parent before');
      assert.equal(nc.alive, true);
      assert.equal(nc.cityCount, 1, 'new polity holds exactly one city');
      assert.equal(nc.cityIds.length, 1);
      assert.equal(nc.cityIds[0], ev.cityId);
      assert.equal(nc.predecessorId, null, 'breakaway is not legacy succession');
      assert.deepEqual(nc.successorIds, []);
      assert.deepEqual(nc.heirIds, []);
      assert.equal(parent.successorIds.includes(nc.id), false, 'parent successorIds untouched by breakaway');
      assert.ok(LEADER_NAMES.includes(nc.founderLeader));
      assert.equal(ev.involved.length, 2);
      assert.equal(ev.involved[0], parent.id);
      assert.equal(ev.involved[1], nc.id);
      assert.ok(ev.text.includes('한 도시를 잃고'), `breakaway text conveys one city lost: ${ev.text}`);
      const city = sim.cities[ev.cityId];
      assert.equal(city.alive, true);
      assert.equal(city.ownerId, nc.id);
      assert.equal(city.lastOwnerId, parent.id);
      assert.equal(city.unrest, TUNING.REBEL_UNREST_AFTER);
      assert.equal(city.capturedYear, null);
      assert.equal(city.isCapital, true);
      assert.ok(city.tiles >= 1 && city.pop > 0);
      for (const b of sim.buildings) if (b.cityId === city.id) assert.equal(b.civId, nc.id, 'buildings follow the breakaway city');
      for (const r of sim.roads) {
        const a = sim.cities[r.fromCityId];
        const b = sim.cities[r.toCityId];
        assert.equal(a.ownerId, b.ownerId, 'no road crosses the new border');
        assert.equal(r.civId, a.ownerId);
      }
      const textNames = [...new Set([parent.name, nc.name, city.name, ...sim.cities.map((c) => c.name)])];
      assert.deepEqual(checkEventText([ev], textNames), [], 'breakaway text clean');
      // Remaining parent territory stays connected and consistent.
      checkState(sim, w, 'after natural breakaway', true);
    }
    assert.ok(found, 'found a natural city breakaway within 1200 years');
    assert.equal(nonConquestCollapseCalls, 0, 'natural ticks never call non-conquest _collapseCiv');
    assert.equal(absorbCalls, 0, 'natural ticks never call _tryAbsorbCiv');
    for (const c of sim.civs) {
      if (!c.alive) assert.ok(c.causeOfDeath === '정복' || c.causeOfDeath === '시민 혁명', `natural dead cause: ${c.causeOfDeath}`);
    }
    checkState(sim, w, 'after 1200y gradual check', true);
    console.log(`       natural breakaway @${found.year}: ${found.parentName} lost one city → ${found.newName} (parent cities ${found.cityCount})`);
  });

  test('conquest collapse regression: no successor, conqueror named, old cities already transferred', () => {
    const seed = 12345;
    const w = generateWorld(seed);
    const sim = new Simulation(w);
    let ev = null;
    for (let y = 0; y < 1200 && !ev; y += 1) {
      sim.tick(1);
      ev = sim.events.find((e) => e.year === sim.year && e.type === 'collapse' && sim.civs[e.civId].causeOfDeath === '정복');
    }
    assert.ok(ev, 'found a conquest collapse within 1200 years');
    const old = sim.civs[ev.civId];
    assert.equal(old.alive, false);
    assert.equal(old.causeOfDeath, '정복');
    assert.equal(old.cityIds.length, 0);
    assert.equal(old.cityCount, 0);
    assert.equal(old.pop, 0);
    assert.equal(old.land, 0);
    assert.equal(old.power, 0);
    assert.equal(old.capitalCityId, -1);
    assert.deepEqual(old.wars, []);
    assert.deepEqual(old.successorIds, [], 'conquest has no successor');
    assert.deepEqual(old.heirIds, [], 'conquest has no heirs');
    assert.equal(ev.successorIds, undefined, 'conquest collapse event has no successorIds');
    assert.deepEqual(ev.heirIds, [], 'conquest collapse event has empty heirIds');
    assert.equal(ev.involved.length, 2, 'involved = old civ + conqueror');
    assert.equal(ev.involved[0], old.id);
    const killer = sim.civs[ev.involved[1]];
    assert.equal(killer.alive, true);
    assert.ok(ev.title.startsWith('멸망 — ') && ev.title.includes(old.name) && ev.title.includes(killer.name), `conquest title names conqueror: ${ev.title}`);
    assert.ok(ev.text.includes(killer.name), 'conquest text names conqueror');
    assert.ok(ev.text.includes(old.name));
    assert.equal(sim.civs.some((c) => c.predecessorId === old.id), false, 'no successor civ was created');
    for (let i = 0; i < sim.tileOwner.length; i += 1) assert.notEqual(sim.tileOwner[i], old.id, 'conquered civ owns no tiles');
    checkState(sim, w, 'after conquest collapse', true);
  });

  test('rebellion regression: arriving rebel cohort founds a new polity (leader, ratios, truce, cities, no legacy link)', () => {
    const seed = 70417;
    const w = generateWorld(seed);
    const sim = new Simulation(w);
    let ev = null;
    let parentBefore = null;
    let rebelsBefore = sim.agentStats.rebellions;
    let rebStatAtEvent = 0;
    for (let y = 0; y < 1200 && !ev; y += 1) {
      const snap = new Map(sim.getActiveCivs().map((c) => [c.id, {
        cityIds: c.cityIds.slice(),
        successorIds: c.successorIds.slice(),
        predecessorId: c.predecessorId,
      }]));
      const rb = sim.agentStats.rebellions;
      sim.tick(1);
      ev = sim.events.find((e) => e.year === sim.year && e.type === 'independence');
      if (ev) {
        parentBefore = snap.get(ev.civId);
        rebStatAtEvent = sim.agentStats.rebellions - rb;
      }
    }
    assert.ok(ev, 'found an independence (rebellion) event within 1200 years');
    assert.ok(parentBefore, 'parent existed before uprising');
    assert.ok(rebStatAtEvent >= 1, 'agentStats.rebellions incremented for the uprising(s) this year');
    assert.ok(sim.agentStats.rebellions > rebelsBefore);
    assert.ok(ev.title.startsWith('봉기 — '), `rebellion event uses 봉기 title: ${ev.title}`);
    const parent = sim.civs[ev.civId];
    assert.equal(parent.alive, true, 'parent survives a breakaway');
    assert.ok(parent.cityCount >= 1, 'parent keeps its remaining cities');
    const newIds = ev.involved.slice(1);
    assert.equal(newIds.length, 1, 'one new polity per rebel cohort arrival');
    assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, sim.getActiveCivs().length, 'active colors unique after split');
    for (const nid of newIds) {
      const nc = sim.civs[nid];
      assert.equal(nc.alive, true);
      assert.equal(nc.bornYear, sim.year);
      assert.equal(nc.predecessorId, null, 'rebellion is not legacy succession');
      assert.deepEqual(nc.successorIds, []);
      assert.deepEqual(nc.heirIds, [], 'rebel polity starts with empty heirIds');
      assert.equal(parent.successorIds.includes(nid), false, 'parent.successorIds untouched by rebellion');
      assert.notEqual(nc.colorName, parent.colorName, 'breakaway picks a fresh color');
      assert.ok(LEADER_NAMES.includes(nc.founderLeader), `founderLeader from LEADER_NAMES (${nc.founderLeader})`);
      assert.ok(nc.trade >= 0 && Number.isFinite(nc.trade), 'new civ has a trade counter');
      assert.ok(ev.title.includes(nc.founderLeader), 'event title names the rebel leader');
      assert.ok(ev.title.includes(nc.name), 'event title names the new polity');
      assert.ok(ev.text.includes('시민군'), 'event text describes the rebel militia');
      assert.equal(nc.cityCount, 1, 'new polity holds exactly one breakaway city');
      assert.ok(parentBefore.cityIds.includes(ev.cityId), 'the rebel target city belonged to the parent before the uprising');
      assert.equal(parent.cityIds.includes(ev.cityId), false, 'the rebel target city left the parent');
      for (const cid of nc.cityIds) {
        const c = sim.cities[cid];
        assert.equal(c.alive, true);
        assert.equal(c.ownerId, nc.id);
        assert.equal(c.lastOwnerId, parent.id);
        assert.equal(parent.cityIds.includes(cid), false);
        assert.equal(c.capturedYear, null, 'rebellion city is not marked as conquered territory');
        assert.equal(c.unrest, TUNING.REBEL_UNREST_AFTER, 'rebellion city unrest eased to 25');
        assert.ok(sim.buildings.filter((b) => b.cityId === c.id).every((b) => b.civId === nc.id), 'buildings follow the city');
      }
      assert.ok(nc.cityIds.includes(ev.cityId), 'event target city belongs to the new polity');
      const techRatio = nc.tech / parent.tech;
      assert.ok(techRatio >= TUNING.REBEL_TECH_MIN - 1e-9 && techRatio <= TUNING.REBEL_TECH_MAX + 1e-9, `rebellion tech ratio 0.68..0.80 (${techRatio.toFixed(3)})`);
      const cultureRatio = nc.culture / parent.culture;
      assert.ok(cultureRatio >= TUNING.REBEL_CULTURE_MIN - 1e-9 && cultureRatio <= TUNING.REBEL_CULTURE_MAX + 1e-9, `rebellion culture ratio 0.35..0.45 (${cultureRatio.toFixed(3)})`);
      assert.ok(nc.stability >= TUNING.REBEL_STAB_MIN - 1e-9 && nc.stability <= TUNING.REBEL_STAB_MAX + 1e-9, `rebellion stability 54..64 (${nc.stability})`);
      const grace = nc._graceUntil - sim.year;
      assert.ok(grace >= TUNING.REBEL_GRACE_MIN - 1e-9 && grace <= TUNING.REBEL_GRACE_MAX + 1e-9, `rebellion grace 15..22 (${grace})`);
      const key = sim._pkey(parent.id, nc.id);
      const truceUntil = sim._truce.get(key);
      assert.ok(truceUntil >= sim.year + TUNING.REBEL_TRUCE_MIN && truceUntil <= sim.year + TUNING.REBEL_TRUCE_MIN + TUNING.REBEL_TRUCE_RANGE, `parent/new polity truce 25..35y (${truceUntil - sim.year})`);
      assert.equal(sim._getRelation(parent.id, nc.id), TUNING.REBEL_RELATION, 'parent/new polity relation -18');
      assert.ok(parent.cityCount >= 1, 'parent retains at least one city');
      assert.ok(parent.capitalCityId >= 0 && sim.cities[parent.capitalCityId].alive && sim.cities[parent.capitalCityId].ownerId === parent.id, 'parent capital valid after losing cities');
    }
    assert.deepEqual(parent.successorIds, parentBefore.successorIds, 'parent successorIds unchanged');
    assert.equal(parent.predecessorId, parentBefore.predecessorId);
    assert.ok(sim.events.filter((e) => e.type === 'independence').every((e) => e.title.startsWith('봉기 — ')), 'natural independences are all rebellions, never legacy random 분열');
    checkState(sim, w, 'after independence', true);
  });

  test('_createSuccessorCiv options: color override, ratios, stabilityBase, graceYears, popFactor clamp, legacy links', () => {
    const sim = new Simulation(world);
    const parent = sim.getActiveCivs().slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    assert.ok(parent.cityCount >= 2, 'setup: parent has a non-capital city');
    const target = sim.cities[parent.cityIds.find((id) => id !== parent.capitalCityId)];
    assert.ok(target);
    const prePop = target.pop;
    const pal = CIV_PALETTE.find((p) => !sim.getActiveCivs().some((c) => c.colorName === p.name));
    assert.ok(pal, 'unused palette color available');
    const activeBefore = sim.getActiveCivs().length;
    const parentCityCountBefore = parent.cityCount;
    const nc = sim._createSuccessorCiv(parent, [target], {
      color: { main: pal.main, bright: pal.bright, dark: pal.dark, name: pal.name },
      legacy: true,
      techRatio: 0.5,
      cultureRatio: 0.25,
      stabilityBase: 60,
      graceYears: 20,
      popFactor: 0.5,
    });
    assert.equal(nc.id, sim.civs.length - 1);
    assert.equal(nc.colorName, pal.name);
    assert.deepEqual(nc.color, { main: pal.main, bright: pal.bright, dark: pal.dark });
    assert.equal(nc.predecessorId, parent.id);
    assert.deepEqual(nc.successorIds, []);
    assert.deepEqual(nc.heirIds, [], 'successor starts with empty heirIds');
    assert.ok(parent.successorIds.includes(nc.id), 'parent records legacy successor');
    assert.equal(nc.bornYear, sim.year);
    assert.ok(Math.abs(nc.tech - Math.max(1, parent.tech * 0.5)) < 1e-9);
    assert.ok(Math.abs(nc.culture - parent.culture * 0.25) < 1e-9);
    assert.ok(nc.stability >= 60 - 1e-9 && nc.stability <= 70 + 1e-9, `stabilityBase 60..70 (${nc.stability})`);
    assert.equal(nc._graceUntil, sim.year + 20);
    assert.equal(nc.era, getEraForTech(nc.tech));
    // city transfer + popFactor + capacity clamp
    assert.equal(target.ownerId, nc.id);
    assert.equal(target.lastOwnerId, parent.id);
    assert.equal(parent.cityIds.includes(target.id), false);
    assert.equal(parent.cityIds.length, parentCityCountBefore - 1);
    assert.equal(nc.cityIds.includes(target.id), true);
    assert.equal(nc.capitalCityId, target.id);
    assert.equal(nc.capitalX, target.x);
    assert.equal(nc.capitalY, target.y);
    const expectedPop = Math.max(1, prePop * 0.5);
    assert.ok(target.pop > 0);
    assert.ok(target.pop <= target.capacity + 1e-9, 'pop clamped to capacity');
    assert.ok(Math.abs(target.pop - Math.min(expectedPop, target.capacity)) < 1e-6, `popFactor applied then clamped (${target.pop} vs ${Math.min(expectedPop, target.capacity)})`);
    assert.equal(target.isCapital, true);
    for (let i = 0; i < sim.tileOwner.length; i += 1) {
      if (sim.cityTile[i] === target.id) assert.equal(sim.tileOwner[i], nc.id, 'tile transferred to new owner');
    }
    sim._recalcCiv(parent);
    assert.equal(parent.cityCount, parentCityCountBefore - 1);
    assert.equal(sim.getActiveCivs().length, activeBefore + 1);
    checkState(sim, world, 'after _createSuccessorCiv options', true, false);
  });

  test('gradual breakup never groups nearby cities or splits into k=2/3: 4-city polity loses one city per uprising', () => {
    const sim = new Simulation(world);
    const civ = sim.getActiveCivs().slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    let guard = 0;
    while (civ.cityCount < 4 && guard < 20) {
      guard += 1;
      const site = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.5 && nearestCityDist(sim, x, y) >= 5);
      assert.ok(site, 'found free fertile site for extra test city');
      sim._foundCity(civ, site.x, site.y, 300, {});
      sim._recalcCiv(civ);
    }
    sim._recalcCiv(civ);
    assert.ok(civ.cityCount >= 4, `setup: civ has 4+ cities (${civ.cityCount})`);
    const activeBefore = sim.getActiveCivs().length;
    assert.ok(activeBefore < MAX_ACTIVE_CIVS, 'setup: a slot exists for a breakaway');
    const citiesBefore = civ.cityIds.slice();
    const cityCountBefore = civ.cityCount;
    const capId = civ.capitalCityId;
    const targetId = citiesBefore.find((cid) => cid !== capId);
    assert.ok(targetId !== undefined);
    const target = sim.cities[targetId];
    const near = citiesBefore.filter((cid) => cid !== targetId).map((cid) => sim.cities[cid])
      .sort((a, b) => Math.hypot(a.x - target.x, a.y - target.y) - Math.hypot(b.x - target.x, b.y - target.y))[0];
    for (const cid of civ.cityIds) sim.cities[cid].unrest = 0;
    target.unrest = 90;
    if (near) near.unrest = 85; // even a very high-unrest nearby city must not be grouped
    const ev0 = sim.events.length;
    const collapseCalls0 = sim.agentStats.revolutions;
    sim._tickRebellions();
    const rebel = sim.cohorts.find((c) => c.kind === 'rebel' && c.civId === civ.id);
    assert.ok(rebel, 'rebel cohort spawned for the target city');
    assert.equal(rebel.targetCityId, target.id);
    // March arrives and the revolt resolves.
    let march = 0;
    while (rebel.state === 'travel' && march < 12) {
      sim._tickCohorts();
      march += 1;
    }
    assert.equal(rebel.state, 'working');
    sim._tickRebellions();
    const newEvs = sim.events.slice(ev0);
    assert.equal(newEvs.length, 1, 'exactly one independence event');
    const ev = newEvs[0];
    assert.equal(ev.type, 'independence');
    assert.equal(sim.civs.filter((c) => !c.alive && c.causeOfDeath === '시민 혁명').length, 0);
    assert.equal(civ.alive, true, 'parent remains alive');
    assert.equal(civ.cityCount, cityCountBefore - 1, 'parent loses exactly one city');
    assert.equal(civ.cityIds.includes(target.id), false);
    if (near) assert.ok(civ.cityIds.includes(near.id), 'nearby high-unrest city stays in the parent');
    const nc = sim.civs[ev.involved[1]];
    assert.equal(nc.cityCount, 1, 'new polity holds one city, not a multi-city group');
    assert.deepEqual(nc.cityIds, [target.id]);
    assert.equal(sim.civs.some((c) => c.predecessorId === civ.id && c.id !== nc.id), false, 'no extra successor civs');
    assert.ok(MAX_ACTIVE_CIVS - activeBefore >= 1);
    assert.equal(sim.getActiveCivs().length, activeBefore + 1, 'active count grows by one');
    assert.equal(sim.agentStats.revolutions, collapseCalls0, 'normal breakaway is not a regime revolution');
    checkState(sim, world, 'after 4-city single breakaway', true, false);
  });

  test('calamity (L-01): owned tile never falls back to another civ\'s city; owner\'s own city wins', () => {
    const sim = new Simulation(world);
    let cross = null; // owned by A, no A city within 12, but another civ's city within 12
    let ownerPriority = null; // owned by A, A city within 12, but another civ's city is closer
    const nearestOwnCity = (ow, x, y) => {
      let best = null;
      let bestD = Infinity;
      for (const cid of ow.cityIds) {
        const c = sim.cities[cid];
        if (!c || !c.alive || c.ownerId !== ow.id) continue;
        const d = Math.hypot(c.x - x, c.y - y);
        if (d < bestD) { bestD = d; best = c; }
      }
      return { city: best, dist: bestD };
    };
    const nearestForeignCity = (civ, x, y) => {
      let best = null;
      let bestD = Infinity;
      for (const c of sim.cities) {
        if (!c.alive || c.ownerId === civ.id) continue;
        const d = Math.hypot(c.x - x, c.y - y);
        if (d < bestD) { bestD = d; best = c; }
      }
      return { city: best, dist: bestD };
    };
    // New connected city territory is compact/bounded, so the old natural "tile >12 away" case
    // may no longer arise. Keep the L-01 intervention contract test by synthesizing the legacy
    // owned tile state only when the natural search finds none.
    for (let y = 0; y < world.height && !(cross && ownerPriority); y += 1) {
      for (let x = 0; x < world.width; x += 1) {
        const idx = y * world.width + x;
        const o = sim.tileOwner[idx];
        if (o < 0) continue;
        const ow = sim.civs[o];
        const own = nearestOwnCity(ow, x, y);
        const other = nearestForeignCity(ow, x, y);
        if (!cross && own.dist > 12 + 1e-9 && other.city && other.dist <= 12) {
          cross = { x, y, owner: ow, ownCity: own.city, otherCity: other.city, dOwn: own.dist, dOther: other.dist };
        }
        if (!ownerPriority && own.city && own.dist <= 12 && other.city && other.dist < own.dist - 0.5) {
          ownerPriority = { x, y, owner: ow, ownCity: own.city, otherCity: other.city, dOwn: own.dist, dOther: other.dist };
        }
        if (cross && ownerPriority) break;
      }
    }
    const synthesize = (wantCross) => {
      for (const ow of sim.getActiveCivs()) {
        for (const other of sim.getActiveCivs()) {
          if (other.id === ow.id) continue;
          for (const ocid of other.cityIds) {
            const ocity = sim.cities[ocid];
            if (!ocity || !ocity.alive || ocity.ownerId !== other.id) continue;
            for (let dy = -12; dy <= 12; dy += 1) {
              for (let dx = -12; dx <= 12; dx += 1) {
                if (dx * dx + dy * dy > 144) continue;
                const x = ocity.x + dx;
                const y = ocity.y + dy;
                if (x < 0 || y < 0 || x >= world.width || y >= world.height) continue;
                const idx = y * world.width + x;
                if (!world.land[idx] || sim.tileOwner[idx] !== -1) continue;
                if (sim._cityCenterTiles.has(idx)) continue;
                const own = nearestOwnCity(ow, x, y);
                if (!own.city) continue;
                const dOther = Math.hypot(ocity.x - x, ocity.y - y);
                if (wantCross) {
                  if (own.dist > 12 + 1e-9 && dOther <= 12) {
                    sim.tileOwner[idx] = ow.id;
                    sim.cityTile[idx] = own.city.id;
                    return { x, y, owner: ow, ownCity: own.city, otherCity: ocity, dOwn: own.dist, dOther };
                  }
                } else if (own.dist <= 12 && dOther < own.dist - 0.5) {
                  sim.tileOwner[idx] = ow.id;
                  sim.cityTile[idx] = own.city.id;
                  return { x, y, owner: ow, ownCity: own.city, otherCity: ocity, dOwn: own.dist, dOther };
                }
              }
            }
          }
        }
      }
      return null;
    };
    if (!ownerPriority) ownerPriority = synthesize(false);
    if (!cross) cross = synthesize(true);
    assert.ok(cross, 'prepared an owned tile beyond 12 of its owner\'s cities but within 12 of another civ\'s city');
    assert.ok(ownerPriority, 'prepared an owned tile where another civ\'s city is closer than the owner\'s');
    // (1) cross-territory tile: rejected, never silently redirected to the other civ's city
    const v = sim.getInterventionValidity('calamity', { x: cross.x, y: cross.y });
    assert.equal(v.ok, false, `cross-territory tile must be invalid (got ${JSON.stringify(v)})`);
    assert.ok(v.reason.includes('12'), `reason mentions radius 12 (${v.reason})`);
    assert.ok(v.reason.includes(cross.owner.name), `reason names the tile owner (${v.reason})`);
    sim.providence = 100;
    const prov0 = sim.providence;
    const ver0 = sim.version;
    const otherBefore = cross.otherCity.pop;
    const r = sim.intervene('calamity', { x: cross.x, y: cross.y });
    assert.equal(r.ok, false, 'intervene rejected for cross-territory tile');
    assert.equal(sim.providence, prov0, 'no cost on rejected cross-territory calamity');
    assert.equal(sim.version, ver0, 'no version bump');
    assert.equal(cross.otherCity.pop, otherBefore, 'other civ\'s city untouched');
    // (2) owner priority: the owner's own city within 12 wins even if a foreign city is closer
    const v2 = sim.getInterventionValidity('calamity', { x: ownerPriority.x, y: ownerPriority.y });
    assert.equal(v2.ok, true, v2.reason);
    assert.equal(v2.civId, ownerPriority.owner.id, 'targets the tile owner\'s civilization');
    assert.equal(v2.cityId, ownerPriority.ownCity.id, 'targets the owner\'s nearest city, not the closer foreign city');
    // (3) unowned tile: nearest living city of any civ within 12 is allowed
    const unownedNear = findTile((x, y, i) => sim.tileOwner[i] === -1 && nearestCityDist(sim, x, y) <= 12);
    assert.ok(unownedNear, 'found an unowned tile within 12 of a city');
    const v3 = sim.getInterventionValidity('calamity', unownedNear);
    assert.equal(v3.ok, true, `unowned tile within 12 valid (${v3.reason})`);
    // (4) unowned tile far from every city: invalid
    const far = findTile((x, y) => nearestCityDist(sim, x, y) > 13);
    assert.ok(far);
    const v4 = sim.getInterventionValidity('calamity', far);
    assert.equal(v4.ok, false);
    assert.ok(v4.reason.includes('12'));
  });

  test('seed: valid empty fertile tile → new civ & city; invalid targets rejected without cost', () => {
    const sim = new Simulation(world);
    const valid = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.35 && nearestCityDist(sim, x, y) >= 5);
    assert.ok(valid, 'found a valid seed tile');
    const active0 = sim.getActiveCivs().length;
    const prov0 = sim.providence;
    const ver0 = sim.version;
    const civCount0 = sim.civs.length;
    const cityCount0 = sim.cities.length;
    const ev0 = sim.events.length;
    const v = sim.getInterventionValidity('seed', valid);
    assert.equal(v.ok, true, v.reason);
    const res = sim.intervene('seed', valid);
    assert.equal(res.ok, true, res.message);
    assert.equal(sim.providence, prov0 - INTERVENTIONS.seed.cost);
    assert.equal(sim.version, ver0 + 1);
    assert.equal(sim.civs.length, civCount0 + 1, 'new civ appended');
    const nc = sim.civs[civCount0];
    assert.equal(nc.id, civCount0);
    assert.equal(nc.alive, true);
    assert.equal(nc.bornYear, sim.year);
    assert.deepEqual(nc.heirIds, [], 'seeded civ starts with empty heirIds');
    assert.deepEqual(nc.successorIds, []);
    assert.equal(sim.cities.length, cityCount0 + 1);
    const city = sim.cities[cityCount0];
    assert.equal(city.x, valid.x);
    assert.equal(city.y, valid.y);
    assert.equal(sim.tileOwner[valid.y * WORLD_WIDTH + valid.x], nc.id, 'tile owned by new civ');
    assert.equal(sim.getActiveCivs().length, active0 + 1);
    assert.ok(nc.land >= 8, `new civ holds initial territory (${nc.land})`);
    assert.equal(nc.colorName, nc.colorName);
    assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, active0 + 1, 'colors unique among active');
    const newEvents = sim.events.slice(ev0);
    assert.equal(newEvents[0], res.event);
    assert.equal(newEvents[0].type, 'intervene');
    assert.ok(newEvents[0].title.includes('씨앗'));
    assert.ok(newEvents.some((e) => e.type === 'found' && e.civId === nc.id), 'found event for new civ');
    assert.equal(res.event.civId, nc.id);
    assert.equal(res.effects.type, 'seed');
    assert.equal(res.effects.civId, nc.id);
    assert.equal(res.effects.cityId, city.id);

    // invalid targets
    const water = findTile((x, y, i) => world.land[i] === 0);
    const owned = { x: sim.getActiveCivs()[0].capitalX, y: sim.getActiveCivs()[0].capitalY };
    const barren = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] < 0.3 && nearestCityDist(sim, x, y) >= 5);
    const tooClose = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.35 && nearestCityDist(sim, x, y) < 4.5);
    const cases = [
      ['water', water, '바다'],
      ['owned', owned, '이미'],
      ['barren', barren, '척박'],
      ['tooClose', tooClose, '가깝'],
    ];
    for (const [name, t, keyword] of cases) {
      assert.ok(t, `found ${name} target`);
      const p0 = sim.providence;
      const vv = sim.getInterventionValidity('seed', t);
      assert.equal(vv.ok, false, `${name} invalid`);
      assert.ok(vv.reason.includes(keyword), `${name} reason includes "${keyword}" (${vv.reason})`);
      const rr = sim.intervene('seed', t);
      assert.equal(rr.ok, false);
      assert.equal(sim.providence, p0, `${name}: no cost`);
    }
    // the same tile is now owned → no longer valid
    const again = sim.getInterventionValidity('seed', valid);
    assert.equal(again.ok, false, 'seeded tile is now owned');
    assert.ok(again.reason.includes('이미'), 'owned reason');
  });

  test('seed (L-08): strict suitability boundary — 0.35 allowed, anything below rejected (no 1e-6 tolerance)', () => {
    // (a) exact double boundary using a Float64 suitability copy of the world
    const world64 = { ...world, suitability: Float64Array.from(world.suitability) };
    const sim = new Simulation(world64);
    sim.providence = 100;
    const site = findTile((x, y, i) => world64.land[i] === 1 && sim.tileOwner[i] === -1 && nearestCityDist(sim, x, y) >= 5);
    assert.ok(site, 'found unowned land tile far from cities');
    const idx = site.y * world64.width + site.x;
    const orig = world64.suitability[idx];
    try {
      world64.suitability[idx] = 0.35;
      assert.equal(sim.getInterventionValidity('seed', site).ok, true, 'exactly 0.35 is valid');
      world64.suitability[idx] = 0.35 - 1e-9;
      const vBelow = sim.getInterventionValidity('seed', site);
      assert.equal(vBelow.ok, false, '0.35 - 1e-9 is rejected (no tolerance)');
      assert.ok(vBelow.reason.includes('0.35'), `reason mentions 0.35 (${vBelow.reason})`);
      world64.suitability[idx] = 0.35 - 5e-7;
      assert.equal(sim.getInterventionValidity('seed', site).ok, false, '0.3499995 is rejected');
      world64.suitability[idx] = 0.35 + 1e-9;
      assert.equal(sim.getInterventionValidity('seed', site).ok, true, '0.35 + 1e-9 is valid');
      // failed intervention at the boundary costs nothing
      world64.suitability[idx] = 0.349999999;
      const prov0 = sim.providence;
      const ver0 = sim.version;
      const r = sim.intervene('seed', site);
      assert.equal(r.ok, false);
      assert.equal(sim.providence, prov0);
      assert.equal(sim.version, ver0);
    } finally {
      world64.suitability[idx] = orig;
    }
    // (b) real Float32 world: 0.35 is stored as 0.349999994… → strictly below 0.35 → rejected;
    //     the next representable Float32 above 0.35 is accepted.
    const sim32 = new Simulation(world);
    sim32.providence = 100;
    const site32 = findTile((x, y, i) => world.land[i] === 1 && sim32.tileOwner[i] === -1 && nearestCityDist(sim32, x, y) >= 5);
    assert.ok(site32);
    const i32 = site32.y * world.width + site32.x;
    const orig32 = sim32._suit[i32];
    try {
      sim32._suit[i32] = 0.35; // Float32 rounds down to 0.3499999940395355
      assert.ok(sim32._suit[i32] < 0.35, 'Float32(0.35) is strictly below 0.35');
      assert.equal(sim32.getInterventionValidity('seed', site32).ok, false, 'Float32 0.35 (0.349999994…) rejected');
      sim32._suit[i32] = 0.3500001;
      assert.equal(sim32.getInterventionValidity('seed', site32).ok, true, '0.3500001 accepted');
    } finally {
      sim32._suit[i32] = orig32;
    }
  });

  test('seed is rejected once MAX_ACTIVE_CIVS (12) is reached; state stays consistent with 12 active civs', () => {
    const sim = new Simulation(world);
    let guard = 0;
    while (sim.getActiveCivs().length < MAX_ACTIVE_CIVS && guard < 20) {
      guard += 1;
      sim.providence = sim.maxProvidence; // white-box refill to keep the test fast
      const site = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.35 && nearestCityDist(sim, x, y) >= 5);
      if (!site) break;
      const r = sim.intervene('seed', site);
      assert.equal(r.ok, true, r.message);
    }
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'reached 12 active civs by seeding');
    assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, MAX_ACTIVE_CIVS, '12 distinct active colors');
    const site = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.35 && nearestCityDist(sim, x, y) >= 5);
    assert.ok(site, 'still unowned fertile land exists');
    const v = sim.getInterventionValidity('seed', site);
    assert.equal(v.ok, false, 'seed rejected at max active civs');
    assert.ok(v.reason.includes('최대'), `reason mentions max (${v.reason})`);
    const prov0 = sim.providence;
    const ver0 = sim.version;
    const r = sim.intervene('seed', site);
    assert.equal(r.ok, false);
    assert.equal(sim.providence, prov0, 'no cost when rejected at max civs');
    assert.equal(sim.version, ver0);
    checkState(sim, world, '12 active via seeds', true, false);
    sim.tick(30);
    checkState(sim, world, '12 active after ticks', true);
  });

  test('calamity crisis keeps old land owned by the same polity; seed still works on unowned fertile land', () => {
    const sim = new Simulation(world);
    const civ = sim.getActiveCivs()[0];
    const city = sim.getCity(civ.capitalCityId);
    civ.stability = 5;
    const ev0 = sim.events.length;
    const r = sim.intervene('calamity', { x: city.x, y: city.y });
    assert.equal(r.ok, true, r.message);
    assert.equal(civ.alive, true, 'polity stays alive through the calamity');
    assert.equal(civ.inCrisis, true, 'fragile polity enters crisis');
    assert.deepEqual(civ.successorIds, [], 'no successor created');
    assert.deepEqual(sim.events.slice(ev0).map((e) => e.type), ['intervene'], 'no collapse event emitted');
    const oldCapIdx = city.y * world.width + city.x;
    assert.equal(sim.tileOwner[oldCapIdx], civ.id, 'old capital tile remains owned by the same polity');
    const oldTileValidity = sim.getInterventionValidity('seed', { x: city.x, y: city.y });
    assert.equal(oldTileValidity.ok, false, 'old capital land is not unowned after crisis');
    assert.ok(oldTileValidity.reason.includes('이미 문명이 차지한 땅'), `reason mentions occupied land (${oldTileValidity.reason})`);
    // unowned fertile land elsewhere still accepts a seed
    const site = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.35 && nearestCityDist(sim, x, y) >= 5);
    assert.ok(site, 'found unowned fertile land');
    sim.providence = sim.maxProvidence;
    const activeBefore = sim.getActiveCivs().length;
    const seeded = sim.intervene('seed', site);
    assert.equal(seeded.ok, true, seeded.message);
    assert.equal(sim.getActiveCivs().length, activeBefore + 1);
    checkState(sim, world, 'after crisis + seed', true, false);
  });

  test('at MAX_ACTIVE_CIVS (24): calamity never collapses/absorbs a fragile polity, active stays 24, colors unique, seed blocked', () => {
    const sim = new Simulation(world);
    seedToCap(sim, world);
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, `setup: ${MAX_ACTIVE_CIVS} active civs`);
    const civ = sim.getActiveCivs().slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    assert.ok(civ.cityCount >= 3, `setup: chosen civ has >=3 cities (${civ.cityCount})`);
    const city = sim.getCity(civ.capitalCityId);
    const oldCities = civ.cityIds.slice();
    const oldLand = civ.land;
    const oldPop = civ.pop;
    const ruinsBefore = sim.ruins.length;
    let nonConquestCollapseCalls = 0;
    const origCollapse = sim._collapseCiv.bind(sim);
    sim._collapseCiv = (c, cause, killer, fallen) => {
      if (cause !== '정복') nonConquestCollapseCalls += 1;
      return origCollapse(c, cause, killer, fallen);
    };
    sim.providence = sim.maxProvidence;
    civ.stability = 5;
    const ev0 = sim.events.length;
    const res = sim.intervene('calamity', { x: city.x, y: city.y });
    assert.equal(res.ok, true, res.message);
    assert.equal(nonConquestCollapseCalls, 0, 'calamity never calls _collapseCiv');
    assert.equal(civ.alive, true, 'polity survives at the cap');
    assert.equal(civ.inCrisis, true, 'fragile cap polity enters crisis');
    assert.equal(civ.crisisYears >= 1, true);
    assert.deepEqual(civ.successorIds, [], 'no successor at cap');
    assert.deepEqual(civ.heirIds, [], 'no absorption heirs at cap');
    assert.equal(sim.events.length, ev0 + 1, 'only intervene event emitted');
    assert.equal(sim.events[ev0].type, 'intervene');
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'active count remains at cap');
    assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, MAX_ACTIVE_CIVS, `${MAX_ACTIVE_CIVS} distinct active colors`);
    assert.equal(civ.cityCount, oldCities.length, 'all cities remain with the polity');
    assert.equal(civ.land, oldLand, 'all territory remains with the polity');
    assert.ok(civ.pop > 0 && civ.pop <= oldPop, 'population stays (calamity loss only)');
    for (const ocid of oldCities) {
      const oc = sim.cities[ocid];
      assert.equal(oc.alive, true);
      assert.equal(oc.ownerId, civ.id);
      assert.ok(oc.pop > 0);
    }
    assert.equal(sim.ruins.length, ruinsBefore, 'no ruins from non-conquest crisis');
    const site = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.35 && nearestCityDist(sim, x, y) >= 5);
    if (site) assert.equal(sim.getInterventionValidity('seed', site).ok, false, 'seed remains blocked at cap');
    checkState(sim, world, 'crisis at 24 cap', true, false);
    sim.tick(1);
    checkState(sim, world, 'crisis at 24 cap +1y', true);
  });

  test('no neighbour absorption at cap: bordered polity keeps cities/land on calamity and an arrived multi-city cohort dissolves without collapse', () => {
    const sim = new Simulation(world);
    seedToCap(sim, world);
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'setup: cap active civs');
    const worldPop = sim.getSummary().totalPop;
    const candidates = sim.getActiveCivs().filter((c) => {
      if (c.cityCount < 2) return false;
      const bn = sim._findBorderNeighbors(c);
      if (bn.length === 0 || c.cityCount < bn.length) return false;
      if (c.pop / worldPop > 0.25) return false;
      return bn.every((nid) => {
        const n = sim.civs[nid];
        return n && n.alive && n.cityCount >= 1 && n.pop / worldPop < 0.2;
      });
    });
    assert.ok(candidates.length > 0, 'setup: found a bordered multi-city polity at cap');
    const civ = candidates.slice().sort((a, b) => a.id - b.id)[0];
    const borderIds = sim._findBorderNeighbors(civ);
    const oldCities = civ.cityIds.slice();
    const oldCityObjs = oldCities.map((id) => sim.cities[id]);
    const oldLand = civ.land;
    const civsBefore = sim.civs.length;
    const neighbourSnap = new Map(borderIds.map((nid) => {
      const n = sim.civs[nid];
      return [nid, { cityCount: n.cityCount, pop: n.pop, land: n.land, cityIds: n.cityIds.slice(), heirIds: n.heirIds.slice(), successorIds: n.successorIds.slice(), grace: n._collapseGraceUntil }];
    }));
    const oldTiles = [];
    for (let i = 0; i < sim.tileOwner.length; i += 1) if (sim.tileOwner[i] === civ.id) oldTiles.push(i);
    const city = sim.getCity(civ.capitalCityId);
    sim.providence = sim.maxProvidence;
    civ.stability = 5;
    const ev0 = sim.events.length;
    const res = sim.intervene('calamity', { x: city.x, y: city.y });
    assert.equal(res.ok, true, res.message);
    assert.equal(civ.alive, true, 'bordered polity survives calamity at cap');
    assert.equal(civ.inCrisis, true, 'bordered polity enters crisis');
    assert.equal(sim.civs.length, civsBefore, 'no new civ / no absorption');
    assert.deepEqual(sim.events.slice(ev0).map((e) => e.type), ['intervene'], 'only intervene event');
    assert.deepEqual(civ.successorIds, [], 'no successor created');
    assert.deepEqual(civ.heirIds, [], 'no absorption heirs recorded');
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'active remains at cap');
    assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, MAX_ACTIVE_CIVS, 'active colors unique');
    for (const idx of oldTiles) assert.equal(sim.tileOwner[idx], civ.id, 'old tile remains owned by the polity');
    for (const oc of oldCityObjs) {
      assert.equal(oc.alive, true);
      assert.equal(oc.ownerId, civ.id);
      assert.ok(oc.pop > 0 && oc.tiles >= 1);
      assert.equal(oc.lastOwnerId, civ.id);
    }
    assert.equal(civ.land, oldLand, 'old land intact');
    for (const nid of borderIds) {
      const n = sim.civs[nid];
      const pre = neighbourSnap.get(nid);
      assert.equal(n.cityCount, pre.cityCount, 'neighbour cityCount untouched');
      assert.equal(n.pop, pre.pop, 'neighbour pop untouched');
      assert.equal(n.land, pre.land, 'neighbour land untouched');
      assert.deepEqual(n.cityIds, pre.cityIds, 'neighbour cityIds untouched');
      assert.deepEqual(n.heirIds, pre.heirIds, 'neighbour heirIds untouched');
      assert.deepEqual(n.successorIds, pre.successorIds, 'neighbour successorIds untouched');
      assert.equal(n._collapseGraceUntil, pre.grace, 'neighbour gets no absorption grace');
    }
    // A cohort that arrived after the cap was reached (multi-city parent) dissolves; no collapse.
    let lastCity = false;
    for (const cid of civ.cityIds) if (!sim.cities[cid].isCapital) { lastCity = false; break; }
    assert.ok(civ.cityCount >= 2 && !lastCity);
    const cohort = sim._spawnRebel(civ, sim.cities[civ.cityIds.find((cid) => !sim.cities[cid].isCapital) || civ.cityIds[0]]);
    cohort.state = 'working';
    cohort.path = [];
    const tgt = sim.cities[cohort.targetCityId];
    cohort.x = tgt.x + 0.5;
    cohort.y = tgt.y + 0.5;
    const stabBefore = civ.stability;
    const evBefore = sim.events.length;
    const rebBefore = sim.agentStats.rebellions;
    sim._tickRebellions();
    assert.equal(sim.getCohort(cohort.id), null, 'arrived multi-city cohort dissolved at cap');
    assert.equal(sim.civs.length, civsBefore, 'no new civ created at cap');
    assert.equal(sim.agentStats.rebellions, rebBefore, 'no uprising counted');
    assert.equal(civ.alive, true, 'parent alive (no immediate collapse)');
    assert.ok(civ.cityCount >= 2, 'parent keeps all cities');
    assert.equal(sim.events.length, evBefore, 'dissolve emits no collapse/succession event');
    assert.ok(Math.abs(civ.stability - Math.max(0, stabBefore - TUNING.REBEL_DISSOLVE_STAB)) < 1e-9, 'dissolve only applies small stability penalty');
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'active stays at cap');
    checkState(sim, world, 'after cap non-absorption + cohort dissolve', true, false);
  });

  test('legacy _slotHoldUntil still defers new rebel spawns until expiry, then a breakaway can resume', () => {
    const sim = new Simulation(world);
    const parent = sim.getActiveCivs().slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    assert.ok(parent.cityCount >= 2, 'setup: multi-city parent');
    for (const cid of parent.cityIds) sim.cities[cid].unrest = 0;
    const target = sim.cities[parent.cityIds.find((cid) => cid !== parent.capitalCityId)];
    target.unrest = 90;
    parent.stability = 20;
    parent.inCrisis = true;
    parent.crisisYears = 2;
    parent._crisisYears = 2;
    sim._slotHoldUntil = sim.year + 5;
    sim._tickRebellions();
    assert.equal(sim.cohorts.filter((c) => c.kind === 'rebel' && c.civId === parent.id).length, 0, 'slot hold defers spawns');
    sim._slotHoldUntil = sim.year;
    sim._tickRebellions();
    const rebels = sim.cohorts.filter((c) => c.kind === 'rebel' && c.civId === parent.id);
    assert.equal(rebels.length, 1, 'after hold expires a crisis cohort spawns');
    const cd = sim._rebellionCooldownUntil.get(parent.id);
    assert.ok(cd >= sim.year + TUNING.REBEL_CRISIS_COOLDOWN_MIN && cd <= sim.year + TUNING.REBEL_CRISIS_COOLDOWN_MAX, 'crisis cooldown 7..13y');
    checkState(sim, world, 'after slot hold expiry', true, false);
  });

  test('absorption legacy guards stay dormant: hegemonic border neighbours are never handed a crisis polity', () => {
    const sim = new Simulation(world);
    seedToCap(sim, world);
    const candidates = sim.getActiveCivs().filter((c) => {
      const bn = sim._findBorderNeighbors(c);
      return c.cityCount >= 2 && bn.length > 0 && c.cityCount >= bn.length;
    });
    assert.ok(candidates.length > 0, 'setup: found a bordered cap polity');
    const civ = candidates.slice().sort((a, b) => a.id - b.id)[0];
    const borderIds = sim._findBorderNeighbors(civ);
    for (const nid of borderIds) {
      const n = sim.civs[nid];
      sim.cities[n.capitalCityId].pop = 60000;
      sim._recalcCiv(n);
    }
    const neighbourCountsBefore = new Map(borderIds.map((nid) => [nid, sim.civs[nid].cityCount]));
    const oldCities = civ.cityIds.slice();
    const oldLand = civ.land;
    const city = sim.getCity(civ.capitalCityId);
    sim.providence = sim.maxProvidence;
    civ.stability = 5;
    const ev0 = sim.events.length;
    const res = sim.intervene('calamity', { x: city.x, y: city.y });
    assert.equal(res.ok, true, res.message);
    assert.equal(civ.alive, true, 'polity remains alive in crisis');
    assert.equal(civ.inCrisis, true);
    assert.deepEqual(civ.successorIds, [], 'no successor');
    assert.deepEqual(civ.heirIds, [], 'no absorption heirs');
    assert.equal(sim.events.slice(ev0).length, 1, 'only intervene event');
    for (let ocid of oldCities) {
      const oc = sim.cities[ocid];
      assert.equal(oc.alive, true);
      assert.equal(oc.ownerId, civ.id);
      assert.equal(oc.lastOwnerId, civ.id);
    }
    assert.equal(civ.land, oldLand, 'old territory intact');
    for (const nid of borderIds) {
      assert.equal(sim.civs[nid].cityCount, neighbourCountsBefore.get(nid), 'hegemonic neighbour untouched');
      assert.equal(sim.civs[nid].heirIds.length, 0, 'hegemonic neighbour has no absorbed heirs');
    }
    for (let i = 0; i < sim.tileOwner.length; i += 1) if (sim.tileOwner[i] >= 0 && oldCities.some((cid) => sim.cityTile[i] === cid)) assert.equal(sim.tileOwner[i], civ.id);
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'active remains at cap');
    assert.equal(sim.civs.some((c) => c.predecessorId === civ.id), false, 'no successor civ created');
    checkState(sim, world, 'after dormant absorption guard', true, false);
  });

  test('insufficient providence → reason mentions 섭리 and cost is not deducted; regen refills and clamps', () => {
    const sim = new Simulation(world);
    const civ = sim.getActiveCivs()[0];
    const tile = ownedTileOf(sim, civ);
    // spend down: 4 × bless (18) = 72 → 16 left
    for (let i = 0; i < 4; i += 1) {
      const r = sim.intervene('bless', tile);
      assert.equal(r.ok, true, `bless #${i + 1}`);
    }
    const left = START_PROVIDENCE - 4 * INTERVENTIONS.bless.cost;
    assert.ok(Math.abs(sim.providence - left) < 1e-9, `providence ${sim.providence} ≈ ${left}`);
    assert.ok(left < INTERVENTIONS.reveal.cost);
    const ver0 = sim.version;
    const ev0 = sim.events.length;
    const v = sim.getInterventionValidity('reveal', tile);
    assert.equal(v.ok, false);
    assert.ok(v.reason.includes('섭리'), `reason mentions providence (${v.reason})`);
    assert.ok(v.reason.includes(String(INTERVENTIONS.reveal.cost)), 'reason mentions cost');
    const r = sim.intervene('reveal', tile);
    assert.equal(r.ok, false);
    assert.ok(r.message.includes('섭리'));
    assert.ok(Math.abs(sim.providence - left) < 1e-9, 'no cost deducted on failure');
    assert.equal(sim.version, ver0);
    assert.equal(sim.events.length, ev0);
    // regen: +1.15 per year
    sim.tick(1);
    assert.ok(Math.abs(sim.providence - (left + PROVIDENCE_REGEN)) < 1e-9, 'providence regen per year');
    sim.tick(13); // 16 + 14*1.15 = 32.1 ≥ 30
    assert.ok(sim.providence >= INTERVENTIONS.reveal.cost);
    const ok = sim.intervene('reveal', tile);
    assert.equal(ok.ok, true, ok.message);
    // cap at maxProvidence
    sim.tick(200);
    assert.equal(sim.providence, MAX_PROVIDENCE, 'providence clamped at maxProvidence');
    checkState(sim, world, 'after regen', true);
  });

  test('warm start does not regenerate providence; fresh sims start at START_PROVIDENCE', () => {
    assert.equal(fresh.providence, START_PROVIDENCE);
    const ws = new Simulation(world, { warmStartYears: WARM_START_YEARS + 50 });
    assert.equal(ws.year, WARM_START_YEARS + 50);
    assert.equal(ws.providence, START_PROVIDENCE);
  });

  test('intervene does not advance the year or history; returned event is in events', () => {
    const sim = new Simulation(world);
    const civ = sim.getActiveCivs()[0];
    const tile = ownedTileOf(sim, civ);
    const y0 = sim.year;
    const hLen = sim.history.length;
    const eLen = sim.events.length;
    const res = sim.intervene('bless', tile);
    assert.equal(res.ok, true);
    assert.equal(sim.year, y0);
    assert.equal(sim.history.length, hLen);
    assert.equal(sim.events.length, eLen + 1);
    assert.equal(sim.events[eLen], res.event);
    assert.deepEqual(res.effects, { type: 'bless', x: tile.x, y: tile.y, civId: civ.id, radius: 5 });
  });

  test('L-12 collapse grace: crisis stays suppressed for 18..25y after succession; then crisis/recovery works, conquest still kills inside grace', () => {
    // (1) successor created by internal succession gets collapse grace: no crisis/counter inside it.
    const sim = new Simulation(world);
    const parent = sim.getActiveCivs().slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    assert.ok(parent.cityCount >= 2, 'setup: multi-city parent');
    const nonCapId = parent.cityIds.find((cid) => cid !== parent.capitalCityId);
    const target = sim.cities[nonCapId];
    const succ = sim._createSuccessorCiv(parent, [target], {
      legacy: true,
      collapseGraceYears: [TUNING.COLLAPSE_GRACE_MIN, TUNING.COLLAPSE_GRACE_MAX],
    });
    sim._recalcCiv(parent);
    const grace = succ._collapseGraceUntil - sim.year;
    assert.ok(grace >= TUNING.COLLAPSE_GRACE_MIN && grace <= TUNING.COLLAPSE_GRACE_MAX, `successor collapse grace 18..25y (${grace})`);
    succ.stability = 0;
    for (let i = 0; i < 10; i += 1) {
      assert.equal(sim._checkCollapse(succ), false, 'grace suppresses crisis transitions even at stability 0');
    }
    assert.equal(succ.alive, true);
    assert.equal(succ.inCrisis, false, 'grace keeps inCrisis false');
    assert.equal(succ.crisisYears, 0, 'grace keeps crisisYears at 0');
    assert.equal(succ._crisisYears, 0, 'legacy crisis counter also 0');
    assert.equal(succ.recoveryCount, 0);
    // Once grace expires, a stability-0 polity enters crisis (still alive), then recovers when stability holds.
    succ._collapseGraceUntil = sim.year;
    succ.stability = 0;
    assert.equal(sim._checkCollapse(succ), true, 'crisis enters after grace expires');
    assert.equal(succ.alive, true, 'crisis entry never kills the polity');
    assert.equal(succ.inCrisis, true);
    assert.equal(succ.crisisYears, 1);
    assert.equal(sim._checkCollapse(succ), false, 'additional low-stability year worsens crisis only');
    assert.equal(succ.crisisYears, 2);
    assert.equal(succ.alive, true);
    assert.equal(succ.causeOfDeath, null);
    const evBefore = sim.events.length;
    succ.stability = TUNING.RECOVERY_STAB + 5;
    assert.equal(sim._checkCollapse(succ), false, 'first recovery year builds streak');
    assert.equal(succ.inCrisis, true);
    assert.equal(succ._crisisRecoveryStreak, 1);
    const stabBeforeRecovery = succ.stability;
    assert.equal(sim._checkCollapse(succ), true, 'second consecutive recovery year ends crisis');
    assert.equal(succ.inCrisis, false);
    assert.equal(succ.crisisYears, 0);
    assert.equal(succ.recoveryCount, 1);
    assert.ok(succ.stability >= stabBeforeRecovery + TUNING.RECOVERY_STAB_BONUS - 1e-9, 'recovery stability bonus applied');
    const recEv = sim.events[sim.events.length - 1];
    assert.equal(sim.events.length, evBefore + 1);
    assert.equal(recEv.type, 'golden', 'recovery uses existing golden event type');
    assert.equal(recEv.importance, 2);
    assert.ok(recEv.title.startsWith('재기 — ') && recEv.title.includes(succ.name), `recovery title: ${recEv.title}`);
    assert.ok(recEv.text.includes('개혁') || recEv.text.includes('다시'), `recovery text reform tone: ${recEv.text}`);
    checkState(sim, world, 'after grace crisis/recovery', true, false);

    // (2) conquest collapse is NOT blocked by collapse grace
    const sim2 = new Simulation(world);
    const acts = sim2.getActiveCivs();
    const parent2 = acts.slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    const nonCapId2 = parent2.cityIds.find((cid) => cid !== parent2.capitalCityId);
    assert.ok(nonCapId2 !== undefined && parent2.cityCount >= 2, 'setup: parent has a non-capital city');
    const target2 = sim2.cities[nonCapId2];
    const succ2 = sim2._createSuccessorCiv(parent2, [target2], { legacy: true, collapseGraceYears: 20 });
    sim2._recalcCiv(parent2);
    assert.ok(succ2._collapseGraceUntil > sim2.year, 'setup: heir is inside collapse grace');
    assert.equal(succ2.cityCount, 1);
    const attacker = acts.find((c) => c.id !== parent2.id && c.id !== succ2.id);
    assert.ok(attacker, 'setup: third civ available as conqueror');
    sim2._conquerCity(attacker, succ2, target2, { conquests: 0, endBy: sim2.year + 10 });
    assert.equal(succ2.alive, false, 'conquest collapse still resolves inside collapse grace');
    assert.equal(succ2.causeOfDeath, '정복');
    assert.deepEqual(succ2.successorIds, []);
    assert.deepEqual(succ2.heirIds, []);
    checkState(sim2, world, 'after grace conquest', true, false);
  });
}

/* ------------------------------------------------------------------ */
/* Section 4c: living world — buildings, roads, cohorts, armies, rebels */
/* ------------------------------------------------------------------ */

console.log('\n[4c] Living world: construction, infrastructure, campaigns, rebellions');

{
  const lwWorld = generateWorld(70417);

  test('buildings: starter stock, real construction with builder acceleration, unique land sites, effects & repair', () => {
    const w = lwWorld;
    // Starter stock after warm start.
    const warm = new Simulation(w);
    for (const city of warm.cities) {
      if (!city.alive) continue;
      assert.ok(warm.buildings.some((b) => b.cityId === city.id && b.type === 'housing' && b.status === 'active'), `city ${city.name} starts/remains with active housing`);
    }
    for (const civ of warm.getActiveCivs()) {
      const cap = warm.cities[civ.capitalCityId];
      const starterExtras = warm.buildings.filter((b) => b.cityId === cap.id && b.type !== 'housing' && b.status === 'active');
      assert.ok(starterExtras.length >= 1, `${civ.name}'s capital has an era-appropriate starter building`);
    }
    const warmZones = new Set(warm.buildings.map((b) => `${b.tx},${b.ty}`));
    assert.equal(warmZones.size, warm.buildings.length, 'warm-start building tiles are unique');
    assert.ok(warm.buildings.every((b) => w.land[b.ty * warm.W + b.tx] === 1), 'all warm-start buildings sit on land');
    assert.ok(warm.buildings.length >= 20, `warm start has several real buildings (${warm.buildings.length})`);

    // Fresh world: project start, builder cohort, working bonus, completion.
    const s0 = new Simulation(w, { warmStartYears: 0 });
    const civ = s0.getActiveCivs()[0];
    const city = s0.cities[civ.capitalCityId];
    const starters = s0.buildings.filter((b) => b.cityId === city.id);
    assert.equal(starters.some((b) => b.type === 'housing' && b.status === 'active'), true, 'fresh capital starts with active housing');
    assert.equal(starters.some((b) => b.type === 'temple' && b.status === 'active'), true, 'dawn-era capital starts with active temple');
    const proj = s0._startNextBuildingProject(civ, city);
    assert.ok(proj, 'a new building project starts when the city is below its cap');
    assert.equal(proj.status, 'building');
    assert.equal(proj.progress, 0);
    assert.equal(proj.builtYear, null);
    assert.ok(w.land[proj.ty * s0.W + proj.tx] === 1, 'project sits on land');
    assert.ok(!s0._cityCenterTiles.has(proj.ty * s0.W + proj.tx), 'project avoids city centers');
    // own-city territory preferred when available (starter/claimed tiles).
    if (s0.cityTile[proj.ty * s0.W + proj.tx] === city.id) assert.equal(s0.tileOwner[proj.ty * s0.W + proj.tx], civ.id);
    const builder = s0.cohorts.find((c) => c.kind === 'builder' && c.targetBuildingId === proj.id);
    assert.ok(builder, 'building project spawns a builder cohort');
    assert.equal(builder.civId, civ.id);
    assert.equal(builder.homeCityId, city.id);
    assert.equal(builder.cargo, '자재');
    assert.equal(builder.label, '인부');
    assert.equal(builder.state, 'travel');
    assert.ok(builder.count >= 20 && builder.count <= 80, `builder count 20..80 (${builder.count})`);
    assert.ok(builder.figures >= 2 && builder.figures <= 4, 'builder figures 2..4');
    checkEntityDetailsShape(s0.getEntityDetails('building', proj.id), 'building project details', 'building');
    assert.equal(s0.getEntityDetails('building', proj.id).status, '공사 중');
    checkEntityDetailsShape(s0.getEntityDetails('cohort', builder.id), 'builder details (travel)', 'cohort');
    assert.equal(s0.getEntityDetails('cohort', builder.id).status, '이동 중');

    // Builder working on site gives +35%; construction progressing only while project exists.
    const speedNoBuilder = s0._constructionSpeed(civ, city, 'building', proj.id, null);
    assert.equal(s0._hasWorkingBuilder(proj.id, null), false);
    assert.equal(s0._hasWorkingBuilder(null, proj.id), false);
    builder.state = 'working';
    builder.x = proj.x;
    builder.y = proj.y;
    builder.path = [];
    assert.equal(s0._hasWorkingBuilder(proj.id, null), true);
    const speedWithBuilder = s0._constructionSpeed(civ, city, 'building', proj.id, null);
    assert.ok(Math.abs(speedWithBuilder - speedNoBuilder * (1 + TUNING.BUILDER_WORK_BONUS)) < 1e-9, `working builder gives +35% (${speedNoBuilder.toFixed(3)} → ${speedWithBuilder.toFixed(3)})`);
    checkEntityDetailsShape(s0.getEntityDetails('cohort', builder.id), 'builder details (working)', 'cohort');
    assert.equal(s0.getEntityDetails('cohort', builder.id).status, '작업 중');

    // Advance via real ticks until completion; the project must finish automatically.
    const pBefore = proj.progress;
    s0.tick(1);
    if (proj.status === 'building') assert.ok(proj.progress > pBefore, `project progresses per year (${pBefore} → ${proj.progress})`);
    let guard = 0;
    while (proj.status === 'building' && guard < 12) {
      s0.tick(1);
      guard += 1;
    }
    assert.equal(proj.status, 'active', 'project completes automatically');
    assert.equal(proj.hp, 100);
    assert.ok(proj.builtYear > 0 && proj.builtYear <= s0.year, 'completion sets builtYear');
    assert.equal(proj.progress, 1);
    assert.ok(s0.agentStats.buildingsCompleted >= 1, 'agentStats.buildingsCompleted incremented');
    assert.ok(s0.events.some((e) => e.type === 'city' && e.title.includes(city.name) && e.title.includes(proj.name) && e.title.includes('완공')), 'completion emits a city chronicle event');
    assert.equal(s0.cohorts.some((c) => c.kind === 'builder' && c.targetBuildingId === proj.id && c.state === 'working'), false, 'no builder keeps working after completion');
    const afterDetails = s0.getEntityDetails('building', proj.id);
    checkEntityDetailsShape(afterDetails, 'completed building details', 'building');
    assert.equal(afterDetails.status, '활성');
    assert.equal(afterDetails.progress, null);
    // Builder returned home (or is on the way home) and eventually disappears.
    for (let i = 0; i < 6; i += 1) s0.tick(1);
    assert.equal(s0.cohorts.some((c) => c.kind === 'builder' && c.targetBuildingId === proj.id), false, 'returning builder disappears after reaching home');

    // Cap: city with a project never starts a second; cap bounds count; each type at most once per city.
    const list = s0.buildings.filter((b) => b.cityId === city.id);
    assert.ok(list.length <= s0._buildingCap(civ, city) + 2, `building count stays near cap (${list.length})`);
    assert.equal(new Set(list.map((b) => b.type)).size, list.length, 'no duplicate type in one city');
    // Unique tile check across the grown world.
    const seenTiles = new Set();
    for (const b of s0.buildings) {
      const k = `${b.tx},${b.ty}`;
      assert.equal(seenTiles.has(k), false, `building tile ${k} unique`);
      seenTiles.add(k);
    }

    // Capacity effect: housing active → damaged → ruined; expected factors 1 / .5 / 0.
    const sCap = new Simulation(w, { warmStartYears: 0 });
    const capCiv = sCap.getActiveCivs()[0];
    const capCity = sCap.cities[capCiv.capitalCityId];
    const house = sCap.buildings.find((b) => b.cityId === capCity.id && b.type === 'housing');
    assert.ok(house && house.status === 'active');
    sCap._recalcCityCapacity(capCity, capCiv);
    assert.equal(capCity.capacity, calcExpectedCapacity(sCap, capCity, capCiv));
    assert.ok(Math.abs(capCity.capacity - Math.round(capCity.baseCapacity * (1 + TUNING.CAP_ERA * capCiv.era) * 1.06)) <= 1, 'active housing = +6% capacity');
    sCap._damageBuilding(house, false);
    assert.equal(house.status, 'damaged');
    sCap._recalcCityCapacity(capCity, capCiv);
    assert.equal(capCity.capacity, calcExpectedCapacity(sCap, capCity, capCiv));
    assert.ok(Math.abs(capCity.capacity - Math.round(capCity.baseCapacity * (1 + TUNING.CAP_ERA * capCiv.era) * 1.03)) <= 1, 'damaged housing = +3% capacity');
    assert.equal(sCap.getEntityDetails('building', house.id).status, '손상');
    sCap._damageBuilding(house, true);
    assert.equal(house.status, 'ruined');
    assert.equal(house.progress, 0);
    sCap._recalcCityCapacity(capCity, capCiv);
    assert.equal(capCity.capacity, calcExpectedCapacity(sCap, capCity, capCiv));
    assert.ok(Math.abs(capCity.capacity - Math.round(capCity.baseCapacity * (1 + TUNING.CAP_ERA * capCiv.era))) <= 1, 'ruined housing gives no capacity bonus');
    assert.equal(sCap.getEntityDetails('building', house.id).status, '폐허');
    checkEntityDetailsShape(sCap.getEntityDetails('building', house.id), 'ruined building details', 'building');

    // Research/culture/trade: two identical warm worlds, all buildings of one civ ruined in B.
    const techA = new Simulation(w);
    const techB = new Simulation(w);
    const pickCivId = techA.getActiveCivs().slice().sort((a, b) => {
      const count = (sim, civ) => sim.buildings.filter((bl) => bl.civId === civ.id && bl.status === 'active' && ['market', 'academy', 'harbor', 'workshop', 'temple'].includes(bl.type)).length;
      return count(techB, b) - count(techA, a) || a.id - b.id;
    })[0].id;
    const civA = techA.civs[pickCivId];
    const civB = techB.civs[pickCivId];
    let ruinedCount = 0;
    for (const bl of techB.buildings) {
      if (bl.civId === civB.id) {
        bl.status = 'ruined';
        bl.progress = 0;
        bl.hp = 15;
        techB._invalidateCityMods(bl.cityId);
        ruinedCount += 1;
      }
    }
    assert.ok(ruinedCount >= 2, 'test setup ruined the civ buildings');
    for (const cid of civB.cityIds) techB._recalcCityCapacity(techB.cities[cid], civB);
    const tA0 = { tech: civA.tech, culture: civA.culture, trade: civA.trade, pop: civA.pop };
    const tB0 = { tech: civB.tech, culture: civB.culture, trade: civB.trade, pop: civB.pop };
    techA._tickCivEconomy(civA);
    techB._tickCivEconomy(civB);
    assert.ok(civA.tech - tA0.tech > civB.tech - tB0.tech + 1e-9, `markets/academies/harbors/workshops boost tech (${(civA.tech - tA0.tech).toFixed(3)} > ${(civB.tech - tB0.tech).toFixed(3)})`);
    assert.ok(civA.culture - tA0.culture > civB.culture - tB0.culture + 1e-9, `temples/markets/harbors boost culture (${(civA.culture - tA0.culture).toFixed(3)} > ${(civB.culture - tB0.culture).toFixed(3)})`);
    assert.ok(civA.trade - tA0.trade > civB.trade - tB0.trade + 1e-9, `trade buildings boost yearly trade (${(civA.trade - tA0.trade).toFixed(3)} > ${(civB.trade - tB0.trade).toFixed(3)})`);
    assert.ok(civA.pop - tA0.pop >= civB.pop - tB0.pop - 1e-9, 'housing capacity does not reduce growth');

    // Temple stability target: identical warm worlds, temples ruined in D; starting from stability 50, C gains more.
    const socC = new Simulation(w);
    const socD = new Simulation(w);
    const socCivId = socC.getActiveCivs().slice().sort((a, b) => {
      const temples = (sim, civ) => sim.buildings.filter((bl) => bl.civId === civ.id && bl.type === 'temple' && bl.status === 'active').length;
      return temples(socD, b) - temples(socC, a) || a.id - b.id;
    })[0].id;
    const sCiv = socC.civs[socCivId];
    const dCiv = socD.civs[socCivId];
    const templeCount = socC.buildings.filter((bl) => bl.civId === sCiv.id && bl.type === 'temple' && bl.status === 'active').length;
    assert.ok(templeCount >= 1, 'setup: chosen civ has an active temple');
    for (const bl of socD.buildings) {
      if (bl.civId === dCiv.id) {
        bl.status = 'ruined';
        bl.progress = 0;
        socD._invalidateCityMods(bl.cityId);
      }
    }
    for (const cid of dCiv.cityIds) socD._recalcCityCapacity(socD.cities[cid], dCiv);
    sCiv.stability = 50;
    dCiv.stability = 50;
    socC._tickCivSociety(sCiv);
    socD._tickCivSociety(dCiv);
    assert.ok(sCiv.stability > dCiv.stability, `temple target + stability raises stability (${sCiv.stability.toFixed(2)} > ${dCiv.stability.toFixed(2)})`);

    // Walls: +35% active, half effect damaged, none ruined.
    const sDef = new Simulation(w, { warmStartYears: 0 });
    const defCiv = sDef.getActiveCivs()[0];
    const defCity = sDef.cities[defCiv.capitalCityId];
    assert.equal(sDef._cityBuildingMods(defCity.id).walls, 0);
    const baseDef = sDef._cityDefensePower(defCity, defCiv);
    const walls = addTestBuilding(sDef, defCity, defCiv, 'walls', 'active');
    assert.equal(sDef._cityBuildingMods(defCity.id).walls, 1);
    const wallDef = sDef._cityDefensePower(defCity, defCiv);
    assert.ok(Math.abs(wallDef - baseDef * 1.35) < 1e-6, `active walls = +35% defense (${baseDef.toFixed(1)} → ${wallDef.toFixed(1)})`);
    sDef._damageBuilding(walls, false);
    assert.ok(Math.abs(sDef._cityDefensePower(defCity, defCiv) - baseDef * (1 + TUNING.SIEGE_WALL_DEF * 0.5)) < 1e-6, 'damaged walls = half defense bonus');
    sDef._damageBuilding(walls, true);
    assert.ok(Math.abs(sDef._cityDefensePower(defCity, defCiv) - baseDef) < 1e-6, 'ruined walls give no defense bonus');

    // Construction speed modifiers: bless +15%, golden +15%, war -20%, workshop +25%, builder +35%.
    const sS = new Simulation(w, { warmStartYears: 0 });
    const spCiv = sS.getActiveCivs()[0];
    const spCity = sS.cities[spCiv.capitalCityId];
    const spProj = sS._startNextBuildingProject(spCiv, spCity);
    assert.ok(spProj);
    assert.equal(sS._roadConnected.size, 0);
    const baseSpeed = sS._constructionSpeed(spCiv, spCity, 'building', spProj.id, null);
    spCiv._blessUntil = sS.year + 10;
    const blessSpeed = sS._constructionSpeed(spCiv, spCity, 'building', spProj.id, null);
    assert.ok(Math.abs(blessSpeed - baseSpeed * (1 + TUNING.BUILDING_BLESS_BONUS)) < 1e-9, 'bless speeds construction +15%');
    spCiv.goldenAgeUntil = sS.year + 10;
    const goldenBlessSpeed = sS._constructionSpeed(spCiv, spCity, 'building', spProj.id, null);
    assert.ok(Math.abs(goldenBlessSpeed - baseSpeed * (1 + TUNING.BUILDING_BLESS_BONUS + TUNING.BUILDING_GOLDEN_BONUS)) < 1e-9, 'golden age adds +15% construction speed');
    spCiv._blessUntil = -1;
    spCiv.goldenAgeUntil = -1;
    const spBuilder = sS.cohorts.find((c) => c.kind === 'builder' && c.targetBuildingId === spProj.id);
    spBuilder.state = 'working';
    const builderSpeed = sS._constructionSpeed(spCiv, spCity, 'building', spProj.id, null);
    assert.ok(Math.abs(builderSpeed - baseSpeed * (1 + TUNING.BUILDER_WORK_BONUS)) < 1e-9, 'builder working +35%');
    const savedWars = spCiv.wars;
    spCiv.wars = [1];
    const warSpeed = sS._constructionSpeed(spCiv, spCity, 'building', spProj.id, null);
    assert.ok(Math.abs(warSpeed - builderSpeed * (1 - TUNING.BUILDING_WAR_PENALTY)) < 1e-9, 'war slows construction -20%');
    spCiv.wars = savedWars;
    const shop = addTestBuilding(sS, spCity, spCiv, 'workshop', 'active');
    const shopSpeed = sS._constructionSpeed(spCiv, spCity, 'building', spProj.id, null);
    assert.ok(Math.abs(shopSpeed - builderSpeed * (1 + TUNING.BUILDING_WORKSHOP_BONUS)) < 1e-9, 'active workshop +25% city construction');
    sS._damageBuilding(shop, false);
    const shopDamagedSpeed = sS._constructionSpeed(spCiv, spCity, 'building', spProj.id, null);
    assert.ok(Math.abs(shopDamagedSpeed - builderSpeed * (1 + TUNING.BUILDING_WORKSHOP_BONUS * 0.5)) < 1e-9, 'damaged workshop gives half bonus');

    // Auto repair priority: damaged / ruined buildings are repaired before new projects.
    const sRep = new Simulation(w, { warmStartYears: 0 });
    const repCiv = sRep.getActiveCivs()[0];
    const repCity = sRep.cities[repCiv.capitalCityId];
    const repHouse = sRep.buildings.find((b) => b.cityId === repCity.id && b.type === 'housing');
    const repTemple = sRep.buildings.find((b) => b.cityId === repCity.id && b.type === 'temple');
    sRep._damageBuilding(repHouse, false);
    sRep._damageBuilding(repTemple, true);
    const repProj = sRep._startNextBuildingProject(repCiv, repCity);
    assert.equal(repProj.id, repTemple.id, 'ruined building is selected for repair first');
    assert.equal(repProj.status, 'building');
    assert.equal(repProj._isRepair, true);
    assert.equal(repProj.progress, 0);
    const repBuilder = sRep.cohorts.find((c) => c.kind === 'builder' && c.targetBuildingId === repProj.id);
    assert.ok(repBuilder, 'repair spawns a builder cohort');
    const repairDetail = sRep.getEntityDetails('building', repProj.id);
    checkEntityDetailsShape(repairDetail, 'repair project details', 'building');
    assert.equal(repairDetail.status, '복구 공사 중');
    let repGuard = 0;
    const repairedBefore = sRep.agentStats.buildingsRepaired;
    while (repProj.status === 'building' && repGuard < 16) {
      sRep.tick(1);
      repGuard += 1;
    }
    assert.equal(repProj.status, 'active', 'ruined building is rebuilt');
    assert.equal(sRep.agentStats.buildingsRepaired, repairedBefore + 1, 'repair completion increments buildingsRepaired');
    assert.ok(sRep.events.some((e) => e.type === 'city' && e.title.includes('재건') && e.title.includes(repTemple.name)), 'rebuilding a ruin emits a city event');
  });

  test('roads: construction→active, real economy effects, merchant round trips, ownership sync & cleanup', () => {
    const w = lwWorld;
    // Fresh world: add a second city and build the first road through real ticks.
    const s = new Simulation(w, { warmStartYears: 0 });
    const civ = s.getActiveCivs()[0];
    const extra = addRoadTestCity(s, w, civ);
    assert.ok(extra, 'setup: second city within road range');
    assert.equal(civ.cityCount, 2);
    const road = s._startNextRoad(civ);
    assert.ok(road, 'road project starts');
    assert.equal(road.status, 'building');
    assert.equal(road.progress, 0);
    assert.equal(road.civId, civ.id);
    assert.ok([road.fromCityId, road.toCityId].includes(extra.id));
    assert.ok(road.length > 0 && road.length <= 12 + 1e-9, `road length ≤ 12 (${road.length})`);
    assert.ok(Math.abs(road.ax - (s.cities[road.fromCityId].x + 0.5)) < 1e-9);
    const roadBuilder = s.cohorts.find((c) => c.kind === 'builder' && c.targetRoadId === road.id);
    assert.ok(roadBuilder, 'road project spawns a builder cohort');
    assert.equal(roadBuilder.homeCityId, road.fromCityId);
    const roadDetail0 = s.getEntityDetails('road', road.id);
    checkEntityDetailsShape(roadDetail0, 'road project details', 'road');
    assert.equal(roadDetail0.status, '공사 중');
    assert.ok(roadDetail0.progress && roadDetail0.progress.label.includes('공사'));
    const roadEventsBefore = s.events.length;
    const roadsDoneBefore = s.agentStats.roadsCompleted;
    let guard = 0;
    while (road.status === 'building' && guard < 12) {
      s.tick(1);
      guard += 1;
    }
    assert.equal(road.status, 'active', 'road completes through normal ticks');
    assert.ok(road.builtYear > 0);
    assert.equal(road.progress, 1);
    assert.equal(s.agentStats.roadsCompleted, roadsDoneBefore + 1, 'roadsCompleted incremented');
    assert.ok(s.events.slice(roadEventsBefore).some((e) => e.type === 'city' && e.title.includes('도로 개통') && e.title.includes(s.cities[road.fromCityId].name) && e.title.includes(s.cities[road.toCityId].name)), 'road completion emits a city event');
    assert.equal(s.cohorts.some((c) => c.kind === 'builder' && c.targetRoadId === road.id && c.state === 'working'), false, 'road builder stops working after completion');
    const roadDetail1 = s.getEntityDetails('road', road.id);
    checkEntityDetailsShape(roadDetail1, 'active road details', 'road');
    assert.equal(roadDetail1.status, '활성');
    assert.equal(roadDetail1.progress, null);
    // One building road per civ at most after ticks.
    for (let i = 0; i < 8; i += 1) s.tick(1);
    for (const c of s.getActiveCivs()) {
      assert.ok(s.roads.filter((r) => r.civId === c.id && r.status === 'building').length <= 1, 'at most one building road per civ');
    }

    // Economy effects: identical warm worlds, roads of one civ downgraded to building in B.
    const ecoA = new Simulation(w);
    const ecoB = new Simulation(w);
    const roadCivId = ecoA.getActiveCivs().filter((c) => ecoA.roads.some((r) => r.status === 'active' && r.civId === c.id)).sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0].id;
    const eCivA = ecoA.civs[roadCivId];
    const eCivB = ecoB.civs[roadCivId];
    const activeRoadsBefore = ecoA.roads.filter((r) => r.status === 'active' && r.civId === roadCivId).length;
    assert.ok(activeRoadsBefore >= 1, 'setup: chosen civ has active roads');
    for (const r of ecoB.roads) {
      if (r.civId === roadCivId && r.status === 'active') r.status = 'building';
    }
    ecoB._roadDirty = true;
    ecoB._refreshRoadNetworks();
    ecoA._refreshRoadNetworks();
    assert.ok(ecoA._roadConnected.size > ecoB._roadConnected.size, 'road network connectivity differs between A and B');
    const eA0 = { tech: eCivA.tech, culture: eCivA.culture, trade: eCivA.trade, pop: eCivA.pop };
    const eB0 = { tech: eCivB.tech, culture: eCivB.culture, trade: eCivB.trade, pop: eCivB.pop };
    ecoA._tickCivEconomy(eCivA);
    ecoB._tickCivEconomy(eCivB);
    assert.ok(eCivA.tech - eA0.tech > eCivB.tech - eB0.tech + 1e-9, 'roads boost tech growth (+6%)');
    assert.ok(eCivA.culture - eA0.culture > eCivB.culture - eB0.culture + 1e-9, 'roads boost culture growth (+6%)');
    assert.ok(eCivA.trade - eA0.trade > eCivB.trade - eB0.trade + 1e-9, 'roads boost trade');
    assert.ok(eCivA.pop >= eCivB.pop, 'roads do not reduce population growth');

    // Merchant round trip: force one arrival on a real warm-start merchant.
    const mSim = new Simulation(w);
    const allMerchants = mSim.cohorts.filter((c) => c.kind === 'merchant');
    assert.ok(allMerchants.length >= 1, 'warm start has active merchant caravans');
    const merchant = allMerchants.find((c) => {
      const dest = mSim.cities[c.targetCityId];
      return dest && dest.pop < dest.capacity * 1.04;
    }) || allMerchants[0];
    if (mSim.cities[merchant.targetCityId].pop >= mSim.cities[merchant.targetCityId].capacity * 1.05) {
      mSim.cities[merchant.targetCityId].pop = mSim.cities[merchant.targetCityId].capacity * 0.5;
    }
    const mCiv = mSim.civs[merchant.civId];
    const mDest = mSim.cities[merchant.targetCityId];
    const oldHome = merchant.homeCityId;
    const oldTarget = merchant.targetCityId;
    const oldCargo = merchant.cargo;
    const oldTrips = merchant.trips || 0;
    const mTrade = mCiv.trade;
    const mTech = mCiv.tech;
    const mCulture = mCiv.culture;
    const mPop = mDest.pop;
    const mTrips = mSim.agentStats.caravanTrips;
    const mDetail0 = mSim.getEntityDetails('cohort', merchant.id);
    checkEntityDetailsShape(mDetail0, 'merchant details', 'cohort');
    assert.equal(mDetail0.status, '이동 중');
    assert.equal(mDetail0.rows.find((r) => r.label === '출발 도시').value, mSim.cities[oldHome].name);
    // Arrival happens when the path collapses to the current position.
    merchant.path = [{ x: merchant.x + 0.01, y: merchant.y + 0.01 }];
    mSim._tickCohorts();
    assert.equal(merchant.homeCityId, oldTarget, 'merchant turns around: home ← old target');
    assert.equal(merchant.targetCityId, oldHome, 'merchant turns around: target ← old home');
    assert.notEqual(merchant.cargo, oldCargo, 'merchant rotates cargo after arrival');
    assert.ok(MERCHANT_CARGO.includes(merchant.cargo), 'rotated cargo is valid');
    assert.equal(merchant.trips, oldTrips + 1, 'merchant trip counter increments');
    assert.ok(mSim.agentStats.caravanTrips >= mTrips + 1, 'agentStats.caravanTrips increments (plus any other arrivals in the same step)');
    const tradeGain = mCiv.trade - mTrade;
    assert.ok(tradeGain >= TUNING.MERCHANT_TRADE_MIN - 1e-9, `merchant arrival adds at least +1 trade (${tradeGain.toFixed(2)}; includes simultaneous arrivals)`);
    assert.ok(mCiv.tech > mTech && mCiv.culture > mCulture, 'merchant arrival adds small tech & culture');
    assert.ok(mDest.pop > mPop && mDest.pop <= mDest.capacity * 1.05 + 1e-6, 'merchant arrival adds a little population within capacity');
    const lastPoint = merchant.path[merchant.path.length - 1];
    const newTarget = mSim.cities[merchant.targetCityId];
    assert.ok(Math.abs(lastPoint.x - (newTarget.x + 0.5)) < 1e-9 && Math.abs(lastPoint.y - (newTarget.y + 0.5)) < 1e-9, 'merchant return path heads to the swapped target city');
    // Spawn cap / per-city rule after more caravans move.
    mSim.tick(80);
    const merchantList = mSim.cohorts.filter((c) => c.kind === 'merchant');
    assert.ok(merchantList.length <= TUNING.MERCHANT_MAX, `merchant count respects global cap (${merchantList.length} <= ${TUNING.MERCHANT_MAX})`);
    assert.ok(TUNING.MERCHANT_MAX >= 40 && TUNING.MERCHANT_MAX <= 60, 'merchant cap tuning in 40..60');
    assert.ok(merchantList.length >= 3, 'caravans keep operating over time');
    const cityMerchantCount = new Map();
    for (const c of merchantList) {
      for (const cid of [c.homeCityId, c.targetCityId]) cityMerchantCount.set(cid, (cityMerchantCount.get(cid) || 0) + 1);
    }
    for (const [cid, n] of cityMerchantCount) assert.ok(n <= 1, `city ${cid} hosts at most one merchant (${n})`);

    // Ownership sync: transferring one endpoint removes the road + cohorts; transferring both re-owns it.
    const sync1 = new Simulation(w);
    const syncRoad1 = sync1.roads.find((r) => {
      const p = sync1.civs[r.civId];
      return r.status === 'active' && p && p.cityCount >= 3;
    });
    assert.ok(syncRoad1, 'setup: road in a 3+ city civ');
    const p1 = sync1.civs[syncRoad1.civId];
    const target1 = sync1.cities[syncRoad1.toCityId];
    const succ1 = sync1._createSuccessorCiv(p1, [target1], { legacy: false });
    sync1._recalcCiv(p1);
    assert.equal(sync1.getRoad(syncRoad1.id), null, 'road is removed when its endpoints get different owners');
    assert.equal(sync1.roads.includes(syncRoad1), false);
    assert.equal(sync1.cohorts.some((c) => c.targetRoadId === syncRoad1.id), false, 'cohorts tied to removed road are cleaned');
    assert.ok(sync1.buildings.filter((b) => b.cityId === target1.id).every((b) => b.civId === succ1.id), 'buildings of the ceded city follow the new owner');
    assert.equal(sync1.getEntityDetails('road', syncRoad1.id), null);
    checkState(sync1, w, 'after road split ownership', true, false);

    const sync2 = new Simulation(w);
    const syncRoad2 = sync2.roads.find((r) => {
      const p = sync2.civs[r.civId];
      return r.status === 'active' && p && p.cityCount >= 3 && r.toCityId !== p.capitalCityId && r.fromCityId !== p.capitalCityId;
    });
    assert.ok(syncRoad2, 'setup: road between two non-capital cities');
    const p2 = sync2.civs[syncRoad2.civId];
    const a2 = sync2.cities[syncRoad2.fromCityId];
    const b2 = sync2.cities[syncRoad2.toCityId];
    const succ2 = sync2._createSuccessorCiv(p2, [a2, b2], { legacy: false });
    sync2._recalcCiv(p2);
    assert.equal(sync2.getRoad(syncRoad2.id), syncRoad2, 'road survives when both endpoints move to the same new owner');
    assert.equal(syncRoad2.civId, succ2.id, 'road civId re-owned to the common new owner');
    assert.equal(syncRoad2.status, 'active');
    checkState(sync2, w, 'after road common-owner transfer', true, false);

    // Road lost while still under construction cleans its builder too.
    const sync3 = new Simulation(w, { warmStartYears: 0 });
    const p3 = sync3.getActiveCivs()[0];
    const extra3 = addRoadTestCity(sync3, w, p3);
    assert.ok(extra3);
    const road3 = sync3._startNextRoad(p3);
    assert.ok(road3 && road3.status === 'building');
    assert.ok(sync3.cohorts.some((c) => c.kind === 'builder' && c.targetRoadId === road3.id));
    sync3._createSuccessorCiv(p3, [extra3], { legacy: false });
    sync3._recalcCiv(p3);
    assert.equal(sync3.getRoad(road3.id), null, 'unfinished road is removed on border change');
    assert.equal(sync3.cohorts.some((c) => c.kind === 'builder' && c.targetRoadId === road3.id), false, 'builder cohort cleaned with unfinished road');
    checkState(sync3, w, 'after unfinished road removed', true, false);
  });

  function createCampaignScenario(seed = 70417) {
    const w = generateWorld(seed);
    const sim = new Simulation(w);
    let pair = null;
    let guard = 0;
    while (!pair && guard < 320) {
      if (guard > 0) sim.tick(1);
      guard += 1;
      const acts = sim.getActiveCivs();
      for (const A of acts) {
        for (const B of acts) {
          if (A.id === B.id) continue;
          const target = sim._pickConquestTarget(A, B, null);
          if (target && target.alive && target.ownerId === B.id) {
            pair = { A, B, target };
            break;
          }
        }
        if (pair) break;
      }
    }
    assert.ok(pair, `campaign scenario: reachable target exists within ${guard} years`);
    const { A: winner, B: loser, target } = pair;
    const popsBefore = new Map(winner.cityIds.map((cid) => [cid, sim.cities[cid].pop]));
    const acts = sim.getActiveCivs();
    const key = sim._pkey(winner.id, loser.id);
    if (!sim._wars.has(key)) {
      sim._declareWar(winner, loser, false, new Map(acts.map((c, i) => [c.id, i])), acts.length);
    }
    const war = sim._wars.get(key);
    assert.ok(war, 'campaign scenario: war exists');
    war.startYear = sim.year - 1;
    war.endBy = sim.year + 30;
    // Score sign is canonical (positive = war.a winning); make the chosen winner the favoured side.
    war.score = (winner.id === war.a ? 1 : -1) * (TUNING.CONQUEST_SCORE + 3);
    war.conquests = war.conquests || 0;
    const eventsBefore = sim.events.length;
    const statsBefore = sim.agentStats.campaigns;
    sim._tickWars();
    const army = sim.armies.find((a) => a.civId === winner.id && a.warKey === key);
    assert.ok(army, 'campaign scenario: _tickWars launches a real army');
    const src = sim.cities[army.homeCityId];
    const srcPopBefore = popsBefore.get(src.id);
    const levy = Math.min(
      TUNING.ARMY_LEVY_MAX,
      Math.max(
        TUNING.ARMY_LEVY_MIN,
        Math.round(srcPopBefore * TUNING.ARMY_LEVY_RATIO + winner.era * TUNING.ARMY_LEVY_ERA + TUNING.ARMY_LEVY_BASE),
      ),
    );
    return { w, sim, winner, loser, target, src, army, war, key, levy, srcPopBefore, eventsBefore, statsBefore, guard };
  }

  test('armies: score threshold launches a real campaign (no instant conquest), A* march, siege, capture, loot/buildings & return', () => {
    const w = lwWorld;
    const sNoWar = new Simulation(w, { warmStartYears: 0 });
    const noWarCivs = sNoWar.getActiveCivs();
    assert.equal(sNoWar._launchCampaign(noWarCivs[0], noWarCivs[1], { score: TUNING.CONQUEST_SCORE }), false, 'no campaign without an actual war');

    const sc = createCampaignScenario();
    const { sim, winner, loser, target, src, army, war, key, levy, srcPopBefore, eventsBefore, statsBefore } = sc;
    assert.equal(sim.agentStats.campaigns, statsBefore + 1, 'agentStats.campaigns incremented');
    assert.equal(sim.cities[target.id].ownerId, loser.id, 'no instant conquest when score reaches threshold');
    assert.equal(sim.events.slice(eventsBefore).filter((e) => e.type === 'conquest').length, 0, 'threshold launch emits no conquest yet');
    assert.ok(sim.events.slice(eventsBefore).some((e) => e.type === 'war' && e.title.startsWith('장군 ')), 'campaign launch emits a war event');
    assert.ok(war.endBy >= sim.year + 10, 'war endBy extended by at least 10y');
    assert.ok(war.score <= TUNING.CONQUEST_SCORE + 1e-9, `war score capped at threshold while campaign is active (${war.score})`);

    assert.equal(army.civId, winner.id);
    assert.equal(army.targetCivId, loser.id);
    assert.equal(army.targetCityId, target.id);
    assert.equal(army.homeCityId, src.id);
    assert.equal(army.warKey, key);
    assert.equal(army.strength, levy, `levy formula (${army.strength} === ${levy})`);
    assert.equal(army.initialStrength, levy);
    assert.ok(army.morale >= 0.5 && army.morale <= 1, 'initial morale 0.5..1');
    assert.equal(army.state, 'marching');
    assert.equal(army.battleId, null);
    assert.equal(army.createdYear, sim.year);
    assert.equal(army.pathIndex, 1);
    assert.equal(army.figures, Math.min(8, Math.max(4, Math.round(levy / 35))), 'figures = clamp(round(strength/35), 4, 8)');
    assert.ok(LEADER_NAMES.includes(army.leaderName), 'leader from LEADER_NAMES');
    assert.match(army.name, /^제\d+군단$/);
    assert.ok(army.speed >= TUNING.ARMY_SPEED_BASE - 1e-9, 'army speed set');
    assert.ok(Math.abs(src.pop - Math.max(30, srcPopBefore - levy * TUNING.ARMY_LEVY_COST)) < 1e-6, `source city pop decremented by levy*0.85 (${srcPopBefore.toFixed(1)} → ${src.pop.toFixed(1)})`);
    assert.ok(army.path.length >= 2, 'path has start and end');
    assert.ok(Math.abs(army.path[0].x - (src.x + 0.5)) < 1e-9 && Math.abs(army.path[0].y - (src.y + 0.5)) < 1e-9, 'path starts at source center');
    const lastWp = army.path[army.path.length - 1];
    assert.ok(Math.abs(lastWp.x - (target.x + 0.5)) < 1e-9 && Math.abs(lastWp.y - (target.y + 0.5)) < 1e-9, 'path ends at target center');
    for (let i = 1; i < army.path.length; i += 1) {
      const dx = Math.abs(army.path[i].x - army.path[i - 1].x);
      const dy = Math.abs(army.path[i].y - army.path[i - 1].y);
      assert.ok(dx <= 1 + 1e-9 && dy <= 1 + 1e-9 && dx + dy > 0, 'A* moves to an adjacent tile per step');
      assert.ok(Math.abs((army.path[i].x % 1) - 0.5) < 1e-9 && Math.abs((army.path[i].y % 1) - 0.5) < 1e-9, 'waypoints are tile centers');
    }
    const cornerPath = sim._findArmyPath(0, 0, sim.W - 1, sim.H - 1);
    assert.ok(Array.isArray(cornerPath) && cornerPath.length > 50, 'A* crosses the whole map with all tile types passable');
    assert.ok(Math.abs(cornerPath[0].x - 0.5) < 1e-9 && Math.abs(cornerPath[cornerPath.length - 1].x - (sim.W - 0.5)) < 1e-9, 'corner path endpoints');
    const launchEv = sim.events.slice(eventsBefore).find((e) => e.type === 'war' && e.title.startsWith('장군 '));
    assert.ok(launchEv && launchEv.title.includes(army.leaderName) && launchEv.title.includes(army.name) && launchEv.title.includes(target.name), 'launch event names general, army and target');
    assert.ok(launchEv.text.includes(String(levy)) && launchEv.text.includes(winner.name), 'launch text includes levy and civilization');
    assert.equal(launchEv.importance, 2);
    assert.equal(sim.getEntityDetails('army', army.id).status, '행군 중');
    checkEntityDetailsShape(sim.getEntityDetails('army', army.id), 'marching army details', 'army');
    assert.equal(sim._launchCampaign(winner, loser, war), false, 'a second campaign in the same war direction is refused while one is active');
    const peaceBefore = sim.events.filter((e) => e.type === 'peace').length;
    war.endBy = sim.year;
    sim._tickWars();
    assert.ok(sim._wars.has(key), 'active campaign defers peace even past endBy');
    assert.equal(sim.events.filter((e) => e.type === 'peace').length, peaceBefore, 'no peace event during active campaign');
    war.endBy = sim.year + 20;

    army.strength = Math.max(army.strength, 420);
    army.initialStrength = army.strength;
    const startPos = { x: army.x, y: army.y };
    let moved = false;
    let guard = 0;
    while (army.state === 'marching' && guard < 40) {
      sim._tickArmies();
      guard += 1;
      if (!sim.armies.includes(army)) break;
      if (army.x !== startPos.x || army.y !== startPos.y) moved = true;
    }
    assert.ok(moved, 'army actually moved along its path');
    assert.equal(army.state, 'sieging', 'army begins siege on arrival');
    assert.ok(army.battleId !== null, 'army.battleId set when besieging');
    const battle = sim.getBattle(army.battleId);
    assert.ok(battle, 'battle created');
    assert.equal(battle.armyId, army.id);
    assert.equal(battle.attackerCivId, winner.id);
    assert.equal(battle.defenderCivId, loser.id);
    assert.equal(battle.cityId, target.id);
    assert.equal(battle.progress, 0);
    assert.equal(battle.years, 0);
    assert.equal(battle.atkStart, army.strength);
    assert.ok(battle.defStart > 0);
    assert.equal(Math.floor(battle.x), target.x);
    assert.equal(Math.floor(battle.y), target.y);
    assert.ok(target.underSiege && target.underSiege.attackerCivId === winner.id && target.underSiege.armyId === army.id && target.underSiege.leaderName === army.leaderName, 'city.underSiege populated');
    checkEntityDetailsShape(sim.getEntityDetails('army', army.id), 'sieging army details', 'army');
    assert.equal(sim.getEntityDetails('army', army.id).status, '공성 중');
    assert.equal(sim.getEntityDetails('army', army.id).progress.label, '공성 진행률');
    const bDetails = sim.getEntityDetails('battle', battle.id);
    checkEntityDetailsShape(bDetails, 'battle details', 'battle');
    assert.equal(bDetails.status, '공성 중');
    assert.equal(bDetails.leaderName, army.leaderName);
    const bByArmy = sim.getEntityDetails('battle', army.id);
    assert.ok(bByArmy && bByArmy.id === battle.id, 'getEntityDetails("battle", armyId) resolves the active battle');

    const prog0 = battle.progress;
    const str0 = army.strength;
    const pop0 = target.pop;
    sim._tickArmies();
    assert.equal(army.state, 'sieging', 'battle should still be running after the first round');
    assert.ok(battle.progress > prog0, 'siege progress increases each round');
    assert.ok(army.strength < str0, 'attacker loses troops in siege');
    assert.ok(target.pop < pop0, 'siege inflicts civilian/population damage');
    assert.equal(battle.years, 1, 'battle.years increments');
    assert.ok(army.morale >= 0.5 && army.morale <= 1, 'morale stays in 0.5..1');
    assert.ok(Math.abs(target.underSiege.progress - Math.min(1, battle.progress)) < 1e-9, 'underSiege.progress tracks battle');

    const activeBldBefore = sim.buildings.filter((b) => b.cityId === target.id && b.status === 'active').length;
    const dmgBefore = sim.agentStats.buildingsDamaged;
    const stormedBefore = sim.agentStats.citiesStormed;
    const wonBefore = sim.agentStats.campaignsWon;
    const conqBefore = sim.events.filter((e) => e.type === 'conquest').length;
    const sign = war.a === winner.id ? 1 : -1;
    let lastScoreBefore = war.score;
    let rounds = 0;
    while (sim.cities[target.id].ownerId === loser.id && rounds < 16) {
      lastScoreBefore = war.score;
      sim._tickArmies();
      rounds += 1;
    }
    assert.equal(sim.cities[target.id].ownerId, winner.id, 'city is captured only after siege rounds');
    assert.ok(rounds >= 1 && rounds < 15, `capture happened after several rounds (${rounds})`);
    assert.equal(target.lastOwnerId, loser.id);
    assert.equal(target.capturedYear, sim.year, 'capturedYear recorded');
    assert.equal(target.underSiege, null, 'underSiege cleared after capture');
    assert.equal(sim.getBattle(battle.id), null, 'battle removed after capture');
    assert.equal(sim.agentStats.citiesStormed, stormedBefore + 1);
    assert.equal(sim.agentStats.campaignsWon, wonBefore + 1);
    assert.equal(sim.events.filter((e) => e.type === 'conquest').length, conqBefore + 1);
    if (activeBldBefore > 0) {
      assert.ok(sim.agentStats.buildingsDamaged > dmgBefore, 'some active buildings are damaged/ruined on capture');
      assert.ok(sim.buildings.some((b) => b.cityId === target.id && (b.status === 'damaged' || b.status === 'ruined')), 'captured city has damaged/ruined building(s)');
    }
    assert.ok(sim.buildings.filter((b) => b.cityId === target.id).every((b) => b.civId === winner.id), 'buildings follow captured city owner');
    assert.ok(target.unrest >= TUNING.UNREST_CAPTURE_BONUS - 1e-9, `captured city unrest rises (${target.unrest})`);
    const expectedScoreVal = lastScoreBefore - sign * TUNING.CONQUEST_SCORE;
    const expectedMag = Math.round(Math.abs(expectedScoreVal) * 100) / 100;
    const expectedScore = expectedMag === 0 ? 0 : Math.sign(expectedScoreVal) * expectedMag;
    assert.ok(Math.abs(war.score - expectedScore) < 0.011, `capture subtracts CONQUEST_SCORE toward the winner (${war.score} vs ${expectedScore})`);
    const conqEv = sim.events.filter((e) => e.type === 'conquest' && e.cityId === target.id).slice(-1)[0];
    assert.ok(conqEv, 'conquest event emitted');
    assert.ok(conqEv.title.includes('장군') && conqEv.title.includes(army.leaderName) && conqEv.title.includes(army.name) && conqEv.title.includes(target.name), `conquest event names general/army/city: ${conqEv.title}`);
    assert.ok(conqEv.text.includes(army.leaderName) && conqEv.text.includes(target.name), 'conquest text names general & city');
    assert.ok(conqEv.involved.includes(winner.id) && conqEv.involved.includes(loser.id));

    if (sim.armies.includes(army)) {
      assert.equal(army.state, 'returning', 'army turns home after capture');
      assert.equal(army.battleId, null);
      checkEntityDetailsShape(sim.getEntityDetails('army', army.id), 'returning army details', 'army');
      assert.equal(sim.getEntityDetails('army', army.id).status, '귀환 중');
    }
    const home = sim.cities[army.homeCityId];
    sim._recalcCityCapacity(home, winner);
    const homePopBefore = home.pop;
    const homeCap = home.capacity * 1.05;
    const back = Math.floor(army.strength * TUNING.ARMY_RETURN_FRACTION);
    let retGuard = 0;
    while (sim.armies.includes(army) && retGuard < 50) {
      sim._tickArmies();
      retGuard += 1;
    }
    assert.equal(sim.armies.includes(army), false, 'army removed after returning home');
    assert.equal(sim.getArmy(army.id), null);
    assert.equal(sim.getEntityDetails('army', army.id), null);
    const expectedHomePop = homePopBefore + back <= homeCap ? homePopBefore + back : Math.max(homePopBefore, homeCap);
    assert.ok(Math.abs(home.pop - expectedHomePop) < 1e-6, `half of surviving troops return to home population (${home.pop} vs ${expectedHomePop})`);
    checkState(sim, w, 'after army capture + return', true, false);
    const anyCityBld = sim.buildings.find((b) => b.cityId === target.id);
    if (anyCityBld) checkEntityDetailsShape(sim.getEntityDetails('building', anyCityBld.id), 'post-conquest building details', 'building');
  });

  test('armies: retreat on weakness and stalemate (war score shifts, failure event, return), and peace sends armies home', () => {
    const w = lwWorld;
    const helperMarchToSiege = (sc) => {
      let g = 0;
      while (sc.army.state === 'marching' && g < 40) {
        sc.sim._tickArmies();
        g += 1;
      }
      assert.equal(sc.army.state, 'sieging', 'helper: army reaches siege');
      return sc.sim.getBattle(sc.army.battleId);
    };

    const scA = createCampaignScenario();
    const battleA = helperMarchToSiege(scA);
    const signA = scA.war.a === scA.winner.id ? 1 : -1;
    scA.army.strength = 25;
    scA.army.initialStrength = 100;
    const lostBeforeA = scA.sim.agentStats.campaignsLost;
    const failEvBeforeA = scA.sim.events.filter((e) => e.type === 'war' && e.title.startsWith('원정 실패 — ')).length;
    const scoreBeforeA = scA.war.score;
    let gA = 0;
    while (scA.army.state === 'sieging' && gA < 6) {
      scA.sim._tickArmies();
      gA += 1;
    }
    assert.equal(scA.army.state, 'returning', 'weakened army retreats');
    assert.equal(scA.army.battleId, null);
    assert.equal(scA.sim.getBattle(battleA.id), null, 'retreat removes the battle');
    assert.equal(scA.target.underSiege, null, 'retreat clears city.underSiege');
    assert.equal(scA.sim.agentStats.campaignsLost, lostBeforeA + 1, 'campaignsLost incremented on retreat');
    const failA = scA.sim.events.filter((e) => e.type === 'war' && e.title.startsWith('원정 실패 — '));
    assert.equal(failA.length, failEvBeforeA + 1, 'retreat emits one war failure event');
    const failEvA = failA[failA.length - 1];
    assert.equal(failEvA.importance, 2);
    assert.ok(failEvA.title.includes(scA.army.leaderName) && failEvA.title.includes(scA.army.name) && failEvA.title.includes(scA.target.name), 'failure event names general, army, city');
    assert.deepEqual(failEvA.involved, [scA.winner.id, scA.loser.id]);
    const expA = scoreBeforeA - signA * TUNING.SIEGE_RETREAT_LOSS;
    const expAMag = Math.round(Math.abs(expA) * 100) / 100;
    assert.ok(Math.abs(scA.war.score - (expAMag === 0 ? 0 : Math.sign(expA) * expAMag)) < 0.011, `retreat shifts war score toward the loser (${scA.war.score} vs ${expA})`);
    checkEntityDetailsShape(scA.sim.getEntityDetails('army', scA.army.id), 'retreating army details', 'army');
    assert.equal(scA.sim.getEntityDetails('army', scA.army.id).status, '귀환 중');
    let gA2 = 0;
    while (scA.sim.armies.includes(scA.army) && gA2 < 50) {
      scA.sim._tickArmies();
      gA2 += 1;
    }
    assert.equal(scA.sim.armies.includes(scA.army), false, 'retreated army eventually returns and disbands');
    checkState(scA.sim, w, 'after weak retreat', true, false);

    const scB = createCampaignScenario();
    const battleB = helperMarchToSiege(scB);
    scB.army.strength = Math.max(scB.army.strength, 420);
    scB.army.initialStrength = scB.army.strength;
    battleB.progress = 0;
    battleB.years = TUNING.SIEGE_MAX_YEARS;
    scB.target.underSiege.progress = 0;
    const signB = scB.war.a === scB.winner.id ? 1 : -1;
    const lostBeforeB = scB.sim.agentStats.campaignsLost;
    const scoreBeforeB = scB.war.score;
    scB.sim._tickArmies();
    assert.equal(scB.army.state, 'returning', 'stalled siege retreats');
    assert.equal(scB.sim.agentStats.campaignsLost, lostBeforeB + 1);
    assert.equal(scB.sim.getBattle(battleB.id), null);
    assert.equal(scB.target.underSiege, null);
    assert.ok(scB.sim.events.some((e) => e.type === 'war' && e.title.startsWith('원정 실패 — ') && e.title.includes(scB.target.name)), 'stalemate failure event');
    const expB = scoreBeforeB - signB * TUNING.SIEGE_RETREAT_LOSS;
    const expBMag = Math.round(Math.abs(expB) * 100) / 100;
    assert.ok(Math.abs(scB.war.score - (expBMag === 0 ? 0 : Math.sign(expB) * expBMag)) < 0.011, 'stalemate retreat shifts war score');

    const scP = createCampaignScenario();
    const battleP = helperMarchToSiege(scP);
    const lostBeforeP = scP.sim.agentStats.campaignsLost;
    const failureBeforeP = scP.sim.events.filter((e) => e.type === 'war' && e.title.startsWith('원정 실패 — ')).length;
    const peaceBeforeP = scP.sim.events.filter((e) => e.type === 'peace').length;
    scP.sim._makePeace(scP.war, '중재');
    assert.equal(scP.sim._wars.has(scP.key), false, 'peace removes the war');
    assert.equal(scP.sim.events.filter((e) => e.type === 'peace').length, peaceBeforeP + 1, 'peace event emitted');
    assert.equal(scP.sim.getBattle(battleP.id), null, 'peace removes the battle');
    assert.equal(scP.target.underSiege, null, 'peace clears siege state');
    assert.equal(scP.army.state, 'returning', 'peace turns the army home');
    assert.equal(scP.army.battleId, null);
    assert.equal(scP.sim.agentStats.campaignsLost, lostBeforeP, 'peace does not count as a failed campaign');
    assert.equal(scP.sim.events.filter((e) => e.type === 'war' && e.title.startsWith('원정 실패 — ')).length, failureBeforeP, 'peace emits no failure event');
    const truceUntilP = scP.sim._truce.get(scP.key);
    assert.ok(truceUntilP >= scP.sim.year + 30, 'arbitrated peace gives a long truce');
    checkEntityDetailsShape(scP.sim.getEntityDetails('army', scP.army.id), 'peace-returning army details', 'army');
    assert.equal(scP.sim.getEntityDetails('army', scP.army.id).status, '귀환 중');
    let gP = 0;
    while (scP.sim.armies.includes(scP.army) && gP < 50) {
      scP.sim._tickArmies();
      gP += 1;
    }
    assert.equal(scP.sim.armies.includes(scP.army), false, 'peace-returned army disbands at home');
    checkState(scP.sim, w, 'after peace return', true, false);
  });

  test('unrest: real causes & relief (captured city, war fatigue, low stability, temple, calamity, siege, overcrowding, overextension)', () => {
    const w = lwWorld;
    const s1 = new Simulation(w);
    const pickCity = (sim, civ) => sim.cities[civ.cityIds.find((cid) => {
      const c = sim.cities[cid];
      return !c.isCapital && sim.buildings.some((b) => b.cityId === c.id && b.type === 'temple' && b.status === 'active');
    })];
    const civ1 = s1.getActiveCivs().find((c) => !!pickCity(s1, c));
    assert.ok(civ1, 'setup: a non-capital city with active temple exists');
    const city1 = pickCity(s1, civ1);
    const someOtherCiv = s1.getActiveCivs().find((c) => c.id !== civ1.id);
    city1.capturedYear = s1.year;
    city1.lastOwnerId = someOtherCiv.id;
    city1.unrest = 0;
    s1._tickUnrest(civ1);
    const capReasons = city1.unrestReasons.join(' | ');
    assert.ok(city1.unrestReasons.some((r) => r.startsWith('정복지의 불만 +')), `captured city reason appears: ${capReasons}`);
    const capVal = Number(city1.unrestReasons.find((r) => r.startsWith('정복지의 불만 +')).split('+')[1]);
    assert.ok(capVal >= 24 && capVal <= 25, `captured-city unrest ≈ +25 (${capVal})`);
    assert.ok(city1.unrestReasons.some((r) => r.startsWith('사원의 위안 -')), `temple relief reason appears: ${capReasons}`);
    assert.ok(city1.unrestReasons.length <= 4, 'unrestReasons max 4');
    const temple = s1.buildings.find((b) => b.cityId === city1.id && b.type === 'temple' && b.status === 'active');
    const beforeDamage = city1.unrest;
    s1._damageBuilding(temple, false);
    s1._tickUnrest(civ1);
    assert.ok(city1.unrest >= beforeDamage + 3, `damaged temple raises unrest (${beforeDamage} → ${city1.unrest})`);
    assert.ok(city1.unrestReasons.every((r) => typeof r === 'string' && r.length > 0));
    s1._damageBuilding(temple, true);
    s1._tickUnrest(civ1);
    assert.ok(city1.unrest >= beforeDamage + 7, `ruined temple removes relief (${beforeDamage} → ${city1.unrest})`);

    const s2 = new Simulation(w);
    const civ2 = s2.getActiveCivs()[0];
    const cap2 = s2.cities[civ2.capitalCityId];
    civ2.stability = 90;
    s2._tickUnrest(civ2);
    const calmUnrest = cap2.unrest;
    civ2.stability = 25;
    s2._tickUnrest(civ2);
    assert.ok(cap2.unrestReasons.some((r) => r.startsWith('낮은 안정 +')), `low stability reason appears (${cap2.unrestReasons.join(' | ')})`);
    assert.ok(cap2.unrest > calmUnrest, 'low stability raises unrest');
    const other2 = s2.getActiveCivs().find((c) => c.id !== civ2.id);
    const key2 = s2._pkey(civ2.id, other2.id);
    if (!s2._wars.has(key2)) {
      const acts2 = s2.getActiveCivs();
      s2._declareWar(civ2, other2, false, new Map(acts2.map((c, i) => [c.id, i])), acts2.length);
    }
    const war2 = s2._wars.get(key2);
    war2.startYear = s2.year - 12;
    s2._syncWars(civ2);
    s2._tickUnrest(civ2);
    assert.ok(cap2.unrestReasons.some((r) => r.startsWith('전쟁 피로 +')), `war fatigue reason appears (${cap2.unrestReasons.join(' | ')})`);
    const warUnrest = cap2.unrest;
    cap2.calUntil = s2.year + 3;
    cap2.underSiege = { attackerCivId: other2.id, armyId: 999, leaderName: '시험', progress: 0.2 };
    s2._tickUnrest(civ2);
    assert.ok(cap2.unrestReasons.some((r) => r.startsWith('재앙의 상흔 +')), `calamity reason appears (${cap2.unrestReasons.join(' | ')})`);
    assert.ok(cap2.unrest > warUnrest, 'calamity/siege raise unrest');
    assert.ok(cap2.unrestReasons.length <= 4, 'reasons capped at 4');

    const s3 = new Simulation(w);
    const civ3 = s3.getActiveCivs()[0];
    const cap3 = s3.cities[civ3.capitalCityId];
    cap3.pop = cap3.capacity * 1.04;
    s3._tickUnrest(civ3);
    assert.ok(cap3.unrestReasons.some((r) => r.startsWith('인구 과밀 +')), `overcrowding reason appears (${cap3.unrestReasons.join(' | ')})`);
    const savedLand = civ3.land;
    civ3.land = Math.ceil(s3._adminCapacity(civ3) * 1.5);
    s3._tickUnrest(civ3);
    assert.ok(cap3.unrestReasons.some((r) => r.startsWith('과팽창 +')), `overextension reason appears (${cap3.unrestReasons.join(' | ')})`);
    assert.ok(cap3.unrestReasons.length <= 4 && cap3.unrestReasons.every((r) => typeof r === 'string' && /[+-]\d+$/.test(r)), 'reasons remain formatted inspector strings');
    civ3.land = savedLand;

    const s4 = new Simulation(w);
    const plain = new Simulation(w);
    const civ4 = s4.getActiveCivs()[0];
    const pCiv = plain.civs[civ4.id];
    const cap4 = s4.cities[civ4.capitalCityId];
    const pCap = plain.cities[cap4.id];
    const other4 = s4.getActiveCivs()[1];
    const otherP = plain.getActiveCivs().find((c) => c.id === other4.id);
    civ4.stability = 80;
    pCiv.stability = 80;
    cap4.capturedYear = s4.year;
    cap4.lastOwnerId = other4.id;
    pCap.capturedYear = plain.year;
    pCap.lastOwnerId = otherP.id;
    plain._tickUnrest(pCiv);
    const plainUnrest = pCap.unrest;
    civ4.stability = 95;
    civ4.goldenAgeUntil = s4.year + 5;
    civ4._blessUntil = s4.year + 5;
    s4._tickUnrest(civ4);
    assert.ok(cap4.unrest < plainUnrest, `golden age/blessing/high stability reduce unrest (${cap4.unrest} < ${plainUnrest})`);
    assert.ok(cap4.unrestReasons.every((r) => typeof r === 'string'), 'reasons strings');
  });

  test('rebellions: cooldown-gated rebel cohort → arrival founds a one-city polity (no near-city grouping), eases parent burden, truce & synced entities', () => {
    const w = lwWorld;
    const sim = new Simulation(w);
    const parent = sim.getActiveCivs().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    assert.ok(parent.cityCount >= 3, 'setup: parent has 3+ cities');
    let target = null;
    let nearCity = null;
    for (const aid of parent.cityIds) {
      for (const bid of parent.cityIds) {
        if (aid === bid) continue;
        const a = sim.cities[aid];
        const b = sim.cities[bid];
        if (Math.hypot(a.x - b.x, a.y - b.y) <= TUNING.REBEL_NEAR_CITY_DIST) {
          target = a;
          nearCity = b;
          break;
        }
      }
      if (target) break;
    }
    assert.ok(target && nearCity, 'setup: parent has two cities within 6 tiles');
    for (const cid of parent.cityIds) sim.cities[cid].unrest = 0;
    target.unrest = 90;
    nearCity.unrest = 70;
    const parentStabBefore = parent.stability;
    const activeBefore = sim.getActiveCivs().length;
    const civCountBefore = sim.civs.length;
    const rebBefore = sim.agentStats.rebellions;
    const evBefore = sim.events.length;
    sim._tickRebellions();
    const rebels = sim.cohorts.filter((c) => c.kind === 'rebel');
    assert.equal(rebels.length, 1, 'one rebel cohort spawned for the high-unrest city');
    const rebel = rebels[0];
    assert.equal(rebel.civId, parent.id);
    assert.equal(rebel.targetCityId, target.id);
    assert.equal(rebel.homeCityId, target.id);
    assert.equal(rebel.label, '반란 민병대');
    assert.equal(rebel.cargo, '민병대');
    assert.ok(LEADER_NAMES.includes(rebel.leaderName), 'rebel leader from LEADER_NAMES');
    assert.ok(rebel.figures >= 4 && rebel.figures <= 6, 'rebel figures 4..6');
    assert.ok(rebel.count >= 100 && rebel.count <= 300, 'rebel count 100..300');
    assert.ok(rebel.speed >= 1.5 - 1e-9 && rebel.speed <= 1.8 + 1e-9, 'rebel speed 1.5..1.8');
    assert.equal(rebel.state, 'travel');
    const startDist = Math.hypot(rebel.x - (target.x + 0.5), rebel.y - (target.y + 0.5));
    assert.ok(startDist >= TUNING.REBEL_SPAWN_RADIUS_MIN - 0.15 && startDist <= TUNING.REBEL_SPAWN_RADIUS_MAX + 0.15, `rebel spawns 2..4 tiles outside the city (${startDist.toFixed(2)})`);
    assert.equal(w.land[Math.floor(rebel.y) * sim.W + Math.floor(rebel.x)], 1, 'rebel spawn point is on land');
    assert.equal(rebel.path.length, 1);
    assert.ok(Math.abs(rebel.path[0].x - (target.x + 0.5)) < 1e-9 && Math.abs(rebel.path[0].y - (target.y + 0.5)) < 1e-9, 'rebel path targets the city center');
    assert.equal(sim.civs.length, civCountBefore, 'no new civ yet while the rebel is marching');
    assert.equal(sim.getActiveCivs().length, activeBefore);
    assert.equal(sim.agentStats.rebellions, rebBefore);
    const cooldown = sim._rebellionCooldownUntil.get(parent.id);
    assert.ok(cooldown >= sim.year + TUNING.REBEL_COOLDOWN_MIN && cooldown <= sim.year + TUNING.REBEL_COOLDOWN_MAX, 'per-civ rebellion cooldown 25..35y set at spawn');
    checkEntityDetailsShape(sim.getEntityDetails('cohort', rebel.id), 'rebel cohort details (marching)', 'cohort');
    assert.equal(sim.getEntityDetails('cohort', rebel.id).status, '행군 중');
    assert.equal(sim.getEntityDetails('cohort', rebel.id).leaderName, rebel.leaderName);
    sim._tickRebellions();
    assert.equal(sim.cohorts.filter((c) => c.kind === 'rebel').length, 1, 'no duplicate rebel cohort while one exists/cooldown');
    let marchGuard = 0;
    while (rebel.state === 'travel' && marchGuard < 6) {
      sim._tickCohorts();
      marchGuard += 1;
    }
    assert.equal(rebel.state, 'working', 'rebel reaches the city and occupies it');
    assert.equal(rebel.path.length, 0);
    assert.ok(Math.abs(rebel.x - (target.x + 0.5)) < 1e-9 && Math.abs(rebel.y - (target.y + 0.5)) < 1e-9);
    checkEntityDetailsShape(sim.getEntityDetails('cohort', rebel.id), 'rebel cohort details (occupying)', 'cohort');
    assert.equal(sim.getEntityDetails('cohort', rebel.id).status, '점거 중');

    const parentTech = parent.tech;
    const parentCulture = parent.culture;
    const parentCityIdsBefore = parent.cityIds.slice();
    const parentCitiesBefore = parent.cityCount;
    const targetPopBefore = target.pop;
    sim._tickRebellions();
    assert.equal(sim.cohorts.some((c) => c.kind === 'rebel'), false, 'rebel cohort removed after founding the new polity');
    assert.equal(sim.getEntityDetails('cohort', rebel.id), null);
    assert.equal(sim.civs.length, civCountBefore + 1, 'one new civilization created');
    const nc = sim.civs[sim.civs.length - 1];
    assert.equal(nc.alive, true);
    assert.equal(nc.bornYear, sim.year);
    assert.equal(nc.predecessorId, null);
    assert.deepEqual(nc.successorIds, []);
    assert.deepEqual(nc.heirIds, []);
    assert.equal(nc.founderLeader, rebel.leaderName, 'new civ records founderLeader');
    assert.equal(nc.cityCount, 1, 'only the target city leaves; nearby high-unrest city is not grouped');
    assert.deepEqual(nc.cityIds, [target.id]);
    assert.equal(parent.alive, true);
    assert.equal(parent.cityCount, parentCitiesBefore - 1, 'parent loses exactly one city');
    assert.equal(parent.cityIds.length, parentCityIdsBefore.length - 1);
    assert.equal(parent.cityIds.includes(target.id), false);
    assert.equal(parent.cityIds.includes(nearCity.id), true, 'nearby city stays with parent');
    assert.equal(nearCity.unrest, Math.max(0, 70 - TUNING.REBEL_RELIEF_UNREST), 'remaining city unrest eases slightly after breakaway');
    assert.ok(nc.tech / parentTech >= TUNING.REBEL_TECH_MIN - 1e-9 && nc.tech / parentTech <= TUNING.REBEL_TECH_MAX + 1e-9, `rebel tech ratio 0.68..0.80 (${(nc.tech / parentTech).toFixed(3)})`);
    assert.ok(nc.culture / parentCulture >= TUNING.REBEL_CULTURE_MIN - 1e-9 && nc.culture / parentCulture <= TUNING.REBEL_CULTURE_MAX + 1e-9, `rebel culture ratio 0.35..0.45 (${(nc.culture / parentCulture).toFixed(3)})`);
    assert.ok(nc.stability >= TUNING.REBEL_STAB_MIN - 1e-9 && nc.stability <= TUNING.REBEL_STAB_MAX + 1e-9, 'rebel stability 54..64');
    assert.ok(nc._graceUntil - sim.year >= TUNING.REBEL_GRACE_MIN && nc._graceUntil - sim.year <= TUNING.REBEL_GRACE_MAX, 'rebel grace 15..22y');
    assert.ok(parent.inCrisis === false, 'normal (non-crisis) parent used for normal cooldown check');
    assert.ok(Math.abs(parent.stability - Math.min(100, parentStabBefore + TUNING.REBEL_RELIEF_STAB)) < 1e-9, `parent stability eases by +${TUNING.REBEL_RELIEF_STAB} instead of a punitive hit (${parentStabBefore} → ${parent.stability})`);
    assert.ok(parent.capitalCityId >= 0 && sim.cities[parent.capitalCityId].alive && sim.cities[parent.capitalCityId].ownerId === parent.id, 'parent retains a valid capital');
    const keyPN = sim._pkey(parent.id, nc.id);
    const truce = sim._truce.get(keyPN);
    assert.ok(truce >= sim.year + TUNING.REBEL_TRUCE_MIN && truce <= sim.year + TUNING.REBEL_TRUCE_MIN + TUNING.REBEL_TRUCE_RANGE, 'truce 25..35y with parent');
    assert.equal(sim._getRelation(parent.id, nc.id), TUNING.REBEL_RELATION, 'relation -18 with parent');
    for (const cid of nc.cityIds) {
      const c = sim.cities[cid];
      assert.equal(c.ownerId, nc.id);
      assert.equal(c.lastOwnerId, parent.id);
      assert.equal(c.capturedYear, null);
      assert.equal(c.unrest, TUNING.REBEL_UNREST_AFTER, 'ceded city unrest eased to 25');
      assert.ok(sim.buildings.filter((b) => b.cityId === cid).every((b) => b.civId === nc.id), 'buildings of ceded cities now belong to the new polity');
    }
    const expPopLo = Math.max(1, Math.min(targetPopBefore * TUNING.REBEL_POP_MIN, target.capacity));
    const expPopHi = Math.max(1, Math.min(targetPopBefore * TUNING.REBEL_POP_MAX, target.capacity));
    assert.ok(target.pop >= expPopLo - 1e-6 && target.pop <= expPopHi + 1e-6, `rebel popFactor 0.94..0.98 applied then clamped (${target.pop} vs ${expPopLo}..${expPopHi})`);
    assert.equal(sim.agentStats.rebellions, rebBefore + 1, 'agentStats.rebellions incremented');
    const newEvs = sim.events.slice(evBefore);
    assert.equal(newEvs.length, 1, 'exactly one event emitted by the uprising');
    const ev = newEvs[0];
    assert.equal(ev.type, 'independence');
    assert.ok(ev.title.startsWith('봉기 — '), `uprising title: ${ev.title}`);
    assert.ok(ev.title.includes(rebel.leaderName) && ev.title.includes(target.name) && ev.title.includes(nc.name) && ev.title.includes('새 나라'), 'uprising title includes leader, city, new polity');
    assert.ok(ev.title.length <= 80 && ev.text.length <= 200, 'uprising text lengths within limits');
    assert.ok(ev.text.includes('시민군') && ev.text.includes('새 나라') && ev.text.includes(parent.name) && ev.text.includes('한 도시를 잃고'), 'uprising text natural and expresses single-city loss');
    assert.deepEqual(ev.involved, [parent.id, nc.id]);
    assert.equal(ev.cityId, target.id);
    assert.equal(ev.x, target.x);
    assert.equal(ev.y, target.y);
    assert.ok(ev.importance === 2 || ev.importance === 3);
    for (const r of sim.roads) {
      const a = sim.cities[r.fromCityId];
      const b = sim.cities[r.toCityId];
      assert.equal(a.ownerId, b.ownerId, 'no road crosses the new border');
      assert.equal(r.civId, a.ownerId);
    }
    assert.equal(sim.cohorts.some((c) => c.kind === 'builder' && c.civId === parent.id && nc.cityIds.includes(c.homeCityId)), false, 'cohorts tied to ceded cities cleaned');
    checkState(sim, w, 'after scripted rebellion', true, false);
  });

  test('rebellions: dissolve (slot/city lost) without new civ, and legacy random independence is never called', () => {
    const w = lwWorld;
    const sSlot = new Simulation(w);
    const pSlot = sSlot.getActiveCivs().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    const tSlot = sSlot.cities[pSlot.cityIds.find((cid) => !sSlot.cities[cid].isCapital) || pSlot.cityIds[0]];
    for (const cid of pSlot.cityIds) sSlot.cities[cid].unrest = 0;
    tSlot.unrest = 90;
    sSlot._tickRebellions();
    assert.equal(sSlot.cohorts.filter((c) => c.kind === 'rebel').length, 1, 'setup: rebel spawned');
    const rebelSlot = sSlot.cohorts.find((c) => c.kind === 'rebel');
    const stabBefore = pSlot.stability;
    const rebBefore = sSlot.agentStats.rebellions;
    const civsBefore = sSlot.civs.length;
    sSlot.getActiveCivs = () => new Array(MAX_ACTIVE_CIVS).fill(pSlot);
    try {
      sSlot._tickRebellions();
    } finally {
      delete sSlot.getActiveCivs;
    }
    assert.equal(sSlot.cohorts.filter((c) => c.kind === 'rebel').length, 0, 'rebel dissolves when no active slot exists');
    assert.equal(sSlot.civs.length, civsBefore, 'no civ created when no slot is available');
    assert.equal(sSlot.agentStats.rebellions, rebBefore, 'agentStats.rebellions does not count dissolved rebels');
    assert.ok(Math.abs(pSlot.stability - Math.max(0, stabBefore - TUNING.REBEL_DISSOLVE_STAB)) < 1e-9, 'dissolved rebel costs parent stability -2');
    assert.equal(sSlot.getCohort(rebelSlot.id), null);
    checkState(sSlot, w, 'after slot-loss rebel dissolve', true, false);

    const sLost = new Simulation(w);
    const pLost = sLost.getActiveCivs().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    const tLost = sLost.cities[pLost.cityIds.find((cid) => !sLost.cities[cid].isCapital) || pLost.cityIds[0]];
    for (const cid of pLost.cityIds) sLost.cities[cid].unrest = 0;
    tLost.unrest = 90;
    sLost._tickRebellions();
    assert.equal(sLost.cohorts.filter((c) => c.kind === 'rebel').length, 1);
    const stabLost = pLost.stability;
    const rebLost = sLost.agentStats.rebellions;
    const lc = sLost._createSuccessorCiv(pLost, [tLost], { legacy: false });
    sLost._recalcCiv(pLost);
    assert.equal(sLost.cohorts.filter((c) => c.kind === 'rebel').length, 0, 'rebel dissolves when its target city leaves the parent');
    assert.equal(sLost.agentStats.rebellions, rebLost, 'no uprising counted');
    assert.ok(Math.abs(pLost.stability - Math.max(0, stabLost - TUNING.REBEL_DISSOLVE_STAB)) < 1e-9, 'lost-city dissolve costs parent stability -2');
    assert.equal(lc.alive, true);
    checkState(sLost, w, 'after lost-city rebel dissolve', true, false);

    const sNoInd = new Simulation(w);
    let called = 0;
    sNoInd._checkIndependence = () => { called += 1; return false; };
    sNoInd.tick(150);
    assert.equal(called, 0, 'legacy random _checkIndependence is never invoked from ticks');
    checkState(sNoInd, w, 'after no-independence run', true);
  });

  test('getEntityDetails: all kinds are inspector-ready; removed/unknown lookups return null', () => {
    const w = lwWorld;
    const sim = new Simulation(w);
    const bActive = sim.buildings.find((b) => b.status === 'active');
    const dB = sim.getEntityDetails('building', bActive.id);
    checkEntityDetailsShape(dB, 'building details', 'building');
    assert.equal(dB.status, '활성');
    assert.equal(dB.statusKind, 'ok');
    assert.equal(dB.progress, null);
    assert.ok(dB.title.length > 0 && dB.rows.some((r) => r.label === '현재 효과'));
    const rActive = sim.roads.find((r) => r.status === 'active');
    const dR = sim.getEntityDetails('road', rActive.id);
    checkEntityDetailsShape(dR, 'road details', 'road');
    assert.equal(dR.status, '활성');
    assert.ok(dR.rows.some((r) => r.label === '구간'));
    const merchant = sim.cohorts.find((c) => c.kind === 'merchant');
    const dM = sim.getEntityDetails('cohort', merchant.id);
    checkEntityDetailsShape(dM, 'merchant details', 'cohort');
    assert.ok(dM.title.includes('상인 대상'));

    const sB = new Simulation(w, { warmStartYears: 0 });
    const civB = sB.getActiveCivs()[0];
    const cityB = sB.cities[civB.capitalCityId];
    const projB = sB._startNextBuildingProject(civB, cityB);
    const builderB = sB.cohorts.find((c) => c.kind === 'builder' && c.targetBuildingId === projB.id);
    const bTravel = sB.getEntityDetails('cohort', builderB.id);
    checkEntityDetailsShape(bTravel, 'builder travel details', 'cohort');
    assert.equal(bTravel.status, '이동 중');
    builderB.state = 'working';
    const bWork = sB.getEntityDetails('cohort', builderB.id);
    checkEntityDetailsShape(bWork, 'builder work details', 'cohort');
    assert.equal(bWork.status, '작업 중');
    assert.ok(bWork.progress && bWork.progress.label === '현장 공정');
    builderB.state = 'returning';
    const bRet = sB.getEntityDetails('cohort', builderB.id);
    checkEntityDetailsShape(bRet, 'builder return details', 'cohort');
    assert.equal(bRet.status, '귀환 중');

    const sD = new Simulation(w, { warmStartYears: 0 });
    const civD = sD.getActiveCivs()[0];
    const cityD = sD.cities[civD.capitalCityId];
    const houseD = sD.buildings.find((b) => b.cityId === cityD.id && b.type === 'housing');
    sD._damageBuilding(houseD, false);
    const dDmg = sD.getEntityDetails('building', houseD.id);
    checkEntityDetailsShape(dDmg, 'damaged building details', 'building');
    assert.equal(dDmg.status, '손상');
    assert.equal(dDmg.statusKind, 'warn');
    sD._damageBuilding(houseD, true);
    const dRuin = sD.getEntityDetails('building', houseD.id);
    checkEntityDetailsShape(dRuin, 'ruined building details', 'building');
    assert.equal(dRuin.status, '폐허');
    assert.equal(dRuin.statusKind, 'bad');

    const sReb = new Simulation(w);
    const pReb = sReb.getActiveCivs().find((c) => c.cityCount >= 2);
    const tReb = sReb.cities[pReb.cityIds[0]];
    const rebel = sReb._spawnRebel(pReb, tReb);
    const dReb0 = sReb.getEntityDetails('cohort', rebel.id);
    checkEntityDetailsShape(dReb0, 'rebel marching details', 'cohort');
    assert.ok(dReb0.title.includes('반란 민병대') && dReb0.title.includes(rebel.leaderName));
    assert.equal(dReb0.status, '행군 중');
    assert.equal(dReb0.leaderName, rebel.leaderName);
    assert.ok(dReb0.rows.some((r) => r.label === '지도자' && r.value === rebel.leaderName));
    assert.ok(dReb0.rows.some((r) => r.label === '병력'));

    for (const kind of ['building', 'road', 'cohort', 'army', 'battle']) {
      assert.equal(sim.getEntityDetails(kind, 987654321), null, `missing ${kind} details → null`);
    }
    assert.equal(sim.getEntityDetails('unknown-kind', 1), null);
    assert.equal(sim.getBuilding(987654321), null);
    assert.equal(sim.getRoad(987654321), null);
    assert.equal(sim.getCohort(987654321), null);
    assert.equal(sim.getArmy(987654321), null);
    assert.equal(sim.getBattle(987654321), null);
  });

  test('5,000-year endurance on a second seed (12345): living-world invariants, agent activity & clean chronicle text', () => {
    const seed = 12345;
    const w = generateWorld(seed);
    const sim = new Simulation(w);
    const t0 = performance.now();
    sim.tick(5000);
    const ms = performance.now() - t0;
    assert.equal(sim.year, WARM_START_YEARS + 5000);
    checkState(sim, w, 'second 5000y final', true);
    const alive = sim.getActiveCivs();
    assert.ok(alive.length >= 3 && alive.length <= MAX_ACTIVE_CIVS, `active ${alive.length}`);
    const hp = sim.history[sim.year];
    const topShare = hp.civs.reduce((m, c) => Math.max(m, c.pop / Math.max(1, hp.totalPop)), 0);
    assert.ok(topShare < 0.5, `no monopoly over 5,000 years (top pop share ${(topShare * 100).toFixed(1)}%)`);
    assert.ok(sim.agentStats.campaigns >= 100, `many real campaigns (${sim.agentStats.campaigns})`);
    assert.equal(sim.agentStats.citiesStormed, sim.agentStats.campaignsWon, 'stormed cities = won campaigns');
    assert.ok(sim.agentStats.rebellions >= 30, `many successful rebellions (${sim.agentStats.rebellions})`);
    assert.ok(sim.agentStats.roadsCompleted >= 200, `roads completed (${sim.agentStats.roadsCompleted})`);
    assert.ok(sim.agentStats.buildingsCompleted >= 300, `buildings completed (${sim.agentStats.buildingsCompleted})`);
    assert.ok(sim.agentStats.buildingsRepaired >= 200, `buildings repaired after damage (${sim.agentStats.buildingsRepaired})`);
    assert.ok(sim.agentStats.caravanTrips >= 5000, `caravan trips (${sim.agentStats.caravanTrips})`);
    assert.ok(sim.buildings.length >= 100, `buildings still standing (${sim.buildings.length})`);
    assert.ok(sim.roads.length >= 40, `roads in use (${sim.roads.length})`);
    assert.ok(sim.cohorts.some((c) => c.kind === 'merchant'), 'merchants still active');
    for (const b of sim.buildings) assert.equal(sim.getBuilding(b.id), b);
    for (const r of sim.roads) assert.equal(sim.getRoad(r.id), r);
    for (const c of sim.cohorts) assert.equal(sim.getCohort(c.id), c);
    const names = [...new Set([...sim.civs.map((c) => c.name), ...sim.cities.map((c) => c.name)])];
    const textIssues = checkEventText(sim.events, names);
    assert.deepEqual(textIssues, [], `5,000y seed ${seed} chronicle text clean: ${textIssues.slice(0, 3).join(' | ')}`);
    for (const e of sim.events) assert.ok(EVENT_META[e.type], `event type valid (${e.type})`);
    console.log(`       5000y seed ${seed}: ${(ms / 1000).toFixed(2)}s, active=${alive.length}, campaigns=${sim.agentStats.campaigns}, stormed=${sim.agentStats.citiesStormed}, rebellions=${sim.agentStats.rebellions}, buildings=${sim.buildings.length}, roads=${sim.roads.length}, events=${sim.events.length}`);
  });

  test('clean tick performance (seed 70417, 1,000 years after warm, 24-civ cap): avg ≤ 1.5ms, p99 ≤ 12ms', () => {
    const w = generateWorld(70417);
    const sim = new Simulation(w);
    for (let i = 0; i < 20; i += 1) sim.tick(1); // short JIT warm-up window
    const times = [];
    const t0 = performance.now();
    for (let i = 0; i < 1000; i += 1) {
      const a = performance.now();
      sim.tick(1);
      times.push(performance.now() - a);
    }
    const total = performance.now() - t0;
    const sorted = times.slice().sort((a, b) => a - b);
    const avg = total / times.length;
    const p50 = sorted[Math.floor(sorted.length * 0.5)];
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    const p99 = sorted[Math.floor(sorted.length * 0.99)];
    const max = sorted[sorted.length - 1];
    console.log(`       clean ticks 1000y seed 70417: avg ${avg.toFixed(3)}ms, p50 ${p50.toFixed(3)}ms, p95 ${p95.toFixed(3)}ms, p99 ${p99.toFixed(3)}ms, max ${max.toFixed(2)}ms (active=${sim.getActiveCivs().length}, buildings=${sim.buildings.length}, roads=${sim.roads.length}, cohorts=${sim.cohorts.length})`);
    // Dev-S7: MAX_ACTIVE_CIVS doubled from 12 to 24, so the clean-tick budget is measured
    // against the 24-polity world (was avg ≤ 1ms / p99 ≤ 8ms for the 12-civ cap).
    assert.ok(avg <= 1.5, `clean tick average ≤ 1.5ms (${avg.toFixed(3)}ms)`);
    assert.ok(p99 <= 12.0, `clean tick p99 within 12ms (${p99.toFixed(3)}ms)`);
    assert.ok(sim.getActiveCivs().length <= MAX_ACTIVE_CIVS);
    checkState(sim, w, 'after perf run', true);
  });

  /* ---- Dev-S5: connected city-centred territory hard tests ---- */

  test('territory (S5): influenceTarget formula/bounds, connected per-city expansion cap, adjacency & no stealing', () => {
    const w = lwWorld;
    const sim = new Simulation(w, { warmStartYears: 0 });
    for (const civ of sim.getActiveCivs()) {
      for (const cid of civ.cityIds) {
        const c = sim.cities[cid];
        assert.equal(
          c.influenceTarget,
          calcExpectedInfluenceTarget(sim, c, civ),
          `city ${c.id} influenceTarget matches formula (${c.influenceTarget})`,
        );
        assert.ok(c.influenceTarget >= TUNING.INFLUENCE_MIN && c.influenceTarget <= TUNING.INFLUENCE_MAX);
      }
    }
    const civ = sim.getActiveCivs()[0];
    const city = sim.cities[civ.capitalCityId];
    const ownerSnap = Array.from(sim.tileOwner);
    const citySnap = Array.from(sim.cityTile);
    const target = city.influenceTarget;
    let claims = 0;
    while (city.tiles < target && claims < 200) {
      const before = new Set(city._tileList);
      const beforeTiles = city.tiles;
      assert.equal(sim._expandCityOne(civ, city), true, `expansion claim ${claims}`);
      assert.equal(city.tiles, beforeTiles + 1, 'exactly one connected tile claimed');
      const newIdx = city._tileList[city._tileList.length - 1];
      assert.equal(before.has(newIdx), false, 'new tile not previously in city');
      assert.equal(sim.cityTile[newIdx], city.id);
      assert.equal(sim.tileOwner[newIdx], civ.id);
      assert.equal(w.land[newIdx], 1, 'expansion only claims land');
      assert.equal(ownerSnap[newIdx], -1, 'expansion only claims unowned tiles');
      assert.equal(citySnap[newIdx], -1);
      let adjacent = false;
      for (let d = 0; d < 8; d += 1) {
        const ni = sim._nbr[newIdx * 8 + d];
        if (ni >= 0 && before.has(ni)) { adjacent = true; break; }
      }
      assert.ok(adjacent, 'expansion tile is 8-adjacent to the city territory');
      claims += 1;
      assert.ok(city.tiles <= target, 'never exceeds influenceTarget');
    }
    assert.equal(city.tiles, target, 'city filled to its influence target');
    assert.equal(sim._expandCityOne(civ, city), false, 'no expansion at/over influenceTarget');
    assert.equal(city.tiles, target);
    for (let i = 0; i < sim.N; i += 1) {
      if (ownerSnap[i] < 0) continue;
      assert.equal(sim.tileOwner[i], ownerSnap[i], `existing tile ${i} owner unchanged`);
      assert.equal(sim.cityTile[i], citySnap[i], `existing tile ${i} city unchanged`);
    }
    auditTerritory(sim, w, 'after expansion cap');

    // Natural expansion: compact radius around each owning city center, formula refreshed.
    const sim2 = new Simulation(w);
    sim2.tick(100);
    auditTerritory(sim2, w, 'natural expansion year 200');
    for (const civ2 of sim2.getActiveCivs()) {
      for (const cid of civ2.cityIds) {
        const c = sim2.cities[cid];
        let maxDist = 0;
        for (const idx of c._tileList) {
          const x = idx % sim2.W;
          const y = (idx / sim2.W) | 0;
          const d = Math.hypot(x - c.x, y - c.y);
          if (d > maxDist) maxDist = d;
        }
        assert.ok(
          maxDist <= 6 + 1.6 * Math.sqrt(c.tiles),
          `city ${c.id} territory compact (radius ${maxDist.toFixed(1)} for ${c.tiles} tiles)`,
        );
        assert.equal(c.influenceTarget, calcExpectedInfluenceTarget(sim2, c, civ2), `city ${c.id} target refreshed`);
      }
    }
  });

  test('territory (S5): influence decrease (calamity/pop/buildings) shrinks gradually outer-first; detached tiles merge same-civ or release unowned', () => {
    const w = lwWorld;
    const sim = new Simulation(w, { warmStartYears: 0 });
    const civ = sim.getActiveCivs()[0];
    const city = sim.cities[civ.capitalCityId];
    while (city.tiles < city.influenceTarget) assert.ok(sim._expandCityOne(civ, city));
    const targetBefore = city.influenceTarget;
    const tilesBefore = city.tiles;
    const distBefore = territoryBfsDistances(sim, city);
    sim.providence = sim.maxProvidence;
    const res = sim.intervene('calamity', { x: city.x, y: city.y });
    assert.equal(res.ok, true, res.message);
    const targetAfter = calcExpectedInfluenceTarget(sim, city, civ);
    assert.equal(city.influenceTarget, targetAfter, 'calamity refreshes influenceTarget immediately');
    assert.ok(targetAfter < targetBefore, `calamity lowers target (${targetBefore} → ${targetAfter})`);
    assert.ok(city.tiles > targetAfter, 'city starts over its new target');
    const excess = city.tiles - targetAfter;
    const beforeList = new Set(city._tileList);
    sim._tickTerritory();
    assert.equal(city.influenceTarget, targetAfter);
    const removed = [...beforeList].filter((i) => !city._tileList.includes(i));
    const maxRemove = Math.max(
      TUNING.INFLUENCE_SHRINK_MIN,
      Math.ceil(tilesBefore * TUNING.INFLUENCE_SHRINK_RATE),
    );
    assert.ok(removed.length >= 1, 'over-target city loses tiles');
    assert.ok(removed.length <= maxRemove, `annual shrink capped (${removed.length} <= ${maxRemove})`);
    if (excess > maxRemove) assert.ok(removed.length < excess, 'shrink is gradual, not instant');
    assert.ok(city.tiles > targetAfter, 'still above target after one gradual year');
    const maxRetainedDist = Math.max(...city._tileList.map((i) => distBefore.get(i)));
    const minRemovedDist = Math.min(...removed.map((i) => distBefore.get(i)));
    assert.ok(minRemovedDist >= maxRetainedDist, `outer-first shrink (removed ${minRemovedDist} >= retained ${maxRetainedDist})`);
    assert.equal(sim.cityTile[city.y * sim.W + city.x], city.id, 'center kept during shrink');
    assert.equal(sim.tileOwner[city.y * sim.W + city.x], civ.id);
    for (const idx of removed) {
      assert.equal(sim.tileOwner[idx], -1, 'detached tile released unowned when no adjacent city');
      assert.equal(sim.cityTile[idx], -1);
    }
    auditTerritory(sim, w, 'after tropical calamity shrink');
    let guard = 0;
    while (city.tiles > city.influenceTarget && guard < 60) {
      sim._tickTerritory();
      guard += 1;
    }
    assert.equal(city.tiles, targetAfter, 'city converges to its lowered influence target');
    assert.ok(guard >= 1, `shrink spans multiple years (${guard + 1})`);
    auditTerritory(sim, w, 'after shrink convergence');

    // Same-civ adjacent city absorbs detached outer tiles while under its own target; overflow releases.
    const sim2 = new Simulation(w, { warmStartYears: 0 });
    const civ2 = sim2.getActiveCivs()[0];
    const cap = sim2.cities[civ2.capitalCityId];
    for (let k = 0; k < 8; k += 1) sim2._claimOne(civ2, cap.id);
    const dmap = territoryBfsDistances(sim2, cap);
    let far = -1;
    let farD = -1;
    for (const [idx, dd] of dmap) {
      if (idx === cap.y * sim2.W + cap.x || dd <= farD) continue;
      for (let k = 0; k < 8; k += 1) {
        const ni = sim2._nbr[idx * 8 + k];
        if (ni >= 0 && w.land[ni] && sim2.tileOwner[ni] === -1) { far = idx; farD = dd; break; }
      }
    }
    assert.ok(far >= 0, 'found a farthest boundary tile with unowned neighbour');
    let site = -1;
    for (let k = 0; k < 8; k += 1) {
      const ni = sim2._nbr[far * 8 + k];
      if (ni >= 0 && w.land[ni] && sim2.tileOwner[ni] === -1) { site = ni; break; }
    }
    const city2 = sim2._foundCity(civ2, site % sim2.W, (site / sim2.W) | 0, 60, {});
    sim2._claimInitialTiles(civ2, 2, city2);
    city2.isCapital = true;
    cap.isCapital = false;
    civ2.capitalCityId = city2.id;
    civ2.capitalX = city2.x;
    civ2.capitalY = city2.y;
    cap.pop = 1;
    for (const b of [...(sim2._cityBuildings.get(cap.id) || [])]) sim2._damageBuilding(b, true);
    sim2._recalcCityCapacity(cap, civ2);
    sim2._recalcCityCapacity(city2, civ2);
    sim2._recalcCiv(civ2);
    const city2Before = city2.tiles;
    let absorbGuard = 0;
    while (cap.tiles > cap.influenceTarget && absorbGuard < 60) {
      sim2._tickTerritory();
      absorbGuard += 1;
      auditTerritory(sim2, w, 'same-civ absorption');
      assert.ok(city2.tiles <= city2.influenceTarget, 'recipient city stays under its target');
    }
    assert.equal(cap.tiles, cap.influenceTarget, 'weak city shrinks to target');
    assert.ok(city2.tiles > city2Before, `adjacent same-civ city absorbed detached tiles (${city2Before} → ${city2.tiles})`);
    assert.ok(cap.tiles >= 1 && sim2.cityTile[cap.y * sim2.W + cap.x] === cap.id, 'center preserved with 2 cities');
    auditTerritory(sim2, w, 'after same-civ absorption');
  });

  test('territory (S5): siege shrinks annually outer-first with center kept; attacker absorbs within cap else unowned; conquest moves remaining territory', () => {
    const w = lwWorld;
    const findOuterSite = (sim, minOpen) => {
      const W = sim.W;
      const H = sim.H;
      for (const c of sim.cities) {
        if (!c.alive || c.tiles < 8) continue;
        const outer = sim._pickOuterTile(c);
        if (outer < 0) continue;
        for (let d = 0; d < 8; d += 1) {
          const ni = sim._nbr[outer * 8 + d];
          if (ni < 0 || !w.land[ni] || sim.tileOwner[ni] !== -1) continue;
          const nx = ni % W;
          const ny = (ni / W) | 0;
          let open = 0;
          for (let dy = -4; dy <= 4; dy += 1) {
            for (let dx = -4; dx <= 4; dx += 1) {
              const xx = nx + dx;
              const yy = ny + dy;
              if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
              const j = yy * W + xx;
              if (w.land[j] && sim.tileOwner[j] === -1) open += 1;
            }
          }
          if (open >= minOpen) return { victim: c, outer, site: ni };
        }
      }
      return null;
    };

    // (A) Attacker with room absorbs detached border tiles up to its influenceTarget.
    const sim = new Simulation(w);
    const pickA = findOuterSite(sim, 45);
    assert.ok(pickA, 'found victim city with outer tile and open adjacent site');
    const victim = pickA.victim;
    const victimCivId = victim.ownerId;
    const defenderCiv = sim.civs[victimCivId];
    const attacker = sim._createCiv({
      x: pickA.site % sim.W,
      y: (pickA.site / sim.W) | 0,
      tech: 1,
      initialPop: 100,
      initialTiles: 0,
    });
    const attCiv = attacker.civ;
    const attCity = attacker.city;
    victim.underSiege = { attackerCivId: attCiv.id, armyId: 999, leaderName: '시험', progress: 0.2 };
    const victimStart = victim.tiles;
    const attStart = attCity.tiles;
    const center = victim.y * sim.W + victim.x;
    let prev = victim.tiles;
    sim._tickTerritory();
    assert.ok(victim.tiles < prev, 'besieged city loses territory in the first year');
    assert.ok(prev - victim.tiles <= Math.min(TUNING.SIEGE_SHRINK_MAX, Math.max(1, Math.ceil(prev * TUNING.SIEGE_SHRINK_RATE))), 'siege shrink rate capped');
    assert.equal(sim.cityTile[pickA.outer], attCity.id, 'first outer tile absorbed by adjacent attacker city');
    assert.equal(sim.tileOwner[pickA.outer], attCiv.id);
    assert.ok(attCity.tiles >= attStart + 1, 'attacker gained territory');
    assert.equal(sim.cityTile[center], victim.id, 'besieged center tile kept');
    assert.equal(sim.tileOwner[center], victimCivId);
    auditTerritory(sim, w, 'siege first year');
    for (let y = 0; y < 8 && victim.tiles > 3; y += 1) {
      prev = victim.tiles;
      sim._tickTerritory();
      assert.ok(victim.tiles < prev, 'siege territory shrinks every year');
      const maxLoss = Math.min(TUNING.SIEGE_SHRINK_MAX, Math.max(1, Math.ceil(prev * TUNING.SIEGE_SHRINK_RATE)));
      assert.ok(prev - victim.tiles <= maxLoss, `siege annual loss capped (${prev - victim.tiles} <= ${maxLoss})`);
      assert.ok(attCity.tiles <= attCity.influenceTarget, 'attacker never exceeds its influenceTarget');
      assert.equal(sim.cityTile[center], victim.id, 'center kept throughout siege');
      assert.equal(sim.tileOwner[center], victimCivId);
      auditTerritory(sim, w, 'siege yearly');
    }
    assert.ok(victim.tiles < victimStart, 'victim territory visibly shrunk');
    assert.ok(attCity.tiles > attStart, 'attacker absorbed at least one tile');
    assert.ok(attCity.tiles <= attCity.influenceTarget);
    const remaining = victim._tileList.slice();
    sim._conquerCity(attCiv, defenderCiv, victim, null);
    assert.equal(victim.ownerId, attCiv.id, 'conquered city changes owner');
    assert.equal(victim.alive, true);
    assert.equal(victim.tiles, remaining.length, 'all remaining territory transferred');
    for (const idx of remaining) {
      assert.equal(sim.tileOwner[idx], attCiv.id, 'remaining tile owner is conqueror');
      assert.equal(sim.cityTile[idx], victim.id, 'remaining tile stays with captured city');
    }
    assert.equal(sim.cityTile[center], victim.id);
    assert.equal(sim.tileOwner[center], attCiv.id);
    if (!defenderCiv.alive) {
      for (let i = 0; i < sim.N; i += 1) assert.notEqual(sim.tileOwner[i], victimCivId, 'fallen defender owns no tiles');
    }
    auditTerritory(sim, w, 'after siege conquest');

    // (B) Attacker already at its influenceTarget cap: adjacent detached tiles go unowned.
    const simB = new Simulation(w);
    const pickB = findOuterSite(simB, 45);
    assert.ok(pickB, 'found second victim site');
    const victimB = pickB.victim;
    const attackerB = simB._createCiv({
      x: pickB.site % simB.W,
      y: (pickB.site / simB.W) | 0,
      tech: 1,
      initialPop: 100,
      initialTiles: 0,
    });
    const attCivB = attackerB.civ;
    const attCityB = attackerB.city;
    simB._claimInitialTiles(attCivB, 200, attCityB);
    assert.equal(attCityB.tiles, attCityB.influenceTarget, 'setup: attacker city filled to influenceTarget');
    victimB.underSiege = { attackerCivId: attCivB.id, armyId: 998, leaderName: '시험', progress: 0.2 };
    const attTargetB = attCityB.tiles;
    simB._tickTerritory();
    assert.equal(simB.cityTile[pickB.outer], -1, 'overflow detached tile released unowned');
    assert.equal(simB.tileOwner[pickB.outer], -1);
    assert.equal(attCityB.tiles, attTargetB, 'full attacker city absorbs nothing over cap');
    const centerB = victimB.y * simB.W + victimB.x;
    assert.equal(simB.cityTile[centerB], victimB.id, 'center kept when attacker is full');
    assert.equal(simB.tileOwner[centerB], victimB.ownerId);
    assert.ok(victimB.tiles >= 1);
    auditTerritory(simB, w, 'siege with full attacker');
  });

  test('territory (S5): _normalizeTerritories repairs wrong cityTile/center/orphan/counters and removes disconnected fragments', () => {
    const w = lwWorld;
    const sim = new Simulation(w);
    const civ = sim.getActiveCivs().find((c) => c.cityIds.length >= 2) || sim.getActiveCivs()[0];
    const cities = civ.cityIds.map((id) => sim.cities[id]).filter((c) => c.alive);
    const city = cities[0];
    const wrongCity = cities.find((c) => c.id !== city.id) || city;
    const center = city.y * sim.W + city.x;

    // 1. Wrong cityTile (same owner): fragment is reattached/merged into connected territory.
    const t = city._tileList.find((i) => i !== center && i !== wrongCity.y * sim.W + wrongCity.x && !sim._cityCenterTiles.has(i));
    assert.ok(t !== undefined, 'found non-center city tile');
    sim.cityTile[t] = wrongCity.id;
    sim._normalizeTerritories();
    assert.equal(sim.tileOwner[t], civ.id);
    assert.ok(sim.cityTile[t] >= 0 && sim.cities[sim.cityTile[t]].alive);
    assert.equal(sim.cities[sim.cityTile[t]].ownerId, civ.id);
    auditTerritory(sim, w, 'normalize wrong cityTile');

    // 2. Center corruption is repaired (center belongs to its own city/civ).
    sim.tileOwner[center] = -1;
    sim.cityTile[center] = -1;
    sim.cityTile[t] = wrongCity.id;
    sim._normalizeTerritories();
    assert.equal(sim.tileOwner[center], city.ownerId, 'center owner restored');
    assert.equal(sim.cityTile[center], city.id, 'center city restored');
    auditTerritory(sim, w, 'normalize center');

    // 3. Isolated same-owner owned tile (1-tile enclave) with no adjacent own territory is released.
    let isolated = -1;
    for (let i = 0; i < sim.N; i += 1) {
      if (!w.land[i] || sim.tileOwner[i] !== -1) continue;
      let clean = true;
      for (let d = 0; d < 8; d += 1) {
        const ni = sim._nbr[i * 8 + d];
        if (ni >= 0 && sim.tileOwner[ni] !== -1) { clean = false; break; }
      }
      if (clean) { isolated = i; break; }
    }
    assert.ok(isolated >= 0, 'found isolated land tile for corruption test');
    sim.tileOwner[isolated] = civ.id;
    sim.cityTile[isolated] = city.id;
    sim._normalizeTerritories();
    assert.equal(sim.tileOwner[isolated], -1, 'isolated enclave released to unowned land');
    assert.equal(sim.cityTile[isolated], -1);
    auditTerritory(sim, w, 'normalize isolated enclave');

    // 4. Invalid/dead owner id is released and counters repaired.
    let deadOrphan = -1;
    for (let i = 0; i < sim.N; i += 1) {
      if (!w.land[i] || sim.tileOwner[i] !== -1) continue;
      deadOrphan = i;
      break;
    }
    assert.ok(deadOrphan >= 0);
    sim.tileOwner[deadOrphan] = sim.civs.length + 123;
    sim.cityTile[deadOrphan] = city.id;
    sim.cities[city.id].tiles = 99999;
    civ.land = 99999;
    sim._normalizeTerritories();
    assert.equal(sim.tileOwner[deadOrphan], -1, 'invalid owner tile released');
    assert.equal(sim.cityTile[deadOrphan], -1);
    assert.equal(sim.cities[city.id].tiles, city._tileList.length);
    auditTerritory(sim, w, 'normalize invalid owner/counters');
  });

  test('territory (S5): founding, sea colony, rebirth and seed keep connected initial patches, respect targets and keep frontier', () => {
    const w = lwWorld;
    const preservedOwned = (sim, snap) => {
      for (let i = 0; i < sim.N; i += 1) {
        if (snap.owner[i] < 0) continue;
        assert.equal(sim.tileOwner[i], snap.owner[i], `pre-existing tile ${i} owner unchanged`);
        assert.equal(sim.cityTile[i], snap.city[i], `pre-existing tile ${i} city unchanged`);
      }
    };
    const hasValidFrontier = (sim, civ) =>
      civ._frontier.some((i) => sim._land[i] && sim.tileOwner[i] === -1 && sim.cityTile[i] === -1);

    // (a) Land founding through _tryFoundCity.
    const sFound = new Simulation(w, { warmStartYears: 0 });
    const fCiv = sFound.getActiveCivs()[0];
    const fSnap = { owner: Array.from(sFound.tileOwner), city: Array.from(sFound.cityTile) };
    const oldIds = new Set(fCiv.cityIds);
    const founded = withForcedRng(sFound, () => sFound._tryFoundCity(fCiv));
    assert.equal(founded, true, 'forced land founding succeeded');
    const newCity = sFound.cities.find((c) => c.alive && c.ownerId === fCiv.id && !oldIds.has(c.id));
    assert.ok(newCity, 'new city recorded');
    assert.ok(newCity.tiles >= 12 && newCity.tiles <= 25, `founding patch size 12..25 (${newCity.tiles})`);
    assert.ok(newCity.tiles <= newCity.influenceTarget, 'founding patch within influenceTarget');
    assert.equal(sFound.cityTile[newCity.y * sFound.W + newCity.x], newCity.id);
    assert.equal(sFound.tileOwner[newCity.y * sFound.W + newCity.x], fCiv.id);
    preservedOwned(sFound, fSnap);
    assert.ok(hasValidFrontier(sFound, fCiv), 'founding civ frontier has unowned land');
    auditTerritory(sFound, w, 'after land founding');

    // (b) Seed intervention.
    const sSeed = new Simulation(w, { warmStartYears: 0 });
    const seedSnap = { owner: Array.from(sSeed.tileOwner), city: Array.from(sSeed.cityTile) };
    let seedSite = null;
    for (let y = 0; y < sSeed.H && !seedSite; y += 1) {
      for (let x = 0; x < sSeed.W; x += 1) {
        const idx = y * sSeed.W + x;
        if (w.land[idx] !== 1 || sSeed.tileOwner[idx] !== -1 || w.suitability[idx] < 0.35) continue;
        if (nearestCityDist(sSeed, x, y) < 5) continue;
        seedSite = { x, y };
        break;
      }
    }
    assert.ok(seedSite, 'found valid seed site');
    sSeed.providence = sSeed.maxProvidence;
    const seedRes = sSeed.intervene('seed', seedSite);
    assert.equal(seedRes.ok, true, seedRes.message);
    const seededCiv = sSeed.civs[sSeed.civs.length - 1];
    const seededCity = sSeed.cities[sSeed.cities.length - 1];
    assert.equal(seededCity.x, seedSite.x);
    assert.equal(seededCity.y, seedSite.y);
    assert.ok(seededCity.tiles >= 12 && seededCity.tiles <= 25, `seed patch size 12..25 (${seededCity.tiles})`);
    assert.ok(seededCity.tiles <= seededCity.influenceTarget);
    preservedOwned(sSeed, seedSnap);
    assert.ok(hasValidFrontier(sSeed, seededCiv), 'seeded civ frontier has unowned land');
    auditTerritory(sSeed, w, 'after seed');

    // (c) Rebirth.
    const sReb = new Simulation(w);
    const rebSnap = { owner: Array.from(sReb.tileOwner), city: Array.from(sReb.cityTile) };
    const civCountBefore = sReb.civs.length;
    withForcedRng(sReb, () => sReb._tickRebirth());
    assert.equal(sReb.civs.length, civCountBefore + 1, 'rebirth created a new civilization');
    const rebCiv = sReb.civs[sReb.civs.length - 1];
    const rebCity = sReb.cities[sReb.civs[sReb.civs.length - 1].capitalCityId];
    assert.ok(rebCity && rebCity.alive && rebCity.ownerId === rebCiv.id);
    assert.ok(rebCity.tiles >= 12 && rebCity.tiles <= 25, `rebirth patch size 12..25 (${rebCity.tiles})`);
    assert.ok(rebCity.tiles <= rebCity.influenceTarget);
    preservedOwned(sReb, rebSnap);
    assert.ok(hasValidFrontier(sReb, rebCiv), 'reborn civ frontier has unowned land');
    auditTerritory(sReb, w, 'after rebirth');

    // (d) Overseas sea colony (era ≥ COLONY_MIN_ERA, coastal civ).
    // Use a fresh year-0 world so open unowned coastline makes the sea-colony attempt deterministic
    // regardless of late-game territorial balance.
    let sCol = null;
    let colWorld = null;
    let colCiv = null;
    for (const seed of [70417, 12345, 987654]) {
      const ww = generateWorld(seed);
      const cand = new Simulation(ww, { warmStartYears: 0 });
      const civ = cand.getActiveCivs().find((c) => c._hasCoast);
      if (civ) {
        sCol = cand;
        colWorld = ww;
        colCiv = civ;
        break;
      }
    }
    assert.ok(sCol && colCiv, 'found a coastal founder civilization for sea colony test');
    colCiv.era = TUNING.COLONY_MIN_ERA;
    const colSnap = { owner: Array.from(sCol.tileOwner), city: Array.from(sCol.cityTile) };
    const beforeCityIds = new Set(sCol.cities.map((c) => c.id));
    const colOk = withForcedRng(sCol, () => sCol._trySeaColony(colCiv));
    assert.equal(colOk, true, 'sea colony founded with forced probability');
    const colonyCity = sCol.cities.find((c) => c.alive && c.ownerId === colCiv.id && !beforeCityIds.has(c.id));
    assert.ok(colonyCity, 'sea colony city recorded');
    assert.ok(colonyCity.tiles >= 12 && colonyCity.tiles <= 25, `colony patch size 12..25 (${colonyCity.tiles})`);
    assert.ok(colonyCity.tiles <= colonyCity.influenceTarget);
    assert.equal(sCol.cityTile[colonyCity.y * sCol.W + colonyCity.x], colonyCity.id);
    assert.equal(sCol.tileOwner[colonyCity.y * sCol.W + colonyCity.x], colCiv.id);
    preservedOwned(sCol, colSnap);
    assert.ok(hasValidFrontier(sCol, colCiv), 'colonial civ frontier has unowned land');
    auditTerritory(sCol, colWorld, 'after sea colony');
  });

  test('territory (S5): natural army siege shrinks territory during siege, then conquest transfers remaining tiles; successor move keeps connected territory', () => {
    const w = lwWorld;
    const sc = createCampaignScenario();
    const { sim, winner, loser, target, army, war } = sc;
    let marchGuard = 0;
    while (army.state === 'marching' && marchGuard < 40) {
      sim._tickArmies();
      marchGuard += 1;
    }
    assert.equal(army.state, 'sieging', 'army begins siege');
    assert.ok(target.underSiege, 'target under siege');
    army.strength = Math.max(army.strength, 500);
    army.initialStrength = army.strength;
    const center = target.y * sim.W + target.x;
    const startTiles = target.tiles;
    let prev = target.tiles;
    let shrinks = 0;
    let beforeCapture = null;
    let rounds = 0;
    while (sim.cities[target.id].ownerId === loser.id && rounds < 20) {
      const underBefore = target.underSiege && target.underSiege.armyId === army.id;
      beforeCapture = target._tileList.slice();
      sim._tickArmies();
      rounds += 1;
      if (sim.cities[target.id].ownerId === loser.id) {
        sim._tickTerritory();
        if (underBefore) {
          assert.ok(target.tiles <= prev, 'siege territory does not grow');
          if (target.tiles < prev) {
            shrinks += 1;
            const maxLoss = Math.min(TUNING.SIEGE_SHRINK_MAX, Math.max(1, Math.ceil(prev * TUNING.SIEGE_SHRINK_RATE)));
            assert.ok(prev - target.tiles <= maxLoss, 'natural siege shrink rate capped');
          }
          assert.equal(sim.tileOwner[center], loser.id, 'natural siege center stays defender');
          assert.equal(sim.cityTile[center], target.id);
          assert.ok(target.tiles >= 1);
          auditTerritory(sim, w, 'natural campaign siege');
        }
        prev = target.tiles;
      }
    }
    assert.equal(sim.cities[target.id].ownerId, winner.id, 'campaign captured target');
    assert.equal(target.underSiege, null);
    assert.ok(shrinks >= 1, `target lost territory during siege (${startTiles} → ${prev}, shrinks ${shrinks})`);
    assert.ok(prev < startTiles, 'territory shrank before capture');
    assert.ok(beforeCapture && beforeCapture.length > 0);
    for (const idx of beforeCapture) {
      if (sim.cityTile[idx] === -1) continue;
      assert.equal(sim.tileOwner[idx], winner.id, 'captured city tiles belong to winner');
      assert.equal(sim.cityTile[idx], target.id, 'captured tiles stay with target city');
    }
    assert.equal(target.alive, true);
    assert.equal(sim.cityTile[center], target.id);
    assert.equal(sim.tileOwner[center], winner.id);
    auditTerritory(sim, w, 'natural campaign post-conquest');

    // Successor transfer moves the whole connected city territory with its city.
    const sim2 = new Simulation(w);
    const parent = sim2.getActiveCivs().slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    assert.ok(parent.cityCount >= 2);
    const moved = sim2.cities[parent.cityIds.find((id) => id !== parent.capitalCityId)];
    const movedTiles = moved._tileList.slice();
    const nc = sim2._createSuccessorCiv(parent, [moved], { legacy: true });
    sim2._recalcCiv(parent);
    assert.equal(moved.ownerId, nc.id);
    for (const idx of movedTiles) {
      assert.equal(sim2.tileOwner[idx], nc.id, 'successor owns all moved city tiles');
      assert.equal(sim2.cityTile[idx], moved.id, 'successor tile keeps city id');
    }
    assert.equal(nc.land, moved.tiles, 'successor land equals moved city tiles');
    for (const cid of parent.cityIds) {
      const c = sim2.cities[cid];
      assert.equal(sim2.tileOwner[c.y * sim2.W + c.x], parent.id, 'parent remaining city center kept');
    }
    auditTerritory(sim2, w, 'after successor city move');
  });

  /**
   * Find an unowned land tile reachable from `civ` through unowned land only, plus that path.
   * The path ends at the chosen site and starts next to existing civ territory, so assigning it
   * to the new remote city reconnects it to the capital component (white-box setup helper).
   */
  function findRemoteSiteAndPath(sim, civ) {
    const W = sim.W;
    const N = sim.N;
    const owner = sim.tileOwner;
    const land = sim._land;
    const dist = new Int32Array(N).fill(-1);
    const prev = new Int32Array(N).fill(-1);
    const q = [];
    for (let i = 0; i < N; i += 1) {
      if (owner[i] !== civ.id) continue;
      const base = i * 8;
      for (let d = 0; d < 8; d += 1) {
        const ni = sim._nbr[base + d];
        if (ni < 0 || dist[ni] >= 0) continue;
        if (!land[ni] || owner[ni] !== -1) continue;
        dist[ni] = 1;
        prev[ni] = i;
        q.push(ni);
      }
    }
    let chosen = -1;
    let head = 0;
    while (head < q.length) {
      const cur = q[head];
      head += 1;
      const dc = dist[cur];
      if (
        dc >= 3 &&
        dc <= 6 &&
        !sim._buildingTileSet.has(cur) &&
        !sim._cityCenterTiles.has(cur)
      ) {
        chosen = cur;
        break;
      }
      if (dc >= 8) continue;
      const base = cur * 8;
      for (let d = 0; d < 8; d += 1) {
        const ni = sim._nbr[base + d];
        if (ni < 0 || dist[ni] >= 0) continue;
        if (!land[ni] || owner[ni] !== -1) continue;
        dist[ni] = dc + 1;
        prev[ni] = cur;
        q.push(ni);
      }
    }
    if (chosen < 0) return null;
    const path = [];
    let cur = chosen;
    while (owner[cur] !== civ.id) {
      path.push(cur);
      cur = prev[cur];
      if (cur < 0) return null;
    }
    path.reverse();
    return { idx: chosen, x: chosen % W, y: (chosen / W) | 0, path };
  }

  test('exclave (S6): disconnected city → isExclave true (capital false), +15/+9 unrest reason prioritized, reconnection clears', () => {
    const w = lwWorld;
    const sim = new Simulation(w, { warmStartYears: 0 });
    assert.equal([...sim._aliveCities].every((c) => c.isExclave === false), true, 'all cities start non-exclave');
    const civ = sim.getActiveCivs()[0];
    const cap = sim.cities[civ.capitalCityId];
    assert.equal(cap.isExclave, false, 'capital is never an exclave (single city)');
    const site = findRemoteSiteAndPath(sim, civ);
    assert.ok(site, 'found remote site reachable through unowned land');
    const remote = sim._foundCity(civ, site.x, site.y, 120, { capital: false });
    sim._recalcCiv(civ);
    sim._normalizeTerritories();
    assert.equal(remote.isExclave, true, 'disconnected remote city is an exclave');
    assert.equal(cap.isExclave, false, 'capital remains mainland');
    assert.equal(cap.isCapital, true);
    assert.equal(remote.isCapital, false);
    checkState(sim, w, 'after remote exclave founded', true, false);

    // Baseline non-exclave capital reasons never mention exclave difficulty.
    sim._tickUnrest(civ);
    assert.equal(cap.unrestReasons.some((r) => r.includes('월경지')), false, 'mainland reasons unchanged (no exclave entry)');
    const capUnrest = cap.unrest;

    // Exclave city gets +15 and the reason is surfaced first even with many louder causes.
    sim._tickUnrest(civ);
    const exUnrest = remote.unrest;
    assert.equal(remote.unrestReasons[0], '월경지 — 통제 어려움 +15', 'exclave reason first & exact value');
    assert.ok(remote.unrestReasons.length <= 4, 'reasons capped at 4');
    assert.ok(exUnrest > capUnrest, 'exclave unrest is higher than equivalent mainland capital under same civ');
    const stabSaved = civ.stability;
    const capYearSaved = remote.capturedYear;
    const lastOwnerSaved = remote.lastOwnerId;
    const calSaved = remote.calUntil;
    civ.stability = 20;
    remote.capturedYear = sim.year;
    remote.lastOwnerId = sim.getActiveCivs().find((c) => c.id !== civ.id).id;
    remote.calUntil = sim.year + 3;
    sim._tickUnrest(civ);
    assert.equal(remote.unrestReasons[0].startsWith('월경지 — 통제 어려움'), true, 'exclave reason kept first with 4+ causes');
    assert.ok(remote.unrestReasons.length <= 4, 'still max 4 reasons');
    assert.ok(remote.unrestReasons[1].length > 0, 'other top reasons retained after exclave');
    civ.stability = stabSaved;
    remote.capturedYear = capYearSaved;
    remote.lastOwnerId = lastOwnerSaved;
    remote.calUntil = calSaved;
    sim._tickUnrest(civ);
    assert.equal(remote.unrest, exUnrest, 'restored state reproduces exclave unrest');

    // Active harbor partially offsets the penalty: +9 instead of +15.
    const harbor = addTestBuilding(sim, remote, civ, 'harbor', 'active');
    sim._tickUnrest(civ);
    assert.equal(remote.unrest, exUnrest - (TUNING.UNREST_EXCLAVE - TUNING.UNREST_EXCLAVE_HARBOR), 'active harbor relieves 6 unrest');
    assert.equal(remote.unrestReasons[0], '월경지(항구) — 통제 어려움 +9', 'harbor exclave reason first & exact value');
    assert.ok(remote.unrestReasons.length <= 4);
    // Damaged harbor is not active: full +15 applies again.
    sim._damageBuilding(harbor, false);
    sim._tickUnrest(civ);
    assert.equal(remote.unrest, exUnrest, 'damaged harbor does not count as active sea control');
    assert.equal(remote.unrestReasons[0], '월경지 — 통제 어려움 +15');
    sim._damageBuilding(harbor, true); // ensure removed from active relief pool (ruined)

    // Reconnect through unowned land: isExclave returns false and the +15 weight disappears.
    for (const idx of site.path) {
      if (idx === site.idx) continue;
      assert.equal(sim.tileOwner[idx], -1, 'bridge tile was unowned');
      sim.tileOwner[idx] = civ.id;
      sim.cityTile[idx] = remote.id;
      sim._addCityTile(remote, idx);
    }
    sim._recalcCiv(civ);
    sim._normalizeTerritories();
    assert.equal(remote.isExclave, false, 'reconnected city is no longer an exclave');
    assert.equal(cap.isExclave, false);
    checkState(sim, w, 'after exclave reconnection', true, false);
    sim._tickUnrest(civ);
    assert.equal(remote.unrestReasons.some((r) => r.includes('월경지')), false, 'exclave reason gone after reconnection');
    assert.equal(remote.unrest, exUnrest - TUNING.UNREST_EXCLAVE, 'reconnection removes the +15 unrest weight');
    auditTerritory(sim, w, 'after exclave reconnection');
  });

  test('exclave (S6): rebel target selection favors exclave city (score +8) and its uprising founds a non-legacy polity', () => {
    const w = lwWorld;
    const sim = new Simulation(w, { warmStartYears: 0 });
    const civ = sim.getActiveCivs()[0];
    const cap = sim.cities[civ.capitalCityId];
    const site = findRemoteSiteAndPath(sim, civ);
    assert.ok(site);
    const remote = sim._foundCity(civ, site.x, site.y, 100, { capital: false });
    sim._recalcCiv(civ);
    sim._normalizeTerritories();
    assert.equal(remote.isExclave, true);
    assert.equal(cap.isExclave, false);
    for (const other of sim.getActiveCivs()) {
      if (other.id === civ.id) continue;
      for (const cid of other.cityIds) sim.cities[cid].unrest = 0;
    }
    // Threshold is still UNREST_THRESHOLD for every city, including exclaves.
    cap.unrest = TUNING.UNREST_THRESHOLD - 1;
    remote.unrest = TUNING.UNREST_THRESHOLD - 1;
    sim._tickRebellions();
    assert.equal(sim.cohorts.filter((c) => c.kind === 'rebel').length, 0, 'below threshold no rebel spawns, even for exclave');

    // Mainland capital has higher unrest/pop, but exclave's +8 candidate score wins.
    cap.unrest = 52;
    remote.unrest = 46;
    assert.ok(cap.pop > remote.pop, 'setup: capital is larger than remote exclave');
    const cooldownBefore = sim._rebellionCooldownUntil.get(civ.id);
    assert.equal(cooldownBefore, undefined);
    sim._tickRebellions();
    const rebels = sim.cohorts.filter((c) => c.kind === 'rebel');
    assert.equal(rebels.length, 1, 'one rebel cohort spawned per civ');
    const rebel = rebels[0];
    assert.equal(rebel.civId, civ.id);
    assert.equal(rebel.targetCityId, remote.id, 'exclave chosen over higher-unrest mainland capital');
    assert.equal(rebel.homeCityId, remote.id);
    assert.ok(sim._rebellionCooldownUntil.get(civ.id) >= sim.year + TUNING.REBEL_COOLDOWN_MIN, 'cooldown still enforced');
    // One rebel per civ and cooldown still gate duplicates.
    sim._tickRebellions();
    assert.equal(sim.cohorts.filter((c) => c.kind === 'rebel').length, 1, 'no duplicate rebel while one exists');

    let guard = 0;
    while (rebel.state === 'travel' && guard < 20) {
      sim._tickCohorts();
      guard += 1;
    }
    assert.equal(rebel.state, 'working', 'rebel cohort reaches exclave city');
    const civsBefore = sim.civs.length;
    const rebBefore = sim.agentStats.rebellions;
    const evBefore = sim.events.length;
    sim._tickRebellions();
    assert.equal(sim.civs.length, civsBefore + 1, 'exclave uprising founds a new polity');
    assert.equal(sim.agentStats.rebellions, rebBefore + 1);
    const nc = sim.civs[sim.civs.length - 1];
    assert.equal(nc.predecessorId, null, 'rebel polity has no legacy link');
    assert.deepEqual(nc.successorIds, []);
    assert.deepEqual(nc.cityIds, [remote.id]);
    assert.equal(remote.ownerId, nc.id);
    assert.equal(remote.isCapital, true);
    assert.equal(remote.isExclave, false, 'new polity capital is never an exclave');
    assert.equal(cap.isExclave, false, 'parent remaining single capital is not an exclave');
    const ev = sim.events[evBefore];
    assert.equal(ev.type, 'independence');
    assert.equal(ev.cityId, remote.id);
    checkState(sim, w, 'after exclave uprising', true, false);
  });

}

/* ------------------------------------------------------------------ */
/* Section 4a-S7: gradual crisis, recovery & citizen revolution        */
/* ------------------------------------------------------------------ */

console.log('\n[4a-S7] Gradual crisis, recovery & citizen revolution');

{
  test('gradual crisis scenario: multi-city polity loses cities one by one, never collapses in a year, then recovers under restored stability', () => {
    const w = generateWorld(70417);
    const sim = new Simulation(w);
    sim._tickDiplomacy = () => {}; // isolate the scenario from unrelated declarations of war
    for (const [key, war] of [...sim._wars.entries()]) sim._wars.delete(key);
    for (const c of sim.civs) sim._syncWars(c);
    let nonConquestCollapseCalls = 0;
    let absorbCalls = 0;
    const origCollapse = sim._collapseCiv.bind(sim);
    sim._collapseCiv = (civ, cause, killer, city) => {
      if (cause !== '정복') nonConquestCollapseCalls += 1;
      return origCollapse(civ, cause, killer, city);
    };
    const origAbsorb = sim._tryAbsorbCiv.bind(sim);
    sim._tryAbsorbCiv = (...args) => {
      absorbCalls += 1;
      return origAbsorb(...args);
    };
    const parent = sim.getActiveCivs().slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    assert.ok(parent.cityCount >= 4, `setup: multi-city parent (${parent.cityCount} cities)`);
    const initialCities = parent.cityCount;
    const initialCityIds = parent.cityIds.slice();
    const oldColor = parent.colorName;
    parent.stability = 0;
    parent.inCrisis = true;
    parent.crisisYears = 1;
    parent._crisisYears = 1;
    parent._collapseGraceUntil = -1;
    const stabiliseOthers = () => {
      for (const c of sim.getActiveCivs()) {
        if (c.id === parent.id) continue;
        c.stability = Math.max(c.stability, 82);
        if (c.inCrisis) {
          c.stability = 90;
          c.inCrisis = false;
          c.crisisYears = 0;
          c._crisisYears = 0;
          c._crisisRecoveryStreak = 0;
        }
      }
    };
    let indepEvents = 0;
    let citiesLost = 0;
    let years = 0;
    const lostCityIds = [];
    const newCivIds = [];
    while (indepEvents < 2 && years < 60 && parent.alive && parent.cityCount > 2) {
      parent.stability = 0; // sustained war/over-extension pressure keeps the crisis alive
      stabiliseOthers();
      const ev0 = sim.events.length;
      const citiesBefore = parent.cityCount;
      sim.tick(1);
      years += 1;
      const evs = sim.events.slice(ev0).filter((e) => e.type === 'independence' && e.civId === parent.id);
      assert.ok(evs.length <= 1, `at most one city breaks away per year for parent (${evs.length})`);
      assert.equal(parent.alive, true, 'parent never collapses in one year');
      assert.equal(sim.cities[parent.capitalCityId].alive, true, 'parent capital remains alive');
      if (evs.length) {
        const ev = evs[0];
        assert.equal(parent.cityCount, citiesBefore - 1, 'parent loses exactly one city');
        citiesLost += 1;
        assert.equal(ev.type, 'independence');
        assert.equal(ev.involved.length, 2, 'one new polity per breakaway event');
        const nc = sim.civs[ev.involved[1]];
        assert.equal(nc.alive, true);
        assert.equal(nc.cityCount, 1, 'breakaway polity has exactly one city');
        assert.equal(nc.cityIds[0], ev.cityId);
        assert.equal(nc.predecessorId, null);
        assert.equal(oldColor === nc.colorName, false, 'breakaway gets a fresh color while parent color is still active');
        lostCityIds.push(ev.cityId);
        newCivIds.push(nc.id);
        indepEvents += 1;
      }
      const collapses = sim.events.slice(ev0).filter((e) => e.type === 'collapse' && e.civId === parent.id);
      assert.equal(collapses.length, 0, 'no collapse event for parent during gradual breakup');
    }
    assert.ok(indepEvents >= 2, `at least two cities broke away one by one (${indepEvents} in ${years}y)`);
    assert.ok(years >= 5, `breakup unfolded over multiple years (${years}y)`);
    assert.equal(parent.alive, true, 'parent survives with remaining cities');
    assert.equal(parent.cityCount, initialCities - citiesLost, 'city count matches one-by-one losses');
    assert.ok(parent.cityCount >= 1);
    assert.equal(new Set(lostCityIds).size, citiesLost, 'each event lost a distinct city');
    assert.equal(parent.inCrisis, true, 'sustained pressure keeps crisis active before recovery');
    assert.equal(sim.events.some((e) => e.type === 'collapse' && e.civId === parent.id), false, 'no nationwide collapse for parent');
    assert.equal(nonConquestCollapseCalls, 0, 'natural crisis never calls non-conquest _collapseCiv');
    assert.equal(absorbCalls, 0, 'natural crisis never calls _tryAbsorbCiv');
    // Ensure no pending parent rebel remains before the controlled recovery phase.
    let drainGuard = 0;
    while (sim.cohorts.some((c) => c.kind === 'rebel' && c.civId === parent.id) && drainGuard < 10) {
      parent.stability = 0;
      stabiliseOthers();
      sim.tick(1);
      drainGuard += 1;
    }
    const indepBeforeRecovery = sim.events.filter((e) => e.type === 'independence' && e.civId === parent.id).length;
    // Controlled recovery: restore stability (peace/reform) and keep it above RECOVERY_STAB.
    const recEv0 = sim.events.length;
    parent.stability = TUNING.RECOVERY_STAB + 6;
    let recovered = false;
    let recYears = 0;
    while (!recovered && recYears < 12) {
      parent.stability = Math.max(parent.stability, TUNING.RECOVERY_STAB + 6);
      stabiliseOthers();
      sim.tick(1);
      recYears += 1;
      recovered = !parent.inCrisis;
    }
    assert.equal(recovered, true, 'crisis recovers after sustained stability');
    assert.equal(parent.recoveryCount, 1, 'recoveryCount incremented');
    assert.equal(parent.crisisYears, 0);
    assert.equal(parent._crisisYears, 0);
    assert.ok(parent.stability >= TUNING.RECOVERY_STAB, `stability holds high after recovery (${parent.stability.toFixed(1)})`);
    const recEvents = sim.events.slice(recEv0).filter((e) => e.type === 'golden' && e.title.startsWith('재기 — '));
    assert.equal(recEvents.length, 1, 'one 재기 golden event emitted');
    assert.equal(recEvents[0].importance, 2);
    assert.ok(recEvents[0].title.includes(parent.name));
    assert.ok(recEvents[0].text.includes('개혁') || recEvents[0].text.includes('다시'), `recovery text reform tone: ${recEvents[0].text}`);
    assert.deepEqual(recEvents[0].involved, [parent.id]);
    const normalCooldown = sim._rebellionCooldownUntil.get(parent.id);
    assert.ok(normalCooldown >= sim.year + TUNING.REBEL_COOLDOWN_MIN, 'normal peacetime cooldown restored after recovery');
    // No further breakaway after recovery during the normal cooldown window.
    for (let i = 0; i < 12; i += 1) {
      stabiliseOthers();
      sim.tick(1);
    }
    assert.equal(parent.inCrisis, false, 'polity stays out of crisis after recovery');
    assert.equal(
      sim.events.filter((e) => e.type === 'independence' && e.civId === parent.id).length,
      indepBeforeRecovery,
      'no additional breakaway after recovery',
    );
    assert.equal(sim.civs.some((c) => c.causeOfDeath === '시민 혁명' && c.id === parent.id), false);
    checkState(sim, w, 'after gradual crisis + recovery scenario', true);
    console.log(`       gradual scenario: ${parent.name} lost ${citiesLost} cities one by one in ${years}y, recovered in ${recYears}y, then held for 12y (recoveryCount ${parent.recoveryCount})`);
  });

  test('last-city citizen revolution: one-city polity in crisis hands its city/land/color to the rebel leader, active count unchanged', () => {
    const w = generateWorld(70417);
    const sim = new Simulation(w);
    // White-box setup: create an isolated single-city polity on free fertile land.
    const site = findTile((x, y, i) => w.land[i] === 1 && sim.tileOwner[i] === -1 && w.suitability[i] >= 0.45 && nearestCityDist(sim, x, y) >= 6);
    assert.ok(site, 'setup: free fertile site for one-city polity');
    const { civ: old } = sim._createCiv({ x: site.x, y: site.y, tech: 20, initialPop: 200, initialTiles: 10 });
    old.culture = 14;
    assert.equal(old.cityCount, 1, 'setup: single-city polity');
    for (const c of sim.getActiveCivs()) {
      if (c.id === old.id) continue;
      c.inCrisis = false;
      for (const cid of c.cityIds) sim.cities[cid].unrest = 0;
    }
    old.stability = 5;
    old.inCrisis = true;
    old.crisisYears = 3;
    old._crisisYears = 3;
    old._collapseGraceUntil = -1;
    old._graceUntil = -1;
    const oldCap = sim.cities[old.capitalCityId];
    oldCap.unrest = 90;
    const oldCapId = oldCap.id;
    const oldCapX = old.capitalX;
    const oldCapY = old.capitalY;
    const oldColor = { ...old.color };
    const oldColorName = old.colorName;
    const oldLand = old.land;
    const oldTech = old.tech;
    const oldCulture = old.culture;
    const oldPop = oldCap.pop;
    const oldCityTiles = oldCap.tiles;
    const oldBuildingIds = sim.buildings.filter((b) => b.cityId === oldCapId).map((b) => b.id);
    assert.ok(oldBuildingIds.length >= 1, 'setup: capital has buildings');
    const activeBefore = sim.getActiveCivs().length;
    const civCountBefore = sim.civs.length;
    const revStatsBefore = sim.agentStats.revolutions;
    const rebStatsBefore = sim.agentStats.rebellions;
    const ev0 = sim.events.length;
    sim._tickRebellions();
    const rebels = sim.cohorts.filter((c) => c.kind === 'rebel' && c.civId === old.id);
    assert.equal(rebels.length, 1, 'crisis single-city polity spawns one rebel cohort');
    const rebel = rebels[0];
    assert.equal(rebel.targetCityId, oldCapId);
    assert.ok(LEADER_NAMES.includes(rebel.leaderName));
    assert.ok(sim._rebellionCooldownUntil.get(old.id) >= sim.year + TUNING.REBEL_CRISIS_COOLDOWN_MIN);
    let march = 0;
    while (rebel.state === 'travel' && march < 12) {
      sim._tickCohorts();
      march += 1;
    }
    assert.equal(rebel.state, 'working', 'rebel cohort reaches the capital');
    sim._tickRebellions();
    // Old regime dead with citizen-revolution records.
    assert.equal(old.alive, false, 'old regime falls');
    assert.equal(old.causeOfDeath, '시민 혁명');
    assert.equal(old.diedYear, sim.year);
    assert.equal(old.cityIds.length, 0);
    assert.equal(old.cityCount, 0);
    assert.equal(old.pop, 0);
    assert.equal(old.land, 0);
    assert.equal(old.power, 0);
    assert.equal(old.capitalCityId, -1);
    assert.equal(old.capitalX, oldCapX);
    assert.equal(old.capitalY, oldCapY);
    assert.equal(old.goldenAgeUntil, -1);
    assert.equal(old.inCrisis, false);
    assert.equal(old.crisisYears, 0);
    assert.equal(old._crisisYears, 0);
    assert.equal(old.heirIds.length, 1);
    assert.equal(old.successorIds.length, 1);
    const ncId = old.successorIds[0];
    assert.deepEqual(old.heirIds, [ncId]);
    // New polity inherits city, land, color and lineage.
    assert.equal(sim.civs.length, civCountBefore + 1, 'one new regime born');
    const nc = sim.civs[ncId];
    assert.equal(nc.alive, true);
    assert.equal(nc.bornYear, sim.year);
    assert.equal(nc.predecessorId, old.id, 'predecessorId links old regime');
    assert.deepEqual(nc.successorIds, []);
    assert.deepEqual(nc.heirIds, []);
    assert.equal(nc.colorName, oldColorName, 'new regime inherits old color name');
    assert.deepEqual(nc.color, oldColor, 'new regime inherits old palette');
    assert.equal(nc.founderLeader, rebel.leaderName, 'rebel leader becomes founder');
    assert.equal(nc.cityCount, 1);
    assert.deepEqual(nc.cityIds, [oldCapId]);
    assert.equal(nc.capitalCityId, oldCapId);
    assert.equal(nc.capitalX, oldCapX);
    assert.equal(nc.capitalY, oldCapY);
    assert.equal(nc.land, oldLand, 'territory carried over unchanged');
    assert.equal(oldCap.ownerId, nc.id);
    assert.equal(oldCap.lastOwnerId, old.id);
    assert.equal(oldCap.alive, true);
    assert.equal(oldCap.isCapital, true);
    assert.equal(oldCap.tiles, oldCityTiles, 'city territory carried over');
    assert.equal(oldCap.capturedYear, null);
    assert.equal(oldCap.unrest, TUNING.REBEL_UNREST_AFTER);
    for (const b of sim.buildings) {
      if (oldBuildingIds.includes(b.id)) assert.equal(b.civId, nc.id, 'buildings follow the city/regime');
    }
    const popLo = Math.max(1, Math.min(oldPop * TUNING.REBEL_POP_MIN, oldCap.capacity));
    const popHi = Math.max(1, Math.min(oldPop * TUNING.REBEL_POP_MAX, oldCap.capacity));
    assert.ok(oldCap.pop >= popLo - 1e-6 && oldCap.pop <= popHi + 1e-6, `popFactor 0.94..0.98 applied (${oldCap.pop} in ${popLo}..${popHi})`);
    assert.ok(nc.tech / oldTech >= TUNING.REBEL_TECH_MIN - 1e-9 && nc.tech / oldTech <= TUNING.REBEL_TECH_MAX + 1e-9, `revolution tech ratio (${(nc.tech / oldTech).toFixed(3)})`);
    assert.ok(nc.culture / oldCulture >= TUNING.REBEL_CULTURE_MIN - 1e-9 && nc.culture / oldCulture <= TUNING.REBEL_CULTURE_MAX + 1e-9, `revolution culture ratio (${(nc.culture / oldCulture).toFixed(3)})`);
    assert.ok(nc.stability >= TUNING.REBEL_STAB_MIN - 1e-9 && nc.stability <= TUNING.REBEL_STAB_MAX + 1e-9, 'new regime stability 54..64');
    assert.ok(nc._graceUntil - sim.year >= TUNING.REBEL_GRACE_MIN && nc._graceUntil - sim.year <= TUNING.REBEL_GRACE_MAX, 'war grace 15..22y');
    assert.ok(nc._collapseGraceUntil - sim.year >= TUNING.COLLAPSE_GRACE_MIN && nc._collapseGraceUntil - sim.year <= TUNING.COLLAPSE_GRACE_MAX, 'collapse grace 18..25y');
    // Active count unchanged (-1 old +1 new), replacement event is a collapse (not an extra independence).
    assert.equal(sim.getActiveCivs().length, activeBefore, 'active count unchanged (-1 +1)');
    assert.equal(sim.getActiveCivs().includes(nc), true);
    assert.equal(sim.getActiveCivs().includes(old), false);
    const newEvs = sim.events.slice(ev0);
    assert.equal(newEvs.length, 1, 'exactly one event emitted by citizen revolution');
    const ev = newEvs[0];
    assert.equal(ev.type, 'collapse');
    assert.equal(ev.importance, 3);
    assert.ok(ev.title.startsWith('멸망 — ') && ev.title.includes(old.name) && ev.title.includes('시민 혁명'), `revolution title: ${ev.title}`);
    assert.ok(ev.text.includes(oldCap.name) && ev.text.includes(nc.name) && ev.text.includes(rebel.leaderName), 'revolution text names city, new regime and leader');
    assert.ok(ev.text.includes('사라지지'), 'revolution text says city/people did not vanish');
    assert.ok(ev.text.includes('이어받'), 'revolution text says new regime inherited the land');
    assert.equal(ev.civId, old.id);
    assert.equal(ev.cityId, oldCapId);
    assert.equal(ev.x, oldCapX);
    assert.equal(ev.y, oldCapY);
    assert.deepEqual(ev.involved, [old.id, nc.id]);
    assert.deepEqual(ev.successorIds, [nc.id]);
    assert.deepEqual(ev.heirIds, [nc.id]);
    assert.equal(ev.cityId !== undefined, true);
    assert.equal(sim.agentStats.revolutions, revStatsBefore + 1, 'revolution counter incremented');
    assert.equal(sim.agentStats.rebellions, rebStatsBefore, 'rebellions (independence) counter unchanged for collapse revolution');
    const names = [...new Set([old.name, nc.name, oldCap.name, ...sim.cities.map((c) => c.name)])];
    assert.deepEqual(checkEventText(newEvs, names), [], 'revolution event text clean');
    const activeColors = sim.getActiveCivs().map((c) => c.colorName);
    assert.equal(new Set(activeColors).size, activeColors.length, 'active colors unique after revolution');
    checkState(sim, w, 'after last-city revolution', true, false);
  });

  test('last-city citizen revolution is allowed at MAX_ACTIVE_CIVS (24) and multi-city polities never use it', () => {
    const w = generateWorld(70417);
    // (A) At real cap 24: a one-city crisis polity can still undergo regime-swapping revolution.
    const sim = new Simulation(w);
    seedToCap(sim, w);
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'setup: active at cap');
    const one = sim.getActiveCivs().filter((c) => c.cityCount === 1).sort((a, b) => a.id - b.id)[0];
    assert.ok(one, 'setup: at least one single-city polity at cap');
    for (const c of sim.getActiveCivs()) {
      if (c.id === one.id) continue;
      c.inCrisis = false;
      c.crisisYears = 0;
      c._crisisYears = 0;
      for (const cid of c.cityIds) sim.cities[cid].unrest = 0;
    }
    one.stability = 4;
    one.inCrisis = true;
    one.crisisYears = 2;
    one._crisisYears = 2;
    one._collapseGraceUntil = -1;
    const capCity = sim.cities[one.capitalCityId];
    capCity.unrest = 90;
    const capId = capCity.id;
    const oldColorName = one.colorName;
    const activeBefore = sim.getActiveCivs().length;
    const ev0 = sim.events.length;
    sim._tickRebellions();
    const rebel = sim.cohorts.find((c) => c.kind === 'rebel' && c.civId === one.id);
    assert.ok(rebel, 'single-city crisis polity may spawn a rebel cohort at cap');
    let march = 0;
    while (rebel.state === 'travel' && march < 12) {
      sim._tickCohorts();
      march += 1;
    }
    assert.equal(rebel.state, 'working');
    sim._tickRebellions();
    assert.equal(sim.getActiveCivs().length, activeBefore, 'active count stays at cap (-1 +1)');
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS);
    assert.equal(one.alive, false);
    assert.equal(one.causeOfDeath, '시민 혁명');
    assert.equal(one.successorIds.length, 1);
    const nc = sim.civs[one.successorIds[0]];
    assert.deepEqual(one.heirIds, one.successorIds);
    assert.equal(nc.alive, true);
    assert.equal(nc.predecessorId, one.id);
    assert.equal(nc.colorName, oldColorName);
    assert.equal(nc.cityCount, 1);
    assert.equal(nc.cityIds[0], capId);
    assert.equal(capCity.ownerId, nc.id);
    const newEvs = sim.events.slice(ev0);
    assert.equal(newEvs.length, 1);
    assert.equal(newEvs[0].type, 'collapse');
    assert.equal(newEvs[0].importance, 3);
    assert.deepEqual(newEvs[0].successorIds, [nc.id]);
    assert.deepEqual(newEvs[0].heirIds, [nc.id]);
    assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, MAX_ACTIVE_CIVS, '24 distinct active colors after cap revolution');
    checkState(sim, w, 'after cap last-city revolution', true, false);

    // (B) A multi-city polity with crisis/unrest uses one-city breakaway (independence), never collapse/revolution.
    const sim2 = new Simulation(w);
    const multi = sim2.getActiveCivs().filter((c) => c.cityCount >= 2).sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    assert.ok(multi && multi.cityCount >= 2, 'setup: multi-city polity');
    for (const c of sim2.getActiveCivs()) {
      if (c.id === multi.id) continue;
      c.inCrisis = false;
      for (const cid of c.cityIds) sim2.cities[cid].unrest = 0;
    }
    multi.stability = 4;
    multi.inCrisis = true;
    multi.crisisYears = 2;
    multi._crisisYears = 2;
    multi._collapseGraceUntil = -1;
    const targetId = multi.cityIds.find((cid) => cid !== multi.capitalCityId);
    const target = sim2.cities[targetId];
    target.unrest = 90;
    const ev1 = sim2.events.length;
    sim2._tickRebellions();
    const rb2 = sim2.cohorts.find((c) => c.kind === 'rebel' && c.civId === multi.id);
    assert.ok(rb2);
    let march2 = 0;
    while (rb2.state === 'travel' && march2 < 12) {
      sim2._tickCohorts();
      march2 += 1;
    }
    sim2._tickRebellions();
    assert.equal(multi.alive, true, 'multi-city parent survives its uprising');
    assert.ok(multi.cityCount >= 1);
    assert.equal(sim2.civs.some((c) => c.id === multi.id && c.causeOfDeath === '시민 혁명'), false, 'multi-city polity never becomes a citizen revolution');
    assert.equal(sim2.events.slice(ev1)[0].type, 'independence', 'multi-city uprising is reported as independence');
    checkState(sim2, w, 'after multi-city crisis uprising', true, false);
  });
}

/* ------------------------------------------------------------------ */
/* Section 4b: L-02 / L-12 natural 12-seed regression                  */
/* ------------------------------------------------------------------ */

console.log('\n[4b] L-02 / L-12 natural regression (12 seeds × 1,200y)');
test('Dev-S7 gradual crisis regression (12 seeds × 1,200y): city-by-city breakaways, crisis/recovery cycles, revolutions, no instant collapse/absorption, cap ≤ 24', () => {
  const seeds = [70417, 12345, 987654, 424242, 2026, 31337, 777, 55555, 88888, 10101, 4242, 9001];
  const YEARS = 1200;
  let totalYears = 0;
  let yearsAtCap = 0;
  let maxCapStreak = 0;
  let sumActive = 0;
  let minActive = 99;
  let maxActive = 0;
  let absorbed = 0;
  let naturalK23 = 0;
  let nonConquestInternal = 0;
  let revolutionCollapses = 0;
  let conquestCollapses = 0;
  let crisisEntries = 0;
  let recoveries = 0;
  let recoveryEvents = 0;
  let maxPopShare = 0;
  let maxLandShare = 0;
  let maxEventGap = 0;
  let endedBelowCap = 0;
  let seedUsableSeeds = 0;
  let totalCampaigns = 0;
  let totalWon = 0;
  let totalLost = 0;
  let totalStormed = 0;
  let totalRebellions = 0;
  let totalBldDone = 0;
  let totalRoadsDone = 0;
  let totalTrips = 0;
  let totalExclaveCityYears = 0;
  let totalAliveCityYears = 0;
  let totalExclaveEver = 0;
  let maxExclavesAll = 0;
  let totalExclaveRebelSpawns = 0;
  let totalFounderSurvivors = 0;
  let totalCivsEnd = 0;
  let maxTotalCivs = 0;
  let exclaveExample = null;
  const textIssuesAll = [];
  const examples = { recovery: null, revolution: null, campaign: null, rebellion: null, crisis: null };
  for (const seed of seeds) {
    const w = generateWorld(seed);
    const sim = new Simulation(w);
    const founderIds = new Set(sim.getActiveCivs().map((c) => c.id));
    const everExclave = new Set();
    const seenRebelCohorts = new Set();
    const prevCrisis = new Map(sim.civs.map((c) => [c.id, c.inCrisis]));
    const prevRecovery = new Map(sim.civs.map((c) => [c.id, c.recoveryCount]));
    let seedCrisisEntries = 0;
    let seedRecoveries = 0;
    let seedRevolutions = 0;
    let seedNonConquest = 0;
    let seedAbsorb = 0;
    let seedK23 = 0;
    let maxExclavesSeed = 0;
    assert.equal(sim.getActiveCivs().length, INITIAL_CIVS, `seed ${seed}: warm start keeps all ${INITIAL_CIVS} founders`);
    assert.equal(sim.getActiveCivs().every((c) => c.bornYear === 0), true, `seed ${seed}: all warm civs are founders`);
    assert.equal(sim.cohorts.filter((c) => c.kind === 'rebel').length, 0, `seed ${seed}: no rebel cohort during warm start`);
    assert.equal(sim.armies.length, 0, `seed ${seed}: no campaign army during warm start`);
    assert.equal(sim.agentStats.campaigns, 0, `seed ${seed}: no campaign launched during warm start`);
    assert.ok(sim.buildings.length >= 12, `seed ${seed}: starter buildings exist after warm start (${sim.buildings.length})`);
    assert.ok(sim.roads.length >= 1, `seed ${seed}: roads exist after warm start (${sim.roads.length})`);
    assert.ok(sim.cohorts.some((c) => c.kind === 'merchant'), `seed ${seed}: merchants operate after warm start`);
    assert.ok(sim.agentStats.buildingsCompleted >= 10 && sim.agentStats.roadsCompleted >= 1, `seed ${seed}: warm construction happened (${sim.agentStats.buildingsCompleted} buildings, ${sim.agentStats.roadsCompleted} roads)`);
    assert.ok(sim.buildings.every((b, i) => sim.getBuilding(b.id) === b), `seed ${seed}: building lookup works`);
    let curCap = 0;
    let lastEventYear = WARM_START_YEARS;
    let evCursor = sim.events.length;
    for (let y = 0; y < YEARS; y += 1) {
      sim.tick(1);
      const year = sim.year;
      const n = sim.getActiveCivs().length;
      assert.ok(n <= MAX_ACTIVE_CIVS, `seed ${seed} @${year}: active ${n} exceeds cap ${MAX_ACTIVE_CIVS}`);
      assert.ok(n >= 3, `seed ${seed} @${year}: active never drops below 3 (${n})`);
      totalYears += 1;
      sumActive += n;
      if (n < minActive) minActive = n;
      if (n > maxActive) maxActive = n;
      if (n >= MAX_ACTIVE_CIVS) {
        yearsAtCap += 1;
        curCap += 1;
        if (curCap > maxCapStreak) maxCapStreak = curCap;
      } else {
        curCap = 0;
      }
      // Crisis entry / recovery state transitions across all civs alive this year.
      for (const c of sim.civs) {
        const had = prevCrisis.get(c.id) || false;
        const prevRec = prevRecovery.get(c.id) || 0;
        if (c.inCrisis && !had) {
          crisisEntries += 1;
          seedCrisisEntries += 1;
          if (!examples.crisis) examples.crisis = { seed, year, name: c.name, cities: c.cityCount, stability: c.stability };
        }
        if (!c.inCrisis && had && c.recoveryCount > prevRec) {
          recoveries += 1;
          seedRecoveries += 1;
        }
        prevCrisis.set(c.id, c.inCrisis);
        prevRecovery.set(c.id, c.recoveryCount);
      }
      let exclaveNow = 0;
      for (const city of sim._aliveCities) {
        if (!city || !city.alive) continue;
        totalAliveCityYears += 1;
        if (city.isExclave) {
          exclaveNow += 1;
          totalExclaveCityYears += 1;
          everExclave.add(city.id);
          if (!exclaveExample && city.unrestReasons.some((r) => r.startsWith('월경지'))) {
            const eciv = sim.civs[city.ownerId];
            const ecap = eciv ? sim.cities[eciv.capitalCityId] : null;
            exclaveExample = {
              seed,
              year,
              city: city.name,
              civ: eciv ? eciv.name : '?',
              capital: ecap ? ecap.name : '?',
              unrest: city.unrest,
              reasons: city.unrestReasons.slice(),
            };
          }
        }
      }
      if (exclaveNow > maxExclavesSeed) maxExclavesSeed = exclaveNow;
      for (const co of sim.cohorts) {
        if (co.kind !== 'rebel' || seenRebelCohorts.has(co.id)) continue;
        seenRebelCohorts.add(co.id);
        const tc = sim.cities[co.targetCityId];
        if (tc && tc.isExclave) totalExclaveRebelSpawns += 1;
      }
      const hp = sim.history[year];
      let topPop = 0;
      let topLand = 0;
      let landTotal = 0;
      for (const hc of hp.civs) {
        if (hc.pop > topPop) topPop = hc.pop;
        if (hc.land > topLand) topLand = hc.land;
        landTotal += hc.land;
      }
      const ps = hp.totalPop > 0 ? topPop / hp.totalPop : 0;
      const ls = landTotal > 0 ? topLand / landTotal : 0;
      if (ps > maxPopShare) maxPopShare = ps;
      if (ls > maxLandShare) maxLandShare = ls;
      if (sim.events.length > evCursor) {
        const gap = year - lastEventYear - 1;
        if (gap > maxEventGap) maxEventGap = gap;
        for (let ei = evCursor; ei < sim.events.length; ei += 1) {
          const e = sim.events[ei];
          if (e.type === 'golden' && e.title.startsWith('재기 — ')) {
            recoveryEvents += 1;
            if (!examples.recovery) examples.recovery = { seed, year, title: e.title, text: e.text };
          }
          if (e.type === 'independence') {
            assert.ok(e.title.startsWith('봉기 — '), `seed ${seed} @${year}: natural independence is a rebellion (${e.title})`);
            const newIds = Array.isArray(e.involved) ? e.involved.slice(1) : [];
            assert.equal(newIds.length, 1, `seed ${seed} @${year}: one new polity per breakaway`);
            const nc = sim.civs[newIds[0]];
            assert.ok(nc && nc.alive, `seed ${seed} @${year}: breakaway polity alive`);
            assert.equal(nc.cityCount, 1, `seed ${seed} @${year}: breakaway gets exactly one city`);
            assert.equal(nc.predecessorId, null, `seed ${seed} @${year}: breakaway not legacy succession`);
            assert.ok(e.text.includes('한 도시를 잃고'), `seed ${seed} @${year}: one-city breakaway wording`);
          }
          if (e.type === 'collapse') {
            const old = sim.civs[e.civId];
            const cause = old ? old.causeOfDeath : null;
            if (cause === '정복') {
              conquestCollapses += 1;
              assert.equal(e.successorIds, undefined, `seed ${seed} @${year}: conquest has no successorIds`);
            } else if (cause === '시민 혁명') {
              revolutionCollapses += 1;
              seedRevolutions += 1;
              assert.equal(old.alive, false);
              assert.equal(e.cityId !== undefined, true);
              assert.ok(e.title.startsWith('멸망 — ') && e.title.includes('시민 혁명'), `seed ${seed} @${year}: revolution collapse title (${e.title})`);
              assert.deepEqual(e.successorIds, [e.heirIds[0]], `seed ${seed} @${year}: revolution successorIds`);
              assert.deepEqual(e.heirIds, e.successorIds, `seed ${seed} @${year}: revolution heirIds=successorIds`);
              assert.deepEqual(old.heirIds, e.successorIds, `seed ${seed} @${year}: old heirIds`);
              assert.deepEqual(old.successorIds, e.successorIds, `seed ${seed} @${year}: old successorIds`);
              assert.equal(e.involved.length, 2, `seed ${seed} @${year}: revolution involved old+new`);
              const nc = sim.civs[e.successorIds[0]];
              assert.ok(nc && nc.alive && nc.predecessorId === old.id, `seed ${seed} @${year}: revolution successor lineage`);
              assert.equal(nc.cityCount, 1, `seed ${seed} @${year}: revolution inherits the single city`);
              if (!examples.revolution) examples.revolution = { seed, year, oldName: old.name, newName: nc.name, title: e.title, text: e.text };
            } else {
              nonConquestInternal += 1;
              seedNonConquest += 1;
            }
            const isAbs = Array.isArray(e.heirIds) && e.heirIds.length > 0 && Array.isArray(e.successorIds) && e.successorIds.length === 0;
            if (isAbs) {
              absorbed += 1;
              seedAbsorb += 1;
            } else if (Array.isArray(e.successorIds) && e.successorIds.length >= 2) {
              naturalK23 += 1;
              seedK23 += 1;
            }
          }
        }
        lastEventYear = year;
        evCursor = sim.events.length;
      }
    }
    const trailingGap = sim.year - lastEventYear;
    if (trailingGap > maxEventGap) maxEventGap = trailingGap;
    assert.equal(seedNonConquest, 0, `seed ${seed}: no nationwide non-conquest internal collapse (${seedNonConquest})`);
    assert.equal(seedAbsorb, 0, `seed ${seed}: no natural neighbour absorption (${seedAbsorb})`);
    assert.equal(seedK23, 0, `seed ${seed}: no natural multi-successor split (${seedK23})`);
    assert.ok(seedCrisisEntries >= 1, `seed ${seed}: at least one crisis entry occurs naturally (${seedCrisisEntries})`);
    assert.ok(seedRecoveries >= 1, `seed ${seed}: at least one crisis recovery occurs naturally (${seedRecoveries})`);
    const alive = sim.getActiveCivs();
    totalExclaveEver += everExclave.size;
    if (maxExclavesSeed > maxExclavesAll) maxExclavesAll = maxExclavesSeed;
    totalFounderSurvivors += alive.filter((c) => founderIds.has(c.id)).length;
    totalCivsEnd += sim.civs.length;
    if (sim.civs.length > maxTotalCivs) maxTotalCivs = sim.civs.length;
    assert.ok(everExclave.size > 0, `seed ${seed}: exclave cities occur naturally (${everExclave.size} unique)`);
    if (alive.length < MAX_ACTIVE_CIVS) {
      endedBelowCap += 1;
      const site = findTile((x, y, i) => w.land[i] === 1 && sim.tileOwner[i] === -1 && w.suitability[i] >= 0.35 && nearestCityDist(sim, x, y) >= 5);
      if (site) {
        sim.providence = sim.maxProvidence;
        if (sim.getInterventionValidity('seed', site).ok) seedUsableSeeds += 1;
      }
    }
    const names = [...new Set([...sim.civs.map((c) => c.name), ...sim.cities.map((c) => c.name)])];
    const tIss = checkEventText(sim.events.filter((e) => e.year > WARM_START_YEARS), names);
    if (tIss.length) textIssuesAll.push(`seed ${seed}: ${tIss.slice(0, 2).join(' | ')}`);
    assert.ok(sim.buildings.length >= 20, `seed ${seed}: standing buildings after 1200y (${sim.buildings.length})`);
    assert.ok(sim.roads.length >= 5, `seed ${seed}: roads after 1200y (${sim.roads.length})`);
    assert.ok(sim.cohorts.some((c) => c.kind === 'merchant'), `seed ${seed}: merchants active after 1200y`);
    assert.ok(sim.agentStats.buildingsCompleted >= 20, `seed ${seed}: buildings completed (${sim.agentStats.buildingsCompleted})`);
    assert.ok(sim.agentStats.roadsCompleted >= 5, `seed ${seed}: roads completed (${sim.agentStats.roadsCompleted})`);
    assert.ok(sim.agentStats.caravanTrips >= 20, `seed ${seed}: caravan trips (${sim.agentStats.caravanTrips})`);
    assert.ok(sim.agentStats.campaigns >= 1, `seed ${seed}: campaigns launched (${sim.agentStats.campaigns})`);
    assert.ok(sim.agentStats.citiesStormed >= 1, `seed ${seed}: cities stormed (${sim.agentStats.citiesStormed})`);
    assert.ok(sim.agentStats.rebellions >= 1, `seed ${seed}: rebellions succeeded (${sim.agentStats.rebellions})`);
    assert.ok(sim.events.some((e) => e.type === 'conquest' && e.title.startsWith('장군 ')), `seed ${seed}: a conquest names its commanding general`);
    assert.ok(seedRevolutions >= 0);
    totalCampaigns += sim.agentStats.campaigns;
    totalWon += sim.agentStats.campaignsWon;
    totalLost += sim.agentStats.campaignsLost;
    totalStormed += sim.agentStats.citiesStormed;
    totalRebellions += sim.agentStats.rebellions;
    totalBldDone += sim.agentStats.buildingsCompleted;
    totalRoadsDone += sim.agentStats.roadsCompleted;
    totalTrips += sim.agentStats.caravanTrips;
    if (!examples.campaign) {
      const ce = sim.events.find((e) => e.year > WARM_START_YEARS && e.type === 'conquest' && e.title.startsWith('장군 '));
      if (ce) examples.campaign = { seed, year: ce.year, title: ce.title, text: ce.text };
    }
    if (!examples.rebellion) {
      const re = sim.events.find((e) => e.year > WARM_START_YEARS && e.type === 'independence' && e.title.startsWith('봉기 — '));
      if (re) examples.rebellion = { seed, year: re.year, title: re.title, text: re.text };
    }
    checkState(sim, w, `Dev-S7 natural seed ${seed}`, true);
  }
  assert.deepEqual(textIssuesAll, [], `natural crisis/breakaway chronicle text clean: ${textIssuesAll.slice(0, 2).join(' || ')}`);
  assert.equal(absorbed, 0, `no natural absorption (${absorbed})`);
  assert.equal(naturalK23, 0, `no natural k=2/3 multi-successor splits (${naturalK23})`);
  assert.equal(nonConquestInternal, 0, `no natural nationwide internal collapse (${nonConquestInternal})`);
  assert.ok(crisisEntries >= 24, `many crisis entries across 12 seeds (${crisisEntries})`);
  assert.ok(recoveries >= 24, `many crisis recoveries across 12 seeds (${recoveries})`);
  assert.equal(recoveryEvents, recoveries, `each recovery emits one golden 재기 event (${recoveryEvents} vs ${recoveries})`);
  assert.ok(revolutionCollapses >= 2, `last-city citizen revolutions occur naturally (${revolutionCollapses})`);
  assert.ok(conquestCollapses >= 30, `conquest collapses occur naturally (${conquestCollapses})`);
  assert.ok(yearsAtCap / totalYears <= 0.55, `24-cap share bounded (${(yearsAtCap / totalYears * 100).toFixed(1)}% ≤ 55%)`);
  assert.ok(maxCapStreak <= 600, `max consecutive years at cap bounded (${maxCapStreak}y ≤ 600)`);
  assert.ok(endedBelowCap >= 1 || seedUsableSeeds >= 1, `some seed ends below cap (${endedBelowCap}) or has a valid seed site (${seedUsableSeeds})`);
  assert.ok(maxPopShare < 0.35, `no pop monopoly (top pop share ${(maxPopShare * 100).toFixed(1)}% < 35%)`);
  assert.ok(maxLandShare < 0.35, `no land monopoly (top land share ${(maxLandShare * 100).toFixed(1)}% < 35%)`);
  assert.ok(maxEventGap <= 25, `event gap bounded (${maxEventGap}y ≤ 25)`);
  assert.ok(totalCampaigns >= 100, `real campaigns across 12 seeds (${totalCampaigns})`);
  assert.ok(totalWon >= 90, `won campaigns across 12 seeds (${totalWon})`);
  assert.ok(totalWon + totalLost <= totalCampaigns, 'campaign outcome accounting');
  assert.equal(totalStormed, totalWon, 'stormed cities equal won campaigns');
  assert.ok(totalRebellions >= 120, `many city-by-city breakaways across 12 seeds (${totalRebellions})`);
  assert.ok(totalRebellions <= 1500, `breakaways stay bounded in the gradual model (${totalRebellions})`);
  assert.ok(totalExclaveCityYears > 0, `exclave city-years occur naturally (${totalExclaveCityYears})`);
  assert.ok(totalExclaveRebelSpawns > 0, `rebel cohorts target exclave cities naturally (${totalExclaveRebelSpawns})`);
  assert.ok(totalBldDone >= 1200, `buildings completed across 12 seeds (${totalBldDone})`);
  assert.ok(totalRoadsDone >= 200, `roads completed across 12 seeds (${totalRoadsDone})`);
  assert.ok(totalTrips >= 1500, `caravan trips across 12 seeds (${totalTrips})`);
  console.log(`       Dev-S7 12 seeds: avgActive ${(sumActive / totalYears).toFixed(1)} range ${minActive}..${maxActive} | 24-share ${(yearsAtCap / totalYears * 100).toFixed(1)}% maxStreak ${maxCapStreak}y | crisis ${crisisEntries} recoveries ${recoveries} revolutions ${revolutionCollapses} conquests ${conquestCollapses} | breakaways ${totalRebellions}`);
  console.log(`       Dev-S7 politics: absorbed ${absorbed} k23 ${naturalK23} internal ${nonConquestInternal} | ended<24 ${endedBelowCap} seedUsable ${seedUsableSeeds} | top ${(maxPopShare * 100).toFixed(1)}%/${(maxLandShare * 100).toFixed(1)}% | gap ${maxEventGap}y | founders alive end ${totalFounderSurvivors}/72 | civs end ${totalCivsEnd} maxSeed ${maxTotalCivs}`);
  console.log(`       Dev-S7 agents 12 seeds: campaigns ${totalCampaigns} (won ${totalWon}, lost ${totalLost}, stormed ${totalStormed}) | buildings ${totalBldDone} | roads ${totalRoadsDone} | caravans ${totalTrips}`);
  console.log(`       Dev-S7 exclaves 12 seeds: city-years ${totalExclaveCityYears}/${totalAliveCityYears} (${(totalExclaveCityYears / Math.max(1, totalAliveCityYears) * 100).toFixed(1)}%), unique ${totalExclaveEver}, max-at-once ${maxExclavesAll}, exclave rebel spawns ${totalExclaveRebelSpawns}`);
  if (examples.crisis) console.log(`       crisis entry example @${examples.crisis.year} (seed ${examples.crisis.seed}): ${examples.crisis.name} (${examples.crisis.cities} cities, stab ${examples.crisis.stability.toFixed(1)})`);
  if (examples.recovery) console.log(`       recovery example @${examples.recovery.year} (seed ${examples.recovery.seed}): ${examples.recovery.title} — ${examples.recovery.text}`);
  if (examples.revolution) console.log(`       revolution example @${examples.revolution.year} (seed ${examples.revolution.seed}): ${examples.revolution.oldName} → ${examples.revolution.newName} — ${examples.revolution.title}`);
  if (examples.campaign) console.log(`       campaign conquest example @${examples.campaign.year} (seed ${examples.campaign.seed}): ${examples.campaign.title} — ${examples.campaign.text}`);
  if (examples.rebellion) console.log(`       rebellion example @${examples.rebellion.year} (seed ${examples.rebellion.seed}): ${examples.rebellion.title} — ${examples.rebellion.text}`);
  if (exclaveExample) console.log(`       exclave example @${exclaveExample.year} (seed ${exclaveExample.seed}): ${exclaveExample.city} (${exclaveExample.civ}, capital ${exclaveExample.capital}) unrest ${exclaveExample.unrest} — ${exclaveExample.reasons.join(' | ')}`);
});

/* ------------------------------------------------------------------ */
/* Section 4d: Territory connectivity invariant (yearly full audit)    */
/* ------------------------------------------------------------------ */

console.log('\n[4d] Territory connectivity invariant (12 seeds × 1,200y + 5,000y yearly audit)');
test('territory connectivity invariant: 12 seeds × 1,200y + 5,000y audited every year — 8-connected cities, centers owned, zero orphaned tiles', () => {
  const seeds = [70417, 12345, 987654, 424242, 2026, 31337, 777, 55555, 88888, 10101, 4242, 9001];
  const t0 = performance.now();
  let yearChecks = 0;
  let finalCities = 0;
  let finalTiles = 0;
  let maxCityTiles = 0;
  let minCityTiles = Infinity;
  let oneTileCities = 0;
  let maxRadius = 0;
  let maxRadiusRatio = 0;
  let minActive = 99;
  let maxActive = 0;
  let totalOwnedFinal = 0;
  // Dev-S6 exclave natural-run metrics (12 seeds × 1,200y and 5,000y seed 12345).
  let ex12CityYears = 0;
  let ex12AliveCityYears = 0;
  let ex12EverSum = 0;
  let ex12Max = 0;
  let ex12FinalEx = 0;
  let ex12FinalCities = 0;
  let ex5CityYears = 0;
  let ex5AliveCityYears = 0;
  let ex5Max = 0;
  let ex5Example = null;
  const checkFinalShape = (sim, label) => {
    const alive = sim.getActiveCivs();
    assert.ok(alive.length >= 3 && alive.length <= MAX_ACTIVE_CIVS, `${label}: active ${alive.length}`);
    minActive = Math.min(minActive, alive.length);
    maxActive = Math.max(maxActive, alive.length);
    const summary = sim.getSummary();
    assert.ok(summary.totalLand >= 800, `${label}: settled land healthy (${summary.totalLand})`);
    assert.ok(summary.totalCities >= 20, `${label}: cities alive (${summary.totalCities})`);
    totalOwnedFinal += summary.totalLand;
    for (const civ of alive) {
      for (const cid of civ.cityIds) {
        const c = sim.cities[cid];
        finalCities += 1;
        finalTiles += c.tiles;
        if (c.tiles > maxCityTiles) maxCityTiles = c.tiles;
        if (c.tiles < minCityTiles) minCityTiles = c.tiles;
        if (c.tiles === 1) oneTileCities += 1;
        let md = 0;
        for (const idx of c._tileList) {
          const d = Math.hypot((idx % sim.W) - c.x, ((idx / sim.W) | 0) - c.y);
          if (d > md) md = d;
        }
        if (md > maxRadius) maxRadius = md;
        const ratio = md / Math.sqrt(c.tiles);
        if (ratio > maxRadiusRatio) maxRadiusRatio = ratio;
        assert.ok(
          md <= 6 + 1.6 * Math.sqrt(c.tiles),
          `${label}: city ${c.id} compact radius ${md.toFixed(1)} for ${c.tiles} tiles`,
        );
      }
    }
  };
  for (const seed of seeds) {
    const w = generateWorld(seed);
    const sim = new Simulation(w);
    auditTerritory(sim, w, `S5 audit seed ${seed} warm`);
    yearChecks += 1;
    const everExclave = new Set();
    let maxExSeed = 0;
    for (let y = 0; y < 1200; y += 1) {
      sim.tick(1);
      auditTerritory(sim, w, `S5 audit seed ${seed}`);
      yearChecks += 1;
      let exNow = 0;
      for (const city of sim._aliveCities) {
        if (!city || !city.alive) continue;
        ex12AliveCityYears += 1;
        if (city.isExclave) {
          exNow += 1;
          ex12CityYears += 1;
          everExclave.add(city.id);
        }
      }
      if (exNow > maxExSeed) maxExSeed = exNow;
    }
    if (maxExSeed > ex12Max) ex12Max = maxExSeed;
    ex12EverSum += everExclave.size;
    for (const city of sim._aliveCities) {
      ex12FinalCities += 1;
      if (city.isExclave) ex12FinalEx += 1;
    }
    checkFinalShape(sim, `S5 audit seed ${seed}`);
  }
  const w5 = generateWorld(12345);
  const sim5 = new Simulation(w5);
  auditTerritory(sim5, w5, 'S5 audit 5000y seed 12345 warm');
  yearChecks += 1;
  const everExclave5 = new Set();
  for (let y = 0; y < 5000; y += 1) {
    sim5.tick(1);
    auditTerritory(sim5, w5, 'S5 audit 5000y seed 12345');
    yearChecks += 1;
    let exNow5 = 0;
    for (const city of sim5._aliveCities) {
      if (!city || !city.alive) continue;
      ex5AliveCityYears += 1;
      if (city.isExclave) {
        exNow5 += 1;
        ex5CityYears += 1;
        everExclave5.add(city.id);
        if (!ex5Example && city.unrestReasons.some((r) => r.startsWith('월경지'))) {
          const eciv = sim5.civs[city.ownerId];
          const ecap = eciv ? sim5.cities[eciv.capitalCityId] : null;
          ex5Example = {
            year: sim5.year,
            city: city.name,
            civ: eciv ? eciv.name : '?',
            capital: ecap ? ecap.name : '?',
            unrest: city.unrest,
            reasons: city.unrestReasons.slice(),
          };
        }
      }
    }
    if (exNow5 > ex5Max) ex5Max = exNow5;
  }
  const ex5FinalEx = [...sim5._aliveCities].filter((c) => c.isExclave).length;
  const ex5FinalCities = [...sim5._aliveCities].filter((c) => c.alive).length;
  checkFinalShape(sim5, 'S5 audit 5000y seed 12345');
  const ms = performance.now() - t0;
  const avgTiles = (finalTiles / finalCities).toFixed(1);
  console.log(`       territory audit: ${yearChecks} yearly checks, 0 orphaned tiles, ${(ms / 1000).toFixed(1)}s | final cities ${finalCities}, tiles avg ${avgTiles} (min ${minCityTiles}, max ${maxCityTiles}, 1-tile ${oneTileCities}), maxRadius ${maxRadius.toFixed(1)} (ratio ${maxRadiusRatio.toFixed(2)}), active ${minActive}..${maxActive}`);
  console.log(`       S6 exclaves audit: 12-seed city-years ${ex12CityYears}/${ex12AliveCityYears} (${(ex12CityYears / Math.max(1, ex12AliveCityYears) * 100).toFixed(1)}%), unique ${ex12EverSum}, max-at-once ${ex12Max}, final ${ex12FinalEx}/${ex12FinalCities} | 5000y city-years ${ex5CityYears}/${ex5AliveCityYears} (${(ex5CityYears / Math.max(1, ex5AliveCityYears) * 100).toFixed(1)}%), unique ${everExclave5.size}, max-at-once ${ex5Max}, final ${ex5FinalEx}/${ex5FinalCities}, rebellions ${sim5.agentStats.rebellions}, active ${sim5.getActiveCivs().length}`);
  if (ex5Example) console.log(`       S6 5000y exclave example @${ex5Example.year}: ${ex5Example.city} (${ex5Example.civ}, capital ${ex5Example.capital}) unrest ${ex5Example.unrest} — ${ex5Example.reasons.join(' | ')}`);
});

/* ------------------------------------------------------------------ */
/* Section 5: long-run endurance (1500 years, one seed)                */
/* ------------------------------------------------------------------ */

console.log('\n[5] Endurance run (1500 years, seed 31337)');
test('1500-year run stays consistent, alive and non-monopolised', () => {
  const seed = 31337;
  const world = generateWorld(seed);
  const sim = new Simulation(world);
  const t0 = performance.now();
  let minAct = 99;
  let maxAct = 0;
  for (let y = 0; y < 1400; y += 1) {
    sim.tick(1);
    const n = sim.history[sim.year].civs.length;
    if (sim.year > 100) {
      if (n < minAct) minAct = n;
      if (n > maxAct) maxAct = n;
    }
    if ((y + 1) % 50 === 0) checkState(sim, world, `endurance ${seed}`, true);
  }
  checkState(sim, world, `endurance final ${seed}`, true);
  const ms = performance.now() - t0;
  const s = sim.getSummary();
  assert.equal(s.year, 1500);
  assert.ok(sim.getActiveCivs().length >= 3 && sim.getActiveCivs().length <= MAX_ACTIVE_CIVS, `active ${sim.getActiveCivs().length}`);
  assert.ok(minAct >= 3, `min active ${minAct}`);
  assert.ok(maxAct <= MAX_ACTIVE_CIVS);
  assert.ok(s.totalPop >= 3000, `pop ${s.totalPop}`);
  assert.ok(s.wars >= 0);
  const topShare = sim.history[sim.year].civs.reduce((m, c) => Math.max(m, c.pop / Math.max(1, sim.history[sim.year].totalPop)), 0);
  assert.ok(topShare < 0.45, `top pop share ${(topShare * 100).toFixed(0)}%`);
  const c = { found: 0, collapse: 0, indep: 0, war: 0, conquest: 0, peace: 0, era: 0, golden: 0, disaster: 0 };
  for (const e of sim.events) if (e.type in c) c[e.type] += 1;
  assert.ok(c.found >= INITIAL_CIVS + 3, `1500y rebirths (found ${c.found})`);
  assert.ok(c.collapse + c.indep >= 4, `1500y rise & fall churn (collapse ${c.collapse} + indep ${c.indep})`);
  assert.ok(c.collapse >= 1, `1500y has collapses (${c.collapse})`);
  assert.ok(c.war >= 15, `1500y wars (${c.war})`);
  assert.ok(c.conquest >= 1, `1500y conquests (${c.conquest})`);
  assert.ok(c.peace >= 5, `1500y peace (${c.peace})`);
  assert.ok(c.era >= 10, `1500y era advances (${c.era})`);
  console.log(`       seed 31337 @1500: active=${s.activeCivs} pop=${s.totalPop} civsTotal=${sim.civs.length} events=${sim.events.length} (${ms.toFixed(0)}ms)`);
  console.log(`       found=${c.found} collapse=${c.collapse} indep=${c.indep} war=${c.war} conquest=${c.conquest} peace=${c.peace} era=${c.era} golden=${c.golden} disaster=${c.disaster} minAct=${minAct} maxAct=${maxAct}`);
});

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

console.log('\n================ BALANCE REPORT (warm start = year 100, run = 1000 years) ================');
const header = ['seed', 'active', 'civs', 'found', 'collapse', 'indep', 'warDecl', 'warEv', 'camp', 'won', 'lost', 'conq', 'peace', 'era', 'golden', 'disaster', 'minA', 'maxA', 'maxPop%', 'maxLand%', 'pop', 'land', 'topEra'];
console.log(header.join('\t'));
for (const r of balanceRows) {
  console.log([
    r.seed, r.active, r.totalCivs, r.found, r.collapse, r.indep, r.war, r.warTotal, r.campaigns, r.campaignsWon, r.campaignsLost, r.conquest, r.peace, r.era, r.golden, r.disaster,
    r.minActive, r.maxActive, (r.maxPopShare * 100).toFixed(0), (r.maxLandShare * 100).toFixed(0), r.totalPop, r.totalLand, r.topEra,
  ].join('\t'));
}
console.log('\n---- living world (end of 1000-year run, seed-specific) ----');
console.log(['seed', 'bld', 'bldDone', 'bldDmg', 'bldRep', 'roads', 'roadDone', 'cohorts', 'caravanTrips', 'tradeTotal'].join('\t'));
for (const r of balanceRows) {
  console.log([r.seed, r.buildings, r.buildingsCompleted, r.buildingsDamaged, r.buildingsRepaired, r.roads, r.roadsCompleted, r.cohorts, r.caravanTrips, Math.round(r.tradeTotal)].join('\t'));
}
console.log('\n---- observability / text metrics (after warm start) ----');
console.log(['seed', '12max(y)', 'capTurns', 'abs/natK23', 'capIn/out', 'birthGap', 'evGap', 'firstWar', 'goldenMax/civ', 'goldenSameText', 'warSameText', 'suffix', 'textIssues'].join('\t'));
for (const r of balanceRows) {
  console.log([
    r.seed, `${r.max12Streak} ${JSON.stringify(r.max12Range)}`, r.capRegimeTurns, `${r.absorbEvents}/${r.naturalSplitEvents}`, `${r.capEntries}/${r.capExits}`, `${r.maxBirthGap} ${JSON.stringify(r.maxBirthGapRange)}`,
    `${r.maxEventGap} ${JSON.stringify(r.maxEventGapRange)}`, r.firstWarYear, r.maxGoldenPerCiv, r.maxGoldenSameText,
    r.maxWarSameText, r.suffixCount, r.textIssueCount,
  ].join('\t'));
}
console.log('\n================ PERFORMANCE ================');
for (const p of perfRows) {
  console.log(`seed ${p.seed}: world ${p.msWorld.toFixed(0)}ms | warm start ${p.msWarm.toFixed(0)}ms | 1000 years ${p.msRun.toFixed(0)}ms | total ${(p.msWorld + p.msWarm + p.msRun).toFixed(0)}ms`);
}
const avgRun = perfRows.reduce((s, p) => s + p.msRun, 0) / perfRows.length;
console.log(`average 1000-year run: ${avgRun.toFixed(0)}ms (${(avgRun / 1000).toFixed(2)}ms/tick incl. invariant checks)`);

console.log('\n================ EVENT EXAMPLES ================');
{
  const world = generateWorld(70417);
  const sim = new Simulation(world);
  sim.tick(1000);
  const picks = [];
  const want = ['found', 'city', 'era', 'golden', 'war', 'conquest', 'peace', 'collapse', 'independence', 'disaster'];
  for (const type of want) {
    const list = sim.events.filter((e) => e.type === type && e.year > 100);
    const e = list.find((x) => x.importance >= 2) || list[0];
    if (e) picks.push(e);
  }
  for (const e of picks) console.log(`  [${e.year}] (${e.type}, imp ${e.importance}) ${e.title} — ${e.text}`);
  const sample = picks[0];
  console.log('\nEvent object sample:\n' + JSON.stringify(sample, null, 2));
  const civ = sim.getActiveCivs()[0];
  console.log('\nCiv object sample (trimmed):\n' + JSON.stringify({
    id: civ.id, name: civ.name, color: civ.color, colorName: civ.colorName, alive: civ.alive,
    bornYear: civ.bornYear, diedYear: civ.diedYear, causeOfDeath: civ.causeOfDeath,
    predecessorId: civ.predecessorId, successorIds: civ.successorIds,
    capitalCityId: civ.capitalCityId, capitalX: civ.capitalX, capitalY: civ.capitalY,
    tech: Math.round(civ.tech), culture: Math.round(civ.culture), stability: Math.round(civ.stability),
    era: civ.era, goldenAgeUntil: civ.goldenAgeUntil, cityIds: civ.cityIds, cityCount: civ.cityCount,
    pop: civ.pop, land: civ.land, power: civ.power, trait: civ.trait, traitLabel: civ.traitLabel,
    peakPop: civ.peakPop, peakLand: civ.peakLand, peakPower: civ.peakPower, wars: civ.wars,
  }, null, 2));
  const city = sim.getCity(civ.capitalCityId);
  console.log('\nCity object sample:\n' + JSON.stringify(city, null, 2));
}

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const f of failures) {
    console.log(`\n--- ${f.name}\n${f.err && f.err.stack ? f.err.stack : f.err}`);
  }
  process.exit(1);
}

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
      assert.equal(c.isCapital, owner.capitalCityId === c.id, cc('isCapital consistent'));
      assert.ok(c.capacity > 0, cc('alive city capacity > 0'));
    } else {
      assert.equal(c.pop, 0, cc('dead city pop 0'));
      assert.equal(c.tiles, 0, cc('dead city tiles 0'));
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
  }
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
  assert.equal(MAX_ACTIVE_CIVS, 12);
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
  // L-02 / L-12 tuning contract ranges
  assert.ok(TUNING.ABSORB_CHANCE_ONE >= 0.30 && TUNING.ABSORB_CHANCE_ONE <= 0.40, 'absorption chance (1 neighbour) in 0.30..0.40');
  assert.ok(TUNING.ABSORB_CHANCE_MANY >= 0.50 && TUNING.ABSORB_CHANCE_MANY <= 0.60, 'absorption chance (2+ neighbours) in 0.50..0.60');
  assert.ok(TUNING.COLLAPSE_GRACE_MIN >= 18 && TUNING.COLLAPSE_GRACE_MAX <= 25 && TUNING.COLLAPSE_GRACE_MAX >= TUNING.COLLAPSE_GRACE_MIN, 'collapse grace 18..25y');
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
  let capRegimeTurns = 0; // internal collapses/absorptions that turn over a regime while at 12
  let capEntries = 0;
  let capExits = 0;
  let absorbEvents = 0;
  let naturalSplitEvents = 0;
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
        if (prevActiveCount >= MAX_ACTIVE_CIVS) capRegimeTurns += 1;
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
  const counts = {
    found: count('found'), city: count('city'), era: count('era'), golden: count('golden'),
    war: count('war'), conquest: count('conquest'), peace: count('peace'), collapse: count('collapse'),
    indep: count('independence'), disaster: count('disaster'), intervene: count('intervene'),
  };
  const alive = sim.getActiveCivs();
  const summary = sim.getSummary();
  const initialSurvivors = alive.filter((c) => c.bornYear === 0).length;
  const deadCivs = sim.civs.filter((c) => !c.alive);
  const rebirths = sim.civs.filter((c) => c.bornYear > 0).length;

  // ---------------- post-run derived metrics (after warm start, year > 100) ----------------
  const eventsAfter = sim.events.filter((e) => e.year > WARM_START_YEARS);
  const firstWarEv = eventsAfter.find((e) => e.type === 'war');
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
    assert.ok(counts.war <= 110, `wars not too frequent (${counts.war})`);
    assert.ok(counts.conquest >= 3, `conquests happened (${counts.conquest})`);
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
    assert.ok(max12Streak <= 750, `12-civ cap streak bounded (max consecutive years at 12: ${max12Streak} ${JSON.stringify(max12Range)})`);
    assert.ok(capRegimeTurns >= 1, `cap has regime turnover via successors (${capRegimeTurns} replacements at 12)`);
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
    // Dead civs: causes recorded, some by inner collapse as well as conquest.
    for (const d of deadCivs) {
      assert.ok(d.diedYear !== null && d.diedYear >= d.bornYear, `${d.name} diedYear valid`);
      assert.ok(d.causeOfDeath, `${d.name} causeOfDeath`);
    }
    assert.ok(deadCivs.some((d) => d.causeOfDeath !== '정복') || counts.indep >= 3, 'some civilizations fell from internal decline');
    // Some original founder should eventually fall or fracture (cycle), except possibly very resilient ones.
    assert.ok(initialSurvivors <= 5, `at least one founder collapsed (survivors ${initialSurvivors}/6)`);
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
    max12Streak, max12Range, capRegimeTurns, capEntries, capExits, absorbEvents, naturalSplitEvents, maxBirthGap, maxBirthGapRange, maxEventGap, maxEventGapRange, firstWarYear,
    maxGoldenPerCiv, maxGoldenSameText, goldenConsecutiveSame, maxWarPair, maxWarSameText, suffixCount,
    textIssueCount: textIssues.length,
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
  while (sim.getActiveCivs().length < MAX_ACTIVE_CIVS && guard < 20) {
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
    // ~30 years later the capacity bonus is gone
    sim.tick(TUNING.BLESS_YEARS + 2);
    const expected = city.baseCapacity * (1 + TUNING.CAP_ERA * civ.era);
    assert.ok(Math.abs(city.capacity - expected) <= 1, `blessing expired (${city.capacity} vs ${expected.toFixed(0)})`);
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
    const boosted = Math.round(city.baseCapacity * (1 + TUNING.CAP_ERA * civ.era) * TUNING.BLESS_CAP);
    assert.ok(Math.abs(city.capacity - boosted) <= 1, `still blessed at Y+55 (${city.capacity} vs ${boosted})`);
    sim.tick(36); // year Y+91 > Y+90
    const normal = Math.round(city.baseCapacity * (1 + TUNING.CAP_ERA * civ.era));
    assert.ok(Math.abs(city.capacity - normal) <= 1, `blessing expired after extended window (${city.capacity} vs ${normal})`);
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
    // capacity recovers after 10 years
    sim.tick(TUNING.CALAMITY_YEARS + 1);
    const expectedBase = city.baseCapacity * (1 + TUNING.CAP_ERA * civ.era);
    if (civ.alive && city.alive && sim.civs[city.ownerId] === civ) {
      assert.ok(Math.abs(city.capacity - expectedBase) <= 1, `capacity restored after 10 years (${city.capacity} vs ${expectedBase.toFixed(0)})`);
    }
    checkState(sim, world, 'after calamity', true);
  });

  test('calamity on a fragile civilization ends the polity but cities, land and people persist through successors', () => {
    const sim = new Simulation(world);
    // Pick the polity closest to 3 cities (warm-start state has 3-city polities).
    const civ = sim.getActiveCivs().slice().sort((a, b) => Math.abs(a.cityCount - 3) - Math.abs(b.cityCount - 3) || a.id - b.id)[0];
    assert.equal(civ.cityCount, 3, 'setup: 3-city polity');
    civ.stability = 10; // white-box setup: bring stability into collapse range
    const city = sim.getCity(civ.capitalCityId);
    const tile = { x: city.x, y: city.y };
    const ev0 = sim.events.length;
    // snapshots before the collapse
    const oldCities = civ.cityIds.slice();
    const oldCityObjs = oldCities.map((id) => sim.cities[id]);
    const oldCityPop = oldCityObjs.reduce((s, c) => s + c.pop, 0);
    const oldLand = civ.land;
    const oldColor = { ...civ.color };
    const oldColorName = civ.colorName;
    const oldCapX = civ.capitalX;
    const oldCapY = civ.capitalY;
    const oldTech = civ.tech;
    const oldCulture = civ.culture;
    assert.ok(oldCulture > 0, 'setup: old civ has culture');
    const activeBefore = sim.getActiveCivs().length;
    const worldPopBefore = sim.getSummary().totalPop;
    const aliveCityCountBefore = sim.cities.filter((c) => c.alive).length;
    const ruinsBefore = sim.ruins.length;
    let unownedBefore = 0;
    for (let i = 0; i < sim.tileOwner.length; i += 1) if (sim.tileOwner[i] === -1) unownedBefore += 1;
    const oldTiles = [];
    for (let i = 0; i < sim.tileOwner.length; i += 1) if (sim.tileOwner[i] === civ.id) oldTiles.push(i);
    assert.ok(oldTiles.length > 0, 'setup: old civ owns tiles');
    const otherActiveColors = new Set(sim.getActiveCivs().filter((c) => c.id !== civ.id).map((c) => c.colorName));

    // Force the deterministic k=2 split (chance=false skips the optional k=3 roll; slotsAfter > 1
    // so the L-02 cap-absorption branch is not taken).
    const origChance = sim.rng.chance.bind(sim.rng);
    sim.rng.chance = () => false;
    let res;
    try {
      res = sim.intervene('calamity', tile);
    } finally {
      sim.rng.chance = origChance;
    }
    assert.equal(res.ok, true, res.message);
    assert.equal(civ.alive, false, 'polity collapsed from the calamity (stability ≤ 6 rule)');
    assert.equal(civ.diedYear, sim.year);
    assert.equal(civ.causeOfDeath, '대재앙');
    assert.equal(civ.cityIds.length, 0);
    assert.equal(civ.cityCount, 0);
    assert.equal(civ.pop, 0);
    assert.equal(civ.land, 0);
    assert.equal(civ.power, 0);
    assert.deepEqual(civ.wars, []);
    assert.equal(civ.capitalCityId, -1);
    assert.equal(civ.capitalX, oldCapX, 'capitalX keeps last capital coordinate');
    assert.equal(civ.capitalY, oldCapY, 'capitalY keeps last capital coordinate');
    assert.equal(civ.goldenAgeUntil, -1);
    assert.equal(civ._frontier.length, 0);
    assert.equal(civ._crisisYears, 0);
    assert.equal(civ._expAcc, 0);

    const newEvents = sim.events.slice(ev0);
    assert.deepEqual(newEvents.map((e) => e.type), ['intervene', 'collapse'], 'intervene then collapse event (no extra events)');
    const col = newEvents[1];
    assert.equal(col.importance, 3);
    assert.equal(col.civId, civ.id);
    assert.equal(col.x, oldCapX);
    assert.equal(col.y, oldCapY);
    assert.ok(col.title.startsWith('멸망 — ') && col.title.includes(civ.name), `title keeps the collapse series: ${col.title}`);
    assert.ok(Array.isArray(col.successorIds) && col.successorIds.length >= 1 && col.successorIds.length <= 3, 'collapse event lists 1..3 successors');
    assert.deepEqual(col.involved, [civ.id, ...col.successorIds], 'involved = old civ + successors');
    assert.deepEqual(civ.successorIds, col.successorIds, 'old civ preserves successorIds');
    const succs = col.successorIds.map((id) => sim.civs[id]);
    assert.equal(new Set(col.successorIds).size, succs.length, 'successor ids unique');

    // split rule for this deterministic setup: 3 cities + ample slots -> k = 2 (main 2 + remote 1)
    assert.equal(oldCities.length, 3, 'setup: 3-city polity');
    assert.ok(activeBefore <= MAX_ACTIVE_CIVS - 2, 'setup: at least 2 slots after collapse');
    assert.equal(succs.length, 2, '3-city polity splits into 2 successors');
    assert.equal(succs[0].cityCount, 2, 'main successor keeps old capital + closest city');
    assert.equal(succs[1].cityCount, 1, 'remote successor gets the farthest city');
    assert.ok(succs[0].cityIds.includes(city.id), 'old capital stays with main successor');
    assert.deepEqual(civ.heirIds, col.successorIds, 'successor collapse heirIds = successorIds');
    assert.deepEqual(col.heirIds, col.successorIds, 'collapse event heirIds = successorIds');
    for (const s of succs) {
      assert.ok(s._collapseGraceUntil - sim.year >= TUNING.COLLAPSE_GRACE_MIN && s._collapseGraceUntil - sim.year <= TUNING.COLLAPSE_GRACE_MAX, 'successor collapse grace 18..25y');
    }
    assert.equal(succs[0].colorName, oldColorName, 'main successor inherits old color name');
    assert.deepEqual(succs[0].color, oldColor, 'main successor inherits old palette');
    assert.notEqual(succs[1].colorName, oldColorName, 'additional successor gets a fresh color');
    assert.ok(!otherActiveColors.has(succs[1].colorName), 'additional successor color avoids other active colors');
    assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, sim.getActiveCivs().length, 'active colors unique after collapse');
    const activeNames = sim.getActiveCivs().map((c) => c.name);
    assert.equal(new Set(activeNames).size, activeNames.length, 'civ names unique after collapse');

    // old cities, territory and population move intact to the successors
    const allSuccCityIds = succs.flatMap((s) => s.cityIds);
    assert.equal(allSuccCityIds.length, oldCities.length, 'every old city belongs to exactly one successor');
    assert.deepEqual([...allSuccCityIds].sort((a, b) => a - b), [...oldCities].sort((a, b) => a - b), 'old city ids partitioned');
    assert.equal(succs.reduce((s, c) => s + c.cityCount, 0), oldCities.length);
    assert.equal(succs.reduce((s, c) => s + c.land, 0), oldLand, 'all old territory transferred');
    for (const oc of oldCityObjs) {
      assert.equal(oc.alive, true, `city ${oc.name} stays alive`);
      assert.ok(oc.pop > 0, `city ${oc.name} keeps population`);
      assert.ok(oc.tiles >= 1, `city ${oc.name} keeps tiles`);
      assert.ok(succs.some((s) => s.id === oc.ownerId), `city ${oc.name} owned by a successor`);
      assert.equal(oc.lastOwnerId, civ.id, 'lastOwnerId records old polity');
    }
    for (const idx of oldTiles) {
      assert.ok(col.successorIds.includes(sim.tileOwner[idx]), `old tile ${idx} transferred to a successor`);
    }
    for (let i = 0; i < sim.tileOwner.length; i += 1) assert.notEqual(sim.tileOwner[i], civ.id, 'collapsed civ owns no tiles');
    let unownedAfter = 0;
    for (let i = 0; i < sim.tileOwner.length; i += 1) if (sim.tileOwner[i] === -1) unownedAfter += 1;
    assert.equal(unownedAfter, unownedBefore, 'no tile released to unowned land');
    assert.equal(sim.cities.filter((c) => c.alive).length, aliveCityCountBefore, 'no city died');
    assert.equal(sim.ruins.length, ruinsBefore, 'non-conquest collapse does not add ruins');

    // successor inheritance parameters (section 3 contract)
    for (const s of succs) {
      assert.equal(s.alive, true);
      assert.equal(s.bornYear, sim.year);
      assert.equal(s.predecessorId, civ.id);
      assert.ok(s.capitalCityId >= 0);
      const cap = sim.cities[s.capitalCityId];
      assert.equal(cap.ownerId, s.id);
      for (const cid of s.cityIds) {
        const c = sim.cities[cid];
        assert.ok(c.pop <= cap.pop + 1e-9, 'successor capital is the most populous city in its group');
      }
      assert.ok(s.stability >= 58 - 1e-9 && s.stability <= 68 + 1e-9, `successor stability 58..68 (${s.stability})`);
      assert.ok(s._graceUntil - sim.year >= 15 && s._graceUntil - sim.year <= 20, 'successor grace 15..20y');
      assert.ok(s.tech / oldTech >= 0.74 - 1e-9 && s.tech / oldTech <= 0.84 + 1e-9, `successor tech ratio 0.74..0.84 (${(s.tech / oldTech).toFixed(3)})`);
      assert.ok(s.culture / oldCulture >= 0.48 - 1e-9 && s.culture / oldCulture <= 0.60 + 1e-9, `successor culture ratio 0.48..0.60 (${(s.culture / oldCulture).toFixed(3)})`);
    }
    const succPop = succs.reduce((s, c) => s + c.pop, 0);
    assert.ok(succPop >= oldCityPop * 0.55, `successor population preserves most of the old population (${(succPop / oldCityPop).toFixed(3)}x)`);
    assert.ok(succPop <= oldCityPop * 0.95, `successor population reflects calamity + popFactor (${(succPop / oldCityPop).toFixed(3)}x)`);
    const worldPopAfter = sim.getSummary().totalPop;
    assert.ok(worldPopAfter >= worldPopBefore - oldCityPop * 0.45, `world population preserved (${worldPopBefore} → ${worldPopAfter})`);
    assert.ok(worldPopAfter <= worldPopBefore + 1, 'world population does not grow from a collapse');

    // event text: state fell, land & people carried on through successors; josa clean
    assert.ok(/사라지지|떠나지/.test(col.text), `collapse text says people/land did not vanish: ${col.text}`);
    assert.ok(/이어받|이어졌/.test(col.text), `collapse text says successors inherited: ${col.text}`);
    assert.ok(!/폐허만 남았다|황야가 도읍을 삼켰다|뿔뿔이 흩어지고/.test(col.text), 'old disappearance wording removed');
    assert.ok(col.text.includes(civ.name));
    for (const s of succs) assert.ok(col.text.includes(s.name), 'collapse text names each successor');
    const textNames = [...new Set([civ.name, ...succs.map((s) => s.name), ...oldCityObjs.map((c) => c.name), city.name])];
    assert.deepEqual(checkEventText(newEvents, textNames), [], 'collapse/intervene text clean');

    // cascade message keeps old wording and adds successor inheritance
    assert.ok(res.message.includes(city.name));
    assert.ok(res.message.includes(civ.name));
    assert.ok(res.message.includes('무너졌'));
    for (const s of succs) assert.ok(res.message.includes(s.name), `cascade message names successor ${s.name}`);
    assert.ok(res.message.includes('이어졌습니다'), 'cascade message mentions inheritance');

    // old capital tile is still owned by the main successor, not unowned
    assert.equal(sim.getCivAtTile(city.x, city.y), succs[0], 'old capital tile belongs to main successor');
    checkState(sim, world, 'after calamity collapse', true, false);

    // never revives; lineage survives subsequent ticks
    sim.tick(50);
    assert.equal(civ.alive, false);
    assert.equal(sim.getActiveCivs().includes(civ), false);
    assert.deepEqual(civ.successorIds, col.successorIds, 'successorIds preserved in history');
    checkState(sim, world, 'after calamity collapse +50y', true);
  });

  test('natural internal collapse preserves cities, territory, population, history and splits by distance', () => {
    const seed = 70417;
    const w = generateWorld(seed);
    const sim = new Simulation(w);
    let found = null;
    for (let y = 0; y < 1200 && !found; y += 1) {
      const activeBefore = sim.getActiveCivs().length;
      const snap = new Map();
      for (const c of sim.getActiveCivs()) {
        snap.set(c.id, {
          cityIds: c.cityIds.slice(),
          land: c.land,
          pop: c.pop,
          color: { ...c.color },
          colorName: c.colorName,
          capitalCityId: c.capitalCityId,
          capitalX: c.capitalX,
          capitalY: c.capitalY,
          tech: c.tech,
          culture: c.culture,
          successorIds: c.successorIds.slice(),
          predecessorId: c.predecessorId,
        });
      }
      const aliveCityIdsBefore = new Set(sim.cities.filter((c) => c.alive).map((c) => c.id));
      const worldPopBefore = sim.getSummary().totalPop;
      const ruinsBefore = sim.ruins.length;
      let unownedBefore = 0;
      for (let i = 0; i < sim.tileOwner.length; i += 1) if (sim.tileOwner[i] === -1) unownedBefore += 1;
      sim.tick(1);
      const collapses = sim.events.filter((e) => e.year === sim.year && e.type === 'collapse' && Array.isArray(e.successorIds) && e.successorIds.length > 0);
      if (!collapses.length) continue;
      // Keep the continuity snapshot clean: skip years where a conquest also moved cities.
      if (sim.events.some((e) => e.year === sim.year && e.type === 'conquest')) continue;
      const ev = collapses[0];
      const pre = snap.get(ev.civId);
      assert.ok(pre, 'collapsing civ existed before the tick');
      const old = sim.civs[ev.civId];
      const succs = ev.successorIds.map((id) => sim.civs[id]);
      const n = pre.cityIds.length;
      const slotsAfter = MAX_ACTIVE_CIVS - (activeBefore - 1);
      const k = succs.length;
      found = { year: sim.year, oldName: old.name, succNames: succs.map((s) => s.name), k };

      // old polity retired, successors alive and linked
      assert.equal(old.alive, false);
      assert.equal(old.diedYear, sim.year);
      assert.equal(old.causeOfDeath, '내란과 쇠퇴');
      assert.equal(old.cityIds.length, 0);
      assert.equal(old.cityCount, 0);
      assert.equal(old.pop, 0);
      assert.equal(old.land, 0);
      assert.equal(old.power, 0);
      assert.equal(old.capitalCityId, -1);
      assert.equal(old.capitalX, pre.capitalX);
      assert.equal(old.capitalY, pre.capitalY);
      assert.equal(old.goldenAgeUntil, -1);
      assert.equal(old._frontier.length, 0);
      assert.equal(old._crisisYears, 0);
      assert.equal(old._expAcc, 0);
      assert.deepEqual(old.successorIds, ev.successorIds);
      assert.equal(ev.involved.length, 1 + k);
      assert.deepEqual(ev.involved, [old.id, ...ev.successorIds]);
      assert.equal(ev.importance, 3);
      assert.equal(ev.civId, old.id);
      assert.equal(ev.x, pre.capitalX);
      assert.equal(ev.y, pre.capitalY);
      assert.ok(ev.title.startsWith('멸망 — ') && ev.title.includes(old.name));

      // successor count rule
      assert.ok(k >= 1 && k <= 3);
      assert.ok(k <= Math.min(slotsAfter, n, 3), `k <= min(slotsAfter=${slotsAfter}, cities=${n}, 3)`);
      if (n <= 2 || slotsAfter === 1) assert.equal(k, 1, '1~2 cities or 1 slot -> single successor');
      else assert.ok(k >= 2, '3+ cities with slots -> split');
      if (n < 4 || slotsAfter < 3) assert.notEqual(k, 3, '3 successors only possible with 4+ cities and 3+ slots');
      assert.ok(sim.getActiveCivs().length <= MAX_ACTIVE_CIVS, 'active count <= 12 after collapse');

      // split geometry: old capital in main; main has capital + closest cities; remotes are single farthest cities
      assert.ok(succs[0].cityIds.includes(pre.capitalCityId), 'old capital belongs to main successor');
      assert.ok(succs[0].cityCount >= n - (k - 1), 'main keeps capital and closest cities');
      for (let j = 1; j < k; j += 1) assert.equal(succs[j].cityCount, 1, 'each remote successor gets one farthest city');
      const mainRest = succs[0].cityIds.filter((cid) => cid !== pre.capitalCityId).map((cid) => sim.cities[cid]);
      const anchor = sim.cities[pre.capitalCityId];
      const remoteCities = succs.slice(1).map((s) => sim.cities[s.cityIds[0]]);
      for (const rc of remoteCities) {
        const dR = Math.hypot(rc.x - anchor.x, rc.y - anchor.y);
        for (const mc of mainRest) {
          const dM = Math.hypot(mc.x - anchor.x, mc.y - anchor.y);
          assert.ok(dR >= dM - 1e-9, 'remote city is at least as far from old capital as main-group cities');
        }
      }
      for (const s of succs) {
        assert.equal(s.alive, true);
        assert.equal(s.bornYear, sim.year);
        assert.equal(s.predecessorId, old.id);
        assert.ok(s.cityCount >= 1);
        const cap = sim.cities[s.capitalCityId];
        assert.equal(cap.ownerId, s.id);
        for (const cid of s.cityIds) assert.ok(sim.cities[cid].pop <= cap.pop + 1e-9, 'group capital is most populous');
      }

      // color continuity and uniqueness, unique names
      assert.equal(succs[0].colorName, pre.colorName, 'main successor inherits old color name');
      assert.deepEqual(succs[0].color, pre.color, 'main successor inherits old palette');
      for (let j = 1; j < k; j += 1) assert.notEqual(succs[j].colorName, pre.colorName, 'extra successors get fresh colors');
      assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, sim.getActiveCivs().length, 'active colors unique');
      const namesNow = sim.getActiveCivs().map((c) => c.name);
      assert.equal(new Set(namesNow).size, namesNow.length, 'civ names unique');
      for (const s of succs) assert.equal(s.name, s.name.trim());

      // cities / territory / population continuity
      for (const cid of pre.cityIds) {
        const c = sim.cities[cid];
        assert.equal(c.alive, true, `old city ${c.name} stays alive`);
        assert.ok(ev.successorIds.includes(c.ownerId), `old city ${c.name} owned by a successor`);
        assert.ok(c.pop > 0, `old city ${c.name} keeps population`);
        assert.ok(c.tiles >= 1, `old city ${c.name} keeps tiles`);
      }
      for (const cid of aliveCityIdsBefore) assert.equal(sim.cities[cid].alive, true, 'no living city died');
      const succLand = succs.reduce((s, c) => s + c.land, 0);
      assert.ok(succLand >= pre.land, `all old territory transferred (${succLand} >= ${pre.land})`);
      for (let i = 0; i < sim.tileOwner.length; i += 1) assert.notEqual(sim.tileOwner[i], old.id, 'old civ owns no tiles');
      let unownedAfter = 0;
      for (let i = 0; i < sim.tileOwner.length; i += 1) if (sim.tileOwner[i] === -1) unownedAfter += 1;
      assert.ok(unownedAfter <= unownedBefore, 'no tile released to unowned land');
      assert.equal(sim.ruins.length, ruinsBefore, 'natural collapse does not add ruins');
      const succPop = succs.reduce((s, c) => s + c.pop, 0);
      assert.ok(succPop >= pre.pop * 0.78 && succPop <= pre.pop * 1.05, `successor pop keeps old population (${pre.pop} → ${succPop})`);
      const worldPopAfter = sim.getSummary().totalPop;
      assert.ok(worldPopAfter >= worldPopBefore * 0.85, `world pop preserved (${worldPopBefore} → ${worldPopAfter})`);

      // history snapshot: old civ last appears in the previous year; successors appear this year
      const hpPrev = sim.history[sim.year - 1];
      const hpNow = sim.history[sim.year];
      assert.ok(hpPrev.civs.some((hc) => hc.id === old.id), 'old civ was alive in previous history snapshot');
      assert.equal(hpNow.civs.some((hc) => hc.id === old.id), false, 'old civ gone from current history snapshot');
      for (const sid of ev.successorIds) assert.ok(hpNow.civs.some((hc) => hc.id === sid), 'successor present in current history snapshot');
      assert.ok(hpNow.civs.length <= MAX_ACTIVE_CIVS);
      assert.ok(hpNow.totalPop >= hpPrev.totalPop * 0.85, 'history totalPop preserved across collapse');

      // event wording + josa
      assert.ok(/사라지지|떠나지/.test(ev.text), `collapse text says land/people persisted: ${ev.text}`);
      assert.ok(/이어받|이어졌/.test(ev.text), `collapse text mentions inheritance: ${ev.text}`);
      assert.ok(!/폐허만 남았다|황야가 도읍을 삼켰다|뿔뿔이 흩어지고/.test(ev.text));
      for (const s of succs) assert.ok(ev.text.includes(s.name));
      const textNames = [...new Set([old.name, ...succs.map((s) => s.name), ...sim.cities.map((c) => c.name)])];
      assert.deepEqual(checkEventText([ev], textNames), [], 'natural collapse text clean');

      checkState(sim, w, 'after natural internal collapse', true);
    }
    assert.ok(found, 'found a natural internal collapse within 1200 years');
    console.log(`       natural collapse @${found.year}: ${found.oldName} → [${found.succNames.join(', ')}] (k=${found.k})`);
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

  test('independence split regression: parent survives, fresh color, predecessorId null, default ratios', () => {
    const seed = 70417;
    const w = generateWorld(seed);
    const sim = new Simulation(w);
    let ev = null;
    let parentBefore = null;
    for (let y = 0; y < 1200 && !ev; y += 1) {
      const snap = new Map(sim.getActiveCivs().map((c) => [c.id, {
        cityIds: c.cityIds.slice(),
        successorIds: c.successorIds.slice(),
        predecessorId: c.predecessorId,
      }]));
      sim.tick(1);
      ev = sim.events.find((e) => e.year === sim.year && e.type === 'independence');
      if (ev) parentBefore = snap.get(ev.civId);
    }
    assert.ok(ev, 'found an independence event within 1200 years');
    assert.ok(parentBefore, 'parent existed before split');
    const parent = sim.civs[ev.civId];
    assert.equal(parent.alive, true, 'parent survives a breakaway');
    assert.ok(parent.cityCount >= 1, 'parent keeps its remaining cities');
    const newIds = ev.involved.slice(1);
    assert.ok(newIds.length >= 1);
    assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, sim.getActiveCivs().length, 'active colors unique after split');
    for (const nid of newIds) {
      const nc = sim.civs[nid];
      assert.equal(nc.alive, true);
      assert.equal(nc.bornYear, sim.year);
      assert.equal(nc.predecessorId, null, 'independence is not legacy succession');
      assert.deepEqual(nc.successorIds, []);
      assert.deepEqual(nc.heirIds, [], 'independence civ starts with empty heirIds');
      assert.notEqual(nc.colorName, parent.colorName, 'breakaway picks a fresh color');
      assert.equal(parent.successorIds.includes(nid), false, 'parent.successorIds untouched by independence');
      assert.ok(nc.cityCount >= 1);
      for (const cid of nc.cityIds) {
        const c = sim.cities[cid];
        assert.equal(c.alive, true);
        assert.equal(c.ownerId, nc.id);
        assert.equal(c.lastOwnerId, parent.id);
        assert.equal(parent.cityIds.includes(cid), false);
      }
      const techRatio = nc.tech / parent.tech;
      assert.ok(techRatio >= 0.58 - 1e-9 && techRatio <= 0.68 + 1e-9, `default tech ratio 0.58..0.68 (${techRatio.toFixed(3)})`);
      assert.ok(Math.abs(nc.culture - parent.culture * 0.35) < 1e-9, 'default culture ratio 0.35');
      assert.ok(nc.stability >= 55 - 1e-9 && nc.stability <= 65 + 1e-9, `default stability 55..65 (${nc.stability})`);
      assert.equal(nc._graceUntil, sim.year + TUNING.GRACE_YEARS, 'default grace period');
    }
    assert.deepEqual(parent.successorIds, parentBefore.successorIds, 'parent successorIds unchanged');
    assert.equal(parent.predecessorId, parentBefore.predecessorId);
    assert.ok(parent.cityIds.length < parentBefore.cityIds.length, 'parent lost cities to breakaway');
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

  test('3-way collapse split (4+ cities, 3+ slots): main keeps capital + closest cities, two farthest cities become separate successors', () => {
    const sim = new Simulation(world);
    const civ = sim.getActiveCivs().slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    // white-box setup: make sure the chosen polity has 4+ cities at home and 3+ slots exist
    let guard = 0;
    while (civ.cityCount < 4 && guard < 10) {
      guard += 1;
      const site = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.5 && nearestCityDist(sim, x, y) >= 5);
      assert.ok(site, 'found free fertile site for extra test city');
      sim._foundCity(civ, site.x, site.y, 300, {});
      sim._recalcCiv(civ);
    }
    assert.ok(civ.cityCount >= 4, `setup: civ has 4+ cities (${civ.cityCount})`);
    const activeBefore = sim.getActiveCivs().length;
    assert.ok(MAX_ACTIVE_CIVS - (activeBefore - 1) >= 3, 'setup: 3+ slots after collapse');
    const oldCities = civ.cityIds.slice();
    const oldCapId = civ.capitalCityId;
    const oldColor = { ...civ.color };
    const oldColorName = civ.colorName;
    const oldLand = civ.land;
    const n = oldCities.length;
    // white-box: force the probabilistic k=3 roll (only rng.chance(0.5) in the collapse path)
    const origChance = sim.rng.chance.bind(sim.rng);
    sim.rng.chance = () => true;
    try {
      sim._collapseCiv(civ, '내란과 쇠퇴');
    } finally {
      sim.rng.chance = origChance;
    }
    assert.equal(civ.alive, false);
    assert.equal(civ.successorIds.length, 3, '4+ cities with 3+ slots splits into 3 successors');
    assert.deepEqual(civ.heirIds, civ.successorIds, '3-way split heirIds = successorIds');
    const colEv = sim.events[sim.events.length - 1];
    assert.equal(colEv.type, 'collapse');
    assert.deepEqual(colEv.successorIds, civ.successorIds);
    assert.deepEqual(colEv.heirIds, civ.successorIds);
    const succs = civ.successorIds.map((id) => sim.civs[id]);
    assert.equal(succs[0].cityCount, n - 2, 'main successor keeps capital + closest n-2 cities');
    assert.equal(succs[1].cityCount, 1, 'first remote successor gets one farthest city');
    assert.equal(succs[2].cityCount, 1, 'second remote successor gets one farthest city');
    assert.ok(succs[0].cityIds.includes(oldCapId), 'old capital stays with main successor');
    assert.equal(succs[0].colorName, oldColorName);
    assert.deepEqual(succs[0].color, oldColor);
    assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, sim.getActiveCivs().length, 'active colors unique');
    assert.equal(succs.reduce((s, c) => s + c.land, 0), oldLand, 'all territory partitioned');
    assert.deepEqual(
      succs.flatMap((s) => s.cityIds).sort((a, b) => a - b),
      oldCities.slice().sort((a, b) => a - b),
      'all old cities partitioned across 3 successors',
    );
    for (const s of succs) {
      assert.equal(s.alive, true);
      assert.equal(s.predecessorId, civ.id);
      assert.ok(s.stability >= 58 - 1e-9 && s.stability <= 68 + 1e-9);
      assert.ok(s.cityCount >= 1);
    }
    assert.ok(sim.getActiveCivs().length <= MAX_ACTIVE_CIVS, 'active count <= 12 after 3-way split');
    checkState(sim, world, 'after 3-way collapse split', true, false);
  });

  test('calamity (L-01): owned tile never falls back to another civ\'s city; owner\'s own city wins', () => {
    const sim = new Simulation(world);
    let cross = null; // owned by A, no A city within 12, but another civ's city within 12
    let ownerPriority = null; // owned by A, A city within 12, but another civ's city is closer
    for (let k = 0; k < 500 && !(cross && ownerPriority); k += 1) {
      if (k > 0) sim.tick(1);
      cross = null;
      ownerPriority = null;
      for (let y = 0; y < world.height && !(cross && ownerPriority); y += 1) {
        for (let x = 0; x < world.width; x += 1) {
          const o = sim.tileOwner[y * world.width + x];
          if (o < 0) continue;
          const ow = sim.civs[o];
          let dOwn = Infinity;
          let ownCity = null;
          for (const cid of ow.cityIds) {
            const c = sim.cities[cid];
            const d = Math.hypot(c.x - x, c.y - y);
            if (d < dOwn) { dOwn = d; ownCity = c; }
          }
          let dOther = Infinity;
          let otherCity = null;
          for (const c of sim.cities) {
            if (!c.alive || c.ownerId === o) continue;
            const d = Math.hypot(c.x - x, c.y - y);
            if (d < dOther) { dOther = d; otherCity = c; }
          }
          if (!cross && dOwn > 12 + 1e-9 && dOther <= 12 && otherCity) cross = { x, y, owner: ow, ownCity, otherCity, dOwn, dOther };
          if (!ownerPriority && dOwn <= 12 && dOther < dOwn - 0.5 && otherCity) ownerPriority = { x, y, owner: ow, ownCity, otherCity, dOwn, dOther };
          if (cross && ownerPriority) break;
        }
      }
    }
    assert.ok(cross, 'found an owned tile beyond 12 of its owner\'s cities but within 12 of another civ\'s city');
    assert.ok(ownerPriority, 'found an owned tile where another civ\'s city is closer than the owner\'s');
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

  test('calamity collapse keeps old land owned by successors; seed still works on unowned fertile land', () => {
    const sim = new Simulation(world);
    const civ = sim.getActiveCivs()[0];
    const city = sim.getCity(civ.capitalCityId);
    civ.stability = 5;
    const r = sim.intervene('calamity', { x: city.x, y: city.y });
    assert.equal(r.ok, true, r.message);
    assert.equal(civ.alive, false);
    assert.ok(civ.successorIds.length >= 1, 'successor inherited the land');
    const oldCapIdx = city.y * world.width + city.x;
    assert.ok(civ.successorIds.includes(sim.tileOwner[oldCapIdx]), 'old capital tile is owned by a successor');
    const oldTileValidity = sim.getInterventionValidity('seed', { x: city.x, y: city.y });
    assert.equal(oldTileValidity.ok, false, 'old capital land is not unowned after collapse');
    assert.ok(oldTileValidity.reason.includes('이미 문명이 차지한 땅'), `reason mentions occupied land (${oldTileValidity.reason})`);
    // unowned fertile land elsewhere still accepts a seed
    const site = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.35 && nearestCityDist(sim, x, y) >= 5);
    assert.ok(site, 'found unowned fertile land');
    sim.providence = sim.maxProvidence;
    const activeBefore = sim.getActiveCivs().length;
    const seeded = sim.intervene('seed', site);
    assert.equal(seeded.ok, true, seeded.message);
    assert.equal(sim.getActiveCivs().length, activeBefore + 1);
    checkState(sim, world, 'after collapse + seed', true, false);
  });

  test('collapse at MAX_ACTIVE_CIVS (12) without absorption: one successor, active stays 12, heirIds mirrors successorIds, old color/land/pop preserved, collapse grace', () => {
    const sim = new Simulation(world);
    seedToCap(sim, world);
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'setup: 12 active civs');
    const civ = sim.getActiveCivs().slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    assert.ok(civ.cityCount >= 3, `setup: chosen civ has >=3 cities (${civ.cityCount})`);
    const city = sim.getCity(civ.capitalCityId);
    const oldCities = civ.cityIds.slice();
    const oldLand = civ.land;
    const oldColor = { ...civ.color };
    const oldColorName = civ.colorName;
    const oldCapX = civ.capitalX;
    const oldCapY = civ.capitalY;
    const oldPop = civ.pop;
    const ruinsBefore = sim.ruins.length;
    sim.providence = sim.maxProvidence;
    civ.stability = 5;
    const ev0 = sim.events.length;
    // chance=false disables the L-02 absorption roll -> legacy single-successor path at the cap.
    const origChance = sim.rng.chance.bind(sim.rng);
    sim.rng.chance = () => false;
    let res;
    try {
      res = sim.intervene('calamity', { x: city.x, y: city.y });
    } finally {
      sim.rng.chance = origChance;
    }
    assert.equal(res.ok, true, res.message);
    assert.equal(civ.alive, false);
    assert.equal(civ.causeOfDeath, '대재앙');
    assert.equal(civ.successorIds.length, 1, 'at the cap without absorption only one successor is created');
    assert.deepEqual(civ.heirIds, civ.successorIds, 'no absorption: heirIds mirrors successorIds');
    const succ = sim.civs[civ.successorIds[0]];
    assert.equal(succ.alive, true);
    assert.equal(succ.predecessorId, civ.id);
    assert.deepEqual(succ.heirIds, [], 'new successor itself starts with heirIds=[]');
    assert.equal(succ.colorName, oldColorName, 'successor inherits old color name');
    assert.deepEqual(succ.color, oldColor, 'successor inherits old palette');
    assert.equal(succ.cityCount, oldCities.length, 'all old cities move to the single successor');
    assert.equal(succ.land, oldLand, 'all old territory moves to the single successor');
    assert.ok(succ.pop > 0 && succ.pop >= oldPop * 0.5 && succ.pop <= oldPop, `successor keeps population (${oldPop} → ${succ.pop})`);
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'active count remains 12 after collapse');
    assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, MAX_ACTIVE_CIVS, '12 distinct active colors');
    for (const ocid of oldCities) {
      const oc = sim.cities[ocid];
      assert.equal(oc.alive, true);
      assert.equal(oc.ownerId, succ.id);
      assert.ok(oc.pop > 0);
      assert.equal(oc.lastOwnerId, civ.id);
    }
    assert.equal(sim.ruins.length, ruinsBefore, 'non-conquest collapse does not create ruins');
    const col = sim.events.slice(ev0)[1];
    assert.equal(col.type, 'collapse');
    assert.deepEqual(col.successorIds, [succ.id]);
    assert.deepEqual(col.heirIds, [succ.id]);
    assert.deepEqual(col.involved, [civ.id, succ.id]);
    assert.equal(col.x, oldCapX);
    assert.equal(col.y, oldCapY);
    assert.ok(/사라지지|떠나지/.test(col.text));
    assert.ok(col.text.includes(succ.name));
    assert.ok(succ._graceUntil - sim.year >= 15 && succ._graceUntil - sim.year <= 20, 'war grace stays 15..20y');
    const cgrace = succ._collapseGraceUntil - sim.year;
    assert.ok(cgrace >= TUNING.COLLAPSE_GRACE_MIN && cgrace <= TUNING.COLLAPSE_GRACE_MAX, `collapse grace 18..25y (${cgrace})`);
    // L-12: inside the collapse grace an internal collapse is impossible even at stability 0.
    succ.stability = 0;
    for (let i = 0; i < 10; i += 1) assert.equal(sim._checkCollapse(succ), false, 'collapse grace blocks internal collapse');
    assert.equal(succ.alive, true);
    assert.equal(succ._crisisYears, 0);
    succ.stability = 62;
    checkState(sim, world, 'collapse at 12 cap (single successor)', true, false);
    sim.tick(20);
    checkState(sim, world, 'collapse at 12 cap +20y', true);
  });

  test('collapse at MAX_ACTIVE_CIVS (12) with border neighbours: absorption splits cities, active 12→11, heirIds=neighbours, successorIds=[], seed tool unblocked', () => {
    const sim = new Simulation(world);
    seedToCap(sim, world);
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'setup: 12 active civs');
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
    assert.ok(candidates.length > 0, 'setup: found a cap polity bordering smaller neighbours');
    const civ = candidates.slice().sort((a, b) => a.id - b.id)[0];
    const borderIds = sim._findBorderNeighbors(civ);
    assert.ok(borderIds.length >= 1);
    const civsBefore = sim.civs.length;
    const activeBefore = sim.getActiveCivs().length;
    const oldCities = civ.cityIds.slice();
    const oldCityObjs = oldCities.map((id) => sim.cities[id]);
    const prePopById = new Map(oldCityObjs.map((c) => [c.id, c.pop]));
    const oldLand = civ.land;
    const oldPop = civ.pop;
    const oldCapX = civ.capitalX;
    const oldCapY = civ.capitalY;
    const oldColorName = civ.colorName;
    const oldTiles = [];
    for (let i = 0; i < sim.tileOwner.length; i += 1) if (sim.tileOwner[i] === civ.id) oldTiles.push(i);
    let unownedBefore = 0;
    for (let i = 0; i < sim.tileOwner.length; i += 1) if (sim.tileOwner[i] === -1) unownedBefore += 1;
    const ruinsBefore = sim.ruins.length;
    const aliveCitiesBefore = sim.cities.filter((c) => c.alive).length;
    const neighborSnap = new Map(borderIds.map((nid) => {
      const n = sim.civs[nid];
      return [nid, {
        cityIds: n.cityIds.slice(), cityCount: n.cityCount, pop: n.pop, land: n.land,
        capitalCityId: n.capitalCityId, capitalX: n.capitalX, capitalY: n.capitalY,
        predecessorId: n.predecessorId, successorIds: n.successorIds.slice(), heirIds: n.heirIds.slice(),
      }];
    }));
    const site = findTile((x, y, i) => world.land[i] === 1 && sim.tileOwner[i] === -1 && world.suitability[i] >= 0.35 && nearestCityDist(sim, x, y) >= 5);
    assert.ok(site, 'setup: unowned fertile tile exists before absorption');
    assert.equal(sim.getInterventionValidity('seed', site).ok, false, 'seed is blocked at 12 active civs before collapse');
    const city = sim.getCity(civ.capitalCityId);
    sim.providence = sim.maxProvidence;
    civ.stability = 5;
    const ev0 = sim.events.length;
    const origChance = sim.rng.chance.bind(sim.rng);
    sim.rng.chance = () => true; // force the L-02 absorption roll
    let res;
    try {
      res = sim.intervene('calamity', { x: city.x, y: city.y });
    } finally {
      sim.rng.chance = origChance;
    }
    assert.equal(res.ok, true, res.message);
    assert.equal(civ.alive, false);
    assert.equal(civ.causeOfDeath, '대재앙');
    assert.deepEqual(civ.successorIds, [], 'absorption creates no new successor');
    assert.equal(sim.civs.length, civsBefore, 'absorption creates no new civ');
    const newEvents = sim.events.slice(ev0);
    assert.deepEqual(newEvents.map((e) => e.type), ['intervene', 'collapse'], 'intervene then collapse event');
    const col = newEvents[1];
    assert.equal(col.importance, 3);
    assert.equal(col.civId, civ.id);
    assert.equal(col.x, oldCapX);
    assert.equal(col.y, oldCapY);
    assert.deepEqual(col.successorIds, [], 'absorption collapse event has successorIds=[]');
    assert.ok(Array.isArray(col.heirIds) && col.heirIds.length >= 1, 'absorption collapse event has heirIds');
    assert.deepEqual(col.heirIds, civ.heirIds, 'old civ preserves absorbed heirIds');
    assert.deepEqual(col.involved, [civ.id, ...col.heirIds], 'involved = old civ + absorbed neighbours');
    assert.ok(col.heirIds.every((id) => borderIds.includes(id)), 'heirs are bordering neighbours');
    assert.equal(new Set(col.heirIds).size, col.heirIds.length, 'heirs unique');
    for (const hid of col.heirIds) assert.equal(sim.civs[hid].alive, true, 'heir alive');
    assert.equal(sim.getActiveCivs().length, activeBefore - 1, 'active count drops 12 -> 11');
    assert.equal(sim.getActiveCivs().includes(civ), false);
    assert.equal(new Set(sim.getActiveCivs().map((c) => c.colorName)).size, activeBefore - 1, 'active colors stay unique');
    for (const hid of col.heirIds) assert.ok(sim.civs[hid].colorName !== oldColorName, 'heir keeps its own color');
    // city / tile / ruin continuity
    for (let i = 0; i < sim.tileOwner.length; i += 1) assert.notEqual(sim.tileOwner[i], civ.id, 'old civ owns no tile');
    for (const idx of oldTiles) assert.ok(col.heirIds.includes(sim.tileOwner[idx]), 'every old tile transferred to an heir');
    let unownedAfter = 0;
    for (let i = 0; i < sim.tileOwner.length; i += 1) if (sim.tileOwner[i] === -1) unownedAfter += 1;
    assert.equal(unownedAfter, unownedBefore, 'no tile released to unowned land');
    assert.equal(sim.ruins.length, ruinsBefore, 'absorption does not create ruins');
    assert.equal(sim.cities.filter((c) => c.alive).length, aliveCitiesBefore, 'no city died');
    const absorbedCounts = new Map(col.heirIds.map((id) => [id, 0]));
    for (const oc of oldCityObjs) {
      assert.equal(oc.alive, true, `old city ${oc.name} stays alive`);
      assert.ok(oc.pop > 0, `old city ${oc.name} keeps population`);
      assert.ok(oc.tiles >= 1, `old city ${oc.name} keeps tiles`);
      assert.ok(col.heirIds.includes(oc.ownerId), `old city ${oc.name} owned by an heir`);
      assert.equal(oc.lastOwnerId, civ.id, 'lastOwnerId records old polity');
      assert.equal(oc.isCapital, false, 'absorbed city is not an heir capital');
      assert.ok(oc.capacity > 0);
      const pre = prePopById.get(oc.id);
      // The calamity-struck target city first loses 25~30% and then gets the 0.86..0.92 popFactor;
      // other old cities get popFactor only (unless clamped to the heir's capacity).
      const ratio = oc.pop / pre;
      const lo = oc.id === city.id ? 0.86 * 0.70 : 0.86;
      const hi = oc.id === city.id ? 0.92 * 0.75 : 0.92;
      if (Math.abs(oc.pop - oc.capacity) > 1e-6) {
        assert.ok(ratio >= lo - 1e-9 && ratio <= hi + 1e-9, `absorbed city pop ratio in ${lo.toFixed(3)}..${hi.toFixed(3)} (${ratio.toFixed(3)})`);
      } else {
        assert.ok(oc.pop <= pre * hi + 1e-6, 'capacity-clamped pop stays <= upper bound * pre');
      }
      absorbedCounts.set(oc.ownerId, absorbedCounts.get(oc.ownerId) + 1);
    }
    if (oldCities.length >= borderIds.length) {
      for (const nid of borderIds) assert.ok(col.heirIds.includes(nid), 'every bordering neighbour receives at least one city');
    }
    for (const hid of col.heirIds) assert.ok(absorbedCounts.get(hid) >= 1, 'each heir receives at least one city');
    // neighbour aggregates, capitals, lineage fields, grace
    let heirGainLand = 0;
    let heirGainPop = 0;
    for (const nid of col.heirIds) {
      const n = sim.civs[nid];
      const pre = neighborSnap.get(nid);
      assert.equal(n.predecessorId, pre.predecessorId, 'heir predecessorId untouched');
      assert.deepEqual(n.successorIds, pre.successorIds, 'heir successorIds untouched');
      assert.deepEqual(n.heirIds, [], 'alive heir heirIds stays empty');
      assert.equal(n.capitalCityId, pre.capitalCityId, 'heir capital city unchanged');
      assert.equal(n.capitalX, pre.capitalX);
      assert.equal(n.capitalY, pre.capitalY);
      const cap = sim.cities[n.capitalCityId];
      assert.equal(cap.alive, true);
      assert.equal(cap.isCapital, true);
      assert.equal(cap.ownerId, n.id);
      assert.equal(n.cityCount, pre.cityCount + absorbedCounts.get(nid), 'heir cityCount updated');
      assert.equal(n.cityIds.length, n.cityCount);
      for (const cid of pre.cityIds) assert.ok(n.cityIds.includes(cid), 'heir keeps its old cities');
      for (const oc of oldCityObjs) if (oc.ownerId === nid) assert.ok(n.cityIds.includes(oc.id), 'heir lists absorbed city');
      assert.ok(n.land > pre.land, 'heir land grew');
      assert.ok(n.pop >= pre.pop - 1e-9, 'heir pop includes absorbed cities');
      assert.ok(
        n._collapseGraceUntil - sim.year >= TUNING.COLLAPSE_GRACE_MIN && n._collapseGraceUntil - sim.year <= TUNING.COLLAPSE_GRACE_MAX,
        'absorbing heir gets 18..25y collapse grace',
      );
      heirGainLand += n.land - pre.land;
      heirGainPop += n.pop - pre.pop;
    }
    assert.equal(heirGainLand, oldLand, 'old territory transferred exactly to heirs');
    assert.ok(heirGainPop >= oldPop * 0.5 && heirGainPop <= oldPop + 1, `absorbed population preserved (${oldPop} → ${heirGainPop})`);
    for (const nid of borderIds) {
      if (col.heirIds.includes(nid)) continue;
      const n = sim.civs[nid];
      const pre = neighborSnap.get(nid);
      assert.equal(n.cityCount, pre.cityCount, 'non-heir neighbour untouched');
      assert.equal(n.pop, pre.pop);
      assert.equal(n.land, pre.land);
      assert.equal(n._collapseGraceUntil, -1, 'non-heir neighbour gets no grace');
    }
    // event text, josa and cascade message
    assert.equal(col.type, 'collapse');
    assert.ok(col.title.startsWith('멸망 — ') && col.title.includes(civ.name), `absorption title keeps collapse series: ${col.title}`);
    assert.ok(/재앙/.test(col.title + col.text), 'calamity cause distinguished in absorption wording');
    assert.ok(/사라지지|떠나지/.test(col.text), `absorption text says people/land persisted: ${col.text}`);
    assert.ok(/이어받|이어졌/.test(col.text), `absorption text says neighbours inherited: ${col.text}`);
    assert.ok(!/폐허만 남았다|황야가 도읍을 삼켰다|뿔뿔이 흩어지고/.test(col.text));
    for (const hid of col.heirIds) assert.ok(col.text.includes(sim.civs[hid].name), 'absorption text names each heir');
    assert.ok(oldCityObjs.some((oc) => col.text.includes(oc.name)), 'absorption text names absorbed cities');
    const textNames = [...new Set([civ.name, ...oldCityObjs.map((c) => c.name), ...col.heirIds.map((id) => sim.civs[id].name)])];
    assert.deepEqual(checkEventText(newEvents, textNames), [], 'absorption event text clean');
    assert.ok(res.message.includes(city.name));
    assert.ok(res.message.includes(civ.name));
    assert.ok(res.message.includes('무너졌'));
    assert.ok(res.message.includes('이어졌습니다'), 'cascade message mentions inheritance');
    for (const hid of col.heirIds) assert.ok(res.message.includes(sim.civs[hid].name), 'cascade message names each heir');
    assert.deepEqual(josaMismatches(res.message, textNames), [], 'cascade message josa clean');
    // 12 → 11 frees a slot: the seed tool becomes valid again on empty fertile land.
    const vSeed = sim.getInterventionValidity('seed', site);
    assert.equal(vSeed.ok, true, `seed valid after absorption frees a slot (${vSeed.reason})`);
    checkState(sim, world, 'after cap absorption', true, false);
    sim.tick(1);
    checkState(sim, world, 'after cap absorption +1y', true);
  });

  test('slot freed by absorption: hold defers independence, then a new civ can refill to 12 without exceeding the cap', () => {
    const sim = new Simulation(world);
    seedToCap(sim, world);
    const worldPop = sim.getSummary().totalPop;
    const civ = sim.getActiveCivs().filter((c) => {
      const bn = sim._findBorderNeighbors(c);
      return c.cityCount >= 2 && bn.length > 0 && c.cityCount >= bn.length && c.pop / worldPop <= 0.25 && bn.every((nid) => sim.civs[nid].pop / worldPop < 0.2);
    }).sort((a, b) => a.id - b.id)[0];
    assert.ok(civ, 'setup: absorbable bordered polity at cap');
    const city = sim.getCity(civ.capitalCityId);
    sim.providence = sim.maxProvidence;
    civ.stability = 5;
    const origChance = sim.rng.chance.bind(sim.rng);
    sim.rng.chance = () => true;
    try {
      sim.intervene('calamity', { x: city.x, y: city.y });
    } finally {
      sim.rng.chance = origChance;
    }
    assert.equal(civ.alive, false);
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS - 1, 'setup: absorption leaves 11 active civs');
    assert.ok(sim.year < sim._slotHoldUntil, 'setup: slot hold is active right after absorption');
    const parent = sim.getActiveCivs().filter((c) => c.cityCount >= 2).sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    assert.ok(parent, 'setup: an active civ with >=2 cities exists');
    const activeBefore = sim.getActiveCivs().length;
    const civsBefore = sim.civs.length;
    parent.stability = 0;
    const origNext = sim.rng.next.bind(sim.rng);
    sim.rng.next = () => 0;
    try {
      assert.equal(sim._checkIndependence(parent, 2, 20), false, 'slot hold defers independence right after absorption');
      assert.equal(sim.getActiveCivs().length, activeBefore, 'no civ born during hold');
      // Expire the hold (white-box): the next independence roll succeeds and fills the freed slot.
      sim._slotHoldUntil = sim.year;
      assert.equal(sim._checkIndependence(parent, 2, 20), true, 'independence succeeds after hold expires');
    } finally {
      sim.rng.next = origNext;
    }
    assert.equal(sim.civs.length, civsBefore + 1, 'one new breakaway civ created');
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'active count returns to 12 (never above cap)');
    const newborn = sim.civs[sim.civs.length - 1];
    assert.equal(newborn.alive, true);
    assert.equal(newborn.predecessorId, null, 'independence is not legacy succession');
    assert.deepEqual(newborn.successorIds, []);
    assert.deepEqual(newborn.heirIds, [], 'new civ has empty heirIds');
    assert.equal(parent.alive, true, 'parent survives breakaway');
    checkState(sim, world, 'after absorption + slot refill', true, false);
  });

  test('absorption guard: hegemonic neighbours abort absorption cleanly and fall back to one successor', () => {
    const sim = new Simulation(world);
    seedToCap(sim, world);
    const candidates = sim.getActiveCivs().filter((c) => {
      const bn = sim._findBorderNeighbors(c);
      return c.cityCount >= 2 && bn.length > 0 && c.cityCount >= bn.length;
    });
    assert.ok(candidates.length > 0, 'setup: found a bordered cap polity');
    const civ = candidates.slice().sort((a, b) => a.id - b.id)[0];
    const borderIds = sim._findBorderNeighbors(civ);
    const neighborCountsBefore = new Map(borderIds.map((nid) => [nid, sim.civs[nid].cityCount]));
    // White-box: make every bordering neighbour hegemonic so any absorption share would exceed 32%.
    for (const nid of borderIds) {
      const n = sim.civs[nid];
      sim.cities[n.capitalCityId].pop = 60000;
      sim._recalcCiv(n);
    }
    const oldCities = civ.cityIds.slice();
    const oldLand = civ.land;
    const city = sim.getCity(civ.capitalCityId);
    sim.providence = sim.maxProvidence;
    civ.stability = 5;
    const ev0 = sim.events.length;
    const origChance = sim.rng.chance.bind(sim.rng);
    sim.rng.chance = () => true;
    let res;
    try {
      res = sim.intervene('calamity', { x: city.x, y: city.y });
    } finally {
      sim.rng.chance = origChance;
    }
    assert.equal(res.ok, true, res.message);
    assert.equal(civ.alive, false);
    assert.equal(civ.successorIds.length, 1, 'absorption aborted -> single successor fallback');
    assert.deepEqual(civ.heirIds, civ.successorIds, 'fallback heirIds mirror successorIds');
    const succ = sim.civs[civ.successorIds[0]];
    assert.equal(succ.alive, true);
    assert.equal(succ.cityCount, oldCities.length, 'fallback successor inherits all old cities');
    assert.equal(succ.land, oldLand, 'fallback successor inherits all old territory');
    for (const ocid of oldCities) {
      const oc = sim.cities[ocid];
      assert.equal(oc.alive, true);
      assert.equal(oc.ownerId, succ.id);
      assert.equal(oc.lastOwnerId, civ.id);
    }
    // Aborted absorption must not have mutated neighbours or tiles.
    for (const nid of borderIds) assert.equal(sim.civs[nid].cityCount, neighborCountsBefore.get(nid), 'neighbour city list untouched by aborted absorption');
    for (let i = 0; i < sim.tileOwner.length; i += 1) assert.notEqual(sim.tileOwner[i], civ.id, 'old civ owns no tile after fallback');
    assert.equal(sim.getActiveCivs().length, MAX_ACTIVE_CIVS, 'fallback keeps active count at 12');
    const col = sim.events.slice(ev0)[1];
    assert.equal(col.type, 'collapse');
    assert.deepEqual(col.successorIds, [succ.id]);
    assert.deepEqual(col.heirIds, [succ.id]);
    assert.deepEqual(col.involved, [civ.id, succ.id]);
    checkState(sim, world, 'after absorption guard fallback', true, false);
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

  test('L-12 collapse grace: internal collapse blocked for 18..25y after succession/absorption, conquest collapse still works', () => {
    // (1) successor created by an internal collapse gets collapse grace and cannot collapse inside it
    const sim = new Simulation(world);
    const parent = sim.getActiveCivs().slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    const city = sim.getCity(parent.capitalCityId);
    sim.providence = sim.maxProvidence;
    parent.stability = 5;
    const origChance = sim.rng.chance.bind(sim.rng);
    sim.rng.chance = () => false; // deterministic k=2 split (no k=3 roll; not at cap)
    try {
      sim.intervene('calamity', { x: city.x, y: city.y });
    } finally {
      sim.rng.chance = origChance;
    }
    assert.equal(parent.alive, false);
    assert.ok(parent.successorIds.length >= 1);
    assert.deepEqual(parent.heirIds, parent.successorIds);
    const succ = sim.civs[parent.successorIds[0]];
    const grace = succ._collapseGraceUntil - sim.year;
    assert.ok(grace >= TUNING.COLLAPSE_GRACE_MIN && grace <= TUNING.COLLAPSE_GRACE_MAX, `successor collapse grace 18..25y (${grace})`);
    succ.stability = 0;
    for (let i = 0; i < 10; i += 1) {
      assert.equal(sim._checkCollapse(succ), false, 'collapse grace blocks internal collapse even at stability 0');
    }
    assert.equal(succ.alive, true);
    assert.equal(succ._crisisYears, 0, 'crisis counter does not accumulate during grace');
    // Once the grace has expired, a stability-0 polity can collapse again.
    succ.stability = 0;
    succ._collapseGraceUntil = sim.year;
    let collapsed = false;
    for (let i = 0; i < 80 && !collapsed; i += 1) collapsed = sim._checkCollapse(succ);
    assert.equal(collapsed, true, 'internal collapse is possible again after grace expires');
    assert.equal(succ.alive, false);

    // (2) conquest collapse is NOT blocked by collapse grace
    const sim2 = new Simulation(world);
    const acts = sim2.getActiveCivs();
    const parent2 = acts.slice().sort((a, b) => b.cityCount - a.cityCount || a.id - b.id)[0];
    const nonCapId = parent2.cityIds.find((cid) => cid !== parent2.capitalCityId);
    assert.ok(nonCapId !== undefined && parent2.cityCount >= 2, 'setup: parent has a non-capital city');
    const target = sim2.cities[nonCapId];
    const succ2 = sim2._createSuccessorCiv(parent2, [target], { legacy: true, collapseGraceYears: 20 });
    sim2._recalcCiv(parent2);
    assert.ok(succ2._collapseGraceUntil > sim2.year, 'setup: heir is inside collapse grace');
    assert.equal(succ2.cityCount, 1);
    const attacker = acts.find((c) => c.id !== parent2.id && c.id !== succ2.id);
    assert.ok(attacker, 'setup: third civ available as conqueror');
    sim2._conquerCity(attacker, succ2, target, { conquests: 0, endBy: sim2.year + 10 });
    assert.equal(succ2.alive, false, 'conquest collapse still resolves inside collapse grace');
    assert.equal(succ2.causeOfDeath, '정복');
    assert.deepEqual(succ2.successorIds, []);
    assert.deepEqual(succ2.heirIds, []);
    checkState(sim2, world, 'after grace conquest', true, false);
  });
}

/* ------------------------------------------------------------------ */
/* Section 4b: L-02 / L-12 natural 12-seed regression                  */
/* ------------------------------------------------------------------ */

console.log('\n[4b] L-02 / L-12 natural regression (12 seeds × 1,200y)');
test('L-02/L-12 regression (12 seeds × 1,200y): absorption frees slots, natural k=2/3 splits return, 12-cap share ≤55%, no monopoly', () => {
  const seeds = [70417, 12345, 987654, 424242, 2026, 31337, 777, 55555, 88888, 10101, 4242, 9001];
  const YEARS = 1200;
  let totalYears = 0;
  let yearsAt12 = 0;
  let max12Streak = 0;
  let absorbed = 0;
  let multiHeir = 0;
  let naturalK23 = 0;
  let k1Successors = 0;
  let maxPopShare = 0;
  let maxLandShare = 0;
  let maxEventGap = 0;
  let endedBelowCap = 0;
  let seedUsableSeeds = 0;
  const textIssuesAll = [];
  const examples = { absorption: null, k2: null };
  for (const seed of seeds) {
    const w = generateWorld(seed);
    const sim = new Simulation(w);
    let cur12 = 0;
    let lastEventYear = WARM_START_YEARS;
    let evCursor = sim.events.length;
    for (let y = 0; y < YEARS; y += 1) {
      sim.tick(1);
      const year = sim.year;
      const n = sim.getActiveCivs().length;
      assert.ok(n <= MAX_ACTIVE_CIVS, `seed ${seed} @${year}: active ${n} exceeds cap ${MAX_ACTIVE_CIVS}`);
      assert.ok(n >= 3, `seed ${seed} @${year}: active never drops below 3 (${n})`);
      totalYears += 1;
      if (n >= MAX_ACTIVE_CIVS) {
        yearsAt12 += 1;
        cur12 += 1;
        if (cur12 > max12Streak) max12Streak = cur12;
      } else {
        cur12 = 0;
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
          if (e.type !== 'collapse') continue;
          const old = sim.civs[e.civId];
          const isAbs = Array.isArray(e.heirIds) && e.heirIds.length > 0 && Array.isArray(e.successorIds) && e.successorIds.length === 0;
          if (isAbs) {
            absorbed += 1;
            if (e.heirIds.length > 1) multiHeir += 1;
            if (!examples.absorption) examples.absorption = { seed, year, cause: old.causeOfDeath, title: e.title, text: e.text };
          } else if (Array.isArray(e.successorIds)) {
            if (e.successorIds.length >= 2) {
              naturalK23 += 1;
              if (!examples.k2) examples.k2 = { seed, year, k: e.successorIds.length, title: e.title, text: e.text };
            } else if (e.successorIds.length === 1) {
              k1Successors += 1;
            }
          }
        }
        lastEventYear = year;
        evCursor = sim.events.length;
      }
    }
    const trailingGap = sim.year - lastEventYear;
    if (trailingGap > maxEventGap) maxEventGap = trailingGap;
    const alive = sim.getActiveCivs();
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
    checkState(sim, w, `L-02/L-12 natural seed ${seed}`, true);
  }
  assert.deepEqual(textIssuesAll, [], `natural absorption/successor chronicle text clean: ${textIssuesAll.slice(0, 2).join(' || ')}`);
  assert.ok(absorbed >= 5, `absorptions occurred naturally (${absorbed})`);
  assert.ok(multiHeir >= 2, `multi-neighbour absorptions occurred (${multiHeir})`);
  assert.ok(naturalK23 >= 2, `natural k=2/3 multi-successor splits occurred (${naturalK23})`);
  assert.ok(k1Successors >= 1, `single-successor collapses still occur (${k1Successors})`);
  assert.ok(yearsAt12 / totalYears <= 0.55, `12-active share reduced (${(yearsAt12 / totalYears * 100).toFixed(1)}% ≤ 55%)`);
  assert.ok(max12Streak <= 600, `max consecutive years at 12 bounded (${max12Streak}y ≤ 600)`);
  assert.ok(endedBelowCap >= 1 || seedUsableSeeds >= 1, `some seed ends below cap (${endedBelowCap}) or has a valid seed site (${seedUsableSeeds})`);
  assert.ok(maxPopShare < 0.35, `no pop monopoly (top pop share ${(maxPopShare * 100).toFixed(1)}% < 35%)`);
  assert.ok(maxLandShare < 0.35, `no land monopoly (top land share ${(maxLandShare * 100).toFixed(1)}% < 35%)`);
  assert.ok(maxEventGap <= 25, `event gap bounded (${maxEventGap}y ≤ 25)`);
  console.log(`       L-02/L-12 12 seeds: 12-share ${(yearsAt12 / totalYears * 100).toFixed(1)}% maxStreak ${max12Streak}y | absorbed ${absorbed} (multi ${multiHeir}) | natural k2/3 ${naturalK23} | k1 ${k1Successors} | ended<12 ${endedBelowCap} seedUsable ${seedUsableSeeds} | top ${(maxPopShare * 100).toFixed(1)}%/${(maxLandShare * 100).toFixed(1)}% | gap ${maxEventGap}y`);
  if (examples.absorption) console.log(`       absorption example @${examples.absorption.year} (seed ${examples.absorption.seed}, ${examples.absorption.cause}): ${examples.absorption.title} — ${examples.absorption.text}`);
  if (examples.k2) console.log(`       natural split example @${examples.k2.year} (seed ${examples.k2.seed}, k=${examples.k2.k}): ${examples.k2.title} — ${examples.k2.text}`);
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
const header = ['seed', 'active', 'civs', 'found', 'collapse', 'indep', 'war', 'conq', 'peace', 'era', 'golden', 'disaster', 'minA', 'maxA', 'maxPop%', 'maxLand%', 'pop', 'land', 'topEra'];
console.log(header.join('\t'));
for (const r of balanceRows) {
  console.log([
    r.seed, r.active, r.totalCivs, r.found, r.collapse, r.indep, r.war, r.conquest, r.peace, r.era, r.golden, r.disaster,
    r.minActive, r.maxActive, (r.maxPopShare * 100).toFixed(0), (r.maxLandShare * 100).toFixed(0), r.totalPop, r.totalLand, r.topEra,
  ].join('\t'));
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

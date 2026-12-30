#!/usr/bin/env node
/**
 * 세계의 흐름 — QA-B 브라우저/시각/상호작용 독립 E2E 검증 스크립트
 *
 * - 프로덕션 파일을 수정하지 않고, 임시 디렉터리에 배포 산출물을 복사해 `/repo/` 하위 경로(GitHub Pages 프로젝트 페이지)로 서빙한다.
 * - 실제 Chrome(Playwright-core)으로 DOM 클릭/키보드/마우스/터치를 수행하고, 내부 상태(__worldflow)는 검증·좌표 계산에만 사용한다.
 * - 실행: node qa/browser-qa.mjs [--port 8150] [--repo-prefix /repo/] [--only ID1,ID2] (--only는 디버그용 부분 실행)
 * - 산출물: qa/screenshots/*.png, qa/artifacts/browser/summary.json, qa/browser-report.md(별도 수기 작성)
 *
 * 종료 코드: 실패(또는 발견 결함 재현 테스트 실패)가 하나라도 있으면 1.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SHOTS_DIR = path.join(ROOT, 'qa', 'screenshots');
const ART_DIR = path.join(ROOT, 'qa', 'artifacts', 'browser');
const PLAYWRIGHT_CORE = process.env.PLAYWRIGHT_CORE || 'C:/Users/82352/AppData/Local/Temp/opencode/qa-tools/node_modules/playwright-core';
const CHROME_PATH = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const EXTERNAL_FONT_RE = /fonts\.(googleapis|gstatic)\.com/i;
const require = createRequire(import.meta.url);
const { chromium } = require(PLAYWRIGHT_CORE);

/* ── CLI ───────────────────────────────────────────────────────────────── */

const argv = process.argv.slice(2);
function argValue(name, fallback) {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] != null) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : fallback;
}
const PORT_ARG = Number(argValue('--port', '0'));
const ONLY = String(argValue('--only', '')).split(',').map((s) => s.trim()).filter(Boolean);
const REPO_PREFIX = (() => {
  let raw = String(argValue('--repo-prefix', '/repo/')).trim();
  raw = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return `/${raw || 'repo'}/`;
})();

/* ── 결과 기록 ─────────────────────────────────────────────────────────── */

const results = [];
const metrics = {};
const screenshots = [];
let currentSection = '';
const startedAt = new Date();
let testSeq = 0;
let snapshotAnalysis = null;
const SNAPSHOT_FILES = ['index.html', 'css/style.css', 'js/app.js', 'js/chart.js', 'js/config.js', 'js/renderer.js', 'js/rng.js', 'js/simulation.js', 'js/ui.js', 'js/world.js', 'assets/favicon.svg', '.github/workflows/pages.yml', '.nojekyll'];

function hashProduction() {
  const out = {};
  for (const rel of SNAPSHOT_FILES) {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) { out[rel] = null; continue; }
    const buf = fs.readFileSync(p);
    const st = fs.statSync(p);
    out[rel] = { bytes: buf.length, sha1: crypto.createHash('sha1').update(buf).digest('hex'), mtime: st.mtime.toISOString() };
  }
  return out;
}

/** 배포 스냅샷의 순수 ESM 모듈로 시드 70417의 주요 이정표를 미리 계산해, 시뮬레이션 밸런스 변경과 무관하게 시나리오를 동적으로 고른다. */
async function analyzeSnapshot(siteDir) {
  const worldMod = await import(pathToFileURL(path.join(siteDir, 'js/world.js')).href);
  const simMod = await import(pathToFileURL(path.join(siteDir, 'js/simulation.js')).href);
  const configMod = await import(pathToFileURL(path.join(siteDir, 'js/config.js')).href);
  const rngMod = await import(pathToFileURL(path.join(siteDir, 'js/rng.js')).href);
  const world = worldMod.generateWorld(70417);
  const sim = new simMod.Simulation(world, { warmStartYears: 100 });
  const hashAbcRaw = typeof rngMod.hashSeed === 'function' ? Number(rngMod.hashSeed('abc')) : NaN;
  const hashAbc = Number.isFinite(hashAbcRaw) ? Math.abs(Math.trunc(hashAbcRaw)) % 4294967296 : null;
  const info = { startYear: sim.year, firstByType: {}, milestones: {}, checks: {}, at1301: null, initialCivs: Number(configMod.INITIAL_CIVS) || 6, hashAbc, eraFirstYear: {}, eraSamples: {}, collapses: [], archetypes: {}, multiSiegeScene: null };
  const cfgMaxActive = Number(configMod.MAX_ACTIVE_CIVS) || 12;
  const palette = Array.isArray(configMod.CIV_PALETTE) ? configMod.CIV_PALETTE : [];
  info.config = { maxActiveCivs: cfgMaxActive, initialCivs: Number(configMod.INITIAL_CIVS) || 6, paletteSize: palette.length, paletteUnique: new Set(palette.map((c) => c && c.main)).size };
  const crisisInfo = {
    maxActiveCivs: cfgMaxActive,
    activeCapYear: null,
    maxActiveObserved: 0,
    crisisEnters: [],
    recoveries: [],
    secessions: [],
    revolutions: [],
    gradualCase: null,
    revolutionCase: null,
    crisisWarYear: null,
    calamityVulnerableCase: null,
    postCrisisRebel: null,
    policy: { byKind: {}, totalCollapses: 0, violations: [], secessionViolations: [] },
    policyAudit: {},
  };
  info.crisis = crisisInfo;
  const fnv1a = (arr) => {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < arr.length; i += 1) {
      h ^= arr[i];
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  };
  // 세계 유형 5종 시드 70417 스냅샷 — 브라우저 실제 로드 결과와 대조하기 위한 지형/육지 시그니처.
  for (const meta of (Array.isArray(configMod.WORLD_ARCHETYPES) ? configMod.WORLD_ARCHETYPES : [])) {
    const w = worldMod.generateWorld(70417, { archetype: meta.key });
    let land = 0;
    for (let i = 0; i < w.land.length; i += 1) land += w.land[i] ? 1 : 0;
    info.archetypes[meta.key] = {
      key: meta.key, name: meta.name, desc: meta.desc, land, ratio: +(land / w.land.length).toFixed(4),
      terrainHash: fnv1a(w.terrain), landHash: fnv1a(w.land),
    };
  }
  // 도시 중심 연결 영토 / 월경지 / 포위 축소 동적 이정표.
  const territory = { firstExclave: null, exclaveRebel: null, siege: null };
  info.territory = territory;
  const activeSieges = new Map();
  let prevDamageCandidates = {};
  let firstMajorChartYear = null;
  let seenEvents = 0;
  // 실제 행위자 계층(건물/도로/코호트/군단/전투/반란) 동적 이정표 — 밸런스 변경과 무관하게 시드 70417의 실제 발생 연도를 찾는다.
  const countBy = (arr, fn) => { const o = {}; for (const x of arr || []) { const k = fn(x); o[k] = (o[k] || 0) + 1; } return o; };
  const bSnap = (s, b, y) => ({
    year: y, id: b.id, type: b.type, name: b.name, cityId: b.cityId, cityName: s.getCity(b.cityId)?.name || null,
    civId: b.civId, civName: s.getCiv(b.civId)?.name || null, x: b.x, y: b.y, tx: b.tx, ty: b.ty,
    status: b.status, progress: b.progress, hp: b.hp, yearsTotal: b.yearsTotal, builtYear: b.builtYear, eraStyle: b.eraStyle ?? null,
    isRepair: !!b._isRepair,
  });
  const roadSnap = (s, r, y) => ({
    year: y, id: r.id, civId: r.civId, civName: s.getCiv(r.civId)?.name || null,
    fromCityId: r.fromCityId, toCityId: r.toCityId, fromName: s.getCity(r.fromCityId)?.name || null, toName: s.getCity(r.toCityId)?.name || null,
    ax: r.ax, ay: r.ay, bx: r.bx, by: r.by, length: r.length, status: r.status, progress: r.progress, builtYear: r.builtYear,
  });
  const aSnap = (s, a) => ({
    id: a.id, civId: a.civId, civName: s.getCiv(a.civId)?.name || null, name: a.name, leaderName: a.leaderName,
    targetCivId: a.targetCivId, targetCivName: s.getCiv(a.targetCivId)?.name || null,
    targetCityId: a.targetCityId, targetCityName: s.getCity(a.targetCityId)?.name || null,
    homeCityId: a.homeCityId, homeCityName: s.getCity(a.homeCityId)?.name || null,
    strength: a.strength, initialStrength: a.initialStrength, morale: a.morale, state: a.state, x: a.x, y: a.y, createdYear: a.createdYear,
    pathLen: Array.isArray(a.path) ? a.path.length : 0, battleId: a.battleId ?? null,
  });
  const agent = { start: null, seenEvents: 0, firstBuilding: null, firstRepair: null, firstDamaged: null, firstRuin: null, firstRoadBuilding: null, firstRoadDone: null, firstClickableBuilding: null, firstClickableRoad: null, clickableRepairCase: null, firstArmy: null, firstArmyReturning: null, firstArmyGone: null, firstSiege: null, firstCapture: null, firstRebel: null, firstRebelEvent: null };
  info.agent = agent;
  const mark = (type, ev) => { if (!info.firstByType[type]) info.firstByType[type] = { year: ev.year, title: ev.title, importance: ev.importance }; };
  // 멸망 연속성(Dev-S2b): 정복 / 내란·대재앙 후계 / 상한 포화 시 이웃 흡수 구분
  const describeCollapse = (s, ev) => {
    const civ = s.getCiv(ev.civId);
    const successorIds = Array.isArray(ev.successorIds) ? ev.successorIds.map(Number).filter((v) => Number.isInteger(v)) : [];
    const heirIds = Array.isArray(ev.heirIds) ? ev.heirIds.map(Number).filter((v) => Number.isInteger(v)) : [];
    const causeText = `${ev.title || ''} ${ev.text || ''}`;
    const cause = civ ? civ.causeOfDeath : null;
    const isRevolution = cause === '시민 혁명' || /시민 혁명/.test(causeText);
    const isConquest = !isRevolution && (cause === '정복' || /정복|손에 스러지다|전란 속에 스러지다/.test(causeText));
    let kind;
    if (isRevolution) kind = 'revolution';
    else if (successorIds.length > 0) kind = 'successor';
    else if (heirIds.length > 0) kind = 'absorb';
    else if (isConquest) kind = 'conquest';
    else kind = 'internal';
    const heirs = heirIds.map((id) => {
      const h = s.getCiv(id);
      if (!h) return { id, name: null, alive: false, predecessorId: null, colorName: '', colorMain: '', colorBright: '', colorDark: '', isSuccessor: false, colorInherited: false, founderLeader: null, cityCount: 0, cityIds: [], land: 0 };
      const isSuccessor = successorIds.includes(id) || (successorIds.length === 0 && h.predecessorId != null && Number(h.predecessorId) === Number(ev.civId));
      const colorInherited = !!(isSuccessor && civ && civ.color && h.color && civ.color.main === h.color.main);
      return { id, name: h.name, alive: !!h.alive, predecessorId: h.predecessorId != null ? Number(h.predecessorId) : null, colorName: h.colorName || '', colorMain: h.color?.main || '', colorBright: h.color?.bright || '', colorDark: h.color?.dark || '', isSuccessor, colorInherited, founderLeader: h.founderLeader ?? null, cityCount: h.cityCount, cityIds: (h.cityIds || []).slice(), land: h.land };
    });
    return {
      kind, isRevolution, isConquest, year: ev.year, eventYear: ev.year, eventId: ev.id, civId: ev.civId, name: civ ? civ.name : `문명 ${ev.civId}`,
      diedYear: civ && Number.isFinite(civ.diedYear) ? civ.diedYear : ev.year,
      cause: civ ? civ.causeOfDeath : (kind === 'conquest' ? '정복' : '내란과 쇠퇴'),
      title: ev.title, text: ev.text, importance: ev.importance || 1, successorIds, heirIds, heirs,
      involved: Array.isArray(ev.involved) ? ev.involved.slice() : [],
      colorName: civ?.colorName || '', colorMain: civ?.color?.main || '', colorBright: civ?.color?.bright || '', colorDark: civ?.color?.dark || '',
      preYear: Math.max(100, ev.year - 3), postYear: ev.year + 2,
    };
  };
  const eraPick = (era) => {
    const cands = sim.getActiveCivs().filter((c) => c.era === era).sort((a, b) => (b.pop - a.pop) || (a.id - b.id));
    const c = cands[0];
    if (!c) return null;
    const cap = sim.getCity(c.capitalCityId);
    return { era, year: sim.year, civId: c.id, civName: c.name, cityId: cap ? cap.id : null, cityName: cap ? cap.name : '', x: cap ? cap.x : c.capitalX, y: cap ? cap.y : c.capitalY, pop: Math.round(c.pop) };
  };
  const snapshotCivs = (s, year, activeCount) => {
    const m = new Map();
    for (const c of s.civs) {
      if (!c.alive) continue;
      m.set(c.id, {
        id: c.id, name: c.name, alive: true, bornYear: c.bornYear, inCrisis: !!c.inCrisis, crisisYears: c.crisisYears || 0,
        stability: +Number(c.stability || 0).toFixed(2), cityCount: c.cityCount, cityIds: (c.cityIds || []).slice(),
        cities: (c.cityIds || []).map((cid) => s.getCity(cid)?.name || null), land: c.land, pop: c.pop,
        colorName: c.colorName || '', colorMain: c.color?.main || '', colorBright: c.color?.bright || '', colorDark: c.color?.dark || '',
        recoveryCount: c.recoveryCount || 0, warCount: Array.isArray(c.wars) ? c.wars.length : 0,
      });
    }
    return { year, active: activeCount, civs: m };
  };
  const crisisRecordsAll = [];
  const activeCrisisRecord = new Map();
  let prevInCrisisIds = new Set(sim.getActiveCivs().filter((c) => c.inCrisis).map((c) => c.id));
  let prevSnapshot = snapshotCivs(sim, sim.year, sim.getActiveCivs().length);
  const rebelSeen = new Map();
  for (let y = sim.year; y <= 1301; y += 1) {
    for (const e of sim.events) mark(e.type, e);
    for (const era of [1, 3, 4, 5, 6]) {
      if (!info.eraSamples[era]) {
        const pick = eraPick(era);
        if (pick) { info.eraSamples[era] = pick; info.eraFirstYear[era] = y; }
      }
    }
    const activeNow = sim.getActiveCivs();
    if (activeNow.length > crisisInfo.maxActiveObserved) crisisInfo.maxActiveObserved = activeNow.length;
    if (crisisInfo.activeCapYear == null && activeNow.length >= cfgMaxActive) crisisInfo.activeCapYear = y;
    for (const c of activeNow) {
      if (c.inCrisis && !prevInCrisisIds.has(c.id)) {
        const rec = {
          civId: c.id, civName: c.name, enterYear: y, enterStability: +c.stability.toFixed(2), enterCities: c.cityCount,
          enterCityIds: (c.cityIds || []).slice(), enterCrisisYears: c.crisisYears || 1,
          warAtEnter: Array.isArray(c.wars) ? c.wars.length : 0, secessions: [], recovery: null,
        };
        crisisRecordsAll.push(rec);
        activeCrisisRecord.set(c.id, rec);
        crisisInfo.crisisEnters.push({ year: y, civId: c.id, civName: c.name, stability: +c.stability.toFixed(2), cities: c.cityCount, crisisYears: c.crisisYears || 1, wars: rec.warAtEnter });
      }
      if (c.inCrisis && !crisisInfo.crisisWarYear && Array.isArray(c.wars) && c.wars.length > 0) {
        crisisInfo.crisisWarYear = { year: y, civId: c.id, civName: c.name, wars: c.wars.length, stability: +c.stability.toFixed(2), cities: c.cityCount, crisisYears: c.crisisYears || 1 };
      }
    }
    if (!crisisInfo.calamityVulnerableCase) {
      for (const c of activeNow) {
        if (c.inCrisis) continue;
        if (y < (c._collapseGraceUntil || -1)) continue;
        if (!(c.stability >= 25 && c.stability < 39.5)) continue;
        for (const cid of c.cityIds) {
          const city = sim.getCity(cid);
          if (!city || !city.alive) continue;
          if ((city.unrest || 0) > 70) continue;
          const activeBld = sim.buildings.filter((b) => b.cityId === city.id && b.status === 'active');
          if (activeBld.length < 1) continue;
          crisisInfo.calamityVulnerableCase = {
            year: y, civId: c.id, civName: c.name, stabilityBefore: +c.stability.toFixed(2), cityCount: c.cityCount,
            cityId: city.id, cityName: city.name, cityUnrest: city.unrest, cityActiveBuildings: activeBld.length,
          };
          break;
        }
        if (crisisInfo.calamityVulnerableCase) break;
      }
    }
    for (const co of sim.cohorts) {
      if (co && co.kind === 'rebel' && !rebelSeen.has(co.id)) {
        const tc = sim.getCity(co.targetCityId);
        rebelSeen.set(co.id, { year: y, id: co.id, x: co.x, y: co.y, leaderName: co.leaderName, state: co.state, civId: co.civId, targetCityId: co.targetCityId, targetCityName: tc ? tc.name : null });
      }
    }
    const snapshotBefore = prevSnapshot;
    for (let i = seenEvents; i < sim.events.length; i += 1) {
      const ev = sim.events[i];
      if (!ev) continue;
      if (ev.type === 'collapse') {
        const cInfo = describeCollapse(sim, ev);
        info.collapses.push(cInfo);
        crisisInfo.policy.totalCollapses += 1;
        crisisInfo.policy.byKind[cInfo.kind] = (crisisInfo.policy.byKind[cInfo.kind] || 0) + 1;
        const pre = snapshotBefore && snapshotBefore.civs ? snapshotBefore.civs.get(ev.civId) || null : null;
        if (!info.milestones.collapse) info.milestones.collapse = { ...cInfo, preYear: Math.max(100, cInfo.diedYear - 5), postYear: cInfo.diedYear + 5 };
        if (cInfo.kind === 'successor' && !info.milestones.firstSuccessorCollapse) info.milestones.firstSuccessorCollapse = cInfo;
        if (cInfo.kind === 'absorb' && !info.milestones.firstAbsorbCollapse) info.milestones.firstAbsorbCollapse = cInfo;
        if (cInfo.kind === 'conquest' && !info.milestones.firstConquestCollapse) info.milestones.firstConquestCollapse = cInfo;
        if (cInfo.kind === 'revolution') {
          if (!info.milestones.firstRevolutionCollapse) info.milestones.firstRevolutionCollapse = cInfo;
          const nc = cInfo.heirs.find((h) => h.isSuccessor) || cInfo.heirs[0] || null;
          const newCiv = nc ? sim.getCiv(nc.id) : null;
          const activeAfter = sim.getActiveCivs().length;
          const revRec = {
            year: ev.year, eventId: ev.id, title: ev.title, text: ev.text, importance: ev.importance || 1,
            oldCivId: ev.civId, oldName: cInfo.name, cause: cInfo.cause,
            oldColorName: cInfo.colorName, oldColorMain: cInfo.colorMain, oldColorBright: cInfo.colorBright, oldColorDark: cInfo.colorDark,
            newCivId: nc ? nc.id : null, newCivName: nc ? nc.name : null,
            newCivPredecessorId: nc ? nc.predecessorId : null, newCivFounderLeader: nc ? nc.founderLeader : null,
            newCivCityCount: nc ? nc.cityCount : null, newCivCityIds: nc ? nc.cityIds.slice() : [], newCivLand: nc ? nc.land : null,
            newCivColorName: nc ? nc.colorName : '', newCivColorMain: nc ? nc.colorMain : '', newCivColorBright: nc ? nc.colorBright : '', newCivColorDark: nc ? nc.colorDark : '',
            colorInherited: nc ? nc.colorInherited : false,
            successorIds: cInfo.successorIds.slice(), heirIds: cInfo.heirIds.slice(), involved: cInfo.involved.slice(),
            preState: pre ? { ...pre, cityIds: pre.cityIds.slice(), cities: pre.cities.slice() } : null,
            preYear: ev.year - 1, activeBefore: snapshotBefore ? snapshotBefore.active : null, activeAfter,
          };
          const v = [];
          if (cInfo.successorIds.length !== 1 || cInfo.heirIds.length !== 1 || cInfo.successorIds[0] !== cInfo.heirIds[0]) v.push('revolution successor/heir must be exactly one shared id');
          if ((ev.importance || 1) !== 3) v.push('revolution event importance must be 3');
          if (!newCiv || !nc) v.push('revolution new civ missing');
          else {
            if (newCiv.predecessorId !== ev.civId) v.push('predecessorId != old civ');
            if (!nc.isSuccessor) v.push('heir not marked successor');
            if (!nc.colorInherited) v.push('color not inherited');
            if (!newCiv.founderLeader) v.push('founderLeader missing');
            if (newCiv.cityCount !== 1) v.push('new civ cityCount != 1');
            if (pre && newCiv.land !== pre.land) v.push(`land mismatch pre ${pre.land} / post ${newCiv.land}`);
          }
          if (pre && pre.cityCount !== 1) v.push('revolution pre cityCount != 1');
          if (pre && !pre.inCrisis) v.push('revolution pre state not inCrisis');
          if (snapshotBefore && activeAfter !== snapshotBefore.active) v.push(`active count changed ${snapshotBefore.active}->${activeAfter}`);
          if (v.length) crisisInfo.policy.violations.push({ kind: 'revolution', year: ev.year, civId: ev.civId, issues: v });
          crisisInfo.revolutions.push(revRec);
        } else if (cInfo.kind === 'conquest') {
          if (cInfo.successorIds.length !== 0 || cInfo.heirIds.length !== 0) crisisInfo.policy.violations.push({ kind: 'conquest', year: ev.year, civId: ev.civId, issues: ['conquest has successors/heirs'] });
        } else {
          crisisInfo.policy.violations.push({ kind: 'unexpected-collapse', year: ev.year, civId: ev.civId, kindSeen: cInfo.kind, title: ev.title });
        }
      } else if (ev.type === 'independence' && /^봉기/.test(ev.title || '')) {
        const nid = Array.isArray(ev.involved) ? ev.involved.find((id) => id !== ev.civId) : null;
        const nc = nid != null ? sim.getCiv(nid) : null;
        const p = sim.getCiv(ev.civId);
        const target = ev.cityId != null ? sim.getCity(ev.cityId) : null;
        const pre = snapshotBefore && snapshotBefore.civs ? snapshotBefore.civs.get(ev.civId) || null : null;
        const rec = {
          year: ev.year, eventId: ev.id, title: ev.title, text: ev.text, importance: ev.importance || 1,
          parentId: ev.civId, parentName: p ? p.name : null, parentAlive: !!(p && p.alive), parentCityCountAfter: p ? p.cityCount : null,
          parentCityCountBefore: pre ? pre.cityCount : null, parentStabilityBefore: pre ? pre.stability : null, parentStabilityAfter: p ? +p.stability.toFixed(2) : null,
          parentInCrisis: !!(p && p.inCrisis), parentCrisisYears: p ? p.crisisYears : null,
          newCivId: nid, newCivName: nc ? nc.name : null, newCivCityCount: nc ? nc.cityCount : null,
          newCivCityIds: nc ? (nc.cityIds || []).slice() : [], newCivCities: nc ? (nc.cityIds || []).map((cid) => sim.getCity(cid)?.name || null) : [],
          newCivFounderLeader: nc ? (nc.founderLeader ?? null) : null, newCivPredecessorId: nc ? (nc.predecessorId ?? null) : null,
          targetCityId: ev.cityId, targetCityName: target ? target.name : null,
          targetOwnerIdAfter: target ? target.ownerId : null, targetUnrestAfter: target ? target.unrest : null,
        };
        crisisInfo.secessions.push(rec);
        const tr = activeCrisisRecord.get(ev.civId);
        if (tr) tr.secessions.push(rec);
        const sv = [];
        if (!nc || nc.cityCount !== 1 || (nc.cityIds || []).length !== 1 || nc.cityIds[0] !== ev.cityId) sv.push('new civ is not exactly one city');
        if (!p || !p.alive) sv.push('parent did not survive');
        if (target && (!nc || target.ownerId !== nc.id)) sv.push('target owner != new civ');
        if (nc && nc.predecessorId != null) sv.push('breakaway must not set predecessorId');
        if (sv.length) crisisInfo.policy.secessionViolations.push({ year: ev.year, parentId: ev.civId, newCivId: nid, issues: sv });
      } else if (ev.type === 'golden' && /^재기/.test(ev.title || '')) {
        const c = sim.getCiv(ev.civId);
        const rec = {
          year: ev.year, eventId: ev.id, title: ev.title, text: ev.text, importance: ev.importance || 1,
          civId: ev.civId, civName: c ? c.name : null, recoveryCount: c ? c.recoveryCount : null,
          stabilityAfter: c ? +c.stability.toFixed(2) : null, citiesAfter: c ? c.cityCount : null,
          cityIds: c ? (c.cityIds || []).slice() : [], inCrisisAfter: c ? !!c.inCrisis : null, crisisYearsAfter: c ? c.crisisYears : null,
          unrestByCity: c ? (c.cityIds || []).map((cid) => ({ id: cid, name: sim.getCity(cid)?.name || null, unrest: sim.getCity(cid)?.unrest ?? null })) : [],
        };
        const tr = activeCrisisRecord.get(ev.civId);
        if (tr) { tr.recovery = rec; activeCrisisRecord.delete(ev.civId); rec.crisisEnterYear = tr.enterYear; rec.secessionsDuring = tr.secessions.length; }
        crisisInfo.recoveries.push(rec);
        if (!info.milestones.firstRecovery) info.milestones.firstRecovery = rec;
      }
    }
    seenEvents = sim.events.length;
    if (!agent.start) {
      agent.start = {
        year: y, buildings: sim.buildings.length, roads: sim.roads.length, cohorts: sim.cohorts.length, armies: sim.armies.length,
        buildingStatus: countBy(sim.buildings, (b) => b.status), roadStatus: countBy(sim.roads, (r) => r.status),
        cohortKinds: countBy(sim.cohorts, (c) => c.kind), stats: { ...sim.agentStats },
      };
    }
    for (let i = agent.seenEvents; i < sim.events.length; i += 1) {
      const ev = sim.events[i];
      if (ev && ev.type === 'independence' && /^봉기/.test(ev.title || '') && !agent.firstRebelEvent) {
        const nid = Array.isArray(ev.involved) ? ev.involved.find((id) => id !== ev.civId) : null;
        const nc = nid != null ? sim.getCiv(nid) : null;
        agent.firstRebelEvent = {
          year: ev.year, title: ev.title, text: ev.text, civId: ev.civId, cityId: ev.cityId,
          newCivId: nid ?? null, newCivName: nc ? nc.name : null, founderLeader: nc ? (nc.founderLeader ?? null) : null,
          involved: Array.isArray(ev.involved) ? ev.involved.slice() : [],
        };
      }
    }
    agent.seenEvents = sim.events.length;
    if (!agent.firstBuilding) { const b = sim.buildings.find((x) => x.status === 'building' && !x._isRepair); if (b) agent.firstBuilding = bSnap(sim, b, y); }
    if (!agent.firstClickableBuilding) {
      // 공사 중 건물은 인부 코호트가 중심을 덮으면 getVisibleEntities/히트테스트에서 제외된다.
      // 1440×900·rel 5.0 기준 포커스에서 건물 박스 중심(보정 -0.2z)이 인부 반경(10px) 밖인 실제 클릭 가능 사례를 동적으로 찾는다.
      for (const b of sim.buildings) {
        if (!b || b.status !== 'building' || b._isRepair) continue;
        const builders = sim.cohorts.filter((c) => c.kind === 'builder' && c.targetBuildingId === b.id);
        const safe = builders.every((c) => 21.655 * Math.hypot(c.x - b.x, c.y - b.y + 0.2) > 12);
        if (!safe) continue;
        agent.firstClickableBuilding = { ...bSnap(sim, b, y), builders: builders.length };
        break;
      }
    }
    if (!agent.firstRepair) { const b = sim.buildings.find((x) => x.status === 'building' && x._isRepair); if (b) agent.firstRepair = bSnap(sim, b, y); }
    if (!agent.firstDamaged) { const b = sim.buildings.find((x) => x.status === 'damaged'); if (b) agent.firstDamaged = bSnap(sim, b, y); }
    // 클릭 가능한(코호트에 중심이 가리지 않는) 손상 건물이 다음 해에 복구 공사로 전환되는 사례를 동적으로 찾는다.
    if (!agent.clickableRepairCase) {
      for (const b of sim.buildings) {
        if (!b || b.status !== 'building' || !b._isRepair) continue;
        const prev = prevDamageCandidates[b.id];
        if (prev) { agent.clickableRepairCase = { ...prev, repairYear: y, progressAtRepair: b.progress }; break; }
      }
    }
    const nextDamageCandidates = {};
    for (const b of sim.buildings) {
      if (!b || b.status !== 'damaged' || b._isRepair) continue;
      const near = sim.cohorts.some((c) => { const z = 19.9226; const rad = Math.max(10, Math.min(22, z * 0.3)); return z * Math.hypot(c.x - b.x, c.y - b.y + 0.2) <= rad + 1; });
      if (!near) nextDamageCandidates[b.id] = { ...bSnap(sim, b, y), damagedYear: y };
    }
    prevDamageCandidates = nextDamageCandidates;
    if (!agent.firstRuin) { const b = sim.buildings.find((x) => x.status === 'ruined'); if (b) agent.firstRuin = bSnap(sim, b, y); }
    if (!agent.firstRoadBuilding) { const r = sim.roads.find((x) => x.status === 'building'); if (r) agent.firstRoadBuilding = roadSnap(sim, r, y); }
    if (!agent.firstClickableRoad) {
      // 1440×900·rel 3.3 기준 포커스에서 도로 중간점이 인부 반경(10px) 밖인 실제 클릭 가능 도로 공사 사례를 동적으로 찾는다.
      for (const r of sim.roads) {
        if (!r || r.status !== 'building') continue;
        const mx = (r.ax + r.bx) / 2, my = (r.ay + r.by) / 2;
        const builders = sim.cohorts.filter((c) => c.kind === 'builder' && c.targetRoadId === r.id);
        const safe = builders.every((c) => 14.2923 * Math.hypot(c.x - mx, c.y - my) > 12);
        if (!safe) continue;
        agent.firstClickableRoad = { ...roadSnap(sim, r, y), mx, my, builders: builders.length };
        break;
      }
    }
    if (agent.firstRoadBuilding && !agent.firstRoadDone) {
      const r = typeof sim.getRoad === 'function' ? sim.getRoad(agent.firstRoadBuilding.id) : sim.roads.find((x) => x.id === agent.firstRoadBuilding.id);
      if (r && r.status === 'active') agent.firstRoadDone = roadSnap(sim, r, y);
    }
    if (!agent.firstArmy && sim.armies.length) agent.firstArmy = { year: y, ...aSnap(sim, sim.armies[0]) };
    if (agent.firstArmy) {
      const a = sim.armies.find((x) => x.id === agent.firstArmy.id);
      if (a && a.state === 'returning' && !agent.firstArmyReturning) agent.firstArmyReturning = { year: y, id: a.id, x: a.x, y: a.y, strength: a.strength };
      if (!a && y > agent.firstArmy.year && !agent.firstArmyGone) agent.firstArmyGone = { year: y, id: agent.firstArmy.id };
    }
    if (!agent.firstSiege && sim.battles.length) {
      const bt = sim.battles[0]; const a = sim.armies.find((x) => x.id === bt.armyId); const city = sim.getCity(bt.cityId);
      agent.firstSiege = {
        year: y, battleId: bt.id, armyId: bt.armyId, cityId: bt.cityId, cityName: city ? city.name : null,
        attackerCivId: bt.attackerCivId, defenderCivId: bt.defenderCivId, progress: bt.progress,
        underSiege: city && city.underSiege ? { ...city.underSiege } : null,
        leaderName: a ? a.leaderName : null, armyName: a ? a.name : null, armyStrength: a ? a.strength : null, x: bt.x, y: bt.y,
      };
    }
    if (!agent.firstCapture) {
      const c = sim.cities.find((x) => x && x.capturedYear === y && Number.isFinite(x.lastOwnerId) && x.lastOwnerId !== x.ownerId);
      if (c) {
        const ev = [...sim.events].reverse().find((e) => e.type === 'conquest' && e.year === y && ((e.cityId != null && e.cityId === c.id) || (e.x === c.x && e.y === c.y)));
        agent.firstCapture = {
          year: y, cityId: c.id, cityName: c.name, x: c.x, y: c.y, ownerId: c.ownerId, ownerName: sim.getCiv(c.ownerId)?.name || null,
          prevOwnerId: c.lastOwnerId, prevOwnerName: sim.getCiv(c.lastOwnerId)?.name || null, capturedYear: c.capturedYear,
          event: ev ? { title: ev.title, text: ev.text } : null,
        };
      }
    }
    if (!agent.firstRebel) {
      const c = sim.cohorts.find((x) => x.kind === 'rebel');
      if (c) {
        const tc = sim.getCity(c.targetCityId);
        agent.firstRebel = {
          year: y, id: c.id, leaderName: c.leaderName, count: c.count, label: c.label, state: c.state, x: c.x, y: c.y,
          civId: c.civId, civName: sim.getCiv(c.civId)?.name || null, targetCityId: c.targetCityId, targetCityName: tc ? tc.name : null,
          targetUnrest: tc ? tc.unrest : null, targetX: tc ? tc.x : null, targetY: tc ? tc.y : null,
        };
      }
    }
    // 도시 중심 연결 영토 — 첫 월경지(불만 사유 포함), 월경지 반란, 포위 축소→함락 장면을 동적으로 찾는다.
    if (!territory.firstExclave) {
      for (const c of sim.cities) {
        if (!c || !c.alive || !c.isExclave || c.isCapital) continue;
        const owner = sim.getCiv(c.ownerId);
        if (!owner || owner.capitalCityId === c.id) continue;
        const reasons = Array.isArray(c.unrestReasons) ? c.unrestReasons.slice() : [];
        const reason = reasons.find((r) => typeof r === 'string' && r.startsWith('월경지'));
        if (!reason) continue;
        territory.firstExclave = {
          year: y, cityId: c.id, cityName: c.name, ownerId: c.ownerId, ownerName: owner.name,
          capitalCityId: owner.capitalCityId, tiles: c.tiles, unrest: c.unrest, reasons, reason,
        };
        break;
      }
    }
    if (!territory.exclaveRebel) {
      for (const c of sim.cohorts) {
        if (!c || c.kind !== 'rebel') continue;
        const tc = sim.getCity(c.targetCityId);
        if (!tc || !tc.alive || !tc.isExclave) continue;
        const reasons = Array.isArray(tc.unrestReasons) ? tc.unrestReasons.slice() : [];
        if (!reasons.some((r) => typeof r === 'string' && r.startsWith('월경지'))) continue;
        territory.exclaveRebel = {
          year: y, cohortId: c.id, leaderName: c.leaderName, count: c.count, state: c.state,
          parentCivId: c.civId, parentCivName: sim.getCiv(c.civId)?.name || null,
          targetCityId: tc.id, targetCityName: tc.name, targetOwnerId: tc.ownerId, targetOwnerName: sim.getCiv(tc.ownerId)?.name || null,
          targetTiles: tc.tiles, targetUnrest: tc.unrest, targetReasons: reasons, x: c.x, y: c.y,
        };
        break;
      }
    }
    if (territory.exclaveRebel && !territory.exclaveRebel.revolt) {
      const er = territory.exclaveRebel;
      const ev = sim.events.find((e) => e.type === 'independence' && /^봉기/.test(e.title || '') && e.year >= er.year && e.cityId === er.targetCityId);
      if (ev) {
        const nid = Array.isArray(ev.involved) ? ev.involved.find((id) => id !== ev.civId) : null;
        const nc = nid != null ? sim.getCiv(nid) : null;
        const tc = sim.getCity(er.targetCityId);
        er.revolt = {
          year: ev.year, eventId: ev.id, title: ev.title, text: ev.text,
          newCivId: nid ?? null, newCivName: nc ? nc.name : null, founderLeader: nc ? (nc.founderLeader ?? null) : null,
          targetOwnerAfter: tc ? sim.getCiv(tc.ownerId)?.name || null : null,
          targetIsExclaveAfter: tc ? !!tc.isExclave : null, targetIsCapitalAfter: tc ? !!tc.isCapital : null,
        };
      }
    }
    for (const c of sim.cities) {
      if (!c || !c.alive) continue;
      const rec = activeSieges.get(c.id);
      if (c.underSiege && !rec) {
        const att = c.underSiege.attackerCivId;
        activeSieges.set(c.id, {
          cityId: c.id, cityName: c.name,
          defenderCivId: c.ownerId, defenderCivName: sim.getCiv(c.ownerId)?.name || null,
          attackerCivId: att, attackerCivName: sim.getCiv(att)?.name || null,
          startYear: y, samples: [{ year: y, tiles: c.tiles }],
        });
      } else if (c.underSiege && rec) {
        if (rec.samples[rec.samples.length - 1].year !== y) rec.samples.push({ year: y, tiles: c.tiles });
      } else if (!c.underSiege && rec) {
        activeSieges.delete(c.id);
        if (rec.samples[rec.samples.length - 1].year !== y) rec.samples.push({ year: y, tiles: c.tiles });
        rec.endYear = y;
        rec.tilesAtEnd = c.tiles;
        rec.ownerAfterId = c.ownerId;
        rec.ownerAfterName = sim.getCiv(c.ownerId)?.name || null;
        rec.capturedYear = c.capturedYear ?? null;
        rec.captureYear = Number.isFinite(c.capturedYear) && c.capturedYear === y ? y : null;
        rec.wasCaptured = Number.isFinite(c.capturedYear) && c.capturedYear === y;
        rec.shrinkTotal = rec.samples[0].tiles - c.tiles;
        if (!territory.siege && rec.samples.length >= 2 && rec.shrinkTotal > 0) {
          territory.siege = { ...rec, samples: rec.samples.slice() };
        }
      }
    }
    if (!info.multiSiegeScene && sim.armies.length >= 2 && sim.battles.length >= 2) {
      const bt = sim.battles.slice().sort((a, b) => (b.progress - a.progress) || (a.id - b.id))[0];
      const city = bt ? sim.getCity(bt.cityId) : null;
      if (bt && city) {
        info.multiSiegeScene = {
          year: y, armies: sim.armies.map((a) => ({ id: a.id, name: a.name, state: a.state })),
          battles: sim.battles.map((b) => ({ id: b.id, armyId: b.armyId, cityId: b.cityId, cityName: sim.getCity(b.cityId)?.name || null, progress: b.progress })),
          cityId: city.id, cityName: city.name, x: city.x, y: city.y,
        };
      }
    }
    const pairs = sim.getWarPairs();
    const counts = new Map();
    for (const p of pairs) { counts.set(p.a, (counts.get(p.a) || 0) + 1); counts.set(p.b, (counts.get(p.b) || 0) + 1); }
    const multi = [...counts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]);
    if (!info.milestones.war && pairs.length) info.milestones.war = { year: y, pairs: pairs.map((p) => ({ ...p })) };
    if (!info.milestones.multiWar && multi.length) {
      const [civId, n] = multi[0];
      const nonWar = sim.getActiveCivs().find((c) => !c.wars.length && c.id !== civId);
      info.milestones.multiWar = { year: y, targetId: civId, targetName: sim.getCiv(civId).name, wars: n, nonWarId: nonWar ? nonWar.id : null, nonWarName: nonWar ? nonWar.name : null, pairs: pairs.length };
    }
    const imp3Events = sim.events.filter((e) => (e.importance || 1) >= 3);
    const imp3 = imp3Events.length;
    // 차트 마커는 현재 연도 가장자리와 같은 픽셀 열을 생략하므로, "가장자리에서 4년 이상 떨어진 importance>=3 이벤트가 서로 다른 3개 연도 이상"인 첫 해를 고른다.
    if (firstMajorChartYear == null && y >= 104 && imp3 >= 4) {
      const safe = imp3Events.filter((e) => e.year <= y - 4);
      const distinct = new Set(safe.map((e) => e.year));
      if (safe.length >= 3 && distinct.size >= 3) firstMajorChartYear = y;
    }
    const dead = sim.civs.filter((c) => !c.alive);
    if (!info.milestones.collapse && dead.length) {
      const d = dead[0];
      info.milestones.collapse = { year: y, civId: d.id, name: d.name, diedYear: d.diedYear, cause: d.causeOfDeath, preYear: Math.max(100, d.diedYear - 5), postYear: d.diedYear + 5 };
    }
    if (y === 1301) {
      const types = {};
      for (const e of sim.events) types[e.type] = (types[e.type] || 0) + 1;
      let exclaves1301 = 0;
      const oneTile1301 = [];
      for (const c of sim.cities) {
        if (!c || !c.alive) continue;
        if (c.isExclave) exclaves1301 += 1;
        if (c.tiles === 1) oneTile1301.push({ id: c.id, name: c.name, ownerId: c.ownerId, ownerName: sim.getCiv(c.ownerId)?.name || null, pop: Math.round(c.pop), influenceTarget: c.influenceTarget });
      }
      info.at1301 = { year: y, events: sim.events.length, active: sim.getActiveCivs().length, totalCivs: sim.civs.length, dead: dead.length, historyLen: sim.history.length, imp3, types, exclaves: exclaves1301, oneTileCities: oneTile1301 };
      break;
    }
    prevInCrisisIds = new Set(activeNow.filter((c) => c.inCrisis).map((c) => c.id));
    prevSnapshot = snapshotCivs(sim, y, activeNow.length);
    sim.tick(1);
  }
  // Natural crisis / gradual secession / recovery / citizen revolution cases (dynamic; no hardcoded years).
  for (const t of crisisRecordsAll) {
    t.laterSecessions = crisisInfo.secessions.filter((s) => s.parentId === t.civId && s.year > (t.recovery ? t.recovery.year + 2 : t.enterYear + 2) && s.parentAlive && s.newCivCityCount === 1 && s.parentCityCountBefore != null && s.parentCityCountBefore - s.parentCityCountAfter === 1);
  }
  const gradualCandidates = crisisRecordsAll.filter((t) => t.secessions.length >= 1 && t.recovery && t.enterCities >= 2 && t.secessions.some((s) => s.parentCityCountBefore != null && s.parentCityCountBefore - s.parentCityCountAfter === 1));
  gradualCandidates.sort((a, b) => ((b.laterSecessions.length > 0) - (a.laterSecessions.length > 0)) || (a.enterYear - b.enterYear));
  if (gradualCandidates[0]) {
    const t = gradualCandidates[0];
    const first = t.secessions.filter((s) => s.parentCityCountBefore != null && s.parentCityCountBefore - s.parentCityCountAfter === 1).sort((a, b) => a.year - b.year)[0] || t.secessions.slice().sort((a, b) => a.year - b.year)[0];
    const later = t.laterSecessions.slice().sort((a, b) => a.year - b.year)[0] || null;
    const parentNow = sim.getCiv(t.civId);
    crisisInfo.gradualCase = {
      civId: t.civId, civName: t.civName, enterYear: t.enterYear, enterStability: t.enterStability,
      enterCities: t.enterCities, enterCityIds: t.enterCityIds.slice(), enterCrisisYears: t.enterCrisisYears,
      warAtEnter: t.warAtEnter, sampleYear: t.enterYear + 1,
      firstSecession: first, laterSecession: later, secessionsDuring: t.secessions.slice(),
      recovery: { ...t.recovery, crisisEnterYear: t.enterYear, secessionsDuring: t.secessions.length },
      parentAliveAt1301: !!(parentNow && parentNow.alive), parentCityCountAt1301: parentNow ? parentNow.cityCount : null,
    };
  }
  const revs = crisisInfo.revolutions.slice().sort((a, b) => a.year - b.year);
  const revPick = revs.find((r) => r.preState && r.preState.inCrisis && r.preState.cityCount === 1 && r.activeBefore === r.activeAfter) || revs[0] || null;
  if (revPick) crisisInfo.revolutionCase = revPick;
  const recYear = crisisInfo.gradualCase ? crisisInfo.gradualCase.recovery.year : (crisisInfo.recoveries[0]?.year ?? 100);
  const laterRebels = [...rebelSeen.values()].filter((r) => r.year > recYear).sort((a, b) => (a.year - b.year) || (a.id - b.id));
  crisisInfo.postCrisisRebel = laterRebels[0] || null;
  crisisInfo.policy.secessions = crisisInfo.secessions.length;
  crisisInfo.policy.revolutions = crisisInfo.revolutions.length;
  crisisInfo.policy.crises = crisisInfo.crisisEnters.length;
  crisisInfo.policy.recoveries = crisisInfo.recoveries.length;
  crisisInfo.policy.secessionViolationCount = crisisInfo.policy.secessionViolations.length;
  crisisInfo.policyAudit[70417] = {
    seed: 70417, startYear: info.startYear, endYear: 1301, active: info.at1301?.active ?? sim.getActiveCivs().length,
    maxActive: crisisInfo.maxActiveObserved, activeCapYear: crisisInfo.activeCapYear,
    crises: crisisInfo.crisisEnters.length, recoveries: crisisInfo.recoveries.length,
    secessions: crisisInfo.secessions.length, revolutions: crisisInfo.revolutions.length,
    collapsesByKind: { ...crisisInfo.policy.byKind }, totalCollapses: crisisInfo.policy.totalCollapses,
    violationCount: crisisInfo.policy.violations.length + crisisInfo.policy.secessionViolations.length,
    violations: [...crisisInfo.policy.violations, ...crisisInfo.policy.secessionViolations].slice(0, 8),
  };
  const auditCollapseKind = (s, ev) => {
    const civ = s.getCiv(ev.civId);
    const cause = civ ? civ.causeOfDeath : null;
    const ct = `${ev.title || ''} ${ev.text || ''}`;
    if (cause === '시민 혁명' || /시민 혁명/.test(ct)) return 'revolution';
    if (cause === '정복' || /정복|손에 스러지다|전란 속에/.test(ct)) return 'conquest';
    if (Array.isArray(ev.successorIds) && ev.successorIds.length > 0) return 'successor';
    if (Array.isArray(ev.heirIds) && ev.heirIds.length > 0) return 'absorb';
    return 'internal';
  };
  const auditSeedPolicy = (seed) => {
    const w = worldMod.generateWorld(seed);
    const s = new simMod.Simulation(w, { warmStartYears: 100 });
    const audit = { seed, startYear: s.year, endYear: 1301, active: 0, maxActive: 0, activeCapYear: null, crises: 0, recoveries: 0, secessions: 0, revolutions: 0, collapsesByKind: {}, totalCollapses: 0, violationCount: 0, violations: [] };
    const addV = (rec) => { audit.violationCount += 1; if (audit.violations.length < 8) audit.violations.push(rec); };
    let prevCrisis = new Set(s.getActiveCivs().filter((c) => c.inCrisis).map((c) => c.id));
    let seen = s.events.length;
    while (s.year <= 1301) {
      const act = s.getActiveCivs();
      if (act.length > audit.maxActive) audit.maxActive = act.length;
      if (audit.activeCapYear == null && act.length >= cfgMaxActive) audit.activeCapYear = s.year;
      const curCrisis = new Set(act.filter((c) => c.inCrisis).map((c) => c.id));
      for (const id of curCrisis) if (!prevCrisis.has(id)) audit.crises += 1;
      for (let i = seen; i < s.events.length; i += 1) {
        const ev = s.events[i];
        if (!ev) continue;
        if (ev.type === 'collapse') {
          const kind = auditCollapseKind(s, ev);
          audit.totalCollapses += 1;
          audit.collapsesByKind[kind] = (audit.collapsesByKind[kind] || 0) + 1;
          if (kind === 'revolution') {
            audit.revolutions += 1;
            const succ = Array.isArray(ev.successorIds) ? ev.successorIds.map(Number) : [];
            const heirs = Array.isArray(ev.heirIds) ? ev.heirIds.map(Number) : [];
            const nc = heirs.length === 1 ? s.getCiv(heirs[0]) : null;
            const old = s.getCiv(ev.civId);
            const issues = [];
            if (succ.length !== 1 || heirs.length !== 1 || succ[0] !== heirs[0]) issues.push('revolution must have exactly one successor/heir id');
            if ((ev.importance || 1) !== 3) issues.push('importance!=3');
            if (!nc || nc.predecessorId !== ev.civId) issues.push('predecessorId mismatch');
            if (!nc || !nc.color || !old || !old.color || nc.color.main !== old.color.main) issues.push('color not inherited');
            if (!nc || !nc.founderLeader) issues.push('founderLeader missing');
            if (!nc || nc.cityCount !== 1) issues.push('new civ cityCount != 1');
            if (issues.length) addV({ kind: 'revolution', year: ev.year, civId: ev.civId, issues });
          } else if (kind !== 'conquest') {
            addV({ kind: 'unexpected-collapse', year: ev.year, civId: ev.civId, kindSeen: kind, title: ev.title });
          } else {
            const succ = Array.isArray(ev.successorIds) ? ev.successorIds : [];
            const heirs = Array.isArray(ev.heirIds) ? ev.heirIds : [];
            if (succ.length || heirs.length) addV({ kind: 'conquest', year: ev.year, civId: ev.civId, issues: ['conquest has successors/heirs'] });
          }
        } else if (ev.type === 'independence' && /^봉기/.test(ev.title || '')) {
          audit.secessions += 1;
          const nid = Array.isArray(ev.involved) ? ev.involved.find((id) => id !== ev.civId) : null;
          const nc = nid != null ? s.getCiv(nid) : null; const p = s.getCiv(ev.civId);
          const issues = [];
          if (!nc || nc.cityCount !== 1 || (nc.cityIds || []).length !== 1 || nc.cityIds[0] !== ev.cityId) issues.push('new civ not one city');
          if (!p || !p.alive) issues.push('parent not alive');
          if (nc && nc.predecessorId != null) issues.push('breakaway has predecessorId');
          if (nc && !nc.founderLeader) issues.push('breakaway founderLeader missing');
          if (issues.length) addV({ kind: 'secession', year: ev.year, parentId: ev.civId, newCivId: nid, issues });
        } else if (ev.type === 'golden' && /^재기/.test(ev.title || '')) {
          audit.recoveries += 1;
          const c = s.getCiv(ev.civId);
          if (!c || c.inCrisis || c.stability < 36) addV({ kind: 'recovery', year: ev.year, civId: ev.civId, issues: ['post-recovery state invalid'] });
        }
      }
      seen = s.events.length;
      if (s.year === 1301) { audit.endYear = 1301; audit.active = act.length; break; }
      prevCrisis = curCrisis;
      s.tick(1);
    }
    return audit;
  };
  for (const seed of [12345, 987654]) crisisInfo.policyAudit[seed] = auditSeedPolicy(seed);
  info.firstMajorChartYear = firstMajorChartYear;
  info.milestones.firstMajorChartYear = firstMajorChartYear;
  return info;
}

function section(title) {
  currentSection = title;
  console.log(`\n━━━ ${title} ━━━`);
}
function record(id, name, status, detail, error) {
  results.push({ id, name, status, detail, error: error || null, section: currentSection, ms: 0 });
  const mark = status === 'PASS' ? 'PASS' : status === 'FAIL' ? 'FAIL' : status;
  console.log(`[${mark}] ${id} ${name}`);
  if (status !== 'PASS') {
    const msg = error ? String(error.message || error).split('\n').slice(0, 6).join(' | ') : (detail?.summary || '');
    if (msg) console.log(`       ↳ ${msg}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT: ${msg}`);
}
function assertEq(actual, expected, label) {
  if (actual !== expected) throw new Error(`ASSERT_EQ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function assertClose(actual, expected, tol, label) {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > tol) {
    throw new Error(`ASSERT_CLOSE ${label}: expected ${expected}±${tol}, got ${actual}`);
  }
}
async function test(id, name, fn) {
  if (ONLY.length && !ONLY.includes(id)) return null;
  const t0 = Date.now();
  testSeq += 1;
  try {
    const detail = await fn();
    const entry = { id, name, status: 'PASS', detail: detail ?? null, error: null, section: currentSection, ms: Date.now() - t0 };
    results.push(entry);
    console.log(`[PASS] ${id} ${name} (${entry.ms}ms)`);
    return detail;
  } catch (err) {
    const entry = { id, name, status: 'FAIL', detail: null, error: String(err?.stack || err), section: currentSection, ms: Date.now() - t0 };
    results.push(entry);
    console.log(`[FAIL] ${id} ${name} (${entry.ms}ms)\n       ↳ ${String(err?.message || err).split('\n').slice(0, 5).join('\n       ↳ ')}`);
    return null;
  }
}

/* ── 스크린샷 ──────────────────────────────────────────────────────────── */

async function shot(page, filename, options = {}) {
  const full = path.join(SHOTS_DIR, filename);
  await page.screenshot({ path: full, ...options });
  if (!screenshots.includes(filename)) screenshots.push(filename);
  return full;
}

/* ── 정적 서버 (임시 배포 트리 + /repo/ 하위 경로) ─────────────────────── */

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}
function httpProbe(url, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode || 0));
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}
async function waitForHttp(url, timeoutMs = 10000) {
  const t0 = Date.now();
  let lastErr = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const status = await httpProbe(url);
      if (status === 200) return true;
      lastErr = new Error(`HTTP ${status}`);
    } catch (e) { lastErr = e; }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw lastErr || new Error('server not ready');
}

let serverProc = null;
let tempRoot = '';
let PORT = 0;
let BASE_URL = '';
let SITE_DIR = '';
const snapshotHashes = hashProduction();

async function startServer() {
  PORT = PORT_ARG || await getFreePort();
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'worldsim-browser-qa-'));
  const siteDir = path.join(tempRoot, ...REPO_PREFIX.split('/').filter(Boolean));
  fs.mkdirSync(siteDir, { recursive: true });
  for (const item of ['index.html', 'css', 'js', 'assets', '.nojekyll']) {
    fs.cpSync(path.join(ROOT, item), path.join(siteDir, item), { recursive: true });
  }
  SITE_DIR = siteDir;
  BASE_URL = `http://127.0.0.1:${PORT}${REPO_PREFIX}`;
  serverProc = spawn('python', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1', '--directory', tempRoot], {
    stdio: 'ignore', windowsHide: true,
  });
  serverProc.on('error', (e) => console.error('[server spawn error]', e.message));
  await waitForHttp(`${BASE_URL}?seed=70417`);
  return { port: PORT, baseUrl: BASE_URL, tempRoot, siteDir };
}
async function stopServer() {
  try {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
      await new Promise((r) => setTimeout(r, 250));
    }
  } catch (e) { /* ignore */ }
  try {
    if (tempRoot) {
      for (let i = 0; i < 4; i += 1) {
        try { fs.rmSync(tempRoot, { recursive: true, force: true }); break; } catch (e) { await new Promise((r) => setTimeout(r, 250)); }
      }
    }
  } catch (e) { /* ignore */ }
}

/* ── 브라우저/페이지 헬퍼 ──────────────────────────────────────────────── */

let browser = null;

function appUrl(query = '?seed=70417') {
  return `${BASE_URL}${query}`;
}

const WAIT_READY_FN = () => {
  const wf = window.__worldflow;
  const ld = document.getElementById('map-loading');
  return !!(wf && wf.sim && wf.state && wf.state.booted && !wf.state.busy && ld && ld.classList.contains('is-hidden'));
};

async function waitReady(page, timeout = 20000) {
  await page.waitForFunction(WAIT_READY_FN, null, { timeout });
}

async function openPage({
  width = 1440, height = 900, mobile = false, dpr = 1, query = '?seed=70417',
  pause = false, reducedMotion = null, blockFonts = false, waitMs = 800, goto = true, timeout = 20000,
} = {}) {
  const ctxOpts = { viewport: { width, height }, deviceScaleFactor: dpr, isMobile: mobile, hasTouch: mobile };
  if (reducedMotion) ctxOpts.reducedMotion = reducedMotion;
  const context = await browser.newContext(ctxOpts);
  const page = await context.newPage();
  const qa = {
    console: [], pageerrors: [], failed: [], badResponses: [], responses: [],
    readyMs: null, dclMs: null, width, height, mobile,
  };
  page.on('console', (m) => {
    const loc = typeof m.location === 'function' ? m.location() : null;
    qa.console.push({ type: m.type(), text: m.text(), url: loc?.url || '' });
  });
  page.on('pageerror', (e) => qa.pageerrors.push(String(e?.stack || e)));
  page.on('requestfailed', (r) => qa.failed.push({ url: r.url(), err: r.failure()?.errorText || '' }));
  page.on('response', (r) => {
    const rec = { url: r.url(), status: r.status() };
    qa.responses.push(rec);
    if (r.status() >= 400) qa.badResponses.push(rec);
  });
  if (blockFonts) await page.route(EXTERNAL_FONT_RE, (route) => route.abort('failed'));
  if (goto) {
    let attempt = 0;
    let t0 = performance.now();
    for (;;) {
      try {
        t0 = performance.now();
        await page.goto(appUrl(query), { waitUntil: 'domcontentloaded' });
        qa.dclMs = Math.round(performance.now() - t0);
        await waitReady(page, timeout);
        break;
      } catch (err) {
        attempt += 1;
        if (attempt >= 2) throw err;
        qa.retries = (qa.retries || 0) + 1;
        console.log(`       (초기 로드 타임아웃 — 1회 재시도: ${String(err.message || err).split('\n')[0]})`);
        await page.waitForTimeout(500);
      }
    }
    qa.readyMs = Math.round(performance.now() - t0);
    // 웹폰트(선택적 CDN) 로딩 대기 — 실패해도 레이아웃은 폴백으로 유지된다.
    await page.evaluate(() => Promise.race([
      (document.fonts && document.fonts.ready) ? document.fonts.ready : Promise.resolve(),
      new Promise((r) => setTimeout(r, 1800)),
    ]));
    if (waitMs) await page.waitForTimeout(waitMs);
    if (pause) await pauseViaUI(page);
  }
  return { context, page, qa, close: async () => { try { await context.close(); } catch (e) { /* ignore */ } } };
}

async function pauseViaUI(page) {
  const playing = await page.evaluate(() => !!window.__worldflow?.state?.playing);
  if (playing) {
    await page.click('#btn-play');
    await page.waitForTimeout(180);
  }
}

function consoleIssues(qa) {
  const fontNetworkIssue = qa.failed.some((f) => EXTERNAL_FONT_RE.test(f.url)) || qa.badResponses.some((r) => EXTERNAL_FONT_RE.test(r.url));
  const so = sameOriginFailures(qa);
  return qa.console.filter((m) => {
    if (m.type !== 'error' && m.type !== 'warning') return false;
    // Google Fonts(선택적 CDN) 차단/오프라인 시 Chrome 이 남기는 네트워크 리소스 오류는 JS 오류와 분리한다.
    // (preload 미사용 경고는 L-05 수정으로 media=print 패턴이 되어 더 이상 예외 처리하지 않는다.)
    if (fontNetworkIssue && /Failed to load resource/i.test(m.text)) return false;
    // 외부 폰트 연결이 순간 거부(ERR_CONNECTION_REFUSED 등)되면 requestfailed/response 없이 콘솔에만
    // "Failed to load resource: net::ERR_*"가 남을 수 있다. same-origin 실패는 sameOriginFailures가 별도로
    // 검사하므로, same-origin 실패가 0일 때의 일반 네트워크 리소스 콘솔 오류만 외부 폰트 노이즈로 제외한다.
    if (so.bad.length === 0 && so.failed.length === 0 && /Failed to load resource/i.test(m.text) && /net::ERR_/i.test(m.text)) return false;
    return true;
  });
}
function sameOriginFailures(qa) {
  return {
    bad: qa.badResponses.filter((r) => !EXTERNAL_FONT_RE.test(r.url)),
    failed: qa.failed.filter((f) => !EXTERNAL_FONT_RE.test(f.url)),
  };
}
function assertClean(qa, label = 'console/errors') {
  const issues = consoleIssues(qa);
  const so = sameOriginFailures(qa);
  assert(qa.pageerrors.length === 0, `${label}: pageerror ${qa.pageerrors.length}건 — ${qa.pageerrors[0] || ''}`);
  assert(issues.length === 0, `${label}: 콘솔 오류/경고 ${issues.length}건 — ${issues.slice(0, 2).map((m) => `[${m.type}] ${m.text}`).join(' / ')}`);
  assert(so.bad.length === 0, `${label}: 4xx/5xx ${so.bad.length}건 — ${so.bad.slice(0, 2).map((r) => `${r.status} ${r.url}`).join(' / ')}`);
  assert(so.failed.length === 0, `${label}: same-origin 요청 실패 ${so.failed.length}건 — ${so.failed.slice(0, 2).map((r) => `${r.url} ${r.err}`).join(' / ')}`);
}

/* ── DOM/상태 헬퍼 ─────────────────────────────────────────────────────── */

async function findTilePoint(page, mode, arg = {}) {
  return page.evaluate(({ mode, arg }) => {
    const wf = window.__worldflow;
    const sim = wf.sim;
    const r = wf.state.renderer;
    const world = wf.state.world;
    const canvas = document.getElementById('world-canvas');
    const cr = canvas.getBoundingClientRect();
    const W = sim.W || 168;
    const H = sim.H || 104;
    const list = [];
    const push = (x, y, extra = {}) => {
      const p = r.tileToScreen(x, y);
      const cx = cr.left + p.x;
      const cy = cr.top + p.y;
      if (p.x < 3 || p.y < 3 || p.x > cr.width - 3 || p.y > cr.height - 3) return;
      if (document.elementFromPoint(cx, cy) !== canvas) return;
      // 실제 엔티티(군단/코호트/건물/도로/전투)가 덮는 지점은 타일/문명/도시 클릭·호버 대상에서 제외한다.
      // (엔티티 클릭은 인스펙터가 우선하므로, 기존 도시/문명/도구 검증이 엔티티에 가로막히지 않게 한다. 필요 시 allowEntity:true)
      if (arg.allowEntity !== true && typeof r._hitTestEntity === 'function' && r._hitTestEntity(p.x, p.y)) return;
      const owner = sim.tileOwner[y * W + x];
      const margin = Math.min(cx - cr.left, cr.right - cx, cy - cr.top, cr.bottom - cy);
      list.push({ x, y, cx, cy, margin: +margin.toFixed(1), owner, ...extra });
    };
    if (mode === 'city') {
      for (const c of sim.cities) {
        if (!c || c.alive === false) continue;
        if (arg.civId != null && c.ownerId !== arg.civId) continue;
        if (arg.capitalOnly && !(sim.civs[c.ownerId] && sim.civs[c.ownerId].capitalCityId === c.id)) continue;
        push(c.x, c.y, { cityId: c.id });
      }
    } else if (mode === 'civ') {
      for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) {
        const own = sim.tileOwner[y * W + x];
        if (arg.civId != null) { if (own !== arg.civId) continue; }
        else if (!(own >= 0 && sim.civs[own] && sim.civs[own].alive)) continue;
        if (arg.avoidCity && sim.getCityAtTile(x, y, 2.5)) continue;
        push(x, y);
      }
    } else if (mode === 'anyOwned') {
      for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) {
        const o = sim.tileOwner[y * W + x];
        if (o >= 0 && sim.civs[o] && sim.civs[o].alive) push(x, y);
      }
    } else if (mode === 'sea') {
      for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) {
        if (world.terrain[y * W + x] <= 2) push(x, y);
      }
    } else if (mode === 'terrain') {
      for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) {
        if (sim.tileOwner[y * W + x] < 0 && world.terrain[y * W + x] >= 3) push(x, y);
      }
    } else if (mode === 'unownedLand') {
      for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) {
        if (sim.tileOwner[y * W + x] < 0 && world.land[y * W + x] === 1) push(x, y);
      }
    } else if (mode === 'seedValid') {
      for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) {
        if (sim.getInterventionValidity('seed', { x, y }).ok) push(x, y);
      }
    }
    // 화면 가장자리에서 먼(오버레이에 가리지 않는) 타일 우선
    list.sort((a, b) => b.margin - a.margin);
    return list[0] || null;
  }, { mode, arg });
}

async function clickTile(page, mode, arg = {}) {
  const pt = await findTilePoint(page, mode, arg);
  if (!pt) throw new Error(`clickable tile not found: ${mode} ${JSON.stringify(arg)}`);
  await page.mouse.click(pt.cx, pt.cy);
  return pt;
}
async function tapTile(page, mode, arg = {}) {
  const pt = await findTilePoint(page, mode, arg);
  if (!pt) throw new Error(`tappable tile not found: ${mode} ${JSON.stringify(arg)}`);
  await page.touchscreen.tap(pt.cx, pt.cy);
  return pt;
}

async function currentCam(page) {
  return page.evaluate(() => {
    const r = window.__worldflow.state.renderer;
    return { x: r.cam.x, y: r.cam.y, z: r.cam.zoom, fit: r.fitZoom, label: document.getElementById('zoom-level').textContent, selected: window.__worldflow.state.selectedCivId };
  });
}
function clampCenter(x, y, z, r) {
  const W = r.W, H = r.H;
  const halfW = r.viewW / (2 * z);
  const halfH = r.viewH / (2 * z);
  let cx = x, cy = y;
  if (halfW * 2 >= W) cx = W / 2; else cx = Math.max(halfW, Math.min(W - halfW, cx));
  if (halfH * 2 >= H) cy = H / 2; else cy = Math.max(halfH, Math.min(H - halfH, cy));
  return { x: cx, y: cy };
}

async function toastsInfo(page) {
  return page.evaluate(() => [...document.querySelectorAll('#toast-container .toast')].map((t) => ({
    kind: t.dataset.kind || '',
    role: t.getAttribute('role') || '',
    title: t.querySelector('.toast-title')?.textContent || '',
    msg: t.querySelector('.toast-msg')?.textContent || '',
    text: t.innerText.replace(/\n+/g, ' | '),
  })));
}

async function syncUiAfterTick(page, targetYear = null) {
  return page.evaluate((target) => {
    const wf = window.__worldflow;
    const st = wf.state;
    const sim = wf.sim;
    let guard = 0;
    if (target != null) {
      while (sim.year < target && guard < 5000) { sim.tick(1); guard += 1; }
    }
    const wasActive = st.activeTool;
    if (st.selectedCivId != null) wf.selectCiv(null);
    if (wasActive) wf.setActiveTool(null, { announce: false });
    st.eventCursor = sim.events.length;
    st.shownEvents = new Set(sim.events.map((e) => e.id));
    try { if (st.renderer && typeof st.renderer._clearEffects === 'function') st.renderer._clearEffects(); } catch (e) { /* ignore */ }
    st.ui.resetForWorld(sim, st.world, wf.seed);
    st.ui.setSelectedCiv(null, sim);
    st.ui.setPlayState(st.playing, st.speed);
    st.chart.reset();
    st.chart.update(sim, null);
    st.ui.updateFlowLegend(sim, null);
    wf.refreshAll();
    return { year: sim.year, events: sim.events.length };
  }, targetYear);
}

async function advanceSim(page, targetYear, { refresh = true, resetUi = false } = {}) {
  return page.evaluate(({ target, refresh, resetUi }) => {
    const wf = window.__worldflow;
    const sim = wf.sim;
    const st = wf.state;
    let guard = 0;
    while (sim.year < target && guard < 5000) { sim.tick(1); guard += 1; }
    if (resetUi) {
      st.eventCursor = sim.events.length;
      st.shownEvents = new Set(sim.events.map((e) => e.id));
      st.ui.resetForWorld(sim, st.world, wf.seed);
      st.ui.setSelectedCiv(null, sim);
      st.chart.reset();
      st.chart.update(sim, null);
    }
    if (refresh) wf.refreshAll();
    return sim.year;
  }, { target: targetYear, refresh, resetUi });
}

async function rectOf(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  }, selector);
}

/* ── 1. 정적 배포 / GitHub Pages ───────────────────────────────────────── */

async function testStaticAndDeploy() {
  section('1. 정적 배포 / GitHub Pages 재현');

  await test('STATIC-01', '필수 배포 산출물(.nojekyll, pages.yml, favicon, 상대경로 진입점) 존재', async () => {
    const required = [
      'index.html', '.nojekyll', '.github/workflows/pages.yml', 'assets/favicon.svg',
      'css/style.css', 'js/app.js', 'js/config.js', 'js/renderer.js', 'js/simulation.js', 'js/ui.js', 'js/chart.js', 'js/world.js', 'js/rng.js',
    ];
    const missing = required.filter((rel) => !fs.existsSync(path.join(ROOT, rel)));
    assert(missing.length === 0, `누락 파일: ${missing.join(', ')}`);
    const nojekyll = fs.statSync(path.join(ROOT, '.nojekyll'));
    assertEq(nojekyll.size, 0, '.nojekyll 크기');
    const favicon = fs.readFileSync(path.join(ROOT, 'assets/favicon.svg'), 'utf8');
    assert(favicon.includes('<svg') && /viewBox=/i.test(favicon), 'favicon.svg가 SVG가 아님');
    const index = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert(/<script\s+type="module"\s+src="\.\/js\/app\.js"><\/script>/.test(index), 'index.html 모듈 진입점이 상대경로가 아님');
    assert(/<link\s+rel="icon"[^>]+href="\.\/assets\/favicon\.svg"/.test(index), 'favicon 링크가 상대경로가 아님');
    return { required: required.length, faviconBytes: favicon.length };
  });

  await test('STATIC-02', '프로덕션 코드에 루트 절대경로(/js, /css, /assets) 없음 — 상대경로 전용', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT, 'css/style.css'), 'utf8');
    const jsFiles = fs.readdirSync(path.join(ROOT, 'js')).filter((f) => f.endsWith('.js'));
    const offenders = [];
    const check = (label, text, re) => {
      const lines = text.split(/\r?\n/);
      lines.forEach((line, i) => { if (re.test(line)) offenders.push(`${label}:${i + 1}: ${line.trim().slice(0, 100)}`); });
    };
    check('index.html', html, /(?:src|href)\s*=\s*["']\/(?!\/)/);
    check('css/style.css', css, /url\(\s*["']?\/(?!\/)/);
    for (const f of jsFiles) {
      const text = fs.readFileSync(path.join(ROOT, 'js', f), 'utf8');
      check(`js/${f}`, text, /(?:\bfrom\s+|\bimport\s*\(\s*)["']\/(?!\/)/);
    }
    assert(offenders.length === 0, `루트 절대경로 발견: ${offenders.join(' / ')}`);
    // 외부 URL은 선택적 Google Fonts만 허용
    const external = [];
    const collect = (label, text) => {
      const re = /https?:\/\/[^\s"'<>)]+/g;
      let m;
      while ((m = re.exec(text))) {
        if (m[0] === 'http://www.w3.org/2000/svg') continue; // SVG 네임스페이스(data URI 내)
        external.push({ label, url: m[0] });
      }
    };
    collect('index.html', html);
    collect('css/style.css', css);
    for (const f of jsFiles) collect(`js/${f}`, fs.readFileSync(path.join(ROOT, 'js', f), 'utf8'));
    const nonFont = external.filter((e) => !EXTERNAL_FONT_RE.test(e.url));
    assert(nonFont.length === 0, `허용되지 않은 외부 런타임 URL: ${nonFont.map((e) => e.url).join(', ')}`);
    return { jsFiles: jsFiles.length, external: external.map((e) => e.url).slice(0, 4) };
  });

  await test('STATIC-03', 'GitHub Pages 워크플로 — 공식 액션 4단계·권한·트리거, _site 스테이징(qa/tests 제외) 검증', async () => {
    const wfPath = path.join(ROOT, '.github/workflows/pages.yml');
    const raw = fs.readFileSync(wfPath, 'utf8');
    assert(/permissions:\s*\n\s+contents:\s*read\s*\n\s+pages:\s*write\s*\n\s+id-token:\s*write/.test(raw), 'permissions(contents:read, pages:write, id-token:write) 누락');
    const actionUses = [...raw.matchAll(/uses:\s*(actions\/[A-Za-z0-9_.-]+@v\d+)/g)].map((m) => m[1]);
    assert(actionUses.length === 4 && /actions\/checkout@v\d+/.test(raw) && /actions\/configure-pages@v\d+/.test(raw) && /actions\/upload-pages-artifact@v\d+/.test(raw) && /actions\/deploy-pages@v\d+/.test(raw), `공식 액션 4단계(체크아웃/Pages 설정/업로드/배포) 누락: ${JSON.stringify(actionUses)}`);
    assert(/path:\s*_site\b/.test(raw), 'upload-pages-artifact path: _site 누락');
    assert(!/path:\s*\.\s*(?:\r?\n|$)/.test(raw), 'upload-pages-artifact path가 저장소 루트(.)로 남아 있음');
    assert(/branches:\s*\[\s*main\s*\]/.test(raw) && /workflow_dispatch:/.test(raw), '트리거(push main / workflow_dispatch) 누락');
    // 스테이징 명령: 런타임 자산만 _site/로 복사하고 qa/, tests/ 등은 제외해야 한다 (N-01)
    assert(/mkdir\s+-p\s+_site\b/.test(raw), 'mkdir -p _site 누락');
    const cpLine = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => /^cp\s+-r\s/.test(l));
    assert(cpLine, '스테이징 cp -r 명령 누락');
    assert(/^cp\s+-r\s+.*\s+_site\/?$/.test(cpLine), `스테이징 cp 대상이 _site/가 아님: ${cpLine}`);
    const stageFiles = cpLine.replace(/^cp\s+-r\s+/, '').replace(/\s+_site\/?$/, '').split(/\s+/).filter(Boolean);
    for (const req of ['index.html', 'css', 'js', 'assets', '.nojekyll']) assert(stageFiles.includes(req), `스테이징 명령에 ${req} 누락: ${cpLine}`);
    for (const forbidden of ['qa', 'tests', 'README.md', 'ARCHITECTURE.md', '.github', '.', '*']) assert(!stageFiles.includes(forbidden), `스테이징 명령에 ${forbidden} 포함: ${cpLine}`);
    // PyYAML이 있으면 실제 파서로 검증 (GitHub Actions와 동일하게 on 키가 True로 파싱될 수 있음)
    const py = spawnSync('python', ['-c', `import json,yaml; d=yaml.safe_load(open(${JSON.stringify(wfPath)}, encoding='utf-8')); onk=[k for k in d.keys() if k is True or str(k).lower()=='on']; onv=d.get(onk[0]) if onk else None; steps=(d.get('jobs',{}).get('deploy',{}) or {}).get('steps',[]); print(json.dumps({'name': d.get('name'), 'triggers': [str(k) for k in d.keys() if k is True or str(k).lower()=='on'], 'on': onv, 'permissions': d.get('permissions'), 'jobs': list((d.get('jobs') or {}).keys()), 'runsOn': (d.get('jobs',{}).get('deploy',{}) or {}).get('runs-on'), 'environment': ((d.get('jobs',{}).get('deploy',{}) or {}).get('environment') or {}).get('name'), 'steps': [{'name': s.get('name'), 'uses': s.get('uses'), 'run': s.get('run'), 'with': s.get('with')} for s in steps], 'uses': [s.get('uses') for s in steps if s.get('uses')]}))`], { encoding: 'utf8' });
    if (py.status === 0) {
      const parsed = JSON.parse(py.stdout.trim());
      assert(parsed.permissions && parsed.permissions.contents === 'read' && parsed.permissions.pages === 'write' && parsed.permissions['id-token'] === 'write', `YAML 파싱 권한 불일치: ${JSON.stringify(parsed.permissions)}`);
      assert(parsed.jobs.includes('deploy') && parsed.runsOn === 'ubuntu-latest' && parsed.environment === 'github-pages', `deploy 잡/환경 이상: ${JSON.stringify({ jobs: parsed.jobs, runsOn: parsed.runsOn, environment: parsed.environment })}`);
      assert(Array.isArray(parsed.uses) && parsed.uses.length === 4 && /actions\/checkout@v\d+/.test(parsed.uses.join(',')) && /actions\/configure-pages@v\d+/.test(parsed.uses.join(',')) && /actions\/upload-pages-artifact@v\d+/.test(parsed.uses.join(',')) && /actions\/deploy-pages@v\d+/.test(parsed.uses.join(',')), `YAML 액션 스텝 이상: ${JSON.stringify(parsed.uses)}`);
      const push = parsed.on && parsed.on.push;
      assert((parsed.triggers.includes('on') || parsed.triggers.includes('True')) && push && Array.isArray(push.branches) && push.branches.includes('main') && Object.prototype.hasOwnProperty.call(parsed.on, 'workflow_dispatch'), `YAML 트리거 이상: ${JSON.stringify(parsed.on)}`);
      const uploadStep = parsed.steps.find((s) => /actions\/upload-pages-artifact@/.test(s.uses || ''));
      const uploadPath = uploadStep && uploadStep.with ? String(uploadStep.with.path || '').trim() : '';
      assertEq(uploadPath, '_site', 'YAML upload-pages-artifact path');
      const prepStep = parsed.steps.find((s) => /mkdir\s+-p\s+_site/.test(s.run || ''));
      assert(prepStep, 'YAML 준비 스텝(mkdir -p _site) 없음');
      const prepRun = String(prepStep.run || '');
      const yamlCpLine = prepRun.split(/\r?\n/).map((l) => l.trim()).find((l) => /^cp\s+-r\s/.test(l)) || '';
      assert(/cp\s+-r\s+[^\n]*_site\/?/.test(yamlCpLine), `YAML 준비 스텝에 cp -r ... _site 누락: ${prepRun}`);
      const yamlTokens = yamlCpLine.replace(/^cp\s+-r\s+/, '').replace(/\s+_site\/?$/, '').split(/\s+/).filter(Boolean);
      for (const req of ['index.html', 'css', 'js', 'assets', '.nojekyll']) assert(yamlTokens.includes(req), `YAML 스테이징에 ${req} 누락: ${yamlCpLine}`);
      for (const forbidden of ['qa', 'tests', 'README.md', 'ARCHITECTURE.md', '.github', '.', '*']) assert(!yamlTokens.includes(forbidden), `YAML 스테이징에 ${forbidden} 포함: ${yamlCpLine}`);
      return { yamlParsed: true, triggers: parsed.triggers, actions: parsed.uses, uploadPath, stagingFiles: yamlTokens, cpLine: yamlCpLine, note: '_site 스테이징으로 qa/, tests/ 등 비런타임 산출물이 Pages 아티팩트에서 제외됨(N-01 해소)' };
    }
    return { yamlParsed: false, actionUses, stagingFiles: stageFiles, cpLine, note: 'PyYAML 미설치로 구조·스테이징 토큰 검사만 수행' };
  });

  await test('DEPLOY-01', '/repo/?seed=70417 하위 경로 로드 — same-origin 전부 200, 콘솔 오류/경고 0, pageerror 0', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 650 });
    try {
      const { page, qa } = s;
      const info = await page.evaluate(() => ({
        href: location.href, path: location.pathname, seed: window.__worldflow.seed,
        loadingHidden: document.getElementById('map-loading').classList.contains('is-hidden'),
        fatalHidden: document.getElementById('fatal-error').hidden,
        modalHidden: document.getElementById('help-modal').hidden,
        year: window.__worldflow.sim.year,
      }));
      assertEq(info.path, REPO_PREFIX, '하위 경로');
      assertEq(info.seed, 70417, 'seed');
      assert(info.loadingHidden && info.fatalHidden && info.modalHidden, '로딩/치명오류/도움말 모달 초기 상태');
      const sameOrigin = qa.responses.filter((r) => r.url.startsWith(`http://127.0.0.1:${PORT}/`));
      const outsidePrefix = sameOrigin.filter((r) => !new URL(r.url).pathname.startsWith(REPO_PREFIX));
      assert(sameOrigin.length >= 10, `same-origin 요청 수가 너무 적음: ${sameOrigin.length}`);
      assert(outsidePrefix.length === 0, `하위 경로 밖 same-origin 요청: ${outsidePrefix.map((r) => r.url).join(', ')}`);
      assert(sameOrigin.every((r) => r.status === 200), `200이 아닌 same-origin 응답: ${sameOrigin.filter((r) => r.status !== 200).map((r) => `${r.status} ${r.url}`).join(', ')}`);
      assert(qa.badResponses.length === 0, `4xx/5xx 응답: ${JSON.stringify(qa.badResponses)}`);
      assertClean(qa, '초기 로드');
      assert(s.qa.readyMs > 0 && s.qa.readyMs < 10000, `초기 로드 시간 범위 이탈: ${s.qa.readyMs}ms`);
      metrics.initialLoad = { readyMs: s.qa.readyMs, dclMs: s.qa.dclMs, sameOriginRequests: sameOrigin.length };
      fs.writeFileSync(path.join(ART_DIR, 'deploy-network.json'), JSON.stringify({
        prefix: REPO_PREFIX, href: info.href,
        sameOrigin: sameOrigin.map((r) => ({ path: new URL(r.url).pathname + new URL(r.url).search, status: r.status })),
        external: qa.responses.filter((r) => !r.url.startsWith(`http://127.0.0.1:${PORT}/`)).map((r) => r.url),
        failed: qa.failed, bad: qa.badResponses, console: qa.console, pageerrors: qa.pageerrors,
      }, null, 2));
      return { readyMs: s.qa.readyMs, sameOriginRequests: sameOrigin.length, externalRequests: qa.responses.length - sameOrigin.length, all200: true };
    } finally { await s.close(); }
  });

  await test('DEPLOY-02', 'Google Fonts 차단/오프라인 — 레이아웃·자동재생·컨트롤 유지, JS 오류 0', async () => {
    const s = await openPage({ width: 1440, height: 900, blockFonts: true, pause: false, waitMs: 500 });
    try {
      const { page, qa } = s;
      const fontFails = qa.failed.filter((f) => EXTERNAL_FONT_RE.test(f.url));
      assert(fontFails.length > 0, 'Google Fonts 차단이 재현되지 않음(요청 없음)');
      const info = await page.evaluate(() => {
        const ids = ['#btn-new-world', '#btn-help', '#providence-gauge', '#btn-play', '#btn-zoom-in', '#flow-canvas'];
        const rects = {};
        for (const id of ids) { const r = document.querySelector(id).getBoundingClientRect(); rects[id] = { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) }; }
        return {
          loadingHidden: document.getElementById('map-loading').classList.contains('is-hidden'),
          doc: { sw: document.documentElement.scrollWidth, iw: innerWidth, sh: document.documentElement.scrollHeight, ih: innerHeight },
          bodyFont: getComputedStyle(document.body).fontFamily,
          loadedFaces: document.fonts ? document.fonts.size : 0,
          rects, year: window.__worldflow.sim.year, playing: window.__worldflow.state.playing,
          chartLabel: document.getElementById('flow-canvas').getAttribute('aria-label') || '',
        };
      });
      assert(info.loadingHidden, '로딩 오버레이 미해제');
      assert(info.doc.sw <= info.doc.iw + 1 && info.doc.sh <= info.doc.ih + 1, `가로/세로 문서 넘침: ${JSON.stringify(info.doc)}`);
      for (const [id, r] of Object.entries(info.rects)) {
        assert(r.w > 0 && r.h > 0 && r.left >= 0 && r.top >= 0 && r.right <= 1440 && r.bottom <= 900, `${id}가 뷰포트 밖/0크기: ${JSON.stringify(r)}`);
      }
      assert(info.playing === true, '자동 재생 아님');
      assert(info.chartLabel.includes('문명의 흐름'), '차트 aria-label 미갱신');
      // 자동 재생 확인
      const y1 = info.year;
      await page.waitForTimeout(1100);
      const y2 = await page.evaluate(() => window.__worldflow.sim.year);
      assert(y2 > y1, `오프라인 폰트 상태에서 연도가 진행되지 않음(${y1}→${y2})`);
      // 기능: 일시정지 클릭
      await page.click('#btn-play');
      await page.waitForTimeout(160);
      assertEq(await page.evaluate(() => window.__worldflow.state.playing), false, '일시정지 클릭');
      await page.mouse.move(720, 20);
      await shot(page, '18-desktop-offline-fonts.png');
      assertClean(qa, '오프라인 폰트');
      const preloadWarnings = qa.console.filter((m) => /preload/i.test(m.text));
      assert(preloadWarnings.length === 0, `폰트 차단 시 리소스 preload 경고/오류가 남음(L-05 회귀): ${JSON.stringify(preloadWarnings)}`);
      const idxHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
      const fontSheetTag = (idxHtml.match(/<link(?=[^>]*fonts\.googleapis\.com\/css2)[^>]*>/) || [''])[0];
      assert(/rel=["']stylesheet["']/.test(fontSheetTag) && /media=["']print["']/.test(fontSheetTag) && /onload=["']this\.media=['"]all['"]/.test(fontSheetTag), `폰트 로딩이 media=print/onload=all 패턴이 아님(L-05): ${fontSheetTag.slice(0, 180)}`);
      assert(!/<link[^>]+rel=["']preload["'][^>]*fonts\.(googleapis|gstatic)\.com/i.test(idxHtml), 'index.html에 폰트 preload 링크가 남아 있음(L-05)');
      return {
        abortedFontRequests: fontFails.length,
        networkOnlyConsoleErrors: qa.console.filter((m) => m.type === 'error').map((m) => m.text),
        browserWarnings: qa.console.filter((m) => m.type === 'warning').map((m) => m.text),
        preloadWarnings: preloadWarnings.length,
        fontLoading: 'media=print onload=all',
        jsErrors: qa.pageerrors.length,
        doc: info.doc, loadedFaces: info.loadedFaces, yearAdvanced: y2 - y1,
      };
    } finally { await s.close(); }
  });

  const WORLD_KEYS = ['classic', 'pangaea', 'archipelago', 'twin', 'fractured'];
  for (const [id, query, expect] of [
    ['SEED-01', '?seed=123', { mode: 'numeric', seed: 123, world: 'classic' }],
    ['SEED-02', '?seed=abc', { mode: 'hash', world: 'classic' }],
    ['SEED-03', '', { mode: 'random' }],
  ]) {
    await test(id, `시드 URL 처리 — ${query || '(파라미터 없음: 랜덤 시드+유형)'}`, async () => {
      const s = await openPage({ width: 1280, height: 720, query, pause: false, waitMs: 500, goto: false });
      try {
        const { page, qa } = s;
        const t0 = performance.now();
        await page.goto(appUrl(query), { waitUntil: 'domcontentloaded' });
        await waitReady(page);
        const readyMs = Math.round(performance.now() - t0);
        await page.evaluate(() => Promise.race([document.fonts?.ready || Promise.resolve(), new Promise((r) => setTimeout(r, 1500))]));
        await page.waitForTimeout(350);
        const info = await page.evaluate(() => {
          const wf = window.__worldflow;
          const u = new URL(location.href);
          return {
            href: location.href, pathname: u.pathname, urlSeed: u.searchParams.get('seed'),
            urlWorld: u.searchParams.get('world'), urlArchetype: u.searchParams.get('archetype'),
            seed: wf.seed, worldSeed: wf.sim.world.seed,
            worldArchetype: wf.worldArchetype, stateWorldArchetype: wf.state.worldArchetype,
            worldObjArchetype: wf.sim.world.archetype, worldObjName: wf.sim.world.archetypeName, worldObjDesc: wf.sim.world.archetypeDesc,
            year: wf.sim.year, history0: wf.sim.history[0]?.year,
            historyLen: wf.sim.history.length,
            playing: wf.state.playing, activeCivs: wf.sim.getActiveCivs().length,
            // 자동 재생 중 제103년 새 문명 탄생(시드별)이 있을 수 있으므로 현재 활성 수 대신
            // 시뮬레이션 생성 시점(year 0)의 초기 문명 수를 결정론적으로 센다.
            initialCivs: wf.sim.civs.filter((c) => c && c.bornYear === 0).length,
            totalCivs: wf.sim.civs.length,
            tileOwnerLen: wf.sim.tileOwner?.length || 0,
            chronDom: document.querySelectorAll('#chronicle-list .chron-item').length,
            overviewSeed: document.querySelector('[data-ov="seed"]')?.textContent || '',
            overviewWorldType: document.querySelector('[data-ov="worldType"]')?.textContent || '',
            overviewWorldTypeTitle: document.querySelector('[data-ov="worldType"]')?.getAttribute('title') || '',
            ovFootText: document.querySelector('#overview-view .ov-foot')?.innerText.replace(/\s+/g, ' ').trim() || '',
            chartLabel: document.getElementById('flow-canvas').getAttribute('aria-label') || '',
            loadingHidden: document.getElementById('map-loading').classList.contains('is-hidden'),
          };
        });
        assertEq(info.pathname, REPO_PREFIX, 'pathname');
        assertEq(info.loadingHidden, true, 'loading hidden');
        assertEq(info.playing, true, '자동 재생');
        assert(info.chronDom > 0, '연대기 항목');
        assertEq(info.initialCivs, snapshotAnalysis?.initialCivs ?? 6, '초기 문명 수(bornYear=0, 시간 독립)');
        assert(info.totalCivs >= info.initialCivs && info.activeCivs >= 1, `문명 상태 이상: total=${info.totalCivs}, active=${info.activeCivs}, initial=${info.initialCivs}`);
        assertEq(info.history0, 0, 'history[0].year');
        assert(info.year >= 100 && info.historyLen === info.year + 1, `웜 스타트/역사 길이 이상: year=${info.year}, historyLen=${info.historyLen}`);
        assertEq(info.tileOwnerLen, 168 * 104, '타일 소유 배열 길이');
        assert(info.chartLabel.includes('문명의 흐름'), '차트 초기화');
        assert(WORLD_KEYS.includes(info.worldArchetype) && WORLD_KEYS.includes(info.urlWorld), `유효하지 않은 세계 유형: state=${info.worldArchetype}, url=${info.urlWorld}`);
        assertEq(info.stateWorldArchetype, info.worldArchetype, 'state.worldArchetype = wf.worldArchetype');
        assertEq(info.worldObjArchetype, info.worldArchetype, 'sim.world.archetype = wf.worldArchetype');
        assertEq(info.urlArchetype, null, 'URL archetype 별칭 제거(정규화)');
        let expectedSeed;
        if (expect.mode === 'numeric') expectedSeed = expect.seed;
        else if (expect.mode === 'hash') {
          // 문자열 시드는 스냅샷의 hashSeed('abc')로 결정론적으로 계산한 값과 일치해야 한다.
          expectedSeed = Number.isInteger(snapshotAnalysis?.hashAbc) ? snapshotAnalysis.hashAbc : Number(info.seed);
          assert(Number.isInteger(expectedSeed) && expectedSeed > 0 && expectedSeed !== 70417, `해시 시드가 숫자로 변환되지 않음: ${info.urlSeed}`);
        } else {
          // 파라미터 없음: 랜덤 시드 + 랜덤 유형, 둘 다 URL에 기록된다(70417 고정 폐기).
          expectedSeed = Number(info.seed);
          assert(Number.isInteger(expectedSeed) && expectedSeed >= 0 && expectedSeed < 4294967296, `랜덤 시드가 정수가 아님: ${info.seed}`);
        }
        assertEq(info.seed, expectedSeed, 'state.seed');
        assertEq(info.worldSeed, expectedSeed, 'world.seed');
        assertEq(info.urlSeed, String(expectedSeed), 'URL ?seed=');
        assertEq(info.overviewSeed, String(expectedSeed), '총람 시드 표시');
        if (expect.world) {
          assertEq(info.worldArchetype, expect.world, 'world 유형');
          assertEq(info.urlWorld, expect.world, 'URL ?world=');
        } else {
          assert(WORLD_KEYS.includes(info.worldArchetype), `랜덤 유형이 유효하지 않음: ${info.worldArchetype}`);
          assertEq(info.overviewWorldType, info.worldObjName, '총람 유형 이름 = world.archetypeName');
          assertEq(info.overviewWorldTypeTitle, info.worldObjDesc, '총람 유형 title = world.archetypeDesc');
        }
        assertEq(info.overviewWorldType, snapshotAnalysis?.archetypes?.[info.worldArchetype]?.name ?? info.worldObjName, '총람 세계 유형 표시');
        assert(info.ovFootText.includes('세계 유형') && info.ovFootText.includes(info.overviewWorldType) && info.ovFootText.includes(`시드 ${expectedSeed}`) && info.ovFootText.includes('주소를 복사하면 같은 세계를 다시 볼 수 있습니다.'), `총람 하단 문구 이상: ${info.ovFootText}`);
        assertClean(qa, '시드 로드');
        return { query: query || '(none)', resultingUrl: info.href.replace(`http://127.0.0.1:${PORT}`, ''), seed: info.seed, world: info.worldArchetype, worldName: info.overviewWorldType, initialCivs: info.initialCivs, totalCivs: info.totalCivs, activeCivsObserved: info.activeCivs, yearObserved: info.year, readyMs };
      } finally { await s.close(); }
    });
  }
}

/* ── 2. 기능 E2E (데스크톱) ────────────────────────────────────────────── */

async function testDesktopFunctional() {
  section('2. 기능 E2E — 데스크톱 1440×900');

  await test('INIT-01', '최초 로드 — 로딩 종료, 모달 없음, 자동 재생, 초기 연도/문명/연대기/차트/총람', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: false, waitMs: 700 });
    try {
      const { page, qa } = s;
      const info = await page.evaluate(() => {
        const wf = window.__worldflow;
        const ld = document.getElementById('map-loading');
        const ldCs = getComputedStyle(ld);
        const cv = document.getElementById('world-canvas');
        const cr = cv.getBoundingClientRect();
        return {
          loading: { hiddenClass: ld.classList.contains('is-hidden'), opacity: ldCs.opacity, visibility: ldCs.visibility, pointerEvents: ldCs.pointerEvents },
          helpHidden: document.getElementById('help-modal').hidden, appInert: document.getElementById('app').inert,
          fatalHidden: document.getElementById('fatal-error').hidden,
          canvas: { w: cr.width, h: cr.height, bw: cv.width, bh: cv.height, terrainReady: wf.state.renderer.terrainReady(), camInitialized: wf.state.renderer.cam.initialized },
          year: wf.sim.year, yearText: document.getElementById('year-number').textContent,
          transportYear: document.getElementById('transport-year').textContent,
          eraName: document.getElementById('era-name').textContent,
          playStatus: document.getElementById('play-status-text').textContent,
          playing: wf.state.playing, speed: wf.state.speed,
          activeTool: wf.state.activeTool, selected: wf.state.selectedCivId,
          activeCivs: wf.sim.getActiveCivs().length, totalCivs: wf.sim.civs.length,
          chronTotalText: document.getElementById('chronicle-count').textContent,
          chronDom: document.querySelectorAll('#chronicle-list .chron-item').length,
          overview: { civs: document.querySelector('[data-ov="civs"]')?.textContent, pop: document.querySelector('[data-ov="pop"]')?.textContent, cities: document.querySelector('[data-ov="cities"]')?.textContent, seed: document.querySelector('[data-ov="seed"]')?.textContent, worldType: document.querySelector('[data-ov="worldType"]')?.textContent, worldTypeTitle: document.querySelector('[data-ov="worldType"]')?.getAttribute('title') || '', footText: document.querySelector('#overview-view .ov-foot')?.innerText.replace(/\s+/g, ' ').trim() || '', rankRows: document.querySelectorAll('#overview-view .rank-item').length },
          worldArchetype: wf.worldArchetype, urlWorld: new URL(location.href).searchParams.get('world'),
          btnNewWorld: { title: document.getElementById('btn-new-world')?.getAttribute('title') || '', aria: document.getElementById('btn-new-world')?.getAttribute('aria-label') || '' },
          tools: document.querySelectorAll('#tool-dock .tool-btn').length,
          toolNames: [...document.querySelectorAll('#tool-dock .tool-btn')].map((b) => b.querySelector('.tool-name')?.textContent),
          chart: { label: document.getElementById('flow-canvas').getAttribute('aria-label') || '', w: document.getElementById('flow-canvas').clientWidth, h: document.getElementById('flow-canvas').clientHeight, emptyHidden: document.getElementById('flow-empty').hidden, geomN: wf.state.chart._geom?.N || 0 },
          prov: wf.sim.providence, provText: document.getElementById('providence-current').textContent,
        };
      });
      assert(info.loading.hiddenClass === true && info.loading.opacity === '0' && info.loading.visibility === 'hidden' && info.loading.pointerEvents === 'none', `로딩 오버레이 미해제: ${JSON.stringify(info.loading)}`);
      assert(info.helpHidden === true && info.appInert === false && info.fatalHidden === true, '모달/치명오류 초기 상태');
      assert(info.canvas.w > 500 && info.canvas.h > 400 && info.canvas.terrainReady && info.canvas.camInitialized, `캔버스 초기화 실패: ${JSON.stringify(info.canvas)}`);
      assert(info.playing === true && info.playStatus === '관찰 중', '자동 재생 상태 아님');
      assert(info.activeCivs >= 5 && info.activeCivs <= 8 && info.totalCivs >= info.activeCivs, `초기 문명 수 이상: ${info.activeCivs}/${info.totalCivs}`);
      assert(info.chronDom > 0 && /총 \d+건/.test(info.chronTotalText), '연대기 초기화 실패');
      assert(info.overview.civs === String(info.activeCivs) && Number(String(info.overview.pop).replace(/[^0-9]/g, '')) > 0 && info.overview.seed === '70417' && info.overview.rankRows === info.activeCivs, `총람 초기화 이상: ${JSON.stringify(info.overview)}`);
      assertEq(info.worldArchetype, 'classic', '?seed=70417 → classic 유형');
      assertEq(info.urlWorld, 'classic', 'URL world=classic 정규화');
      assertEq(info.overview.worldType, '네 대륙의 세계', '총람 세계 유형 이름');
      assert(info.overview.worldTypeTitle.includes('대륙') && info.overview.worldTypeTitle.length > 10, `총람 세계 유형 설명(title) 누락: ${info.overview.worldTypeTitle}`);
      assert(info.overview.footText.includes('세계 유형 네 대륙의 세계') && info.overview.footText.includes('시드 70417') && info.overview.footText.includes('주소를 복사하면 같은 세계를 다시 볼 수 있습니다.'), `총람 하단 문구 이상: ${info.overview.footText}`);
      assert(info.btnNewWorld.title.includes('새 시드') && info.btnNewWorld.title.includes('새 세계 유형') && info.btnNewWorld.aria.includes('새 시드') && info.btnNewWorld.aria.includes('새 세계 유형'), `새 세계 버튼 title/aria-label 이상: ${JSON.stringify(info.btnNewWorld)}`);
      assertEq(info.tools, 5, '섭리 도구 수');
      assertEq(info.toolNames.join(','), '축복,계시,중재,재앙,씨앗', '도구 이름');
      assert(info.chart.label.includes('문명의 흐름') && info.chart.label.includes('생존 문명') && info.chart.w > 800 && info.chart.h > 100 && info.chart.emptyHidden && info.chart.geomN >= 100, `차트 초기화 이상: ${JSON.stringify(info.chart)}`);
      assertEq(info.yearText, String(info.year), '헤더 연도 = sim.year');
      // 자동 재생: 1.2초 후 연도 증가
      const y0 = info.year;
      await page.waitForTimeout(1200);
      const y1 = await page.evaluate(() => window.__worldflow.sim.year);
      assert(y1 > y0, `자동 재생 중 연도가 증가하지 않음 (${y0}→${y1})`);
      await page.waitForTimeout(250);
      await shot(page, '01-desktop-1440-main.png');
      assertClean(qa, 'INIT');
      metrics.initialLoad = { ...(metrics.initialLoad || {}), readyMs: s.qa.readyMs, dclMs: s.qa.dclMs };
      return { readyMs: s.qa.readyMs, yearAtCheck: info.year, yearAfter1_2s: y1, activeCivs: info.activeCivs, chronDom: info.chronDom, chartPoints: info.chart.geomN };
    } finally { await s.close(); }
  });

  await test('PLAY-01', '재생/일시정지 — #btn-play 클릭 및 Space 토글, 일시정지 중 연도 고정', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: false, waitMs: 500 });
    try {
      const { page, qa } = s;
      await page.waitForTimeout(200);
      const a = await page.evaluate(() => ({ year: window.__worldflow.sim.year, playing: window.__worldflow.state.playing }));
      await page.click('#btn-play');
      await page.waitForTimeout(180);
      const paused = await page.evaluate(() => ({
        playing: window.__worldflow.state.playing, aria: document.getElementById('btn-play').getAttribute('aria-label'),
        pressed: document.getElementById('btn-play').getAttribute('aria-pressed'), status: document.getElementById('play-status-text').textContent,
        year: window.__worldflow.sim.year, yearText: document.getElementById('year-number').textContent, yearDom: window.__worldflow.sim.year,
      }));
      assertEq(paused.playing, false, '일시정지 상태');
      assertEq(paused.aria, '재생', '일시정지 후 버튼 aria-label');
      assertEq(paused.pressed, 'false', 'aria-pressed');
      assertEq(paused.status, '일시정지', '상태 문구');
      await page.waitForTimeout(1000);
      const pausedLater = await page.evaluate(() => ({ year: window.__worldflow.sim.year, yearText: document.getElementById('year-number').textContent }));
      assertEq(pausedLater.year, paused.year, '일시정지 중 sim.year 고정');
      assertEq(pausedLater.yearText, String(paused.year), '일시정지 중 헤더 연도 고정');
      // 버튼에 포커스가 있는 상태에서 Space → 네이티브 클릭 1회로 재생 (이중 토글 없음)
      await page.keyboard.press('Space');
      await page.waitForTimeout(180);
      const resumed = await page.evaluate(() => ({ playing: window.__worldflow.state.playing, aria: document.getElementById('btn-play').getAttribute('aria-label'), year: window.__worldflow.sim.year, focus: document.activeElement.id }));
      assertEq(resumed.playing, true, '버튼 포커스 + Space 재생');
      assertEq(resumed.aria, '일시정지', '재생 후 aria-label');
      await page.waitForTimeout(1100);
      const resumedLater = await page.evaluate(() => window.__worldflow.sim.year);
      assert(resumedLater > resumed.year, `재생 후 연도 증가 없음 (${resumed.year}→${resumedLater})`);
      // 키보드로 캔버스에 포커스한 상태(스킵 링크/Tab)에서 Space 로 일시정지/재생
      await page.locator('#world-canvas').focus();
      await page.waitForTimeout(100);
      await page.keyboard.press('Space');
      await page.waitForTimeout(160);
      assertEq(await page.evaluate(() => window.__worldflow.state.playing), false, '캔버스 포커스 + Space 일시정지');
      const yPaused = await page.evaluate(() => window.__worldflow.sim.year);
      await page.waitForTimeout(650);
      assertEq(await page.evaluate(() => window.__worldflow.sim.year), yPaused, 'Space 일시정지 중 연도 고정');
      await page.keyboard.press('Space');
      await page.waitForTimeout(600);
      const yResumed = await page.evaluate(() => window.__worldflow.sim.year);
      assert(yResumed > yPaused, `Space 재생 후 연도 증가 없음 (${yPaused}→${yResumed})`);
      assertClean(qa, 'PLAY');
      return { yearStart: a.year, pausedYear: paused.year, resumedDelta: resumedLater - resumed.year, pausedAfterSpace: yPaused, resumedAfterSpace: yResumed };
    } finally { await s.close(); }
  });

  await test('KEY-SPACE-01', 'Space 일시정지 단축키 — 각 시나리오를 재생 중에서 시작, 버튼 포커스 후 지도 클릭+Space가 이전 버튼(속도/도움말/새 세계)을 재실행하지 않고 일시정지해야 함', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: false, waitMs: 600 });
    try {
      const { page, qa } = s;
      const snap = () => page.evaluate(() => {
        const wf = window.__worldflow;
        const ae = document.activeElement;
        return {
          focus: ae ? (ae.id || ae.className || ae.tagName) : '',
          playing: wf.state.playing, speed: wf.state.speed, seed: wf.seed, busy: wf.state.busy,
          helpHidden: document.getElementById('help-modal').hidden,
          modalOpen: !!wf.state.ui.state.modalOpen,
          loadingHidden: document.getElementById('map-loading').classList.contains('is-hidden'),
          toasts: document.querySelectorAll('.toast').length,
          year: wf.sim.year,
        };
      });
      // 각 시나리오를 "재생 중(playing=true)"에서 독립적으로 시작한다. (S1이 일시정지한 상태가 S2로 누적되지 않게)
      const ensurePlaying = async (label) => {
        if (!(await page.evaluate(() => window.__worldflow.state.playing))) {
          await page.click('#btn-play');
          await page.waitForTimeout(180);
        }
        await page.waitForFunction(() => window.__worldflow.state.playing === true && window.__worldflow.state.busy === false, null, { timeout: 2000 });
        assertEq(await page.evaluate(() => window.__worldflow.state.playing), true, `${label}: 재생 상태 리셋`);
      };
      const clickSea = async () => {
        const pt = await findTilePoint(page, 'sea');
        assert(pt, '바다 타일 없음');
        await page.mouse.click(pt.cx, pt.cy);
        await page.waitForTimeout(140);
        return pt;
      };
      const pressSpace = async () => { await page.keyboard.press('Space'); await page.waitForTimeout(280); };

      // 시나리오 1: 속도 4× 버튼 클릭 → 지도 클릭 → Space → 일시정지(속도 버튼 재실행 없음)
      await ensurePlaying('S1 시작');
      await page.evaluate(() => {
        window.__qaSpeed4Clicks = 0;
        const btn = document.querySelector('.speed-btn[data-speed="4"]');
        btn.addEventListener('click', () => { window.__qaSpeed4Clicks += 1; });
      });
      await page.click('.speed-btn[data-speed="4"]'); await page.waitForTimeout(120);
      await ensurePlaying('S1 속도 변경 후');
      await clickSea();
      const b1 = { ...(await snap()), speedClicks: await page.evaluate(() => window.__qaSpeed4Clicks) };
      assert(b1.playing === true && b1.speed === 4, `S1 전제(재생 중/4×) 이상: ${JSON.stringify(b1)}`);
      await pressSpace();
      const a1 = { ...(await snap()), speedClicks: await page.evaluate(() => window.__qaSpeed4Clicks) };
      metrics.spaceShortcut = { scenario1: { beforeSpace: b1, afterSpace: a1 } };

      // 시나리오 2: 도움말 열고 Esc로 닫기(포커스가 #btn-help로 복귀) → 지도 클릭 → Space → 도움말 재열림 없이 일시정지
      await ensurePlaying('S2 시작');
      await page.click('#btn-help'); await page.waitForTimeout(300);
      assertEq(await page.evaluate(() => document.getElementById('help-modal').hidden), false, 'S2 도움말 열림');
      await page.keyboard.press('Escape'); await page.waitForTimeout(340);
      const s2pre = await page.evaluate(() => ({ hidden: document.getElementById('help-modal').hidden, modalOpen: !!window.__worldflow.state.ui.state.modalOpen, focus: document.activeElement.id }));
      assert(s2pre.hidden === true && s2pre.modalOpen === false && s2pre.focus === 'btn-help', `S2 도움말 닫기/포커스 복귀 전제 이상: ${JSON.stringify(s2pre)}`);
      await ensurePlaying('S2 도움말 닫기 후');
      await clickSea();
      const b2 = await snap();
      assert(b2.playing === true && b2.helpHidden === true && b2.modalOpen === false, `S2 전제(재생 중/도움말 닫힘) 이상: ${JSON.stringify(b2)}`);
      await pressSpace();
      const a2 = await snap();
      await shot(page, '30-desktop-space-shortcut-fixed.png');
      if (a2.helpHidden === false) { await page.keyboard.press('Escape'); await page.waitForTimeout(340); }
      metrics.spaceShortcut.scenario2 = { beforeSpace: b2, afterSpace: a2, focusAfterClose: s2pre.focus };

      // 시나리오 3: 새 세계 클릭 → 로딩 완료 → 지도 클릭 → Space → 새 세계 재생성 없이 일시정지(시드/토스트 유지)
      const nb = await page.locator('#btn-new-world').boundingBox();
      const seedPrev = await page.evaluate(() => window.__worldflow.seed);
      await page.mouse.click(nb.x + nb.width / 2, nb.y + nb.height / 2);
      await page.waitForFunction((prev) => window.__worldflow.seed !== prev || window.__worldflow.state.busy, seedPrev, { timeout: 2500 }).catch(() => {});
      await waitReady(page); await page.waitForTimeout(420);
      const seedBefore = await page.evaluate(() => window.__worldflow.seed);
      assert(seedBefore !== seedPrev, `S3 새 세계 생성 실패: 시드 ${seedPrev} 유지`);
      assertEq(await page.evaluate(() => window.__worldflow.state.playing), true, 'S3 새 세계 자동 재생');
      await clickSea();
      const b3 = await snap();
      assert(b3.playing === true && b3.seed === seedBefore && b3.busy === false, `S3 전제(재생 중/새 세계) 이상: ${JSON.stringify(b3)}`);
      await pressSpace();
      let a3 = await snap();
      if (a3.busy) { await waitReady(page); await page.waitForTimeout(300); a3 = await snap(); }
      metrics.spaceShortcut.scenario3 = { beforeSpace: b3, afterSpace: a3, seedBefore, previousSeed: seedPrev };

      // 시나리오 4(대조군): 재생 중 캔버스에 키보드 포커스를 준 뒤 Space → 정상 일시정지
      await ensurePlaying('S4 시작');
      await page.locator('#world-canvas').focus();
      await page.waitForTimeout(80);
      const b4 = await snap();
      assert(b4.playing === true && b4.focus === 'world-canvas', `S4 전제(재생 중/캔버스 포커스) 이상: ${JSON.stringify(b4)}`);
      await pressSpace();
      const a4 = await snap();
      metrics.spaceShortcut.keyboardFocus = { beforeSpace: b4, afterSpace: a4 };
      metrics.spaceShortcut.keyboardFocusWorks = a4.playing === false;

      assertClean(qa, 'KEY-SPACE-01');
      assert(b1.playing === true && a1.playing === false && a1.speed === 4 && a1.speedClicks === b1.speedClicks,
        `시나리오 1(속도 버튼): 재생 중=${b1.playing}, Space 후 playing=${a1.playing}(기대 false), speed=${a1.speed}(기대 4), 속도 버튼 클릭 ${b1.speedClicks}→${a1.speedClicks}(재실행 없음 기대)`);
      assert(b2.playing === true && a2.playing === false && a2.helpHidden === true && a2.modalOpen === false,
        `시나리오 2(도움말): 재생 중=${b2.playing}, Space 후 playing=${a2.playing}(기대 false), helpHidden=${a2.helpHidden}(기대 true), modalOpen=${a2.modalOpen}(기대 false), focus=${a2.focus}`);
      assert(b3.playing === true && a3.playing === false && a3.seed === seedBefore && a3.busy === false && a3.toasts === b3.toasts && a3.loadingHidden === true,
        `시나리오 3(새 세계): 재생 중=${b3.playing}, Space 후 playing=${a3.playing}(기대 false), seed ${seedBefore}→${a3.seed}(유지 기대), busy=${a3.busy}(기대 false), 토스트 ${b3.toasts}→${a3.toasts}(유지 기대), loadingHidden=${a3.loadingHidden}`);
      assert(b4.playing === true && a4.playing === false,
        `시나리오 4(캔버스 키보드 대조군): 재생 중=${b4.playing}, focus=${b4.focus}, Space 후 playing=${a4.playing}(기대 false)`);
      return metrics.spaceShortcut;
    } finally { await s.close(); }
  });

  await test('SPEED-01', '속도 버튼 1×/2×/4×/8× — 실제 경과 연도 비율(≈2/4/8/16년/초)과 상태 표시', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: false, waitMs: 500 });
    try {
      const { page, qa } = s;
      const rates = {};
      const schedule = [[1, 3000], [2, 2500], [4, 2500], [8, 4000]];
      for (const [speed, ms] of schedule) {
        await page.click(`.speed-btn[data-speed="${speed}"]`);
        await page.waitForTimeout(90);
        const ui = await page.evaluate(() => ({
          speed: window.__worldflow.state.speed,
          pressed: [...document.querySelectorAll('.speed-btn')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.speed),
          label: document.getElementById('transport-speed-label').textContent,
        }));
        assertEq(ui.speed, speed, `speed state @${speed}×`);
        assertEq(ui.pressed.join(','), String(speed), `aria-pressed @${speed}×`);
        assertEq(ui.label, `${speed}배속 · 초당 ${speed * 2}년`, `transport-speed-label @${speed}×`);
        const m = await page.evaluate(async (dur) => {
          const wf = window.__worldflow;
          const y0 = wf.sim.year;
          const t0 = performance.now();
          await new Promise((r) => setTimeout(r, dur));
          return { years: wf.sim.year - y0, seconds: (performance.now() - t0) / 1000 };
        }, ms);
        rates[speed] = +(m.years / m.seconds).toFixed(2);
      }
      const nominal = { 1: 2, 2: 4, 4: 8, 8: 16 };
      for (const sp of [1, 2, 4, 8]) {
        assert(rates[sp] >= nominal[sp] * 0.76 && rates[sp] <= nominal[sp] * 1.2, `${sp}× 실측 ${rates[sp]}년/초 (기대 ≈${nominal[sp]}, 허용 ${nominal[sp] * 0.76}~${nominal[sp] * 1.2})`);
      }
      assert(rates[2] > rates[1] * 1.55 && rates[4] > rates[2] * 1.55 && rates[8] > rates[4] * 1.45, `속도 단조 증가/배율 이상: ${JSON.stringify(rates)}`);
      assert(rates[8] / rates[1] >= 5.5, `8×/1× 비율이 너무 낮음: ${(rates[8] / rates[1]).toFixed(2)} (기대 ≈8, 헤드리스 감쇠 허용)`);
      assertClean(qa, 'SPEED');
      metrics.speeds = { rates, nominal, note: '헤드리스 소프트웨어 래스터(~18fps)에서 8×는 MAX_ACCUM 캡으로 명목 16년/초보다 약 10% 낮게 측정됨' };
      return metrics.speeds;
    } finally { await s.close(); }
  });

  await test('SPEED-02', '속도 키 1–4 — 1×/2×/4×/8× 전환 및 상태 동기화', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const seq = [];
      for (const [key, speed] of [['2', 2], ['3', 4], ['4', 8], ['1', 1]]) {
        await page.locator('#world-canvas').focus();
        await page.keyboard.press(key);
        await page.waitForTimeout(90);
        const st = await page.evaluate(() => ({
          speed: window.__worldflow.state.speed,
          pressed: [...document.querySelectorAll('.speed-btn')].find((b) => b.getAttribute('aria-pressed') === 'true')?.dataset.speed,
          label: document.getElementById('transport-speed-label').textContent,
        }));
        assertEq(st.speed, speed, `키 ${key} → speed`);
        assertEq(st.pressed, String(speed), `키 ${key} → aria-pressed`);
        assertEq(st.label, `${speed}배속 · 초당 ${speed * 2}년`, `키 ${key} → 라벨`);
        seq.push({ key, speed });
      }
      assertClean(qa, 'SPEED-02');
      return { seq };
    } finally { await s.close(); }
  });

  await test('MAP-01', '지도 카메라 — 휠 줌·드래그 팬·+/- 버튼/키·F 전체보기·fit 클램프', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const cam0 = await currentCam(page);
      assertClose(cam0.z, cam0.fit, 1e-6, '초기 줌=fit');
      assertEq(cam0.label, '100%', '초기 zoom-level');
      const cbox = await page.locator('#world-canvas').boundingBox();
      // fit 상태에서 드래그: 팬 불가(클램프) & 선택 없음
      await page.mouse.move(cbox.x + 300, cbox.y + 300);
      await page.mouse.down();
      await page.mouse.move(cbox.x + 420, cbox.y + 360, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(200);
      const camFitDrag = await currentCam(page);
      assertClose(camFitDrag.x, cam0.x, 0.01, 'fit 드래그 x 고정');
      assertClose(camFitDrag.y, cam0.y, 0.01, 'fit 드래그 y 고정');
      assertEq(camFitDrag.selected, null, '드래그 후 선택 없음');
      // 휠 줌 인 (커서 중심)
      await page.mouse.move(cbox.x + cbox.width * 0.5, cbox.y + cbox.height * 0.5);
      await page.mouse.wheel(0, -400);
      await page.waitForTimeout(260);
      const camWheel = await currentCam(page);
      assert(camWheel.z > cam0.fit * 1.5, `휠 줌 인 미동작: ${camWheel.z} vs fit ${cam0.fit}`);
      assertEq(camWheel.label, `${Math.round((camWheel.z / cam0.fit) * 100)}%`, '휠 줌 라벨');
      // 줌 상태에서 드래그 팬
      await page.mouse.move(cbox.x + 320, cbox.y + 320);
      await page.mouse.down();
      await page.mouse.move(cbox.x + 200, cbox.y + 260, { steps: 10 });
      await page.mouse.up();
      await page.waitForTimeout(350);
      const camPan = await currentCam(page);
      assert(Math.hypot(camPan.x - camWheel.x, camPan.y - camWheel.y) > 5, `드래그 팬 미동작: ${JSON.stringify(camWheel)} → ${JSON.stringify(camPan)}`);
      assertEq(camPan.selected, null, '드래그(팬) 후 문명 선택 없음');
      // 휠 줌 아웃 → fit 클램프
      await page.mouse.wheel(0, 5000);
      await page.waitForTimeout(260);
      const camOut = await currentCam(page);
      assertClose(camOut.z, cam0.fit, 1e-4, '휠 줌 아웃 fit 클램프');
      assertClose(camOut.x, 84, 0.01, 'fit 복귀 x'); assertClose(camOut.y, 52, 0.01, 'fit 복귀 y');
      assertEq(camOut.label, '100%', '줌 아웃 라벨');
      // 키보드 + / - / F
      await page.locator('#world-canvas').focus();
      await page.keyboard.press('+'); await page.waitForTimeout(320);
      const k1 = await currentCam(page);
      assertClose(k1.z / cam0.fit, 1.25, 0.03, '+ 키 1회 줌');
      await page.keyboard.press('+'); await page.waitForTimeout(320);
      const k2 = await currentCam(page);
      assertClose(k2.z / cam0.fit, 1.5625, 0.05, '+ 키 2회 줌');
      await page.keyboard.press('-'); await page.waitForTimeout(320);
      const k3 = await currentCam(page);
      assertClose(k3.z / cam0.fit, 1.25, 0.03, '- 키 줌');
      await page.keyboard.press('f'); await page.waitForTimeout(200);
      const k4 = await currentCam(page);
      assertClose(k4.z, cam0.fit, 1e-6, 'F 전체보기 줌'); assertClose(k4.x, 84, 0.01, 'F x'); assertEq(k4.label, '100%', 'F 라벨');
      // 버튼 + / - / 전체보기
      await page.click('#btn-zoom-in'); await page.waitForTimeout(340);
      const b1 = await currentCam(page);
      assertClose(b1.z / cam0.fit, 1.25, 0.03, '+ 버튼 줌');
      await page.click('#btn-zoom-out'); await page.waitForTimeout(340);
      await page.click('#btn-zoom-out'); await page.waitForTimeout(340);
      const b2 = await currentCam(page);
      assertClose(b2.z, cam0.fit, 1e-4, '- 버튼 fit 클램프');
      await page.click('#btn-zoom-in'); await page.waitForTimeout(340);
      await page.click('#btn-reset-view'); await page.waitForTimeout(180);
      const b3 = await currentCam(page);
      assertClose(b3.z, cam0.fit, 1e-6, '전체보기 버튼 리셋');
      assertClean(qa, 'MAP-01');
      return { fit: +cam0.fit.toFixed(3), wheelRel: +(camWheel.z / cam0.fit).toFixed(2), panDeltaTiles: +Math.hypot(camPan.x - camWheel.x, camPan.y - camWheel.y).toFixed(2), keyPlusRel: +(k1.z / cam0.fit).toFixed(2) };
    } finally { await s.close(); }
  });

  await test('MAP-02', '라벨 토글 — L 키/버튼, aria-pressed·캔버스 렌더 변화', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      await page.mouse.move(720, 20); await page.waitForTimeout(120);
      const shotOn = await page.locator('#world-canvas').screenshot();
      await page.locator('#world-canvas').focus();
      await page.keyboard.press('l'); await page.waitForTimeout(220);
      let st = await page.evaluate(() => ({ on: window.__worldflow.state.labelsOn, r: window.__worldflow.state.renderer.showLabels, pressed: document.getElementById('btn-labels').getAttribute('aria-pressed'), icon: document.querySelector('#btn-labels use')?.getAttribute('href') }));
      assert(st.on === false && st.r === false && st.pressed === 'false' && st.icon === '#i-eye-off', `L 키 라벨 끄기 실패: ${JSON.stringify(st)}`);
      const shotOff = await page.locator('#world-canvas').screenshot();
      assert(!shotOn.equals(shotOff), '라벨 끄기 후 캔버스 픽셀 변화 없음');
      await shot(page, '19-desktop-labels-off.png');
      await page.click('#btn-labels'); await page.waitForTimeout(220);
      st = await page.evaluate(() => ({ on: window.__worldflow.state.labelsOn, r: window.__worldflow.state.renderer.showLabels, pressed: document.getElementById('btn-labels').getAttribute('aria-pressed'), icon: document.querySelector('#btn-labels use')?.getAttribute('href'), sr: document.getElementById('sr-announcer').textContent }));
      assert(st.on === true && st.r === true && st.pressed === 'true' && st.icon === '#i-tag', `라벨 버튼 켜기 실패: ${JSON.stringify(st)}`);
      assertClean(qa, 'MAP-02');
      return { offScreenshotBytes: shotOff.length, onScreenshotBytes: shotOn.length, announcer: st.sr };
    } finally { await s.close(); }
  });

  await test('SEL-01', '지도 클릭 — 문명 영토 선택, 같은 문명 재클릭 해제, 다른 문명 전환, 바다 클릭 해제', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
    try {
      const { page, qa } = s;
      await page.mouse.move(720, 20);
      const p0 = await clickTile(page, 'civ', { civId: 0 });
      await page.waitForTimeout(380);
      let st = await page.evaluate(() => ({
        sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent,
        civHidden: document.getElementById('civ-view').hidden, ovHidden: document.getElementById('overview-view').hidden,
        name: document.querySelector('#civ-view .civ-name')?.textContent || '', status: document.querySelector('#civ-view .civ-status-badge')?.textContent || '',
        rSel: window.__worldflow.state.renderer.selectedCiv, legendSelected: document.querySelectorAll('#flow-legend .legend-chip.is-selected').length,
        expectedName: window.__worldflow.sim.getCiv(0)?.name || '',
      }));
      assertEq(st.sel, 0, 'civ 0 선택'); assertEq(st.title, '문명 관찰', '패널 제목'); assert(st.civHidden === false && st.ovHidden === true, '문명 카드 표시'); assertEq(st.name, st.expectedName, '문명 카드 이름 = sim 문명명'); assertEq(st.status, '생존', '상태 배지'); assertEq(st.rSel, 0, '렌더러 선택'); assert(st.legendSelected >= 1, '차트 범례 선택 강조');
      await page.mouse.move(720, 20); await page.waitForTimeout(100);
      await shot(page, '04-desktop-civ-selected.png');
      // 같은 문명 영토 재클릭 → 선택 해제
      await clickTile(page, 'civ', { civId: 0 }); await page.waitForTimeout(380);
      st = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, civHidden: document.getElementById('civ-view').hidden, ovHidden: document.getElementById('overview-view').hidden, rSel: window.__worldflow.state.renderer.selectedCiv }));
      assert(st.sel === null && st.title === '세계 총람' && st.civHidden === true && st.ovHidden === false && st.rSel === null, `재클릭 해제 실패: ${JSON.stringify(st)}`);
      // 다른 문명으로 전환 (civ1 → civ2)
      await clickTile(page, 'civ', { civId: 1 }); await page.waitForTimeout(300);
      await clickTile(page, 'civ', { civId: 2 }); await page.waitForTimeout(380);
      st = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, name: document.querySelector('#civ-view .civ-name')?.textContent || '', title: document.getElementById('overview-title').textContent, expectedName: window.__worldflow.sim.getCiv(2)?.name || '' }));
      assert(st.sel === 2 && st.name === st.expectedName && st.title === '문명 관찰', `문명 전환 실패: ${JSON.stringify(st)}`);
      // 바다 클릭 → 선택 해제
      await clickTile(page, 'sea'); await page.waitForTimeout(380);
      st = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, ovHidden: document.getElementById('overview-view').hidden }));
      assert(st.sel === null && st.title === '세계 총람' && st.ovHidden === false, `바다 클릭 해제 실패: ${JSON.stringify(st)}`);
      assertClean(qa, 'SEL-01');
      return { clickedTiles: { civ0: [p0.x, p0.y] } };
    } finally { await s.close(); }
  });

  await test('SEL-02', '총람 순위 클릭 → 문명 선택·수도 포커스, 카드의 수도/도시/총람 버튼', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
    try {
      const { page, qa } = s;
      const first = await page.locator('#overview-view .rank-btn').first().evaluate((el) => ({ id: Number(el.dataset.civId), label: el.getAttribute('aria-label') }));
      const geo = await page.evaluate(() => { const r = window.__worldflow.state.renderer; return { fit: r.fitZoom, W: r.W, H: r.H, vw: r.viewW, vh: r.viewH }; });
      await page.locator('#overview-view .rank-btn').first().click();
      await page.waitForTimeout(950);
      const cam1 = await currentCam(page);
      const civ1 = await page.evaluate((id) => { const c = window.__worldflow.sim.getCiv(id); return { capX: c.capitalX, capY: c.capitalY, name: c.name }; }, first.id);
      const exp1 = clampCenter(civ1.capX + 0.5, civ1.capY + 0.5, geo.fit * 1.35, { ...geo, viewW: geo.vw, viewH: geo.vh });
      assertEq(cam1.selected, first.id, '순위 클릭 선택');
      assertClose(cam1.z / geo.fit, 1.35, 0.03, '순위 클릭 포커스 줌(1.35×)');
      assertClose(cam1.x, exp1.x, 0.6, '순위 클릭 카메라 x(수도)'); assertClose(cam1.y, exp1.y, 0.6, '순위 클릭 카메라 y(수도)');
      let st = await page.evaluate(() => ({ title: document.getElementById('overview-title').textContent, hidden: document.getElementById('civ-view').hidden, name: document.querySelector('#civ-view .civ-name')?.textContent || '' }));
      assert(st.title === '문명 관찰' && st.hidden === false && st.name === civ1.name, `문명 카드 열림 실패: ${JSON.stringify(st)}`);
      // 카드: 수도로 시선 이동
      await page.click('#civ-view [data-action="focus-capital"]'); await page.waitForTimeout(950);
      const cam2 = await currentCam(page);
      const exp2 = clampCenter(civ1.capX + 0.5, civ1.capY + 0.5, geo.fit * 1.45, { ...geo, viewW: geo.vw, viewH: geo.vh });
      assertClose(cam2.z / geo.fit, 1.45, 0.03, '수도 버튼 줌(1.45×)');
      assertClose(cam2.x, exp2.x, 0.6, '수도 버튼 x'); assertClose(cam2.y, exp2.y, 0.6, '수도 버튼 y');
      // 카드: 첫 도시 행 클릭 → 그 도시로 포커스 (1.6×)
      const city = await page.locator('#civ-view .city-row').first().evaluate((el) => ({ x: Number(el.dataset.focusX), y: Number(el.dataset.focusY), name: el.querySelector('.city-name')?.textContent || '' }));
      await page.locator('#civ-view .city-row').first().click(); await page.waitForTimeout(950);
      const cam3 = await currentCam(page);
      const exp3 = clampCenter(city.x + 0.5, city.y + 0.5, geo.fit * 1.6, { ...geo, viewW: geo.vw, viewH: geo.vh });
      assertClose(cam3.z / geo.fit, 1.6, 0.04, '도시 행 포커스 줌(1.6×)');
      assertClose(cam3.x, exp3.x, 0.6, '도시 행 포커스 x'); assertClose(cam3.y, exp3.y, 0.6, '도시 행 포커스 y');
      assertEq(cam3.selected, first.id, '도시 포커스 후 선택 유지');
      // 총람으로
      await page.click('#civ-view .civ-actions [data-action="deselect"]'); await page.waitForTimeout(300);
      st = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, civHidden: document.getElementById('civ-view').hidden, ovHidden: document.getElementById('overview-view').hidden }));
      assert(st.sel === null && st.title === '세계 총람' && st.civHidden === true && st.ovHidden === false, `총람 복귀 실패: ${JSON.stringify(st)}`);
      assertClean(qa, 'SEL-02');
      return { rankCiv: first.id, rankLabel: first.label, focusZoom: +(cam1.z / geo.fit).toFixed(2), cityFocus: city.name };
    } finally { await s.close(); }
  });

  await test('SEL-03', '연대기 사건 클릭 → 지도 포커스(1.55×) + 관련 문명 선택 + 활성 표시', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 650 });
    try {
      const { page, qa } = s;
      const btn = page.locator('#chronicle-list .chron-btn').filter({ has: page.locator('.chron-civ') }).first();
      const evId = await btn.evaluate((el) => el.dataset.eventId);
      await btn.scrollIntoViewIfNeeded();
      await btn.click();
      await page.waitForTimeout(950);
      const ev = await page.evaluate((id) => {
        const wf = window.__worldflow; const sim = wf.sim; const e = sim.events.find((x) => String(x.id) === String(id));
        if (!e) return null;
        let x = Number.isFinite(Number(e.x)) ? Number(e.x) : null;
        let y = Number.isFinite(Number(e.y)) ? Number(e.y) : null;
        if ((x == null || y == null) && e.cityId != null) { const c = sim.getCity(e.cityId); if (c) { x = c.x; y = c.y; } }
        const r = wf.state.renderer;
        return { id: e.id, type: e.type, title: e.title, civId: e.civId, x, y, cam: { x: r.cam.x, y: r.cam.y, z: r.cam.zoom, fit: r.fitZoom, W: r.W, H: r.H, vw: r.viewW, vh: r.viewH }, sel: wf.state.selectedCivId, titleView: document.getElementById('overview-title').textContent, activeId: document.querySelector('#chronicle-list .chron-item.is-active')?.dataset.eventId || '', activeCount: document.querySelectorAll('#chronicle-list .chron-item.is-active').length };
      }, evId);
      assert(ev, '연대기 사건을 sim.events에서 찾지 못함');
      assert(ev.civId != null, '선택한 연대기 사건에 civId 없음');
      assertEq(ev.sel, ev.civId, '연대기 클릭 → 관련 문명 선택');
      assertEq(ev.titleView, '문명 관찰', '문명 카드 열림');
      assertEq(ev.activeCount, 1, '활성 연대기 항목 수');
      assert(String(ev.activeId) === String(evId), '활성 항목 event id');
      assert(ev.x != null && ev.y != null, '사건 좌표 없음');
      assertClose(ev.cam.z / ev.cam.fit, 1.55, 0.03, '연대기 포커스 줌(1.55×)');
      const exp = clampCenter(ev.x + 0.5, ev.y + 0.5, ev.cam.z, { W: ev.cam.W, H: ev.cam.H, viewW: ev.cam.vw, viewH: ev.cam.vh });
      assertClose(ev.cam.x, exp.x, 0.7, '연대기 포커스 카메라 x');
      assertClose(ev.cam.y, exp.y, 0.7, '연대기 포커스 카메라 y');
      await page.mouse.move(720, 20); await page.waitForTimeout(100);
      await shot(page, '22-desktop-chronicle-focus.png');
      assertClean(qa, 'SEL-03');
      return { eventId: ev.id, type: ev.type, title: ev.title, civId: ev.civId, zoomRel: +(ev.cam.z / ev.cam.fit).toFixed(2) };
    } finally { await s.close(); }
  });

  await test('CHRON-01', '연대기 필터 칩 — 분류 필터, 빈 상태, 전체 복귀, aria-pressed', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 650 });
    try {
      const { page, qa } = s;
      const read = () => page.evaluate(() => ({
        active: document.querySelector('#chronicle-filters .chip.is-active')?.dataset.filter,
        pressed: [...document.querySelectorAll('#chronicle-filters .chip')].filter((c) => c.getAttribute('aria-pressed') === 'true').map((c) => c.dataset.filter),
        items: document.querySelectorAll('#chronicle-list .chron-item').length,
        tags: [...document.querySelectorAll('#chronicle-list .chron-tag')].map((e) => e.textContent),
        emptyHidden: document.getElementById('chronicle-empty').hidden,
        emptyText: document.getElementById('chronicle-empty-text').textContent,
        showingHidden: document.getElementById('chronicle-showing').hidden,
        showingText: document.getElementById('chronicle-showing').textContent,
        topYear: document.querySelector('#chronicle-list .chron-year')?.textContent || '',
      }));
      const initial = await read();
      assert(initial.items > 5 && initial.showingHidden === true, '초기 전체 목록');
      // 전쟁 — 초기(100년)에는 전쟁 0건이므로 빈 상태 확인
      await page.click('#chronicle-filters .chip[data-filter="war"]'); await page.waitForTimeout(150);
      const war = await read();
      assertEq(war.active, 'war', '전쟁 필터 active'); assertEq(war.pressed.join(','), 'war', '전쟁 필터 aria-pressed');
      assertEq(war.items, 0, '초기 전쟁 항목 수'); assertEq(war.emptyHidden, false, '빈 상태 표시'); assert(war.emptyText.includes('전쟁'), `빈 상태 문구: ${war.emptyText}`);
      assertEq(war.showingHidden, false, 'showing 표시'); assert(war.showingText.includes('전쟁') && war.showingText.includes('0건'), `showing 문구: ${war.showingText}`);
      // 재앙 — 재앙 항목만
      await page.click('#chronicle-filters .chip[data-filter="disaster"]'); await page.waitForTimeout(150);
      const dis = await read();
      assert(dis.items > 0, '재앙 필터 항목 없음'); assert(dis.tags.every((t) => t === '재앙'), `재앙 필터에 다른 태그: ${[...new Set(dis.tags)]}`);
      assertEq(dis.emptyHidden, true, '재앙 빈 상태 숨김');
      // 번영 — 발견/도시/번영/탄생만
      await page.click('#chronicle-filters .chip[data-filter="golden"]'); await page.waitForTimeout(150);
      const gol = await read();
      const allowed = new Set(['발견', '도시', '번영', '탄생']);
      assert(gol.items > 0 && gol.tags.every((t) => allowed.has(t)), `번영 필터 태그 이상: ${[...new Set(gol.tags)]}`);
      // 전체 복귀
      await page.click('#chronicle-filters .chip[data-filter="all"]'); await page.waitForTimeout(150);
      const all = await read();
      // 필터 재구축(_rebuildChronicle)은 최신 INITIAL_CHRONICLE(70)건만 렌더한다. 초기 로드 후 자동 재생 중
      // 새 사건(도로/건물 완공 등)이 addEvents 로 앞에 추가되어 70건을 넘을 수 있으므로 복원 수는 70건 상한과 일치해야 한다.
      assertEq(all.active, 'all', '전체 복귀'); assertEq(all.items, Math.min(initial.items, 70), '전체 복귀 항목 수(최신 70건 상한)'); assertEq(all.showingHidden, true, 'showing 숨김'); assertEq(all.emptyHidden, true, '빈 상태 숨김');
      assert(all.tags.length === all.items && all.topYear.length > 0, `전체 복귀 목록 렌더 이상: items=${all.items}, tags=${all.tags.length}`);
      assertClean(qa, 'CHRON-01');
      return { initialItems: initial.items, warEmptyText: war.emptyText, disasterItems: dis.items, goldenItems: gol.items };
    } finally { await s.close(); }
  });

  /* ── 섭리 5종 + 취소/부족 ─────────────────────────────────────────── */

  await test('TOOL-01', '축복 — 도구 클릭→지도 클릭: 섭리 -18, 안정 +6·30년 지속, 토스트, 이벤트 +1, 이펙트', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
    try {
      const { page, qa } = s;
      await page.click('.tool-btn[data-tool="bless"]');
      // 힌트 배너 표시로 dock-hint가 opacity/visibility 트랜지션(0.25s)으로 사라질 때까지 대기 (헤드리스 프레임 지연 허용)
      await page.waitForFunction(() => {
        const el = document.getElementById('dock-hint');
        return document.getElementById('map-stage').classList.contains('has-tool') && el && getComputedStyle(el).visibility === 'hidden';
      }, null, { timeout: 1800 });
      let st = await page.evaluate(() => ({
        tool: window.__worldflow.state.activeTool, pressed: document.querySelector('.tool-btn[data-tool="bless"]').getAttribute('aria-pressed'),
        bannerHidden: document.getElementById('tool-banner').hidden, bannerTitle: document.getElementById('tool-banner-title').textContent,
        bannerHint: document.getElementById('tool-banner-hint').textContent, hasTool: document.getElementById('map-stage').classList.contains('has-tool'),
        cursor: window.__worldflow.state.renderer.canvas.style.cursor, dockHintVis: getComputedStyle(document.getElementById('dock-hint')).visibility,
      }));
      assert(st.tool === 'bless' && st.pressed === 'true' && st.bannerHidden === false && st.bannerTitle === '축복' && st.hasTool && st.cursor === 'crosshair' && st.dockHintVis === 'hidden', `도구 활성화 UI 이상: ${JSON.stringify(st)}`);
      // 활성 도구 호버: 바다(무효) → 사유, 영토(유효) → 가능 안내
      const sea = await findTilePoint(page, 'sea');
      await page.mouse.move(sea.cx, sea.cy); await page.waitForTimeout(230);
      let tip = await page.evaluate(() => ({ hidden: document.getElementById('map-tooltip').hidden, validClass: document.querySelector('#map-tooltip .tt-valid')?.className || '', text: document.querySelector('#map-tooltip .tt-valid')?.innerText || '' }));
      assert(tip.hidden === false && tip.validClass.includes('is-bad') && tip.text.includes('문명의 영토'), `무효 타일 호버 안내 이상: ${JSON.stringify(tip)}`);
      const pt = await findTilePoint(page, 'civ', { civId: 1 });
      assert(pt, '축복 대상 타일을 찾지 못함');
      await page.mouse.move(pt.cx, pt.cy); await page.waitForTimeout(230);
      tip = await page.evaluate(() => ({ hidden: document.getElementById('map-tooltip').hidden, validClass: document.querySelector('#map-tooltip .tt-valid')?.className || '', text: document.querySelector('#map-tooltip .tt-valid')?.innerText || '' }));
      assert(tip.hidden === false && tip.validClass.includes('is-ok') && tip.text.includes('축복'), `유효 타일 호버 안내 이상: ${JSON.stringify(tip)}`);
      await shot(page, '05-desktop-tool-active.png');
      const pre = await page.evaluate(() => { const sim = window.__worldflow.sim; const c = sim.getCiv(1); return { prov: sim.providence, stab: c.stability, blessUntil: c._blessUntil, year: sim.year, events: sim.events.length, version: sim.version }; });
      await page.mouse.click(pt.cx, pt.cy);
      await page.waitForTimeout(110);
      const early = await page.evaluate(() => ({ kinds: window.__worldflow.state.renderer.effects.map((e) => e.kind), particles: window.__worldflow.state.renderer.particles.length }));
      assert(early.kinds.includes('bless'), `축복 이펙트 미생성: ${JSON.stringify(early)}`);
      assert(early.particles > 0, '축복 파티클 0');
      await page.waitForTimeout(450);
      await page.mouse.move(720, 20);
      await shot(page, '23-desktop-bless-effect.png');
      const post = await page.evaluate(() => { const wf = window.__worldflow; const sim = wf.sim; const c = sim.getCiv(1); return { prov: sim.providence, stab: c.stability, blessUntil: c._blessUntil, year: sim.year, events: sim.events.length, version: sim.version, last: sim.events.at(-1), civName: c.name, tool: wf.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden, pressed: document.querySelector('.tool-btn[data-tool="bless"]').getAttribute('aria-pressed'), cursor: wf.state.renderer.canvas.style.cursor }; });
      assertClose(post.prov, pre.prov - 18, 1e-6, '섭리 차감(-18)');
      assertClose(post.stab, Math.min(100, pre.stab + 6), 0.01, '안정 +6(클램프)');
      assert(post.blessUntil >= post.year + 30 && post.blessUntil >= pre.blessUntil + 30, `축복 지속(_blessUntil) 이상: ${pre.blessUntil} → ${post.blessUntil} (year ${post.year})`);
      assertEq(post.events, pre.events + 1, '이벤트 +1'); assertEq(post.last.type, 'intervene', '이벤트 type'); assert(post.last.civId === 1 && post.last.title.includes('축복'), '축복 이벤트 내용');
      assert(post.tool === null && post.bannerHidden === true && post.pressed === 'false' && post.cursor === 'grab', `성공 후 도구 해제 UI 이상: ${JSON.stringify(post)}`);
      const toasts = await toastsInfo(page);
      const lastToast = toasts.at(-1);
      assert(lastToast && lastToast.kind === 'success' && lastToast.role === 'status' && lastToast.msg.includes(post.civName) && lastToast.msg.includes('30년'), `축복 토스트 이상: ${JSON.stringify(lastToast)}`);
      assertClean(qa, 'TOOL-01');
      return { preStab: +pre.stab.toFixed(2), postStab: +post.stab.toFixed(2), blessUntil: post.blessUntil, providence: { before: +pre.prov.toFixed(2), after: +post.prov.toFixed(2) }, earlyEffects: early, toast: lastToast };
    } finally { await s.close(); }
  });

  await test('TOOL-02', '계시 — 기술/문화/안정 상승·20년 황금기, 섭리 -30, 도구 해제·토스트', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
    try {
      const { page, qa } = s;
      const pre = await page.evaluate(() => { const sim = window.__worldflow.sim; const c = sim.getCiv(2); return { prov: sim.providence, tech: c.tech, culture: c.culture, stab: c.stability, golden: c.goldenAgeUntil, era: c.era, year: sim.year, events: sim.events.length, civName: c.name }; });
      await page.click('.tool-btn[data-tool="reveal"]'); await page.waitForTimeout(140);
      const pt = await clickTile(page, 'civ', { civId: 2 });
      await page.waitForTimeout(300);
      const post = await page.evaluate(() => { const wf = window.__worldflow; const sim = wf.sim; const c = sim.getCiv(2); return { prov: sim.providence, tech: c.tech, culture: c.culture, stab: c.stability, golden: c.goldenAgeUntil, era: c.era, year: sim.year, events: sim.events.length, lastTypes: sim.events.slice(-3).map((e) => [e.type, e.title]), tool: wf.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden, pressed: document.querySelector('.tool-btn[data-tool="reveal"]').getAttribute('aria-pressed'), fx: wf.state.renderer.effects.map((e) => e.kind) }; });
      assertClose(post.prov, pre.prov - 30, 1e-6, '섭리 차감(-30)');
      assert(post.tech > pre.tech + 20, `기술 상승 미흡: ${pre.tech} → ${post.tech}`);
      assertClose(post.tech - pre.tech, 30 + pre.tech * 0.28, 1.5, '기술 상승 공식(30 + 28%)');
      assert(post.culture >= Math.min(100, pre.culture + 17.5), `문화 +18 미반영: ${pre.culture} → ${post.culture}`);
      assertClose(post.stab, Math.min(100, pre.stab + 8), 0.01, '안정 +8(클램프)');
      assert(post.golden >= pre.year + 20, `20년 황금기 미설정: golden=${post.golden}, year=${pre.year}`);
      assert(post.events >= pre.events + 1, '이벤트 미기록');
      assert(post.lastTypes.some(([t, title]) => t === 'intervene' && title.includes('계시')), '계시 intervene 이벤트 없음');
      assert(post.tool === null && post.bannerHidden === true && post.pressed === 'false', '도구 해제 실패');
      assert(post.fx.includes('reveal'), '계시 시각효과 미생성');
      const toasts = await toastsInfo(page); const lt = toasts.at(-1);
      assert(lt && lt.kind === 'success' && lt.msg.includes(pre.civName) && lt.msg.includes('계시'), `계시 토스트 이상: ${JSON.stringify(lt)}`);
      assertClean(qa, 'TOOL-02');
      return { tech: { before: +pre.tech.toFixed(1), after: +post.tech.toFixed(1) }, culture: { before: +pre.culture.toFixed(1), after: +post.culture.toFixed(1) }, goldenUntil: post.golden, eraChanged: post.era !== pre.era, eventsAdded: post.events - pre.events };
    } finally { await s.close(); }
  });

  await test('TOOL-03', '중재 — 2개 전선 동시 종료, 비전쟁 문명은 실패 토스트+도구 유지(차감/호출 없음)', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 400 });
    try {
      const { page, qa } = s;
      // 스냅샷 분석으로 2개 이상 전선을 가진 문명이 존재하는 연도를 동적으로 찾는다(밸런스 변경 대응).
      const setupYear = snapshotAnalysis?.milestones?.multiWar?.year ?? snapshotAnalysis?.milestones?.war?.year ?? 400;
      await advanceSim(page, setupYear);
      await page.waitForTimeout(300);
      const pre = await page.evaluate(() => {
        const wf = window.__worldflow; const sim = wf.sim;
        const pairs = sim.getWarPairs();
        const counts = new Map();
        for (const p of pairs) { counts.set(p.a, (counts.get(p.a) || 0) + 1); counts.set(p.b, (counts.get(p.b) || 0) + 1); }
        const multi = [...counts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).map(([id, n]) => ({ id, n }));
        const single = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([id, n]) => ({ id, n }));
        const target = multi[0] || single[0] || null;
        const nonWar = target ? (sim.getActiveCivs().find((c) => !c.wars.length && c.id !== target.id) || sim.getActiveCivs().find((c) => c.id !== target.id)) : null;
        window.__qaPreEvents = sim.events.length;
        window.__qaInterveneCalls = 0;
        if (!sim.__qaWrapped) {
          const orig = sim.intervene.bind(sim);
          sim.intervene = (...args) => { window.__qaInterveneCalls += 1; return orig(...args); };
          sim.__qaWrapped = true;
        }
        return { year: sim.year, prov: sim.providence, events: sim.events.length, wars: pairs, target, nonWarId: nonWar ? nonWar.id : null, targetName: target ? sim.getCiv(target.id).name : '' };
      });
      assert(pre.target && pre.target.n >= 2, `2개 이상 전선 문명을 찾지 못함(year ${pre.year}): ${JSON.stringify(pre.wars)}`);
      assert(pre.nonWarId != null, '비전쟁 문명을 찾지 못함');
      await page.click('.tool-btn[data-tool="peace"]'); await page.waitForTimeout(140);
      // 비전쟁 문명 클릭
      const ptNon = await clickTile(page, 'civ', { civId: pre.nonWarId });
      await page.waitForTimeout(220);
      const fail = await page.evaluate(() => { const wf = window.__worldflow; return { tool: wf.state.activeTool, prov: wf.sim.providence, wars: wf.sim.getWarPairs().length, calls: window.__qaInterveneCalls, bannerHidden: document.getElementById('tool-banner').hidden, pressed: document.querySelector('.tool-btn[data-tool="peace"]').getAttribute('aria-pressed') }; });
      assert(fail.tool === 'peace' && fail.bannerHidden === false && fail.pressed === 'true', `무효 클릭 후 도구 유지 실패: ${JSON.stringify(fail)}`);
      assertClose(fail.prov, pre.prov, 1e-9, '무효 클릭 섭리 차감 없음'); assertEq(fail.wars, pre.wars.length, '무효 클릭 전쟁 수 유지'); assertEq(fail.calls, 0, '무효 클릭 intervene 미호출');
      const failToasts = await toastsInfo(page); const ft = failToasts.at(-1);
      assert(ft && ft.kind === 'error' && ft.role === 'alert' && ft.title === '중재' && ft.msg.includes('전쟁 중이 아닙니다'), `중재 실패 토스트 이상: ${JSON.stringify(ft)}`);
      // 전쟁 문명 클릭
      const ptWar = await clickTile(page, 'civ', { civId: pre.target.id });
      await page.waitForTimeout(320);
      const post = await page.evaluate((targetId) => {
        const wf = window.__worldflow; const sim = wf.sim;
        return { prov: sim.providence, warsTotal: sim.getWarPairs().length, targetWars: sim.getCiv(targetId).wars.slice(), targetWarPairs: sim.getWarPairs().filter((p) => p.a === targetId || p.b === targetId).length, events: sim.events.length, newEvents: sim.events.slice(window.__qaPreEvents).map((e) => ({ type: e.type, title: e.title, importance: e.importance })), tool: wf.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden, pressed: document.querySelector('.tool-btn[data-tool="peace"]').getAttribute('aria-pressed'), calls: window.__qaInterveneCalls, fx: wf.state.renderer.effects.map((e) => e.kind) };
      }, pre.target.id);
      // 중재는 대상 문명이 벌인 전선(pre.target.n개)만 종료한다. 제3자끼리의 무관한 전선은 유지되어야 한다.
      assertEq(post.warsTotal, pre.wars.length - pre.target.n, '중재 후 남은 전쟁 수(대상 전선만 종료)');
      assertEq(post.targetWars.length, 0, '대상 문명 전쟁 배열 비움'); assertEq(post.targetWarPairs, 0, '대상 문명 관련 전쟁 0');
      assert(post.warsTotal >= 0 && post.warsTotal <= pre.wars.length - pre.target.n, `중재 후 전쟁 수 이상: ${post.warsTotal}`);
      assertClose(post.prov, pre.prov - 16, 1e-6, '중재 비용(-16)');
      assertEq(post.events, pre.events + 1 + pre.target.n, '중재 이벤트(섭리 1 + 종전 평화 이벤트 N)');
      assert(post.newEvents[0].type === 'intervene' && post.newEvents[0].title.includes('중재'), `중재 intervene 이벤트 누락: ${JSON.stringify(post.newEvents[0])}`);
      assertEq(post.newEvents.filter((e) => e.type === 'peace').length, pre.target.n, '종전 평화 이벤트 수');
      assert(post.tool === null && post.bannerHidden === true && post.pressed === 'false', '성공 후 도구 해제'); assertEq(post.calls, 1, '성공 시 intervene 1회'); assert(post.fx.includes('peace'), '평화 이펙트 없음');
      const toasts = await toastsInfo(page); const lt = toasts.at(-1);
      assert(lt && lt.kind === 'success' && lt.msg.includes(pre.targetName) && lt.msg.includes(`${pre.target.n}건`), `중재 성공 토스트 이상: ${JSON.stringify(lt)}`);
      assertClean(qa, 'TOOL-03');
      return { warYear: pre.year, targetCiv: pre.targetName, warsBefore: pre.wars.length, endedWars: pre.target.n, nonWarCivId: pre.nonWarId, failToast: ft.msg, okToast: lt.msg };
    } finally { await s.close(); }
  });

  await test('TOOL-04', '재앙 — 도시 클릭: 인구 25~30%↓·안정 -16·10년 저하·건물 1채 손상/폐허·불만 +25, 즉시 붕괴/후계 없음, 위기 진입·메시지, 운석 이펙트, 섭리 -26', async () => {
    const vuln = snapshotAnalysis?.crisis?.calamityVulnerableCase;
    assert(vuln && vuln.year != null && vuln.civId != null, `스냅샷에서 재앙 취약 사례를 찾지 못함: ${JSON.stringify(vuln)}`);
    let outA = null; let outB = null;
    // ── A. 비위기(안정 충분) 문명 도시 — 즉시 붕괴·후계 없이 인구/안정/건물/불만만 변화 ──
    {
      const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
      try {
        const { page, qa } = s;
        const city = await page.evaluate(() => {
          const sim = window.__worldflow.sim; const r = window.__worldflow.state.renderer; const canvas = document.getElementById('world-canvas'); const cr = canvas.getBoundingClientRect();
          let best = null;
          for (const c of sim.cities) {
            if (!c || c.alive === false) continue;
            const civ = sim.getCiv(c.ownerId);
            if (!civ || !civ.alive || civ.inCrisis) continue;
            if (civ.stability < 45) continue;
            if (!sim.buildings.some((b) => b.cityId === c.id && b.status === 'active')) continue;
            if ((c.unrest || 0) > 70) continue;
            const p = r.tileToScreen(c.x, c.y); const cx = cr.left + p.x; const cy = cr.top + p.y;
            if (document.elementFromPoint(cx, cy) !== canvas) continue;
            if (civ.id === 0) { best = { id: c.id, x: c.x, y: c.y, cx, cy, name: c.name, owner: c.ownerId }; break; }
            if (!best) best = { id: c.id, x: c.x, y: c.y, cx, cy, name: c.name, owner: c.ownerId };
          }
          return best;
        });
        assert(city, '재앙 대상 도시를 찾지 못함');
        const pre = await page.evaluate((id) => { const sim = window.__worldflow.sim; const c = sim.getCity(id); const civ = sim.getCiv(c.ownerId); return { pop: c.pop, stab: civ.stability, calUntil: c.calUntil, unrest: c.unrest, reasons: (c.unrestReasons || []).slice(), prov: sim.providence, events: sim.events.length, year: sim.year, civAlive: civ.alive, civName: civ.name, civId: civ.id, inCrisis: civ.inCrisis, recoveryCount: civ.recoveryCount, active: sim.getActiveCivs().length, civs: sim.civs.length, buildings: sim.buildings.filter((b) => b.cityId === id).map((b) => ({ id: b.id, status: b.status })) }; }, city.id);
        await page.click('.tool-btn[data-tool="calamity"]'); await page.waitForTimeout(140);
        assertEq(await page.evaluate(() => window.__worldflow.state.activeTool), 'calamity', '재앙 도구 활성');
        await page.mouse.click(city.cx, city.cy);
        await page.waitForFunction(() => window.__worldflow.state.renderer.effects.some((e) => e.kind === 'meteor' && e.impacted === true), null, { timeout: 2200 });
        await shot(page, '06-desktop-intervention-effect.png');
        await page.waitForTimeout(150);
        const post = await page.evaluate((id) => { const wf = window.__worldflow; const sim = wf.sim; const c = sim.getCity(id); const civ = sim.getCiv(c.ownerId); return { pop: c.pop, stab: civ.stability, calUntil: c.calUntil, unrest: c.unrest, reasons: (c.unrestReasons || []).slice(), prov: sim.providence, events: sim.events.length, year: sim.year, civAlive: civ.alive, inCrisis: civ.inCrisis, recoveryCount: civ.recoveryCount, active: sim.getActiveCivs().length, civs: sim.civs.length, buildings: sim.buildings.filter((b) => b.cityId === id).map((b) => ({ id: b.id, status: b.status })), last: sim.events.at(-1), collapseEvents: sim.events.filter((e) => e.type === 'collapse' && e.year === sim.year).length, tool: wf.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden, fx: wf.state.renderer.effects.map((e) => e.kind), meteorImpacted: wf.state.renderer.effects.some((e) => e.kind === 'meteor' && e.impacted), particles: wf.state.renderer.particles.length }; }, city.id);
        const ratio = post.pop / pre.pop;
        assert(ratio >= 0.695 && ratio <= 0.755, `인구 감소율이 25~30% 범위 밖: ${((1 - ratio) * 100).toFixed(1)}% (${pre.pop.toFixed(1)}→${post.pop.toFixed(1)})`);
        assertClose(post.stab, Math.max(0, pre.stab - 16), 0.01, '안정 -16(클램프)');
        assertEq(post.calUntil, pre.year + 10, '10년 수용력 저하(calUntil)');
        assertClose(post.prov, pre.prov - 26, 1e-6, '섭리 차감(-26)');
        assertEq(post.events, pre.events + 1, '재앙 이벤트 +1(추가 붕괴/후계 이벤트 없음)'); assert(post.last.type === 'intervene' && post.last.title.includes('재앙'), '재앙 이벤트 제목/타입');
        assertEq(post.collapseEvents, 0, '재앙으로 인한 즉시 붕괴 이벤트');
        assert(post.civAlive === true && post.active === pre.active && post.civs === pre.civs, `재앙 후 문명 상태 이상: ${JSON.stringify({ alive: post.civAlive, active: post.active, civs: post.civs })}`);
        assert(post.inCrisis === false && post.recoveryCount === pre.recoveryCount, `비위기 문명이 위기로 오진입: ${JSON.stringify({ inCrisis: post.inCrisis })}`);
        assertEq(post.unrest, Math.min(100, pre.unrest + 25), '대상 도시 불만 +25(클램프)');
        assert(post.reasons[0] === '재앙 직격의 충격 +25', `재앙 불만 사유 첫 줄 이상: ${JSON.stringify(post.reasons)}`);
        const bPre = new Map(pre.buildings.map((b) => [b.id, b.status])); const bPost = new Map(post.buildings.map((b) => [b.id, b.status]));
        const damaged = [...bPre.entries()].filter(([id, st]) => st === 'active' && bPost.has(id) && (bPost.get(id) === 'damaged' || bPost.get(id) === 'ruined'));
        const changedOther = [...bPre.keys()].filter((id) => bPost.get(id) !== bPre.get(id) && !damaged.some(([did]) => did === id));
        assert(damaged.length === 1 && changedOther.length === 0, `건물 1채 손상/폐허 계약 위반: damaged=${JSON.stringify(damaged.map(([id, st]) => `${id}:${st}→${bPost.get(id)}`))}, other=${JSON.stringify(changedOther)}`);
        assert(post.tool === null && post.bannerHidden === true, '도구 해제');
        assert(post.meteorImpacted === true && post.fx.includes('meteor') && post.particles > 20, `운석 이펙트/파티클 이상: ${JSON.stringify({ fx: post.fx, particles: post.particles })}`);
        const toasts = await toastsInfo(page); const lt = toasts.at(-1);
        assert(lt && lt.kind === 'success' && lt.title === '재앙' && lt.msg === `${city.name}에 재앙이 내렸습니다.`, `재앙 토스트 이상: ${JSON.stringify(lt)}`);
        assertClean(qa, 'TOOL-04 A');
        outA = { city: city.name, owner: pre.civName, popBefore: Math.round(pre.pop), popAfter: Math.round(post.pop), popLossPct: +((1 - ratio) * 100).toFixed(1), stability: { before: +pre.stab.toFixed(1), after: +post.stab.toFixed(1) }, calUntil: post.calUntil, damagedBuilding: damaged.map(([id, st]) => `${id}:${st}→${bPost.get(id)}`), toast: lt.msg };
      } finally { await s.close(); }
    }
    // ── B. 취약(비위기·안정 25~39.5) 문명 도시 — 새 페이지(결정론 보존): 안정 -16로 24 미만 → 위기 진입, 반란 쿨다운 해제, "정국이 크게 흔들리고 있습니다." ──
    {
      const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
      try {
        const { page, qa } = s;
        await syncUiAfterTick(page, vuln.year); await page.waitForTimeout(420);
        await page.evaluate(() => { window.__worldflow.sim.providence = 95; window.__worldflow.refreshAll(); }); await page.waitForTimeout(180);
        const vPt = await page.evaluate(({ civId }) => {
          const wf = window.__worldflow; const sim = wf.sim; const r = wf.state.renderer; const canvas = document.getElementById('world-canvas'); const cr = canvas.getBoundingClientRect();
          for (const cid of sim.getCiv(civId).cityIds) {
            const c = sim.getCity(cid); if (!c || !c.alive) continue;
            if (!sim.buildings.some((b) => b.cityId === c.id && b.status === 'active')) continue;
            if ((c.unrest || 0) > 70) continue;
            const p = r.tileToScreen(c.x, c.y); const cx = cr.left + p.x; const cy = cr.top + p.y;
            if (p.x < 3 || p.y < 3 || p.x > cr.width - 3 || p.y > cr.height - 3) continue;
            if (document.elementFromPoint(cx, cy) !== canvas) continue;
            return { cityId: c.id, name: c.name, cx, cy };
          }
          return null;
        }, { civId: vuln.civId });
        assert(vPt, `재앙 취약 문명(${vuln.civName})의 클릭 가능한 도시를 찾지 못함`);
        const vPre = await page.evaluate(({ civId, cityId }) => { const sim = window.__worldflow.sim; const civ = sim.getCiv(civId); const city = sim.getCity(cityId); return { year: sim.year, stab: civ.stability, inCrisis: civ.inCrisis, crisisYears: civ.crisisYears, recoveryCount: civ.recoveryCount, unrest: city.unrest, active: sim.getActiveCivs().length, civs: sim.civs.length, events: sim.events.length, cd: sim._rebellionCooldownUntil.get(civId) ?? null, rebels: sim.cohorts.filter((c) => c.kind === 'rebel' && c.civId === civId).length, buildings: sim.buildings.filter((b) => b.cityId === cityId).map((b) => ({ id: b.id, status: b.status })), name: city.name, civName: civ.name }; }, { civId: vuln.civId, cityId: vPt.cityId });
        assert(vPre.inCrisis === false && vPre.stab >= 25 && vPre.stab < 40, `재앙 취약 사전 상태 이상: ${JSON.stringify(vPre)}`);
        await page.click('.tool-btn[data-tool="calamity"]'); await page.waitForTimeout(140);
        await page.mouse.click(vPt.cx, vPt.cy);
        await page.waitForFunction(() => window.__worldflow.state.renderer.effects.some((e) => e.kind === 'meteor' && e.impacted === true), null, { timeout: 2200 });
        await page.waitForTimeout(180);
        const vPost = await page.evaluate(({ civId, cityId }) => { const wf = window.__worldflow; const sim = wf.sim; const civ = sim.getCiv(civId); const city = sim.getCity(cityId); return { year: sim.year, stab: civ.stability, inCrisis: civ.inCrisis, crisisYears: civ.crisisYears, recoveryCount: civ.recoveryCount, unrest: city.unrest, reasons: (city.unrestReasons || []).slice(), active: sim.getActiveCivs().length, civs: sim.civs.length, events: sim.events.length, cd: sim._rebellionCooldownUntil.get(civId) ?? null, rebels: sim.cohorts.filter((c) => c.kind === 'rebel' && c.civId === civId).length, buildings: sim.buildings.filter((b) => b.cityId === cityId).map((b) => ({ id: b.id, status: b.status })), collapseEvents: sim.events.filter((e) => e.type === 'collapse' && e.year === sim.year).length, last: sim.events.at(-1), tool: wf.state.activeTool, alive: civ.alive, cityOwner: city.ownerId }; }, { civId: vuln.civId, cityId: vPt.cityId });
        assertClose(vPost.stab, Math.max(0, vPre.stab - 16), 0.01, '취약 재앙 안정 -16');
        assert(vPost.inCrisis === true && vPost.crisisYears >= 1 && vPost.recoveryCount === vPre.recoveryCount, `재앙 후 위기 진입 실패: ${JSON.stringify({ inCrisis: vPost.inCrisis, crisisYears: vPost.crisisYears })}`);
        assert(vPost.alive === true && vPost.active === vPre.active && vPost.civs === vPre.civs && vPost.cityOwner === vuln.civId, `취약 재앙 후 문명 상태 이상: ${JSON.stringify(vPost)}`);
        assertEq(vPost.events, vPre.events + 1, '취약 재앙 이벤트 +1'); assertEq(vPost.collapseEvents, 0, '취약 재앙 즉시 붕괴 0');
        assertEq(vPost.unrest, Math.min(100, vPre.unrest + 25), '취약 재앙 도시 불만 +25'); assert(vPost.reasons[0] === '재앙 직격의 충격 +25', `취약 재앙 불만 사유: ${JSON.stringify(vPost.reasons)}`);
        const vbPre = new Map(vPre.buildings.map((b) => [b.id, b.status])); const vbPost = new Map(vPost.buildings.map((b) => [b.id, b.status]));
        const vDamaged = [...vbPre.entries()].filter(([id, st]) => st === 'active' && vbPost.has(id) && (vbPost.get(id) === 'damaged' || vbPost.get(id) === 'ruined'));
        assert(vDamaged.length === 1, `취약 재앙 건물 1채 손상 계약 위반: ${JSON.stringify(vDamaged)}`);
        assert(vPre.rebels > 0 || vPost.cd == null || vPost.cd <= vPost.year, `취약 재앙 후 반란 쿨다운 미해제: cd=${vPost.cd}, year=${vPost.year}`);
        const toasts = await toastsInfo(page); const lt = toasts.at(-1);
        assert(lt && lt.kind === 'success' && lt.title === '재앙' && lt.msg === `${vPt.name}에 재앙이 내렸고, ${vPre.civName}의 정국이 크게 흔들리고 있습니다.`, `취약 재앙 토스트 메시지 이상: ${JSON.stringify(lt)}`);
        // 위기 진입 직후 문명 카드/순위 배지 연동 확인
        const vPt2 = await page.evaluate(({ civId }) => { const wf = window.__worldflow; const sim = wf.sim; const r = wf.state.renderer; const canvas = document.getElementById('world-canvas'); const cr = canvas.getBoundingClientRect(); for (const cid of sim.getCiv(civId).cityIds) { const c = sim.getCity(cid); if (!c || !c.alive) continue; const p = r.tileToScreen(c.x, c.y); const cx = cr.left + p.x; const cy = cr.top + p.y; if (p.x < 3 || p.y < 3 || p.x > cr.width - 3 || p.y > cr.height - 3) continue; if (document.elementFromPoint(cx, cy) !== canvas) continue; return { cx, cy }; } return null; }, { civId: vuln.civId });
        assert(vPt2, '재앙 후 위기 문명 영토 클릭 지점 없음');
        await page.mouse.click(vPt2.cx, vPt2.cy); await page.waitForTimeout(420);
        const vUi = await page.evaluate(({ civId }) => ({ sel: window.__worldflow.state.selectedCivId, badge: document.querySelector('#civ-view .civ-badge.is-crisis')?.innerText.replace(/\n+/g, ' ').trim() || '', badgeTitle: document.querySelector('#civ-view .civ-badge.is-crisis')?.getAttribute('title') || '', rankCrisisHidden: document.querySelector(`#overview-view .rank-btn[data-civ-id="${civId}"] .rank-crisis`)?.hidden }), { civId: vuln.civId });
        assert(vUi.sel === vuln.civId && vUi.badge.includes('분열 위기') && vUi.badgeTitle === '안정도가 무너져 도시들이 반란으로 이탈할 수 있습니다', `재앙 후 위기 배지 이상: ${JSON.stringify(vUi)}`);
        assertEq(vUi.rankCrisisHidden, false, '재앙 후 순위 위기 칩 표시');
        await page.mouse.move(720, 20); await page.waitForTimeout(90);
        await shot(page, '75b-desktop-calamity-crisis-card.png');
        assertClean(qa, 'TOOL-04');
        outB = { year: vPre.year, civ: vPre.civName, city: vPre.name, stability: { before: +vPre.stab.toFixed(1), after: +vPost.stab.toFixed(1) }, inCrisis: vPost.inCrisis, crisisYears: vPost.crisisYears, cooldownBefore: vPre.cd, cooldownAfter: vPost.cd, toast: lt.msg, cardBadge: vUi.badge };
      } finally { await s.close(); }
    }
    return { ...outA, vulnerableCase: outB };
  });

  await test('TOOL-05', '씨앗 — 바다/소유지 무효 사유 토스트(차감 없음), 유효 무주지 클릭 → 새 문명 탄생(섭리 -40)', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
    try {
      const { page, qa } = s;
      // 테스트 준비: 섭리 95로 충전(도구 5종을 연속 검증하기 위한 셋업; UI 새로고침)
      await page.evaluate(() => { window.__worldflow.sim.providence = 95; window.__worldflow.refreshAll(); });
      await page.waitForTimeout(180);
      await page.click('.tool-btn[data-tool="seed"]'); await page.waitForTimeout(140);
      const base = await page.evaluate(() => { const sim = window.__worldflow.sim; return { prov: sim.providence, civs: sim.civs.length, active: sim.getActiveCivs().length, events: sim.events.length, year: sim.year }; });
      // 무효 1: 바다
      const sea = await clickTile(page, 'sea'); await page.waitForTimeout(200);
      let st = await page.evaluate(() => { const wf = window.__worldflow; return { tool: wf.state.activeTool, prov: wf.sim.providence, civs: wf.sim.civs.length, bannerHidden: document.getElementById('tool-banner').hidden }; });
      assert(st.tool === 'seed' && st.bannerHidden === false && st.prov === base.prov && st.civs === base.civs, `바다 무효 클릭 후 상태 이상: ${JSON.stringify(st)}`);
      let toasts = await toastsInfo(page); let lt = toasts.at(-1);
      assert(lt && lt.kind === 'error' && lt.title === '씨앗' && lt.msg.includes('바다') && lt.msg.includes('육지'), `바다 무효 토스트 이상: ${JSON.stringify(lt)}`);
      // 무효 2: 소유지
      await clickTile(page, 'civ', { civId: 3 }); await page.waitForTimeout(200);
      st = await page.evaluate(() => { const wf = window.__worldflow; return { tool: wf.state.activeTool, prov: wf.sim.providence, civs: wf.sim.civs.length }; });
      assert(st.tool === 'seed' && st.prov === base.prov && st.civs === base.civs, `소유지 무효 클릭 후 상태 이상: ${JSON.stringify(st)}`);
      toasts = await toastsInfo(page); lt = toasts.at(-1);
      assert(lt && lt.kind === 'error' && lt.msg.includes('이미 문명이 차지한 땅'), `소유지 무효 토스트 이상: ${JSON.stringify(lt)}`);
      // 유효 무주지: sim.getInterventionValidity('seed')로 탐색 후 실제 클릭
      const pt = await findTilePoint(page, 'seedValid');
      assert(pt, '유효한 씨앗 타일을 찾지 못함');
      const validity = await page.evaluate(({ x, y }) => window.__worldflow.sim.getInterventionValidity('seed', { x, y }), pt);
      assert(validity.ok === true, `선택 타일 유효성 재확인 실패: ${JSON.stringify(validity)}`);
      await page.mouse.click(pt.cx, pt.cy); await page.waitForTimeout(420);
      const post = await page.evaluate(({ x, y }) => { const wf = window.__worldflow; const sim = wf.sim; const nc = sim.civs[sim.civs.length - 1]; const got = sim.getCivAtTile(x, y); const cap = sim.getCity(nc.capitalCityId); return { prov: sim.providence, civs: sim.civs.length, active: sim.getActiveCivs().length, events: sim.events.length, year: sim.year, newCiv: { id: nc.id, name: nc.name, born: nc.bornYear, alive: nc.alive, capitalX: nc.capitalX, capitalY: nc.capitalY, capName: cap?.name || '' }, tileOwner: got && typeof got === 'object' ? got.id : got, tool: wf.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden, fx: wf.state.renderer.effects.map((e) => e.kind), lastEventTitles: sim.events.slice(-2).map((e) => `${e.type}:${e.title}`) }; }, pt);
      assertEq(post.civs, base.civs + 1, '문명 수 +1'); assertEq(post.active, base.active + 1, '활성 문명 +1');
      assert(post.newCiv.alive === true && post.newCiv.born === post.year, `새 문명 상태 이상: ${JSON.stringify(post.newCiv)}`);
      assert(post.tileOwner === post.newCiv.id, '클릭한 타일이 새 문명 소유가 아님');
      assert(post.newCiv.capitalX === pt.x && post.newCiv.capitalY === pt.y, `새 수도 위치(${post.newCiv.capitalX},${post.newCiv.capitalY}) ≠ 클릭 타일(${pt.x},${pt.y})`);
      assertClose(post.prov, base.prov - 40, 1e-6, '섭리 차감(-40)');
      assertEq(post.events, base.events + 2, '이벤트 +2(섭리+탄생)');
      assert(post.lastEventTitles.some((s) => s.startsWith('intervene:씨앗')) && post.lastEventTitles.some((s) => s.startsWith('found:')), `이벤트 내용 이상: ${post.lastEventTitles}`);
      assert(post.tool === null && post.bannerHidden === true, '도구 해제 실패'); assert(post.fx.includes('seed'), '씨앗 이펙트 없음');
      toasts = await toastsInfo(page); lt = toasts.at(-1);
      assert(lt && lt.kind === 'success' && lt.title === '씨앗' && lt.msg.includes(post.newCiv.name) && lt.msg.includes('태어났습니다'), `씨앗 성공 토스트 이상: ${JSON.stringify(lt)}`);
      await page.waitForTimeout(260);
      await page.mouse.move(720, 20);
      await shot(page, '20-desktop-seed-born.png');
      // 확장 상한(MAX_ACTIVE_CIVS=24) 계약 확인: 24색 팔레트·24 활성 도달 시 씨앗 도구 상한 거부(섭리/문명/이벤트 불변, 도구 유지)
      const cfg = await page.evaluate(async () => { const m = await import('./js/config.js'); return { maxActive: m.MAX_ACTIVE_CIVS, paletteSize: m.CIV_PALETTE.length, paletteUnique: new Set(m.CIV_PALETTE.map((c) => c.main)).size }; });
      assertEq(cfg.maxActive, 24, 'MAX_ACTIVE_CIVS'); assertEq(cfg.paletteSize, 24, 'CIV_PALETTE 24색'); assertEq(cfg.paletteUnique, 24, 'CIV_PALETTE 색상 고유');
      const capYear = snapshotAnalysis?.crisis?.activeCapYear;
      assert(capYear != null, '스냅샷 분석에서 활성 24 상한 도달 연도를 찾지 못함');
      await syncUiAfterTick(page, capYear); await page.waitForTimeout(380);
      await page.evaluate(() => { window.__worldflow.sim.providence = 95; window.__worldflow.refreshAll(); });
      await page.waitForTimeout(180);
      await page.click('.tool-btn[data-tool="seed"]'); await page.waitForTimeout(140);
      const capBase = await page.evaluate(() => { const sim = window.__worldflow.sim; return { year: sim.year, active: sim.getActiveCivs().length, civs: sim.civs.length, prov: sim.providence, events: sim.events.length }; });
      assertEq(capBase.active, 24, `상한 24 도달(연도 ${capBase.year})`);
      const capPoint = await page.evaluate(() => {
        const wf = window.__worldflow; const sim = wf.sim; const r = wf.state.renderer;
        const canvas = document.getElementById('world-canvas'); const cr = canvas.getBoundingClientRect();
        for (let y = 0; y < sim.H; y += 1) for (let x = 0; x < sim.W; x += 1) {
          const v = sim.getInterventionValidity('seed', { x, y });
          if (v.ok || !String(v.reason || '').includes('최대(24개)')) continue;
          const p = r.tileToScreen(x, y); const cx = cr.left + p.x; const cy = cr.top + p.y;
          if (p.x < 3 || p.y < 3 || p.x > cr.width - 3 || p.y > cr.height - 3) continue;
          if (document.elementFromPoint(cx, cy) !== canvas) continue;
          return { x, y, cx, cy, reason: v.reason };
        }
        return null;
      });
      assert(capPoint, '상한 24에서 씨앗 상한 거부 사유를 내는 클릭 가능 타일을 찾지 못함');
      await page.mouse.click(capPoint.cx, capPoint.cy); await page.waitForTimeout(350);
      const capAfter = await page.evaluate(() => { const wf = window.__worldflow; return { tool: wf.state.activeTool, prov: wf.sim.providence, active: wf.sim.getActiveCivs().length, civs: wf.sim.civs.length, events: wf.sim.events.length, bannerHidden: document.getElementById('tool-banner').hidden }; });
      assert(capAfter.tool === 'seed' && capAfter.bannerHidden === false, `상한 거부 후 도구가 유지되지 않음: ${JSON.stringify(capAfter)}`);
      assertEq(capAfter.prov, capBase.prov, '상한 거부 시 섭리 차감 없음'); assertEq(capAfter.active, 24, '상한 거부 시 활성 수 불변'); assertEq(capAfter.civs, capBase.civs, '상한 거부 시 문명 수 불변'); assertEq(capAfter.events, capBase.events, '상한 거부 시 이벤트 없음');
      const capToast = (await toastsInfo(page)).at(-1);
      assert(capToast && capToast.kind === 'error' && capToast.title === '씨앗' && capToast.msg.includes('최대(24개)'), `상한 거부 토스트 이상: ${JSON.stringify(capToast)}`);
      await page.keyboard.press('Escape'); await page.waitForTimeout(120);
      assertClean(qa, 'TOOL-05');
      return { tile: [pt.x, pt.y], invalidToasts: { sea: '바다 사유', owned: '소유지 사유' }, newCiv: post.newCiv, providence: { before: base.prov, after: +post.prov.toFixed(2) }, eventsAdded: post.events - base.events, capCheck: { cfg, capYear: capBase.year, active: capAfter.active, reason: capPoint.reason, toast: capToast.msg } };
    } finally { await s.close(); }
  });

  await test('TOOL-06', '섭리 부족 — 도구 클릭 시 안내 토스트, intervene 미호출/차감 없음, is-poor 표시', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
    try {
      const { page, qa } = s;
      await page.evaluate(() => {
        const wf = window.__worldflow; const sim = wf.sim;
        sim.providence = 10; wf.refreshAll();
        window.__qaInterveneCalls = 0;
        const orig = sim.intervene.bind(sim);
        sim.intervene = (...args) => { window.__qaInterveneCalls += 1; return orig(...args); };
      });
      await page.waitForTimeout(260);
      const ui = await page.evaluate(() => [...document.querySelectorAll('#tool-dock .tool-btn')].map((b) => ({ tool: b.dataset.tool, poorClass: b.classList.contains('is-poor'), poorAttr: b.dataset.poor || '', aria: b.getAttribute('aria-label') || '', disabled: b.disabled, opacity: getComputedStyle(b).opacity })));
      assert(ui.length === 5 && ui.every((b) => b.poorClass && b.poorAttr === 'true' && b.aria.includes('섭리 부족') && b.disabled === false), `is-poor 표시 이상: ${JSON.stringify(ui)}`);
      const provText = await page.evaluate(() => ({ cur: document.getElementById('providence-current').textContent, bar: document.getElementById('providence-bar').getAttribute('aria-valuenow') }));
      assertEq(provText.cur, '10', '헤더 섭리 표시'); assertEq(provText.bar, '10', 'progressbar aria-valuenow');
      await page.click('.tool-btn[data-tool="bless"]'); await page.waitForTimeout(220);
      const st = await page.evaluate(() => { const wf = window.__worldflow; return { tool: wf.state.activeTool, prov: wf.sim.providence, calls: window.__qaInterveneCalls, bannerHidden: document.getElementById('tool-banner').hidden, pressed: document.querySelector('.tool-btn[data-tool="bless"]').getAttribute('aria-pressed'), ann: document.getElementById('sr-announcer').textContent }; });
      assert(st.tool === null && st.bannerHidden === true && st.pressed === 'false', `섭리 부족 시 도구 활성화됨: ${JSON.stringify(st)}`);
      assertEq(st.calls, 0, 'intervene 미호출'); assertEq(st.prov, 10, '섭리 차감 없음');
      const toasts = await toastsInfo(page); const lt = toasts.at(-1);
      assert(lt && lt.kind === 'warning' && lt.title === '섭리 부족' && lt.msg.includes('축복') && lt.msg.includes('18') && lt.msg.includes('10'), `섭리 부족 토스트 이상: ${JSON.stringify(lt)}`);
      // 섭리 회복 시 is-poor 해제
      await page.evaluate(() => { window.__worldflow.sim.providence = 80; window.__worldflow.refreshAll(); }); await page.waitForTimeout(220);
      const ui2 = await page.evaluate(() => [...document.querySelectorAll('#tool-dock .tool-btn')].map((b) => ({ tool: b.dataset.tool, poorClass: b.classList.contains('is-poor'), poorAttr: b.dataset.poor || '', aria: b.getAttribute('aria-label') || '', opacity: getComputedStyle(b).opacity })));
      assert(ui2.every((b) => !b.poorClass && b.poorAttr === '' && b.aria === ''), `섭리 회복 후 is-poor 미해제: ${JSON.stringify(ui2)}`);
      assertClean(qa, 'TOOL-06');
      return { poorButtons: ui.map((b) => b.tool), opacity: ui[0].opacity, warningToast: lt.msg, interveneCalls: st.calls };
    } finally { await s.close(); }
  });

  await test('TOOL-07', '도구 취소 — 재클릭/Esc/취소 버튼/도움말 Esc 우선순위, 섭리 차감 없음', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
    try {
      const { page, qa } = s;
      const prov0 = await page.evaluate(() => window.__worldflow.sim.providence);
      const state = () => page.evaluate(() => ({ tool: window.__worldflow.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden, pressed: [...document.querySelectorAll('.tool-btn')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.tool), ann: document.getElementById('sr-announcer').textContent, helpHidden: document.getElementById('help-modal').hidden, prov: window.__worldflow.sim.providence }));
      await page.click('.tool-btn[data-tool="bless"]'); await page.waitForTimeout(140);
      assertEq((await state()).tool, 'bless', '축복 활성');
      await page.click('.tool-btn[data-tool="bless"]'); await page.waitForTimeout(120);
      let st = await state();
      assert(st.tool === null && st.bannerHidden === true && st.pressed.length === 0, `재클릭 취소 실패: ${JSON.stringify(st)}`);
      await page.click('.tool-btn[data-tool="reveal"]'); await page.waitForTimeout(120);
      await page.keyboard.press('Escape'); await page.waitForTimeout(140);
      st = await state(); assert(st.tool === null && st.bannerHidden === true, `Esc 취소 실패: ${JSON.stringify(st)}`);
      await page.click('.tool-btn[data-tool="seed"]'); await page.waitForTimeout(120);
      await page.click('#btn-tool-cancel'); await page.waitForTimeout(140);
      st = await state(); assert(st.tool === null && st.bannerHidden === true && st.pressed.length === 0, `취소 버튼 실패: ${JSON.stringify(st)}`);
      // 도움말 우선순위: 도구 활성 → ? 로 도움말 → Esc 는 도움말만 닫고 도구 유지 → Esc 한 번 더 도구 취소
      await page.click('.tool-btn[data-tool="peace"]'); await page.waitForTimeout(120);
      await page.locator('#world-canvas').focus();
      await page.keyboard.press('?'); await page.waitForTimeout(280);
      st = await state(); assert(st.helpHidden === false && st.tool === 'peace', `도움말 열림 중 도구 상태 이상: ${JSON.stringify(st)}`);
      await page.keyboard.press('Escape'); await page.waitForTimeout(320);
      st = await state(); assert(st.helpHidden === true && st.tool === 'peace' && st.bannerHidden === false, `Esc 1회에 도구까지 취소됨: ${JSON.stringify(st)}`);
      await page.keyboard.press('Escape'); await page.waitForTimeout(160);
      st = await state(); assert(st.tool === null && st.bannerHidden === true, `Esc 2회 도구 취소 실패: ${JSON.stringify(st)}`);
      assertEq(st.prov, prov0, '취소 과정 섭리 변동 없음');
      assertClean(qa, 'TOOL-07');
      return { cancelPaths: ['재클릭', 'Esc', '#btn-tool-cancel', '도움말 Esc 후 도구 유지 → 재Esc'], announcer: st.ann };
    } finally { await s.close(); }
  });

  /* ── 새 세계 / 도움말 / 차트 / 호버 ─────────────────────────────── */

  await test('WORLD-01', '새 세계 — 로딩 오버레이→새 시드+직전과 다른 새 유형·연도 100·연대기/차트/선택 초기화·자동 재생·URL ?seed=&world= 갱신', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
    try {
      const { page, qa } = s;
      // 이전 세계 상태 만들기: 문명 선택 + 도구 활성 + 필터 변경
      await page.locator('#overview-view .rank-btn').first().click(); await page.waitForTimeout(700);
      await page.click('.tool-btn[data-tool="bless"]'); await page.waitForTimeout(140);
      await page.click('#chronicle-filters .chip[data-filter="disaster"]'); await page.waitForTimeout(140);
      const old = await page.evaluate(() => { const wf = window.__worldflow; window.__oldSim = wf.sim; window.__oldEvents = wf.sim.events; return { seed: wf.seed, worldArchetype: wf.worldArchetype, worldName: wf.sim.world.archetypeName, simYear: wf.sim.year, selected: wf.state.selectedCivId, tool: wf.state.activeTool, filter: wf.state.ui.state.filter, events: wf.sim.events.length, href: location.href }; });
      assert(old.selected != null && old.tool === 'bless' && old.filter === 'disaster', `새 세계 전 상태 준비 실패: ${JSON.stringify(old)}`);
      await page.click('#btn-new-world');
      await page.waitForFunction(() => { const wf = window.__worldflow; return wf.state.busy === true && !document.getElementById('map-loading').classList.contains('is-hidden'); }, null, { timeout: 1500 });
      const during = await page.evaluate(() => ({ busy: window.__worldflow.state.busy, loadingHiddenClass: document.getElementById('map-loading').classList.contains('is-hidden'), loadingText: document.getElementById('map-loading-text').textContent, ariaBusy: document.getElementById('btn-new-world').getAttribute('aria-busy'), btnClass: document.getElementById('btn-new-world').className }));
      assert(during.busy === true && during.loadingHiddenClass === false && during.loadingText.includes('새로운 세계') && during.ariaBusy === 'true' && during.btnClass.includes('is-busy'), `새 세계 로딩 상태 이상: ${JSON.stringify(during)}`);
      await waitReady(page);
      // 로딩 종료 직후 상태
      const right = await page.evaluate(() => { const wf = window.__worldflow; return { seed: wf.seed, worldArchetype: wf.worldArchetype, year: wf.sim.year, playing: wf.state.playing, activeTool: wf.state.activeTool, selected: wf.state.selectedCivId, loadingHidden: document.getElementById('map-loading').classList.contains('is-hidden'), ariaBusy: document.getElementById('btn-new-world').getAttribute('aria-busy'), simChanged: wf.sim !== window.__oldSim }; });
      await page.waitForTimeout(450);
      const after = await page.evaluate((oldSeed) => {
        const wf = window.__worldflow; const st = wf.state; const sim = wf.sim;
        const u = new URL(location.href);
        const firstChronId = document.querySelector('#chronicle-list .chron-item')?.dataset.eventId || '';
        const lastEv = sim.events[sim.events.length - 1];
        return {
          href: location.href, path: u.pathname, urlSeed: u.searchParams.get('seed'), urlWorld: u.searchParams.get('world'), urlArchetype: u.searchParams.get('archetype'),
          seed: wf.seed, worldArchetype: wf.worldArchetype, stateWorldArchetype: st.worldArchetype, worldObjArchetype: sim.world.archetype, worldObjName: sim.world.archetypeName, year: sim.year, playing: st.playing, activeTool: st.activeTool, selected: st.selectedCivId,
          simChanged: sim !== window.__oldSim, oldEventsDetached: st.ui._eventsRef === sim.events && !sim.events.includes(window.__oldEvents[0]),
          title: document.getElementById('overview-title').textContent, civHidden: document.getElementById('civ-view').hidden, ovHidden: document.getElementById('overview-view').hidden,
          filter: st.ui.state.filter, activeChip: document.querySelector('#chronicle-filters .chip.is-active')?.dataset.filter, showingHidden: document.getElementById('chronicle-showing').hidden,
          bannerHidden: document.getElementById('tool-banner').hidden, pressedTools: document.querySelectorAll('.tool-btn[aria-pressed="true"]').length,
          chartSimNew: st.chart.sim === sim, chartPoints: st.chart._geom?.N || 0, chartSelected: st.chart.selectedCivId,
          chronTotal: sim.events.length, chronDom: document.querySelectorAll('#chronicle-list .chron-item').length, firstChronId, lastEvId: String(lastEv?.id ?? ''),
          overviewSeed: document.querySelector('[data-ov="seed"]')?.textContent || '',
          overviewWorldType: document.querySelector('[data-ov="worldType"]')?.textContent || '',
          overviewWorldTypeTitle: document.querySelector('[data-ov="worldType"]')?.getAttribute('title') || '',
          footText: document.querySelector('#overview-view .ov-foot')?.innerText.replace(/\s+/g, ' ').trim() || '',
          toasts: [...document.querySelectorAll('.toast')].map((t) => ({ kind: t.dataset.kind, text: t.innerText.replace(/\n+/g, ' | ') })),
          cam: { x: st.renderer.cam.x, y: st.renderer.cam.y, z: st.renderer.cam.zoom, fit: st.renderer.fitZoom, label: document.getElementById('zoom-level').textContent },
          loadingHidden: document.getElementById('map-loading').classList.contains('is-hidden'),
        };
      }, old.seed);
      assert(after.simChanged && right.simChanged, '새 시뮬레이션 객체로 교체되지 않음');
      assert(after.seed !== old.seed && Number.isInteger(after.seed), `새 시드가 이전과 같거나 정수가 아님: ${old.seed} → ${after.seed}`);
      assertEq(after.path, REPO_PREFIX, '하위 경로 유지'); assertEq(after.urlSeed, String(after.seed), 'URL ?seed= 갱신'); assert(after.href.includes(`?seed=${after.seed}`), 'URL에 새 시드 반영');
      assert(after.worldArchetype !== old.worldArchetype, `새 유형이 직전과 같음: ${old.worldArchetype} → ${after.worldArchetype}`);
      assertEq(after.stateWorldArchetype, after.worldArchetype, 'state.worldArchetype');
      assertEq(after.worldObjArchetype, after.worldArchetype, 'sim.world.archetype');
      assertEq(after.urlWorld, after.worldArchetype, 'URL ?world= 갱신');
      assertEq(after.urlArchetype, null, 'URL archetype 별칭 제거');
      assert(after.overviewWorldType === after.worldObjName && after.worldObjName.length > 0, `총람 유형 표시 불일치: ${after.overviewWorldType} vs ${after.worldObjName}`);
      assert(after.overviewWorldTypeTitle.length > 10, `총람 유형 설명(title) 누락: ${after.overviewWorldTypeTitle}`);
      assert(after.footText.includes(`세계 유형 ${after.overviewWorldType}`) && after.footText.includes(`시드 ${after.seed}`) && after.footText.includes('주소를 복사하면 같은 세계를 다시 볼 수 있습니다.'), `총람 하단 문구 이상: ${after.footText}`);
      assert(right.worldArchetype === after.worldArchetype, '로딩 종료 직후 유형 불일치');
      assert(right.year >= 100 && right.year <= 102 && after.year >= 100 && after.year <= 104, `새 세계 초기 연도가 100 부근이 아님: right=${right.year}, after=${after.year}`);
      assert(after.playing === true && right.playing === true, '새 세계 자동 재생 아님');
      assert(after.activeTool === null && after.selected === null && after.pressedTools === 0 && after.bannerHidden === true, '도구/선택 초기화 실패');
      assert(after.title === '세계 총람' && after.civHidden === true && after.ovHidden === false, '우측 패널 초기화 실패');
      assert(after.filter === 'all' && after.activeChip === 'all' && after.showingHidden === true, '연대기 필터 초기화 실패');
      assert(after.oldEventsDetached, '이전 세계 연대기 참조가 남아 있음');
      assert(after.chartSimNew && after.chartPoints >= 100 && after.chartSelected === null, `차트 초기화 실패: ${JSON.stringify({ chartSimNew: after.chartSimNew, chartPoints: after.chartPoints, chartSelected: after.chartSelected })}`);
      assert(after.chronTotal > 0 && after.chronDom > 0 && after.firstChronId === after.lastEvId, `연대기 초기화 이상: dom=${after.chronDom}, first=${after.firstChronId}, last=${after.lastEvId}`);
      assertEq(after.overviewSeed, String(after.seed), '총람 시드 표시');
      assert(after.toasts.some((t) => t.kind === 'info' && t.text.includes('새로운 세계') && t.text.includes(String(after.seed))), `새 세계 토스트 없음: ${JSON.stringify(after.toasts)}`);
      assertClose(after.cam.z, after.cam.fit, 1e-6, '새 세계 카메라 줌=fit'); assertClose(after.cam.x, 84, 0.01, '새 세계 카메라 x'); assertClose(after.cam.y, 52, 0.01, '새 세계 카메라 y'); assertEq(after.cam.label, '100%', '새 세계 줌 라벨');
      // 자동 재생 확인: 0.8초 후 연도 증가
      const yA = after.year; await page.waitForTimeout(900);
      const yB = await page.evaluate(() => window.__worldflow.sim.year);
      assert(yB > yA, `새 세계 자동 재생 안 됨 (${yA}→${yB})`);
      assertClean(qa, 'WORLD-01');
      return { oldSeed: old.seed, newSeed: after.seed, oldWorld: old.worldArchetype, newWorld: after.worldArchetype, newWorldName: after.overviewWorldType, url: after.href.replace(`http://127.0.0.1:${PORT}`, ''), duringLoading: during.loadingText, yearRightAfter: right.year, newChronTotal: after.chronTotal, chartPoints: after.chartPoints, autoPlayDelta: yB - yA };
    } finally { await s.close(); }
  });

  await test('WORLD-02', '새 세계 연속 클릭(3연타) — busy 가드로 1회만 생성, 새 시드+다른 유형·URL 정규화, 콘솔 오류 0', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: false, waitMs: 600 });
    try {
      const { page, qa } = s;
      const before0 = await page.evaluate(() => ({ seed: window.__worldflow.seed, world: window.__worldflow.worldArchetype }));
      const seed0 = before0.seed;
      const world0 = before0.world;
      const b = await page.locator('#btn-new-world').boundingBox();
      const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
      await page.mouse.click(cx, cy);
      await page.mouse.click(cx, cy);
      await page.mouse.click(cx, cy);
      const during = await page.evaluate(() => ({ busy: window.__worldflow.state.busy, loadingHidden: document.getElementById('map-loading').classList.contains('is-hidden') }));
      assert(during.busy === true && during.loadingHidden === false, `연타 중 busy/로딩 상태 이상: ${JSON.stringify(during)}`);
      await waitReady(page);
      await page.waitForTimeout(450);
      const after = await page.evaluate(() => { const wf = window.__worldflow; const u = new URL(location.href); return { seed: wf.seed, world: wf.worldArchetype, worldName: wf.sim.world.archetypeName, year: wf.sim.year, busy: wf.state.busy, loadingHidden: document.getElementById('map-loading').classList.contains('is-hidden'), overviewWorldType: document.querySelector('[data-ov="worldType"]')?.textContent || '', overviewSeed: document.querySelector('[data-ov="seed"]')?.textContent || '', toasts: [...document.querySelectorAll('.toast')].map((t) => ({ kind: t.dataset.kind, text: t.innerText.replace(/\n+/g, ' | ') })), href: location.href, urlSeed: u.searchParams.get('seed'), urlWorld: u.searchParams.get('world'), urlArchetype: u.searchParams.get('archetype') }; });
      assert(after.seed !== seed0 && after.urlSeed === String(after.seed), `연타 후 시드/URL 이상: ${JSON.stringify({ seed0, ...after })}`);
      assert(after.world !== world0 && after.urlWorld === after.world && after.urlArchetype === null, `연타 후 유형/URL 이상: ${JSON.stringify({ world0, ...after })}`);
      assert(after.overviewSeed === String(after.seed) && after.overviewWorldType === after.worldName && after.overviewWorldType.length > 0, `연타 후 총람 유형/시드 표시 이상: ${JSON.stringify({ seed: after.seed, worldName: after.worldName, ovWorld: after.overviewWorldType, ovSeed: after.overviewSeed })}`);
      assert(after.busy === false && after.loadingHidden === true && after.year >= 100 && after.year <= 104, `연타 후 최종 상태 이상: ${JSON.stringify(after)}`);
      const newToasts = after.toasts.filter((t) => t.text.includes('새로운 세계'));
      assert(newToasts.length === 1, `새 세계 토스트가 1개가 아님(중복 생성 의심): ${JSON.stringify(after.toasts)}`);
      assert(!after.toasts.some((t) => t.kind === 'error'), `오류 토스트 발생: ${JSON.stringify(after.toasts)}`);
      assertClean(qa, 'WORLD-02');
      return { oldSeed: seed0, oldWorld: world0, newSeed: after.seed, newWorld: after.world, newWorldToasts: newToasts.length, during };
    } finally { await s.close(); }
  });

  await test('HELP-01', '도움말 모달 — 열기/포커스 트랩/내부 스크롤 5개 도구 접근/Esc/배경 클릭/포커스 복귀', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 650 });
    try {
      const { page, qa } = s;
      await page.click('#btn-help'); await page.waitForTimeout(380);
      const open = await page.evaluate(() => {
        const dlg = document.getElementById('help-dialog'); const body = document.getElementById('help-body'); const br = body.getBoundingClientRect(); const dr = dlg.getBoundingClientRect();
        const tools = [...document.querySelectorAll('#help-tools .help-tool')].map((el) => { const r = el.getBoundingClientRect(); return { name: el.querySelector('.help-tool-head strong')?.textContent, top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1), fullyVisibleOnOpen: r.top >= br.top - 0.5 && r.bottom <= br.bottom + 0.5, text: el.innerText.replace(/\n+/g, ' | ') }; });
        return {
          hidden: document.getElementById('help-modal').hidden, appInert: document.getElementById('app').inert, active: document.activeElement.id,
          role: dlg.getAttribute('role'), ariaModal: dlg.getAttribute('aria-modal'), labelledby: dlg.getAttribute('aria-labelledby'), describedby: dlg.getAttribute('aria-describedby'),
          title: document.getElementById('help-title').textContent, body: { sh: body.scrollHeight, ch: body.clientHeight, st: body.scrollTop, top: +br.top.toFixed(1), bottom: +br.bottom.toFixed(1) }, dialog: { top: +dr.top.toFixed(1), bottom: +dr.bottom.toFixed(1), left: +dr.left.toFixed(1), right: +dr.right.toFixed(1) }, tools, helpText: body.innerText.replace(/\s+/g, ' '),
        };
      });
      assert(open.hidden === false && open.appInert === true && open.active === 'btn-help-close', `모달 열기/포커스 이상: ${JSON.stringify(open)}`);
      assert(open.helpText.includes('지도 살펴보기') && open.helpText.includes('가까이 확대하면 도시의 건물과 사람들이 보입니다.'), `도움말 확대 안내 문구 누락: ${open.helpText.slice(0, 200)}`);
      assert(open.helpText.includes('새 시드와 새 유형') && open.helpText.includes('네 대륙·초대륙·군도·쌍둥이·분열') && open.helpText.includes('새 세계는'), `도움말 새 세계 유형 안내 문구 누락: ${open.helpText.slice(0, 400)}`);
      assert(open.role === 'dialog' && open.ariaModal === 'true' && open.labelledby === 'help-title' && open.describedby === 'help-lead', '모달 ARIA 속성 이상');
      assertEq(open.tools.length, 5, '도움말 도구 카드 수'); assert(open.tools.every((t) => t.text.length > 10), '도움말 도구 설명 누락');
      assertEq(open.tools.map((t) => t.name).join(','), '축복,계시,중재,재앙,씨앗', '도움말 도구 순서');
      const hiddenToolsOnOpen = open.tools.filter((t) => !t.fullyVisibleOnOpen).map((t) => t.name);
      metrics.helpInitial = { hiddenToolsOnOpen, tools: open.tools, body: open.body };
      await shot(page, '09-desktop-help.png');
      // 포커스 트랩: 8회 Tab + 3회 Shift+Tab 모두 dialog 내부
      const seq = [];
      for (let i = 0; i < 8; i += 1) { await page.keyboard.press('Tab'); seq.push(await page.evaluate(() => ({ id: document.activeElement.id || document.activeElement.tagName, inside: document.getElementById('help-dialog').contains(document.activeElement) }))); }
      for (let i = 0; i < 3; i += 1) { await page.keyboard.press('Shift+Tab'); seq.push(await page.evaluate(() => ({ id: document.activeElement.id || document.activeElement.tagName, inside: document.getElementById('help-dialog').contains(document.activeElement), shift: true }))); }
      assert(seq.every((x) => x.inside), `포커스가 모달 밖으로 이탈: ${JSON.stringify(seq)}`);
      const ids = seq.map((x) => x.id);
      assert(ids.includes('btn-help-close') && ids.includes('btn-help-done') && (ids.includes('help-body') || ids.includes('HELP-BODY')), `트랩 순환 요소 이상: ${ids.join(',')}`);
      assert(!ids.includes('btn-new-world') && !ids.includes('world-canvas') && !ids.includes('btn-play'), `트랩 밖 요소에 포커스: ${ids.join(',')}`);
      // 내부 스크롤(실제 휠)로 마지막 도구/단축키 접근
      const br = open.body;
      await page.mouse.move(720, 450);
      await page.mouse.wheel(0, 1500); await page.waitForTimeout(350);
      const scrolled = await page.evaluate(() => {
        const body = document.getElementById('help-body'); const br = body.getBoundingClientRect(); const tools = [...document.querySelectorAll('#help-tools .help-tool')].map((el) => { const r = el.getBoundingClientRect(); return { name: el.querySelector('.help-tool-head strong')?.textContent, top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1), visible: r.top >= br.top - 0.5 && r.bottom <= br.bottom + 0.5 }; });
        const sg = document.querySelector('.shortcut-grid').getBoundingClientRect();
        return { scrollTop: body.scrollTop, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight, tools, shortcutVisible: sg.top >= br.top - 0.5 && sg.bottom <= br.bottom + 0.5, body: { top: +br.top.toFixed(1), bottom: +br.bottom.toFixed(1) } };
      });
      assert(scrolled.scrollTop > 100, `내부 스크롤 미동작: ${scrolled.scrollTop}`); assert(scrolled.tools.every((t) => t.visible), `스크롤 후 도구 카드가 온전히 보이지 않음: ${JSON.stringify(scrolled.tools)}`);
      assert(scrolled.shortcutVisible, `스크롤 후 단축키 안내가 보이지 않음: ${JSON.stringify(scrolled)}`);
      metrics.helpScrolled = scrolled;
      await shot(page, '09b-desktop-help-bottom.png');
      // Esc 닫기 + 포커스 복귀
      await page.keyboard.press('Escape'); await page.waitForTimeout(360);
      const closed = await page.evaluate(() => ({ hidden: document.getElementById('help-modal').hidden, appInert: document.getElementById('app').inert, active: document.activeElement.id, isClosing: document.getElementById('help-modal').classList.contains('is-closing') }));
      assert(closed.hidden === true && closed.appInert === false && closed.active === 'btn-help' && closed.isClosing === false, `Esc 닫기/포커스 복귀 이상: ${JSON.stringify(closed)}`);
      // ? 키 열기 → 배경 클릭 닫기
      await page.locator('#world-canvas').focus(); await page.keyboard.press('?'); await page.waitForTimeout(320);
      assertEq(await page.evaluate(() => document.getElementById('help-modal').hidden), false, '? 키 열기');
      const dr = await rectOf(page, '#help-dialog');
      await page.mouse.click(40, 450); await page.waitForTimeout(340);
      const closed2 = await page.evaluate(() => ({ hidden: document.getElementById('help-modal').hidden, appInert: document.getElementById('app').inert, active: document.activeElement.id }));
      assert(closed2.hidden === true && closed2.appInert === false && closed2.active === 'world-canvas', `배경 클릭 닫기/포커스 복귀 이상: ${JSON.stringify(closed2)}`);
      // 다시 열고 '관찰 시작하기' 버튼으로 닫기
      await page.click('#btn-help'); await page.waitForTimeout(300);
      await page.click('#btn-help-done'); await page.waitForTimeout(340);
      assertEq(await page.evaluate(() => document.getElementById('help-modal').hidden), true, '관찰 시작하기 닫기');
      assertClean(qa, 'HELP-01');
      return { hiddenToolsOnOpen, bodyScrollable: open.body.sh > open.body.ch, scrollTopAfterWheel: scrolled.scrollTop, focusCycle: [...new Set(ids)], focusRestored: closed.active };
    } finally { await s.close(); }
  });

  await test('CHART-01', '차트 호버 — 연도/문명/비중 툴팁, 선택 문명 강조, 가장자리 클램프(컨테이너 내부 좌표)', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 650 });
    try {
      const { page, qa } = s;
      const before = await page.evaluate(() => document.getElementById('flow-canvas').toDataURL());
      // 상위 인구 문명 선택(상위 4위 안 → 4행 툴팁)
      const top = await page.evaluate(() => { const sim = window.__worldflow.sim; const active = sim.getActiveCivs().slice().sort((a, b) => b.pop - a.pop); return { id: active[0].id, name: active[0].name }; });
      await page.click(`#overview-view .rank-btn[data-civ-id="${top.id}"]`); await page.waitForTimeout(900);
      const after = await page.evaluate(() => document.getElementById('flow-canvas').toDataURL());
      assert(before !== after, '선택 문명 강조 후 차트 캔버스 변화 없음');
      const selInfo = await page.evaluate(() => ({ chartSelected: window.__worldflow.state.chart.selectedCivId, legendSelected: [...document.querySelectorAll('#flow-legend .legend-chip.is-selected .legend-name')].map((e) => e.textContent) }));
      assertEq(selInfo.chartSelected, top.id, '차트 선택 문명 동기화'); assert(selInfo.legendSelected.includes(top.name), `범례 선택 강조 누락: ${JSON.stringify(selInfo)}`);
      const fc = await page.locator('#flow-canvas').boundingBox();
      const hoverAt = async (fx, fy) => {
        await page.mouse.move(fc.x + fc.width * fx, fc.y + fc.height * fy);
        await page.waitForTimeout(160);
        return page.evaluate(() => {
          const t = document.getElementById('flow-tooltip'); const tr = t.getBoundingClientRect(); const wr = document.getElementById('flow-wrap').getBoundingClientRect();
          return { hidden: t.hidden, text: t.innerText, html: t.innerHTML, rows: [...t.querySelectorAll('.ft-row')].map((r) => ({ text: r.innerText.replace(/\n+/g, ' | '), selected: r.classList.contains('is-selected') })), rect: { left: +tr.left.toFixed(1), top: +tr.top.toFixed(1), right: +tr.right.toFixed(1), bottom: +tr.bottom.toFixed(1), w: +tr.width.toFixed(1), h: +tr.height.toFixed(1) }, wrap: { left: wr.left, top: wr.top, right: wr.right, bottom: wr.bottom }, inside: tr.left >= wr.left && tr.right <= wr.right && tr.top >= wr.top && tr.bottom <= wr.bottom, inViewport: tr.left >= 0 && tr.top >= 0 && tr.right <= innerWidth && tr.bottom <= innerHeight };
        });
      };
      const center = await hoverAt(0.5, 0.5);
      assert(center.hidden === false, '차트 툴팁 숨김');
      assert(center.rows.length === 4, `기본 툴팁 행 수(4) 이상: ${center.rows.length}`);
      assert(center.text.includes('총인구') && /제 \d+년/.test(center.text), `툴팁 헤더 이상: ${center.text.slice(0, 60)}`);
      assert(center.rows.every((r) => /\d+%$/.test(r.text) && r.text.length > 4), `툴팁 행(문명/인구/비중) 형식 이상: ${JSON.stringify(center.rows)}`);
      const selRows = center.rows.filter((r) => r.selected);
      assertEq(selRows.length, 1, '선택 문명 툴팁 행 강조 수'); assert(selRows[0].text.includes(top.name), `선택 행 문명 불일치: ${JSON.stringify(selRows)}`);
      assert(center.inside && center.inViewport, `중앙 툴팁이 컨테이너/뷰포트 밖: rect=${JSON.stringify(center.rect)} wrap=${JSON.stringify(center.wrap)}`);
      await shot(page, '10-desktop-chart-hover.png');
      const edgeResults = [];
      for (const [fx, fy] of [[0.015, 0.25], [0.985, 0.25], [0.015, 0.75], [0.985, 0.75]]) {
        const e = await hoverAt(fx, fy);
        assert(e.hidden === false && e.inside && e.inViewport, `가장자리 툴팁 이탈 fx=${fx} fy=${fy}: rect=${JSON.stringify(e.rect)} wrap=${JSON.stringify(e.wrap)}`);
        edgeResults.push({ fx, fy, rect: e.rect, inside: e.inside });
      }
      // 차트 밖으로 이동 → 숨김
      await page.mouse.move(720, 20); await page.waitForTimeout(180);
      assertEq(await page.evaluate(() => document.getElementById('flow-tooltip').hidden), true, '차트 밖 이동 후 툴팁 숨김');
      assertClean(qa, 'CHART-01');
      return { selected: top.name, rows: center.rows, centerRect: center.rect, wrap: center.wrap, edges: edgeResults, canvasChangedOnSelect: before !== after };
    } finally { await s.close(); }
  });

  await test('CHART-02', '차트 — 상위 4위 밖 문명 선택 시 5행 툴팁도 컨테이너 안에 유지되어야 함', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 650 });
    try {
      const { page, qa } = s;
      const low = await page.evaluate(() => { const sim = window.__worldflow.sim; const active = sim.getActiveCivs().slice().sort((a, b) => a.pop - b.pop); return { id: active[0].id, name: active[0].name, pop: active[0].pop }; });
      await page.click(`#overview-view .rank-btn[data-civ-id="${low.id}"]`); await page.waitForTimeout(900);
      const fc = await page.locator('#flow-canvas').boundingBox();
      await page.mouse.move(fc.x + fc.width * 0.985, fc.y + fc.height * 0.5); await page.waitForTimeout(200);
      const t = await page.evaluate(() => {
        const tip = document.getElementById('flow-tooltip'); const tr = tip.getBoundingClientRect(); const wr = document.getElementById('flow-wrap').getBoundingClientRect(); const tl = document.getElementById('timeline').getBoundingClientRect(); const stage = document.getElementById('map-stage').getBoundingClientRect();
        return { hidden: tip.hidden, rows: tip.querySelectorAll('.ft-row').length, selectedRows: tip.querySelectorAll('.ft-row.is-selected').length, rect: { left: Math.round(tr.left), top: Math.round(tr.top), right: Math.round(tr.right), bottom: Math.round(tr.bottom), width: Math.round(tr.width), height: Math.round(tr.height) }, wrap: { left: Math.round(wr.left), top: Math.round(wr.top), right: Math.round(wr.right), bottom: Math.round(wr.bottom), height: Math.round(wr.height) }, timelineTop: Math.round(tl.top), stage: { top: Math.round(stage.top), bottom: Math.round(stage.bottom) }, insideWrap: tr.left >= wr.left - 0.5 && tr.right <= wr.right + 0.5 && tr.top >= wr.top - 0.5 && tr.bottom <= wr.bottom + 0.5, escapesAboveWrapPx: Math.max(0, Math.round(wr.top - tr.top)), overlapsStage: tr.top < stage.bottom && tr.bottom > stage.top && tr.left < stage.right && tr.right > stage.left, overlapsTimelineHeader: tr.top < wr.top, inViewport: tr.top >= 0 && tr.bottom <= innerHeight && tr.left >= 0 && tr.right <= innerWidth };
      });
      assert(t.hidden === false && t.rows === 5 && t.selectedRows === 1, `5행(선택 문명 추가) 툴팁 재현 실패: ${JSON.stringify(t)}`);
      await shot(page, '10b-desktop-chart-tooltip-5rows.png');
      metrics.chartTooltipLowCiv = { low, ...t };
      assert(t.insideWrap, `툴팁(높이 ${t.rect.height}px)이 차트 컨테이너(높이 ${t.wrap.height}px) 위로 ${t.escapesAboveWrapPx}px 이탈해 타임라인 헤더/지도/우측 패널을 덮음 — rect=${JSON.stringify(t.rect)} wrap=${JSON.stringify(t.wrap)}`);
      assertClean(qa, 'CHART-02');
      return { lowCiv: low, rows: t.rows, rect: t.rect, wrap: t.wrap, escapesAboveWrapPx: t.escapesAboveWrapPx };
    } finally { await s.close(); }
  });

  await test('CHART-03', '차트 사건 마커(장기 데이터) — importance 3 마커·호버 대사건 표시', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const targetYear = snapshotAnalysis?.milestones?.firstMajorChartYear ?? 420;
      await syncUiAfterTick(page, targetYear); await page.waitForTimeout(500);
      const info = await page.evaluate(() => { const c = window.__worldflow.state.chart; const sim = window.__worldflow.sim; const majors = (c._majorEvents || []).map((m) => ({ year: m.year, type: m.event?.type, title: m.event?.title })); const geom = c._geom; return { year: sim.year, historyLen: sim.history.length, geom: geom ? { N: geom.N, yearMax: geom.yearMax, yearMin: geom.yearMin, plot: { x: geom.plot.x, y: geom.plot.y, w: geom.plot.w, h: geom.plot.h } } : null, majorCount: majors.length, majors: majors.slice(0, 4), imp3: sim.events.filter((e) => (e.importance || 1) >= 3).length }; });
      assertEq(info.year, targetYear, '동적 목표 연도 동기화'); assert(info.imp3 >= 4 && info.majorCount >= 3, `사건 마커 부족(year ${targetYear}): major=${info.majorCount}, imp3=${info.imp3}`);
      assert(info.majors.every((m) => m.year >= 0 && m.year <= targetYear && m.type), '마커 데이터 이상');
      // 첫 대사건 연도 위치로 호버 → 툴팁에 '대사건' 줄
      const fc = await page.locator('#flow-canvas').boundingBox();
      const targetX = fc.x + info.geom.plot.x + ((info.majors[0].year - info.geom.yearMin) / (info.geom.yearMax - info.geom.yearMin)) * info.geom.plot.w;
      await page.mouse.move(targetX, fc.y + fc.height * 0.55); await page.waitForTimeout(220);
      const tip = await page.evaluate(() => { const t = document.getElementById('flow-tooltip'); return { hidden: t.hidden, hasEvent: !!t.querySelector('.ft-event'), eventText: t.querySelector('.ft-event')?.innerText || '', textHead: t.innerText.slice(0, 80) }; });
      assert(tip.hidden === false && tip.hasEvent && tip.eventText.includes('대사건'), `대사건 툴팁 줄 누락: ${JSON.stringify(tip)}`);
      await shot(page, '22b-desktop-chart-markers.png');
      assertClean(qa, 'CHART-03');
      return { year: targetYear, majorCount: info.majorCount, imp3: info.imp3, firstMajors: info.majors.slice(0, 2), tooltipEvent: tip.eventText, historyLen: info.historyLen };
    } finally { await s.close(); }
  });

  await test('HOVER-01', '지도 호버 툴팁 — 도시/문명/무주지/바다 정보, 스테이지 내부 좌표, 이탈 시 숨김', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 650 });
    try {
      const { page, qa } = s;
      const modes = ['city', 'civ', 'terrain', 'sea'];
      const out = {};
      for (const mode of modes) {
        const pt = await findTilePoint(page, mode, mode === 'civ' ? { avoidCity: true } : {});
        assert(pt, `${mode} 호버 타일 없음`);
        await page.mouse.move(pt.cx, pt.cy); await page.waitForTimeout(260);
        const tip = await page.evaluate(() => { const t = document.getElementById('map-tooltip'); const tr = t.getBoundingClientRect(); const sr = document.getElementById('map-stage').getBoundingClientRect(); return { hidden: t.hidden, text: t.innerText.replace(/\n+/g, ' | '), classNames: [...t.querySelectorAll('*')].map((e) => e.className).filter((c) => typeof c === 'string' && c.startsWith('tt-')).slice(0, 6), rect: { left: Math.round(tr.left), top: Math.round(tr.top), right: Math.round(tr.right), bottom: Math.round(tr.bottom) }, insideStage: tr.left >= sr.left - 0.5 && tr.right <= sr.right + 0.5 && tr.top >= sr.top - 0.5 && tr.bottom <= sr.bottom + 0.5, inViewport: tr.left >= 0 && tr.top >= 0 && tr.right <= innerWidth && tr.bottom <= innerHeight }; });
        assert(tip.hidden === false, `${mode} 툴팁 숨김`);
        assert(tip.insideStage && tip.inViewport, `${mode} 툴팁 위치 이탈: rect=${JSON.stringify(tip.rect)}`);
        if (mode === 'city') assert(tip.text.includes('인구') && tip.text.includes('도시 연혁') && tip.text.includes('지형') && tip.text.includes('건설'), `도시 툴팁 내용 이상: ${tip.text}`);
        if (mode === 'civ') assert(tip.text.includes('기질') && tip.text.includes('인구') && tip.text.includes('도시') && tip.text.includes('지형'), `문명 툴팁 내용 이상: ${tip.text}`);
        if (mode === 'terrain') assert(tip.text.includes('무주지') && tip.text.includes('거주 적합도') && tip.text.includes('지형'), `지형 툴팁 내용 이상: ${tip.text}`);
        if (mode === 'sea') assert(tip.text.includes('바다') && tip.text.includes('연안') || tip.text.includes('대양') || tip.text.includes('심해'), `바다 툴팁 내용 이상: ${tip.text}`);
        if (mode === 'city') { await shot(page, '21-desktop-hover-tooltip.png'); }
        out[mode] = { tile: [pt.x, pt.y], text: tip.text.slice(0, 110), rect: tip.rect };
      }
      // pointerleave → 숨김
      await page.mouse.move(720, 20); await page.waitForTimeout(200);
      assertEq(await page.evaluate(() => document.getElementById('map-tooltip').hidden), true, '스테이지 이탈 후 툴팁 숨김');
      assertClean(qa, 'HOVER-01');
      return out;
    } finally { await s.close(); }
  });

  /* ── 전황 카드 / 멸망 카드 ──────────────────────────────────────── */

  await test('WAR-01', '전쟁 중 문명 카드 — 전황 배지("전쟁 중 · N개 전선")와 상대·연차·우열 표시', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const setupYear = snapshotAnalysis?.milestones?.multiWar?.year ?? snapshotAnalysis?.milestones?.war?.year ?? 400;
      await syncUiAfterTick(page, setupYear); await page.waitForTimeout(420);
      const warInfo = await page.evaluate(() => { const sim = window.__worldflow.sim; const active = sim.getActiveCivs().map((c) => ({ id: c.id, name: c.name, wars: c.wars.length })).sort((a, b) => b.wars - a.wars); return { year: sim.year, pairs: sim.getWarPairs(), ranking: [...document.querySelectorAll('#overview-view .rank-btn')].map((b) => ({ id: b.dataset.civId, war: !!b.querySelector('.rank-war:not([hidden])'), label: b.getAttribute('aria-label') })), active }; });
      const target = await page.evaluate(() => { const sim = window.__worldflow.sim; const c = sim.getActiveCivs().slice().sort((a, b) => b.wars.length - a.wars.length)[0]; return c && c.wars.length > 0 ? { id: c.id, name: c.name, wars: sim.getWarsOf(c.id) } : null; });
      assert(target, `전쟁 중 문명 없음(year ${warInfo.year}): ${JSON.stringify(warInfo.pairs)}`);
      const row = warInfo.ranking.find((r) => r.id === String(target.id));
      assert(row && row.war && row.label.includes('전쟁 중'), `순위 행 전쟁 표시 누락: ${JSON.stringify(row)}`);
      await page.click(`#overview-view .rank-btn[data-civ-id="${target.id}"]`); await page.waitForTimeout(950);
      const card = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, name: document.querySelector('#civ-view .civ-name')?.textContent, badge: document.querySelector('#civ-view [data-f="badges"]')?.innerText || '', badgeCount: document.querySelectorAll('#civ-view .civ-badge').length, warsHidden: document.querySelector('#civ-view [data-f="warsBlock"]')?.hidden, warsCount: document.querySelector('#civ-view [data-f="warsCount"]')?.textContent || '', wars: [...document.querySelectorAll('#civ-view .civ-war')].map((li) => ({ name: li.querySelector('.civ-war-name')?.textContent, years: li.querySelector('.civ-war-years')?.textContent, state: li.querySelector('.civ-war-state')?.textContent, cls: li.querySelector('.civ-war-state')?.className || '', text: li.innerText.replace(/\n+/g, ' | ') })) }));
      assertEq(card.sel, target.id, '전쟁 문명 선택'); assertEq(card.title, '문명 관찰', '카드 제목'); assertEq(card.name, target.name, '카드 이름');
      assert(card.badge.includes('전쟁 중') && card.badge.includes(`${target.wars.length}개 전선`), `전황 배지 이상: ${card.badge}`);
      assert(card.warsHidden === false && card.wars.length === target.wars.length && card.wars.length >= 1, `전쟁 목록 이상: ${JSON.stringify(card)}`);
      assert(card.wars.every((w) => ['우세', '열세', '팽팽'].includes(w.state) && /\d+년째/.test(w.years) && w.name.length > 0), `전황 행 내용 이상: ${JSON.stringify(card.wars)}`);
      if (target.wars.length >= 2) assert(card.wars.some((w) => w.cls.includes('is-winning')) || card.wars.some((w) => w.cls.includes('is-losing')), `우열 클래스 미표시: ${JSON.stringify(card.wars.map((w) => w.cls))}`);
      await page.mouse.move(720, 20); await page.waitForTimeout(100);
      await shot(page, '27-desktop-war-card.png');
      assertClean(qa, 'WAR-01');
      return { year: warInfo.year, target: target.name, badge: card.badge, wars: card.wars.map((w) => `${w.name} ${w.years} ${w.state}`) };
    } finally { await s.close(); }
  });

  await test('DEAD-01', '멸망한 문명 카드 — 선택 중 멸망해도 카드 유지·"멸망함"·사유/연도, 첫 자연 멸망(정복) 계승 블록 없음, 사망 문명 연대기 클릭 가능', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const col = snapshotAnalysis?.milestones?.collapse;
      assert(col && col.civId != null, '스냅샷 분석에서 첫 멸망 문명을 찾지 못함');
      const target = { id: col.civId, name: col.name, diedYear: col.diedYear, preYear: Math.max(100, col.diedYear - 5), postYear: col.diedYear + 5 };
      const expHeirs = Array.isArray(col.heirIds) ? col.heirIds : [];
      await syncUiAfterTick(page, target.preYear); await page.waitForTimeout(380);
      const preInfo = await page.evaluate((id) => { const c = window.__worldflow.sim.getCiv(id); return { year: window.__worldflow.sim.year, alive: c.alive, name: c.name, diedYear: c.diedYear }; }, target.id);
      assert(preInfo.alive === true && preInfo.year === target.preYear, `멸망 직전 상태 아님: ${JSON.stringify(preInfo)}`);
      const pt = await clickTile(page, 'civ', { civId: target.id });
      await page.waitForTimeout(420);
      const aliveCard = await page.evaluate(() => ({ year: window.__worldflow.sim.year, alive: window.__worldflow.sim.getCiv(window.__worldflow.state.selectedCivId)?.alive, sel: window.__worldflow.state.selectedCivId, status: document.querySelector('#civ-view .civ-status-badge')?.textContent, name: document.querySelector('#civ-view .civ-name')?.textContent, legacyHidden: document.querySelector('#civ-view [data-f="legacy"]')?.hidden }));
      assert(aliveCard.alive === true && aliveCard.sel === target.id && aliveCard.status === '생존' && aliveCard.name === target.name, `멸망 직전 선택 실패: ${JSON.stringify(aliveCard)}`);
      assert(aliveCard.legacyHidden === true, '생존 중인 문명 카드에 계승 블록이 표시됨');
      // 시간 경과(직접 틱) 후 UI 갱신 — 선택 문명이 죽어도 카드가 유지되는지
      await page.evaluate((postYear) => { const s = window.__worldflow.sim; let g = 0; while (s.year < postYear && g++ < 100) s.tick(1); window.__worldflow.refreshAll(); }, target.postYear);
      await page.waitForTimeout(450);
      const dead = await page.evaluate((id) => { const sim = window.__worldflow.sim; const c = sim.getCiv(id); const leg = document.querySelector('#civ-view [data-f="legacy"]'); return { year: sim.year, alive: c.alive, diedYear: c.diedYear, cause: c.causeOfDeath, heirIds: Array.isArray(c.heirIds) ? c.heirIds.slice() : [], sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, viewHidden: document.getElementById('civ-view').hidden, name: document.querySelector('#civ-view .civ-name')?.textContent, status: document.querySelector('#civ-view .civ-status-badge')?.textContent, statusClass: document.querySelector('#civ-view .civ-status-badge')?.className, isDeadClass: document.getElementById('civ-view').classList.contains('is-dead'), deathHidden: document.querySelector('#civ-view [data-f="death"]')?.hidden, deathText: document.querySelector('#civ-view [data-f="death"]')?.innerText.replace(/\n+/g, ' | '), life: document.querySelector('#civ-view [data-f="life"]')?.textContent, warsHidden: document.querySelector('#civ-view [data-f="warsBlock"]')?.hidden, legacyHidden: leg?.hidden, legacyTitle: leg?.querySelector('.civ-legacy-title')?.textContent || '', legacyNote: leg?.querySelector('[data-f="legacyNote"]')?.textContent || '', legacyChips: [...(leg?.querySelectorAll('.civ-legacy-chip') || [])].map((b) => ({ id: Number(b.dataset.successorId), text: b.innerText.replace(/\n+/g, ' | '), kind: b.querySelector('.civ-legacy-kind')?.textContent || '', kindClass: b.querySelector('.civ-legacy-kind')?.className || '' })) }; }, target.id);
      assertEq(dead.alive, false, `제 ${target.diedYear}년 ${target.name} 멸망`); assertEq(dead.year, target.postYear, '후속 연도');
      assertEq(dead.sel, target.id, '멸망 후에도 선택 유지'); assertEq(dead.title, '문명 관찰', '카드 제목 유지'); assertEq(dead.viewHidden, false, '카드 숨김 아님'); assertEq(dead.name, target.name, '카드 이름');
      assert(dead.status === '멸망함' && dead.statusClass.includes('is-dead') && dead.isDeadClass, `멸망 배지/스타일 이상: ${JSON.stringify(dead)}`);
      assert(dead.deathHidden === false && dead.deathText.includes('멸망함'), `멸망 사유/연도 표시 이상: ${dead.deathText}`);
      assert(dead.life.includes('건국') && dead.life.includes('멸망'), `생몰 연도 표시 이상: ${dead.life}`);
      if (Number.isFinite(dead.diedYear)) assert(dead.life.includes(String(dead.diedYear)) && dead.deathText.includes(String(dead.diedYear)), `멸망 연도(${dead.diedYear}) 미표시: life=${dead.life}, death=${dead.deathText}`);
      assert(dead.warsHidden === true, '멸망 문명 전쟁 블록 숨김');
      // 멸망 연속성: 후계/흡수 멸망이면 계승 블록, 정복 멸망이면 계승 블록 없음
      if (expHeirs.length > 0) {
        assert(dead.legacyHidden === false && dead.legacyTitle === '땅과 백성은 이어졌습니다', `계승 블록 누락: ${JSON.stringify({ legacyHidden: dead.legacyHidden, title: dead.legacyTitle, expHeirs })}`);
        assert(/이어받은 나라들?에서 계속 살아갑니다/.test(dead.legacyNote), `계승 안내 문구 이상: ${dead.legacyNote}`);
        assertEq(dead.legacyChips.length, expHeirs.length, '계승 칩 수');
        assert(expHeirs.every((id) => dead.legacyChips.some((c) => c.id === id)), `계승 칩 id 불일치: ${JSON.stringify(dead.legacyChips)} vs ${JSON.stringify(expHeirs)}`);
        assert(dead.legacyChips.every((c) => c.kind === '후계' || c.kind === '이웃 흡수'), `계승 배지 종류 이상: ${JSON.stringify(dead.legacyChips)}`);
      } else {
        assert(dead.legacyHidden === true && dead.legacyChips.length === 0, `정복 멸망 카드에 계승 블록이 표시됨: ${JSON.stringify(dead.legacyChips)}`);
      }
      await page.mouse.move(720, 20); await page.waitForTimeout(100);
      await shot(page, '28-desktop-dead-civ-card.png');
      // 연대기 재구축 후 실제 멸망 사건 버튼 클릭 → 사망 문명 카드 열림 + 포커스
      await syncUiAfterTick(page, target.postYear); await page.waitForTimeout(420);
      const ev = await page.evaluate((id) => { const sim = window.__worldflow.sim; const e = sim.events.find((x) => x.type === 'collapse' && x.civId === id); return e ? { id: e.id, year: e.year, title: e.title, x: e.x, y: e.y, inDom: !!document.querySelector(`#chronicle-list .chron-btn[data-event-id="${e.id}"]`) } : null; }, target.id);
      assert(ev && ev.inDom, `멸망 연대기 항목이 DOM에 없음: ${JSON.stringify(ev)}`);
      const btn = page.locator(`#chronicle-list .chron-btn[data-event-id="${ev.id}"]`);
      await btn.scrollIntoViewIfNeeded(); await btn.click(); await page.waitForTimeout(950);
      const viaChron = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, name: document.querySelector('#civ-view .civ-name')?.textContent, status: document.querySelector('#civ-view .civ-status-badge')?.textContent, deathHidden: document.querySelector('#civ-view [data-f="death"]')?.hidden, legacyHidden: document.querySelector('#civ-view [data-f="legacy"]')?.hidden, legacyChips: document.querySelectorAll('#civ-view .civ-legacy-chip').length, z: window.__worldflow.state.renderer.cam.zoom, fit: window.__worldflow.state.renderer.fitZoom }));
      assert(viaChron.sel === target.id && viaChron.title === '문명 관찰' && viaChron.name === target.name && viaChron.status === '멸망함' && viaChron.deathHidden === false, `사망 문명 연대기 클릭 실패: ${JSON.stringify(viaChron)}`);
      assertClose(viaChron.z / viaChron.fit, 1.55, 0.04, '멸망 사건 포커스 줌');
      assertEq(viaChron.legacyHidden, expHeirs.length === 0, '재구축 후 계승 블록 표시 조건'); assertEq(viaChron.legacyChips, expHeirs.length, '재구축 후 계승 칩 수');
      assertClean(qa, 'DEAD-01');
      return { target, aliveAtPre: aliveCard, diedAt: dead.diedYear, deathCause: dead.cause, collapseKind: col.kind || (expHeirs.length ? 'legacy' : 'conquest'), status: dead.status, deathLine: dead.deathText, legacy: expHeirs.length ? { hidden: dead.legacyHidden, title: dead.legacyTitle, note: dead.legacyNote, chips: dead.legacyChips.map((c) => c.text) } : { hidden: dead.legacyHidden }, chronicleEvent: ev.title, chronClickCard: viaChron.status };
    } finally { await s.close(); }
  });
}

/* ── 3. 장기 실행 / 성능 / 안정성 ──────────────────────────────────────── */

async function getHeapAndDom(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('HeapProfiler.collectGarbage');
  await page.waitForTimeout(150);
  const dom = await cdp.send('Memory.getDOMCounters');
  const heap = await cdp.send('Runtime.getHeapUsage');
  await cdp.detach().catch(() => {});
  return { heapUsedMB: +(heap.usedSize / 1048576).toFixed(2), heapTotalMB: +(heap.totalSize / 1048576).toFixed(2), domNodes: dom.nodes, documents: dom.documents, jsEventListeners: dom.jsEventListeners };
}
async function listenerSet(context, page) {
  const cdp = await context.newCDPSession(page);
  const evalObj = async (expression) => (await cdp.send('Runtime.evaluate', { expression })).result.objectId;
  const summarize = (list) => { const o = {}; for (const l of list || []) o[l.type] = (o[l.type] || 0) + 1; return o; };
  const win = summarize((await cdp.send('DOMDebugger.getEventListeners', { objectId: await evalObj('window') })).listeners);
  const doc = summarize((await cdp.send('DOMDebugger.getEventListeners', { objectId: await evalObj('document') })).listeners);
  const canv = summarize((await cdp.send('DOMDebugger.getEventListeners', { objectId: await evalObj('document.getElementById("world-canvas")') })).listeners);
  await cdp.detach().catch(() => {});
  return { window: win, document: doc, canvas: canv };
}

async function testLongRunAndPerf() {
  section('3. 장기 실행 / 성능 / 안정성');

  await test('PERF-01', 'FPS 기준선(일시정지/1×/8×) — rAF 간격 샘플, 장기 정지 없음', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
    try {
      const { page, qa } = s;
      const sample = async (label, ms = 2500) => page.evaluate(async (dur) => {
        const frames = [];
        let last = performance.now();
        let on = true;
        const loop = (now) => { frames.push(now - last); last = now; if (on) requestAnimationFrame(loop); };
        requestAnimationFrame(loop);
        await new Promise((r) => setTimeout(r, dur));
        on = false;
        await new Promise((r) => requestAnimationFrame(() => r()));
        const f = frames.slice(1).sort((a, b) => a - b);
        const sum = f.reduce((a, b) => a + b, 0);
        return { frames: f.length, avgMs: +(sum / f.length).toFixed(2), fps: +(1000 / (sum / f.length)).toFixed(1), p50: +f[Math.floor(f.length * 0.5)].toFixed(1), p95: +f[Math.floor(f.length * 0.95)].toFixed(1), max: +f[f.length - 1].toFixed(1), over100: f.filter((x) => x > 100).length };
      }, ms);
      const paused = await sample('paused');
      await page.click('#btn-play'); await page.waitForTimeout(150);
      await page.click('.speed-btn[data-speed="1"]'); await page.waitForTimeout(120);
      const oneX = await sample('1x');
      await page.click('.speed-btn[data-speed="8"]'); await page.waitForTimeout(120);
      const eightX = await sample('8x');
      for (const [name, m] of [['paused', paused], ['1x', oneX], ['8x', eightX]]) {
        assert(m.frames > 20 && m.fps >= 8, `${name} FPS 비정상: ${JSON.stringify(m)}`);
        assert(m.max < 600, `${name} 프레임 600ms 이상 정지: ${m.max}ms`);
      }
      assertClean(qa, 'PERF-01');
      metrics.fps = { paused, oneX, eightX, note: '헤드리스 Chrome + --disable-gpu 소프트웨어 래스터 환경. 일시정지 상태에서도 ~20fps 상한 → GPU 가속 실제 브라우저 수치는 별도 확인 필요' };
      return metrics.fps;
    } finally { await s.close(); }
  });

  let longPage = null;
  let longState = null;
  await test('LONG-01', '8× 실시간 장기 실행 — 15~25초 표본(22초, 연도 +240 이상)·전쟁/시대/황금기/새 문명·실제 건물/도로/코호트/교역 증가·FPS·안정성 + 다음 멸망 직전 합성 동기화 후 8× 실시간 멸망 이펙트·연대기·차트 관찰', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: false, waitMs: 500, timeout: 25000 });
    const { page, qa } = s;
    longPage = page; longState = s;
    await page.click('.speed-btn[data-speed="8"]'); await page.waitForTimeout(120);
    assertEq(await page.evaluate(() => ({ speed: window.__worldflow.state.speed, playing: window.__worldflow.state.playing })).then((x) => `${x.speed}/${x.playing}`), '8/true', '8× 재생 시작');
    await page.evaluate(() => {
      window.__qaFrames = [];
      window.__qaSampling = true;
      let last = performance.now();
      const loop = (now) => { window.__qaFrames.push(now - last); last = now; if (window.__qaSampling) requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
    });
    const runStart = Date.now();
    const start = await page.evaluate(() => ({ year: window.__worldflow.sim.year, events: window.__worldflow.sim.events.length }));
    let t20 = null; let firstWar = null; let warShot = false;
    let lastSample = null; let breakReason = '';
    // 1단계: 실제 8× 실시간 장기 실행 — 22초 표본(15~25초 범위)을 포함하고, 핵심 이벤트(전쟁·시대·황금기·탄생)가 관찰될 때까지 최대 33.5초까지 진행한다.
    // (새 영토/월경지 밸런스에서는 첫 멸망이 377년이라 22초 표본 안에 지날 수 있으므로, 멸망 이펙트는 2단계에서 표본 이후 첫 멸망을 동적으로 골라 관찰한다.
    //  실제 원정·공성·점령은 ARMY-01, 1,301년 누적 이벤트 유형은 LONG-02가 검증한다.)
    const startAgent = await page.evaluate(() => { const sim = window.__worldflow.sim; return { buildings: sim.buildings.length, roads: sim.roads.length, cohorts: sim.cohorts.length, stats: { ...sim.agentStats } }; });
    while (Date.now() - runStart < 34000) {
      await page.waitForTimeout(170);
      const elapsed = (Date.now() - runStart) / 1000;
      const cur = await page.evaluate(() => {
        const wf = window.__worldflow; const sim = wf.sim;
        const types = {}; for (const e of sim.events) types[e.type] = (types[e.type] || 0) + 1;
        return { year: sim.year, wars: sim.getWarPairs(), dead: sim.civs.filter((c) => !c.alive).map((c) => ({ id: c.id, name: c.name, diedYear: c.diedYear })), active: sim.getActiveCivs().length, events: sim.events.length, types, fx: wf.state.renderer.effects.map((e) => e.kind), chronDom: document.querySelectorAll('#chronicle-list .chron-item').length, buildings: sim.buildings.length, roads: sim.roads.length, cohorts: sim.cohorts.length, agents: { ...sim.agentStats } };
      });
      lastSample = cur;
      if (!firstWar && cur.wars.length > 0) {
        firstWar = { elapsed: +elapsed.toFixed(2), year: cur.year, wars: cur.wars.map((w) => `${w.a}-${w.b}`) };
        await page.waitForTimeout(110);
        await shot(page, '08-desktop-war-or-collapse.png');
        warShot = true;
      }
      if (!t20 && elapsed >= 22.0) {
        t20 = await page.evaluate(() => { const wf = window.__worldflow; const sim = wf.sim; return { year: sim.year, elapsedInPage: +(performance.now() / 1000).toFixed(1), active: sim.getActiveCivs().length, events: sim.events.length, chronDom: document.querySelectorAll('#chronicle-list .chron-item').length, chartMarkers: (wf.state.chart._majorEvents || []).length, wars: sim.getWarPairs().length }; });
        t20.elapsedWall = +elapsed.toFixed(2);
      }
      const phase1Core = ['war', 'era', 'found', 'golden'].every((t) => (cur.types[t] || 0) > 0);
      if (elapsed >= 24.5 && phase1Core) { breakReason = 'sample-complete'; break; }
      if (elapsed >= 33.5) { breakReason = '33.5s-cap'; break; }
    }
    const elapsedPhase1 = +((Date.now() - runStart) / 1000).toFixed(2);
    // 일시정지 (실제 버튼 클릭) 후 1단계 상태 기록
    await pauseViaUI(page); await page.waitForTimeout(220);
    const phase1 = await page.evaluate(() => {
      const wf = window.__worldflow; const sim = wf.sim; const types = {}; for (const e of sim.events) types[e.type] = (types[e.type] || 0) + 1;
      return { year: sim.year, events: sim.events.length, types, active: sim.getActiveCivs().length, totalCivs: sim.civs.length, dead: sim.civs.filter((c) => !c.alive).length, chronDom: document.querySelectorAll('#chronicle-list .chron-item').length, chronCountText: document.getElementById('chronicle-count').textContent, chartMarkers: (wf.state.chart._majorEvents || []).length, playing: wf.state.playing, speed: wf.state.speed, buildings: sim.buildings.length, roads: sim.roads.length, cohorts: sim.cohorts.length, agents: { ...sim.agentStats } };
    });
    // 2단계: 1단계 표본 이후에 찾아오는 다음 멸망 직전까지 합성 틱으로 결정론적 동기화 → 8× 실시간 재생으로 전환해 멸망 이펙트/연대기/차트 갱신을 실제로 관찰
    const collapseCandidates = (snapshotAnalysis?.collapses || []).filter((c) => c && c.civId != null && c.diedYear > phase1.year + 2);
    const col = collapseCandidates[0] || snapshotAnalysis?.milestones?.collapse;
    assert(col && col.civId != null, '스냅샷 분석에서 표본 이후 멸망 문명을 찾지 못함');
    assert(phase1.year < col.diedYear, `1단계 실시간 표본이 이미 대상 멸망(${col.diedYear})을 지남: year=${phase1.year}`);
    const syncYear = Math.max(phase1.year + 1, col.diedYear - 2);
    assert(syncYear < col.diedYear, `멸망 직전 동기화 연도(${syncYear})가 멸망 연도(${col.diedYear}) 이상`);
    await syncUiAfterTick(page, syncYear); await page.waitForTimeout(320);
    const syncState = await page.evaluate((id) => { const wf = window.__worldflow; const sim = wf.sim; const c = sim.getCiv(id); return { year: sim.year, alive: c ? c.alive : null, playing: wf.state.playing, events: sim.events.length, chronDom: document.querySelectorAll('#chronicle-list .chron-item').length, chartMarkers: (wf.state.chart._majorEvents || []).length, label: document.getElementById('map-mode-label').textContent }; }, col.civId);
    assertEq(syncState.year, syncYear, '멸망 직전 합성 동기화 연도'); assertEq(syncState.alive, true, `동기화 시점 ${col.name} 생존`); assertEq(syncState.playing, false, '동기화 직후 일시정지');
    await page.click('.speed-btn[data-speed="8"]'); await page.waitForTimeout(80);
    await page.click('#btn-play');
    await page.waitForFunction(() => { const wf = window.__worldflow; return wf.state.playing === true && wf.state.speed === 8; }, null, { timeout: 2500 });
    const collapseStart = Date.now();
    const collapseHit = await page.waitForFunction(({ civId }) => {
      const wf = window.__worldflow; const sim = wf.sim; const c = sim.getCiv(civId);
      if (!c || c.alive !== false) return null;
      const ev = sim.events.find((e) => e.type === 'collapse' && e.civId === civId);
      if (!ev) return null;
      if (!wf.state.renderer.effects.some((e) => e.kind === 'collapse')) return null;
      return { year: sim.year, event: { id: ev.id, year: ev.year, title: ev.title, text: ev.text, successorIds: Array.isArray(ev.successorIds) ? ev.successorIds.slice() : [], heirIds: Array.isArray(ev.heirIds) ? ev.heirIds.slice() : [] }, fx: wf.state.renderer.effects.map((e) => e.kind), playing: wf.state.playing, speed: wf.state.speed };
    }, { civId: col.civId }, { timeout: 8000, polling: 20 }).then((h) => h.jsonValue());
    const collapseElapsed = +((Date.now() - collapseStart) / 1000).toFixed(2);
    await page.waitForTimeout(170); // 이펙트 진행 + 연대기 DOM(약 9Hz)/차트 갱신 여유
    const collapseUi = await page.evaluate(() => { const wf = window.__worldflow; const sim = wf.sim; return { year: sim.year, fx: wf.state.renderer.effects.map((e) => e.kind), fxCollapse: wf.state.renderer.effects.some((e) => e.kind === 'collapse'), chronHasCollapse: [...document.querySelectorAll('#chronicle-list .chron-title')].some((el) => el.textContent.includes('멸망')), chronTopTitle: document.querySelector('#chronicle-list .chron-title')?.textContent || '', chronDom: document.querySelectorAll('#chronicle-list .chron-item').length, chronCountText: document.getElementById('chronicle-count').textContent, chartMarkers: (wf.state.chart._majorEvents || []).length, chartYearMax: wf.state.chart._geom?.yearMax || null, chartLabel: document.getElementById('flow-canvas').getAttribute('aria-label') || '', dead: sim.civs.filter((c) => !c.alive).length, playing: wf.state.playing, speed: wf.state.speed }; });
    await page.mouse.move(720, 20); await page.waitForTimeout(60);
    await shot(page, '08b-desktop-collapse.png');
    // 멸망 후 몇 년 더 실시간 진행 후 실제 버튼으로 일시정지
    await page.waitForFunction((y) => window.__worldflow.sim.year >= y, col.diedYear + 2, { timeout: 5000 }).catch(() => {});
    await pauseViaUI(page); await page.waitForTimeout(260);
    const end = await page.evaluate(() => {
      window.__qaSampling = false;
      const wf = window.__worldflow; const sim = wf.sim;
      const frames = (window.__qaFrames || []).slice(3).sort((a, b) => a - b);
      const sum = frames.reduce((a, b) => a + b, 0);
      const types = {};
      for (const e of sim.events) types[e.type] = (types[e.type] || 0) + 1;
      const chronItems = [...document.querySelectorAll('#chronicle-list .chron-item')];
      const topChron = chronItems[0];
      return {
        year: sim.year, events: sim.events.length, types, active: sim.getActiveCivs().length, totalCivs: sim.civs.length,
        dead: sim.civs.filter((c) => !c.alive).map((c) => ({ id: c.id, name: c.name, diedYear: c.diedYear, cause: c.causeOfDeath })),
        historyLen: sim.history.length, chartYearMax: wf.state.chart._geom?.yearMax || null, chartMarkers: (wf.state.chart._majorEvents || []).length,
        chronDom: chronItems.length, chronCountText: document.getElementById('chronicle-count').textContent, topChronYear: topChron?.querySelector('.chron-year')?.textContent || '', topChronTitle: topChron?.querySelector('.chron-title')?.textContent || '',
        fps: frames.length ? { frames: frames.length, fps: +(1000 / (sum / frames.length)).toFixed(1), p50: +frames[Math.floor(frames.length * 0.5)].toFixed(1), p95: +frames[Math.floor(frames.length * 0.95)].toFixed(1), max: +frames[frames.length - 1].toFixed(1), over100: frames.filter((x) => x > 100).length } : null,
        tool: wf.state.activeTool, selected: wf.state.selectedCivId, playing: wf.state.playing, speed: wf.state.speed, yearText: document.getElementById('year-number').textContent,
      };
    });
    const elapsedTotal = +((Date.now() - runStart) / 1000).toFixed(2);
    const firstCollapse = { elapsed: +(elapsedPhase1 + collapseElapsed).toFixed(2), phase2Elapsed: collapseElapsed, year: collapseHit.year, eventYear: collapseHit.event.year, dead: [{ id: col.civId, name: col.name, diedYear: col.diedYear }], effect: collapseHit.fx.includes('collapse'), viaSyncYear: syncYear };
    longState.longEnd = end;
    metrics.longRun = { start, startAgent, t20, delta20: t20 ? t20.year - start.year : null, yearRate20: t20 ? +((t20.year - start.year) / t20.elapsedWall).toFixed(2) : null, firstWar, phase1, elapsedPhase1, syncYear, syncState, collapseHit, collapseUi, firstCollapse, elapsedTotal, breakReason, end };
    assert(t20, '22초 표본이 기록되지 않음');
    assert(t20.elapsedWall >= 21.8 && t20.elapsedWall <= 24.5, `22초 표본 시각 이탈: ${t20.elapsedWall}s`);
    const delta20 = t20.year - start.year;
    assert(delta20 >= 240, `22초 표본 동안 연도 증가가 240년 미만: +${delta20}년 (${start.year}→${t20.year}, ${(delta20 / t20.elapsedWall).toFixed(1)}년/초)`);
    assert(delta20 <= 460, `22초 표본 연도 증가가 비정상적으로 큼(폭주 의심): +${delta20}년`);
    assert(firstWar && warShot, `실시간 8×에서 전쟁 이벤트 미관찰: ${JSON.stringify({ endYear: end.year, types: end.types })}`);
    const phase1Missing = ['war', 'era', 'found', 'golden'].filter((t) => !(phase1.types[t] > 0));
    assert(breakReason === 'sample-complete' && phase1Missing.length === 0, `1단계 실시간 표본에서 핵심 이벤트(전쟁·시대·황금기·탄생)를 관찰하지 못함(${elapsedPhase1}s, 제 ${phase1.year}년, ${breakReason}): 누락=${phase1Missing.join(',')} / 전체=${JSON.stringify(phase1.types)}`);
    // 실제 행위자 계층이 실시간 8× 실행에서도 살아 움직였는지(건물·도로·코호트 존재, 완공/교역 통계 증가)
    assert(phase1.buildings > 0 && phase1.roads > 0 && phase1.cohorts > 0, `실시간 장기 실행 중 실제 행위자 계층 누락: buildings=${phase1.buildings}, roads=${phase1.roads}, cohorts=${phase1.cohorts}`);
    assert(phase1.agents.buildingsCompleted > startAgent.stats.buildingsCompleted, `실시간 장기 실행 중 건물 완공 0: ${startAgent.stats.buildingsCompleted} → ${phase1.agents.buildingsCompleted}`);
    assert(phase1.agents.caravanTrips > startAgent.stats.caravanTrips, `실시간 장기 실행 중 상인 교역 0: ${startAgent.stats.caravanTrips} → ${phase1.agents.caravanTrips}`);
    assert(syncState.alive === true && syncState.playing === false, `멸망 직전 동기화 상태 이상: ${JSON.stringify(syncState)}`);
    assert(collapseHit && collapseHit.event && collapseHit.event.year === col.diedYear, `실시간 8×에서 첫 멸망 이벤트 미관찰: ${JSON.stringify({ firstCollapse, last: lastSample })}`);
    assert(collapseHit.fx.includes('collapse') && collapseUi.fxCollapse === true, `실시간 8× 멸망 이펙트 미관찰: ${JSON.stringify(collapseHit.fx)}`);
    assert(collapseUi.chronHasCollapse, `멸망 직후 연대기에 멸망 항목이 반영되지 않음: top=${collapseUi.chronTopTitle}`);
    assert(collapseUi.chartYearMax >= col.diedYear && collapseUi.chartLabel.includes(`제 ${collapseUi.chartYearMax}년`), `멸망 후 차트 갱신 이상: chartMax=${collapseUi.chartYearMax}, label=${collapseUi.chartLabel.slice(0, 60)}`);
    assert(collapseUi.playing === true && collapseUi.speed === 8 && collapseUi.year > col.diedYear, `멸망 후 실시간 재생 상태 이상: ${JSON.stringify({ playing: collapseUi.playing, speed: collapseUi.speed, year: collapseUi.year, diedYear: col.diedYear })}`);
    assert(end.year > firstCollapse.year, `멸망 후 종료 처리 이상: ${end.year} vs ${firstCollapse.year}`);
    // 이 구간(표본 이후 다음 멸망 직후까지)에는 실제 군단 점령이 아직 없을 수 있으므로 점령은 LONG-02(1,301년 누적 유형)와 ARMY-01이 검증한다.
    const missingCore = ['war', 'era', 'found', 'collapse'].filter((t) => !(end.types[t] > 0));
    const social = ['peace', 'independence', 'golden'].filter((t) => end.types[t] > 0);
    assert(missingCore.length === 0, `장기 실행 핵심 이벤트 종류 누락(${elapsedTotal}s, 제 ${end.year}년): ${missingCore.join(', ')} / 전체=${JSON.stringify(end.types)}`);
    assert(social.length >= 2, `장기 실행 사회 이벤트 종류 부족: ${JSON.stringify(end.types)}`);
    assert(end.types.independence > 0, `실시간 멸망 구간에 반란(봉기) 이벤트 누락: ${JSON.stringify(end.types)}`);
    assert(end.totalCivs > 6, `새 문명 탄생 없음(totalCivs=${end.totalCivs})`);
    assert(end.historyLen === end.year + 1 && end.chartYearMax === end.year, `역사/차트 길이 불일치: history=${end.historyLen}, year=${end.year}, chartMax=${end.chartYearMax}`);
    assert(end.chartMarkers > 0, '차트 사건 마커 없음');
    assert(end.chronDom <= 140 && end.chronDom > 0, `연대기 DOM 상한(140) 위반: ${end.chronDom}`);
    assert(end.chronDom < end.events, `연대기 DOM 상한 작동 확인 불가: DOM=${end.chronDom}, 전체=${end.events}`);
    assertEq(end.yearText, String(end.year), '헤더 연도 표시 = sim.year');
    assert(end.tool === null && end.selected === null && end.playing === false, `장기 실행 종료 상태 이상: ${JSON.stringify({ tool: end.tool, selected: end.selected, playing: end.playing })}`);
    assert(end.fps && end.fps.fps >= 8 && end.fps.max < 1200, `장기 실행 FPS/정지 이상: ${JSON.stringify(end.fps)}`);
    assertClean(qa, 'LONG-01');
    return { start, startAgent, t20, delta20, yearRate20: +(delta20 / t20.elapsedWall).toFixed(2), firstWar, phase1Year: phase1.year, phase1Agents: { buildings: phase1.buildings, roads: phase1.roads, cohorts: phase1.cohorts, buildingsCompleted: phase1.agents.buildingsCompleted, caravanTrips: phase1.agents.caravanTrips }, syncYear, collapseEvent: collapseHit.event.title, collapseElapsed, collapseUi: { chronHasCollapse: collapseUi.chronHasCollapse, chartMax: collapseUi.chartYearMax, fx: collapseUi.fx }, firstCollapse, elapsedTotal, breakReason, endYear: end.year, fps: end.fps, events: end.events, types: end.types, chronDom: end.chronDom, totalCivs: end.totalCivs, dead: end.dead.length };
  });

  await test('LONG-02', '1,200년 이상(합성 진행) — 1,301년 스냅샷 정합(생존 9~24개·상한 24 계약·모든 이벤트 유형 >0)·차트(1,302점)·연대기/총람·DOM/메모리·차트 호버·FPS 유지', async () => {
    assert(longPage && longState, 'LONG-01 페이지가 없어 후속 진행 불가');
    const { page, qa, context } = longState;
    // 종료 시점 1×로 변경(스크린샷 가독성)
    await page.click('.speed-btn[data-speed="1"]'); await page.waitForTimeout(100);
    const pre = await page.evaluate(() => { const sim = window.__worldflow.sim; return { year: sim.year, events: sim.events.length }; });
    const fast = await syncUiAfterTick(page, 1301);
    await page.waitForTimeout(1000);
    await page.mouse.move(720, 20); await page.waitForTimeout(100);
    const heap = await getHeapAndDom(context, page);
    const info = await page.evaluate(() => {
      const wf = window.__worldflow; const sim = wf.sim; const c = wf.state.chart;
      const types = {}; for (const e of sim.events) types[e.type] = (types[e.type] || 0) + 1;
      return {
        year: sim.year, active: sim.getActiveCivs().length, totalCivs: sim.civs.length, dead: sim.civs.filter((x) => !x.alive).length, events: sim.events.length, types,
        historyLen: sim.history.length, chartN: c._geom?.N || 0, chartYearMin: c._geom?.yearMin, chartYearMax: c._geom?.yearMax, chartMarkers: (c._majorEvents || []).length, chartSelected: c.selectedCivId,
        chartLabel: document.getElementById('flow-canvas').getAttribute('aria-label') || '',
        chronDom: document.querySelectorAll('#chronicle-list .chron-item').length, chronCountText: document.getElementById('chronicle-count').textContent,
        topChronYear: document.querySelector('#chronicle-list .chron-year')?.textContent || '', topChronTitle: document.querySelector('#chron-title')?.textContent || document.querySelector('#chronicle-list .chron-title')?.textContent || '',
        overview: { civs: document.querySelector('[data-ov="civs"]')?.textContent, pop: document.querySelector('[data-ov="pop"]')?.textContent, cities: document.querySelector('[data-ov="cities"]')?.textContent, seed: document.querySelector('[data-ov="seed"]')?.textContent, rankRows: document.querySelectorAll('#overview-view .rank-item').length, warNote: document.querySelector('[data-ov="warNote"]')?.textContent },
        era: document.getElementById('era-name').textContent, yearText: document.getElementById('year-number').textContent, yearLabel: document.getElementById('transport-year').textContent,
        dev: { nodes: document.getElementsByTagName('*').length, chronItems: document.querySelectorAll('.chron-item').length },
      };
    });
    metrics.lateGame = { preYear: pre.year, info, heap, hover: null, lateFps: null, card: null };
    const snap1301 = snapshotAnalysis?.at1301;
    assert(snap1301, '스냅샷 분석 at1301 없음');
    assertEq(fast.year, 1301, '합성 진행 목표 연도'); assertEq(info.year, 1301, 'sim.year'); assertEq(info.yearText, '1301', '헤더 연도'); assertEq(info.yearLabel, '제 1301년', '타임라인 연도');
    assert(info.active >= 9, `1,301년 생존 문명이 9개 미만: ${info.active}`);
    assertEq(info.active, snap1301.active, '스냅샷 분석 생존 문명 수와 일치');
    assertEq(info.totalCivs, snap1301.totalCivs, '스냅샷 분석 전체 문명 수와 일치');
    assertEq(info.dead, snap1301.dead, '스냅샷 분석 멸망 문명 수와 일치');
    assertEq(info.events, snap1301.events, '스냅샷 분석 누적 이벤트 수와 일치');
    // 상한 확장(Dev-Lead: MAX_ACTIVE_CIVS 12→24) — 1,301년 생존 문명은 9개 이상 24개 이하이며 상한을 넘지 않는다.
    const maxActive = snapshotAnalysis?.config?.maxActiveCivs ?? 24;
    assert(info.totalCivs > 6 && info.dead > 0 && info.active >= 9 && info.active <= maxActive, `1,301년 세계 상태 이상(max ${maxActive}): ${JSON.stringify({ events: info.events, totalCivs: info.totalCivs, dead: info.dead, active: info.active })}`);
    assert(maxActive === 24 && snapshotAnalysis?.config?.paletteSize === 24 && snapshotAnalysis?.config?.paletteUnique === 24, `상한/팔레트 24 계약 이상: ${JSON.stringify(snapshotAnalysis?.config)}`);
    const requiredTypes = ['war', 'conquest', 'era', 'peace', 'independence', 'collapse', 'found', 'golden'];
    assert(requiredTypes.every((t) => (info.types[t] || 0) > 0), `누적 이벤트 종류 누락: ${JSON.stringify(info.types)}`);
    for (const [t, n] of Object.entries(snap1301.types)) assertEq(info.types[t] || 0, n, `이벤트 유형 ${t} 수(스냅샷 분석 일치)`);
    assertEq(info.historyLen, 1302, '역사 스냅샷 수(0..1301)');
    assert(info.chartN === 1302 && info.chartYearMax === 1301 && info.chartMarkers > 0, `차트 1,302점/마커 이상: ${JSON.stringify({ chartN: info.chartN, max: info.chartYearMax, markers: info.chartMarkers })}`);
    assert(info.chartLabel.includes('제 1301년') && info.chartLabel.includes('생존 문명'), `차트 aria-label 미갱신: ${info.chartLabel.slice(0, 80)}`);
    assertEq(info.chronDom, 70, '재구축 연대기 DOM 수(INITIAL_CHRONICLE=70, ≤140)');
    assertEq(info.chronCountText, `총 ${info.events.toLocaleString('ko-KR')}건`, '연대기 총 건수 표기');
    assertEq(info.overview.civs, String(info.active), '총람 생존 문명'); assertEq(info.overview.rankRows, info.active, '총람 순위 행 수'); assertEq(info.overview.seed, '70417', '총람 시드');
    assert(heap.heapUsedMB < 120, `1,301년 힙 사용량 과다: ${heap.heapUsedMB}MB`);
    await shot(page, '07-desktop-late-game.png');
    // 1,301년 차트 호버
    const fc = await page.locator('#flow-canvas').boundingBox();
    await page.mouse.move(fc.x + fc.width * 0.72, fc.y + fc.height * 0.5); await page.waitForTimeout(230);
    const hover = await page.evaluate(() => { const t = document.getElementById('flow-tooltip'); const tr = t.getBoundingClientRect(); const wr = document.getElementById('flow-wrap').getBoundingClientRect(); return { hidden: t.hidden, rows: t.querySelectorAll('.ft-row').length, text: t.innerText.replace(/\n+/g, ' | ').slice(0, 140), hasEventLine: !!t.querySelector('.ft-event'), rect: { top: Math.round(tr.top), bottom: Math.round(tr.bottom), height: Math.round(tr.height) }, wrap: { top: Math.round(wr.top), bottom: Math.round(wr.bottom), height: Math.round(wr.height) }, insideWrap: tr.left >= wr.left && tr.right <= wr.right && tr.top >= wr.top && tr.bottom <= wr.bottom, inViewport: tr.left >= 0 && tr.top >= 0 && tr.right <= innerWidth && tr.bottom <= innerHeight }; });
    assert(hover.hidden === false && hover.rows >= 1 && /제 \d+년/.test(hover.text) && hover.text.includes('총인구'), `1,301년 차트 툴팁 이상: ${JSON.stringify(hover)}`);
    assert(hover.inViewport, `1,301년 차트 툴팁이 뷰포트 밖: ${JSON.stringify(hover)}`);
    assert(hover.insideWrap, `1,301년 차트 툴팁이 flow-wrap 밖으로 이탈(M-01 회귀): rect=${JSON.stringify(hover.rect)} wrap=${JSON.stringify(hover.wrap)}`);
    await shot(page, '07b-desktop-late-chart-tooltip.png');
    // 후반부 라벨 밀집(M-03): 배치 계획의 라벨 간/뷰포트 이탈 충돌 여부
    const lateLabels = await page.evaluate(() => {
      const r = window.__worldflow.state.renderer;
      const plan = r._labelPlan;
      if (!plan) return { available: false };
      const rects = [
        ...(plan.cityLabels || []).map((l) => ({ label: l.text, x: l.x, y: l.y, w: l.w, h: l.h })),
        ...(plan.civNames || []).map((l) => ({ label: (l.chars || []).join(''), x: l.x, y: l.y, w: l.w, h: l.h })),
      ];
      const overlaps = [];
      for (let i = 0; i < rects.length; i += 1) for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i], b = rects[j];
        if (!(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y)) overlaps.push([a.label, b.label]);
      }
      const outOfView = rects.filter((a) => a.x < -0.5 || a.y < -0.5 || a.x + a.w > r.viewW + 0.5 || a.y + a.h > r.viewH + 0.5).map((a) => a.label);
      return { available: true, total: rects.length, cityCount: (plan.cityLabels || []).length, civCount: (plan.civNames || []).length, overlapCount: overlaps.length, overlapSamples: overlaps.slice(0, 5), outOfViewCount: outOfView.length, outOfView: outOfView.slice(0, 5) };
    });
    assert(lateLabels.available && lateLabels.total > 0 && lateLabels.cityCount > 0 && lateLabels.civCount > 0 && lateLabels.overlapCount === 0 && lateLabels.outOfViewCount === 0, `1,301년 지도 라벨 충돌/이탈: ${JSON.stringify(lateLabels)}`);
    // 1,301년 차트 렌더 후 짧은 rAF 샘플
    const lateFps = await page.evaluate(async () => { const fs = []; let last = performance.now(); let on = true; const loop = (now) => { fs.push(now - last); last = now; if (on) requestAnimationFrame(loop); }; requestAnimationFrame(loop); await new Promise((r) => setTimeout(r, 2000)); on = false; await new Promise((r) => requestAnimationFrame(() => r())); const f = fs.slice(1).sort((a, b) => a - b); const sum = f.reduce((a, b) => a + b, 0); return { frames: f.length, fps: +(1000 / (sum / f.length)).toFixed(1), p95: +f[Math.floor(f.length * 0.95)].toFixed(1), max: +f[f.length - 1].toFixed(1) }; });
    assert(lateFps.fps >= 8 && lateFps.max < 600, `1,301년 렌더 FPS 이상: ${JSON.stringify(lateFps)}`);
    metrics.lateGame.hover = hover; metrics.lateGame.lateFps = lateFps; metrics.lateGame.labels = lateLabels;
    await page.mouse.move(720, 20);
    // 1,301년 시점에서 순위 클릭 → 문명 카드도 정상인지
    const aliveId = await page.evaluate(() => document.querySelector('#overview-view .rank-btn')?.dataset.civId);
    await page.click(`#overview-view .rank-btn[data-civ-id="${aliveId}"]`); await page.waitForTimeout(900);
    const card = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, name: document.querySelector('#civ-view .civ-name')?.textContent || '', status: document.querySelector('#civ-view .civ-status-badge')?.textContent || '' }));
    metrics.lateGame.card = card;
    assert(String(card.sel) === String(aliveId) && card.title === '문명 관찰' && card.status === '생존', `1,301년 문명 카드 상호작용 실패: ${JSON.stringify(card)}`);
    assertClean(qa, 'LONG-02');
    metrics.lateGame = { ...metrics.lateGame, preYear: pre.year, info, heap, lateFps, hover, card };
    return { year: info.year, active: info.active, totalCivs: info.totalCivs, dead: info.dead, events: info.events, types: info.types, historyLen: info.historyLen, chartN: info.chartN, chartMarkers: info.chartMarkers, chronDom: info.chronDom, heapUsedMB: heap.heapUsedMB, domNodes: heap.domNodes, lateFps, labels: { total: lateLabels.total, cityCount: lateLabels.cityCount, civCount: lateLabels.civCount }, hover: { rows: hover.rows, text: hover.text.slice(0, 70) } };
  });

  await test('PERF-02', '새 세계 5회 연속 생성 — 힙/DOM/리스너 안정, 누수 징후 없음, 오류 0', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 600 });
    try {
      const { page, qa, context } = s;
      const baseline = await getHeapAndDom(context, page);
      const baseListeners = await listenerSet(context, page);
      const seq = [];
      for (let i = 1; i <= 5; i += 1) {
        const prevSeed = await page.evaluate(() => window.__worldflow.seed);
        await page.click('#btn-new-world');
        await waitReady(page);
        await page.waitForTimeout(260);
        const st = await page.evaluate(() => ({ seed: window.__worldflow.seed, year: window.__worldflow.sim.year, playing: window.__worldflow.state.playing, loadingHidden: document.getElementById('map-loading').classList.contains('is-hidden'), busy: window.__worldflow.state.busy }));
        assert(st.seed !== prevSeed && st.loadingHidden && !st.busy && st.playing, `새 세계 #${i} 상태 이상: ${JSON.stringify(st)}`);
        const mem = await getHeapAndDom(context, page);
        seq.push({ i, seed: st.seed, year: st.year, ...mem });
      }
      const afterListeners = await listenerSet(context, page);
      await page.waitForTimeout(4400);
      const settled = await getHeapAndDom(context, page);
      const settledState = await page.evaluate(() => ({ toasts: document.querySelectorAll('.toast').length, seed: window.__worldflow.seed, year: window.__worldflow.sim.year, playing: window.__worldflow.state.playing }));
      // 리스너: window/document/canvas 각 타입별 개수 동일해야 함
      const sameListeners = JSON.stringify(baseListeners) === JSON.stringify(afterListeners);
      assert(sameListeners, `전역/캔버스 리스너 집합 변화: ${JSON.stringify(baseListeners)} → ${JSON.stringify(afterListeners)}`);
      const heapMax = Math.max(...seq.map((x) => x.heapUsedMB));
      const heapMin = Math.min(...seq.map((x) => x.heapUsedMB));
      assert(heapMax - baseline.heapUsedMB < 14, `새 세계 5회 후 힙 증가 과다: ${baseline.heapUsedMB}MB → 최대 ${heapMax}MB`);
      assert(heapMax - heapMin < 5, `새 세계마다 힙이 누적 증가: ${seq.map((x) => x.heapUsedMB).join('→')}MB`);
      assert(settled.heapUsedMB <= heapMax + 1.5, `정착 후 힙 증가: max ${heapMax}MB → ${settled.heapUsedMB}MB`);
      assert(seq.every((x) => x.domNodes > 1800 && x.domNodes < 6500), `DOM 노드 수 이상: ${seq.map((x) => x.domNodes).join(',')}`);
      assert(settled.domNodes > 1800 && settled.domNodes < 6500, `정착 DOM 노드 수 이상: ${settled.domNodes}`);
      assert(settledState.toasts === 0 && settledState.playing === true && settledState.year >= 100, `정착 상태 이상: ${JSON.stringify(settledState)}`);
      assertClean(qa, 'PERF-02');
      metrics.newWorlds = { baseline, seq, afterListeners, settled, settledState };
      return { baseline, heapMB: seq.map((x) => x.heapUsedMB), domNodes: seq.map((x) => x.domNodes), settled, listenerSetsStable: sameListeners };
    } finally { await s.close(); }
  });

  await test('PERF-03', '탭 숨김/복귀·메인스레드 2초 정지 후 연도 폭주 없음 (visibilitychange + dt 상한)', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: false, waitMs: 500 });
    try {
      const { page, qa } = s;
      await page.click('.speed-btn[data-speed="8"]'); await page.waitForTimeout(250);
      const before = await page.evaluate(() => ({ year: window.__worldflow.sim.year, speed: window.__worldflow.state.speed, playing: window.__worldflow.state.playing, acc: window.__worldflow.state.accumulator }));
      // 2초간 메인 스레드 정지(탭 정지/긴 프레임 재현) — 누적 폭주가 없어야 함(최대 프레임 dt 0.25초 → 4틱 + 여유)
      const jump = await page.evaluate(() => {
        const wf = window.__worldflow; const sim = wf.sim;
        const y0 = sim.year;
        const t0 = performance.now();
        while (performance.now() - t0 < 2000) { /* busy wait */ }
        return { y0 };
      });
      await page.waitForTimeout(120);
      const afterBlock = await page.evaluate(() => ({ year: window.__worldflow.sim.year, acc: window.__worldflow.state.accumulator }));
      const deltaAfterBlock = afterBlock.year - jump.y0;
      assert(deltaAfterBlock >= 0 && deltaAfterBlock <= 10, `2초 프레임 정지 후 연도 폭주: +${deltaAfterBlock}년 (8× 명목 2초=32년이면 폭주)`);
      // visibilitychange 이벤트 시뮬레이션: hidden→visible 전환에서 accumulator/lastTime 리셋, 연도 폭주 없음
      const vis = await page.evaluate(async () => {
        const wf = window.__worldflow; const sim = wf.sim;
        const origHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
        const origVis = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        const y0 = sim.year;
        document.dispatchEvent(new Event('visibilitychange'));
        const accAfterHide = wf.state.accumulator;
        await new Promise((r) => setTimeout(r, 900));
        const yHidden = sim.year;
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
        const accAfterShow = wf.state.accumulator;
        await new Promise((r) => setTimeout(r, 70));
        const yAfter70 = sim.year;
        await new Promise((r) => setTimeout(r, 900));
        const yAfter1s = sim.year;
        if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
        if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
        return { y0, yHidden, accAfterHide, accAfterShow, yAfter70, yAfter1s, jumpOnShow70ms: yAfter70 - yHidden, jumpInNext900ms: yAfter1s - yAfter70 };
      });
      assert(Math.abs(vis.accAfterShow) < 1e-6, `복귀 시 accumulator 미리셋: ${vis.accAfterShow}`);
      assert(vis.jumpOnShow70ms <= 6, `복귀 직후 연도 폭주: +${vis.jumpOnShow70ms}년`);
      assert(vis.jumpInNext900ms >= 6 && vis.jumpInNext900ms <= 24, `복귀 후 0.9초 진행량 이상: +${vis.jumpInNext900ms}년`);
      assertClean(qa, 'PERF-03');
      return { before, deltaAfterBlock, blocked2sNominal: 32, vis, note: '헤드리스에서는 실제 백그라운드 탭 숨김이 재현되지 않아 2초 메인스레드 정지 + visibilitychange 이벤트로 대체 검증' };
    } finally { await s.close(); }
  });

  // LONG-01/02에서 사용한 페이지 정리
  try { if (longState) await longState.close(); } catch (e) { /* ignore */ }
}

/* ── 4. 반응형 / 모바일 / 접근성 / 시각 결함 ───────────────────────────── */

async function measureLayout(page, opts = {}) {
  return page.evaluate(({ includeBanner }) => {
    const R = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { left: +r.left.toFixed(1), top: +r.top.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1), width: +r.width.toFixed(1), height: +r.height.toFixed(1) }; };
    const visible = (el) => { const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05 && r.width > 0 && r.height > 0; };
    const wf = window.__worldflow, sim = wf.sim, r = wf.state.renderer, canvas = document.getElementById('world-canvas'), cr = canvas.getBoundingClientRect();
    // 실제로 보이는 도크 자식(힌트/도구 독)만 사용. includeBanner면 활성 도구 배너도 가림 요소로 포함.
    const dockChildren = [...document.querySelectorAll('.dock-wrap > *')].filter(visible).map((el) => { const q = el.getBoundingClientRect(); return { cls: el.className, left: q.left, top: q.top, right: q.right, bottom: q.bottom }; });
    const occluders = dockChildren.slice();
    const bannerEl = document.getElementById('tool-banner');
    if (includeBanner && bannerEl && visible(bannerEl)) {
      const q = bannerEl.getBoundingClientRect();
      occluders.push({ cls: 'tool-banner', left: q.left, top: q.top, right: q.right, bottom: q.bottom });
    }
    const inDock = (x, y) => occluders.some((d) => x >= d.left && x <= d.right && y >= d.top && y <= d.bottom);
    let owned = 0, coveredOwned = 0, land = 0, coveredLand = 0;
    for (let y = 0; y < 104; y += 1) for (let x = 0; x < 168; x += 1) {
      const p = r.tileToScreen(x, y); const cx = cr.left + p.x, cy = cr.top + p.y;
      if (cx < cr.left || cx > cr.right || cy < cr.top || cy > cr.bottom) continue;
      const own = sim.tileOwner[y * 168 + x];
      if (wf.state.world.land[y * 168 + x]) { land += 1; if (inDock(cx, cy)) coveredLand += 1; }
      if (own >= 0) { owned += 1; if (inDock(cx, cy)) coveredOwned += 1; }
    }
    const citiesUnderDock = [];
    sim.cities.forEach((c) => {
      if (!c || c.alive === false) return;
      const p = r.tileToScreen(c.x, c.y); const cx = cr.left + p.x, cy = cr.top + p.y;
      if (cx >= cr.left && cx <= cr.right && cy >= cr.top && cy <= cr.bottom && inDock(cx, cy)) {
        const civ = sim.getCiv(c.ownerId);
        citiesUnderDock.push({ name: c.name, owner: civ?.name || '', ownerId: c.ownerId, capital: civ && civ.capitalCityId === c.id, x: Math.round(cx), y: Math.round(cy) });
      }
    });
    // 월드 경계는 카메라 기준으로 정확히 계산한다(비대칭 inset에서 cam.x/cam.y가 월드 중심에서 이동하므로
    // 과거 "화면 중심 ± W*z/2" 공식은 부정확). _worldToScreen(0,0) = (0 - cam.x)*z + viewW/2.
    const z = r.cam.zoom || 0;
    const wl = cr.left + r.viewW / 2 - r.cam.x * z;
    const wt = cr.top + r.viewH / 2 - r.cam.y * z;
    const world = { left: +wl.toFixed(1), right: +(wl + r.W * z).toFixed(1), top: +wt.toFixed(1), bottom: +(wt + r.H * z).toFixed(1) };
    world.width = +(world.right - world.left).toFixed(1); world.height = +(world.bottom - world.top).toFixed(1);
    const worldOccluderHits = occluders.filter((d) => !(world.right <= d.left || d.right <= world.left || world.bottom <= d.top || d.bottom <= world.top)).map((d) => d.cls);
    // 상호작용 컨트롤: 뷰포트 내, 최소 24px, 자신의 박스에 라벨이 잘리지 않고, 중심 hit-test 가능
    const controls = ['#btn-play', '.speed-btn[data-speed="1"]', '.speed-btn[data-speed="8"]', '.tool-btn[data-tool="bless"]', '.tool-btn[data-tool="seed"]', '#btn-zoom-in', '#btn-zoom-out', '#btn-reset-view', '#btn-labels', '#btn-help', '#btn-new-world'];
    const controlInfo = {};
    const problems = [];
    for (const sel of controls) {
      const el = document.querySelector(sel);
      if (!el || !visible(el)) { problems.push(`${sel}: not visible`); continue; }
      const q = el.getBoundingClientRect();
      const hit = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2);
      const insideViewport = q.left >= -0.5 && q.top >= -0.5 && q.right <= innerWidth + 0.5 && q.bottom <= innerHeight + 0.5;
      const labelClipped = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
      const hitOk = hit && (hit === el || el.contains(hit));
      controlInfo[sel] = { w: +q.width.toFixed(1), h: +q.height.toFixed(1), insideViewport, hitOk, labelClipped };
      if (!insideViewport) problems.push(`${sel}: viewport 밖`);
      if (q.width < 24 || q.height < 24) problems.push(`${sel}: 타깃 ${Math.round(q.width)}×${Math.round(q.height)} < 24`);
      if (!hitOk) problems.push(`${sel}: 중심이 다른 요소(${hit?.id || hit?.className || hit?.tagName})에 가려짐`);
      if (labelClipped) problems.push(`${sel}: 라벨 잘림(${el.scrollWidth}>${el.clientWidth} 또는 ${el.scrollHeight}>${el.clientHeight})`);
    }
    const mobileTabsVisible = !!document.querySelector('#mobile-tabs') && visible(document.querySelector('#mobile-tabs'));
    const panels = { chronicle: R('#chronicle-panel'), overview: R('#overview-panel'), mapStage: R('#map-stage'), topbar: R('#topbar'), workspace: R('#workspace'), timeline: R('#timeline'), flow: R('.flow-panel'), transport: R('.transport'), mobileTabs: R('#mobile-tabs'), dock: R('.dock-wrap'), toolDock: R('#tool-dock'), dockHint: R('#dock-hint') };

    // 라벨 충돌 회피 계획 검증(Dev-R 통합 라벨 배치): 배치된 라벨끼리/뷰포트/오버레이 겹침 여부
    const labels = (() => {
      try {
        const plan = r._labelPlan;
        if (!plan) return { available: false };
        const rects = [
          ...(plan.cityLabels || []).map((l) => ({ kind: 'city', label: l.text, x: l.x, y: l.y, w: l.w, h: l.h })),
          ...(plan.civNames || []).map((l) => ({ kind: 'civ', label: (l.chars || []).join(''), x: l.x, y: l.y, w: l.w, h: l.h })),
        ];
        const overlaps = [];
        for (let i = 0; i < rects.length; i += 1) for (let j = i + 1; j < rects.length; j += 1) {
          const a = rects[i], b = rects[j];
          if (!(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y)) overlaps.push([a.label, b.label]);
        }
        const outOfView = rects.filter((a) => a.x < -0.5 || a.y < -0.5 || a.x + a.w > r.viewW + 0.5 || a.y + a.h > r.viewH + 0.5).map((a) => a.label);
        const overlays = typeof r._getOverlayRects === 'function' ? r._getOverlayRects() : [];
        const overlayHits = [];
        for (const a of rects) for (const o of overlays) {
          if (!(a.x + a.w <= o.x || o.x + o.w <= a.x || a.y + a.h <= o.y || o.y + o.h <= a.y)) { overlayHits.push(a.label); break; }
        }
        return { available: true, total: rects.length, cityCount: (plan.cityLabels || []).length, civCount: (plan.civNames || []).length, overlapCount: overlaps.length, overlapSamples: overlaps.slice(0, 5), outOfViewCount: outOfView.length, outOfView: outOfView.slice(0, 5), overlayHitCount: overlayHits.length, overlayHits: overlayHits.slice(0, 5) };
      } catch (err) { return { available: false, error: String(err && err.message || err) }; }
    })();

    // 모바일 차트 범례(L-02): 상위 5개 + "+N" 및 컨테이너 내 실제 표시(clip) 여부
    const legendEl = document.getElementById('flow-legend');
    let legend = null;
    if (legendEl) {
      const lcs = getComputedStyle(legendEl);
      const lr = legendEl.getBoundingClientRect();
      const chips = [...legendEl.querySelectorAll('.legend-chip')].map((el) => {
        const q = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const vis = cs.display !== 'none' && cs.visibility !== 'hidden' && q.width > 0 && q.height > 0;
        return { text: el.textContent.trim(), more: el.classList.contains('is-more'), visible: vis, clipped: vis && (q.left < lr.left - 0.5 || q.right > lr.right + 0.5), width: +q.width.toFixed(1) };
      });
      legend = { display: lcs.display, visible: lcs.display !== 'none' && lcs.visibility !== 'hidden' && lr.width > 0, container: { left: +lr.left.toFixed(1), right: +lr.right.toFixed(1), width: +lr.width.toFixed(1) }, chips, visibleCount: chips.filter((c) => c.visible).length, clippedCount: chips.filter((c) => c.visible && c.clipped).length, moreText: (chips.find((c) => c.more) || {}).text || '' };
    }

    return {
      viewport: [innerWidth, innerHeight], doc: { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, bodySw: document.body.scrollWidth, bodySh: document.body.scrollHeight },
      rects: panels, mobileTabsVisible, controls: controlInfo, controlProblems: problems, dockChildren, occluders,
      dockOcclusion: { owned, coveredOwned, ownedPct: owned ? +((coveredOwned / owned) * 100).toFixed(1) : 0, land, coveredLand, landPct: land ? +((coveredLand / land) * 100).toFixed(1) : 0, citiesUnderDock },
      world, worldOccluderHits, labels, legend,
      canvas: { left: +cr.left.toFixed(1), top: +cr.top.toFixed(1), right: +cr.right.toFixed(1), bottom: +cr.bottom.toFixed(1), width: +cr.width.toFixed(1), height: +cr.height.toFixed(1) },
      fitZoom: +r.fitZoom.toFixed(3), fitInsets: r.fitInsets ? { top: r.fitInsets.top, right: r.fitInsets.right, bottom: r.fitInsets.bottom, left: r.fitInsets.left } : null,
      fitRect: r.fitRect ? { x: +r.fitRect.x.toFixed(1), y: +r.fitRect.y.toFixed(1), w: +r.fitRect.w.toFixed(1), h: +r.fitRect.h.toFixed(1) } : null,
      zoomLabel: document.getElementById('zoom-level').textContent,
      flowCanvas: { w: document.getElementById('flow-canvas').clientWidth, h: document.getElementById('flow-canvas').clientHeight },
      activeCivs: sim.getActiveCivs().length, year: sim.year,
    };
  }, { includeBanner: !!opts.includeBanner });
}

const viewMetrics = {};

async function testLayoutViewport(name, { width, height, mobile, dpr, screenshot, pause = true }) {
  const s = await openPage({ width, height, mobile, dpr, pause, waitMs: 650 });
  try {
    const { page, qa } = s;
    if (!mobile) await page.mouse.move(Math.round(width / 2), 4);
    const m = await measureLayout(page);
    const v = m.viewport;
    assert(m.doc.sw <= v[0] + 1 && m.doc.bodySw <= v[0] + 1, `가로 문서 넘침: scrollWidth=${m.doc.sw}/${m.doc.bodySw}, innerWidth=${v[0]}`);
    assert(m.doc.sh <= v[1] + 1 && m.doc.bodySh <= v[1] + 1, `세로 문서 넘침: scrollHeight=${m.doc.sh}/${m.doc.bodySh}, innerHeight=${v[1]}`);
    const T = m.rects.topbar, W = m.rects.workspace, TL = m.rects.timeline, S = m.rects.mapStage, MT = m.rects.mobileTabs;
    assert(T && W && TL && S, '핵심 레이아웃 요소 누락');
    assert(T.top >= -0.5 && T.left >= -0.5 && T.right <= v[0] + 0.5, `topbar 뷰포트 이탈: ${JSON.stringify(T)}`);
    assert(T.bottom <= W.top + 1.5, `topbar/workspace 수직 겹침: topbar.bottom=${T.bottom}, workspace.top=${W.top}`);
    assert(W.bottom <= TL.top + 1.5, `workspace/timeline 겹침: workspace.bottom=${W.bottom}, timeline.top=${TL.top}`);
    assert(TL.bottom <= v[1] + 1, `timeline 뷰포트 이탈: ${TL.bottom} > ${v[1]}`);
    assert(S.width >= 300 && S.height >= (mobile && width > height ? 150 : 280), `지도 스테이지가 너무 작음: ${S.width}×${S.height}`);
    assert(m.canvas.width > 250 && m.canvas.height > 150, `캔버스 크기 이상: ${JSON.stringify(m.canvas)}`);
    assert(m.flowCanvas.w > 200 && m.flowCanvas.h > 40, `차트 캔버스 크기 이상: ${JSON.stringify(m.flowCanvas)}`);
    // 타임라인 내부 구성 요소
    for (const [k, rr] of [['transport', m.rects.transport], ['flow', m.rects.flow]]) {
      assert(rr && rr.top >= TL.top - 1.5 && rr.bottom <= TL.bottom + 1.5 && rr.left >= -1 && rr.right <= v[0] + 1, `${k}가 timeline 밖: ${JSON.stringify(rr)} vs ${JSON.stringify(TL)}`);
    }
    assert(m.controlProblems.length === 0, `컨트롤 문제: ${m.controlProblems.join('; ')}`);
    assert(m.worldOccluderHits.length === 0, `월드 영역이 도크/오버레이와 겹침: ${JSON.stringify({ world: m.world, hits: m.worldOccluderHits, occluders: m.occluders })}`);
    assert(m.labels && m.labels.available && m.labels.total > 0, `지도 라벨 배치 계획이 없음: ${JSON.stringify(m.labels)}`);
    assert(m.labels.overlapCount === 0 && m.labels.outOfViewCount === 0 && m.labels.overlayHitCount === 0, `지도 라벨 충돌/이탈/오버레이 겹침: ${JSON.stringify(m.labels)}`);
    if (mobile) {
      assert(m.mobileTabsVisible && MT, '모바일 하단 탭 미표시');
      assert(TL.bottom <= MT.top + 1.5, `timeline/모바일탭 겹침: ${TL.bottom} > ${MT.top}`);
      assert(MT.bottom <= v[1] + 1, `모바일탭 뷰포트 이탈: ${MT.bottom}`);
      assert(m.rects.dock.left >= -1 && m.rects.dock.right <= v[0] + 1, '모바일 도크 가로 이탈');
    } else {
      assert(!m.mobileTabsVisible, '데스크톱에서 모바일 탭이 보임');
      const C = m.rects.chronicle, O = m.rects.overview;
      assert(C && O && C.left >= -0.5 && C.top >= W.top - 1 && C.bottom <= W.bottom + 1 && C.width >= 220, `연대기 패널 레이아웃 이상: ${JSON.stringify(C)}`);
      assert(O && O.right <= v[0] + 0.5 && O.top >= W.top - 1 && O.bottom <= W.bottom + 1 && O.width >= 250, `총람 패널 레이아웃 이상: ${JSON.stringify(O)}`);
      assert(C.right <= S.left + 1 && S.right <= O.left + 1, `3열 겹침: C.right=${C.right}, S.left=${S.left}, S.right=${S.right}, O.left=${O.left}`);
    }
    if (screenshot) {
      if (!mobile) await page.mouse.move(Math.round(width / 2), 4);
      await shot(page, screenshot);
    }
    assertClean(qa, `LAYOUT ${name}`);
    viewMetrics[name] = m;
    return { viewport: v, doc: m.doc, rects: m.rects, canvas: m.canvas, world: m.world, worldOccluderHits: m.worldOccluderHits, fitInsets: m.fitInsets, fitRect: m.fitRect, fitZoom: m.fitZoom, dockOcclusion: m.dockOcclusion, labels: m.labels, legend: m.legend, activeCivs: m.activeCivs, flowCanvas: m.flowCanvas, controls: Object.fromEntries(Object.entries(m.controls).map(([k, x]) => [k, `${Math.round(x.w)}×${Math.round(x.h)}`])) };
  } finally { await s.close(); }
}

async function testResponsiveA11yVisual() {
  section('4. 반응형 / 모바일 / 접근성 / 시각 리뷰 검증');

  await test('A11Y-01', '접근성 구조 — 중복 id 0, 버튼 접근 이름, 캔버스 role/aria/대체텍스트, 랜드마크, 명암비 샘플', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 650 });
    try {
      const { page, qa } = s;
      const r = await page.evaluate(() => {
        const ids = [...document.querySelectorAll('[id]')].map((e) => e.id);
        const dup = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
        const interactive = [...document.querySelectorAll('button, a[href], [role="button"]')].filter((e) => e.offsetParent !== null || e === document.activeElement);
        const unnamed = interactive.filter((e) => !(e.getAttribute('aria-label') || e.innerText.trim() || e.getAttribute('title'))).map((e) => e.outerHTML.slice(0, 100));
        const cv = document.getElementById('world-canvas'); const sum = document.getElementById('canvas-summary'); const fc = document.getElementById('flow-canvas'); const dlg = document.getElementById('help-dialog');
        const helpHidden = document.getElementById('help-modal').hidden;
        // 명암비 샘플 (DOM 근사: 조상 배경색 합성, 불투명 배경 만나면 중단)
        const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[ ,/]+/).map(Number); return [p[0], p[1], p[2], p[3] ?? 1]; };
        const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const blend = (fg, bg) => { const a = fg[3]; return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1]; };
        const bgOf = (el) => { const layers = []; for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c && c[3] > 0) layers.push(c); if (c && c[3] >= 0.99) break; } let base = [10, 25, 34, 1]; for (let i = layers.length - 1; i >= 0; i -= 1) base = blend(layers[i], base); return base; };
        const sels = ['.brand-sub', '.chron-text', '.chron-meta', '.chron-tag', '.key-hints', '.tm-speed', '.flow-sub', '.stat-label', '.sec-note', '.ov-foot', '.rank-era', '.panel-count', '.tool-cost', '.dock-hint', '.dock-hint span'];
        const contrast = [];
        for (const sel of sels) {
          const el = document.querySelector(sel); if (!el) continue;
          const cs = getComputedStyle(el); const bg = bgOf(el); const fg = blend(parse(cs.color), bg); const l1 = lum(fg), l2 = lum(bg);
          contrast.push({ sel, fontSize: cs.fontSize, color: cs.color, ratio: +(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05))).toFixed(2) });
        }
        // 모달 ARIA는 열지 않고 속성만 확인
        const modalAttrs = { role: dlg.getAttribute('role'), ariaModal: dlg.getAttribute('aria-modal'), labelledby: dlg.getAttribute('aria-labelledby'), describedby: dlg.getAttribute('aria-describedby') };
        return {
          dup, unnamed, interactiveCount: interactive.length,
          htmlLang: document.documentElement.lang, title: document.title,
          canvas: { role: cv.getAttribute('role'), tabindex: cv.getAttribute('tabindex'), label: cv.getAttribute('aria-label'), describedby: cv.getAttribute('aria-describedby'), summaryId: sum?.id, summary: sum?.textContent || '', summaryMatches: (cv.getAttribute('aria-describedby') || '').split(/\s+/).every((id) => !!document.getElementById(id) && document.getElementById(id).textContent.trim().length > 10) },
          flowCanvas: { role: fc.getAttribute('role'), label: fc.getAttribute('aria-label') || '' },
          modalAttrs, modalTargetsExist: ['help-title', 'help-lead'].every((id) => !!document.getElementById(id) && document.getElementById(id).textContent.trim().length > 0),
          navLabels: [...document.querySelectorAll('nav, main, header, aside, footer')].map((e) => e.getAttribute('aria-label') || '').filter(Boolean),
          toolDock: { role: document.getElementById('tool-dock').getAttribute('role'), ariaLabel: document.getElementById('tool-dock').getAttribute('aria-label') || '' },
          contrast,
        };
      });
      assertEq(r.dup.length, 0, `중복 id: ${r.dup.join(',')}`); assertEq(r.unnamed.length, 0, `접근 이름 없는 컨트롤: ${r.unnamed.join(' / ')}`);
      assertEq(r.htmlLang, 'ko', 'html lang'); assert(r.title.includes('세계의 흐름'), 'title');
      assert(r.canvas.role === 'img' && r.canvas.tabindex === '0' && r.canvas.label.length > 10 && r.canvas.describedby === 'canvas-summary' && r.canvas.summaryMatches && r.canvas.summary.includes('생존 문명'), `지도 캔버스 접근성 이상: ${JSON.stringify(r.canvas)}`);
      assert(r.flowCanvas.role === 'img' && r.flowCanvas.label.includes('문명의 흐름') && r.flowCanvas.label.includes('문명의 흐름') && r.flowCanvas.label.includes('가장 큰 비중'), `차트 캔버스 접근성 이상: ${r.flowCanvas.label}`);
      assert(r.modalAttrs.role === 'dialog' && r.modalAttrs.ariaModal === 'true' && r.modalAttrs.labelledby === 'help-title' && r.modalAttrs.describedby === 'help-lead' && r.modalTargetsExist, `모달 ARIA 이상: ${JSON.stringify(r.modalAttrs)}`);
      assert(r.navLabels.length >= 4, `랜드마크 라벨 부족: ${JSON.stringify(r.navLabels)}`);
      assert(r.toolDock.role === 'toolbar' && r.toolDock.ariaLabel === '섭리 도구', '도구 독 toolbar');
      assert(r.contrast.length >= 10 && r.contrast.every((c) => c.ratio >= 4.5), `명암비 4.5 미만: ${JSON.stringify(r.contrast.filter((c) => c.ratio < 4.5))}`);
      assertClean(qa, 'A11Y-01');
      metrics.contrast = r.contrast;
      return { interactiveCount: r.interactiveCount, dupIds: r.dup.length, unnamed: r.unnamed.length, canvas: r.canvas, flowCanvasLabel: r.flowCanvas.label.slice(0, 90), modalAttrs: r.modalAttrs, contrastMin: r.contrast.reduce((a, b) => a.ratio <= b.ratio ? a : b, r.contrast[0]), contrast: r.contrast };
    } finally { await s.close(); }
  });

  await test('A11Y-02', '키보드 — 스킵 링크 → 캔버스 포커스, Tab 순서, 포커스 링(2px solid), 지도 컨트롤 도달', async () => {
    // 주의: 어떤 클릭도 하기 전(포커스가 body인) 새 페이지에서 첫 Tab을 눌러야 스킵 링크가 첫 포커스가 된다.
    const s = await openPage({ width: 1440, height: 900, pause: false, waitMs: 650 });
    try {
      const { page, qa } = s;
      // 첫 Tab: 스킵 링크가 화면 안으로 슬라이드
      await page.keyboard.press('Tab'); await page.waitForTimeout(320);
      const skip = await page.evaluate(() => { const e = document.activeElement; const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return { cls: e.className, text: e.textContent.trim(), rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) }, outline: `${cs.outlineStyle} ${cs.outlineWidth}` }; });
      assert(skip.cls.includes('skip-link') && skip.text === '지도로 건너뛰기', `첫 Tab 포커스가 스킵 링크가 아님: ${JSON.stringify(skip)}`);
      assert(skip.rect.top >= 0 && skip.rect.left >= 0, `스킵 링크가 포커스 시 화면 밖: ${JSON.stringify(skip.rect)}`);
      await page.keyboard.press('Enter'); await page.waitForTimeout(200);
      const onCanvas = await page.evaluate(() => { const e = document.activeElement; const cs = getComputedStyle(e); return { id: e.id, hash: location.hash, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor }; });
      assert(onCanvas.id === 'world-canvas' && onCanvas.hash === '#world-canvas', `스킵 링크가 캔버스로 포커스 이동하지 않음: ${JSON.stringify(onCanvas)}`);
      assert(onCanvas.outlineStyle === 'solid' && parseFloat(onCanvas.outlineWidth) >= 2, `캔버스 포커스 링 미표시: ${JSON.stringify(onCanvas)}`);
      // Tab 순서: 스킵 링크가 첫 번째, 자연 탭 순서에 지도 컨트롤/도구 독/타임라인 포함
      const order = await page.evaluate(() => {
        const tabbables = [...document.querySelectorAll('a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter((e) => { const cs = getComputedStyle(e); const r = e.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0 && !e.closest('[hidden]'); });
        const idx = (sel) => tabbables.findIndex((e) => e.matches(sel));
        return { count: tabbables.length, first: tabbables[0]?.className || tabbables[0]?.id, firstId: tabbables[0]?.id || '', idxNew: idx('#btn-new-world'), idxHelp: idx('#btn-help'), idxZoomIn: idx('#btn-zoom-in'), idxToolBless: idx('.tool-btn[data-tool="bless"]'), idxPlay: idx('#btn-play'), idxSpeed1: idx('.speed-btn[data-speed="1"]'), chronCount: tabbables.filter((e) => e.matches('.chron-btn')).length };
      });
      assert(order.idxNew >= 0 && order.idxHelp > order.idxNew && order.idxZoomIn > order.idxHelp && order.idxToolBless > order.idxZoomIn && order.idxPlay > order.idxToolBless && order.idxSpeed1 > order.idxPlay, `자연 탭 순서 이상: ${JSON.stringify(order)}`);
      assert(order.chronCount > 10, '연대기 항목이 탭 순서에 없음');
      // 캔버스에서 Tab → DOM 순서상 다음 포커스 요소(.map-mode의 #btn-labels)로 이동 + 링 유지
      await page.keyboard.press('Tab'); await page.waitForTimeout(100);
      const next1 = await page.evaluate(() => { const e = document.activeElement; const cs = getComputedStyle(e); return { id: e.id, outline: `${cs.outlineStyle} ${cs.outlineWidth}` }; });
      assert(next1.id === 'btn-labels' && next1.outline.startsWith('solid') && parseFloat(next1.outline.split(' ')[1]) >= 2, `캔버스 다음 Tab 포커스/링 이상: ${JSON.stringify(next1)}`);
      // 다음 버튼들(지도 컨트롤)도 포커스 링 유지
      const ringSeq = [next1];
      const expectSeq = ['btn-zoom-in', 'btn-zoom-out', 'btn-reset-view'];
      for (let i = 0; i < 3; i += 1) { await page.keyboard.press('Tab'); await page.waitForTimeout(60); const x = await page.evaluate(() => { const e = document.activeElement; const cs = getComputedStyle(e); return { id: e.id, outline: `${cs.outlineStyle} ${cs.outlineWidth}` }; }); ringSeq.push(x); assertEq(x.id, expectSeq[i], `Tab 순서 ${i + 1}`); }
      assert(ringSeq.every((x) => x.outline.startsWith('solid') && parseFloat(x.outline.split(' ')[1]) >= 2), `연속 포커스 링 누락: ${JSON.stringify(ringSeq)}`);
      // Esc/모달 등은 다른 테스트에서 검증. 단축키 F/L/?/Space/1-4는 각 테스트에서 실제 키로 검증됨.
      assertClean(qa, 'A11Y-02');
      return { skipLink: skip, onCanvas, tabOrder: order, ringSeq };
    } finally { await s.close(); }
  });

  await test('A11Y-03', 'prefers-reduced-motion — CSS 애니메이션/전환 최소화 + 렌더러 감속 모드', async () => {
    const s = await openPage({ width: 1440, height: 900, paused: false, pause: true, reducedMotion: 'reduce', waitMs: 600 });
    try {
      const { page, qa } = s;
      const r = await page.evaluate(() => ({ mq: matchMedia('(prefers-reduced-motion: reduce)').matches, rm: window.__worldflow.state.renderer.reducedMotion, dockAnim: getComputedStyle(document.getElementById('tool-dock')).animationDuration, speedTrans: getComputedStyle(document.querySelector('.speed-btn')).transitionDuration, panelAnim: getComputedStyle(document.getElementById('chronicle-panel')).animationDuration }));
      assert(r.mq === true && r.rm === true, `reduced-motion 감지 실패: ${JSON.stringify(r)}`);
      const parseMs = (s) => /ms$/.test(s) ? parseFloat(s) : parseFloat(s) * 1000;
      assert(parseMs(r.dockAnim) <= 1 && parseMs(r.speedTrans) <= 1 && parseMs(r.panelAnim) <= 1, `reduced-motion에서 CSS 애니메이션/전환이 줄지 않음: ${JSON.stringify(r)}`);
      // 감속 모드에서도 도구 효과는 생성되되 파티클 수가 일반(24/프레임)보다 적음 — 최소한 오류 없이 동작 확인
      await page.click('.tool-btn[data-tool="bless"]'); await page.waitForTimeout(120);
      await clickTile(page, 'civ', { civId: 1 });
      await page.waitForTimeout(500);
      const fx = await page.evaluate(() => ({ kinds: window.__worldflow.state.renderer.effects.map((e) => e.kind), particles: window.__worldflow.state.renderer.particles.length, tool: window.__worldflow.state.activeTool }));
      assert(fx.kinds.includes('bless') && fx.particles > 0 && fx.tool === null, `감속 모드 섭리 효과 이상: ${JSON.stringify(fx)}`);
      assertClean(qa, 'A11Y-03');
      return { css: r, effect: fx, note: 'JS 캔버스 이펙트는 완전 제거 대신 파티클 스폰율을 낮추고 카메라 트윈을 단축(0.25s)함' };
    } finally { await s.close(); }
  });

  // ── 레이아웃 매트릭스 ────────────────────────────────────────────────
  await test('LAYOUT-1440', '레이아웃 1440×900(기준) — 가로 넘침 0, HUD/지도/패널/타임라인 배치, inset 0(월드 축소 없음), 컨트롤 사용 가능', async () => {
    const d = await testLayoutViewport('1440', { width: 1440, height: 900, mobile: false, dpr: 1, screenshot: null });
    const fi = d.fitInsets || {};
    assert(fi.top === 0 && fi.right === 0 && fi.bottom === 0 && fi.left === 0, `1440×900 기준 화면에서 fitInsets가 0이 아님(불필요한 월드 축소/이동): ${JSON.stringify(fi)}`);
    assert(d.dockOcclusion.citiesUnderDock.length === 0 && d.dockOcclusion.coveredOwned === 0, `1440×900 기준 화면 도크 가림: ${JSON.stringify(d.dockOcclusion)}`);
    return d;
  });
  await test('LAYOUT-1280', '레이아웃 1280×720 — 가로 넘침 0, 컨트롤/타임라인 사용 가능, 밀집도', async () => {
    return testLayoutViewport('1280', { width: 1280, height: 720, mobile: false, dpr: 1, screenshot: '02-desktop-1280-main.png' });
  });
  await test('LAYOUT-1920', '레이아웃 1920×1080 — 가로 넘침 0, 확장 배치, 컨트롤 사용 가능', async () => {
    return testLayoutViewport('1920', { width: 1920, height: 1080, mobile: false, dpr: 1, screenshot: '03-desktop-1920-main.png' });
  });
  await test('LAYOUT-1024', '레이아웃 1024×768(태블릿) — 3열 유지, 가로 넘침 0, 컨트롤 사용 가능', async () => {
    return testLayoutViewport('1024', { width: 1024, height: 768, mobile: false, dpr: 1, screenshot: '11-tablet-1024.png' });
  });
  await test('LAYOUT-390', '레이아웃 390×844(모바일 DPR2) — 가로 넘침 0, 하단 탭/지도/타임라인 배치, 범례 5개+“+N”', async () => {
    const d = await testLayoutViewport('390', { width: 390, height: 844, mobile: true, dpr: 2, screenshot: '12-mobile-390-main.png' });
    const lg = d.legend;
    assert(lg && lg.visible, `390 모바일 차트 범례가 보이지 않음: ${JSON.stringify(lg)}`);
    const named = lg.chips.filter((c) => c.visible && !c.more);
    const expectChips = Math.min(5, d.activeCivs);
    assertEq(named.length, expectChips, '모바일 범례 표시 문명 칩 수(최대 5)');
    if (d.activeCivs > expectChips) assertEq(lg.moreText, `+${d.activeCivs - expectChips}`, '모바일 범례 초과 표시(+N)');
    assertEq(lg.clippedCount, 0, `모바일 범례 칩이 컨테이너 밖으로 잘림: ${JSON.stringify(lg)}`);
    return d;
  });
  await test('LAYOUT-360', '레이아웃 360×780(소형 모바일 DPR2) — 가로 넘침 0, 컨트롤/차트/탭 사용 가능, 범례 5개+“+N”', async () => {
    const d = await testLayoutViewport('360', { width: 360, height: 780, mobile: true, dpr: 2, screenshot: '17-mobile-360-main.png' });
    const lg = d.legend;
    assert(lg && lg.visible, `360 모바일 차트 범례가 보이지 않음: ${JSON.stringify(lg)}`);
    const named = lg.chips.filter((c) => c.visible && !c.more);
    const expectChips = Math.min(5, d.activeCivs);
    assertEq(named.length, expectChips, '360 범례 표시 문명 칩 수(최대 5)');
    if (d.activeCivs > expectChips) assertEq(lg.moreText, `+${d.activeCivs - expectChips}`, '360 범례 초과 표시(+N)');
    assertEq(lg.clippedCount, 0, `360 범례 칩이 컨테이너 밖으로 잘림: ${JSON.stringify(lg)}`);
    return d;
  });
  await test('LAYOUT-844L', '레이아웃 844×390(가로 모바일 DPR2) — 가로 넘침 0, 기본 컨트롤/타임라인/탭 접근', async () => {
    return testLayoutViewport('844L', { width: 844, height: 390, mobile: true, dpr: 2, screenshot: '16-landscape-844x390.png' });
  });

  // ── 발견 결함 재현 테스트 (도크/가로/툴팁/도움말) ────────────────────
  await test('DOCK-1280', '1280×720 도구 독·활성 배너가 남쪽 영토/도시(수도 포함)를 가리지 않고 월드와 겹치지 않아야 함', async () => {
    const m = viewMetrics['1280'];
    assert(m, 'LAYOUT-1280 측정값 없음');
    const o = m.dockOcclusion;
    metrics.dock1280 = { base: { ...o, worldOccluderHits: m.worldOccluderHits, fitInsets: m.fitInsets, world: m.world, dock: m.dockChildren } };
    assert(o.citiesUnderDock.length === 0 && o.ownedPct < 5 && m.worldOccluderHits.length === 0, `1280×720 기본 화면에서 도구 독이 살아있는 도시 ${o.citiesUnderDock.length}곳(${o.citiesUnderDock.map((c) => c.name + (c.capital ? '·수도' : '')).join(', ')})과 영토 타일 ${o.coveredOwned}/${o.owned}(${o.ownedPct}%)을 가리거나 월드와 겹침(${m.worldOccluderHits.join(',')}). 도구 독 rect=${JSON.stringify(viewMetrics['1280'].dockChildren)} world=${JSON.stringify(m.world)}`);
    // 활성 도구(상단 배너 + 하단 도크) 상태도 같은 기준으로 검증하고 스크린샷으로 남긴다.
    const s = await openPage({ width: 1280, height: 720, pause: true, waitMs: 500 });
    let active;
    try {
      const { page, qa } = s;
      await page.click('.tool-btn[data-tool="bless"]');
      await page.waitForFunction(() => window.__worldflow.state.activeTool === 'bless' && !document.getElementById('tool-banner').hidden, null, { timeout: 1800 });
      await page.waitForTimeout(420);
      const am = await measureLayout(page, { includeBanner: true });
      active = { occlusion: am.dockOcclusion, worldOccluderHits: am.worldOccluderHits, fitInsets: am.fitInsets, world: am.world, occluders: am.occluders, fitZoom: am.fitZoom };
      await shot(page, '02b-desktop-1280-tool-active.png');
      assertClean(qa, 'DOCK-1280 active');
    } finally { await s.close(); }
    metrics.dock1280.active = active;
    const ao = active.occlusion;
    assert(ao.citiesUnderDock.length === 0 && ao.ownedPct < 5 && active.worldOccluderHits.length === 0, `1280×720 도구 활성(배너+도크) 화면에서 도시 ${ao.citiesUnderDock.length}곳(${ao.citiesUnderDock.map((c) => c.name + (c.capital ? '·수도' : '')).join(', ')})·영토 ${ao.coveredOwned}/${ao.owned}(${ao.ownedPct}%)가 가려지거나 월드와 겹침(${active.worldOccluderHits.join(',')}): world=${JSON.stringify(active.world)} occluders=${JSON.stringify(active.occluders)}`);
    return { occlusion: o, active: { occlusion: ao, worldOccluderHits: active.worldOccluderHits, fitInsets: active.fitInsets } };
  });

  await test('DOCK-LAND-844', '844×390 가로 모바일 — 도크/배너가 지도 영토·도시를 가리지 않고 도구 선택 후 조준 가능해야 함', async () => {
    const m = viewMetrics['844L'];
    assert(m, 'LAYOUT-844L 측정값 없음');
    const base = m.dockOcclusion;
    const baseFi = m.fitInsets || {};
    metrics.dock844L = { base: { ...base, worldOccluderHits: m.worldOccluderHits, fitInsets: m.fitInsets, world: m.world } };
    // 활성 도구 상태에서 배너+도크가 지도 월드 영역을 얼마나 가리는지 계산
    const s = await openPage({ width: 844, height: 390, mobile: true, dpr: 2, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const tb = await page.locator('.tool-btn[data-tool="bless"]').boundingBox();
      await page.touchscreen.tap(tb.x + tb.width / 2, tb.y + tb.height / 2); await page.waitForTimeout(300);
      const worldPass = viewMetrics['844L'].world;
      const active = await page.evaluate((world) => {
        const R = (sel) => { const el = document.querySelector(sel); const q = el.getBoundingClientRect(); return { left: q.left, top: q.top, right: q.right, bottom: q.bottom, width: q.width, height: q.height }; };
        const banner = R('#tool-banner'); const toolDock = R('#tool-dock'); const hint = getComputedStyle(document.getElementById('dock-hint')).visibility;
        const occluders = [banner, toolDock];
        const hit = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
        const worldOccluderHits = occluders.filter((r) => hit(world, r)).map((r, i) => (i === 0 ? 'tool-banner' : 'tool-dock'));
        const xs = [world.left + 6, world.left + world.width * 0.25, world.left + world.width * 0.5, world.left + world.width * 0.75, world.right - 6];
        let visiblePts = 0, total = 0; for (const x of xs) for (let y = world.top + 2; y <= world.bottom - 2; y += 2) { total += 1; if (!occluders.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) visiblePts += 1; }
        // 시야 중앙(x = world center)에서 보이는 '최대 연속' 구간 (배너/도크가 가리지 않는 세로 띠)
        const cxm = (world.left + world.right) / 2;
        const midOccl = occluders.filter((r) => cxm >= r.left && cxm <= r.right).map((r) => [Math.max(r.top, world.top), Math.min(r.bottom, world.bottom)]).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
        const runs = []; let cy = world.top;
        for (const [a, b] of midOccl) { if (a > cy) runs.push(a - cy); cy = Math.max(cy, b); if (cy >= world.bottom) break; }
        if (cy < world.bottom) runs.push(world.bottom - cy);
        const bestRun = runs.length ? Math.max(...runs) : world.height;
        return { world, banner, toolDock, dockHintVisibility: hint, worldOccluderHits, visibleFraction: +(visiblePts / total).toFixed(2), centerVisibleRunsPx: runs.map((v) => +v.toFixed(1)), centerVisibleRunPx: +bestRun.toFixed(1), worldHeight: +world.height.toFixed(1), visibleAreaPx2: +(world.width * world.height * visiblePts / total).toFixed(0) };
      }, worldPass);
      await shot(page, '25-landscape-844x390-tool-active.png');
      metrics.dock844L.active = active;
      assertClean(qa, 'DOCK-LAND-844');
      assert(base.citiesUnderDock.length === 0 && base.ownedPct < 5 && m.worldOccluderHits.length === 0 && baseFi.top === 0 && baseFi.right === 0 && baseFi.bottom === 0 && baseFi.left === 0 && active.centerVisibleRunPx >= 85 && active.worldOccluderHits.length === 0, `844×390 가로 모바일: 기본 도크가 살아있는 도시 ${base.citiesUnderDock.length}곳(${base.citiesUnderDock.map((c) => c.name + (c.capital ? '·수도' : '')).join(', ')})·영토 ${base.coveredOwned}/${base.owned}타일(${base.ownedPct}%)을 가리거나, fitInsets/${JSON.stringify(baseFi)}/월드겹침(${m.worldOccluderHits.join(',')})이 있음. 도구 활성 시 배너(y ${Math.round(active.banner.top)}~${Math.round(active.banner.bottom)})와 도크(y ${Math.round(active.toolDock.top)}~${Math.round(active.toolDock.bottom)})가 세계 지도(y ${Math.round(active.world.top)}~${Math.round(active.world.bottom)})를 덮어 중앙 단면의 가시 띠가 ${active.centerVisibleRunsPx.join('px, ')}px(최대 연속 ${active.centerVisibleRunPx}px, 월드 높이 ${active.worldHeight}px의 ${Math.round((active.centerVisibleRunPx / active.worldHeight) * 100)}%)에 불과하거나 월드-오버레이 겹침(${active.worldOccluderHits.join(',')}). 지도 월드 가로폭 ${active.world.width}px은 캔버스 ${m.canvas.width}px의 ${Math.round((active.world.width / m.canvas.width) * 100)}%.`);
      return { base, active };
    } finally { await s.close(); }
  });

  await test('SHEET-LAND-844', '844×390 가로 모바일 — 연대기/총람 시트가 실제로 탐색 가능한 높이를 가져야 함', async () => {
    const s = await openPage({ width: 844, height: 390, mobile: true, dpr: 2, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const tap = async (sel) => { const b = await page.locator(sel).first().boundingBox(); await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); };
      await tap('.mtab[data-tab="chronicle"]'); await page.waitForTimeout(380);
      const chron = await page.evaluate(() => { const panel = document.getElementById('chronicle-panel').getBoundingClientRect(); const sc = document.getElementById('chron-scroll').getBoundingClientRect(); const first = document.querySelector('#chronicle-list .chron-item')?.getBoundingClientRect(); const tabs = document.getElementById('mobile-tabs').getBoundingClientRect(); return { tab: document.body.dataset.mobileTab, panel: { top: Math.round(panel.top), bottom: Math.round(panel.bottom), height: Math.round(panel.height) }, scrollViewportH: +sc.height.toFixed(1), scrollHeight: document.getElementById('chron-scroll').scrollHeight, firstItem: first ? { top: Math.round(first.top), bottom: Math.round(first.bottom), height: Math.round(first.height), clippedByPanel: first.bottom > sc.bottom + 1 } : null, tabsTop: Math.round(tabs.top), gapToTabs: Math.round(tabs.top - panel.bottom) }; });
      await shot(page, '26-landscape-844x390-chronicle.png');
      await tap('#chronicle-panel [data-close-panel]'); await page.waitForTimeout(320);
      await tap('.mtab[data-tab="overview"]'); await page.waitForTimeout(380);
      const overview = await page.evaluate(() => { const panel = document.getElementById('overview-panel').getBoundingClientRect(); const sc = document.getElementById('panel-scroll').getBoundingClientRect(); return { tab: document.body.dataset.mobileTab, panelHeight: Math.round(panel.height), scrollViewportH: +sc.height.toFixed(1), scrollHeight: document.getElementById('panel-scroll').scrollHeight }; });
      await shot(page, '26b-landscape-844x390-overview.png');
      await tap('#overview-panel [data-close-panel]'); await page.waitForTimeout(250);
      metrics.landscapeSheets = { chron, overview };
      assertClean(qa, 'SHEET-LAND-844');
      assert(chron.scrollViewportH >= 120 && overview.scrollViewportH >= 120, `844×390 시트 높이 부족: 연대기 스크롤 뷰포트 ${chron.scrollViewportH}px(패널 ${chron.panel.height}px, 첫 항목 ${chron.firstItem?.height}px가 ${chron.firstItem?.clippedByPanel ? '잘림' : '보임'}), 총람 스크롤 뷰포트 ${overview.scrollViewportH}px. 하단 탭까지 ${chron.gapToTabs}px 빈 공간이 남지만 시트는 workspace 안에 갇혀 있음.`);
      return { chron, overview };
    } finally { await s.close(); }
  });

  await test('HELP-VIS-01', '도움말 모달(1440×900) 첫 화면에서 5개 섭리 도구 카드가 잘리지 않고 모두 보여야 함', async () => {
    const h = metrics.helpInitial;
    assert(h, 'HELP-01 측정값 없음');
    const hidden = h.hiddenToolsOnOpen;
    assert(hidden.length === 0, `1440×900 도움말 첫 화면에서 도구 카드 ${hidden.length}개(${hidden.join(', ')})가 모달 본문 아래로 접혀 보이지 않음. 본문 스크롤 영역 ${h.body.ch}px / 전체 ${h.body.sh}px — 스크롤해야 5번째 도구(씨앗)에 접근 가능(내부 스크롤 자체는 정상 동작).`);
    return { hidden };
  });

  // ── 모바일 실동작 ──────────────────────────────────────────────────
  await test('MOBILE-01', '모바일 390 — 하단 탭(연대기/총람/지도) 전환·시트 닫기·순위 탭→문명 선택→지도 복귀', async () => {
    const s = await openPage({ width: 390, height: 844, mobile: true, dpr: 2, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const tap = async (sel) => { const b = await page.locator(sel).first().boundingBox(); await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); };
      const panelState = async (which) => page.evaluate((which) => { const el = document.getElementById(which === 'chronicle' ? 'chronicle-panel' : 'overview-panel'); const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return { tab: document.body.dataset.mobileTab, vis: cs.visibility, opacity: cs.opacity, pointer: cs.pointerEvents, rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) }, pressed: [...document.querySelectorAll('.mtab')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.tab) }; }, which);
      // 1) 연대기 시트 열기 → 스크린샷 → X로 닫기
      await tap('.mtab[data-tab="chronicle"]'); await page.waitForTimeout(420);
      let st = await panelState('chronicle');
      assert(st.tab === 'chronicle' && st.vis === 'visible' && st.opacity === '1' && st.pressed.join(',') === 'chronicle' && st.rect.left >= 0 && st.rect.right <= 390 && st.rect.bottom <= 844, `연대기 시트 열기 이상: ${JSON.stringify(st)}`);
      await shot(page, '14-mobile-390-chronicle.png');
      await tap('#chronicle-panel [data-close-panel]'); await page.waitForTimeout(420);
      st = await panelState('chronicle');
      assert(st.tab === 'map' && st.vis === 'hidden' && st.pressed.join(',') === 'map', `연대기 시트 닫기 실패: ${JSON.stringify(st)}`);
      // 2) 총람 시트(세계 총람) 열기 → 스크린샷 → 순위 탭 → 선택 + 지도 복귀
      await tap('.mtab[data-tab="overview"]'); await page.waitForTimeout(420);
      st = await panelState('overview');
      const overviewShown = await page.evaluate(() => ({ title: document.getElementById('overview-title').textContent, ovHidden: document.getElementById('overview-view').hidden, rankVisible: document.querySelectorAll('#overview-view .rank-btn').length }));
      assert(st.tab === 'overview' && st.vis === 'visible' && st.pressed.join(',') === 'overview' && st.rect.right <= 390 && overviewShown.title === '세계 총람' && overviewShown.ovHidden === false && overviewShown.rankVisible >= 5, `총람 시트 열기 이상: ${JSON.stringify({ st, overviewShown })}`);
      await shot(page, '13-mobile-390-overview.png');
      const rank = await page.evaluate(() => { const b = document.querySelector('#overview-view .rank-btn'); return { id: Number(b.dataset.civId), label: b.getAttribute('aria-label') }; });
      await tap('#overview-view .rank-btn'); await page.waitForTimeout(950);
      st = await page.evaluate(() => ({ tab: document.body.dataset.mobileTab, sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, panelVis: getComputedStyle(document.getElementById('overview-panel')).visibility }));
      assert(st.tab === 'map' && st.sel === rank.id && st.title === '문명 관찰' && st.panelVis === 'hidden', `모바일 순위 탭 후 상태 이상: ${JSON.stringify(st)}`);
      // 3) 다시 총람 탭 열면 문명 카드 + 액션 버튼 표시, 총람으로 버튼 동작
      await tap('.mtab[data-tab="overview"]'); await page.waitForTimeout(420);
      const card = await page.evaluate(() => ({ name: document.querySelector('#civ-view .civ-name')?.textContent || '', actionVisible: !!document.querySelector('#civ-view .civ-actions') && getComputedStyle(document.querySelector('#civ-view .civ-actions')).display !== 'none', scrollable: document.getElementById('panel-scroll').scrollHeight > document.getElementById('panel-scroll').clientHeight }));
      assert(card.name.length > 0 && card.actionVisible && card.scrollable, `모바일 문명 카드 이상: ${JSON.stringify(card)}`);
      await page.screenshot({ path: path.join(SHOTS_DIR, '13b-mobile-390-civcard.png') }); if (!screenshots.includes('13b-mobile-390-civcard.png')) screenshots.push('13b-mobile-390-civcard.png');
      await tap('#civ-view .civ-actions [data-action="deselect"]'); await page.waitForTimeout(420);
      st = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, tab: document.body.dataset.mobileTab }));
      assert(st.sel === null && st.title === '세계 총람' && st.tab === 'overview', `모바일 총람으로 버튼 후 상태 이상: ${JSON.stringify(st)}`);
      await tap('#overview-panel [data-close-panel]'); await page.waitForTimeout(420);
      // 4) 연대기 시트에서 첫 사건 실제 탭 → 선택/포커스 + 지도 복귀
      await tap('.mtab[data-tab="chronicle"]'); await page.waitForTimeout(420);
      const firstEv = await page.evaluate(() => { const b = document.querySelector('#chronicle-list .chron-btn'); return { id: b.dataset.eventId, text: b.innerText.slice(0, 40) }; });
      await tap('#chronicle-list .chron-btn'); await page.waitForTimeout(950);
      st = await page.evaluate(() => ({ tab: document.body.dataset.mobileTab, sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, vis: getComputedStyle(document.getElementById('chronicle-panel')).visibility }));
      assert(st.tab === 'map' && st.sel != null && st.title === '문명 관찰' && st.vis === 'hidden', `연대기 항목 탭 후 지도 복귀/선택 이상: ${JSON.stringify(st)}`);
      await page.screenshot({ path: path.join(SHOTS_DIR, '14b-mobile-390-chronicle-focus.png') }); if (!screenshots.includes('14b-mobile-390-chronicle-focus.png')) screenshots.push('14b-mobile-390-chronicle-focus.png');
      assertClean(qa, 'MOBILE-01');
      return { firstEvent: firstEv, rank, card };
    } finally { await s.close(); }
  });

  await test('MOBILE-02', '모바일 390 — 터치로 도구 선택→지도 탭→섭리 적용(축복): 차감·토스트·도구 해제', async () => {
    const s = await openPage({ width: 390, height: 844, mobile: true, dpr: 2, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const tb = await page.locator('.tool-btn[data-tool="bless"]').boundingBox();
      await page.touchscreen.tap(tb.x + tb.width / 2, tb.y + tb.height / 2); await page.waitForTimeout(280);
      let st = await page.evaluate(() => ({ tool: window.__worldflow.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden, pressed: document.querySelector('.tool-btn[data-tool="bless"]').getAttribute('aria-pressed'), tab: document.body.dataset.mobileTab, bannerRect: (() => { const r = document.getElementById('tool-banner').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)]; })() }));
      assert(st.tool === 'bless' && st.bannerHidden === false && st.pressed === 'true' && st.tab === 'map', `모바일 도구 선택 실패: ${JSON.stringify(st)}`);
      await shot(page, '23b-mobile-390-tool-active.png');
      const pre = await page.evaluate(() => { const sim = window.__worldflow.sim; const c = sim.getCiv(1); return { prov: sim.providence, stab: c.stability, blessUntil: c._blessUntil, events: sim.events.length, year: sim.year, civName: c.name }; });
      const pt = await tapTile(page, 'civ', { civId: 1 });
      await page.waitForTimeout(420);
      const post = await page.evaluate(() => { const wf = window.__worldflow; const sim = wf.sim; const c = sim.getCiv(1); return { prov: sim.providence, stab: c.stability, blessUntil: c._blessUntil, year: sim.year, events: sim.events.length, tool: wf.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden, last: sim.events.at(-1)?.title || '', toasts: [...document.querySelectorAll('.toast')].map((t) => ({ kind: t.dataset.kind, msg: t.querySelector('.toast-msg')?.textContent || '' })) }; });
      assertClose(post.prov, pre.prov - 18, 1e-6, '터치 축복 섭리 -18'); assertClose(post.stab, Math.min(100, pre.stab + 6), 0.01, '터치 축복 안정 +6'); assert(post.blessUntil >= post.year + 30 && post.blessUntil >= pre.blessUntil + 30, '터치 축복 지속'); assertEq(post.events, pre.events + 1, '터치 축복 이벤트 +1');
      assert(post.tool === null && post.bannerHidden === true, '터치 성공 후 도구 해제'); assert(post.last.includes('축복'), '축복 이벤트'); assert(post.toasts.some((t) => t.kind === 'success' && t.msg.includes(pre.civName)), `터치 축복 토스트 없음: ${JSON.stringify(post.toasts)}`);
      await page.screenshot({ path: path.join(SHOTS_DIR, '23c-mobile-390-after-bless.png') }); if (!screenshots.includes('23c-mobile-390-after-bless.png')) screenshots.push('23c-mobile-390-after-bless.png');
      assertClean(qa, 'MOBILE-02');
      return { bannerRect: st.bannerRect, tile: [pt.x, pt.y], providence: { before: +pre.prov.toFixed(2), after: +post.prov.toFixed(2) }, toasts: post.toasts };
    } finally { await s.close(); }
  });

  await test('MOBILE-03', '모바일 390 — 차트 탭 툴팁 표시·내용·뷰포트 내·4.2초 자동 숨김', async () => {
    const s = await openPage({ width: 390, height: 844, mobile: true, dpr: 2, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const fc = await page.locator('#flow-canvas').boundingBox();
      await page.touchscreen.tap(fc.x + fc.width * 0.5, fc.y + fc.height * 0.5); await page.waitForTimeout(220);
      const tip = await page.evaluate(() => { const t = document.getElementById('flow-tooltip'); const tr = t.getBoundingClientRect(); const wr = document.getElementById('flow-wrap').getBoundingClientRect(); return { hidden: t.hidden, text: t.innerText.replace(/\n+/g, ' | '), rows: [...t.querySelectorAll('.ft-row')].map((r) => r.innerText.replace(/\n+/g, ' | ')), rect: { left: Math.round(tr.left), top: Math.round(tr.top), right: Math.round(tr.right), bottom: Math.round(tr.bottom), width: Math.round(tr.width), height: Math.round(tr.height) }, wrap: { left: Math.round(wr.left), top: Math.round(wr.top), right: Math.round(wr.right), bottom: Math.round(wr.bottom), height: Math.round(wr.height) }, inViewport: tr.left >= 0 && tr.top >= 0 && tr.right <= innerWidth && tr.bottom <= innerHeight, insideWrap: tr.left >= wr.left && tr.right <= wr.right && tr.top >= wr.top && tr.bottom <= wr.bottom }; });
      assert(tip.hidden === false && /제 \d+년/.test(tip.text) && tip.text.includes('총인구') && tip.rows.length >= 1 && tip.rows.length <= 2, `모바일 차트 탭 툴팁 내용/행 수(1~2행) 이상: ${JSON.stringify(tip)}`);
      assert(tip.inViewport, `모바일 차트 툴팁이 뷰포트 밖: ${JSON.stringify(tip.rect)}`);
      assert(tip.insideWrap, `모바일 차트 툴팁이 flow-wrap 밖: rect=${JSON.stringify(tip.rect)} wrap=${JSON.stringify(tip.wrap)}`);
      await shot(page, '24-mobile-390-chart-tap.png');
      metrics.mobileChartTooltip = tip;
      // 실제 재생 컨트롤과 겹침 여부(별도 결함 테스트용)
      const overlap = await page.evaluate(() => { const tr = document.getElementById('flow-tooltip').getBoundingClientRect(); const tp = document.querySelector('.transport').getBoundingClientRect(); const fh = document.querySelector('.flow-head').getBoundingClientRect(); const hit = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom); return { overlapsTransport: hit(tr, tp), overlapsFlowHead: hit(tr, fh), tooltip: [Math.round(tr.left), Math.round(tr.top), Math.round(tr.right), Math.round(tr.bottom)], transport: [Math.round(tp.left), Math.round(tp.top), Math.round(tp.right), Math.round(tp.bottom)] }; });
      metrics.mobileChartTooltip.overlap = overlap;
      // 4.2초 자동 숨김
      await page.waitForTimeout(4500);
      assertEq(await page.evaluate(() => document.getElementById('flow-tooltip').hidden), true, '4.2초 후 툴팁 자동 숨김');
      assertClean(qa, 'MOBILE-03');
      return { tip: { text: tip.text.slice(0, 90), rows: tip.rows, rect: tip.rect, wrap: tip.wrap, insideWrap: tip.insideWrap }, overlap };
    } finally { await s.close(); }
  });

  await test('CHART-OVERLAP-01', '차트 툴팁이 재생 컨트롤/지도/도구 독을 가리지 않아야 함(모바일 390·가로 844)', async () => {
    const m390 = metrics.mobileChartTooltip;
    assert(m390 && m390.overlap, 'MOBILE-03 측정값 없음');
    // 가로 844에서도 측정
    const s = await openPage({ width: 844, height: 390, mobile: true, dpr: 2, pause: true, waitMs: 500 });
    let land;
    try {
      const { page, qa } = s;
      const fc = await page.locator('#flow-canvas').boundingBox();
      await page.touchscreen.tap(fc.x + fc.width * 0.5, fc.y + fc.height * 0.5); await page.waitForTimeout(220);
      land = await page.evaluate(() => { const tr = document.getElementById('flow-tooltip').getBoundingClientRect(); const wr = document.getElementById('flow-wrap').getBoundingClientRect(); const tips = document.getElementById('flow-tooltip'); const st = document.getElementById('map-stage').getBoundingClientRect(); const td = document.getElementById('tool-dock').getBoundingClientRect(); const fh = document.querySelector('.flow-head').getBoundingClientRect(); const hit = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom); return { hidden: tips.hidden, rows: tips.querySelectorAll('.ft-row').length, rect: [Math.round(tr.left), Math.round(tr.top), Math.round(tr.right), Math.round(tr.bottom)], wrap: [Math.round(wr.left), Math.round(wr.top), Math.round(wr.right), Math.round(wr.bottom)], stage: [Math.round(st.left), Math.round(st.top), Math.round(st.right), Math.round(st.bottom)], toolDock: [Math.round(td.left), Math.round(td.top), Math.round(td.right), Math.round(td.bottom)], insideWrap: tr.left >= wr.left && tr.right <= wr.right && tr.top >= wr.top && tr.bottom <= wr.bottom, overlapsStage: hit(tr, st), overlapsToolDock: hit(tr, td), overlapsFlowHead: hit(tr, fh), inViewport: tr.left >= 0 && tr.top >= 0 && tr.right <= innerWidth && tr.bottom <= innerHeight }; });
      await page.screenshot({ path: path.join(SHOTS_DIR, '24b-landscape-844x390-chart-tap.png') }); if (!screenshots.includes('24b-landscape-844x390-chart-tap.png')) screenshots.push('24b-landscape-844x390-chart-tap.png');
      assertClean(qa, 'CHART-OVERLAP-01');
    } finally { await s.close(); }
    metrics.chartOverlap = { mobile390: m390.overlap, mobile390Rect: m390.rect, mobile390Wrap: m390.wrap, mobile390InsideWrap: m390.insideWrap, landscape844: land };
    const issues = [];
    if (m390.insideWrap !== true) issues.push(`390×844: 툴팁이 flow-wrap 밖 (rect=${JSON.stringify(m390.rect)}, wrap=${JSON.stringify(m390.wrap)})`);
    if (land.insideWrap !== true) issues.push(`844×390: 툴팁이 flow-wrap 밖 (rect=${JSON.stringify(land.rect)}, wrap=${JSON.stringify(land.wrap)})`);
    if (m390.overlap.overlapsTransport) issues.push(`390×844: 툴팁(${m390.overlap.tooltip.join(',')})이 재생/속도 컨트롤(${m390.overlap.transport.join(',')})과 흐름 헤더를 덮음(컨테이너 wrap 상단 ${m390.wrap.top} 대비 ${m390.wrap.top - m390.rect.top}px 위로 이탈, 높이 ${m390.rect.height}px > wrap ${m390.wrap.height}px)`);
    if (land.hidden === false && (land.overlapsStage || land.overlapsToolDock)) issues.push(`844×390: 툴팁(${land.rect.join(',')})이 지도 스테이지(${land.stage.join(',')})와 도구 독(${land.toolDock.join(',')})을 덮음`);
    if (m390.overlap.overlapsFlowHead || land.overlapsFlowHead) issues.push('흐름 헤더/범례를 가림');
    const lateHover = metrics.lateGame && metrics.lateGame.hover;
    if (lateHover && lateHover.insideWrap === false) issues.push(`데스크톱 1440×900 1,301년 호버: 4행+대사건 줄 툴팁(높이 ${lateHover.rect.height}px)이 flow-wrap(높이 ${lateHover.wrap.height}px) 위로 ${Math.max(0, lateHover.wrap.top - lateHover.rect.top)}px 이탈`);
    assert(issues.length === 0, issues.join(' / '));
    return { mobile390: m390.overlap, landscape844: land };
  });

  await test('MOBILE-04', '모바일 390 — 도움말 모달 터치 열기, 내부 스크롤로 5개 도구 접근, 관찰 시작하기로 닫기·포커스 복귀', async () => {
    const s = await openPage({ width: 390, height: 844, mobile: true, dpr: 2, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const tap = async (sel) => { const b = await page.locator(sel).first().boundingBox(); await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); };
      await tap('#btn-help'); await page.waitForTimeout(420);
      const open = await page.evaluate(() => { const dlg = document.getElementById('help-dialog'); const dr = dlg.getBoundingClientRect(); const body = document.getElementById('help-body'); const br = body.getBoundingClientRect(); return { hidden: document.getElementById('help-modal').hidden, appInert: document.getElementById('app').inert, active: document.activeElement.id, dialog: { left: Math.round(dr.left), top: Math.round(dr.top), right: Math.round(dr.right), bottom: Math.round(dr.bottom), width: Math.round(dr.width), height: Math.round(dr.height) }, body: { scrollHeight: body.scrollHeight, clientHeight: body.clientHeight, top: Math.round(br.top), bottom: Math.round(br.bottom) }, tools: [...document.querySelectorAll('#help-tools .help-tool')].map((el) => { const r = el.getBoundingClientRect(); return { name: el.querySelector('.help-tool-head strong')?.textContent, top: Math.round(r.top), bottom: Math.round(r.bottom) }; }), btnDone: (() => { const r = document.getElementById('btn-help-done').getBoundingClientRect(); return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) }; })() }; });
      assert(open.hidden === false && open.appInert === true && open.active === 'btn-help-close', `모바일 도움말 열기 이상: ${JSON.stringify(open)}`);
      assert(open.dialog.left >= 0 && open.dialog.right <= 390 && open.dialog.top >= 0 && open.dialog.bottom <= 844, `모바일 도움말이 뷰포트 밖: ${JSON.stringify(open.dialog)}`);
      assert(open.body.scrollHeight > open.body.clientHeight + 200, '모바일 도움말 내부 스크롤 없음');
      await shot(page, '15-mobile-390-help.png');
      // 터치 드래그로 내부 스크롤 (실제 터치 제스처)
      const cdp = await s.context.newCDPSession(page);
      const sx = 195, sy = 700, ey = 280;
      const pt = (y) => ({ x: sx, y, id: 1 });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pt(sy)] });
      for (let i = 1; i <= 10; i += 1) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [pt(sy + (ey - sy) * (i / 10))] }); await page.waitForTimeout(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(500);
      let scroll = await page.evaluate(() => { const b = document.getElementById('help-body'); return { top: b.scrollTop, sh: b.scrollHeight, ch: b.clientHeight }; });
      if (scroll.top < 100) {
        // 터치 드래그가 관성/이벤트 문제로 부족하면 실제 휠 스크롤로 보완(헤드리스 터치 스크롤 제한)
        await page.mouse.move(195, 500); await page.mouse.wheel(0, 1800); await page.waitForTimeout(400);
        scroll = await page.evaluate(() => { const b = document.getElementById('help-body'); return { top: b.scrollTop, sh: b.scrollHeight, ch: b.clientHeight }; });
      }
      // 맨 아래까지 스크롤해 5개 도구 모두 접근 가능한지 확인 (필요 시 추가 스크롤)
      await page.evaluate(() => { const b = document.getElementById('help-body'); if (b.scrollTop < b.scrollHeight - b.clientHeight - 2) b.scrollTop = b.scrollHeight - b.clientHeight; }); await page.waitForTimeout(250);
      const bottom = await page.evaluate(() => { const body = document.getElementById('help-body'); const br = body.getBoundingClientRect(); return { scrollTop: body.scrollTop, tools: [...document.querySelectorAll('#help-tools .help-tool')].map((el) => { const r = el.getBoundingClientRect(); return { name: el.querySelector('.help-tool-head strong')?.textContent, visible: r.top >= br.top - 1 && r.bottom <= br.bottom + 1 }; }), shortcutsVisible: (() => { const r = document.querySelector('.shortcut-grid').getBoundingClientRect(); return r.top >= br.top - 1 && r.bottom <= br.bottom + 1; })(), btnDone: (() => { const r = document.getElementById('btn-help-done').getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })() }; });
      assert(scroll.top > 50, `모바일 도움말 내부 스크롤 미동작: scrollTop=${scroll.top}`);
      assert(bottom.tools.length === 5 && bottom.tools.every((t) => t.visible !== undefined), '도움말 도구 카드 5개 아님');
      // 5번째 도구(씨앗)는 하단 스크롤 상태에서 보여야 함. (1~4번째는 위로 지나감 — 접근 가능 여부는 스크롤 전후로 모두 확인)
      const allAccessible = open.tools.length === 5 && bottom.tools.some((t) => t.name === '씨앗' && t.visible) && bottom.shortcutsVisible;
      assert(allAccessible, `모바일 도움말 하단에서 씨앗/단축키 접근 불가: ${JSON.stringify(bottom)}`);
      await page.screenshot({ path: path.join(SHOTS_DIR, '15b-mobile-390-help-bottom.png') }); if (!screenshots.includes('15b-mobile-390-help-bottom.png')) screenshots.push('15b-mobile-390-help-bottom.png');
      // 관찰 시작하기 버튼 탭으로 닫기
      assert(bottom.btnDone, '하단 관찰 시작하기 버튼이 뷰포트 밖');
      await tap('#btn-help-done'); await page.waitForTimeout(420);
      const closed = await page.evaluate(() => ({ hidden: document.getElementById('help-modal').hidden, appInert: document.getElementById('app').inert, active: document.activeElement.id }));
      assert(closed.hidden === true && closed.appInert === false && closed.active === 'btn-help', `모바일 도움말 닫기/포커스 복귀 이상: ${JSON.stringify(closed)}`);
      assertClean(qa, 'MOBILE-04');
      return { dialog: open.dialog, scrollTopAfterDrag: scroll.top, bottomToolsVisible: bottom.tools.filter((t) => t.visible).map((t) => t.name), shortcutsVisible: bottom.shortcutsVisible, btnDone: open.btnDone };
    } finally { await s.close(); }
  });

  await test('MOBILE-05', '터치 타깃 크기 점검 — 390/360/844×390 주요 컨트롤 실측(24px 이상, 44px 권장 대비)', async () => {
    const out = {};
    for (const [name, w, h, mobile] of [['390', 390, 844, true], ['360', 360, 780, true], ['844L', 844, 390, true]]) {
      const s = await openPage({ width: w, height: h, mobile, dpr: 2, pause: true, waitMs: 450 });
      try {
        const r = await s.page.evaluate(() => {
          const sels = { play: '#btn-play', speed1: '.speed-btn[data-speed="1"]', tool: '.tool-btn[data-tool="bless"]', zoomIn: '#btn-zoom-in', zoomOut: '#btn-zoom-out', fit: '#btn-reset-view', labels: '#btn-labels', newWorld: '#btn-new-world', help: '#btn-help', mtab: '.mtab[data-tab="chronicle"]', closePanel: null, speed8: '.speed-btn[data-speed="8"]', tabMap: '.mtab[data-tab="map"]' };
          const o = {};
          for (const [k, sel] of Object.entries(sels)) { if (!sel) continue; const el = document.querySelector(sel); if (!el) continue; const q = el.getBoundingClientRect(); if (q.width <= 0 || q.height <= 0) continue; o[k] = [Math.round(q.width), Math.round(q.height)]; }
          return o;
        });
        out[name] = r;
        const small = Object.entries(r).filter(([k, [ww, hh]]) => ww < 24 || hh < 24).map(([k]) => k);
        assert(small.length === 0, `${name} 터치 타깃 24px 미만: ${small.join(',')}`);
      } finally { await s.close(); }
    }
    metrics.touchTargets = out;
    const under44 = [];
    for (const [name, obj] of Object.entries(out)) for (const [k, [w, h]] of Object.entries(obj)) if (w < 44 || h < 44) under44.push(`${name}:${k}=${w}×${h}`);
    return { targets: out, below44: under44, note: 'WCAG 2.2 AA 최소(24px)는 충족. 44px 권장에는 일부(모바일 40~42px, 가로 속도 버튼 36×30·탭 36px 등) 미달 — Low 개선 제안' };
  });

  await test('MOBILE-06', '모바일 390 — 두 손가락 핀치 줌 + 터치 드래그 팬(CDP 실제 터치 이벤트)', async () => {
    const s = await openPage({ width: 390, height: 844, mobile: true, dpr: 2, pause: true, waitMs: 500 });
    try {
      const { page, qa, context } = s;
      const cdp = await context.newCDPSession(page);
      const box = await page.locator('#world-canvas').boundingBox();
      const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
      const z0 = await page.evaluate(() => ({ z: window.__worldflow.state.renderer.cam.zoom, fit: window.__worldflow.state.renderer.fitZoom }));
      const pt = (id, x, y) => ({ x: Math.round(x), y: Math.round(y), id });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pt(1, cx - 30, cy), pt(2, cx + 30, cy)] });
      for (let i = 1; i <= 8; i += 1) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [pt(1, cx - 30 - i * 8, cy), pt(2, cx + 30 + i * 8, cy)] }); await page.waitForTimeout(22); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(220);
      const z1 = await page.evaluate(() => ({ z: window.__worldflow.state.renderer.cam.zoom, fit: window.__worldflow.state.renderer.fitZoom, sel: window.__worldflow.state.selectedCivId }));
      assert(z1.z > z0.z * 1.5, `핀치 줌 미동작: ${z0.z} → ${z1.z}`);
      const c0 = await page.evaluate(() => ({ x: window.__worldflow.state.renderer.cam.x, y: window.__worldflow.state.renderer.cam.y }));
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pt(3, cx, cy)] });
      for (let i = 1; i <= 7; i += 1) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [pt(3, cx - i * 10, cy - i * 6)] }); await page.waitForTimeout(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(350);
      const c1 = await page.evaluate(() => ({ x: window.__worldflow.state.renderer.cam.x, y: window.__worldflow.state.renderer.cam.y, sel: window.__worldflow.state.selectedCivId }));
      assert(Math.hypot(c1.x - c0.x, c1.y - c0.y) > 2, `터치 드래그 팬 미동작: ${JSON.stringify(c0)} → ${JSON.stringify(c1)}`);
      assertEq(c1.sel, null, '핀치/드래그 후 선택 없음');
      assertClean(qa, 'MOBILE-06');
      return { pinch: { fit: +z0.fit.toFixed(2), beforeRel: 1, afterRel: +(z1.z / z1.fit).toFixed(2) }, panDeltaTiles: +Math.hypot(c1.x - c0.x, c1.y - c0.y).toFixed(2) };
    } finally { await s.close(); }
  });
}

/* ── 5. 고배율 건물·사람 상세 레이어 / 계승·흡수 UI (Dev-R3/U3) ─────────── */

const DETAIL_HINT_TEXT = '가까이 확대하면 도시의 건물과 사람들이 보입니다.';

async function readDetailState(page) {
  return page.evaluate(() => {
    const wf = window.__worldflow; const r = wf.state.renderer;
    const di = typeof r.getDetailInfo === 'function' ? r.getDetailInfo() : null;
    const R = (sel) => { const el = document.querySelector(sel); if (!el) return null; const q = el.getBoundingClientRect(); const cs = getComputedStyle(el); return { left: +q.left.toFixed(1), top: +q.top.toFixed(1), right: +q.right.toFixed(1), bottom: +q.bottom.toFixed(1), width: +q.width.toFixed(1), height: +q.height.toFixed(1), visible: cs.display !== 'none' && cs.visibility !== 'hidden' && q.width > 0 && q.height > 0 }; };
    return {
      seed: wf.seed, year: wf.sim.year, playing: wf.state.playing, busy: wf.state.busy,
      fitZoom: r.fitZoom, zoom: r.cam.zoom, rel: r.fitZoom > 0 ? r.cam.zoom / r.fitZoom : 0, pxPerTile: r.cam.zoom,
      tweening: !!r.tween,
      detailLevel: r.detailLevel, stateDetailLevel: wf.state.detailLevel, info: di,
      label: document.getElementById('map-mode-label')?.textContent || '',
      pillTitle: document.getElementById('map-mode-pill')?.getAttribute('title') || '',
      pillLevel: document.getElementById('map-mode-pill')?.dataset.detailLevel || '',
      hintShown: !!wf.state.detailHintShown, lastZoomRel: wf.state.lastZoomRel ?? null,
      doc: { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, bw: document.body.scrollWidth, bh: document.body.scrollHeight, iw: innerWidth, ih: innerHeight },
      modePill: R('#map-mode-pill'), mapControls: R('.map-controls'), zoomIn: R('#btn-zoom-in'), zoomOut: R('#btn-zoom-out'), resetView: R('#btn-reset-view'), labelsBtn: R('#btn-labels'),
    };
  });
}

async function waitDetailSettled(page, waitMs = 400) {
  await page.waitForFunction(() => !window.__worldflow.state.renderer.tween, null, { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(waitMs);
  return readDetailState(page);
}

async function clickZoomStep(page, { selector = '#btn-zoom-in', mobile = false, waitMs = 320 } = {}) {
  if (mobile) {
    const b = await page.locator(selector).first().boundingBox();
    if (!b) throw new Error(`zoom button not found: ${selector}`);
    await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
  } else {
    await page.click(selector);
  }
  await page.waitForFunction(() => !window.__worldflow.state.renderer.tween, null, { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(waitMs);
  return readDetailState(page);
}

async function hintToasts(page) {
  return page.evaluate(() => {
    const out = window.__qaHintToasts || (window.__qaHintToasts = []);
    for (const t of document.querySelectorAll('#toast-container .toast')) {
      if (t.dataset.qaSeen) continue;
      const text = t.innerText.replace(/\n+/g, ' | ');
      if (!text.includes('가까이 확대하면')) continue;
      t.dataset.qaSeen = '1';
      out.push({ kind: t.dataset.kind || '', role: t.getAttribute('role') || '', title: t.querySelector('.toast-title')?.textContent || '', msg: t.querySelector('.toast-msg')?.textContent || '', text });
    }
    return out.map((x) => ({ ...x }));
  });
}

async function installHintRecorder(page) {
  await page.evaluate(() => {
    window.__qaHintToasts = [];
    const collect = () => {
      for (const t of document.querySelectorAll('#toast-container .toast')) {
        if (t.dataset.qaSeen) continue;
        const text = t.innerText.replace(/\n+/g, ' | ');
        if (!text.includes('가까이 확대하면')) continue;
        t.dataset.qaSeen = '1';
        window.__qaHintToasts.push({ kind: t.dataset.kind || '', role: t.getAttribute('role') || '', title: t.querySelector('.toast-title')?.textContent || '', msg: t.querySelector('.toast-msg')?.textContent || '', text });
      }
    };
    const root = document.getElementById('toast-container');
    if (window.__qaHintObserver) { try { window.__qaHintObserver.disconnect(); } catch (e) { /* ignore */ } }
    window.__qaHintObserver = new MutationObserver(collect);
    window.__qaHintObserver.observe(root, { childList: true, subtree: true });
    collect();
  });
}

async function canvasPng(page) { return page.locator('#world-canvas').screenshot(); }

async function dismissToasts(page) {
  for (let i = 0; i < 4; i += 1) {
    const count = await page.locator('#toast-container .toast .toast-close').count();
    if (!count) break;
    await page.locator('#toast-container .toast .toast-close').first().click({ force: true }).catch(() => {});
    await page.waitForTimeout(140);
  }
  await page.waitForTimeout(380);
}

async function sampleRaf(page, ms = 2000) {
  return page.evaluate(async (dur) => {
    const fs = []; let last = performance.now(); let on = true;
    const loop = (now) => { fs.push(now - last); last = now; if (on) requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    await new Promise((r) => setTimeout(r, dur));
    on = false;
    await new Promise((r) => requestAnimationFrame(() => r()));
    const f = fs.slice(1).sort((a, b) => a - b);
    const sum = f.reduce((a, b) => a + b, 0);
    return { frames: f.length, avgMs: +(sum / f.length).toFixed(2), fps: +(1000 / (sum / f.length)).toFixed(1), p50: +f[Math.floor(f.length * 0.5)].toFixed(1), p95: +f[Math.floor(f.length * 0.95)].toFixed(1), max: +f[f.length - 1].toFixed(1), over100: f.filter((x) => x > 100).length };
  }, ms);
}

/* ── 실제 행위자(엔티티) 인스펙터 헬퍼 (AGENT_SYSTEM 계약 검증용) ───────── */

/** renderer.getVisibleEntities()를 페이지 좌표·DOM 히트 여부와 함께 반환한다. */
async function visibleEntities(page) {
  return page.evaluate(() => {
    const wf = window.__worldflow;
    const r = wf.state.renderer;
    if (!r || typeof r.getVisibleEntities !== 'function') return [];
    const cr = document.getElementById('world-canvas').getBoundingClientRect();
    const canvas = document.getElementById('world-canvas');
    return r.getVisibleEntities().map((e) => {
      const px = cr.left + e.screenX;
      const py = cr.top + e.screenY;
      const hit = document.elementFromPoint(px, py);
      return {
        ...e, pageX: +px.toFixed(1), pageY: +py.toFixed(1), onCanvas: hit === canvas,
        hitTag: hit ? `${hit.tagName}#${hit.id || ''}` : null,
        margin: +Math.min(px - cr.left, cr.right - px, py - cr.top, cr.bottom - py).toFixed(1),
      };
    });
  });
}
function pickEntity(list, kind, id = null) {
  const cands = (list || []).filter((e) => e.kind === kind && (id == null || Number(e.id) === Number(id)));
  cands.sort((a, b) => (Number(b.onCanvas) - Number(a.onCanvas)) || (b.margin - a.margin));
  return cands[0] || null;
}

/** 연속 월드 좌표(타일 중심 = 정수 + 0.5)를 화면 중앙에 두고 상대 배율 rel로 포커스(셋업). */
async function focusWorldPoint(page, wx, wy, rel = 4.6, waitMs = 900) {
  await page.evaluate(({ x, y, rel }) => {
    const r = window.__worldflow.state.renderer;
    r.focusOn(x - 0.5, y - 0.5, rel);
  }, { x: wx, y: wy, rel });
  await page.waitForFunction(() => !window.__worldflow.state.renderer.tween, null, { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(waitMs);
  return readDetailState(page);
}

/** 실제 마우스/터치로 보이는 엔티티 클릭. 성공 시 사용한 엔티티 좌표를 반환. */
async function clickVisibleEntity(page, kind, id = null, { touch = false, waitMs = 420, hoverFirst = false } = {}) {
  let ents = await visibleEntities(page);
  let pick = pickEntity(ents, kind, id);
  if ((!pick || !pick.onCanvas) && id != null) {
    // 이동 중 엔티티가 살짝 빗나갔거나 DOM에 가려졌으면 현재 sim 좌표로 한 번 더 포커스(셋업)
    const pos = await page.evaluate(({ kind, id }) => {
      const wf = window.__worldflow; const sim = wf.sim; const r = wf.state.renderer;
      let raw = null;
      if (kind === 'building') raw = sim.getBuilding(id);
      else if (kind === 'road') raw = sim.getRoad(id);
      else if (kind === 'cohort') raw = sim.getCohort(id);
      else if (kind === 'army') raw = sim.getArmy(id);
      else if (kind === 'battle') raw = sim.getBattle(id);
      if (!raw) return null;
      if (kind === 'road') return { x: (raw.ax + raw.bx) / 2, y: (raw.ay + raw.by) / 2 };
      if (kind === 'battle') { const c = sim.getCity(raw.cityId); return c ? { x: c.x + 0.5, y: c.y + 0.5 } : null; }
      return { x: raw.x, y: raw.y };
    }, { kind, id });
    if (pos) {
      await focusWorldPoint(page, pos.x, pos.y, 4.6, 800);
      ents = await visibleEntities(page);
      pick = pickEntity(ents, kind, id);
    }
  }
  if (!pick) throw new Error(`visible entity not found: ${kind}${id != null ? '#' + id : ''} (visible=${ents.length})`);
  if (!pick.onCanvas) throw new Error(`entity point covered by DOM: ${kind}${id != null ? '#' + id : ''} at ${pick.pageX},${pick.pageY} hit=${pick.hitTag}`);
  if (hoverFirst) { await page.mouse.move(pick.pageX, pick.pageY); await page.waitForTimeout(300); }
  if (touch) await page.touchscreen.tap(pick.pageX, pick.pageY);
  else await page.mouse.click(pick.pageX, pick.pageY);
  await page.waitForTimeout(waitMs);
  return pick;
}

/** 관찰 대상 인스펙터(#entity-view)의 DOM·상태 스냅샷. */
async function inspectorState(page) {
  return page.evaluate(() => {
    const wf = window.__worldflow;
    const st = wf.state;
    const view = document.getElementById('entity-view');
    const panel = document.getElementById('overview-panel');
    const scroll = document.getElementById('panel-scroll');
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: +r.left.toFixed(1), top: +r.top.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1), width: +r.width.toFixed(1), height: +r.height.toFixed(1) }; };
    const q = (sel) => (view ? view.querySelector(sel) : null);
    const vcs = view ? getComputedStyle(view) : null;
    const pcs = getComputedStyle(panel);
    const pr = panel.getBoundingClientRect();
    const sr = scroll.getBoundingClientRect();
    const rows = [...(view ? view.querySelectorAll('[data-e="rows"] .ent-row') : [])].map((el) => ({ label: el.querySelector('.ent-row-label')?.textContent || '', value: el.querySelector('.ent-row-value')?.textContent || '' }));
    const statusEl = q('[data-e="status"]');
    const progressBar = q('[data-e="progressBar"]');
    const progressBlock = q('[data-e="progressBlock"]');
    const missing = q('[data-e="missing"]');
    const btn = (action) => {
      const el = q(`.ent-actions [data-e-action="${action}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const at = document.elementFromPoint(cx, cy);
      return {
        hidden: !!el.hidden || getComputedStyle(el).display === 'none', disabled: !!el.disabled,
        text: (el.innerText || '').replace(/\n+/g, ' ').trim(), aria: el.getAttribute('aria-label') || '', title: el.getAttribute('title') || '',
        tabIndex: el.tabIndex, rect: rect(el),
        hitOk: !!at && (at === el || el.contains(at)), hitTag: at ? `${at.tagName}#${at.id || ''}` : null,
        cx: +cx.toFixed(1), cy: +cy.toFixed(1),
      };
    };
    const sEnt = st.selectedEntity ? { kind: st.selectedEntity.kind, id: st.selectedEntity.id } : null;
    const rEnt = st.renderer && st.renderer.selectedEntity ? { kind: st.renderer.selectedEntity.kind, id: st.renderer.selectedEntity.id } : null;
    return {
      hidden: !view || view.hidden || vcs.display === 'none' || vcs.visibility === 'hidden',
      dataState: view?.dataset.state || '', kind: view?.dataset.kind || '', id: view?.dataset.id || '', entityKey: view?.dataset.entityKey || '',
      kindKey: view?.dataset.kindKey || '', kindLabel: view?.dataset.kindLabel || '', statusKindAttr: view?.dataset.statusKind || '',
      panelTitle: document.getElementById('overview-title')?.textContent || '',
      overviewHidden: document.getElementById('overview-view')?.hidden, civHidden: document.getElementById('civ-view')?.hidden, viewHidden: document.getElementById('entity-view')?.hidden,
      name: q('[data-e="title"]')?.textContent || '', subtitle: q('[data-e="subtitle"]')?.textContent || '', subtitleHidden: !!q('[data-e="subtitle"]')?.hidden,
      status: statusEl ? (statusEl.textContent || '') : '', statusHidden: !statusEl || statusEl.hidden, statusKind: statusEl?.dataset.statusKind || '', statusClass: statusEl?.className || '',
      progress: {
        blockHidden: !progressBlock || progressBlock.hidden, label: q('[data-e="progressLabel"]')?.textContent || '', value: q('[data-e="progressValue"]')?.textContent || '',
        now: progressBar?.getAttribute('aria-valuenow'), barHidden: !progressBar || progressBar.hidden, fillWidth: q('[data-e="progressFill"]')?.style.width || '',
        ariaLabel: progressBar?.getAttribute('aria-label') || '', role: progressBar?.getAttribute('role') || '',
      },
      rows, note: q('[data-e="note"]')?.textContent || '', noteHidden: !!q('[data-e="note"]')?.hidden,
      missingHidden: !missing || missing.hidden, missingTitle: q('[data-e="missingTitle"]')?.textContent || '', missingText: q('[data-e="missingText"]')?.textContent || '',
      buttons: { focus: btn('focus'), civ: btn('civ'), overview: btn('overview') },
      stateSelectedEntity: sEnt, rendererSelectedEntity: rEnt, selectedCivId: st.selectedCivId,
      panelVisible: pcs.display !== 'none' && pcs.visibility !== 'hidden' && Number(pcs.opacity) > 0.05 && pr.width > 0,
      panelRect: rect(panel), scrollRect: rect(scroll), scrollTop: scroll.scrollTop, scrollHeight: scroll.scrollHeight, clientHeight: scroll.clientHeight,
      panelOverflowX: panel.scrollWidth > panel.clientWidth + 1, viewOverflowX: view ? view.scrollWidth > view.clientWidth + 1 : false,
      bodyTab: document.body.dataset.mobileTab || '',
      doc: { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, iw: innerWidth, ih: innerHeight },
      panelHidden: pcs.display === 'none' || pcs.visibility === 'hidden' || Number(pcs.opacity) <= 0.05,
    };
  });
}

async function readMapTooltip(page) {
  return page.evaluate(() => {
    const t = document.getElementById('map-tooltip');
    if (!t) return null;
    const tr = t.getBoundingClientRect();
    const sr = document.getElementById('map-stage').getBoundingClientRect();
    const q = (sel) => t.querySelector(sel)?.textContent || '';
    return {
      hidden: t.hidden, text: t.innerText.replace(/\n+/g, ' | '), whole: t.innerText,
      title: q('.tt-title'), badge: q('.tt-badge'), sub: q('.tt-sub'), status: q('.tt-status'), valid: q('.tt-valid'),
      rows: [...t.querySelectorAll('.tt-row')].map((r) => r.innerText.replace(/\n+/g, ': ')),
      insideStage: tr.left >= sr.left - 0.5 && tr.right <= sr.right + 0.5 && tr.top >= sr.top - 0.5 && tr.bottom <= sr.bottom + 0.5,
      inViewport: tr.left >= 0 && tr.top >= 0 && tr.right <= innerWidth && tr.bottom <= innerHeight,
    };
  });
}

async function duplicateIds(page) {
  return page.evaluate(() => {
    const seen = new Set(); const dups = [];
    document.querySelectorAll('[id]').forEach((el) => { const id = el.id; if (!id) return; if (seen.has(id)) dups.push(id); else seen.add(id); });
    return [...new Set(dups)];
  });
}

async function tickSim(page, years = 1, { refresh = true, waitMs = 280 } = {}) {
  const out = await page.evaluate(({ years, refresh }) => {
    const wf = window.__worldflow; const sim = wf.sim; let g = 0;
    while (g < years) { sim.tick(1); g += 1; }
    if (refresh) wf.refreshAll();
    return { year: sim.year };
  }, { years, refresh });
  if (waitMs) await page.waitForTimeout(waitMs);
  return out;
}

/** 인스펙터가 sim.getEntityDetails(kind,id)와 일치하는지 검증(공통). */
async function readEntityDetails(page, kind, id) {
  return page.evaluate(({ kind, id }) => {
    const wf = window.__worldflow;
    return { details: wf.sim.getEntityDetails(kind, id), year: wf.sim.year };
  }, { kind, id });
}
async function assertInspectorMatches(page, kind, id, label = '') {
  const { details } = await readEntityDetails(page, kind, id);
  if (!details) throw new Error(`${label} getEntityDetails(${kind},${id}) null`);
  const ins = await inspectorState(page);
  const errs = [];
  if (ins.hidden) errs.push('hidden');
  if (ins.overviewHidden !== true || ins.civHidden !== true || ins.viewHidden !== false) errs.push(`views ov=${ins.overviewHidden} civ=${ins.civHidden} ent=${ins.viewHidden}`);
  if (ins.panelTitle !== '관찰 대상') errs.push(`overview-title=${ins.panelTitle}`);
  if (ins.dataState !== 'live') errs.push(`data-state=${ins.dataState}`);
  if (ins.kind !== kind) errs.push(`kind=${ins.kind}≠${kind}`);
  if (String(ins.id) !== String(id)) errs.push(`id=${ins.id}≠${id}`);
  if (ins.name !== details.title) errs.push(`title="${ins.name}"≠"${details.title}"`);
  if ((ins.subtitle || '') !== (details.subtitle || '')) errs.push(`subtitle="${ins.subtitle}"≠"${details.subtitle}"`);
  if (ins.status !== details.status) errs.push(`status="${ins.status}"≠"${details.status}"`);
  if (ins.statusKind !== details.statusKind || ins.statusKindAttr !== details.statusKind) errs.push(`statusKind=${ins.statusKind}/${ins.statusKindAttr}≠${details.statusKind}`);
  if (ins.note !== (details.note || '')) errs.push(`note mismatch`);
  const expRows = (details.rows || []).map((r) => `${r.label}=${r.value}`);
  const gotRows = ins.rows.map((r) => `${r.label}=${r.value}`);
  if (JSON.stringify(expRows) !== JSON.stringify(gotRows)) errs.push(`rows ${JSON.stringify(gotRows)}≠${JSON.stringify(expRows)}`);
  if (details.progress) {
    if (ins.progress.blockHidden || ins.progress.barHidden) errs.push('progress hidden');
    const pct = Math.round(Math.max(0, Math.min(1, Number(details.progress.value))) * 100);
    if (ins.progress.value !== `${pct}%` || ins.progress.now !== String(pct)) errs.push(`progress ${ins.progress.value}/${ins.progress.now}≠${pct}%`);
    if (ins.progress.label !== (details.progress.label || '진행률')) errs.push(`progress label ${ins.progress.label}`);
  } else if (!ins.progress.blockHidden) errs.push('progress should be hidden');
  const sEnt = ins.stateSelectedEntity;
  const rEnt = ins.rendererSelectedEntity;
  if (!sEnt || sEnt.kind !== kind || String(sEnt.id) !== String(id)) errs.push(`state.selectedEntity=${JSON.stringify(sEnt)}`);
  if (!rEnt || rEnt.kind !== kind || String(rEnt.id) !== String(id)) errs.push(`renderer.selectedEntity=${JSON.stringify(rEnt)}`);
  if (ins.selectedCivId != null) errs.push(`selectedCivId=${ins.selectedCivId}`);
  if (errs.length) throw new Error(`inspector mismatch ${label} ${kind}#${id}: ${errs.join(' | ')}`);
  return { ins, details };
}

async function legacyCardState(page) {
  return page.evaluate(() => {
    const leg = document.querySelector('#civ-view [data-f="legacy"]');
    const view = document.getElementById('civ-view'); const panel = document.getElementById('overview-panel'); const scroll = document.getElementById('panel-scroll');
    const pr = panel.getBoundingClientRect(); const sr = scroll.getBoundingClientRect(); const lr = leg ? leg.getBoundingClientRect() : null;
    const lb = document.querySelector('#civ-view [data-f="lineageBadge"]');
    return {
      sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, viewHidden: view.hidden,
      name: document.querySelector('#civ-view .civ-name')?.textContent || '', status: document.querySelector('#civ-view .civ-status-badge')?.textContent || '',
      statusDead: document.getElementById('civ-view').classList.contains('is-dead'),
      deathHidden: document.querySelector('#civ-view [data-f="death"]')?.hidden, deathText: document.querySelector('#civ-view [data-f="death"]')?.innerText.replace(/\n+/g, ' | ') || '',
      life: document.querySelector('#civ-view [data-f="life"]')?.textContent || '',
      lineageHidden: lb ? lb.hidden : null, lineageText: lb ? lb.innerText.replace(/\n+/g, ' ').trim() : '', lineageTitle: lb?.getAttribute('title') || '',
      legacyHidden: leg ? leg.hidden : null, legacyDisplay: leg ? getComputedStyle(leg).display : '', legacyTitle: leg?.querySelector('.civ-legacy-title')?.textContent || '', legacyNote: leg?.querySelector('[data-f="legacyNote"]')?.textContent || '',
      legacyRect: lr ? { left: +lr.left.toFixed(1), top: +lr.top.toFixed(1), right: +lr.right.toFixed(1), bottom: +lr.bottom.toFixed(1), width: +lr.width.toFixed(1), height: +lr.height.toFixed(1) } : null,
      scrollRect: { left: +sr.left.toFixed(1), top: +sr.top.toFixed(1), right: +sr.right.toFixed(1), bottom: +sr.bottom.toFixed(1) },
      panelRect: { left: +pr.left.toFixed(1), top: +pr.top.toFixed(1), right: +pr.right.toFixed(1), bottom: +pr.bottom.toFixed(1) },
      legacyOverflowX: leg ? (leg.scrollWidth > leg.clientWidth + 1) : null,
      panelOverflowX: panel.scrollWidth > panel.clientWidth + 1,
      chips: leg ? [...leg.querySelectorAll('.civ-legacy-chip')].map((b) => {
        const r = b.getBoundingClientRect(); const k = b.querySelector('.civ-legacy-kind');
        return { id: Number(b.dataset.successorId), text: b.innerText.replace(/\n+/g, ' | '), name: b.querySelector('.civ-legacy-name')?.textContent || '', kind: k?.textContent || '', kindClass: k?.className || '', aria: b.getAttribute('aria-label') || '', title: b.getAttribute('title') || '', disabled: !!b.disabled, color: b.style.getPropertyValue('--lc') || '', rect: { left: +r.left.toFixed(1), top: +r.top.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1) }, insidePanel: r.left >= pr.left - 0.5 && r.right <= pr.right + 0.5, insideViewport: r.left >= 0 && r.right <= innerWidth, overflowX: b.scrollWidth > b.clientWidth + 1 };
      }) : [],
      doc: [document.documentElement.scrollWidth, document.documentElement.scrollHeight, innerWidth, innerHeight],
    };
  });
}

async function cardBadgeState(page) {
  return page.evaluate(() => {
    const badges = [...document.querySelectorAll('#civ-view .civ-badges .civ-badge')].map((el) => {
      const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
      return {
        cls: el.className, text: el.innerText.replace(/\n+/g, ' ').trim(), title: el.getAttribute('title') || '',
        fontSize: cs.fontSize, color: cs.color, bg: cs.backgroundColor,
        visible: r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05,
        rect: { w: +r.width.toFixed(1), h: +r.height.toFixed(1), left: +r.left.toFixed(1), right: +r.right.toFixed(1) },
      };
    });
    const find = (name) => badges.find((b) => new RegExp(`(^|\\s)is-${name}(\\s|$)`).test(b.cls)) || null;
    const crisis = find('crisis'); const war = find('war'); const golden = find('golden');
    return { badges, crisis, war, golden, order: { war: war ? badges.indexOf(war) : -1, crisis: crisis ? badges.indexOf(crisis) : -1, golden: golden ? badges.indexOf(golden) : -1 } };
  });
}

async function rankCrisisState(page) {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll('#overview-view .rank-item')].map((li) => {
      const btn = li.querySelector('.rank-btn'); const chip = li.querySelector('.rank-crisis');
      return {
        civId: btn ? Number(btn.dataset.civId) : null, hidden: chip ? chip.hidden : null,
        text: chip ? chip.textContent : '', title: chip ? chip.title : '',
        btnTitle: btn ? btn.title : '', aria: btn ? btn.getAttribute('aria-label') || '' : '',
        rect: chip ? (() => { const r = chip.getBoundingClientRect(); return { w: +r.width.toFixed(1), h: +r.height.toFixed(1) }; })() : null,
        display: chip ? getComputedStyle(chip).display : null, fontSize: chip ? getComputedStyle(chip).fontSize : null,
      };
    });
    return { rows, visibleCrisis: rows.filter((r) => r.hidden === false).map((r) => r.civId), hiddenCount: rows.filter((r) => r.hidden === true).length };
  });
}

async function testDetailAndHeir() {
  section('5. 고배율 상세 레이어 / 멸망 계승·흡수 UI (Dev-R3/U3)');

  await test('DETAIL-01', '고배율 상세 레이어(데스크톱 1440×900) — fit 레벨 0 → 실제 확대 조작으로 레벨 1(건물·라벨)·레벨 2(사람들)·축소/전체보기 복귀, 도시 선택/툴팁/도구 상호작용', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 550 });
    try {
      const { page, qa } = s;
      const fit = await waitDetailSettled(page, 300);
      assertEq(fit.detailLevel, 0, 'fit detailLevel'); assertEq(fit.info.level, 0, 'fit info.level');
      assertEq(fit.info.buildings, 0, 'fit buildings'); assertEq(fit.info.people, 0, 'fit people');
      assertEq(fit.label, '정치 지도', 'fit 라벨'); assertEq(fit.stateDetailLevel, 0, 'fit state detailLevel'); assertEq(fit.pillLevel, '0', 'fit pill dataset');
      assertEq(fit.hintShown, false, 'fit인데 확대 힌트가 이미 소진됨');
      const canvasFit = await canvasPng(page);
      // 실제 사용자 조작: #btn-zoom-in 클릭으로 2.44× (10.57px/tile) → 레벨 1
      let st = fit;
      for (let i = 0; i < 4; i += 1) st = await clickZoomStep(page, { selector: '#btn-zoom-in', waitMs: 300 });
      st = await waitDetailSettled(page, 320);
      assertClose(st.rel, Math.pow(1.25, 4), 0.04, '레벨 1 진입 상대 배율(2.44×)');
      assert(st.pxPerTile >= st.info.buildingThreshold && st.pxPerTile < st.info.peopleThreshold, `레벨 1 배율 범위 이탈: ${st.pxPerTile}px/tile (b=${st.info.buildingThreshold}, p=${st.info.peopleThreshold})`);
      assertEq(st.detailLevel, 1, '레벨 1 detailLevel'); assertEq(st.info.level, 1, '레벨 1 info.level');
      assert(st.info.buildings > 0, `레벨 1 건물 0개: ${JSON.stringify(st.info)}`); assertEq(st.info.people, 0, '레벨 1 사람은 아직 0');
      assertEq(st.label, '정치 지도 · 건물', '레벨 1 라벨'); assertEq(st.stateDetailLevel, 1, '레벨 1 state'); assertEq(st.pillLevel, '1', '레벨 1 pill dataset'); assert(st.pillTitle.includes('건물'), `레벨 1 pill title: ${st.pillTitle}`);
      const canvasL1 = await canvasPng(page);
      assert(!canvasFit.equals(canvasL1), '레벨 1 진입 후 캔버스 시각 변화 없음');
      await shot(page, '29-desktop-detail-level1.png');
      const level1 = { rel: +st.rel.toFixed(3), pxPerTile: +st.pxPerTile.toFixed(2), buildings: st.info.buildings, people: st.info.people, label: st.label };
      // 계속 확대: 2클릭 더 → 3.81× (16.52px/tile) → 레벨 2
      for (let i = 0; i < 2; i += 1) st = await clickZoomStep(page, { selector: '#btn-zoom-in', waitMs: 300 });
      st = await waitDetailSettled(page, 360);
      assertClose(st.rel, Math.pow(1.25, 6), 0.05, '레벨 2 진입 상대 배율(3.81×)');
      assertEq(st.detailLevel, 2, '레벨 2 detailLevel'); assertEq(st.info.level, 2, '레벨 2 info.level');
      assert(st.pxPerTile >= st.info.peopleThreshold, `레벨 2 배율 미달: ${st.pxPerTile} < ${st.info.peopleThreshold}`);
      assert(st.info.buildings > 0, `레벨 2 건물 0개: ${JSON.stringify(st.info)}`);
      assert(st.info.people > 0 && st.info.people <= 300, `레벨 2 사람 수 이상(1..300): ${st.info.people}`);
      assertEq(st.label, '정치 지도 · 사람들', '레벨 2 라벨'); assertEq(st.stateDetailLevel, 2, '레벨 2 state'); assertEq(st.pillLevel, '2', '레벨 2 pill dataset'); assert(st.pillTitle.includes('사람들'), `레벨 2 pill title: ${st.pillTitle}`);
      const canvasL2 = await canvasPng(page);
      assert(!canvasL1.equals(canvasL2), '레벨 2 진입 후 캔버스 시각 변화 없음(사람 레이어)');
      await shot(page, '29b-desktop-detail-level2.png');
      const level2 = { rel: +st.rel.toFixed(3), pxPerTile: +st.pxPerTile.toFixed(2), buildings: st.info.buildings, people: st.info.people, label: st.label };
      // 레벨 2에서 기존 상호작용: 도시 클릭 선택/해제, 호버 툴팁, 축복 도구 호버
      const cityPt = await findTilePoint(page, 'city');
      assert(cityPt, '레벨 2에서 클릭 가능한 도시 타일을 찾지 못함');
      const cityInfo = await page.evaluate((cid) => { const sim = window.__worldflow.sim; const c = sim.getCity(cid); const civ = c ? sim.getCiv(c.ownerId) : null; return c && civ ? { cityName: c.name, ownerId: c.ownerId, ownerName: civ.name } : null; }, cityPt.cityId);
      assert(cityInfo, '도시 정보 조회 실패');
      await page.mouse.click(cityPt.cx, cityPt.cy); await page.waitForTimeout(430);
      let sel = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, name: document.querySelector('#civ-view .civ-name')?.textContent || '', viewHidden: document.getElementById('civ-view').hidden, label: document.getElementById('map-mode-label').textContent }));
      assert(sel.sel === cityInfo.ownerId && sel.title === '문명 관찰' && sel.viewHidden === false && sel.name === cityInfo.ownerName, `레벨 2 도시 클릭 선택 실패: ${JSON.stringify({ cityInfo, sel })}`);
      assertEq(sel.label, '정치 지도 · 사람들', '도시 선택 후에도 라벨 유지');
      await page.mouse.click(cityPt.cx, cityPt.cy); await page.waitForTimeout(400);
      sel = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, viewHidden: document.getElementById('civ-view').hidden }));
      assert(sel.sel === null && sel.title === '세계 총람' && sel.viewHidden === true, `레벨 2 도시 재클릭 해제 실패: ${JSON.stringify(sel)}`);
      await page.mouse.move(720, 20); await page.waitForTimeout(140);
      await page.mouse.move(cityPt.cx, cityPt.cy); await page.waitForTimeout(300);
      const tip = await page.evaluate(() => { const t = document.getElementById('map-tooltip'); const tr = t.getBoundingClientRect(); const sr = document.getElementById('map-stage').getBoundingClientRect(); return { hidden: t.hidden, text: t.innerText.replace(/\n+/g, ' | '), inside: tr.left >= sr.left - 0.5 && tr.right <= sr.right + 0.5 && tr.top >= sr.top - 0.5 && tr.bottom <= sr.bottom + 0.5 }; });
      assert(tip.hidden === false && tip.text.includes(cityInfo.cityName) && tip.text.includes('인구') && tip.inside, `레벨 2 도시 툴팁 이상: ${JSON.stringify(tip)}`);
      await page.click('.tool-btn[data-tool="bless"]'); await page.waitForTimeout(260);
      assertEq(await page.evaluate(() => ({ tool: window.__worldflow.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden })).then((x) => `${x.tool}/${x.bannerHidden}`), 'bless/false', '레벨 2 축복 도구 활성');
      const pt = await findTilePoint(page, 'civ');
      assert(pt, '레벨 2에서 호버 가능한 문명 영토 타일 없음');
      await page.mouse.move(pt.cx, pt.cy); await page.waitForTimeout(280);
      const toolTip = await page.evaluate(() => ({ hidden: document.getElementById('map-tooltip').hidden, cls: document.querySelector('#map-tooltip .tt-valid')?.className || '', text: document.querySelector('#map-tooltip .tt-valid')?.innerText || '', label: document.getElementById('map-mode-label').textContent }));
      assert(toolTip.hidden === false && toolTip.cls.includes('is-ok') && toolTip.text.includes('축복'), `레벨 2 도구 호버 안내 이상: ${JSON.stringify(toolTip)}`);
      assertEq(toolTip.label, '정치 지도 · 사람들', '도구 호버 중 라벨 유지');
      await page.keyboard.press('Escape'); await page.waitForTimeout(200);
      assertEq(await page.evaluate(() => window.__worldflow.state.activeTool), null, '레벨 2 도구 Esc 취소');
      await page.mouse.move(720, 20); await page.waitForTimeout(120);
      // 축소로 레벨 0 복귀 (버튼 3회)
      for (let i = 0; i < 3; i += 1) st = await clickZoomStep(page, { selector: '#btn-zoom-out', waitMs: 280 });
      st = await waitDetailSettled(page, 300);
      assert(st.pxPerTile < st.info.buildingThreshold, `축소 후 임계값 미만 아님: ${st.pxPerTile} vs ${st.info.buildingThreshold}`);
      assertEq(st.detailLevel, 0, '축소 후 detailLevel 0'); assertEq(st.label, '정치 지도', '축소 후 라벨'); assertEq(st.info.buildings, 0, '축소 후 buildings 0'); assertEq(st.info.people, 0, '축소 후 people 0'); assertEq(st.pillLevel, '0', '축소 후 pill dataset');
      // F 전체보기 (키보드)
      await page.locator('#world-canvas').focus(); await page.keyboard.press('f'); await waitDetailSettled(page, 350);
      st = await readDetailState(page);
      assertClose(st.rel, 1, 0.01, 'F 전체보기 배율'); assertEq(st.detailLevel, 0, 'F 후 detailLevel 0'); assertEq(st.label, '정치 지도', 'F 후 라벨');
      // 다시 레벨 1까지 확대 후 전체보기 버튼 리셋
      for (let i = 0; i < 4; i += 1) st = await clickZoomStep(page, { selector: '#btn-zoom-in', waitMs: 260 });
      st = await waitDetailSettled(page, 300);
      assertEq(st.detailLevel, 1, '리셋 전 레벨 1 재진입');
      await page.click('#btn-reset-view'); st = await waitDetailSettled(page, 350);
      assertClose(st.rel, 1, 0.01, '전체보기 버튼 배율'); assertEq(st.detailLevel, 0, '전체보기 버튼 후 detailLevel 0'); assertEq(st.label, '정치 지도', '전체보기 버튼 후 라벨'); assertEq(st.info.buildings, 0, '전체보기 후 buildings 0'); assertEq(st.info.people, 0, '전체보기 후 people 0');
      const canvasReset = await canvasPng(page);
      assert(!canvasReset.equals(canvasL2), '전체보기 복귀 후 캔버스가 레벨 2와 동일');
      assertClean(qa, 'DETAIL-01');
      metrics.detail = { ...(metrics.detail || {}), desktop1440: { fit: { fitZoom: +fit.fitZoom.toFixed(3), pxPerTile: +fit.pxPerTile.toFixed(2), label: fit.label, buildings: fit.info.buildings, people: fit.info.people, canvasBytes: canvasFit.length }, level1, level2, reset: { rel: +st.rel.toFixed(3), label: st.label, buildings: st.info.buildings, people: st.info.people }, cityInteraction: { city: cityInfo.cityName, owner: cityInfo.ownerName }, toolHover: toolTip.text.slice(0, 40), canvasBytes: { fit: canvasFit.length, level1: canvasL1.length, level2: canvasL2.length, reset: canvasReset.length } } };
      return metrics.detail.desktop1440;
    } finally { await s.close(); }
  });

  await test('DETAIL-02', '확대 안내 힌트(세션 1회)·레벨 직행 시 생략·모바일 390/가로 844 터치 줌 레벨 1·2·1920 fit 레벨 0·기존 모바일 시트/툴 유지', async () => {
    const out = {};
    // A) 데스크톱 1440×900 — 125%에서 힌트 1회, 축소/재확대/새 세계 후 재표시 없음
    {
      const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
      try {
        const { page, qa } = s;
        await installHintRecorder(page);
        const fit = await waitDetailSettled(page, 300);
        assertEq(fit.label, '정치 지도', 'A fit 라벨'); assertEq(fit.hintShown, false, 'A fit 힌트 미소진');
        let st = await clickZoomStep(page, { selector: '#btn-zoom-in', waitMs: 850 });
        assertClose(st.rel, 1.25, 0.03, 'A 125% 배율');
        assert(st.pxPerTile < st.info.buildingThreshold, `125%에서 이미 건물 임계값 도달: ${st.pxPerTile} vs ${st.info.buildingThreshold}`);
        assertEq(st.detailLevel, 0, 'A 125% 레벨 0'); assertEq(st.label, '정치 지도', 'A 125% 라벨');
        let hints = await hintToasts(page);
        assertEq(hints.length, 1, `A 첫 확대 후 힌트 토스트 수: ${JSON.stringify(hints)}`);
        const h0 = hints[0];
        assert(h0.kind === 'info' && h0.role === 'status' && h0.title === '지도 확대' && h0.msg === DETAIL_HINT_TEXT, `힌트 토스트 내용/속성 이상: ${JSON.stringify(h0)}`);
        assertEq(st.hintShown, true, 'A 힌트 소진 플래그');
        await shot(page, '29c-desktop-detail-hint.png');
        // 축소 → 재확대 → 힌트 재표시 없음
        await page.click('#btn-zoom-out'); await waitDetailSettled(page, 420);
        st = await clickZoomStep(page, { selector: '#btn-zoom-in', waitMs: 850 });
        hints = await hintToasts(page);
        assertEq(hints.length, 1, `A 재확대 후 힌트 재표시: ${JSON.stringify(hints)}`);
        // 새 세계 후에도 재표시 없음
        await page.click('#btn-new-world'); await waitReady(page); await page.waitForTimeout(500);
        if (await page.evaluate(() => window.__worldflow.state.playing)) { await page.click('#btn-play'); await page.waitForTimeout(160); }
        const nf = await waitDetailSettled(page, 250);
        assertEq(nf.label, '정치 지도', '새 세계 fit 라벨'); assertEq(nf.detailLevel, 0, '새 세계 fit 레벨 0'); assertEq(nf.hintShown, true, '새 세계 힌트 플래그 유지');
        st = await clickZoomStep(page, { selector: '#btn-zoom-in', waitMs: 850 });
        hints = await hintToasts(page);
        assertEq(hints.length, 1, `A 새 세계 후 재확대 힌트 재표시: ${JSON.stringify(hints)}`);
        assertEq(st.hintShown, true, 'A 새 세계 후 힌트 플래그 유지');
        assertEq(st.label, '정치 지도', 'A 새 세계 재확대 125% 라벨'); assertEq(st.detailLevel, 0, 'A 새 세계 재확대 125% 레벨 0');
        assertClean(qa, 'DETAIL-02 A');
        out.desktopHint = { first: h0, totalHintToasts: hints.length, newWorldSeed: nf.seed, oldWorldSeed: fit.seed };
      } finally { await s.close(); }
    }
    // B) 데스크톱 — 350ms 유예 내 휠로 레벨 1 직행 시 힌트 생략
    {
      const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
      try {
        const { page, qa } = s;
        await installHintRecorder(page);
        const cbox = await page.locator('#world-canvas').boundingBox();
        await page.mouse.move(cbox.x + cbox.width / 2, cbox.y + cbox.height / 2);
        await page.mouse.wheel(0, -400); // 1.8× fit (7.8px/tile) — 레벨 0
        await page.mouse.wheel(0, -130); // ×1.247 → 2.24× fit (9.72px/tile) — 레벨 1
        const st = await waitDetailSettled(page, 950);
        const expRel = 1.8 * Math.exp(0.0017 * 130);
        assertClose(st.rel, expRel, 0.08, 'B 휠 확대 배율');
        assert(st.detailLevel === 1 && st.info.level === 1, `휠 직접 확대가 레벨 1 도달 실패: ${JSON.stringify({ rel: st.rel, px: st.pxPerTile, level: st.detailLevel })}`);
        assert(st.info.buildings > 0 && st.info.people === 0, `B 레벨 1 건물/사람 수 이상: ${JSON.stringify(st.info)}`);
        assertEq(st.label, '정치 지도 · 건물', 'B 라벨');
        let hints = await hintToasts(page);
        assertEq(hints.length, 0, `350ms 유예 내 레벨 1 직행인데 힌트 표시됨: ${JSON.stringify(hints)}`);
        assertEq(st.hintShown, true, 'B 힌트 생략 플래그');
        await page.click('#btn-reset-view'); await waitDetailSettled(page, 320);
        await clickZoomStep(page, { selector: '#btn-zoom-in', waitMs: 850 });
        hints = await hintToasts(page);
        assertEq(hints.length, 0, `B 레벨 직행 후 재확대 힌트 표시: ${JSON.stringify(hints)}`);
        assertClean(qa, 'DETAIL-02 B');
        out.directZoom = { rel: +st.rel.toFixed(3), pxPerTile: +st.pxPerTile.toFixed(2), buildings: st.info.buildings, people: st.info.people, hints: 0 };
      } finally { await s.close(); }
    }
    // C) 모바일 390×844 DPR2 터치 — 힌트 1회, 줌 버튼으로 레벨 1·2, 레이아웃, 시트/툴 유지
    {
      const s = await openPage({ width: 390, height: 844, mobile: true, dpr: 2, pause: true, waitMs: 500 });
      try {
        const { page, qa } = s;
        await installHintRecorder(page);
        const fit = await waitDetailSettled(page, 300);
        const tap = async (sel) => { const b = await page.locator(sel).first().boundingBox(); if (!b) throw new Error(`tap target not found: ${sel}`); await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); };
        assertEq(fit.detailLevel, 0, 'C mobile fit level'); assertEq(fit.label, '정치 지도', 'C mobile fit 라벨'); assert(fit.info.buildings === 0 && fit.info.people === 0, 'C mobile fit counts');
        assert(fit.doc.sw <= 391 && fit.doc.sh <= 845, `C mobile fit 문서 넘침: ${JSON.stringify(fit.doc)}`);
        assert(fit.modePill.left >= 0 && fit.modePill.right <= 390 && fit.mapControls.right <= 390 && fit.modePill.right <= fit.mapControls.left + 0.5, `C mobile fit pill/controls 겹침/넘침: pill=${JSON.stringify(fit.modePill)} ctrl=${JSON.stringify(fit.mapControls)}`);
        let cur = await clickZoomStep(page, { selector: '#btn-zoom-in', mobile: true, waitMs: 850 });
        let hints = await hintToasts(page);
        assertEq(hints.length, 1, `C mobile 첫 확대 힌트 수: ${JSON.stringify(hints)}`);
        assert(hints[0].kind === 'info' && hints[0].msg === DETAIL_HINT_TEXT, `C mobile 힌트 내용: ${JSON.stringify(hints[0])}`);
        assertEq(cur.detailLevel, 0, 'C mobile 125% 레벨 0'); assertEq(cur.label, '정치 지도', 'C mobile 125% 라벨');
        await shot(page, '29d-mobile-390-hint.png');
        let taps = 1; let l1 = null; let l2 = null;
        for (let i = 0; i < 16; i += 1) {
          if (cur.detailLevel === 1 && !l1) l1 = { ...cur, taps };
          if (cur.detailLevel === 2) { l2 = { ...cur, taps }; break; }
          cur = await clickZoomStep(page, { selector: '#btn-zoom-in', mobile: true, waitMs: 320 });
          taps += 1;
        }
        assert(l1 && l1.info.level === 1 && l1.info.buildings > 0 && l1.info.people === 0 && l1.label === '정치 지도 · 건물', `C mobile 레벨 1 상태 이상: ${JSON.stringify(l1 && { taps: l1.taps, info: l1.info, label: l1.label })}`);
        assert(l2 && l2.info.level === 2 && l2.info.buildings > 0 && l2.info.people > 0 && l2.info.people <= 300 && l2.label === '정치 지도 · 사람들', `C mobile 레벨 2 상태 이상: ${JSON.stringify(l2 && { taps: l2.taps, info: l2.info, label: l2.label })}`);
        for (const [tag, x] of [['L1', l1], ['L2', l2]]) {
          assert(x.doc.sw <= 391 && x.doc.sh <= 845, `C mobile ${tag} 문서 넘침: ${JSON.stringify(x.doc)}`);
          assert(x.modePill.left >= 0 && x.modePill.right <= 390 && x.mapControls.right <= 390 && x.modePill.right <= x.mapControls.left + 0.5, `C mobile ${tag} pill/controls 겹침/넘침: ${JSON.stringify({ pill: x.modePill, ctrl: x.mapControls })}`);
          assertEq(x.pillLevel, String(x.detailLevel), `C mobile ${tag} pill dataset`);
        }
        hints = await hintToasts(page);
        assertEq(hints.length, 1, `C mobile 힌트 1회성 위반: ${JSON.stringify(hints)}`);
        await shot(page, '29e-mobile-390-people.png');
        // 기존 모바일 상호작용 유지: 시트 열기/닫기, 도구 선택/해제
        await tap('.mtab[data-tab="chronicle"]'); await page.waitForTimeout(420);
        let sheet = await page.evaluate(() => ({ tab: document.body.dataset.mobileTab, vis: getComputedStyle(document.getElementById('chronicle-panel')).visibility, rect: (() => { const r = document.getElementById('chronicle-panel').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)]; })(), label: document.getElementById('map-mode-label').textContent }));
        assert(sheet.tab === 'chronicle' && sheet.vis === 'visible' && sheet.rect[0] >= 0 && sheet.rect[2] <= 390, `C mobile 연대기 시트 이상: ${JSON.stringify(sheet)}`);
        await tap('#chronicle-panel [data-close-panel]'); await page.waitForTimeout(420);
        sheet = await page.evaluate(() => ({ tab: document.body.dataset.mobileTab, vis: getComputedStyle(document.getElementById('chronicle-panel')).visibility, label: document.getElementById('map-mode-label').textContent }));
        assert(sheet.tab === 'map' && sheet.vis === 'hidden' && sheet.label === '정치 지도 · 사람들', `C mobile 시트 닫기 후 상태/라벨 이상: ${JSON.stringify(sheet)}`);
        await tap('.tool-btn[data-tool="bless"]'); await page.waitForTimeout(280);
        let toolSt = await page.evaluate(() => ({ tool: window.__worldflow.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden, pressed: document.querySelector('.tool-btn[data-tool="bless"]').getAttribute('aria-pressed') }));
        assert(toolSt.tool === 'bless' && toolSt.bannerHidden === false && toolSt.pressed === 'true', `C mobile 도구 선택 실패: ${JSON.stringify(toolSt)}`);
        await tap('.tool-btn[data-tool="bless"]'); await page.waitForTimeout(280);
        toolSt = await page.evaluate(() => ({ tool: window.__worldflow.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden, label: document.getElementById('map-mode-label').textContent }));
        assert(toolSt.tool === null && toolSt.bannerHidden === true && toolSt.label === '정치 지도 · 사람들', `C mobile 도구 취소/라벨 유지 실패: ${JSON.stringify(toolSt)}`);
        assertClean(qa, 'DETAIL-02 C');
        out.mobile390 = { fitZoom: +fit.fitZoom.toFixed(3), fitPxPerTile: +fit.pxPerTile.toFixed(2), fit: { label: fit.label, buildings: fit.info.buildings, people: fit.info.people }, level1: { taps: l1.taps, rel: +l1.rel.toFixed(3), pxPerTile: +l1.pxPerTile.toFixed(2), buildings: l1.info.buildings, people: l1.info.people, label: l1.label }, level2: { taps: l2.taps, rel: +l2.rel.toFixed(3), pxPerTile: +l2.pxPerTile.toFixed(2), buildings: l2.info.buildings, people: l2.info.people, label: l2.label }, hint: hints[0], sheetAndToolStable: true };
      } finally { await s.close(); }
    }
    // D) 가로 모바일 844×390 DPR2 터치 — 레벨 1·2 진입/라벨/레이아웃
    {
      const s = await openPage({ width: 844, height: 390, mobile: true, dpr: 2, pause: true, waitMs: 500 });
      try {
        const { page, qa } = s;
        await installHintRecorder(page);
        const fit = await waitDetailSettled(page, 300);
        assertEq(fit.detailLevel, 0, 'D landscape fit level'); assertEq(fit.label, '정치 지도', 'D landscape fit 라벨');
        assert(fit.doc.sw <= 845 && fit.doc.sh <= 391, `D landscape fit 문서 넘침: ${JSON.stringify(fit.doc)}`);
        assert(fit.modePill.left >= 0 && fit.modePill.right <= 844 && fit.mapControls.right <= 844 && fit.modePill.right <= fit.mapControls.left + 0.5, `D landscape fit pill/controls 겹침/넘침: ${JSON.stringify({ pill: fit.modePill, ctrl: fit.mapControls })}`);
        let cur = await clickZoomStep(page, { selector: '#btn-zoom-in', mobile: true, waitMs: 850 });
        let hints = await hintToasts(page);
        assertEq(hints.length, 1, `D landscape 첫 확대 힌트 수: ${JSON.stringify(hints)}`);
        let taps = 1; let l1 = null; let l2 = null;
        for (let i = 0; i < 18; i += 1) {
          if (cur.detailLevel === 1 && !l1) l1 = { ...cur, taps };
          if (cur.detailLevel === 2) { l2 = { ...cur, taps }; break; }
          cur = await clickZoomStep(page, { selector: '#btn-zoom-in', mobile: true, waitMs: 320 });
          taps += 1;
        }
        assert(l1 && l1.info.level === 1 && l1.info.buildings > 0 && l1.info.people === 0 && l1.label === '정치 지도 · 건물', `D landscape 레벨 1 상태 이상: ${JSON.stringify(l1 && { taps: l1.taps, info: l1.info, label: l1.label, rel: l1.rel })}`);
        assert(l2 && l2.info.level === 2 && l2.info.buildings > 0 && l2.info.people > 0 && l2.info.people <= 300 && l2.label === '정치 지도 · 사람들', `D landscape 레벨 2 상태 이상: ${JSON.stringify(l2 && { taps: l2.taps, info: l2.info, label: l2.label, rel: l2.rel })}`);
        for (const [tag, x] of [['L1', l1], ['L2', l2]]) {
          assert(x.doc.sw <= 845 && x.doc.sh <= 391, `D landscape ${tag} 문서 넘침: ${JSON.stringify(x.doc)}`);
          assert(x.modePill.left >= 0 && x.modePill.right <= 844 && x.mapControls.right <= 844 && x.modePill.right <= x.mapControls.left + 0.5, `D landscape ${tag} pill/controls 겹침/넘침: ${JSON.stringify({ pill: x.modePill, ctrl: x.mapControls })}`);
        }
        hints = await hintToasts(page);
        assertEq(hints.length, 1, `D landscape 힌트 1회성 위반: ${JSON.stringify(hints)}`);
        await shot(page, '29f-landscape-844-level2.png');
        assertClean(qa, 'DETAIL-02 D');
        out.landscape844 = { fitZoom: +fit.fitZoom.toFixed(3), fitPxPerTile: +fit.pxPerTile.toFixed(2), level1: { taps: l1.taps, rel: +l1.rel.toFixed(3), pxPerTile: +l1.pxPerTile.toFixed(2), buildings: l1.info.buildings, people: l1.info.people, label: l1.label }, level2: { taps: l2.taps, rel: +l2.rel.toFixed(3), pxPerTile: +l2.pxPerTile.toFixed(2), buildings: l2.info.buildings, people: l2.info.people, label: l2.label }, hintCount: hints.length };
      } finally { await s.close(); }
    }
    // E) 1920×1080 fit에서도 항상 레벨 0
    {
      const s = await openPage({ width: 1920, height: 1080, pause: true, waitMs: 500 });
      try {
        const { page, qa } = s;
        const st = await waitDetailSettled(page, 300);
        assertEq(st.detailLevel, 0, '1920 fit detailLevel'); assertEq(st.info.level, 0, '1920 fit info.level');
        assert(st.info.buildings === 0 && st.info.people === 0, `1920 fit 건물/사람 0 아님: ${JSON.stringify(st.info)}`);
        assertEq(st.label, '정치 지도', '1920 fit 라벨'); assert(st.pxPerTile < st.info.buildingThreshold, `1920 fit px(${st.pxPerTile})가 건물 임계값 이상`);
        assertClean(qa, 'DETAIL-02 E');
        out.fit1920 = { fitZoom: +st.fitZoom.toFixed(3), pxPerTile: +st.pxPerTile.toFixed(2), buildingThreshold: st.info.buildingThreshold, label: st.label };
      } finally { await s.close(); }
    }
    metrics.detail = { ...(metrics.detail || {}), hintMobile: out };
    return out;
  });

  await test('DETAIL-VIS', '고배율 상세 레이어 시각/성능 — 시대별 도시 확대(고대·중세·산업·현대)·도구 호버·모바일/가로·FPS/프레임/메모리·1280/1024/1920 진입 배율', async () => {
    const vis = {};
    const snap = snapshotAnalysis;
    const early = snap?.eraSamples?.[1] || null;
    const mid = snap?.eraSamples?.[3] || null;
    const ind = snap?.eraSamples?.[5] || null;
    assert(early && mid && ind, `시대 표본 누락: ${JSON.stringify({ early, mid, ind })}`);
    // 1) 데스크톱 1440×900 — 시대별 스크린샷 + FPS/메모리
    {
      const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
      try {
        const { page, qa, context } = s;
        const beforeMem = await getHeapAndDom(context, page);
        const focusCity = async (c, rel, waitMs = 950) => {
          await page.evaluate(({ x, y, rel }) => { window.__worldflow.state.renderer.focusOn(x, y, rel); }, { x: c.x, y: c.y, rel });
          return waitDetailSettled(page, waitMs);
        };
        let st = await focusCity(early, 2.6, 950);
        assertEq(st.detailLevel, 1, '초기 레벨 1 detailLevel');
        assert(st.info.buildings > 0 && st.info.people === 0, `초기 레벨 1 상태 이상(${early.civName}/${early.cityName}): ${JSON.stringify(st.info)}`);
        assertEq(st.label, '정치 지도 · 건물', '초기 레벨 1 라벨');
        await shot(page, '31-desktop-detail-early.png');
        vis.earlyLevel1 = { era: 1, year: early.year, civ: early.civName, city: early.cityName, rel: +st.rel.toFixed(2), pxPerTile: +st.pxPerTile.toFixed(2), buildings: st.info.buildings, people: st.info.people, label: st.label };
        // 초기 근접(사람들)
        st = await focusCity(early, 7.5, 1100);
        assertEq(st.detailLevel, 2, '초기 레벨 2 detailLevel');
        assert(st.info.buildings > 0 && st.info.people > 0 && st.info.people <= 300, `초기 레벨 2 상태 이상: ${JSON.stringify(st.info)}`);
        assertEq(st.label, '정치 지도 · 사람들', '초기 레벨 2 라벨');
        await shot(page, '32-desktop-detail-people-early.png');
        vis.earlyLevel2 = { rel: +st.rel.toFixed(2), pxPerTile: +st.pxPerTile.toFixed(2), buildings: st.info.buildings, people: st.info.people, label: st.label };
        // 레벨 1/2 FPS 샘플(2초) + 메모리
        await focusCity(early, 2.6, 750);
        const fpsL1 = await sampleRaf(page, 2000);
        const atL1 = await readDetailState(page);
        await focusCity(early, 7.5, 750);
        const fpsL2 = await sampleRaf(page, 2000);
        const atL2 = await readDetailState(page);
        const afterMem = await getHeapAndDom(context, page);
        assert(fpsL1.fps >= 8 && fpsL1.max < 600, `레벨 1 FPS 이상: ${JSON.stringify(fpsL1)}`);
        assert(fpsL2.fps >= 8 && fpsL2.max < 600, `레벨 2 FPS 이상: ${JSON.stringify(fpsL2)}`);
        assert(atL1.detailLevel === 1 && atL2.detailLevel === 2, `FPS 샘플 중 레벨 유지 실패: L1=${atL1.detailLevel}, L2=${atL2.detailLevel}`);
        assert(afterMem.heapUsedMB < 120, `고배율 힙 과다: ${afterMem.heapUsedMB}MB`);
        assert(afterMem.heapUsedMB - beforeMem.heapUsedMB < 45, `고배율 진입 후 힙 급증: ${beforeMem.heapUsedMB}→${afterMem.heapUsedMB}MB`);
        assert(afterMem.domNodes - beforeMem.domNodes < 1200, `고배율 진입 후 DOM 노드 급증: ${beforeMem.domNodes}→${afterMem.domNodes}`);
        vis.perf = { level1: { fps: fpsL1, buildings: atL1.info.buildings, people: atL1.info.people, pxPerTile: +atL1.pxPerTile.toFixed(2) }, level2: { fps: fpsL2, buildings: atL2.info.buildings, people: atL2.info.people, pxPerTile: +atL2.pxPerTile.toFixed(2) }, heap: { before: { heapUsedMB: beforeMem.heapUsedMB, domNodes: beforeMem.domNodes }, after: { heapUsedMB: afterMem.heapUsedMB, domNodes: afterMem.domNodes } } };
        // 레벨 2에서 축복 도구 호버(시각 증거)
        await page.click('.tool-btn[data-tool="bless"]'); await page.waitForTimeout(260);
        const pt = await page.evaluate(({ x, y }) => {
          const wf = window.__worldflow; const sim = wf.sim; const r = wf.state.renderer; const canvas = document.getElementById('world-canvas'); const cr = canvas.getBoundingClientRect();
          let best = null; let bestD = Infinity;
          for (let ty = 0; ty < 104; ty += 1) for (let tx = 0; tx < 168; tx += 1) {
            const owner = sim.tileOwner[ty * 168 + tx];
            if (owner < 0) continue; const civ = sim.getCiv(owner); if (!civ || !civ.alive) continue;
            const p = r.tileToScreen(tx, ty); const cx = cr.left + p.x; const cy = cr.top + p.y;
            if (p.x < 8 || p.y < 8 || p.x > cr.width - 8 || p.y > cr.height - 8) continue;
            if (document.elementFromPoint(cx, cy) !== canvas) continue;
            const d = Math.hypot(tx - x, ty - y); if (d >= 1.2 && d < bestD) { bestD = d; best = { x: tx, y: ty, cx, cy }; }
          }
          return best;
        }, { x: early.x, y: early.y });
        assert(pt, '고배율 도구 호버용 영토 타일을 찾지 못함');
        await page.mouse.move(pt.cx, pt.cy); await page.waitForTimeout(300);
        const toolTip = await page.evaluate(() => ({ hidden: document.getElementById('map-tooltip').hidden, cls: document.querySelector('#map-tooltip .tt-valid')?.className || '', text: document.querySelector('#map-tooltip .tt-valid')?.innerText || '', label: document.getElementById('map-mode-label').textContent, people: window.__worldflow.state.renderer.getDetailInfo().people }));
        assert(toolTip.hidden === false && toolTip.cls.includes('is-ok') && toolTip.text.includes('축복'), `고배율 도구 호버 안내 이상: ${JSON.stringify(toolTip)}`);
        assertEq(toolTip.label, '정치 지도 · 사람들', '고배율 도구 호버 라벨');
        await shot(page, '35-desktop-detail-tool.png');
        vis.toolHover = { text: toolTip.text.replace(/\n+/g, ' | ').slice(0, 60), label: toolTip.label, people: toolTip.people, tile: [pt.x, pt.y] };
        await page.keyboard.press('Escape'); await page.waitForTimeout(180);
        await page.mouse.move(720, 20); await page.waitForTimeout(120);
        // 중세
        await syncUiAfterTick(page, mid.year); await page.waitForTimeout(520);
        st = await focusCity(mid, 6.5, 1100);
        const midOwner = await page.evaluate((cityId) => { const sim = window.__worldflow.sim; const city = sim.getCity(cityId); const civ = city ? sim.getCiv(city.ownerId) : null; return city ? { alive: city.alive !== false, ownerName: civ?.name, era: civ?.era, cityName: city.name, year: sim.year } : null; }, mid.cityId);
        assert(midOwner && midOwner.alive && midOwner.era === 3, `중세 표본 도시 시대 이상: ${JSON.stringify(midOwner)}`);
        assertEq(st.detailLevel, 2, '중세 detailLevel'); assert(st.info.buildings > 0 && st.info.people > 0, `중세 상세 수 이상: ${JSON.stringify(st.info)}`); assertEq(st.label, '정치 지도 · 사람들', '중세 라벨');
        await shot(page, '33-desktop-detail-mid.png');
        vis.mid = { era: 3, year: mid.year, civ: midOwner.ownerName, city: midOwner.cityName, rel: +st.rel.toFixed(2), pxPerTile: +st.pxPerTile.toFixed(2), buildings: st.info.buildings, people: st.info.people, label: st.label };
        // 산업
        await syncUiAfterTick(page, ind.year); await page.waitForTimeout(520);
        st = await focusCity(ind, 6.5, 1100);
        const indOwner = await page.evaluate((cityId) => { const sim = window.__worldflow.sim; const city = sim.getCity(cityId); const civ = city ? sim.getCiv(city.ownerId) : null; return city ? { alive: city.alive !== false, ownerName: civ?.name, era: civ?.era, cityName: city.name, year: sim.year } : null; }, ind.cityId);
        assert(indOwner && indOwner.alive && indOwner.era === 5, `산업 표본 도시 시대 이상: ${JSON.stringify(indOwner)}`);
        assertEq(st.detailLevel, 2, '산업 detailLevel'); assert(st.info.buildings > 0 && st.info.people > 0, `산업 상세 수 이상: ${JSON.stringify(st.info)}`);
        await shot(page, '33b-desktop-detail-industrial.png');
        vis.industrial = { era: 5, year: ind.year, civ: indOwner.ownerName, city: indOwner.cityName, rel: +st.rel.toFixed(2), pxPerTile: +st.pxPerTile.toFixed(2), buildings: st.info.buildings, people: st.info.people, label: st.label };
        // 현대(1,301년)
        await syncUiAfterTick(page, 1301); await page.waitForTimeout(700);
        const lateTarget = await page.evaluate(() => { const sim = window.__worldflow.sim; const acts = sim.getActiveCivs().filter((c) => c.era === 6).sort((a, b) => (b.pop - a.pop) || (a.id - b.id)); const c = acts[0] || sim.getActiveCivs().sort((a, b) => b.pop - a.pop)[0]; const cap = sim.getCity(c.capitalCityId); return { civId: c.id, civName: c.name, era: c.era, cityId: cap.id, cityName: cap.name, x: cap.x, y: cap.y }; });
        assert(lateTarget && lateTarget.era === 6, `현대 문명 표본 없음: ${JSON.stringify(lateTarget)}`);
        st = await focusCity(lateTarget, 7.5, 1200);
        assertEq(st.detailLevel, 2, '현대 detailLevel'); assert(st.info.buildings > 0 && st.info.people > 0 && st.info.people <= 300, `현대 상세 수 이상: ${JSON.stringify(st.info)}`); assertEq(st.label, '정치 지도 · 사람들', '현대 라벨');
        await shot(page, '34-desktop-detail-late.png');
        vis.late = { era: 6, year: 1301, civ: lateTarget.civName, city: lateTarget.cityName, rel: +st.rel.toFixed(2), pxPerTile: +st.pxPerTile.toFixed(2), buildings: st.info.buildings, people: st.info.people, label: st.label };
        assertClean(qa, 'DETAIL-VIS desktop');
      } finally { await s.close(); }
    }
    // 2) 모바일 390×844 DPR2 — 초기 도시 근접 레벨 2
    {
      const s = await openPage({ width: 390, height: 844, mobile: true, dpr: 2, pause: true, waitMs: 500 });
      try {
        const { page, qa } = s;
        await page.evaluate(({ x, y }) => { window.__worldflow.state.renderer.focusOn(x, y, 11); }, { x: early.x, y: early.y });
        const st = await waitDetailSettled(page, 1100);
        assert(st.detailLevel === 2 && st.info.buildings > 0 && st.info.people > 0, `모바일 390 상세 레벨 2 상태 이상: ${JSON.stringify({ level: st.detailLevel, info: st.info, rel: st.rel, px: st.pxPerTile })}`);
        assertEq(st.label, '정치 지도 · 사람들', '모바일 390 상세 라벨');
        assert(st.doc.sw <= 391 && st.doc.sh <= 845, `모바일 390 상세 문서 넘침: ${JSON.stringify(st.doc)}`);
        assert(st.modePill.left >= 0 && st.modePill.right <= 390 && st.mapControls.right <= 390 && st.modePill.right <= st.mapControls.left + 0.5, `모바일 390 상세 pill/controls 겹침/넘침: ${JSON.stringify({ pill: st.modePill, ctrl: st.mapControls })}`);
        await shot(page, '36-mobile-390-detail.png');
        vis.mobile390 = { rel: +st.rel.toFixed(2), pxPerTile: +st.pxPerTile.toFixed(2), buildings: st.info.buildings, people: st.info.people, label: st.label, doc: st.doc, pill: st.modePill, controls: st.mapControls };
        assertClean(qa, 'DETAIL-VIS mobile');
      } finally { await s.close(); }
    }
    // 3) 가로 모바일 844×390 DPR2 — 초기 도시 근접 레벨 2
    {
      const s = await openPage({ width: 844, height: 390, mobile: true, dpr: 2, pause: true, waitMs: 500 });
      try {
        const { page, qa } = s;
        await page.evaluate(({ x, y }) => { window.__worldflow.state.renderer.focusOn(x, y, 13); }, { x: early.x, y: early.y });
        const st = await waitDetailSettled(page, 1100);
        assert(st.detailLevel === 2 && st.info.buildings > 0 && st.info.people > 0, `가로 844 상세 레벨 2 상태 이상: ${JSON.stringify({ level: st.detailLevel, info: st.info, rel: st.rel, px: st.pxPerTile })}`);
        assertEq(st.label, '정치 지도 · 사람들', '가로 844 상세 라벨');
        assert(st.doc.sw <= 845 && st.doc.sh <= 391, `가로 844 상세 문서 넘침: ${JSON.stringify(st.doc)}`);
        assert(st.modePill.left >= 0 && st.modePill.right <= 844 && st.mapControls.right <= 844 && st.modePill.right <= st.mapControls.left + 0.5, `가로 844 상세 pill/controls 겹침/넘침: ${JSON.stringify({ pill: st.modePill, ctrl: st.mapControls })}`);
        await shot(page, '37-landscape-844-detail.png');
        vis.landscape844 = { rel: +st.rel.toFixed(2), pxPerTile: +st.pxPerTile.toFixed(2), buildings: st.info.buildings, people: st.info.people, label: st.label, doc: st.doc, pill: st.modePill, controls: st.mapControls };
        assertClean(qa, 'DETAIL-VIS landscape');
      } finally { await s.close(); }
    }
    // 4) 1280×720 / 1024×768 / 1920×1080 진입 배율(실제 #btn-zoom-in 클릭) 및 가시성
    {
      const thresholds = {};
      for (const [label, w, h] of [['1280', 1280, 720], ['1024', 1024, 768], ['1920', 1920, 1080]]) {
        const s = await openPage({ width: w, height: h, pause: true, waitMs: 500 });
        try {
          const { page, qa } = s;
          const fit = await waitDetailSettled(page, 300);
          assertEq(fit.detailLevel, 0, `${label} fit detailLevel`); assertEq(fit.info.buildings, 0, `${label} fit buildings`); assertEq(fit.info.people, 0, `${label} fit people`); assertEq(fit.label, '정치 지도', `${label} fit 라벨`);
          const steps = [{ step: 0, rel: +fit.rel.toFixed(4), pxPerTile: +fit.pxPerTile.toFixed(3), level: 0, buildings: 0, people: 0, label: fit.label }];
          let st = fit; let firstL1 = null; let firstL2 = null;
          for (let i = 1; i <= 12; i += 1) {
            st = await clickZoomStep(page, { selector: '#btn-zoom-in', waitMs: 300 });
            const rec = { step: i, rel: +st.rel.toFixed(4), pxPerTile: +st.pxPerTile.toFixed(3), level: st.detailLevel, buildings: st.info.buildings, people: st.info.people, label: st.label };
            steps.push(rec);
            if (!firstL1 && st.detailLevel >= 1) firstL1 = { ...rec, info: { ...st.info }, stateLevel: st.stateDetailLevel, pillLevel: st.pillLevel, pillTitle: st.pillTitle };
            if (!firstL2 && st.detailLevel === 2) { firstL2 = { ...rec, info: { ...st.info }, stateLevel: st.stateDetailLevel, pillLevel: st.pillLevel, pillTitle: st.pillTitle }; break; }
          }
          assert(firstL1, `${label}: 레벨 1에 진입하지 못함 (steps=${JSON.stringify(steps.map((x) => [x.step, x.level, x.pxPerTile]))})`);
          assert(firstL2, `${label}: 레벨 2에 진입하지 못함 (steps=${JSON.stringify(steps.map((x) => [x.step, x.level, x.pxPerTile]))})`);
          assert(firstL1.level === 1 && firstL1.buildings > 0 && firstL1.people === 0 && firstL1.label === '정치 지도 · 건물' && firstL1.stateLevel === 1 && firstL1.pillLevel === '1', `${label} 레벨 1 가시성/라벨 이상: ${JSON.stringify(firstL1)}`);
          assert(firstL2.level === 2 && firstL2.buildings > 0 && firstL2.people > 0 && firstL2.people <= 300 && firstL2.label === '정치 지도 · 사람들' && firstL2.stateLevel === 2 && firstL2.pillLevel === '2', `${label} 레벨 2 가시성/라벨 이상: ${JSON.stringify(firstL2)}`);
          const bThr = firstL1.info.buildingThreshold; const pThr = firstL2.info.peopleThreshold;
          const prev1 = steps[firstL1.step - 1]; const prev2 = steps[firstL2.step - 1];
          assert(firstL1.pxPerTile >= bThr && prev1.pxPerTile < bThr, `${label} 건물 임계값 교차 이상: prev=${prev1.pxPerTile}, cur=${firstL1.pxPerTile}, thr=${bThr}`);
          assert(firstL2.pxPerTile >= pThr && prev2.pxPerTile < pThr, `${label} 사람 임계값 교차 이상: prev=${prev2.pxPerTile}, cur=${firstL2.pxPerTile}, thr=${pThr}`);
          const bRelExpected = bThr / fit.fitZoom; const pRelExpected = pThr / fit.fitZoom;
          assert(firstL1.rel >= bRelExpected - 0.01 && firstL1.rel <= bRelExpected * 1.26 + 0.03, `${label} 건물 진입 상대 배율 이상: ${firstL1.rel}× vs 임계 ${bRelExpected.toFixed(3)}×`);
          assert(firstL2.rel >= pRelExpected - 0.01 && firstL2.rel <= pRelExpected * 1.26 + 0.03, `${label} 사람 진입 상대 배율 이상: ${firstL2.rel}× vs 임계 ${pRelExpected.toFixed(3)}×`);
          thresholds[label] = { viewport: [w, h], fitZoom: +fit.fitZoom.toFixed(3), buildingThreshold: +bThr.toFixed(2), peopleThreshold: +pThr.toFixed(2), level1: { step: firstL1.step, rel: +firstL1.rel.toFixed(3), pxPerTile: +firstL1.pxPerTile.toFixed(2), relPct: Math.round(firstL1.rel * 100), buildings: firstL1.buildings, people: firstL1.people, thresholdRelPct: Math.round(bRelExpected * 100), label: firstL1.label }, level2: { step: firstL2.step, rel: +firstL2.rel.toFixed(3), pxPerTile: +firstL2.pxPerTile.toFixed(2), relPct: Math.round(firstL2.rel * 100), buildings: firstL2.buildings, people: firstL2.people, thresholdRelPct: Math.round(pRelExpected * 100), label: firstL2.label } };
          assertClean(qa, `DETAIL-VIS ${label}`);
        } finally { await s.close(); }
      }
      vis.thresholds = thresholds;
    }
    metrics.detail = { ...(metrics.detail || {}), vis };
    return vis;
  });

  await test('HEIR-01', '시민 혁명 계승 UI(시드 70417 동적 사례) — 1도시 위기 정권 교체: 옛 카드 "멸망함"·사유 "시민 혁명"·계승 블록/후계 칩·새 나라 "○○의 후계" 배지·같은 색/영토/도시 이전·collapse importance 3·활성 수 불변·연대기 클릭', async () => {
    const snap = snapshotAnalysis;
    const rev = snap?.crisis?.revolutionCase;
    assert(rev && rev.year != null && rev.oldCivId != null && rev.newCivId != null, `스냅샷에서 시민 혁명 사례를 찾지 못함: ${JSON.stringify(rev)}`);
    const pol = snap?.crisis?.policy || {};
    assert((pol.violations || []).length === 0 && (pol.secessionViolations || []).length === 0, `자연 붕괴/분열 정책 위반: ${JSON.stringify([...(pol.violations || []), ...(pol.secessionViolations || [])])}`);
    assertEq(pol.byKind?.absorb || 0, 0, '자연 이웃 흡수 붕괴 0'); assertEq(pol.byKind?.internal || 0, 0, '자연 내란 붕괴 0'); assertEq(pol.byKind?.successor || 0, 0, '자연 다중 후계 붕괴 0');
    assert((pol.byKind?.conquest || 0) > 0 && (pol.byKind?.revolution || 0) > 0, `자연 collapse 유형 누락: ${JSON.stringify(pol.byKind)}`);
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const out = { revolution: null };
      // ── A. 혁명 직전(1도시 위기 문명) ──
      await syncUiAfterTick(page, rev.preYear); await page.waitForTimeout(420);
      const pre = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const c = sim.getCiv(civId); return { year: sim.year, alive: c.alive, name: c.name, inCrisis: c.inCrisis, crisisYears: c.crisisYears, stability: c.stability, land: c.land, cityIds: c.cityIds.slice(), cityNames: c.cityIds.map((id) => sim.getCity(id)?.name || ''), colorName: c.colorName, colorMain: c.color?.main || '', colorBright: c.color?.bright || '', colorDark: c.color?.dark || '', active: sim.getActiveCivs().length, totalCivs: sim.civs.length }; }, rev.oldCivId);
      assert(pre.alive === true && pre.year === rev.preYear, `시민 혁명 직전 상태 이상: ${JSON.stringify(pre)}`);
      assert(pre.inCrisis === true && pre.cityIds.length === 1 && pre.cityIds[0] === rev.preState.cityIds[0], `시민 혁명 전제(1도시 위기) 이상: ${JSON.stringify({ inCrisis: pre.inCrisis, cityIds: pre.cityIds })}`);
      assertEq(rev.preState.inCrisis, true, '분석: 혁명 전 위기'); assertEq(rev.preState.cityCount, 1, '분석: 혁명 전 1도시');
      // 1도시 소국의 영토 타일은 개요 배율에서 DOM/엔티티에 가릴 수 있으므로 실제 총람 순위 행을 클릭해 선택한다.
      await page.click(`#overview-view .rank-btn[data-civ-id="${rev.oldCivId}"]`); await page.waitForTimeout(950);
      let card = await legacyCardState(page);
      assert(card.sel === rev.oldCivId && card.name === rev.oldName && card.status === '생존' && card.legacyHidden === true, `혁명 직전 카드 이상: ${JSON.stringify({ sel: card.sel, name: card.name, status: card.status, legacyHidden: card.legacyHidden })}`);
      const preBadge = await page.evaluate(() => ({ badge: document.querySelector('#civ-view .civ-badge.is-crisis')?.innerText.replace(/\n+/g, ' ').trim() || '', title: document.querySelector('#civ-view .civ-badge.is-crisis')?.getAttribute('title') || '' }));
      assert(preBadge.badge.includes('분열 위기') && preBadge.title === '안정도가 무너져 도시들이 반란으로 이탈할 수 있습니다', `혁명 전 위기 배지 이상: ${JSON.stringify(preBadge)}`);
      // ── B. 혁명 해로 1년 진행 — 선택 유지(옛 카드), 새 정권/영토/색/이벤트 검증 ──
      await page.evaluate((postYear) => { const sim = window.__worldflow.sim; let g = 0; while (sim.year < postYear && g++ < 100) sim.tick(1); window.__worldflow.refreshAll(); }, rev.year);
      await page.waitForTimeout(500);
      card = await legacyCardState(page);
      const post = await page.evaluate(({ oldId, newId, oldCityIds }) => {
        const sim = window.__worldflow.sim;
        const oldC = sim.getCiv(oldId); const nc = sim.getCiv(newId);
        let oldTilesLeft = 0; let newTiles = 0;
        for (let i = 0; i < sim.tileOwner.length; i += 1) { if (sim.tileOwner[i] === oldId) oldTilesLeft += 1; if (sim.tileOwner[i] === newId) newTiles += 1; }
        const cities = oldCityIds.map((id) => { const city = sim.getCity(id); return city ? { id, name: city.name, alive: city.alive !== false, ownerId: city.ownerId, ownerName: sim.getCiv(city.ownerId)?.name || '', isCapital: !!city.isCapital } : { id, missing: true }; });
        const ev = sim.events.find((e) => e.type === 'collapse' && e.civId === oldId);
        return {
          year: sim.year, active: sim.getActiveCivs().length, totalCivs: sim.civs.length,
          old: { alive: oldC.alive, diedYear: oldC.diedYear, cause: oldC.causeOfDeath, heirIds: (oldC.heirIds || []).slice(), successorIds: (oldC.successorIds || []).slice(), colorMain: oldC.color?.main || '', colorName: oldC.colorName },
          nc: nc ? { id: nc.id, name: nc.name, alive: nc.alive, bornYear: nc.bornYear, predecessorId: nc.predecessorId, founderLeader: nc.founderLeader ?? null, cityIds: nc.cityIds.slice(), cityCount: nc.cityCount, land: nc.land, pop: nc.pop, colorName: nc.colorName, colorMain: nc.color?.main || '', colorBright: nc.color?.bright || '', colorDark: nc.color?.dark || '' } : null,
          oldTilesLeft, newTiles, cities,
          event: ev ? { id: ev.id, type: ev.type, year: ev.year, title: ev.title, text: ev.text, importance: ev.importance, civId: ev.civId, cityId: ev.cityId, involved: ev.involved || [], successorIds: ev.successorIds || [], heirIds: ev.heirIds || [] } : null,
        };
      }, { oldId: rev.oldCivId, newId: rev.newCivId, oldCityIds: pre.cityIds });
      assert(post.year === rev.year && post.old.alive === false && post.old.diedYear === rev.year, `시민 혁명 미발생: ${JSON.stringify({ year: post.year, old: post.old })}`);
      assertEq(post.old.cause, '시민 혁명', '옛 문명 사인'); assertEq(post.old.heirIds.join(','), String(rev.newCivId), '옛 문명 heirIds'); assertEq(post.old.successorIds.join(','), String(rev.newCivId), '옛 문명 successorIds');
      assert(post.nc && post.nc.alive === true && post.nc.bornYear === rev.year && post.nc.predecessorId === rev.oldCivId, `새 정권 계승 정보 이상: ${JSON.stringify(post.nc)}`);
      assert(post.nc.cityCount === 1 && post.nc.cityIds.length === 1 && post.nc.cityIds[0] === pre.cityIds[0], `새 정권 도시/영토 승계 이상: ${JSON.stringify(post.nc.cityIds)}`);
      assert(post.nc.colorMain === pre.colorMain && post.nc.colorBright === pre.colorBright && post.nc.colorDark === pre.colorDark && post.nc.colorName === pre.colorName, `새 정권 색 계승 안 됨: ${JSON.stringify({ old: { m: pre.colorMain, b: pre.colorBright, d: pre.colorDark, n: pre.colorName }, new: post.nc })}`);
      assert(rev.colorInherited === true, '분석 단계 색 계승 플래그 false');
      assert(post.nc.founderLeader && post.event && post.event.text.includes(post.nc.founderLeader), `founderLeader/이벤트 지도자 누락: ${post.nc.founderLeader}`);
      assert(post.oldTilesLeft === 0, '옛 문명 소유 타일 잔존'); assertEq(post.newTiles, pre.land, '새 정권 영토 타일 = 옛 영토'); assertEq(post.nc.land, pre.land, '새 정권 land = 옛 land');
      assert(post.cities.length === 1 && post.cities.every((c) => c.alive === true && c.ownerId === rev.newCivId && c.isCapital === true), `혁명 도시 소유/수도 승계 이상: ${JSON.stringify(post.cities)}`);
      assertEq(post.active, pre.active, '시민 혁명 전후 활성 문명 수 불변'); assertEq(post.totalCivs, pre.totalCivs + 1, '옛 정권 + 새 정권(총 문명 +1, 활성 불변)');
      assert(post.event && post.event.type === 'collapse' && post.event.importance === 3 && post.event.year === rev.year, `시민 혁명 collapse 이벤트 이상: ${JSON.stringify(post.event)}`);
      assert(post.event.title === `멸망 — ${pre.name}, 시민 혁명으로 스러지다`, `시민 혁명 제목 이상: ${post.event.title}`);
      assert(post.event.text.includes(post.nc.name) && post.event.text.includes('시민군') && post.event.text.includes('옛 정권') && post.event.text.includes('도시와 백성') && post.event.text.includes('땅과 건물을 그대로 이어받') && post.event.text.includes(post.nc.founderLeader), `시민 혁명 본문 누락: ${post.event.text}`);
      assertEq(post.event.successorIds.join(','), String(rev.newCivId), 'collapse successorIds'); assertEq(post.event.heirIds.join(','), String(rev.newCivId), 'collapse heirIds');
      // 옛 카드 UI
      assert(card.sel === rev.oldCivId && card.name === rev.oldName && card.status === '멸망함' && card.statusDead === true && card.deathHidden === false, `시민 혁명 옛 카드 상태 이상: ${JSON.stringify({ sel: card.sel, name: card.name, status: card.status })}`);
      assert(card.deathText.includes('시민 혁명') && card.deathText.includes(String(rev.year)), `시민 혁명 사유/연도 표시 이상: ${card.deathText}`);
      assert(card.legacyHidden === false && card.legacyTitle === '땅과 백성은 이어졌습니다', `시민 혁명 계승 블록 누락: ${JSON.stringify({ hidden: card.legacyHidden, title: card.legacyTitle })}`);
      assert(/이어받은 나라에서 계속 살아갑니다/.test(card.legacyNote), `시민 혁명 계승 문구 이상: ${card.legacyNote}`);
      assertEq(card.chips.length, 1, '시민 혁명 계승 칩 수'); assert(card.chips[0].id === rev.newCivId && card.chips[0].name === post.nc.name && card.chips[0].kind === '후계' && card.chips[0].kindClass.includes('is-successor') && card.chips[0].disabled === false, `시민 혁명 계승 칩 이상: ${JSON.stringify(card.chips)}`);
      assert(card.chips.every((ch) => ch.insidePanel && !ch.overflowX), `계승 칩 패널 밖/넘침: ${JSON.stringify(card.chips)}`);
      assert(card.legacyOverflowX === false, '계승 블록 가로 넘침');
      const deadBadge = await page.evaluate(() => ({ crisis: !!document.querySelector('#civ-view .civ-badge.is-crisis'), rankCrisisHidden: document.querySelector(`#overview-view .rank-btn[data-civ-id="${window.__worldflow.state.selectedCivId}"] .rank-crisis`)?.hidden ?? null }));
      assert(deadBadge.crisis === false, '멸망한 옛 카드에 위기 배지 잔존');
      await page.mouse.move(720, 20); await page.waitForTimeout(100);
      await dismissToasts(page);
      await shot(page, '38-desktop-successor-card.png');
      await shot(page, '79-desktop-civic-revolution.png');
      // 칩 클릭 → 새 정권 "○○의 후계" 배지
      await page.click(`#civ-view .civ-legacy-chip[data-successor-id="${rev.newCivId}"]`); await page.waitForTimeout(950);
      const heirCard = await legacyCardState(page);
      assert(heirCard.sel === rev.newCivId && heirCard.name === post.nc.name && heirCard.status === '생존' && heirCard.legacyHidden === true, `새 정권 카드 이상: ${JSON.stringify({ sel: heirCard.sel, name: heirCard.name, status: heirCard.status, legacyHidden: heirCard.legacyHidden })}`);
      assert(heirCard.lineageHidden === false && heirCard.lineageText.includes(`${pre.name}의 후계`), `새 정권 "○○의 후계" 배지 누락: ${JSON.stringify({ hidden: heirCard.lineageHidden, text: heirCard.lineageText })}`);
      assert(heirCard.lineageTitle.includes(pre.name), `후계 배지 title에 옛 이름 누락: ${heirCard.lineageTitle}`);
      await page.mouse.move(720, 20); await page.waitForTimeout(100);
      await dismissToasts(page);
      await shot(page, '38b-desktop-successor-heir.png');
      // 연대기 클릭 → 옛 카드+계승 블록+1.55× 포커스
      await syncUiAfterTick(page, rev.year + 2); await page.waitForTimeout(420);
      const evDom = await page.evaluate(({ id }) => { const el = document.querySelector(`#chronicle-list .chron-btn[data-event-id="${id}"]`); return el ? { inDom: true, text: el.innerText.replace(/\n+/g, ' | ') } : { inDom: false }; }, { id: post.event.id });
      assert(evDom.inDom && evDom.text.includes('멸망') && evDom.text.includes('시민 혁명') && evDom.text.includes(pre.name), `시민 혁명 연대기 항목 이상: ${JSON.stringify(evDom)}`);
      const btn = page.locator(`#chronicle-list .chron-btn[data-event-id="${post.event.id}"]`); await btn.scrollIntoViewIfNeeded(); await btn.click(); await page.waitForTimeout(950);
      const chronCard = await legacyCardState(page);
      const zoom = await page.evaluate(() => ({ z: window.__worldflow.state.renderer.cam.zoom, fit: window.__worldflow.state.renderer.fitZoom }));
      assert(chronCard.sel === rev.oldCivId && chronCard.status === '멸망함' && chronCard.legacyHidden === false && chronCard.chips.length === 1, `연대기 클릭 후 옛 카드/계승 블록 이상: ${JSON.stringify({ sel: chronCard.sel, status: chronCard.status, legacyHidden: chronCard.legacyHidden, chips: chronCard.chips.length })}`);
      assertClose(zoom.z / zoom.fit, 1.55, 0.04, '시민 혁명 연대기 포커스 줌');
      out.revolution = { year: rev.year, old: { id: rev.oldCivId, name: pre.name, colorName: pre.colorName, land: pre.land, cities: pre.cityIds.length }, new: { id: rev.newCivId, name: post.nc.name, predecessorId: post.nc.predecessorId, founderLeader: post.nc.founderLeader, colorName: post.nc.colorName }, event: { title: post.event.title, text: post.event.text, importance: post.event.importance }, block: { title: card.legacyTitle, note: card.legacyNote, chips: card.chips.map((ch) => ({ id: ch.id, name: ch.name, kind: ch.kind })) }, heirBadge: heirCard.lineageText, activeUnchanged: post.active === pre.active, tilesTransferred: post.newTiles, chronicleText: evDom.text.slice(0, 120) };
      assertClean(qa, 'HEIR-01');
      metrics.heir = { ...(metrics.heir || {}), desktop: out };
      return out;
    } finally { await s.close(); }
  });

  await test('HEIR-02', '계승 UI 확장 — 정복 멸망 카드 계승 블록 없음·모바일 390 시민 혁명 계승 블록/칩 레이아웃·자연 다중 후계/이웃 흡수 0·상한 24 정책 감사(시드 3개)', async () => {
    const snap = snapshotAnalysis;
    const conq = snap?.milestones?.firstConquestCollapse;
    const rev = snap?.crisis?.revolutionCase;
    assert(conq && conq.kind === 'conquest' && conq.heirIds.length === 0 && conq.successorIds.length === 0, `스냅샷에서 정복 멸망을 찾지 못함: ${JSON.stringify(conq)}`);
    assert(rev && rev.year != null && rev.oldCivId != null && rev.newCivId != null, `스냅샷에서 시민 혁명 사례를 찾지 못함: ${JSON.stringify(rev)}`);
    const out = {};
    // A. 정복 멸망 카드: 계승 블록 없음
    {
      const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
      try {
        const { page, qa } = s;
        await syncUiAfterTick(page, conq.preYear); await page.waitForTimeout(400);
        await clickTile(page, 'civ', { civId: conq.civId }); await page.waitForTimeout(420);
        let card = await legacyCardState(page);
        assert(card.sel === conq.civId && card.name === conq.name && card.status === '생존' && card.legacyHidden === true, `정복 직전 카드 이상: ${JSON.stringify({ sel: card.sel, name: card.name, status: card.status, legacyHidden: card.legacyHidden })}`);
        await page.evaluate((postYear) => { const sim = window.__worldflow.sim; let g = 0; while (sim.year < postYear && g++ < 100) sim.tick(1); window.__worldflow.refreshAll(); }, conq.postYear);
        await page.waitForTimeout(480);
        card = await legacyCardState(page);
        assert(card.sel === conq.civId && card.name === conq.name && card.status === '멸망함' && card.statusDead === true && card.deathHidden === false, `정복 멸망 카드 이상: ${JSON.stringify({ sel: card.sel, status: card.status, death: card.deathText })}`);
        assert(card.deathText.includes('정복') && card.deathText.includes(String(conq.diedYear)), `정복 사유/연도 표시 이상: ${card.deathText}`);
        assertEq(card.legacyHidden, true, '정복 멸망 카드에 계승 블록이 표시됨'); assertEq(card.legacyDisplay, 'none', '계승 블록 display'); assertEq(card.chips.length, 0, '정복 멸망 카드 계승 칩');
        const evInfo = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const e = sim.events.find((x) => x.type === 'collapse' && x.civId === civId); return e ? { successorIds: e.successorIds || [], heirIds: e.heirIds || [], title: e.title, text: e.text, importance: e.importance, cause: sim.getCiv(civId)?.causeOfDeath } : null; }, conq.civId);
        assert(evInfo && evInfo.successorIds.length === 0 && evInfo.heirIds.length === 0, `정복 collapse 이벤트에 계승 필드 잔존: ${JSON.stringify(evInfo)}`);
        assert(evInfo.cause === '정복' && evInfo.importance === 3, `정복 collapse 필드 이상: ${JSON.stringify(evInfo)}`);
        assert(evInfo.title.includes(conq.name) && evInfo.text.includes('연대기 속에만'), `정복 collapse 제목/본문이 기존 정복 서사가 아님: title=${evInfo.title} / text=${evInfo.text}`);
        await page.mouse.move(720, 20); await page.waitForTimeout(100);
        await shot(page, '40-desktop-conquest-no-legacy.png');
        await syncUiAfterTick(page, conq.postYear); await page.waitForTimeout(420);
        const evDom = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const e = sim.events.find((x) => x.type === 'collapse' && x.civId === civId); return e ? { id: e.id, inDom: !!document.querySelector(`#chronicle-list .chron-btn[data-event-id="${e.id}"]`) } : null; }, conq.civId);
        assert(evDom && evDom.inDom, `정복 멸망 연대기 항목 DOM 누락: ${JSON.stringify(evDom)}`);
        const btn = page.locator(`#chronicle-list .chron-btn[data-event-id="${evDom.id}"]`); await btn.scrollIntoViewIfNeeded(); await btn.click(); await page.waitForTimeout(950);
        const card2 = await legacyCardState(page);
        assert(card2.sel === conq.civId && card2.status === '멸망함' && card2.legacyHidden === true && card2.chips.length === 0, `연대기 클릭 후 정복 카드에 계승 블록 표시: ${JSON.stringify({ sel: card2.sel, status: card2.status, legacyHidden: card2.legacyHidden, chips: card2.chips.length })}`);
        assertClean(qa, 'HEIR-02 A');
        out.conquest = { year: conq.diedYear, civ: conq.name, card: { status: card.status, death: card.deathText, legacyHidden: card.legacyHidden, legacyDisplay: card.legacyDisplay }, event: { title: evInfo.title, text: evInfo.text } };
      } finally { await s.close(); }
    }
    // B. 모바일 390×844 시민 혁명 계승 블록/칩 레이아웃
    {
      const s = await openPage({ width: 390, height: 844, mobile: true, dpr: 2, pause: true, waitMs: 500 });
      try {
        const { page, qa } = s;
        const tap = async (sel) => { const b = await page.locator(sel).first().boundingBox(); if (!b) throw new Error(`tap target not found: ${sel}`); await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); };
        await syncUiAfterTick(page, rev.preYear); await page.waitForTimeout(420);
        await tap('.mtab[data-tab="overview"]'); await page.waitForTimeout(420);
        const rankSel = `#overview-view .rank-btn[data-civ-id="${rev.oldCivId}"]`;
        assert((await page.locator(rankSel).count()) > 0, `모바일 총람 순위에 옛 문명(${rev.oldName})이 없음(year ${rev.preYear})`);
        const crisisInRank = await page.evaluate((civId) => { const r = document.querySelector(`#overview-view .rank-btn[data-civ-id="${civId}"]`); const chip = r?.querySelector('.rank-crisis'); return { hidden: chip?.hidden ?? null, text: chip?.textContent || '', title: chip?.title || '', aria: r?.getAttribute('aria-label') || '' }; }, rev.oldCivId);
        assert(crisisInRank.hidden === false && crisisInRank.text === '위기' && crisisInRank.aria.includes('분열 위기'), `모바일 위기 순위 칩 이상: ${JSON.stringify(crisisInRank)}`);
        await page.locator(rankSel).scrollIntoViewIfNeeded(); await page.waitForTimeout(160);
        await tap(rankSel); await page.waitForTimeout(950);
        const selected = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, tab: document.body.dataset.mobileTab, name: document.querySelector('#civ-view .civ-name')?.textContent || '', title: document.getElementById('overview-title').textContent }));
        assert(selected.sel === rev.oldCivId && selected.tab === 'map' && selected.name === rev.oldName && selected.title === '문명 관찰', `모바일 옛 문명 선택 이상: ${JSON.stringify(selected)}`);
        await page.evaluate((postYear) => { const sim = window.__worldflow.sim; let g = 0; while (sim.year < postYear && g++ < 100) sim.tick(1); window.__worldflow.refreshAll(); }, rev.year);
        await page.waitForTimeout(480);
        await tap('.mtab[data-tab="overview"]'); await page.waitForTimeout(520);
        const card = await legacyCardState(page);
        assert(card.sel === rev.oldCivId && card.status === '멸망함' && card.deathText.includes('시민 혁명') && card.legacyHidden === false && card.legacyTitle === '땅과 백성은 이어졌습니다', `모바일 시민 혁명 계승 블록/카드 이상: ${JSON.stringify({ sel: card.sel, status: card.status, death: card.deathText, legacyHidden: card.legacyHidden, title: card.legacyTitle })}`);
        assertEq(card.chips.length, 1, '모바일 계승 칩 수'); assert(card.chips[0].id === rev.newCivId && card.chips[0].kind === '후계' && card.chips[0].insidePanel && card.chips[0].insideViewport && !card.chips[0].overflowX && card.chips[0].disabled === false, `모바일 계승 칩 레이아웃 이상: ${JSON.stringify(card.chips)}`);
        assert(card.legacyRect && card.legacyRect.left >= card.panelRect.left - 0.5 && card.legacyRect.right <= card.panelRect.right + 0.5 && card.legacyRect.left >= 0 && card.legacyRect.right <= 390, `모바일 계승 블록 패널 이탈: ${JSON.stringify({ legacy: card.legacyRect, panel: card.panelRect })}`);
        assert(card.legacyOverflowX === false && card.panelOverflowX === false, `모바일 계승 블록/패널 가로 넘침: legacy=${card.legacyOverflowX}, panel=${card.panelOverflowX}`);
        assert(card.legacyRect.top >= card.scrollRect.top - 1 && card.legacyRect.bottom <= card.scrollRect.bottom + 1, `모바일 계승 블록이 스크롤 뷰포트 밖: ${JSON.stringify({ legacy: card.legacyRect, scroll: card.scrollRect })}`);
        assert(card.doc[0] <= 391 && card.doc[1] <= 845, `모바일 계승 카드 문서 넘침: ${JSON.stringify(card.doc)}`);
        const deadCrisis = await page.evaluate(() => ({ cardCrisis: !!document.querySelector('#civ-view .civ-badge.is-crisis'), rankCrisis: document.querySelector(`#overview-view .rank-btn[data-civ-id="${window.__worldflow.state.selectedCivId}"] .rank-crisis`)?.hidden ?? null }));
        assert(deadCrisis.cardCrisis === false, '모바일 멸망 옛 카드에 위기 배지 잔존');
        await shot(page, '41-mobile-390-legacy-card.png');
        // 칩 탭 → 새 정권 "○○의 후계" 배지
        const cb = await page.locator(`#civ-view .civ-legacy-chip[data-successor-id="${rev.newCivId}"]`).boundingBox();
        await page.touchscreen.tap(cb.x + cb.width / 2, cb.y + cb.height / 2); await page.waitForTimeout(950);
        const heirCard = await legacyCardState(page);
        const tabAfter = await page.evaluate(() => document.body.dataset.mobileTab);
        assert(heirCard.sel === rev.newCivId && heirCard.status === '생존' && heirCard.legacyHidden === true, `모바일 계승 칩 탭 후 새 정권 카드 이상: ${JSON.stringify({ sel: heirCard.sel, name: heirCard.name, status: heirCard.status })}`);
        assert(heirCard.lineageHidden === false && heirCard.lineageText.includes(`${rev.oldName}의 후계`), `모바일 후계 배지 누락: hidden=${heirCard.lineageHidden}, text=${heirCard.lineageText}`);
        assert(tabAfter === 'overview' && heirCard.doc[0] <= 391 && heirCard.panelOverflowX === false, `모바일 새 정권 카드 레이아웃/탭 이상: tab=${tabAfter}, doc=${JSON.stringify(heirCard.doc)}`);
        await shot(page, '41b-mobile-390-legacy-heir.png');
        assertClean(qa, 'HEIR-02 B');
        out.mobileLegacy = { old: rev.oldName, year: rev.year, heirs: card.chips.map((ch) => ({ id: ch.id, name: ch.name, kind: ch.kind })), legacyRect: card.legacyRect, scrollRect: card.scrollRect, panelRect: card.panelRect, heirBadge: heirCard.lineageText, tabAfterChip: tabAfter, crisisRank: crisisInRank };
      } finally { await s.close(); }
    }
    // C. 정책 감사 — 자연 내란 붕괴/이웃 흡수/다중 후계 0, 시민 혁명 1후계·색/영토/predecessor, 봉기 1도시·부모 잔존, 상한 24 (시드 3개 × 1,301년)
    {
      const audits = snap?.crisis?.policyAudit || {};
      const seeds = Object.keys(audits).map(Number);
      assert(seeds.includes(70417) && seeds.length >= 2, `정책 감사 시드 누락: ${JSON.stringify(seeds)}`);
      const rows = [];
      for (const seed of seeds) {
        const a = audits[seed];
        assert(a && a.violationCount === 0 && (a.violations || []).length === 0, `정책 감사 위반(seed ${seed}): ${JSON.stringify(a && a.violations)}`);
        assertEq(a.collapsesByKind.absorb || 0, 0, `자연 이웃 흡수(seed ${seed})`);
        assertEq(a.collapsesByKind.successor || 0, 0, `자연 다중 후계(seed ${seed})`);
        assertEq(a.collapsesByKind.internal || 0, 0, `자연 내란 붕괴(seed ${seed})`);
        assertEq(a.totalCollapses, (a.collapsesByKind.conquest || 0) + (a.collapsesByKind.revolution || 0), `collapse 유형 합계(seed ${seed})`);
        assert(a.maxActive <= 24 && a.active <= 24 && a.active >= 6, `상한 24 위반/비정상 활성 수(seed ${seed}): active=${a.active}, max=${a.maxActive}`);
        assert(a.secessions > 0 && a.crises > 0 && a.recoveries > 0, `자연 위기/봉기/재기 사례 부족(seed ${seed}): ${JSON.stringify({ c: a.crises, r: a.recoveries, s: a.secessions })}`);
        rows.push({ seed, active: a.active, maxActive: a.maxActive, activeCapYear: a.activeCapYear, crises: a.crises, recoveries: a.recoveries, secessions: a.secessions, revolutions: a.revolutions, collapsesByKind: a.collapsesByKind, violations: a.violationCount });
      }
      assert(rows.some((r) => r.revolutions > 0), `감사 시드 전체에서 시민 혁명 사례 0: ${JSON.stringify(rows)}`);
      assert(rows.filter((r) => r.seed !== 70417).every((r) => r.activeCapYear != null), `보조 감사 시드에서 상한 24 미도달: ${JSON.stringify(rows)}`);
      const allS = snap.crisis.secessions || [];
      const allR = snap.crisis.revolutions || [];
      assert(allS.length > 0 && allS.every((s) => s.newCivCityCount === 1 && s.newCivCityIds.length === 1 && s.parentAlive === true && s.newCivPredecessorId == null && s.targetOwnerIdAfter === s.newCivId), `시드 70417 봉기 단일 도시/부모 잔존 위반: ${JSON.stringify(allS.filter((s) => !(s.newCivCityCount === 1 && s.newCivCityIds.length === 1 && s.parentAlive === true && s.newCivPredecessorId == null && s.targetOwnerIdAfter === s.newCivId)).slice(0, 3))}`);
      assert(allR.length > 0 && allR.every((r) => r.successorIds.length === 1 && r.heirIds.length === 1 && r.successorIds[0] === r.newCivId && r.heirIds[0] === r.newCivId && r.importance === 3 && r.newCivPredecessorId === r.oldCivId && r.colorInherited === true && r.cause === '시민 혁명'), `시드 70417 시민 혁명 계약 위반: ${JSON.stringify(allR.slice(0, 2))}`);
      out.policyAudit = rows;
    }
    metrics.heir = { ...(metrics.heir || {}), ...out };
    return out;
  });
}

/* ── 6. 실제 행위자 계층 (건물·도로·코호트·군단·전투·반란·인스펙터) ────── */

async function testLiveActors() {
  section('6. 실제 행위자 계층 — 건물·도로·상인·군단·전투·반란·인스펙터');

  await test('LIVING-01', '실제 건물(공사/완공/손상/폐허/복구) — 고배율 실제 클릭→관찰 대상 인스펙터·진행률 틱 갱신·호버 요약·위치로 이동/이 문명 관찰/총람으로·건물>문명 우선·도구 개입 최우선', async () => {
    const ag = snapshotAnalysis?.agent;
    assert(ag && ag.firstBuilding && ag.firstDamaged && ag.firstRepair && ag.firstRuin, `스냅샷 행위자 이정표 누락: ${JSON.stringify(ag && { b: ag.firstBuilding?.year, d: ag.firstDamaged?.year, rp: ag.firstRepair?.year, ru: ag.firstRuin?.year })}`);
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const out = { construction: null, constructionFirstSite: null, active: null, damaged: null, repair: null, ruined: null, toolPriority: null };
      assert(ag.firstClickableBuilding, `스냅샷에서 클릭 가능한 공사 중 건물 후보를 찾지 못함(firstBuilding=${ag.firstBuilding.year})`);
      // ── A-0. B7-01 회귀(수정 후): 생애 첫 공사 현장(작업 인부가 중심에 서 있음)도 getVisibleEntities에 포함되고 중심 호버/클릭이 건물 인스펙터를 연다 ──
      {
        await syncUiAfterTick(page, ag.firstBuilding.year); await page.waitForTimeout(380);
        const fb = ag.firstBuilding;
        await focusWorldPoint(page, fb.x, fb.y, 5.0, 900);
        const first = await page.evaluate((bid) => {
          const wf = window.__worldflow; const r = wf.state.renderer; const sim = wf.sim; const b = sim.getBuilding(bid);
          if (!b) return null;
          const canvas = document.getElementById('world-canvas'); const cr = canvas.getBoundingClientRect();
          const vis = typeof r._getRealVisual === 'function' ? r._getRealVisual(b) : null;
          const f = vis && vis.foot ? vis.foot : { x0: -0.42, y0: -0.7, x1: 0.42, y1: 0.3 };
          const z = r.cam.zoom; const s = r._worldToScreen(b.x, b.y);
          const sx = s.x + ((f.x0 + f.x1) * 0.5) * z; const sy = s.y + ((f.y0 + f.y1) * 0.5) * z;
          const list = r.getVisibleEntities ? r.getVisibleEntities() : [];
          const builder = sim.cohorts.find((c) => c.kind === 'builder' && c.targetBuildingId === b.id) || null;
          return {
            year: sim.year, id: b.id, name: b.name, city: sim.getCity(b.cityId)?.name || '', progress: b.progress,
            inVisibleEntities: list.some((e) => e.kind === 'building' && Number(e.id) === Number(b.id)),
            builderInVisibleEntities: !!builder && list.some((e) => e.kind === 'cohort' && Number(e.id) === Number(builder.id)),
            centerHit: typeof r._hitTestEntity === 'function' ? r._hitTestEntity(sx, sy) : null,
            builder: builder ? { id: builder.id, state: builder.state, dist: +Math.hypot(builder.x - b.x, builder.y - b.y).toFixed(2) } : null,
            pageX: +(cr.left + sx).toFixed(1), pageY: +(cr.top + sy).toFixed(1),
          };
        }, fb.id);
        assert(first, `B7-01 첫 공사 현장 건물(${ag.firstBuilding.year} #${ag.firstBuilding.id})이 사라짐`);
        assert(first.inVisibleEntities, `B7-01 회귀: 첫 공사 현장 건물(${first.year} #${first.id})이 getVisibleEntities에서 제외됨`);
        assert(first.centerHit && first.centerHit.kind === 'building' && Number(first.centerHit.id) === Number(first.id), `B7-01 회귀: 첫 공사 현장 중심 히트가 건물이 아님: ${JSON.stringify(first.centerHit)}`);
        assert(first.builder && first.builder.state === 'working', `B7-01 첫 공사 현장 작업 인부 없음: ${JSON.stringify(first.builder)}`);
        await page.mouse.move(first.pageX, first.pageY); await page.waitForTimeout(300);
        const firstTip = await readMapTooltip(page);
        assert(!firstTip.hidden && firstTip.badge === '건물' && firstTip.status === '공사 중' && firstTip.title.includes(first.name), `B7-01 회귀: 첫 공사 현장 중심 호버가 건물 요약이 아님: ${JSON.stringify(firstTip && { hidden: firstTip.hidden, title: firstTip.title, badge: firstTip.badge, status: firstTip.status })}`);
        await shot(page, '69-b7-construction-occlusion.png');
        await page.mouse.click(first.pageX, first.pageY); await page.waitForTimeout(420);
        const sel = await page.evaluate(() => { const wf = window.__worldflow; return { kind: wf.state.selectedEntity?.kind ?? null, id: wf.state.selectedEntity?.id ?? null, title: document.getElementById('overview-title').textContent }; });
        assert(sel.kind === 'building' && Number(sel.id) === Number(first.id) && sel.title === '관찰 대상', `B7-01 회귀: 첫 공사 현장 중심 클릭이 건물을 선택하지 않음: ${JSON.stringify(sel)}`);
        out.constructionFirstSite = { ...first, tooltip: { title: firstTip.title || '', badge: firstTip.badge || '', status: firstTip.status || '', hidden: firstTip.hidden }, clickSelected: sel };
        await page.evaluate(() => window.__worldflow.selectCiv(null)); await page.waitForTimeout(300);
      }
      // ── A. 공사 중 + 활성 건물 공존 시점: 동적 분석이 찾은 실제 클릭 가능한 공사 중 건물(인부가 이동 중이라 중심이 가리지 않는 후기 사례) ──
      let b0 = null; let bPick = null; let dFocus = null;
      {
        const fc = ag.firstClickableBuilding;
        await syncUiAfterTick(page, fc.year); await page.waitForTimeout(380);
        const cands = await page.evaluate((bid) => {
          const sim = window.__worldflow.sim; const b = sim.getBuilding(bid);
          return {
            year: sim.year,
            activeCount: sim.buildings.filter((x) => x.status === 'active').length,
            buildingCount: sim.buildings.filter((x) => x.status === 'building').length,
            target: b ? { id: b.id, x: b.x, y: b.y, progress: b.progress, cityId: b.cityId } : null,
          };
        }, fc.id);
        assert(cands.activeCount > 0, `공사 중 시점에 활성 건물 0: year=${cands.year}`);
        assert(cands.target, `공사 중 건물 후보(${fc.year} #${fc.id})가 사라짐`);
        dFocus = await focusWorldPoint(page, cands.target.x, cands.target.y, 5.0, 750);
        const ve = await visibleEntities(page);
        const p = pickEntity(ve, 'building', cands.target.id);
        assert(p && p.onCanvas, `공사 중 건물이 getVisibleEntities에 없음/가려짐(동적 후보 ${fc.year} #${fc.id}): ${JSON.stringify(p)} ve=${JSON.stringify(ve.map((e) => `${e.kind}:${e.id}`))}`);
        bPick = p;
        b0 = await page.evaluate((bid) => {
          const wf = window.__worldflow; const sim = wf.sim; const b = sim.getBuilding(bid);
          if (!b) return null;
          return { year: sim.year, id: b.id, type: b.type, name: b.name, status: b.status, progress: b.progress, x: b.x, y: b.y, tx: b.tx, ty: b.ty, cityId: b.cityId, cityName: sim.getCity(b.cityId)?.name || '', civId: b.civId, civName: sim.getCiv(b.civId)?.name || '', activeCount: sim.buildings.filter((x) => x.status === 'active').length, buildingCount: sim.buildings.filter((x) => x.status === 'building').length, details: sim.getEntityDetails('building', b.id) };
        }, cands.target.id);
      }
      assert(b0 && bPick && bPick.onCanvas, `클릭 가능한 공사 중 건물을 찾지 못함(firstClickable=${ag.firstClickableBuilding.year} #${ag.firstClickableBuilding.id})`);
      assert(b0.status === 'building' && b0.progress > 0 && b0.progress < 1, `공사 중 건물 상태 이상: ${JSON.stringify(b0 && { status: b0.status, progress: b0.progress, year: b0.year })}`);
      assert(b0.activeCount > 0 && b0.buildingCount >= 1, `공사 중/활성 공존 실패: active=${b0.activeCount}, building=${b0.buildingCount}`);
      assert(b0.details && b0.details.status === '공사 중' && b0.details.progress, `공사 중 details 이상: ${JSON.stringify(b0.details && { status: b0.details.status, progress: b0.details.progress })}`);
      assert(dFocus.detailLevel >= 1 && dFocus.pxPerTile >= dFocus.info.buildingThreshold, `고배율 포커스 실패: level=${dFocus.detailLevel}, px=${dFocus.pxPerTile}`);
      let ents = await visibleEntities(page);
      // 호버 요약 툴팁
      await page.mouse.move(bPick.pageX, bPick.pageY); await page.waitForTimeout(360);
      const tip = await readMapTooltip(page);
      assert(!tip.hidden && tip.title.includes(b0.details.title) && tip.badge === '건물' && tip.status === '공사 중', `건물 호버 요약 이상: ${JSON.stringify(tip && { hidden: tip.hidden, title: tip.title, badge: tip.badge, status: tip.status, text: tip.text.slice(0, 80) })}`);
      assert(tip.insideStage && tip.inViewport, `건물 호버 툴팁 위치 이탈: ${JSON.stringify(tip && { insideStage: tip.insideStage, inViewport: tip.inViewport })}`);
      // 실제 클릭
      await page.mouse.click(bPick.pageX, bPick.pageY); await page.waitForTimeout(480);
      let ins = (await assertInspectorMatches(page, 'building', b0.id, 'construction')).ins;
      assert(ins.kindKey === 'building' && ins.kindLabel === '건물', `공사 중 kind 배지 이상: ${ins.kindKey}/${ins.kindLabel}`);
      assert(ins.progress.label === '공사 진행률' && ins.progress.role === 'progressbar' && ins.buttons.focus.hidden === false && ins.buttons.civ.hidden === false && ins.buttons.overview.hidden === false, `공사 중 진행률/버튼 이상: ${JSON.stringify(ins.progress)}`);
      await dismissToasts(page);
      await shot(page, '45-desktop-live-construction.png');
      out.construction = { year: b0.year, building: `${b0.name}#${b0.id}`, city: b0.cityName, activeCount: b0.activeCount, buildingCount: b0.buildingCount, progressPct: b0.details.progress.value, status: ins.status, rows: ins.rows.map((r) => `${r.label}=${r.value}`) };
      // 틱 후 진행률 바 갱신(선택 유지)
      await tickSim(page, 1, { waitMs: 420 });
      const b1 = await page.evaluate((bid) => { const wf = window.__worldflow; const sim = wf.sim; const b = sim.getBuilding(bid); return b ? { year: sim.year, status: b.status, progress: b.progress, details: sim.getEntityDetails('building', b.id) } : null; }, b0.id);
      assert(b1, '틱 후 건물이 사라짐');
      if (b1.status === 'building') {
        ins = (await assertInspectorMatches(page, 'building', b0.id, 'construction-tick')).ins;
        assert((b1.details.progress?.value ?? 0) > (b0.details.progress?.value ?? 0), `틱 후 공사 진행률 증가 없음: ${b0.details.progress?.value} → ${b1.details.progress?.value}`);
        assert(ins.progress.blockHidden === false && ins.progress.now === String(Math.round(b1.details.progress.value * 100)), `틱 후 진행률 바 미갱신: ${ins.progress.now}`);
        out.construction.progressAfterTick = b1.details.progress.value;
      } else {
        ins = (await assertInspectorMatches(page, 'building', b0.id, 'construction-done')).ins;
        assert(ins.status === '활성' && ins.progress.blockHidden === true, `틱 후 완공 반영 이상: ${ins.status}`);
        out.construction.progressAfterTick = 'completed';
      }
      // ── B. "위치로 이동" — 카메라를 멀리 옮긴 뒤 버튼 클릭 → 엔티티로 복귀 + 상세 레벨 유지 ──
      await page.evaluate(() => { window.__worldflow.state.renderer.focusOn(5, 5, 1.0); });
      await page.waitForFunction(() => !window.__worldflow.state.renderer.tween, null, { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(350);
      const camAway = await currentCam(page);
      assert(Math.hypot(camAway.x - b0.x, camAway.y - b0.y) > 8, `위치로 이동 전 카메라 이탈 셋업 실패: ${JSON.stringify(camAway)}`);
      assert(ins.buttons.focus.hitOk && !ins.buttons.focus.disabled, `위치로 이동 버튼 히트 불가: ${JSON.stringify(ins.buttons.focus)}`);
      await page.click('#entity-view [data-e-action="focus"]');
      await page.waitForFunction(() => !window.__worldflow.state.renderer.tween, null, { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(420);
      const dFocus2 = await readDetailState(page);
      assert(dFocus2.detailLevel >= 1 && dFocus2.pxPerTile >= dFocus2.info.buildingThreshold, `위치로 이동 후 상세 레벨 미달: level=${dFocus2.detailLevel}, px=${dFocus2.pxPerTile}`);
      const camBack = await currentCam(page);
      assert(Math.abs(camBack.x - (b0.x + 0.5)) <= 1.3 && Math.abs(camBack.y - (b0.y + 0.5)) <= 1.3, `위치로 이동 후 카메라가 건물 근처가 아님: cam=${JSON.stringify(camBack)}, b=${b0.x},${b0.y}`);
      ins = (await assertInspectorMatches(page, 'building', b0.id, 'after-focus')).ins;
      out.construction.focusButton = { camAway: { x: +camAway.x.toFixed(1), y: +camAway.y.toFixed(1) }, camBack: { x: +camBack.x.toFixed(1), y: +camBack.y.toFixed(1) }, level: dFocus2.detailLevel };
      // ── C. "이 문명 관찰" → 문명 카드 전환 + 엔티티 해제 ──
      assert(ins.buttons.civ.hitOk && !ins.buttons.civ.disabled && ins.buttons.civ.aria.includes(b0.civName), `이 문명 관찰 버튼 이상: ${JSON.stringify(ins.buttons.civ)}`);
      await page.click('#entity-view [data-e-action="civ"]'); await page.waitForTimeout(460);
      const civCard = await page.evaluate(() => {
        const wf = window.__worldflow; const st = wf.state;
        return { selectedCivId: st.selectedCivId, selectedEntity: st.selectedEntity, rendererEntity: st.renderer.selectedEntity, title: document.getElementById('overview-title').textContent, viewHidden: document.getElementById('entity-view').hidden, civHidden: document.getElementById('civ-view').hidden, ovHidden: document.getElementById('overview-view').hidden, civName: document.querySelector('#civ-view .civ-name')?.textContent || '', status: document.querySelector('#civ-view .civ-status-badge')?.textContent || '' };
      });
      assert(civCard.selectedCivId === b0.civId && civCard.selectedEntity === null && civCard.rendererEntity === null && civCard.civName === b0.civName && civCard.status === '생존' && civCard.title === '문명 관찰' && civCard.viewHidden === true && civCard.civHidden === false && civCard.ovHidden === true, `이 문명 관찰 전환 이상: ${JSON.stringify(civCard)}`);
      out.construction.civButton = { civ: civCard.civName, status: civCard.status };
      // ── D. 활성 건물 재선택(실제 클릭) → "총람으로" → 총람 복귀 ──
      const actCands = await page.evaluate((prefCityId) => {
        const sim = window.__worldflow.sim;
        const list = sim.buildings.filter((x) => x.status === 'active');
        list.sort((a, b) => (Number(b.cityId === prefCityId) - Number(a.cityId === prefCityId)) || (a.id - b.id));
        return list.slice(0, 14).map((b) => ({ id: b.id, x: b.x, y: b.y, cityId: b.cityId }));
      }, b0.cityId);
      let a0 = null; let aPick = null;
      for (const cand of actCands) {
        const df = await focusWorldPoint(page, cand.x, cand.y, 4.6, 620);
        if (df.detailLevel < 1) continue;
        const ve = await visibleEntities(page);
        const p = pickEntity(ve, 'building', cand.id);
        if (p && p.onCanvas) { a0 = cand; aPick = p; break; }
      }
      assert(a0 && aPick, '클릭 가능한 활성 건물을 찾지 못함');
      await page.mouse.click(aPick.pageX, aPick.pageY); await page.waitForTimeout(460);
      ins = (await assertInspectorMatches(page, 'building', a0.id, 'active')).ins;
      assert(ins.status === '활성' && ins.progress.blockHidden === true && ins.statusKind === 'ok', `활성 건물 인스펙터 이상: status=${ins.status}, kind=${ins.statusKind}, progressHidden=${ins.progress.blockHidden}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(140);
      await shot(page, '44-desktop-live-building.png');
      out.active = { id: a0.id, name: ins.name, status: ins.status, rows: ins.rows.slice(0, 3).map((r) => `${r.label}=${r.value}`) };
      assert(ins.buttons.overview.hitOk, '총람으로 버튼 히트 불가');
      await page.click('#entity-view .ent-actions [data-e-action="overview"]'); await page.waitForTimeout(420);
      const ov = await page.evaluate(() => { const st = window.__worldflow.state; return { selectedEntity: st.selectedEntity, selectedCivId: st.selectedCivId, rendererEntity: st.renderer.selectedEntity, title: document.getElementById('overview-title').textContent, viewHidden: document.getElementById('entity-view').hidden, ovHidden: document.getElementById('overview-view').hidden, civHidden: document.getElementById('civ-view').hidden }; });
      assert(ov.selectedEntity === null && ov.selectedCivId === null && ov.rendererEntity === null && ov.title === '세계 총람' && ov.viewHidden === true && ov.ovHidden === false && ov.civHidden === true, `총람으로 복귀 이상: ${JSON.stringify(ov)}`);
      out.active.overviewButton = true;
      // ── F. 손상 → 복구 → 완공(자연 점령 이후, 동적 분석이 찾은 클릭 가능한 손상→복구 사례) / 폐허는 별도 페이지에서 먼저 일어난 105년 자연 붕괴 검증 ──
      // (섭리 개입은 이후 세계를 바꾸므로 자연 이정표 검증 뒤인 맨 끝에서 수행한다.)
      const drCase = ag.clickableRepairCase || ag.firstDamaged;
      const damagedYear = ag.clickableRepairCase?.damagedYear ?? ag.firstDamaged.year;
      await syncUiAfterTick(page, damagedYear); await page.waitForTimeout(450);
      const bd = await page.evaluate(({ id, rx, ry }) => {
        const wf = window.__worldflow; const sim = wf.sim;
        let b = sim.getBuilding(id);
        if (!b || b.status !== 'damaged') b = sim.buildings.find((x) => x.status === 'damaged') || null;
        if (!b) return null;
        return { year: sim.year, id: b.id, x: b.x, y: b.y, status: b.status, hp: b.hp, name: b.name, cityId: b.cityId, cityName: sim.getCity(b.cityId)?.name || '', civId: b.civId, civName: sim.getCiv(b.civId)?.name || '', capturedYear: sim.getCity(b.cityId)?.capturedYear ?? null, buildingsDamaged: sim.agentStats.buildingsDamaged, buildingsRepaired: sim.agentStats.buildingsRepaired, details: sim.getEntityDetails('building', b.id) };
      }, { id: drCase.id, rx: drCase.x, ry: drCase.y });
      assert(bd && bd.status === 'damaged', `손상 건물 시점 이상: ${JSON.stringify(bd && { year: bd.year, status: bd.status })}`);
      assert(bd.details && bd.details.status === '손상' && bd.details.statusKind === 'warn', `손상 details 이상: ${JSON.stringify(bd.details && { status: bd.details.status, kind: bd.details.statusKind })}`);
      await focusWorldPoint(page, bd.x, bd.y, 4.6, 1000);
      ents = await visibleEntities(page);
      const dPick = pickEntity(ents, 'building', bd.id);
      assert(dPick && dPick.onCanvas, `손상 건물이 getVisibleEntities에 없음: ${JSON.stringify(dPick)}`);
      await page.mouse.move(dPick.pageX, dPick.pageY); await page.waitForTimeout(360);
      const dTip = await readMapTooltip(page);
      assert(!dTip.hidden && dTip.status === '손상' && dTip.title.includes(bd.name), `손상 건물 호버 요약 이상: ${JSON.stringify(dTip && { hidden: dTip.hidden, title: dTip.title, status: dTip.status })}`);
      await page.mouse.click(dPick.pageX, dPick.pageY); await page.waitForTimeout(480);
      ins = (await assertInspectorMatches(page, 'building', bd.id, 'damaged')).ins;
      assert(ins.status === '손상' && ins.statusKind === 'warn' && ins.progress.label === '내구도' && ins.progress.now === String(Math.round(bd.hp)), `손상 인스펙터 이상: status=${ins.status}/${ins.statusKind}, progress=${JSON.stringify(ins.progress)}`);
      assert(ins.rows.some((r) => r.label === '현재 효과' && r.value.includes('50%')), `손상 건물 효과 50% 표시 누락: ${JSON.stringify(ins.rows)}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(140);
      await shot(page, '54-desktop-live-damaged-building.png');
      out.damaged = { year: bd.year, building: `${bd.name}#${bd.id}`, city: bd.cityName, hp: bd.hp, status: ins.status, rows: ins.rows.map((r) => `${r.label}=${r.value}`) };
      // 복구 공사 진행(수동 틱 + refreshAll → 선택 유지한 채 실시간 갱신)
      await tickSim(page, 1, { waitMs: 420 });
      const br = await page.evaluate((id) => { const sim = window.__worldflow.sim; const b = sim.getBuilding(id); return b ? { year: sim.year, status: b.status, progress: b.progress, isRepair: !!b._isRepair, hp: b.hp, repaired: sim.agentStats.buildingsRepaired, details: sim.getEntityDetails('building', b.id) } : null; }, bd.id);
      assert(br && br.status === 'building' && br.isRepair === true && br.details.status === '복구 공사 중' && br.details.progress && br.details.progress.label === '복구 진행률', `복구 공사 전환 이상: ${JSON.stringify(br && { status: br.status, isRepair: br.isRepair, details: br.details && { status: br.details.status, progress: br.details.progress } })}`);
      ins = (await assertInspectorMatches(page, 'building', bd.id, 'repair')).ins;
      assert(ins.progress.label === '복구 진행률' && ins.progress.blockHidden === false, `복구 진행률 바 누락: ${JSON.stringify(ins.progress)}`);
      await shot(page, '55-desktop-live-repair.png');
      out.repair = { year: br.year, status: ins.status, progress: br.details.progress.value, repairedStat: br.repaired };
      // 복구 완료까지 진행(최대 6틱)
      let repairDone = null;
      for (let i = 0; i < 6; i += 1) {
        await tickSim(page, 1, { waitMs: 300 });
        const st = await page.evaluate((id) => { const sim = window.__worldflow.sim; const b = sim.getBuilding(id); return b ? { year: sim.year, status: b.status, hp: b.hp, repaired: sim.agentStats.buildingsRepaired } : null; }, bd.id);
        if (st && st.status === 'active') { repairDone = st; break; }
      }
      assert(repairDone, '복구 완료(활성)에 도달하지 못함');
      ins = (await assertInspectorMatches(page, 'building', bd.id, 'repaired')).ins;
      assert(ins.status === '활성' && ins.progress.blockHidden === true && repairDone.hp === 100 && repairDone.repaired > bd.buildingsRepaired, `복구 완료 반영 이상: ${JSON.stringify({ status: ins.status, hp: repairDone.hp, repaired: repairDone.repaired })}`);
      out.repair.doneYear = repairDone.year;
      // ── E(마지막). 도구 활성 중에는 도구 개입 최우선(엔티티 선택 안 됨) ──
      // 이전에 선택된 엔티티(폐허 건물)를 실제 '총람으로' 버튼으로 해제한 뒤 도구를 켠다.
      const closeBtn = page.locator('#entity-view .ent-actions [data-e-action="overview"]');
      if (await closeBtn.isVisible()) { await closeBtn.click(); await page.waitForTimeout(400); }
      const cleared = await page.evaluate(() => ({ e: window.__worldflow.state.selectedEntity, c: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent }));
      assert(cleared.e === null && cleared.c === null && cleared.title === '세계 총람', `도구 우선 검증 전 선택 해제 실패: ${JSON.stringify(cleared)}`);
      await page.click('.tool-btn[data-tool="bless"]'); await page.waitForTimeout(300);
      const toolActiveState = await page.evaluate(() => ({ tool: window.__worldflow.state.activeTool, bannerHidden: document.getElementById('tool-banner').hidden }));
      assert(toolActiveState.tool === 'bless' && toolActiveState.bannerHidden === false, `축복 도구 활성 실패: ${JSON.stringify(toolActiveState)}`);
      const toolCands = (await visibleEntities(page)).filter((e) => e.kind === 'building' && e.onCanvas);
      let toolPick = null;
      for (const e of toolCands) {
        const ok = await page.evaluate(({ x, y }) => window.__worldflow.sim.getInterventionValidity('bless', { x: Math.floor(x), y: Math.floor(y) }).ok, { x: e.x, y: e.y });
        if (ok) { toolPick = e; break; }
      }
      if (!toolPick) {
        // 현재 화면에 축복 가능한 건물이 없으면 축복 가능한 건물로 포커스 이동 후 다시 조회
        const tc = await page.evaluate(() => { const sim = window.__worldflow.sim; const bb = sim.buildings.find((b) => b.status === 'active' && sim.getInterventionValidity('bless', { x: Math.floor(b.x), y: Math.floor(b.y) }).ok); return bb ? { id: bb.id, x: bb.x, y: bb.y } : null; });
        assert(tc, '축복 가능한 활성 건물 없음');
        await focusWorldPoint(page, tc.x, tc.y, 4.6, 700);
        const ve = await visibleEntities(page);
        toolPick = pickEntity(ve, 'building', tc.id);
      }
      assert(toolPick && toolPick.onCanvas, `도구 우선 검증용 건물 좌표 없음: ${JSON.stringify(toolPick)}`);
      const provBefore = await page.evaluate(() => window.__worldflow.sim.providence);
      await page.mouse.click(toolPick.pageX, toolPick.pageY); await page.waitForTimeout(560);
      const toolRes = await page.evaluate(() => {
        const wf = window.__worldflow; const st = wf.state; const sim = wf.sim;
        return { providence: sim.providence, selectedEntity: st.selectedEntity, activeTool: st.activeTool, title: document.getElementById('overview-title').textContent, viewHidden: document.getElementById('entity-view').hidden, ovHidden: document.getElementById('overview-view').hidden, bannerHidden: document.getElementById('tool-banner').hidden, lastEvent: sim.events.at(-1) ? { type: sim.events.at(-1).type, title: sim.events.at(-1).title } : null, toasts: [...document.querySelectorAll('#toast-container .toast')].map((t) => t.innerText.replace(/\n+/g, ' | ')) };
      });
      assert(toolRes.selectedEntity === null && toolRes.viewHidden === true && toolRes.ovHidden === false && toolRes.activeTool === null && toolRes.bannerHidden === true, `도구 활성 중 건물 클릭이 엔티티 선택으로 처리됨: ${JSON.stringify(toolRes)}`);
      assertClose(toolRes.providence, provBefore - 18, 1e-6, '도구 우선 축복 섭리 차감');
      assert(toolRes.lastEvent && toolRes.lastEvent.type === 'intervene' && toolRes.lastEvent.title.includes('축복'), `도구 우선 이벤트 이상: ${JSON.stringify(toolRes.lastEvent)}`);
      assert(toolRes.toasts.some((t) => t.includes('축복')), `도구 성공 토스트 누락: ${JSON.stringify(toolRes.toasts)}`);
      out.toolPriority = { selectedEntity: toolRes.selectedEntity, providenceDelta: +(toolRes.providence - provBefore).toFixed(1), event: toolRes.lastEvent.title };
      assertClean(qa, 'LIVING-01');
      // 폐허(자연 재앙/붕괴) — 첫 폐허(105년)는 손상/복구(315년 이후)보다 앞선 연도이므로 독립 페이지에서 실제 클릭·인스펙터 검증
      if (ag.firstRuin) {
        const sR = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
        try {
          const { page: pageR, qa: qaR } = sR;
          let bu = null; let rPick = null; let ruinSearchYear = ag.firstRuin.year;
          for (let attempt = 0; attempt < 4 && !rPick; attempt += 1) {
            await syncUiAfterTick(pageR, ruinSearchYear); await pageR.waitForTimeout(420);
            const ruins = await pageR.evaluate(() => { const sim = window.__worldflow.sim; return sim.buildings.filter((b) => b.status === 'ruined').slice(0, 4).map((b) => ({ id: b.id, x: b.x, y: b.y })); });
            assert(ruins.length > 0, `폐허 건물 시점(${ruinSearchYear})에 ruined 0`);
            for (const cand of ruins) {
              const df = await focusWorldPoint(pageR, cand.x, cand.y, 4.6, 640);
              if (df.detailLevel < 1) continue;
              const ve = await visibleEntities(pageR);
              const p = pickEntity(ve, 'building', cand.id);
              if (p && p.onCanvas) {
                rPick = p;
                bu = await pageR.evaluate((id) => { const sim = window.__worldflow.sim; const b = sim.getBuilding(id); return b ? { year: sim.year, id: b.id, x: b.x, y: b.y, status: b.status, hp: b.hp, name: b.name, cityName: sim.getCity(b.cityId)?.name || '', details: sim.getEntityDetails('building', b.id) } : null; }, cand.id);
                break;
              }
            }
            ruinSearchYear += 1;
          }
          assert(bu && rPick, `getVisibleEntities에서 클릭 가능한 폐허 건물을 찾지 못함(firstRuin=${ag.firstRuin.year})`);
          assert(bu.status === 'ruined' && bu.details.status === '폐허' && bu.details.statusKind === 'bad', `폐허 건물 상태 이상: ${JSON.stringify(bu && { status: bu.status, details: bu.details && bu.details.status })}`);
          await pageR.mouse.click(rPick.pageX, rPick.pageY); await pageR.waitForTimeout(470);
          const insR = (await assertInspectorMatches(pageR, 'building', bu.id, 'ruined')).ins;
          assert(insR.status === '폐허' && insR.statusKind === 'bad' && insR.progress.label === '복구 대기' && insR.progress.now === '0', `폐허 인스펙터 이상: ${JSON.stringify({ status: insR.status, kind: insR.statusKind, progress: insR.progress })}`);
          await pageR.mouse.move(720, 24); await pageR.waitForTimeout(140);
          await shot(pageR, '56-desktop-live-ruined.png');
          out.ruined = { year: bu.year, building: `${bu.name}#${bu.id}`, city: bu.cityName, hp: bu.hp, status: insR.status };
          assertClean(qaR, 'LIVING-01 ruin');
        } finally { await sR.close(); }
      }
      metrics.liveActors = { ...(metrics.liveActors || {}), living01: out };
      return out;
    } finally { await s.close(); }
  });

  await test('LIVING-02', '실제 도로·상인 — 개요 레벨0 제외/고배율 노출, 상인·활성 도로 getVisibleEntities 실제 클릭→인스펙터·호버 요약, 상인 교역(caravanTrips) 증가, 도로 공사→개통 진행·통계 일치', async () => {
    const ag = snapshotAnalysis?.agent;
    assert(ag && ag.firstRoadBuilding && ag.firstRoadDone, `스냅샷 도로 이정표 누락: ${JSON.stringify(ag && { rb: ag.firstRoadBuilding?.year, rd: ag.firstRoadDone?.year })}`);
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const out = {};
      // ── A. 레벨 0(개요)에서는 건물·도로·코호트가 클릭 목록에 없어야 함 ──
      const d0 = await readDetailState(page);
      assertEq(d0.detailLevel, 0, 'LIVING-02 시작 개요 레벨');
      const entsL0 = await visibleEntities(page);
      assert(entsL0.every((e) => e.kind === 'army'), `개요(레벨0)에서 군단 외 엔티티가 노출됨: ${JSON.stringify([...new Set(entsL0.map((e) => e.kind))])}`);
      const trips0 = await page.evaluate(() => window.__worldflow.sim.agentStats.caravanTrips);
      const yearStart = await page.evaluate(() => window.__worldflow.sim.year);
      // ── B. 상인 코호트: 클릭 가능한 상인을 찾아 호버·실제 클릭 ──
      let mTarget = null; let mPick = null; let mdFocus = null;
      for (let i = 0; i < 10 && !mPick; i += 1) {
        mTarget = await page.evaluate((idx) => { const sim = window.__worldflow.sim; const c = sim.cohorts.filter((x) => x.kind === 'merchant')[idx]; return c ? { id: c.id, x: c.x, y: c.y, cargo: c.cargo, homeCityId: c.homeCityId, targetCityId: c.targetCityId, trips: c.trips ?? 0 } : null; }, i);
        if (!mTarget) break;
        mdFocus = await focusWorldPoint(page, mTarget.x, mTarget.y, 5.0, 620);
        if (mdFocus.detailLevel < 1) continue;
        const ve = await visibleEntities(page);
        const p = pickEntity(ve, 'cohort', mTarget.id);
        if (p && p.onCanvas) { mPick = p; break; }
      }
      assert(mTarget && mPick, '클릭 가능한 상인 코호트를 찾지 못함(상세 레벨)');
      assert(mdFocus.info.roads > 0 || mdFocus.info.cohorts > 0, `상세 레벨에서 도로/코호트 렌더 카운트 0: ${JSON.stringify(mdFocus.info)}`);
      // 호버 요약 툴팁
      await page.mouse.move(mPick.pageX, mPick.pageY); await page.waitForTimeout(360);
      const mTip = await readMapTooltip(page);
      const mDet0 = (await readEntityDetails(page, 'cohort', mTarget.id)).details;
      assert(mDet0, '상인 getEntityDetails null');
      assert(!mTip.hidden && mTip.title === mDet0.title && mTip.badge === '상인' && mTip.status === '이동 중' && mTip.text.includes('실은 짐'), `상인 호버 요약 이상: ${JSON.stringify(mTip && { hidden: mTip.hidden, title: mTip.title, badge: mTip.badge, status: mTip.status, text: mTip.text.slice(0, 90) })}`);
      assert(mTip.insideStage && mTip.inViewport, '상인 호버 툴팁 위치 이탈');
      // 실제 클릭 → 인스펙터
      await page.mouse.click(mPick.pageX, mPick.pageY); await page.waitForTimeout(460);
      let ins = (await assertInspectorMatches(page, 'cohort', mTarget.id, 'merchant')).ins;
      assert(ins.kindKey === 'merchant' && ins.kindLabel === '상인', `상인 kind 배지 이상: ${ins.kindKey}/${ins.kindLabel}`);
      assert(ins.status === '이동 중' && ins.statusKind === 'info' && ins.progress.blockHidden === true, `상인 상태 이상: ${ins.status}/${ins.statusKind}, progressHidden=${ins.progress.blockHidden}`);
      const mRowMap = Object.fromEntries(ins.rows.map((r) => [r.label, r.value]));
      assert(mRowMap['실은 짐'] && mRowMap['목적지'] && mRowMap['출발 도시'] && /왕복 횟수/.test(Object.keys(mRowMap).join(',')) && /명$/.test(mRowMap['인원'] || ''), `상인 행 내용 이상: ${JSON.stringify(mRowMap)}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(160);
      await shot(page, '46-desktop-live-merchant.png');
      out.merchant = { year: yearStart, id: mTarget.id, cargo: mTarget.cargo, title: ins.name, status: ins.status, rows: ins.rows.map((r) => `${r.label}=${r.value}`) };
      // ── C. 상인 왕복/교역 통계 증가(틱 후) ──
      await tickSim(page, 2, { waitMs: 420 });
      const trips1 = await page.evaluate(() => window.__worldflow.sim.agentStats.caravanTrips);
      assert(trips1 > trips0, `상인 교역(caravanTrips) 증가 없음: ${trips0} → ${trips1}`);
      out.trips = { before: trips0, after: trips1, years: 2 };
      // 선택 해제(실제 총람으로 버튼) 후 도로 검증으로 이동
      const closeBtnM = page.locator('#entity-view .ent-actions [data-e-action="overview"]');
      if (await closeBtnM.isVisible()) { await closeBtnM.click(); await page.waitForTimeout(380); }
      // ── D. 활성 도로: 클릭 가능한 도로를 찾아 호버·실제 클릭 ──
      let rAct = null; let rActPick = null;
      const activeRoads = await page.evaluate(() => { const sim = window.__worldflow.sim; return sim.roads.filter((r) => r.status === 'active').slice(0, 40).map((r) => ({ id: r.id, mx: (r.ax + r.bx) / 2, my: (r.ay + r.by) / 2 })); });
      for (const r of activeRoads.slice(0, 10)) {
        const df = await focusWorldPoint(page, r.mx, r.my, 3.3, 580);
        if (df.detailLevel < 1) continue;
        const ve = await visibleEntities(page);
        const p = pickEntity(ve, 'road', r.id);
        if (p && p.onCanvas) { rAct = r; rActPick = p; break; }
      }
      assert(rAct && rActPick, '클릭 가능한 활성 도로를 찾지 못함(상세 레벨)');
      await page.mouse.move(rActPick.pageX, rActPick.pageY); await page.waitForTimeout(340);
      const rTip = await readMapTooltip(page);
      const rDet0 = (await readEntityDetails(page, 'road', rAct.id)).details;
      assert(rDet0 && !rTip.hidden && rTip.title === rDet0.title && rTip.badge === '도로' && rTip.status === '활성' && rTip.text.includes('구간'), `도로 호버 요약 이상: ${JSON.stringify(rTip && { hidden: rTip.hidden, title: rTip.title, badge: rTip.badge, status: rTip.status, text: rTip.text.slice(0, 90) })}`);
      await page.mouse.click(rActPick.pageX, rActPick.pageY); await page.waitForTimeout(460);
      ins = (await assertInspectorMatches(page, 'road', rAct.id, 'road-active')).ins;
      assert(ins.kindKey === 'road' && ins.kindLabel === '도로' && ins.status === '활성' && ins.statusKind === 'ok' && ins.progress.blockHidden === true, `활성 도로 인스펙터 이상: ${JSON.stringify({ k: ins.kindKey, s: ins.status, sk: ins.statusKind, ph: ins.progress.blockHidden })}`);
      const rRows = Object.fromEntries(ins.rows.map((r) => [r.label, r.value]));
      assert(rRows['구간'] && rRows['길이'] && rRows['상태'] === '활성' && rRows['개통 연도'] === `${rDet0.rows.find((x) => x.label === '개통 연도').value}`, `활성 도로 행 이상: ${JSON.stringify(rRows)}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(140);
      await shot(page, '47b-desktop-live-road.png');
      out.activeRoad = { id: rAct.id, title: ins.name, status: ins.status, rows: rRows };
      // 선택 해제
      const closeBtnR = page.locator('#entity-view .ent-actions [data-e-action="overview"]');
      if (await closeBtnR.isVisible()) { await closeBtnR.click(); await page.waitForTimeout(380); }
      // ── E. 도로 공사 → 개통: 동적 분석이 찾은 실제 클릭 가능한 공사 중 도로(인부가 이동 중인 후기 사례) ──
      // (B7-01 수정 후에는 인부가 중간점에 서 있는 초기 도로 공사도 클릭 가능하며, 그 회귀는 LIVING-03에서 별도로 검증한다.)
      assert(ag.firstClickableRoad, `스냅샷에서 클릭 가능한 공사 중 도로 후보를 찾지 못함(firstRoadBuilding=${ag.firstRoadBuilding.year})`);
      const fr = ag.firstClickableRoad;
      await syncUiAfterTick(page, fr.year); await page.waitForTimeout(420);
      let rb = null; let rbPick = null;
      const rc = await page.evaluate((rid) => { const sim = window.__worldflow.sim; const r = sim.getRoad(rid); return r ? { year: sim.year, id: r.id, mx: (r.ax + r.bx) / 2, my: (r.ay + r.by) / 2, progress: r.progress, status: r.status } : null; }, fr.id);
      assert(rc && rc.status === 'building', `공사 중 도로 후보(${fr.year} #${fr.id}) 상태 이상: ${JSON.stringify(rc)}`);
      const dfRoadBuild = await focusWorldPoint(page, rc.mx, rc.my, 3.3, 650);
      assert(dfRoadBuild.detailLevel >= 1, `도로 공사 고배율 진입 실패: level=${dfRoadBuild.detailLevel}`);
      const veRoadBuild = await visibleEntities(page);
      const pRoadBuild = pickEntity(veRoadBuild, 'road', rc.id);
      assert(pRoadBuild && pRoadBuild.onCanvas, `공사 중 도로가 getVisibleEntities에 없음/가려짐(동적 후보 ${fr.year} #${fr.id}): ${JSON.stringify(pRoadBuild)} ve=${JSON.stringify(veRoadBuild.map((e) => `${e.kind}:${e.id}`))}`);
      rb = rc; rbPick = pRoadBuild;
      const roadsDoneBefore = await page.evaluate(() => window.__worldflow.sim.agentStats.roadsCompleted);
      await page.mouse.click(rbPick.pageX, rbPick.pageY); await page.waitForTimeout(460);
      ins = (await assertInspectorMatches(page, 'road', rb.id, 'road-building')).ins;
      assert(ins.status === '공사 중' && ins.statusKind === 'info' && ins.progress.blockHidden === false && ins.progress.label === '공사 진행률', `공사 중 도로 인스펙터 이상: ${JSON.stringify({ s: ins.status, p: ins.progress })}`);
      const rbRows = Object.fromEntries(ins.rows.map((r) => [r.label, r.value]));
      assert(rbRows['상태'] === '공사 중' && rbRows['개통 연도'] === '미개통', `공사 중 도로 행 이상: ${JSON.stringify(rbRows)}`);
      await shot(page, '45b-desktop-live-road-construction.png');
      out.roadConstruction = { year: rb.year, id: rb.id, status: ins.status, progressPct: ins.progress.now, rows: rbRows };
      // 완공까지 틱(선택 유지·인스펙터 라이브 갱신)
      let rbDone = null;
      for (let i = 0; i < 6; i += 1) {
        await tickSim(page, 1, { waitMs: 360 });
        const st = await page.evaluate((id) => { const sim = window.__worldflow.sim; const r = sim.getRoad(id); return r ? { year: sim.year, status: r.status, progress: r.progress, builtYear: r.builtYear, roadsCompleted: sim.agentStats.roadsCompleted, details: sim.getEntityDetails('road', r.id) } : null; }, rb.id);
        if (!st) break;
        if (st.status === 'active') { rbDone = st; break; }
      }
      assert(rbDone, '도로 공사가 완공되지 않음(6틱 내)');
      ins = (await assertInspectorMatches(page, 'road', rb.id, 'road-done')).ins;
      const doneRows = Object.fromEntries(ins.rows.map((r) => [r.label, r.value]));
      assert(ins.status === '활성' && ins.statusKind === 'ok' && ins.progress.blockHidden === true, `도로 완공 후 인스펙터 이상: ${JSON.stringify({ s: ins.status, sk: ins.statusKind, ph: ins.progress.blockHidden })}`);
      assert(doneRows['상태'] === '활성' && doneRows['개통 연도'] === `${rbDone.builtYear}년`, `도로 완공 후 행 이상: ${JSON.stringify(doneRows)} vs builtYear=${rbDone.builtYear}`);
      assert(rbDone.roadsCompleted > roadsDoneBefore, `도로 완공 통계(roadsCompleted) 증가 없음: ${roadsDoneBefore} → ${rbDone.roadsCompleted}`);
      out.roadConstruction.done = { year: rbDone.year, builtYear: rbDone.builtYear, status: ins.status, roadsCompleted: { before: roadsDoneBefore, after: rbDone.roadsCompleted } };
      assertClean(qa, 'LIVING-02');
      metrics.liveActors = { ...(metrics.liveActors || {}), living02: out };
      return out;
    } finally { await s.close(); }
  });

  await test('LIVING-03', 'B7-01 회귀 — 공사 중 건물·도로와 작업 인부가 같은 중심에 공존해도 getVisibleEntities 포함·중심 호버/실제 클릭 시 공사 현장 인스펙터(sim 일치·진행률), 인부 기준점 실제 클릭 시 cohort 인스펙터, 104/155/600년 전 항목 자가 클릭 일치', async () => {
    const ag = snapshotAnalysis?.agent;
    assert(ag && ag.firstBuilding && ag.firstRoadBuilding, `스냅샷 공사 이정표 누락: ${JSON.stringify(ag && { b: ag.firstBuilding?.year, r: ag.firstRoadBuilding?.year })}`);
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const out = { building: null, buildingBuilder: null, road: null, roadBuilder: null, selfClick: {} };
      const clearInspector = async () => {
        const btn = page.locator('#entity-view .ent-actions [data-e-action="overview"]');
        if (await btn.isVisible().catch(() => false)) {
          await btn.click();
          await page.waitForTimeout(340);
        } else {
          await page.evaluate(() => window.__worldflow.selectCiv(null));
          await page.waitForTimeout(220);
        }
      };
      // ── A. 104년 아젠 시장 #77 — 작업 인부 #76이 건물과 정확히 같은 좌표(79.5, 45.5)에 서 있는 첫 공사 현장 ──
      const fb = ag.firstBuilding;
      await syncUiAfterTick(page, fb.year); await page.waitForTimeout(420);
      const bData = await page.evaluate((bid) => {
        const sim = window.__worldflow.sim; const b = sim.getBuilding(bid);
        if (!b) return null;
        const builder = sim.cohorts.find((c) => c.kind === 'builder' && c.targetBuildingId === b.id) || null;
        return {
          year: sim.year, id: b.id, x: b.x, y: b.y, status: b.status, progress: b.progress,
          builder: builder ? { id: builder.id, state: builder.state, x: builder.x, y: builder.y, dist: +Math.hypot(builder.x - b.x, builder.y - b.y).toFixed(3) } : null,
          builderDetails: builder ? sim.getEntityDetails('cohort', builder.id) : null,
          details: sim.getEntityDetails('building', b.id),
        };
      }, fb.id);
      assert(bData && bData.status === 'building' && bData.details && bData.details.status === '공사 중' && bData.details.progress, `104년 첫 공사 현장 데이터 이상: ${JSON.stringify(bData && { year: bData.year, id: bData.id, status: bData.status })}`);
      assert(bData.builder && bData.builder.state === 'working' && bData.builder.dist < 0.05, `104년 공사 현장 중심에 작업 인부가 없음: ${JSON.stringify(bData.builder)}`);
      const dfB = await focusWorldPoint(page, bData.x, bData.y, 5.0, 850);
      assert(dfB.detailLevel >= 1 && dfB.pxPerTile >= dfB.info.buildingThreshold, `B7-01 공사 현장 고배율 진입 실패: level=${dfB.detailLevel}, px=${dfB.pxPerTile}`);
      let ve = await visibleEntities(page);
      const bPick = pickEntity(ve, 'building', bData.id);
      const bBuilderPick = pickEntity(ve, 'cohort', bData.builder.id);
      assert(bPick && bPick.onCanvas, `B7-01 회귀: 작업 인부와 공존하는 공사 중 건물이 getVisibleEntities에 없음/가려짐: ${JSON.stringify(bPick)} ve=${JSON.stringify(ve.map((e) => `${e.kind}:${e.id}`))}`);
      assert(bBuilderPick && bBuilderPick.onCanvas, `B7-01 회귀: 작업 인부 기준점 cohort 항목이 getVisibleEntities에 없음/가려짐: ${JSON.stringify(bBuilderPick)} ve=${JSON.stringify(ve.map((e) => `${e.kind}:${e.id}`))}`);
      assert(Math.hypot(bPick.screenX - bBuilderPick.screenX, bPick.screenY - bBuilderPick.screenY) >= 10, `B7-01 인부 기준점이 현장 중심과 너무 가까움: ${bPick.screenX},${bPick.screenY} vs ${bBuilderPick.screenX},${bBuilderPick.screenY}`);
      // 중심 호버 → 건물 요약(인부 아님)
      await page.mouse.move(bPick.pageX, bPick.pageY); await page.waitForTimeout(360);
      const bTip = await readMapTooltip(page);
      assert(!bTip.hidden && bTip.title === bData.details.title && bTip.badge === '건물' && bTip.status === '공사 중', `B7-01 공사 중 건물 중심 호버 이상: ${JSON.stringify(bTip && { hidden: bTip.hidden, title: bTip.title, badge: bTip.badge, status: bTip.status })}`);
      // 중심 실제 클릭 → 공사 중 건물 인스펙터(진행률·sim 일치)
      await page.mouse.click(bPick.pageX, bPick.pageY); await page.waitForTimeout(460);
      let ins = (await assertInspectorMatches(page, 'building', bData.id, 'b7-01-building')).ins;
      assert(ins.kindKey === 'building' && ins.kindLabel === '건물' && ins.status === '공사 중' && ins.statusKind === 'info', `B7-01 건물 인스펙터 상태/배지 이상: ${JSON.stringify({ k: ins.kindKey, l: ins.kindLabel, s: ins.status, sk: ins.statusKind })}`);
      assert(ins.progress.label === '공사 진행률' && ins.progress.role === 'progressbar' && ins.progress.blockHidden === false && ins.progress.now === String(Math.round(bData.details.progress.value * 100)), `B7-01 건물 공사 진행률 이상: ${JSON.stringify(ins.progress)} vs ${JSON.stringify(bData.details.progress)}`);
      const bRowMap = Object.fromEntries(ins.rows.map((r) => [r.label, r.value]));
      assert(bRowMap['종류'] === '시장' && bRowMap['완공 연도'] === '미완공', `B7-01 건물 인스펙터 행 이상: ${JSON.stringify(bRowMap)}`);
      await dismissToasts(page);
      await page.mouse.move(720, 24); await page.waitForTimeout(140);
      await shot(page, '72-desktop-live-b7-01-building.png');
      out.building = { year: bData.year, id: bData.id, title: ins.name, status: ins.status, progress: ins.progress.value, tooltip: bTip.title, builder: bData.builder, separationPx: +Math.hypot(bPick.screenX - bBuilderPick.screenX, bPick.screenY - bBuilderPick.screenY).toFixed(1) };
      await clearInspector();
      // 인부 기준점 실제 클릭 → cohort(인부) 인스펙터
      ve = await visibleEntities(page);
      const bBuilderPick2 = pickEntity(ve, 'cohort', bData.builder.id);
      assert(bBuilderPick2 && bBuilderPick2.onCanvas, `B7-01 인부 기준점 재조회 실패: ${JSON.stringify(bBuilderPick2)}`);
      await page.mouse.move(bBuilderPick2.pageX, bBuilderPick2.pageY); await page.waitForTimeout(360);
      const bBuilderTip = await readMapTooltip(page);
      assert(!bBuilderTip.hidden && bBuilderTip.title === bData.builderDetails.title && bBuilderTip.badge === '인부' && bBuilderTip.status === '작업 중', `B7-01 인부 기준점 호버 이상: ${JSON.stringify(bBuilderTip && { hidden: bBuilderTip.hidden, title: bBuilderTip.title, badge: bBuilderTip.badge, status: bBuilderTip.status })}`);
      await page.mouse.click(bBuilderPick2.pageX, bBuilderPick2.pageY); await page.waitForTimeout(460);
      ins = (await assertInspectorMatches(page, 'cohort', bData.builder.id, 'b7-01-builder')).ins;
      assert(ins.kindKey === 'builder' && ins.kindLabel === '인부' && ins.status === '작업 중' && ins.statusKind === 'ok' && ins.progress.label === '현장 공정' && ins.progress.blockHidden === false, `B7-01 인부 인스펙터 이상: ${JSON.stringify({ k: ins.kindKey, l: ins.kindLabel, s: ins.status, sk: ins.statusKind, p: ins.progress })}`);
      assert(ins.progress.now === String(Math.round(bData.builderDetails.progress.value * 100)), `B7-01 인부 현장 공정 이상: ${ins.progress.now} vs ${bData.builderDetails.progress.value}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(140);
      await shot(page, '74-desktop-live-b7-01-builder.png');
      out.buildingBuilder = { year: bData.year, id: bData.builder.id, title: ins.name, status: ins.status, kindLabel: ins.kindLabel, progress: ins.progress.value, selectedKind: ins.stateSelectedEntity.kind };
      await clearInspector();
      // ── B. 104년 도로 #18 — 작업 인부 #77이 도로 중간점(79.5, 48)에 서 있는 첫 도로 공사 ──
      const fr = ag.firstRoadBuilding;
      const rData = await page.evaluate((rid) => {
        const sim = window.__worldflow.sim; const r = sim.getRoad(rid);
        if (!r) return null;
        const mx = (r.ax + r.bx) / 2, my = (r.ay + r.by) / 2;
        const builder = sim.cohorts.find((c) => c.kind === 'builder' && c.targetRoadId === r.id) || null;
        return {
          year: sim.year, id: r.id, mx, my, status: r.status, progress: r.progress,
          builder: builder ? { id: builder.id, state: builder.state, x: builder.x, y: builder.y, dist: +Math.hypot(builder.x - mx, builder.y - my).toFixed(3) } : null,
          builderDetails: builder ? sim.getEntityDetails('cohort', builder.id) : null,
          details: sim.getEntityDetails('road', r.id),
        };
      }, fr.id);
      assert(rData && rData.status === 'building' && rData.details && rData.details.status === '공사 중' && rData.details.progress, `104년 첫 도로 공사 데이터 이상: ${JSON.stringify(rData && { year: rData.year, id: rData.id, status: rData.status })}`);
      assert(rData.builder && rData.builder.state === 'working' && rData.builder.dist < 0.05, `104년 도로 공사 중간점에 작업 인부가 없음: ${JSON.stringify(rData.builder)}`);
      const dfR = await focusWorldPoint(page, rData.mx, rData.my, 3.3, 800);
      assert(dfR.detailLevel >= 1, `B7-01 도로 공사 고배율 진입 실패: level=${dfR.detailLevel}`);
      ve = await visibleEntities(page);
      const rPick = pickEntity(ve, 'road', rData.id);
      assert(rPick && rPick.onCanvas, `B7-01 회귀: 작업 인부가 중간점에 있는 공사 중 도로가 getVisibleEntities에 없음/가려짐: ${JSON.stringify(rPick)} ve=${JSON.stringify(ve.map((e) => `${e.kind}:${e.id}`))}`);
      await page.mouse.move(rPick.pageX, rPick.pageY); await page.waitForTimeout(360);
      const rTip = await readMapTooltip(page);
      assert(!rTip.hidden && rTip.title === rData.details.title && rTip.badge === '도로' && rTip.status === '공사 중', `B7-01 공사 중 도로 중심 호버 이상: ${JSON.stringify(rTip && { hidden: rTip.hidden, title: rTip.title, badge: rTip.badge, status: rTip.status })}`);
      await page.mouse.click(rPick.pageX, rPick.pageY); await page.waitForTimeout(460);
      ins = (await assertInspectorMatches(page, 'road', rData.id, 'b7-01-road')).ins;
      assert(ins.kindKey === 'road' && ins.kindLabel === '도로' && ins.status === '공사 중' && ins.statusKind === 'info' && ins.progress.label === '공사 진행률' && ins.progress.blockHidden === false && ins.progress.now === String(Math.round(rData.details.progress.value * 100)), `B7-01 도로 인스펙터 이상: ${JSON.stringify({ k: ins.kindKey, l: ins.kindLabel, s: ins.status, p: ins.progress })}`);
      const rRowMap = Object.fromEntries(ins.rows.map((r) => [r.label, r.value]));
      assert(rRowMap['상태'] === '공사 중' && rRowMap['개통 연도'] === '미개통', `B7-01 도로 인스펙터 행 이상: ${JSON.stringify(rRowMap)}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(140);
      await shot(page, '73-desktop-live-b7-01-road.png');
      out.road = { year: rData.year, id: rData.id, title: ins.name, status: ins.status, progress: ins.progress.value, tooltip: rTip.title, builder: rData.builder };
      await clearInspector();
      // 도로 인부 기준점 — 3.3배율에서는 옆 건물 히트 박스에 가릴 수 있으므로 5.0배율로 재확인 후 실제 클릭
      await focusWorldPoint(page, rData.mx, rData.my, 5.0, 720);
      ve = await visibleEntities(page);
      const rBuilderPick = pickEntity(ve, 'cohort', rData.builder.id);
      assert(rBuilderPick && rBuilderPick.onCanvas, `B7-01 도로 인부 기준점 cohort 항목이 getVisibleEntities에 없음/가려짐: ${JSON.stringify(rBuilderPick)} ve=${JSON.stringify(ve.map((e) => `${e.kind}:${e.id}`))}`);
      await page.mouse.move(rBuilderPick.pageX, rBuilderPick.pageY); await page.waitForTimeout(360);
      const rBuilderTip = await readMapTooltip(page);
      assert(!rBuilderTip.hidden && rBuilderTip.title === rData.builderDetails.title && rBuilderTip.badge === '인부' && rBuilderTip.status === '작업 중', `B7-01 도로 인부 기준점 호버 이상: ${JSON.stringify(rBuilderTip && { hidden: rBuilderTip.hidden, title: rBuilderTip.title, badge: rBuilderTip.badge, status: rBuilderTip.status })}`);
      await page.mouse.click(rBuilderPick.pageX, rBuilderPick.pageY); await page.waitForTimeout(460);
      ins = (await assertInspectorMatches(page, 'cohort', rData.builder.id, 'b7-01-road-builder')).ins;
      assert(ins.kindKey === 'builder' && ins.kindLabel === '인부' && ins.status === '작업 중' && ins.progress.label === '현장 공정' && ins.progress.blockHidden === false, `B7-01 도로 인부 인스펙터 이상: ${JSON.stringify({ k: ins.kindKey, l: ins.kindLabel, s: ins.status, p: ins.progress })}`);
      out.roadBuilder = { year: rData.year, id: rData.builder.id, title: ins.name, status: ins.status, kindLabel: ins.kindLabel, progress: ins.progress.value, selectedKind: ins.stateSelectedEntity.kind };
      await clearInspector();
      // ── C. 샘플 연도 104/155/600 — getVisibleEntities 전 항목 자가 클릭 일치(실제 마우스 클릭 + 히트테스트) ──
      for (const year of [104, 155, 600]) {
        await syncUiAfterTick(page, year); await page.waitForTimeout(420);
        const view = await page.evaluate((y) => {
          const sim = window.__worldflow.sim;
          const sites = sim.buildings.filter((b) => b.status === 'building' && !b._isRepair);
          let target = y === 104 ? sim.getBuilding(77) : null;
          if (!target) target = sites.find((b) => sim.cohorts.some((c) => c.kind === 'builder' && c.state === 'working' && c.targetBuildingId === b.id && Math.hypot(c.x - b.x, c.y - b.y) < 0.05)) || sites[0] || null;
          if (target) return { x: target.x, y: target.y, buildingId: target.id };
          const c = sim.getActiveCivs()[0]; const cap = c ? sim.getCity(c.capitalCityId) : null;
          return { x: cap ? cap.x : 84.5, y: cap ? cap.y : 52.5, buildingId: null };
        }, year);
        const df = await focusWorldPoint(page, view.x, view.y, 5.0, 640);
        assert(df.detailLevel >= 1 && df.year === year, `자가 클릭 표본 ${year}년 포커스/연도 이상: level=${df.detailLevel}, year=${df.year}`);
        const initial = await visibleEntities(page);
        assert(initial.length > 0, `자가 클릭 표본 ${year}년 getVisibleEntities 0`);
        const targets = initial.map((e) => ({ kind: e.kind, id: e.id }));
        const mismatches = [];
        let clicked = 0; let skippedDom = 0;
        for (const t of targets) {
          const cur = await visibleEntities(page);
          const e = cur.find((x) => x.kind === t.kind && Number(x.id) === Number(t.id));
          if (!e) { mismatches.push(`${t.kind}:${t.id} disappeared`); continue; }
          if (!e.onCanvas) { skippedDom += 1; continue; }
          await page.mouse.click(e.pageX, e.pageY);
          await page.waitForTimeout(130);
          const sel = await page.evaluate(() => { const wf = window.__worldflow; return { kind: wf.state.selectedEntity?.kind ?? null, id: wf.state.selectedEntity?.id ?? null, hidden: document.getElementById('entity-view').hidden }; });
          if (sel.hidden || sel.kind !== t.kind || Number(sel.id) !== Number(t.id)) mismatches.push(`${t.kind}:${t.id}→${JSON.stringify(sel)}`);
          clicked += 1;
          await page.evaluate(() => window.__worldflow.selectCiv(null));
          // 연속 클릭 간격 ≥ 340ms — 렌더러 더블탭(320ms·26px) 확대가 엔티티 클릭을 가로채지 않게 한다.
          await page.waitForTimeout(220);
        }
        const hitMismatches = await page.evaluate((pairs) => {
          const r = window.__worldflow.state.renderer; const cur = r.getVisibleEntities(); const bad = [];
          for (const p of pairs) {
            const ent = cur.find((e) => e.kind === p.kind && Number(e.id) === Number(p.id));
            if (!ent) { bad.push(`${p.kind}:${p.id} gone`); continue; }
            const hit = r._hitTestEntity(ent.screenX, ent.screenY);
            if (!hit || hit.kind !== p.kind || Number(hit.id) !== Number(p.id)) bad.push(`${p.kind}:${p.id}→${JSON.stringify(hit)}`);
          }
          return bad;
        }, targets);
        assert(mismatches.length === 0, `B7-01 자가 클릭 불일치 ${year}년: ${mismatches.slice(0, 4).join(' / ')}`);
        assert(hitMismatches.length === 0, `B7-01 히트테스트 불일치 ${year}년: ${hitMismatches.slice(0, 4).join(' / ')}`);
        out.selfClick[year] = { focusBuildingId: view.buildingId, visible: initial.length, clicked, skippedDom, hitTestChecked: targets.length, mismatches: 0, kinds: initial.reduce((m, e) => { m[e.kind] = (m[e.kind] || 0) + 1; return m; }, {}) };
      }
      assertClean(qa, 'LIVING-03');
      metrics.liveActors = { ...(metrics.liveActors || {}), living03: out };
      return out;
    } finally { await s.close(); }
  });

  await test('ARMY-01', '실제 원정·공성·점령 — 개요(레벨0) 군단 마커·실제 클릭→인스펙터, 고배율 행군·공성/전투 인스펙터(공성 진행률·공격/수비), 1틱 이상 공성 후 실제 점령(사건·소유권·깃발·건물 손상·귀환), 귀환 완료 후 사라짐 안내', async () => {
    const ag = snapshotAnalysis?.agent;
    assert(ag && ag.firstArmy && ag.firstSiege && ag.firstCapture, `스냅샷 군단/공성/점령 이정표 누락: ${JSON.stringify(ag && { a: ag.firstArmy?.year, s: ag.firstSiege?.year, c: ag.firstCapture?.year })}`);
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const out = {};
      // ══ A. 행군 — 개요(레벨0)에서도 군단이 보이고 실제 클릭으로 인스펙터 ══
      await syncUiAfterTick(page, ag.firstArmy.year); await page.waitForTimeout(430);
      const a0 = await page.evaluate((aid) => {
        const wf = window.__worldflow; const sim = wf.sim; const a = sim.getArmy(aid);
        const c = a ? sim.getCity(a.targetCityId) : null;
        const ev = sim.events.find((e) => e.type === 'war' && e.year === sim.year && /장군/.test(e.title));
        const di = wf.state.renderer.getDetailInfo();
        return a ? { year: sim.year, id: a.id, name: a.name, leaderName: a.leaderName, civId: a.civId, civName: sim.getCiv(a.civId)?.name, state: a.state, strength: a.strength, initialStrength: a.initialStrength, x: a.x, y: a.y, targetCityId: a.targetCityId, targetCityName: c?.name, targetX: c?.x, targetY: c?.y, homeCityName: sim.getCity(a.homeCityId)?.name, createdYear: a.createdYear, details: sim.getEntityDetails('army', a.id), event: ev ? { title: ev.title, text: ev.text } : null, detailLevel: di.level, fit: wf.state.renderer.fitZoom, zoom: wf.state.renderer.cam.zoom, armyCount: sim.armies.length } : null;
      }, ag.firstArmy.id);
      assert(a0 && a0.state === 'marching' && a0.details, `첫 군단 행군 상태 이상: ${JSON.stringify(a0 && { year: a0.year, state: a0.state, count: a0.armyCount })}`);
      assert(a0.detailLevel === 0 && a0.zoom <= a0.fit + 1e-6, `행군 시작 시점이 개요(레벨0)가 아님: level=${a0.detailLevel}, zoom=${a0.zoom}, fit=${a0.fit}`);
      assert(a0.event && a0.event.title.includes(a0.leaderName) && a0.event.title.includes(a0.name) && a0.event.title.includes(a0.targetCityName), `원정 발령 war 이벤트 이상: ${JSON.stringify(a0.event)}`);
      let ents = await visibleEntities(page);
      assert(ents.every((e) => e.kind === 'army'), `개요(레벨0)에서 군단 외 엔티티 노출: ${JSON.stringify([...new Set(ents.map((e) => e.kind))])}`);
      let aPick = pickEntity(ents, 'army', a0.id);
      assert(aPick && aPick.onCanvas, `개요에서 군단이 getVisibleEntities에 없음: ${JSON.stringify(aPick)} ents=${JSON.stringify(ents.map((e) => `${e.kind}:${e.id}`))}`);
      await page.mouse.move(aPick.pageX, aPick.pageY); await page.waitForTimeout(360);
      const aTip = await readMapTooltip(page);
      assert(!aTip.hidden && aTip.title === a0.details.title && aTip.badge === '군단' && aTip.status === '행군 중' && aTip.text.includes('지휘관'), `군단 호버 요약 이상: ${JSON.stringify(aTip && { hidden: aTip.hidden, title: aTip.title, badge: aTip.badge, status: aTip.status, text: aTip.text.slice(0, 90) })}`);
      await page.mouse.click(aPick.pageX, aPick.pageY); await page.waitForTimeout(470);
      let ins = (await assertInspectorMatches(page, 'army', a0.id, 'army-march-overview')).ins;
      assert(ins.kindKey === 'army' && ins.kindLabel === '군단' && ins.status === '행군 중' && ins.statusKind === 'info' && ins.progress.blockHidden === true, `행군 군단 인스펙터 이상: ${JSON.stringify({ k: ins.kindKey, s: ins.status, sk: ins.statusKind, ph: ins.progress.blockHidden })}`);
      const aRows = Object.fromEntries(ins.rows.map((r) => [r.label, r.value]));
      assert(aRows['지휘관'] === a0.leaderName && aRows['목표 도시'] === a0.targetCityName && aRows['병력'].includes(String(a0.strength)) && aRows['창설 연도'] === `${a0.createdYear}년`, `행군 군단 행 내용 이상: ${JSON.stringify(aRows)}`);
      await shot(page, '47-desktop-live-army-march.png');
      out.marchOverview = { year: a0.year, army: `${a0.name}(${a0.id})`, leader: a0.leaderName, civ: a0.civName, targetCity: a0.targetCityName, strength: a0.strength, detailLevel: a0.detailLevel, event: a0.event.title, rows: ins.rows.map((r) => `${r.label}=${r.value}`) };
      // 행군 진행(수동 1틱 — 새 밸런스에서는 원정 발령 2년 뒤 공성 시작이므로 1틱만 진행) — 거리 감소·인스펙터 라이브 갱신
      const dist0 = Math.hypot(a0.targetX + 0.5 - a0.x, a0.targetY + 0.5 - a0.y);
      await tickSim(page, 1, { waitMs: 420 });
      const aMarch2 = await page.evaluate((id) => { const sim = window.__worldflow.sim; const a = sim.getArmy(id); return a ? { year: sim.year, x: a.x, y: a.y, state: a.state, strength: a.strength, details: sim.getEntityDetails('army', a.id) } : null; }, a0.id);
      assert(aMarch2 && aMarch2.state === 'marching', `행군 1틱 후 상태 이상: ${JSON.stringify(aMarch2 && { state: aMarch2.state, year: aMarch2.year })}`);
      const dist1 = Math.hypot(a0.targetX + 0.5 - aMarch2.x, a0.targetY + 0.5 - aMarch2.y);
      assert(dist1 < dist0 - 0.5, `행군 거리 감소 없음: ${dist0.toFixed(2)} → ${dist1.toFixed(2)}`);
      ins = (await assertInspectorMatches(page, 'army', a0.id, 'army-march-tick')).ins;
      // 고배율(레벨 2)에서 군단 병사·깃발·경로·선택 강조 확인
      const dArmy = await focusWorldPoint(page, aMarch2.x, aMarch2.y, 7.0, 1100);
      assert(dArmy.detailLevel === 2 && dArmy.info.armies >= 1, `고배율 군단 렌더 이상: level=${dArmy.detailLevel}, armies=${dArmy.info.armies}, px=${dArmy.pxPerTile}`);
      ins = (await assertInspectorMatches(page, 'army', a0.id, 'army-march-zoom')).ins;
      await page.mouse.move(720, 24); await page.waitForTimeout(160);
      await shot(page, '51-desktop-live-inspector-army.png');
      out.marchZoom = { year: aMarch2.year, detailLevel: dArmy.detailLevel, pxPerTile: +dArmy.pxPerTile.toFixed(2), armiesRendered: dArmy.info.armies, peopleRendered: dArmy.info.people, distance: { before: +dist0.toFixed(2), after: +dist1.toFixed(2) } };

      // ══ B. 공성/전투 — 1틱 이상 실제 공성 진행, 군단·전투 인스펙터 ══
      await syncUiAfterTick(page, ag.firstSiege.year); await page.waitForTimeout(430);
      const sg = await page.evaluate((armyId) => {
        const sim = window.__worldflow.sim; const a = sim.getArmy(armyId); const bt = sim.battles.find((b) => b.armyId === armyId) || sim.battles[0]; const city = bt ? sim.getCity(bt.cityId) : null;
        return { year: sim.year, army: a ? { id: a.id, state: a.state, strength: a.strength, x: a.x, y: a.y, leaderName: a.leaderName } : null, battle: bt ? { id: bt.id, armyId: bt.armyId, cityId: bt.cityId, cityName: city?.name, progress: bt.progress, years: bt.years, underSiege: city?.underSiege ? { ...city.underSiege } : null, x: bt.x, y: bt.y } : null, cityPos: city ? { x: city.x + 0.5, y: city.y + 0.5 } : null };
      }, ag.firstArmy.id);
      assert(sg.army && sg.army.state === 'sieging' && sg.battle && sg.battle.underSiege, `공성 시작 상태 이상: ${JSON.stringify(sg && { army: sg.army, battle: sg.battle && { id: sg.battle.id, underSiege: sg.battle.underSiege } })}`);
      assert(sg.battle.progress < 1, `공성 시작부터 이미 진행률 1: ${sg.battle.progress}`);
      // 1틱 진행: 전투가 즉시 사라지지 않고 공성 진행률/전투 연수가 실제 증가
      await tickSim(page, 1, { waitMs: 430 });
      const sg2 = await page.evaluate(({ armyId, battleId }) => {
        const sim = window.__worldflow.sim; const a = sim.getArmy(armyId); const bt = sim.getBattle(battleId) || sim.battles.find((b) => b.armyId === armyId); const city = bt ? sim.getCity(bt.cityId) : null;
        return { year: sim.year, army: a ? { id: a.id, state: a.state, strength: a.strength, x: a.x, y: a.y } : null, battle: bt ? { id: bt.id, progress: bt.progress, years: bt.years, details: sim.getEntityDetails('battle', bt.id) } : null, cityPos: city ? { x: city.x + 0.5, y: city.y + 0.5 } : null };
      }, { armyId: ag.firstArmy.id, battleId: sg.battle.id });
      assert(sg2.army && sg2.army.state === 'sieging' && sg2.battle, `공성 1틱 후 전투가 사라짐(즉시 점령 의심): ${JSON.stringify({ army: sg2.army, battle: !!sg2.battle })}`);
      assert(sg2.battle.years === sg.battle.years + 1 && sg2.battle.progress > sg.battle.progress + 0.05, `공성 1틱 진행 이상: ${JSON.stringify({ before: { p: sg.battle.progress, y: sg.battle.years }, after: { p: sg2.battle.progress, y: sg2.battle.years } })}`);
      assert(sg2.army.strength < sg.army.strength, `공성 1틱 후 공격군 병력 감소 없음: ${sg.army.strength} → ${sg2.army.strength}`);
      const dSiege = await focusWorldPoint(page, sg2.cityPos.x, sg2.cityPos.y, 5.2, 1100);
      assert(dSiege.detailLevel >= 1, `공성 고배율 진입 실패: level=${dSiege.detailLevel}`);
      assert(dSiege.info.battles >= 1 && dSiege.info.armies >= 1, `고배율 공성 렌더 카운트 이상: battles=${dSiege.info.battles}, armies=${dSiege.info.armies}`);
      ents = await visibleEntities(page);
      const sgPick = pickEntity(ents, 'army', ag.firstArmy.id);
      assert(sgPick && sgPick.onCanvas, `공성 중 군단이 getVisibleEntities에 없음: ${JSON.stringify(sgPick)} ents=${JSON.stringify(ents.map((e) => `${e.kind}:${e.id}`))}`);
      await page.mouse.click(sgPick.pageX, sgPick.pageY); await page.waitForTimeout(470);
      ins = (await assertInspectorMatches(page, 'army', ag.firstArmy.id, 'army-siege')).ins;
      assert(ins.status === '공성 중' && ins.statusKind === 'warn' && ins.progress.blockHidden === false && ins.progress.label === '공성 진행률', `군단 공성 인스펙터 이상: ${JSON.stringify({ s: ins.status, sk: ins.statusKind, p: ins.progress })}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(160);
      await shot(page, '48-desktop-live-siege.png');
      out.siegeArmy = { year: sg2.year, city: sg.battle.cityName, battleId: sg.battle.id, progressBefore: +sg.battle.progress.toFixed(3), progressAfter: +sg2.battle.progress.toFixed(3), years: sg2.battle.years, strength: { before: sg.army.strength, after: sg2.army.strength }, status: ins.status, progressPct: ins.progress.now };
      // 전투 인스펙터(군단 우선 선택이므로 전투 문서는 계약상 보조 경로 selectEntity로 표시)
      await page.evaluate((battleId) => window.__worldflow.selectEntity({ kind: 'battle', id: battleId }), sg2.battle.id);
      await page.waitForTimeout(450);
      ins = (await assertInspectorMatches(page, 'battle', sg2.battle.id, 'battle')).ins;
      assert(ins.kindKey === 'battle' && ins.kindLabel === '전투' && ins.status === '공성 중' && ins.statusKind === 'bad' && ins.progress.label === '공성 진행률' && ins.progress.blockHidden === false, `전투 인스펙터 상태 이상: ${JSON.stringify({ k: ins.kindKey, l: ins.kindLabel, s: ins.status, sk: ins.statusKind, p: ins.progress })}`);
      const bRows = Object.fromEntries(ins.rows.map((r) => [r.label, r.value]));
      assert(bRows['공격 측'] && bRows['수비 측'] && bRows['공격력'] && bRows['수비력'] && bRows['전투 연수'] && bRows['성벽'], `전투 인스펙터 행 누락: ${JSON.stringify(bRows)}`);
      assert(bRows['전투 연수'] === `${sg2.battle.years}년` && ins.progress.now === String(Math.round(sg2.battle.progress * 100)), `전투 인스펙터 수치 불일치: ${JSON.stringify({ years: bRows['전투 연수'], now: ins.progress.now })}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(160);
      await shot(page, '52-desktop-live-inspector-battle.png');
      out.battleInspector = { name: ins.name, subtitle: ins.subtitle, status: ins.status, progressPct: ins.progress.now, rows: ins.rows.map((r) => `${r.label}=${r.value}`) };

      // ══ C. 실제 점령 — 직전 해 공성 → 1틱 후 점령/귀환, 사건·소유권·건물 손상·깃발, 귀환 완료 후 사라짐 ══
      const cap = ag.firstCapture;
      await syncUiAfterTick(page, cap.year - 1); await page.waitForTimeout(430);
      const preCap = await page.evaluate((cityId) => {
        const sim = window.__worldflow.sim; const city = sim.getCity(cityId); const bt = sim.battles.find((b) => b.cityId === cityId); const a = bt ? sim.getArmy(bt.armyId) : null;
        return { year: sim.year, ownerId: city?.ownerId, ownerName: sim.getCiv(city?.ownerId)?.name, underSiege: city?.underSiege ? { ...city.underSiege } : null, battle: bt ? { id: bt.id, armyId: bt.armyId, progress: bt.progress, years: bt.years, leaderName: a?.leaderName, armyName: a?.name, armyState: a?.state, strength: a?.strength } : null, cityPos: city ? { x: city.x, y: city.y, name: city.name } : null, buildingsDamaged: sim.agentStats.buildingsDamaged, damagedNow: sim.buildings.filter((b) => b.cityId === cityId && (b.status === 'damaged' || b.status === 'ruined')).length };
      }, cap.cityId);
      assert(preCap.battle && preCap.underSiege && preCap.ownerId === cap.prevOwnerId && preCap.ownerId !== cap.ownerId, `점령 직전 공성 상태 이상: ${JSON.stringify(preCap && { year: preCap.year, ownerId: preCap.ownerId, battle: preCap.battle && { id: preCap.battle.id, p: preCap.battle.progress } })}`);
      assert(preCap.battle.progress > 0.5 && preCap.battle.years >= 1 && preCap.damagedNow === 0, `점령 직전 공성/건물 상태 이상: ${JSON.stringify({ p: preCap.battle.progress, y: preCap.battle.years, damaged: preCap.damagedNow })}`);
      await focusWorldPoint(page, preCap.cityPos.x + 0.5, preCap.cityPos.y + 0.5, 4.8, 1000);
      ents = await visibleEntities(page);
      let cArmyPick = pickEntity(ents, 'army', preCap.battle.armyId);
      assert(cArmyPick && cArmyPick.onCanvas, `점령 직전 군단이 getVisibleEntities에 없음: ${JSON.stringify(cArmyPick)}`);
      await page.mouse.click(cArmyPick.pageX, cArmyPick.pageY); await page.waitForTimeout(470);
      ins = (await assertInspectorMatches(page, 'army', preCap.battle.armyId, 'capture-pre-siege')).ins;
      assert(ins.status === '공성 중' && ins.progress.blockHidden === false && ins.progress.now === String(Math.round(preCap.battle.progress * 100)), `점령 직전 군단 인스펙터 이상: ${ins.status}/${ins.progress.now}`);
      // 1틱(점령 직전 해 → 점령 해) 수동 진행, 선택(군단) 유지 → 인스펙터가 '귀환 중'으로 라이브 전환
      await tickSim(page, 1, { waitMs: 560 });
      const postCap = await page.evaluate(({ cityId, armyId, battleId }) => {
        const sim = window.__worldflow.sim; const city = sim.getCity(cityId); const army = sim.getArmy(armyId); const bt = sim.getBattle(battleId);
        const ev = sim.events.find((e) => e.type === 'conquest' && e.year === sim.year && e.cityId === cityId);
        const blds = sim.buildings.filter((b) => b.cityId === cityId).map((b) => ({ id: b.id, type: b.type, name: b.name, status: b.status, hp: b.hp, maxHp: b.maxHp || 100, civId: b.civId }));
        let ownerTiles = 0; for (let i = 0; i < sim.tileOwner.length; i += 1) if (sim.tileOwner[i] === city?.ownerId) ownerTiles += 1;
        return {
          year: sim.year, city: city ? { id: city.id, name: city.name, ownerId: city.ownerId, ownerName: sim.getCiv(city.ownerId)?.name, lastOwnerId: city.lastOwnerId, lastOwnerName: sim.getCiv(city.lastOwnerId)?.name, x: city.x, y: city.y } : null, capturedYear: city?.capturedYear, underSiege: city?.underSiege ?? null,
          battleStill: !!bt, battlesAtCity: sim.battles.filter((b) => b.cityId === cityId).length,
          army: army ? { id: army.id, state: army.state, strength: army.strength, homeCityId: army.homeCityId } : null,
          event: ev ? { id: ev.id, title: ev.title, text: ev.text, importance: ev.importance, involved: ev.involved || [], cityId: ev.cityId } : null,
          buildings: blds, wrongCivBuildings: blds.filter((b) => b.civId !== city?.ownerId).length,
          agents: { ...sim.agentStats }, tileOwnerAtCity: sim.tileOwner[city.y * sim.W + city.x], ownerTiles,
        };
      }, { cityId: cap.cityId, armyId: preCap.battle.armyId, battleId: preCap.battle.id });
      assert(postCap.year === cap.year, `점령 해 불일치: ${postCap.year} ≠ ${cap.year}`);
      assert(postCap.city && postCap.city.ownerId === cap.ownerId && postCap.city.ownerName === cap.ownerName && postCap.city.lastOwnerId === cap.prevOwnerId, `점령 후 도시 소유권 변경 실패: ${JSON.stringify(postCap.city)}`);
      assert(postCap.city.ownerId !== cap.prevOwnerId && postCap.city.ownerId !== preCap.ownerId, '점령 후에도 소유자가 이전 소유자');
      assert(postCap.capturedYear === cap.year, `city.capturedYear 불일치: ${postCap.capturedYear} ≠ ${cap.year}`);
      assert(postCap.tileOwnerAtCity === postCap.city.ownerId && postCap.ownerTiles > 0, `점령 후 타일 소유 동기화 실패: tileOwner=${postCap.tileOwnerAtCity}, tiles=${postCap.ownerTiles}`);
      assert(!postCap.battleStill && postCap.battlesAtCity === 0 && postCap.underSiege === null, `점령 후 전투/포위 잔존: ${JSON.stringify({ battleStill: postCap.battleStill, n: postCap.battlesAtCity, us: postCap.underSiege })}`);
      assert(postCap.event && postCap.event.cityId === cap.cityId && postCap.event.title.includes('장군') && postCap.event.title.includes(preCap.battle.leaderName) && postCap.event.title.includes(preCap.battle.armyName) && postCap.event.involved.includes(cap.ownerId) && postCap.event.involved.includes(cap.prevOwnerId), `점령 conquest 이벤트 이상: ${JSON.stringify(postCap.event)}`);
      assert(postCap.buildings.length > 0 && postCap.wrongCivBuildings === 0, `점령 후 건물 소유 동기화 실패: wrong=${postCap.wrongCivBuildings}, total=${postCap.buildings.length}`);
      assert(postCap.agents.buildingsDamaged > preCap.buildingsDamaged && postCap.buildings.some((b) => b.status === 'damaged' || b.status === 'ruined'), `점령 후 건물 손상 반영 없음: damagedStat ${preCap.buildingsDamaged} → ${postCap.agents.buildingsDamaged}, blds=${JSON.stringify(postCap.buildings.map((b) => `${b.name}:${b.status}:${b.hp}`))}`);
      assert(postCap.army && postCap.army.state === 'returning', `점령 후 군단 귀환 상태 아님: ${JSON.stringify(postCap.army)}`);
      // 선택 중이던 군단 인스펙터가 '귀환 중'으로 라이브 갱신
      ins = (await assertInspectorMatches(page, 'army', preCap.battle.armyId, 'capture-returning')).ins;
      assert(ins.status === '귀환 중' && ins.statusKind === 'info' && ins.progress.blockHidden === true && ins.rows.some((r) => r.label === '귀환지'), `점령 후 군단 인스펙터(귀환 중) 이상: ${JSON.stringify({ s: ins.status, sk: ins.statusKind, ph: ins.progress.blockHidden, rows: ins.rows.map((r) => r.label) })}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(160);
      await shot(page, '49-desktop-live-capture.png');
      out.capture = { year: postCap.year, city: postCap.city.name, from: preCap.ownerName, to: postCap.city.ownerName, capturedYear: postCap.capturedYear, event: postCap.event.title, eventText: postCap.event.text, buildings: postCap.buildings.map((b) => `${b.name}#${b.id}:${b.status}(${b.hp}/${b.maxHp})`), armyAfter: { id: postCap.army.id, state: postCap.army.state, strength: postCap.army.strength }, siege: { progressBefore: +preCap.battle.progress.toFixed(3), years: preCap.battle.years, leader: preCap.battle.leaderName, army: preCap.battle.armyName }, ownerTiles: postCap.ownerTiles };
      // 귀환 완료까지 틱(선택 유지) → 군단 소멸 → '사라졌습니다/해산' 안내
      let gone = null;
      for (let i = 0; i < 16; i += 1) {
        await tickSim(page, 1, { waitMs: 300 });
        const st = await page.evaluate((id) => { const sim = window.__worldflow.sim; const a = sim.getArmy(id); return { year: sim.year, present: !!a, state: a ? a.state : null }; }, preCap.battle.armyId);
        if (!st.present) { gone = st; break; }
      }
      assert(gone, '귀환 군단이 16틱 내에 해산되지 않음');
      const mis = await inspectorState(page);
      assert(mis.dataState === 'missing' && mis.missingHidden === false && mis.hidden === false && mis.name === '관찰 대상이 사라졌습니다' && mis.missingTitle.includes('군단이 귀환을 마쳤습니다') && mis.missingText.includes('해체'), `사라진 군단 인스펙터 상태 이상: ${JSON.stringify({ state: mis.dataState, name: mis.name, mt: mis.missingTitle, hidden: mis.missingHidden })}`);
      assert(mis.statusHidden === true && mis.buttons.focus.hidden === true && mis.buttons.civ.hidden === false && mis.buttons.overview.hidden === false && mis.panelTitle === '관찰 대상', `사라진 군단 인스펙터 버튼/상태 이상: ${JSON.stringify({ statusHidden: mis.statusHidden, buttons: mis.buttons })}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(160);
      await shot(page, '57-desktop-live-disappeared.png');
      out.disappeared = { year: gone.year, dataState: mis.dataState, title: mis.name, missingTitle: mis.missingTitle, missingText: mis.missingText.slice(0, 80), buttons: { focusHidden: mis.buttons.focus.hidden, civHidden: mis.buttons.civ.hidden, overviewHidden: mis.buttons.overview.hidden } };
      // '총람으로' → 총람 복귀, 연대기 DOM에 점령 사건 반영 확인
      assert(mis.buttons.overview.hitOk && !mis.buttons.overview.disabled, '사라짐 상태 총람으로 버튼 히트 불가');
      await page.click('#entity-view .ent-actions [data-e-action="overview"]'); await page.waitForTimeout(400);
      const ovBack = await page.evaluate(() => { const st = window.__worldflow.state; return { e: st.selectedEntity, c: st.selectedCivId, title: document.getElementById('overview-title').textContent, ovHidden: document.getElementById('overview-view').hidden, viewHidden: document.getElementById('entity-view').hidden }; });
      assert(ovBack.e === null && ovBack.c === null && ovBack.title === '세계 총람' && ovBack.ovHidden === false && ovBack.viewHidden === true, `사라짐 후 총람 복귀 이상: ${JSON.stringify(ovBack)}`);
      await syncUiAfterTick(page, postCap.year); await page.waitForTimeout(380);
      const chronHas = await page.evaluate((id) => { const el = document.querySelector(`#chronicle-list .chron-btn[data-event-id="${id}"]`); return el ? { inDom: true, text: el.innerText.replace(/\n+/g, ' | '), active: el.closest('.chron-item')?.classList.contains('is-active') || false } : { inDom: false }; }, postCap.event.id);
      assert(chronHas.inDom && chronHas.text.includes('장군') && chronHas.text.includes(preCap.battle.leaderName) && chronHas.text.includes(postCap.city.name), `점령 사건이 연대기 DOM에 반영되지 않음: ${JSON.stringify(chronHas)}`);
      out.capture.chronicleDom = true;
      assertClean(qa, 'ARMY-01');
      metrics.liveActors = { ...(metrics.liveActors || {}), army01: out };
      return out;
    } finally { await s.close(); }
  });

  await test('REBEL-01', '불만·반란 — 도시 불만(임계 45 이상)·표식, 반란 민병대 고배율 실제 클릭→인스펙터(지도자/병력/목표/상태)·행군 갱신, 반란 성공 후 1개 도시만 이탈·부모 잔존(도시 -1)·새 문명·founderLeader·도시 이전·봉기 이벤트/연대기·collapse 없음·원 소속 유지', async () => {
    const ag = snapshotAnalysis?.agent;
    assert(ag && ag.firstRebel && ag.firstRebelEvent, `스냅샷 반란 이정표 누락: ${JSON.stringify(ag && { r: ag.firstRebel?.year, e: ag.firstRebelEvent?.year })}`);
    const rb0 = ag.firstRebel; const rv = ag.firstRebelEvent;
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const out = {};
      // ── A. 반란 봉기 전(코호트 행군 시작 해) ──
      await syncUiAfterTick(page, rb0.year); await page.waitForTimeout(430);
      const pre = await page.evaluate(({ rebelId, targetCityId }) => {
        const sim = window.__worldflow.sim;
        const c = sim.cohorts.find((x) => x.id === rebelId) || sim.cohorts.find((x) => x.kind === 'rebel');
        const city = sim.getCity(targetCityId);
        const parent = c ? sim.getCiv(c.civId) : null;
        return { year: sim.year, rebel: c ? { id: c.id, kind: c.kind, label: c.label, leaderName: c.leaderName, count: c.count, cargo: c.cargo, state: c.state, x: c.x, y: c.y, targetCityId: c.targetCityId, civId: c.civId, figures: c.figures } : null, city: city ? { id: city.id, name: city.name, unrest: city.unrest, unrestReasons: Array.isArray(city.unrestReasons) ? city.unrestReasons.slice() : [], ownerId: city.ownerId, x: city.x, y: city.y } : null, parent: parent ? { id: parent.id, name: parent.name, stability: parent.stability, cityIds: parent.cityIds.slice(), cityCount: parent.cityCount } : null, rebellions: sim.agentStats.rebellions, details: c ? sim.getEntityDetails('cohort', c.id) : null };
      }, { rebelId: rb0.id, targetCityId: rb0.targetCityId });
      assert(pre.rebel && pre.rebel.kind === 'rebel' && pre.rebel.state === 'travel' && pre.city && pre.parent, `반란 코호트 초기 상태 이상: ${JSON.stringify(pre && { rebel: pre.rebel, city: pre.city && { id: pre.city.id, unrest: pre.city.unrest } })}`);
      assert(pre.parent.cityCount >= 2 && pre.parent.cityIds.includes(pre.city.id) && pre.parent.cityCount === pre.parent.cityIds.length, `다도시 부모 문명 전제 이상: ${JSON.stringify(pre.parent)}`);
      assert(pre.city.unrest >= 45, `반란 전 도시 불만이 반란 임계(45) 미만: ${pre.city.unrest}`);
      assert(Array.isArray(pre.city.unrestReasons) && pre.city.unrestReasons.length > 0 && pre.city.unrestReasons.every((x) => typeof x === 'string'), `unrestReasons 형식 이상: ${JSON.stringify(pre.city.unrestReasons)}`);
      assert(pre.details && pre.details.status === '행군 중' && pre.details.rows.some((r) => r.label === '지도자' && r.value === pre.rebel.leaderName) && pre.details.rows.some((r) => r.label === '목표 도시' && r.value === pre.city.name), `반란 민병대 details 이상: ${JSON.stringify(pre.details)}`);
      // 반란 코호트 고배율 포커스 — 같은 해 도시에 귀환/공성 군단 마커가 겹쳐 반란 코호트 중심을 가리지 않도록
      // 반란 코호트 위치를 직접 중심에 둔다(셋업 후 getVisibleEntities에서 반란 코호트를 찾아 실제 클릭).
      const dFocus = await focusWorldPoint(page, pre.rebel.x, pre.rebel.y, 8.0, 1050);
      assert(dFocus.detailLevel >= 1, `반란 고배율 진입 실패: level=${dFocus.detailLevel}`);
      let ents = await visibleEntities(page);
      const rPick = pickEntity(ents, 'cohort', pre.rebel.id);
      assert(rPick && rPick.onCanvas, `반란 코호트가 getVisibleEntities에 없음/가려짐: ${JSON.stringify(rPick)} ents=${JSON.stringify(ents.map((e) => `${e.kind}:${e.id}@${e.screenX.toFixed(0)},${e.screenY.toFixed(0)}`))}`);
      // 호버 요약
      await page.mouse.move(rPick.pageX, rPick.pageY); await page.waitForTimeout(380);
      const rTip = await readMapTooltip(page);
      assert(!rTip.hidden && rTip.title === pre.details.title && rTip.badge === '반란 민병대' && rTip.status === '행군 중' && rTip.text.includes(pre.rebel.leaderName) && rTip.text.includes('지도자'), `반란 호버 요약 이상: ${JSON.stringify(rTip && { hidden: rTip.hidden, title: rTip.title, badge: rTip.badge, status: rTip.status, text: rTip.text.slice(0, 100) })}`);
      assert(rTip.insideStage && rTip.inViewport, '반란 호버 툴팁 위치 이탈');
      // 실제 클릭 → 인스펙터
      await page.mouse.click(rPick.pageX, rPick.pageY); await page.waitForTimeout(480);
      let ins = (await assertInspectorMatches(page, 'cohort', pre.rebel.id, 'rebel-travel')).ins;
      assert(ins.kindKey === 'rebel' && ins.kindLabel === '반란 민병대' && ins.status === '행군 중' && ins.statusKind === 'warn' && ins.progress.blockHidden === true, `반란 인스펙터 상태 이상: ${JSON.stringify({ k: ins.kindKey, l: ins.kindLabel, s: ins.status, sk: ins.statusKind, ph: ins.progress.blockHidden })}`);
      const rebRows = Object.fromEntries(ins.rows.map((r) => [r.label, r.value]));
      assert(rebRows['지도자'] === pre.rebel.leaderName && rebRows['병력'] === `${pre.rebel.count}명` && rebRows['목표 도시'] === pre.city.name && rebRows['상태'] === '행군 중' && rebRows['구호'] === '새 나라를 세워라' && /타일$/.test(rebRows['남은 거리'] || ''), `반란 인스펙터 행 내용 이상: ${JSON.stringify(rebRows)}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(160);
      await shot(page, '50-desktop-live-rebel.png');
      out.rebel = { year: pre.year, id: pre.rebel.id, label: pre.rebel.label, leader: pre.rebel.leaderName, count: pre.rebel.count, figures: pre.rebel.figures, cargo: pre.rebel.cargo, targetCity: pre.city.name, targetUnrest: pre.city.unrest, unrestReasons: pre.city.unrestReasons, parent: pre.parent.name, detailLevel: dFocus.detailLevel, status: ins.status, rows: ins.rows.map((r) => `${r.label}=${r.value}`) };
      // ── B. 행군 1틱: 남은 거리 감소·인스펙터 라이브 갱신 ──
      const distOf = (rows) => parseFloat(String(rows.find((r) => r.label === '남은 거리')?.value || 'NaN').replace(/[^0-9.]/g, ''));
      const distBefore = distOf(ins.rows);
      await tickSim(page, 1, { waitMs: 430 });
      const mid = await page.evaluate(({ id, targetCityId }) => { const sim = window.__worldflow.sim; const c = sim.getCohort(id); const city = sim.getCity(targetCityId); return { year: sim.year, alive: !!c, state: c?.state, x: c?.x, y: c?.y, targetUnrest: city?.unrest, details: c ? sim.getEntityDetails('cohort', c.id) : null }; }, { id: pre.rebel.id, targetCityId: pre.targetCityId });
      assert(mid.alive && mid.state === 'travel', `반란 코호트 1틱 후 상태 이상: ${JSON.stringify({ alive: mid.alive, state: mid.state, year: mid.year })}`);
      ins = (await assertInspectorMatches(page, 'cohort', pre.rebel.id, 'rebel-march-tick')).ins;
      const distAfter = distOf(ins.rows);
      assert(Number.isFinite(distBefore) && Number.isFinite(distAfter) && distAfter < distBefore, `반란 민병대 남은 거리 감소 없음: ${distBefore} → ${distAfter}`);
      out.rebel.march = { fromYear: pre.year, toYear: mid.year, distance: { before: distBefore, after: distAfter }, targetUnrest: mid.targetUnrest };
      // ── C. 반란 성공 해(도착): 코호트 해산 → 인스펙터 '사라짐/해산' + 새 문명/도시 이전/봉기 이벤트 ──
      await tickSim(page, 1, { waitMs: 520 });
      const after = await page.evaluate(({ parentId, targetCityId, newCivId, leaderName }) => {
        const sim = window.__worldflow.sim;
        const rebelLeft = sim.cohorts.filter((c) => c.kind === 'rebel').map((c) => c.id);
        const ev = sim.events.find((e) => e.type === 'independence' && e.year === sim.year) || [...sim.events].reverse().find((e) => e.type === 'independence' && /^봉기/.test(e.title || ''));
        const parent = sim.getCiv(parentId);
        const target = sim.getCity(targetCityId);
        const newId = ev && Array.isArray(ev.involved) ? ev.involved.find((id) => id !== parentId) : newCivId;
        const nc = newId != null ? sim.getCiv(newId) : null;
        return {
          year: sim.year, rebelLeft, parent: parent ? { id: parent.id, name: parent.name, alive: parent.alive, stability: parent.stability, cityIds: parent.cityIds.slice(), cityCount: parent.cityIds.length } : null,
          target: target ? { id: target.id, name: target.name, ownerId: target.ownerId, lastOwnerId: target.lastOwnerId, unrest: target.unrest, unrestReasons: Array.isArray(target.unrestReasons) ? target.unrestReasons.slice() : [], capturedYear: target.capturedYear } : null,
          newCiv: nc ? { id: nc.id, name: nc.name, founderLeader: nc.founderLeader ?? null, bornYear: nc.bornYear, alive: nc.alive, cityIds: nc.cityIds.slice(), pop: nc.pop, predecessorId: nc.predecessorId ?? null } : null,
          event: ev ? { id: ev.id, type: ev.type, year: ev.year, title: ev.title, text: ev.text, importance: ev.importance, civId: ev.civId, cityId: ev.cityId, involved: ev.involved || [] } : null,
          rebellions: sim.agentStats.rebellions, collapseAtYear: sim.events.filter((e) => e.type === 'collapse' && e.year === sim.year).map((e) => e.civId),
        };
      }, { parentId: rb0.civId, targetCityId: rb0.targetCityId, newCivId: rv.newCivId, leaderName: rb0.leaderName });
      assert(after.year === rv.year, `반란 성공 해 불일치: ${after.year} ≠ ${rv.year}`);
      assert(!after.rebelLeft.includes(pre.rebel.id) && after.event, `반란 성공 후 코호트/이벤트 이상: ${JSON.stringify({ left: after.rebelLeft, ev: after.event && after.event.title })}`);
      assert(after.event.type === 'independence' && after.event.title.startsWith('봉기 — ') && after.event.title.includes(pre.rebel.leaderName) && after.event.title.includes(after.newCiv.name) && after.event.title.includes(pre.city.name), `봉기 이벤트 제목 이상: ${JSON.stringify(after.event)}`);
      assert(after.event.text.includes(pre.rebel.leaderName) && after.event.text.includes(after.newCiv.name) && after.event.text.includes(pre.city.name) && after.event.involved.includes(after.newCiv.id) && after.event.involved.includes(after.parent.id), `봉기 이벤트 본문/대상 이상: ${JSON.stringify(after.event)}`);
      assert(after.newCiv && after.newCiv.alive === true && after.newCiv.bornYear === after.year && after.newCiv.founderLeader === pre.rebel.leaderName, `새 문명 founderLeader/창건 이상: ${JSON.stringify(after.newCiv)}`);
      assert(after.newCiv.name === rv.newCivName && after.newCiv.id === rv.newCivId, `새 문명 분석 일치 실패: ${JSON.stringify(after.newCiv)}`);
      assert(after.target.ownerId === after.newCiv.id && after.target.lastOwnerId === after.parent.id && after.target.unrest === 25 && after.target.unrestReasons.includes('새 나라의 출범'), `반란 후 도시 이전/불만 완화 이상: ${JSON.stringify(after.target)}`);
      assert(after.parent.alive === true && after.parent.cityCount === pre.parent.cityCount - 1 && after.parent.cityIds.length === pre.parent.cityIds.length - 1 && !after.parent.cityIds.includes(pre.targetCityId), `반란 후 원 소속 상태 이상(도시 1개 상실·생존 유지): ${JSON.stringify(after.parent)}`);
      // 새 정책(점진적 분열): 봉기는 정확히 1개 도시만 이탈시키고, 나머지 도시는 부모에게 남으며, 부모는 붕괴하지 않는다.
      assert(after.newCiv.cityIds.length === 1 && after.newCiv.cityIds[0] === pre.city.id, `봉기 새 나라가 정확히 1개 도시가 아님: ${JSON.stringify(after.newCiv.cityIds)} vs target ${pre.city.id}`);
      const remainingOld = pre.parent.cityIds.filter((id) => id !== pre.city.id);
      assert(remainingOld.length === after.parent.cityIds.length && remainingOld.every((id) => after.parent.cityIds.includes(id)), `부모가 남은 도시를 유지하지 못함: before=${JSON.stringify(pre.parent.cityIds)} after=${JSON.stringify(after.parent.cityIds)}`);
      assert(!after.collapseAtYear.includes(after.parent.id) && !after.collapseAtYear.includes(after.newCiv.id), `단일 도시 이탈과 같은 해에 collapse 이벤트 발생: ${JSON.stringify(after.collapseAtYear)}`);
      assert(after.newCiv.predecessorId === null, `돌아선 봉기 새 나라에 predecessorId가 설정됨: ${after.newCiv.predecessorId}`);
      assert(after.rebellions === pre.rebellions + 1, `agentStats.rebellions 증가 없음: ${pre.rebellions} → ${after.rebellions}`);
      // 선택 중이던 반란 코호트가 해산 → 인스펙터 '해산' 안내
      const mis = await inspectorState(page);
      assert(mis.dataState === 'missing' && mis.missingHidden === false && mis.name === '관찰 대상이 해산되었습니다' && mis.missingTitle.includes('사람들이 흩어졌습니다'), `반란 코호트 해산 후 인스펙터 이상: ${JSON.stringify({ state: mis.dataState, name: mis.name, mt: mis.missingTitle })}`);
      out.revolt = { year: after.year, event: after.event.title, eventText: after.event.text, newCiv: after.newCiv, city: { name: after.target.name, from: after.parent.name, to: after.newCiv.name, unrestAfter: after.target.unrest, reasons: after.target.unrestReasons }, parent: { name: after.parent.name, alive: after.parent.alive, cityCountBefore: pre.parent.cityCount, cityCountAfter: after.parent.cityCount, stabilityBefore: +pre.parent.stability.toFixed(1), stabilityAfter: +after.parent.stability.toFixed(1) }, rebellions: after.rebellions, parentCollapseSameYear: after.collapseAtYear.includes(after.parent.id) };
      // ── D. 연대기 '봉기' 이벤트 클릭(실제 DOM) → 포커스/선택, 새 문명 카드 확인 ──
      await syncUiAfterTick(page, after.year + 1); await page.waitForTimeout(430);
      const evDom = await page.evaluate((evId) => { const el = document.querySelector(`#chronicle-list .chron-btn[data-event-id="${evId}"]`); return el ? { inDom: true, text: el.innerText.replace(/\n+/g, ' | ') } : { inDom: false }; }, after.event.id);
      assert(evDom.inDom && evDom.text.includes('봉기') && evDom.text.includes(pre.rebel.leaderName) && evDom.text.includes(after.newCiv.name), `연대기에 봉기 이벤트 없음: ${JSON.stringify(evDom)}`);
      const btnEv = page.locator(`#chronicle-list .chron-btn[data-event-id="${after.event.id}"]`);
      await btnEv.scrollIntoViewIfNeeded(); await btnEv.click(); await page.waitForTimeout(950);
      const chronState = await page.evaluate(() => { const wf = window.__worldflow; return { sel: wf.state.selectedCivId, entity: wf.state.selectedEntity, title: document.getElementById('overview-title').textContent, name: document.querySelector('#civ-view .civ-name')?.textContent || '', active: document.querySelector('#chronicle-list .chron-item.is-active')?.dataset.eventId || '', z: wf.state.renderer.cam.zoom, fit: wf.state.renderer.fitZoom }; });
      assert(chronState.sel === after.parent.id && chronState.title === '문명 관찰' && chronState.active === String(after.event.id) && Math.abs(chronState.z / chronState.fit - 1.55) < 0.05, `봉기 연대기 클릭 결과 이상: ${JSON.stringify(chronState)}`);
      // 새 문명 영토 타일 실제 클릭 → 새 문명 카드
      const newPt = await findTilePoint(page, 'civ', { civId: after.newCiv.id });
      assert(newPt, '새 문명 영토 타일을 찾지 못함');
      await page.mouse.click(newPt.cx, newPt.cy); await page.waitForTimeout(480);
      const newCard = await page.evaluate(() => { const wf = window.__worldflow; return { sel: wf.state.selectedCivId, title: document.getElementById('overview-title').textContent, name: document.querySelector('#civ-view .civ-name')?.textContent || '', status: document.querySelector('#civ-view .civ-status-badge')?.textContent || '', life: document.querySelector('#civ-view [data-f="life"]')?.textContent || '', lineageHidden: document.querySelector('#civ-view [data-f="lineageBadge"]')?.hidden ?? null }; });
      assert(newCard.sel === after.newCiv.id && newCard.title === '문명 관찰' && newCard.name === after.newCiv.name && newCard.status === '생존', `새 문명 카드 열기 실패: ${JSON.stringify(newCard)}`);
      await page.mouse.move(720, 24); await page.waitForTimeout(140);
      await shot(page, '50b-desktop-live-rebellion-civ.png');
      out.newCivCard = { name: newCard.name, status: newCard.status, life: newCard.life, tile: [newPt.x, newPt.y], viaChronicle: evDom.text.slice(0, 80) };
      assertClean(qa, 'REBEL-01');
      metrics.liveActors = { ...(metrics.liveActors || {}), rebel01: out };
      return out;
    } finally { await s.close(); }
  });

  await test('INSPECTOR-01', '관찰 인스펙터 반응형/접근성 — 1440×900·1280×720·1024×768·390×844·844×390에서 건물/군단/전투/반란/사라짐 넘침·가림 없음, 버튼 실제 클릭/터치 가능·접근 이름·포커스 링/Enter, 중복 id 0', async () => {
    const ag = snapshotAnalysis.agent;
    // 새 밸런스에서는 건물(100+) / 포위 군단·전투(첫 공성 310) / 반란(첫 반란 315→봉기 317)이 동시에 존재하지 않으므로
    // 각 상태가 실제로 존재하는 연도로 순차 진행하며 검증한다(군단/전투 → 반란 → 사라짐).
    const siegeYear = ag.firstSiege.year;
    const rebelYear = ag.firstRebel.year;
    const missingTicks = Math.max(1, (ag.firstRebelEvent?.year ?? ag.firstRebel.year + 1) - ag.firstRebel.year);
    const viewports = [
      { name: '1440', width: 1440, height: 900, mobile: false, dpr: 1 },
      { name: '1280', width: 1280, height: 720, mobile: false, dpr: 1 },
      { name: '1024', width: 1024, height: 768, mobile: false, dpr: 1 },
      { name: '390', width: 390, height: 844, mobile: true, dpr: 2 },
      { name: '844L', width: 844, height: 390, mobile: true, dpr: 2 },
    ];
    const out = {};
    for (const vp of viewports) {
      const s = await openPage({ width: vp.width, height: vp.height, mobile: vp.mobile, dpr: vp.dpr, pause: true, waitMs: 450 });
      try {
        const { page, qa } = s;
        const setup = await page.evaluate(() => {
          const sim = window.__worldflow.sim;
          const bld = sim.buildings.find((b) => b.status === 'active' && sim.getCiv(b.civId)?.alive) || sim.buildings.find((b) => b.status === 'active');
          return { year: sim.year, buildingId: bld?.id ?? null };
        });
        assert(setup.buildingId != null, `INSPECTOR-01 ${vp.name} 셋업(활성 건물) 상태 이상: ${JSON.stringify(setup)}`);
        const openPanel = async () => {
          if (!vp.mobile) return;
          const tabNow = await page.evaluate(() => document.body.dataset.mobileTab);
          if (tabNow !== 'overview') {
            const b = await page.locator('.mtab[data-tab="overview"]').first().boundingBox();
            await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
            await page.waitForTimeout(380);
          }
          const tab = await page.evaluate(() => document.body.dataset.mobileTab);
          assert(tab === 'overview', `모바일 총람 시트 열기 실패: ${tab}`);
        };
        const closePanelToMap = async () => {
          if (!vp.mobile) return;
          const tabNow = await page.evaluate(() => document.body.dataset.mobileTab);
          if (tabNow !== 'map') {
            const b = await page.locator('.mtab[data-tab="map"]').first().boundingBox();
            await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
            await page.waitForTimeout(320);
          }
        };
        const rec = { states: {}, touch: [] };
        const checkState = async (stateName, kind, id, opts = {}) => {
          await openPanel();
          await page.waitForTimeout(180);
          const ins = await inspectorState(page);
          const expState = opts.missing ? 'missing' : 'live';
          assert(ins.hidden === false && ins.panelVisible, `${vp.name}/${stateName}: 인스펙터/패널 비가시 hidden=${ins.hidden}, panelVisible=${ins.panelVisible}`);
          assert(ins.dataState === expState && ins.panelTitle === '관찰 대상', `${vp.name}/${stateName}: state/title 이상 ${ins.dataState}/${ins.panelTitle}`);
          assert(ins.overviewHidden === true && ins.civHidden === true && ins.viewHidden === false, `${vp.name}/${stateName}: 뷰 전환 이상`);
          if (!opts.missing) {
            assert(ins.kind === kind && String(ins.id) === String(id), `${vp.name}/${stateName}: 종류/id 불일치 ${ins.kind}#${ins.id}`);
            assert(ins.name.length > 0 && ins.status.length > 0 && ins.rows.length > 0, `${vp.name}/${stateName}: 제목/상태/행 비어 있음`);
          } else {
            assert(ins.missingHidden === false && ins.name.length > 0 && ins.missingTitle.length > 0, `${vp.name}/${stateName}: 사라짐 안내 누락`);
          }
          const layout = await page.evaluate(() => {
            const panel = document.getElementById('overview-panel'); const view = document.getElementById('entity-view'); const scroll = document.getElementById('panel-scroll');
            const pr = panel.getBoundingClientRect(); const bad = [];
            view.querySelectorAll('.ent-title,.ent-subtitle,.ent-status-badge,.ent-row,.ent-note,.ent-kind-badge,.ent-progress-block,.ent-missing-card,.ent-actions .btn').forEach((el) => {
              const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
              if ((r.width === 0 && r.height === 0) || cs.display === 'none' || cs.visibility === 'hidden') return;
              if (r.left < pr.left - 1.5 || r.right > pr.right + 1.5) bad.push({ el: String(el.className).slice(0, 40), l: +r.left.toFixed(1), r: +r.right.toFixed(1), pl: +pr.left.toFixed(1), pr: +pr.right.toFixed(1) });
              if (el.scrollWidth > el.clientWidth + 2 && cs.overflowX !== 'hidden') bad.push({ el: String(el.className).slice(0, 40), sw: el.scrollWidth, cw: el.clientWidth });
            });
            return { bad: bad.slice(0, 6), viewOverflowX: view.scrollWidth > view.clientWidth + 1, panelOverflowX: panel.scrollWidth > panel.clientWidth + 1, docSW: document.documentElement.scrollWidth, iw: innerWidth, panelRect: { l: +pr.left.toFixed(1), t: +pr.top.toFixed(1), r: +pr.right.toFixed(1), b: +pr.bottom.toFixed(1) } };
          });
          assert(layout.bad.length === 0 && layout.viewOverflowX === false && layout.panelOverflowX === false && layout.docSW <= vp.width + 1, `${vp.name}/${stateName}: 넘침/이탈 ${JSON.stringify(layout)}`);
          const checks = [['focus', !opts.missing], ['civ', !opts.missing || opts.civOnMissing !== false], ['overview', true]];
          for (const [action, visibleExp] of checks) {
            const b = ins.buttons[action];
            assert(b, `${vp.name}/${stateName}: ${action} 버튼 없음`);
            if (visibleExp) {
              assert(b.hidden === false && b.disabled === false, `${vp.name}/${stateName}: ${action} 버튼 숨김/비활성 ${JSON.stringify(b)}`);
              const name = (b.aria || b.text || '').trim();
              assert(name.length > 0, `${vp.name}/${stateName}: ${action} 버튼 접근 이름 없음`);
              assert(b.hitOk, `${vp.name}/${stateName}: ${action} 버튼이 다른 요소에 가려짐 hit=${b.hitTag} rect=${JSON.stringify(b.rect)}`);
              assert(b.rect.left >= layout.panelRect.l - 1.5 && b.rect.right <= layout.panelRect.r + 1.5 && b.rect.top >= layout.panelRect.t - 1.5 && b.rect.bottom <= layout.panelRect.b + 1.5 && b.rect.bottom <= vp.height + 0.5 && b.rect.top >= -0.5, `${vp.name}/${stateName}: ${action} 버튼 패널/뷰포트 이탈 rect=${JSON.stringify(b.rect)} panel=${JSON.stringify(layout.panelRect)}`);
              assert(b.rect.width >= 28 && b.rect.height >= 34, `${vp.name}/${stateName}: ${action} 버튼 크기 과소 ${b.rect.width}x${b.rect.height}`);
              rec.touch.push(`${stateName}:${action}:${Math.round(b.rect.width)}x${Math.round(b.rect.height)}`);
            } else {
              assert(b.hidden === true || b.disabled === true, `${vp.name}/${stateName}: 사라짐 상태에서 ${action} 버튼이 활성`);
            }
          }
          const closeAria = await page.evaluate(() => document.querySelector('#entity-view .ent-deselect')?.getAttribute('aria-label') || '');
          assert(closeAria.length > 0, `${vp.name}/${stateName}: 닫기 버튼 aria-label 없음`);
          const dups = await duplicateIds(page);
          assert(dups.length === 0, `${vp.name}/${stateName}: 중복 id ${JSON.stringify(dups)}`);
          rec.states[stateName] = { name: ins.name, status: ins.status, dataState: ins.dataState, scrollH: ins.scrollHeight, clientH: ins.clientHeight, panel: layout.panelRect };
          return ins;
        };
        const select = async (kind, id) => { await page.evaluate(({ kind, id }) => window.__worldflow.selectEntity({ kind, id }), { kind, id }); await page.waitForTimeout(360); };
        // 1) 건물
        await closePanelToMap();
        await select('building', setup.buildingId);
        await checkState('building', 'building', setup.buildingId);
        if (vp.mobile) {
          const fb = (await inspectorState(page)).buttons.focus;
          await page.touchscreen.tap(fb.cx, fb.cy); await page.waitForTimeout(850);
          await page.waitForFunction(() => !window.__worldflow.state.renderer.tween, null, { timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(260);
          const afterCam = await currentCam(page); const det = await readDetailState(page);
          const tabAfter = await page.evaluate(() => document.body.dataset.mobileTab);
          const bld = await page.evaluate((id) => { const b = window.__worldflow.sim.getBuilding(id); return b ? { x: b.x, y: b.y } : null; }, setup.buildingId);
          assert(tabAfter === 'map' && det.detailLevel >= 1 && Math.hypot(afterCam.x - (bld.x + 0.5), afterCam.y - (bld.y + 0.5)) <= 1.5, `${vp.name}: 모바일 위치로 이동 후 상태 이상 tab=${tabAfter} level=${det.detailLevel} cam=${JSON.stringify(afterCam)} b=${JSON.stringify(bld)}`);
        }
        // 2) '이 문명 관찰' 실제 클릭/탭
        {
          await openPanel(); await page.waitForTimeout(140);
          const cb = (await inspectorState(page)).buttons.civ;
          if (vp.mobile) await page.touchscreen.tap(cb.cx, cb.cy); else await page.mouse.click(cb.cx, cb.cy);
          await page.waitForTimeout(460);
          const civState = await page.evaluate(() => { const st = window.__worldflow.state; return { sel: st.selectedCivId, ent: st.selectedEntity, ren: st.renderer.selectedEntity, title: document.getElementById('overview-title').textContent, civHidden: document.getElementById('civ-view').hidden, entHidden: document.getElementById('entity-view').hidden, tab: document.body.dataset.mobileTab, name: document.querySelector('#civ-view .civ-name')?.textContent || '' }; });
          assert(civState.sel != null && civState.ent === null && civState.ren === null && civState.title === '문명 관찰' && civState.civHidden === false && civState.entHidden === true, `${vp.name}: 이 문명 관찰 버튼 결과 이상: ${JSON.stringify(civState)}`);
          if (vp.mobile) assert(civState.tab === 'overview', `${vp.name}: 모바일 이 문명 관찰 후 시트가 닫힘: ${civState.tab}`);
          rec.civButton = { name: civState.name, tab: civState.tab };
        }
        await closePanelToMap();
        await syncUiAfterTick(page, siegeYear); await page.waitForTimeout(420);
        const siegeSetup = await page.evaluate(({ armyId, battleId }) => { const sim = window.__worldflow.sim; return { year: sim.year, army: !!sim.getArmy(armyId), battle: !!sim.getBattle(battleId) }; }, { armyId: ag.firstArmy.id, battleId: ag.firstSiege.battleId });
        assert(siegeSetup.army && siegeSetup.battle, `${vp.name} 셋업(포위 군단/전투) 상태 이상: ${JSON.stringify(siegeSetup)}`);
        // 3) 군단
        await select('army', ag.firstArmy.id);
        await checkState('army', 'army', ag.firstArmy.id);
        if (vp.name === '1440') {
          const focusBtn = page.locator('#entity-view .ent-actions [data-e-action="focus"]');
          await focusBtn.focus();
          await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
          const kb = await page.evaluate(() => { const el = document.activeElement; const cs = el ? getComputedStyle(el) : null; return { isFocusBtn: el?.dataset?.eAction === 'focus' && !!el?.closest('#entity-view'), outlineStyle: cs?.outlineStyle, outlineWidth: cs?.outlineWidth, outlineColor: cs?.outlineColor, tabIndex: el?.tabIndex }; });
          assert(kb.isFocusBtn && kb.outlineStyle !== 'none' && parseFloat(kb.outlineWidth) >= 1.5, `1440 키보드 포커스 링 이상: ${JSON.stringify(kb)}`);
          await page.evaluate(() => window.__worldflow.state.renderer.focusOn(4, 4, 1.0));
          await page.waitForFunction(() => !window.__worldflow.state.renderer.tween, null, { timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(250);
          await focusBtn.focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
          await page.keyboard.press('Enter'); await page.waitForTimeout(850);
          const camKb = await currentCam(page);
          const armyNow = await page.evaluate((id) => { const a = window.__worldflow.sim.getArmy(id); return a ? { x: a.x, y: a.y } : null; }, ag.firstArmy.id);
          assert(armyNow && Math.hypot(camKb.x - (armyNow.x + 0.5), camKb.y - (armyNow.y + 0.5)) <= 1.5, `Enter 위치로 이동 실패: cam=${JSON.stringify(camKb)} army=${JSON.stringify(armyNow)}`);
          const ovBtn = page.locator('#entity-view .ent-actions [data-e-action="overview"]');
          await ovBtn.focus(); await page.keyboard.press('Enter'); await page.waitForTimeout(420);
          const kbOv = await page.evaluate(() => { const st = window.__worldflow.state; return { e: st.selectedEntity, title: document.getElementById('overview-title').textContent, ovHidden: document.getElementById('overview-view').hidden }; });
          assert(kbOv.e === null && kbOv.title === '세계 총람' && kbOv.ovHidden === false, `키보드 Enter 총람으로 실패: ${JSON.stringify(kbOv)}`);
          rec.keyboard = { focusRing: `${kb.outlineStyle} ${kb.outlineWidth}`, tabIndex: kb.tabIndex, camAfterEnter: { x: +camKb.x.toFixed(1), y: +camKb.y.toFixed(1) }, overviewEnter: true };
        }
        // 4) 전투
        await select('battle', ag.firstSiege.battleId);
        await checkState('battle', 'battle', ag.firstSiege.battleId);
        // 5) 반란 민병대
        await syncUiAfterTick(page, rebelYear); await page.waitForTimeout(420);
        const rebelSetup = await page.evaluate((rebelId) => { const sim = window.__worldflow.sim; return { year: sim.year, rebel: !!sim.getCohort(rebelId) }; }, ag.firstRebel.id);
        assert(rebelSetup.rebel, `${vp.name} 셋업(반란 코호트) 상태 이상: ${JSON.stringify(rebelSetup)}`);
        await select('cohort', ag.firstRebel.id);
        await checkState('rebel', 'cohort', ag.firstRebel.id);
        // 6) 사라짐: 선택 유지한 채 반란 도착/봉기까지 틱(코호트 해산)
        await closePanelToMap();
        await tickSim(page, missingTicks, { waitMs: 500 });
        await checkState('missing', 'cohort', ag.firstRebel.id, { missing: true });
        // 7) '총람으로' 실제 클릭/탭
        {
          const insNow = await inspectorState(page);
          const ob = insNow.buttons.overview;
          if (vp.mobile) await page.touchscreen.tap(ob.cx, ob.cy); else await page.mouse.click(ob.cx, ob.cy);
          await page.waitForTimeout(440);
          const ovState = await page.evaluate(() => { const st = window.__worldflow.state; return { e: st.selectedEntity, c: st.selectedCivId, title: document.getElementById('overview-title').textContent, ovHidden: document.getElementById('overview-view').hidden, entHidden: document.getElementById('entity-view').hidden, tab: document.body.dataset.mobileTab }; });
          assert(ovState.e === null && ovState.c === null && ovState.title === '세계 총람' && ovState.ovHidden === false && ovState.entHidden === true, `${vp.name}: 총람으로 버튼 결과 이상: ${JSON.stringify(ovState)}`);
          rec.overviewButton = { tab: ovState.tab };
        }
        assertClean(qa, `INSPECTOR-01 ${vp.name}`);
        out[vp.name] = rec;
      } finally { await s.close(); }
    }
    metrics.inspector = out;
    return out;
  });

  await test('INSPECTOR-02', '모바일 엔티티 탭 흐름(390×844·844×390) — 지도에서 실제 터치로 엔티티 선택→총람 시트 인스펙터 표시→"이 문명 관찰"/"총람으로" 터치 동작·터치 타깃·중복 id 0·스크린샷', async () => {
    const ag = snapshotAnalysis.agent;
    const setupYear = ag.firstSiege.year + 1; // 첫 공성 다음 해: 공성 중 군단·전투·건물이 실제로 공존
    const out = {};
    for (const vp of [{ name: '390', width: 390, height: 844, shot: '53-mobile-live-inspector.png' }, { name: '844L', width: 844, height: 390, shot: '53b-landscape-live-inspector.png' }]) {
      const s = await openPage({ width: vp.width, height: vp.height, mobile: true, dpr: 2, pause: true, waitMs: 480 });
      try {
        const { page, qa } = s;
        await syncUiAfterTick(page, setupYear); await page.waitForTimeout(420);
        const city = await page.evaluate((cityId) => { const sim = window.__worldflow.sim; const r = window.__worldflow.state.renderer; const c = sim.getCity(cityId); return c ? { id: c.id, x: c.x + 0.5, y: c.y + 0.5, name: c.name, needRel: Math.min(8.5, Math.max(5.2, (r.getDetailInfo().buildingThreshold * 1.18) / r.fitZoom + 0.25)) } : null; }, ag.firstSiege.cityId);
        assert(city, '공성 도시 없음');
        const dFocus = await focusWorldPoint(page, city.x, city.y, city.needRel, 1050);
        assert(dFocus.detailLevel >= 1, `${vp.name}: 모바일 고배율 진입 실패 level=${dFocus.detailLevel}, rel=${city.needRel}`);
        // 지도에서 실제 터치로 엔티티 선택(군단 우선)
        let ents = await visibleEntities(page);
        let pick = pickEntity(ents, 'army', ag.firstArmy.id);
        if (!pick || !pick.onCanvas) {
          // 다른 보이는 엔티티(코호트/건물/도로)로 대체
          const alt = ents.find((e) => e.onCanvas && ['cohort', 'building', 'road'].includes(e.kind));
          if (alt) pick = alt;
        }
        assert(pick && pick.onCanvas, `${vp.name}: 모바일에서 탭할 엔티티 없음/가려짐 ents=${JSON.stringify(ents.map((e) => `${e.kind}:${e.id}`))}`);
        const tapResult = await page.evaluate(() => document.elementFromPoint(0, 0) && document.body.dataset.mobileTab);
        assert(tapResult === 'map', `${vp.name}: 시작 시트 상태 map 아님: ${tapResult}`);
        await page.touchscreen.tap(pick.pageX, pick.pageY); await page.waitForTimeout(500);
        const sel1 = await page.evaluate(() => { const st = window.__worldflow.state; const v = document.getElementById('entity-view'); return { e: st.selectedEntity ? { kind: st.selectedEntity.kind, id: st.selectedEntity.id } : null, ren: st.renderer.selectedEntity ? { kind: st.renderer.selectedEntity.kind, id: st.renderer.selectedEntity.id } : null, c: st.selectedCivId, dataState: v?.dataset.state || '', title: document.getElementById('overview-title').textContent, bodyTab: document.body.dataset.mobileTab, panelVis: getComputedStyle(document.getElementById('overview-panel')).visibility }; });
        assert(sel1.e && sel1.e.kind === pick.kind && Number(sel1.e.id) === Number(pick.id) && sel1.ren && sel1.ren.kind === pick.kind && sel1.c === null && sel1.bodyTab === 'map', `${vp.name}: 지도 엔티티 탭 선택 실패: ${JSON.stringify(sel1)}`);
        assert(sel1.panelVis === 'hidden', `${vp.name}: 탭 선택만으로 모바일 시트가 자동으로 열림(기존 지도 탭 흐름과 다름): ${sel1.panelVis}`);
        // 총람 탭 터치 → 시트에 인스펙터 표시
        const tapSel = async (sel) => { const b = await page.locator(sel).first().boundingBox(); if (!b) throw new Error(`tap target not found: ${sel}`); await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); };
        await tapSel('.mtab[data-tab="overview"]'); await page.waitForTimeout(480);
        let ins = await inspectorState(page);
        assert(ins.panelVisible && ins.hidden === false && ins.dataState === 'live' && ins.panelTitle === '관찰 대상' && ins.bodyTab === 'overview' && ins.kind === pick.kind && String(ins.id) === String(pick.id), `${vp.name}: 모바일 시트 인스펙터 표시 이상: ${JSON.stringify({ panelVisible: ins.panelVisible, hidden: ins.hidden, state: ins.dataState, kind: ins.kind, id: ins.id, pick: `${pick.kind}#${pick.id}`, tab: ins.bodyTab })}`);
        assert(ins.panelOverflowX === false && ins.viewOverflowX === false && ins.doc.sw <= vp.width + 1, `${vp.name}: 모바일 인스펙터 가로 넘침 doc=${JSON.stringify(ins.doc)}`);
        await page.mouse.move(2, 2); await page.waitForTimeout(120);
        await shot(page, vp.shot);
        out[vp.name] = { tapped: `${pick.kind}#${pick.id}`, title: ins.name, status: ins.status, kindLabel: ins.kindLabel, sheet: { tab: ins.bodyTab, panel: ins.panelRect }, buttons: {} };
        // "이 문명 관찰" 터치 확인 전에 civ 버튼 상태
        const cb = ins.buttons.civ;
        assert(cb.hidden === false && cb.disabled === false && cb.hitOk && cb.rect.height >= 34, `${vp.name}: 모바일 이 문명 관찰 버튼 이상: ${JSON.stringify(cb)}`);
        out[vp.name].buttons.civ = { size: [Math.round(cb.rect.width), Math.round(cb.rect.height)], hitOk: cb.hitOk, aria: cb.aria || cb.text };
        await page.touchscreen.tap(cb.cx, cb.cy); await page.waitForTimeout(500);
        const civ = await page.evaluate(() => { const st = window.__worldflow.state; return { sel: st.selectedCivId, e: st.selectedEntity, ren: st.renderer.selectedEntity, title: document.getElementById('overview-title').textContent, civHidden: document.getElementById('civ-view').hidden, entHidden: document.getElementById('entity-view').hidden, name: document.querySelector('#civ-view .civ-name')?.textContent || '', status: document.querySelector('#civ-view .civ-status-badge')?.textContent || '', tab: document.body.dataset.mobileTab }; });
        assert(civ.sel != null && civ.e === null && civ.ren === null && civ.title === '문명 관찰' && civ.civHidden === false && civ.entHidden === true && civ.tab === 'overview' && civ.name.length > 0, `${vp.name}: 모바일 이 문명 관찰 터치 결과 이상: ${JSON.stringify(civ)}`);
        out[vp.name].civCard = { name: civ.name, status: civ.status, tab: civ.tab };
        // 지도 탭으로 돌아가 다른(또는 같은) 엔티티 다시 터치 → 총람 탭 → "총람으로" 터치
        await tapSel('.mtab[data-tab="map"]'); await page.waitForTimeout(420);
        ents = await visibleEntities(page);
        let pick2 = ents.find((e) => e.onCanvas && ['building', 'cohort', 'road', 'army'].includes(e.kind) && !(e.kind === pick.kind && Number(e.id) === Number(pick.id)));
        if (!pick2) pick2 = ents.find((e) => e.onCanvas && ['building', 'cohort', 'road', 'army'].includes(e.kind));
        assert(pick2, `${vp.name}: 모바일 두 번째 탭 엔티티 없음`);
        await page.touchscreen.tap(pick2.pageX, pick2.pageY); await page.waitForTimeout(460);
        const sel2 = await page.evaluate(() => { const st = window.__worldflow.state; return st.selectedEntity ? { kind: st.selectedEntity.kind, id: st.selectedEntity.id } : null; });
        assert(sel2 && sel2.kind === pick2.kind && Number(sel2.id) === Number(pick2.id), `${vp.name}: 두 번째 엔티티 탭 선택 실패: ${JSON.stringify({ sel2, pick2: `${pick2.kind}#${pick2.id}` })}`);
        await tapSel('.mtab[data-tab="overview"]'); await page.waitForTimeout(460);
        ins = await inspectorState(page);
        assert(ins.dataState === 'live' && ins.kind === pick2.kind && String(ins.id) === String(pick2.id), `${vp.name}: 두 번째 인스펙터 표시 이상`);
        const ob = ins.buttons.overview;
        assert(ob.hidden === false && ob.disabled === false && ob.hitOk && ob.rect.height >= 34, `${vp.name}: 모바일 총람으로 버튼 이상: ${JSON.stringify(ob)}`);
        out[vp.name].buttons.overview = { size: [Math.round(ob.rect.width), Math.round(ob.rect.height)], hitOk: ob.hitOk };
        await page.touchscreen.tap(ob.cx, ob.cy); await page.waitForTimeout(480);
        const ov = await page.evaluate(() => { const st = window.__worldflow.state; return { e: st.selectedEntity, c: st.selectedCivId, title: document.getElementById('overview-title').textContent, ovHidden: document.getElementById('overview-view').hidden, entHidden: document.getElementById('entity-view').hidden, tab: document.body.dataset.mobileTab, rankRows: document.querySelectorAll('#overview-view .rank-item').length }; });
        assert(ov.e === null && ov.c === null && ov.title === '세계 총람' && ov.ovHidden === false && ov.entHidden === true && ov.tab === 'overview' && ov.rankRows > 0, `${vp.name}: 모바일 총람으로 터치 결과 이상: ${JSON.stringify(ov)}`);
        out[vp.name].overviewReturn = { tab: ov.tab, rankRows: ov.rankRows };
        const dups = await duplicateIds(page);
        assert(dups.length === 0, `${vp.name}: 중복 id ${JSON.stringify(dups)}`);
        assertClean(qa, `INSPECTOR-02 ${vp.name}`);
      } finally { await s.close(); }
    }
    metrics.inspectorMobile = out;
    return out;
  });

  await test('PERF-NEW-01', '실제 행위자 성능 — 1,301년 밀집 도시 고배율(건물·도로·코호트 다수)과 다수 군단·전투 동시 장면의 rAF FPS·힙/DOM, 8× 실시간 5초(행위자 렌더 포함) 안정·콘솔 오류 0', async () => {
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa, context } = s;
      const out = {};
      const base = await getHeapAndDom(context, page);
      // A) 다수 군단/전투가 동시에 진행되는 장면 — 동적 분석(multiSiegeScene)으로 찾은 연도 (개요 + 고배율)
      const scene = snapshotAnalysis?.multiSiegeScene;
      assert(scene && scene.year != null && scene.cityId != null, `스냅샷 분석에서 다수 군단/전투 장면을 찾지 못함: ${JSON.stringify(scene)}`);
      await syncUiAfterTick(page, scene.year); await page.waitForTimeout(520);
      const warScene = await page.evaluate(({ cityId }) => {
        const sim = window.__worldflow.sim;
        const city = sim.getCity(cityId) || (sim.battles[0] ? sim.getCity(sim.battles[0].cityId) : null); const r = window.__worldflow.state.renderer;
        return { year: sim.year, armies: sim.armies.map((a) => `${a.name}:${a.state}`), battles: sim.battles.map((b) => `${b.id}@${sim.getCity(b.cityId)?.name}:${b.progress.toFixed(2)}`), target: city ? { x: city.x + 0.5, y: city.y + 0.5, name: city.name, rel: Math.max(4.6, (r.getDetailInfo().buildingThreshold * 1.2) / r.fitZoom + 0.2) } : null };
      }, { cityId: scene.cityId });
      assert(warScene.armies.length >= 2 && warScene.battles.length >= 2 && warScene.target, `다수 군단/전투 장면 재현 실패(분석 ${scene.year}년): ${JSON.stringify(warScene)}`);
      const fpsOverview = await sampleRaf(page, 1500);
      await focusWorldPoint(page, warScene.target.x, warScene.target.y, Math.min(8.5, warScene.target.rel), 1000);
      const stB = await readDetailState(page);
      const fpsWar = await sampleRaf(page, 2000);
      const afterB = await getHeapAndDom(context, page);
      assert(stB.detailLevel >= 1 && stB.info.armies >= 1 && stB.info.battles >= 1, `전투 장면 고배율 렌더 이상: level=${stB.detailLevel}, info=${JSON.stringify(stB.info)}`);
      assert(fpsOverview.fps >= 8 && fpsWar.fps >= 8 && fpsOverview.max < 700 && fpsWar.max < 700, `군단/전투 장면 FPS 이상: overview=${JSON.stringify(fpsOverview)}, war=${JSON.stringify(fpsWar)}`);
      out.multiSiege = { year: warScene.year, armies: warScene.armies, battles: warScene.battles, city: warScene.target.name, detail: { level: stB.detailLevel, px: +stB.pxPerTile.toFixed(2), armies: stB.info.armies, battles: stB.info.battles, realBuildings: stB.info.realBuildings, people: stB.info.people }, fpsOverview, fpsWar, heapUsedMB: afterB.heapUsedMB };
      // C) 8× 실시간 5초(전투 장면 고배율 유지) — FPS·연도 진행·힙/DOM 안정
      await page.click('.speed-btn[data-speed="8"]'); await page.waitForTimeout(120);
      const y0 = await page.evaluate(() => window.__worldflow.sim.year);
      await page.evaluate(() => { window.__qaPerfFrames = []; window.__qaPerfOn = true; let last = performance.now(); const loop = (now) => { window.__qaPerfFrames.push(now - last); last = now; if (window.__qaPerfOn) requestAnimationFrame(loop); }; requestAnimationFrame(loop); });
      await page.click('#btn-play'); await page.waitForTimeout(5200);
      const liveFps = await page.evaluate(() => { window.__qaPerfOn = false; const f = (window.__qaPerfFrames || []).slice(2).sort((a, b) => a - b); const sum = f.reduce((a, b) => a + b, 0); return { frames: f.length, fps: +(1000 / (sum / f.length)).toFixed(1), p95: +f[Math.floor(f.length * 0.95)].toFixed(1), max: +f[f.length - 1].toFixed(1), year: window.__worldflow.sim.year, playing: window.__worldflow.state.playing, speed: window.__worldflow.state.speed, armies: window.__worldflow.sim.armies.length, buildings: window.__worldflow.sim.buildings.length, cohorts: window.__worldflow.sim.cohorts.length, stats: { ...window.__worldflow.sim.agentStats } }; });
      await pauseViaUI(page); await page.waitForTimeout(260);
      const afterC = await getHeapAndDom(context, page);
      // 헤드리스 소프트웨어 래스터(--disable-gpu)에서 8× 실시간 틱+DOM 갱신 중 rAF는 환경 부하에 따라 7~9fps 대역으로
      // 흔들린다. 같은 호스트에서 HEAD(v2.2) 코드도 동일 장면 7.7~8.5fps로 측정되어(신규 정책 회귀 아님, B6-08 계열)
      // 실시간 정지/폭주 없음(max<900ms)·연도 진행·힙/DOM 안정과 함께 하한을 7fps로 둔다. 일시정지/전투/1,301년 밀집은 8fps 이상 유지.
      assert(liveFps.frames > 15 && liveFps.fps >= 7 && liveFps.max < 900, `8× 실시간 5초 FPS 이상: ${JSON.stringify(liveFps)}`);
      assert(liveFps.year > y0 + 20, `8× 실시간 5초 연도 진행 부족: ${y0} → ${liveFps.year}`);
      assert(liveFps.playing === true && liveFps.speed === 8, `8× 실시간 재생 상태 이상: playing=${liveFps.playing}, speed=${liveFps.speed}`);
      const liveDom = await page.evaluate(() => ({ chronItems: document.querySelectorAll('#chronicle-list .chron-item').length, chronMax: 140 }));
      assert(afterC.heapUsedMB < 130 && afterC.heapUsedMB - afterB.heapUsedMB < 25, `8× 실시간 5초 힙 급증: ${afterB.heapUsedMB} → ${afterC.heapUsedMB}MB`);
      // 실시간 8× 동안 새 사건이 연대기 DOM에 추가된다(상한 MAX_CHRONICLE_DOM=140). 상한 내에서만 증가해야 하며, 이후 재구축 시 다시 줄어야 한다.
      assert(liveDom.chronItems <= liveDom.chronMax, `실시간 연대기 DOM 상한 초과: ${liveDom.chronItems} > ${liveDom.chronMax}`);
      assert(afterC.domNodes < 9500, `8× 실시간 5초 DOM 과다: ${afterB.domNodes} → ${afterC.domNodes}`);
      assertClean(qa, 'PERF-NEW-01');
      out.live8x = { fromYear: y0, toYear: liveFps.year, fps: { frames: liveFps.frames, fps: liveFps.fps, p95: liveFps.p95, max: liveFps.max }, heap: { before: afterB.heapUsedMB, after: afterC.heapUsedMB }, domNodes: { before: afterB.domNodes, after: afterC.domNodes, chronItems: liveDom.chronItems }, note: 'headless --disable-gpu rAF 7~9fps band; HEAD baseline 7.7~8.5fps at same host' };
      // B) 1,301년 — 건물·도로·코호트가 가장 밀집한 도시를 찾아 고배율(레벨2) 렌더 성능 측정
      await syncUiAfterTick(page, 1301); await page.waitForTimeout(900);
      const dense = await page.evaluate(() => {
        const sim = window.__worldflow.sim; const r = window.__worldflow.state.renderer;
        let best = null;
        for (const c of sim.cities) {
          if (!c || c.alive === false) continue;
          const civ = sim.getCiv(c.ownerId); if (!civ || !civ.alive) continue;
          let bld = 0, coh = 0, roads = 0;
          for (const b of sim.buildings) if (Math.hypot(b.x - (c.x + 0.5), b.y - (c.y + 0.5)) <= 9) bld += 1;
          for (const h of sim.cohorts) if (Math.hypot(h.x - (c.x + 0.5), h.y - (c.y + 0.5)) <= 9) coh += 1;
          for (const rd of sim.roads) if (Math.hypot((rd.ax + rd.bx) / 2 - (c.x + 0.5), (rd.ay + rd.by) / 2 - (c.y + 0.5)) <= 9) roads += 1;
          const score = bld + coh * 2 + roads;
          if (!best || score > best.score) best = { id: c.id, name: c.name, x: c.x + 0.5, y: c.y + 0.5, bld, coh, roads, score, needRel: Math.max(4.6, (r.getDetailInfo().peopleThreshold * 1.15) / r.fitZoom) };
        }
        return { best, totals: { buildings: sim.buildings.length, roads: sim.roads.length, cohorts: sim.cohorts.length, armies: sim.armies.length, battles: sim.battles.length } };
      });
      assert(dense.best && dense.totals.buildings > 200 && dense.totals.roads > 20 && dense.totals.cohorts > 5, `1,301년 밀집 도시/행위자 규모 이상: ${JSON.stringify(dense && { best: dense.best, totals: dense.totals })}`);
      const relA = Math.min(8.5, Math.max(5.0, dense.best.needRel));
      await focusWorldPoint(page, dense.best.x, dense.best.y, relA, 1100);
      const stA = await readDetailState(page);
      assert(stA.detailLevel === 2, `1,301년 밀집 도시 레벨2 진입 실패: level=${stA.detailLevel}, px=${stA.pxPerTile}`);
      const fpsA = await sampleRaf(page, 2500);
      const afterA = await getHeapAndDom(context, page);
      assert(stA.info.realBuildings > 0 && stA.info.roads > 0, `고배율 실제 건물/도로 렌더 0: ${JSON.stringify(stA.info)}`);
      assert(fpsA.fps >= 8 && fpsA.max < 700, `1,301년 밀집 고배율 FPS 이상: ${JSON.stringify(fpsA)}`);
      assert(afterA.heapUsedMB < 130 && afterA.heapUsedMB - base.heapUsedMB < 50, `1,301년 힙 이상: ${base.heapUsedMB}→${afterA.heapUsedMB}MB`);
      out.dense1301 = { city: dense.best.name, rel: +relA.toFixed(2), pxPerTile: +stA.pxPerTile.toFixed(2), info: { realBuildings: stA.info.realBuildings, roads: stA.info.roads, cohorts: stA.info.cohorts, buildings: stA.info.buildings, people: stA.info.people }, totals: dense.totals, fps: fpsA, heap: { base: base.heapUsedMB, after: afterA.heapUsedMB } };
      metrics.perfNew = out;
      return out;
    } finally { await s.close(); }
  });
}

/* ── 7. 세계 유형 5종 · 새 세계 다양성 · 도시 중심 영토/월경지 ─────────── */

async function testWorldAndTerritory() {
  section('7. 세계 유형 5종 · 새 세계 다양성 · 도시 중심 영토/월경지');

  await test('WORLD-03', '세계 유형 5종 로드·시각 차이 — ?seed=70417&world=<key> 5종 실제 로드, 유형 메타/총람/지형 시그니처 차이, 자동 재생·도구·문명 카드, 콘솔 0, 스크린샷 5장', async () => {
    const keys = ['classic', 'pangaea', 'archipelago', 'twin', 'fractured'];
    const shotsMap = {
      classic: '58-world-classic.png', pangaea: '59-world-pangaea.png', archipelago: '60-world-archipelago.png',
      twin: '61-world-twin.png', fractured: '62-world-fractured.png',
    };
    const out = {};
    const signatures = new Set();
    for (const key of keys) {
      const meta = snapshotAnalysis?.archetypes?.[key];
      assert(meta, `스냅샷 분석에 세계 유형 ${key} 없음`);
      const s = await openPage({ width: 1440, height: 900, query: `?seed=70417&world=${key}`, pause: false, waitMs: 650 });
      try {
        const { page, qa } = s;
        const info = await page.evaluate(() => {
          const wf = window.__worldflow; const sim = wf.sim; const world = sim.world;
          const fnv1a = (arr) => { let h = 2166136261 >>> 0; for (let i = 0; i < arr.length; i += 1) { h ^= arr[i]; h = Math.imul(h, 16777619) >>> 0; } return h.toString(16).padStart(8, '0'); };
          let land = 0; for (let i = 0; i < world.land.length; i += 1) land += world.land[i] ? 1 : 0;
          const u = new URL(location.href);
          return {
            href: location.href, urlSeed: u.searchParams.get('seed'), urlWorld: u.searchParams.get('world'), urlArchetype: u.searchParams.get('archetype'),
            seed: wf.seed, year: sim.year, playing: wf.state.playing,
            worldArchetype: wf.worldArchetype, stateWorldArchetype: wf.state.worldArchetype,
            worldObj: { archetype: world.archetype, name: world.archetypeName, desc: world.archetypeDesc },
            land, ratio: +(land / world.land.length).toFixed(4), terrainHash: fnv1a(world.terrain), landHash: fnv1a(world.land),
            overview: {
              worldType: document.querySelector('[data-ov="worldType"]')?.textContent || '',
              worldTypeTitle: document.querySelector('[data-ov="worldType"]')?.getAttribute('title') || '',
              seed: document.querySelector('[data-ov="seed"]')?.textContent || '',
              footText: document.querySelector('#overview-view .ov-foot')?.innerText.replace(/\s+/g, ' ').trim() || '',
              rankRows: document.querySelectorAll('#overview-view .rank-item').length,
            },
            tools: [...document.querySelectorAll('#tool-dock .tool-btn')].map((b) => ({ tool: b.dataset.tool, w: b.getBoundingClientRect().width, h: b.getBoundingClientRect().height })),
            activeCivs: sim.getActiveCivs().length,
            chartLabel: document.getElementById('flow-canvas').getAttribute('aria-label') || '',
            cam: { z: wf.state.renderer.cam.zoom, fit: wf.state.renderer.fitZoom, label: document.getElementById('zoom-level').textContent, x: wf.state.renderer.cam.x, y: wf.state.renderer.cam.y },
            loadingHidden: document.getElementById('map-loading').classList.contains('is-hidden'),
          };
        });
        assertEq(info.urlSeed, '70417', `${key}: URL seed`); assertEq(info.urlWorld, key, `${key}: URL world`); assertEq(info.urlArchetype, null, `${key}: archetype param 제거`);
        assertEq(info.seed, 70417, `${key}: seed`); assertEq(info.worldArchetype, key, `${key}: wf.worldArchetype`); assertEq(info.stateWorldArchetype, key, `${key}: state.worldArchetype`);
        assertEq(info.worldObj.archetype, key, `${key}: world.archetype`); assertEq(info.worldObj.name, meta.name, `${key}: world.archetypeName`); assertEq(info.worldObj.desc, meta.desc, `${key}: world.archetypeDesc`);
        assertEq(info.land, meta.land, `${key}: 육지 타일 수(스냅샷 일치)`); assertEq(info.terrainHash, meta.terrainHash, `${key}: 지형 해시(스냅샷 일치)`); assertEq(info.landHash, meta.landHash, `${key}: 육지 해시(스냅샷 일치)`);
        assert(info.ratio >= 0.38 && info.ratio <= 0.46, `${key}: 육지 비율 이탈 ${info.ratio}`);
        assertEq(info.overview.worldType, meta.name, `${key}: 총람 유형 이름`); assertEq(info.overview.worldTypeTitle, meta.desc, `${key}: 총람 유형 title`); assertEq(info.overview.seed, '70417', `${key}: 총람 시드`);
        assert(info.overview.footText.includes(`세계 유형 ${meta.name}`) && info.overview.footText.includes('시드 70417') && info.overview.footText.includes('주소를 복사하면 같은 세계를 다시 볼 수 있습니다.'), `${key}: 총람 하단 문구 이상: ${info.overview.footText}`);
        assert(info.loadingHidden && info.playing === true, `${key}: 로딩/자동 재생 상태 이상`);
        assert(info.activeCivs >= 5 && info.overview.rankRows === info.activeCivs, `${key}: 문명/총람 순위 이상 active=${info.activeCivs}, rows=${info.overview.rankRows}`);
        assertEq(info.tools.length, 5, `${key}: 도구 수`); assert(info.tools.every((t) => t.w > 10 && t.h > 10), `${key}: 도구 버튼 비가시 ${JSON.stringify(info.tools)}`);
        assert(info.chartLabel.includes('문명의 흐름'), `${key}: 차트 초기화`);
        assertClose(info.cam.z, info.cam.fit, 1e-6, `${key}: fit 100%`); assertEq(info.cam.label, '100%', `${key}: fit 라벨`);
        const sig = `${info.landHash}:${info.terrainHash}:${info.land}`;
        assert(!signatures.has(sig), `${key}: 다른 유형과 지형 시그니처 동일 ${sig}`); signatures.add(sig);
        // fit 100% 스크린샷 (문명 카드 열기 전, 자동 재생 중 세계 그대로)
        await page.mouse.move(720, 20); await page.waitForTimeout(160);
        await shot(page, shotsMap[key]);
        // 자동 재생: 0.9초 후 연도 증가
        const y0 = await page.evaluate(() => window.__worldflow.sim.year);
        await page.waitForTimeout(900);
        const y1 = await page.evaluate(() => window.__worldflow.sim.year);
        assert(y1 > y0, `${key}: 자동 재생 연도 증가 없음 ${y0}→${y1}`);
        // 문명 카드 정상: 총람 1위 실제 클릭 → 문명 관찰 카드
        const firstId = await page.locator('#overview-view .rank-btn').first().evaluate((el) => Number(el.dataset.civId));
        await page.locator('#overview-view .rank-btn').first().click(); await page.waitForTimeout(850);
        const card = await page.evaluate((id) => { const wf = window.__worldflow; const sim = wf.sim; const c = sim.getCiv(id); return { sel: wf.state.selectedCivId, title: document.getElementById('overview-title').textContent, name: document.querySelector('#civ-view .civ-name')?.textContent || '', status: document.querySelector('#civ-view .civ-status-badge')?.textContent || '', expectedName: c?.name || '' }; }, firstId);
        assert(card.sel === firstId && card.title === '문명 관찰' && card.name === card.expectedName && card.status === '생존', `${key}: 문명 카드 이상: ${JSON.stringify(card)}`);
        assertClean(qa, `WORLD-03 ${key}`);
        out[key] = { name: meta.name, desc: meta.desc, seed: info.seed, land: info.land, ratio: info.ratio, terrainHash: info.terrainHash, landHash: info.landHash, yearAdvance: y1 - y0, activeCivs: info.activeCivs, card: card.name, screenshot: shotsMap[key], fitLabel: info.cam.label };
      } finally { await s.close(); }
    }
    assertEq(signatures.size, 5, '세계 유형 5종 지형 시그니처 고유 수');
    metrics.worldTypes = out;
    return out;
  });

  await test('WORLD-04', '무작위 첫 방문·새 세계 다양성·URL 재현 — 파라미터 없음 10회+ 랜덤 시드/유형·새로고침 재현, URL 정규화(seed/archetype/world/무효 world), 새 세계 8연속(새 시드+직전과 다른 유형·로딩/선택/도구/인스펙터 초기화·자동 재생), 총람 하단 1440/1280/390 레이아웃', async () => {
    const WORLD_KEYS = ['classic', 'pangaea', 'archipelago', 'twin', 'fractured'];
    const out = { randomVisits: [], urlCases: {}, newWorldClicks: [], footLayouts: {} };
    const readWorld = (page) => page.evaluate(() => {
      const wf = window.__worldflow; const u = new URL(location.href); const world = wf.sim.world;
      const fnv1a = (arr) => { let h = 2166136261 >>> 0; for (let i = 0; i < arr.length; i += 1) { h ^= arr[i]; h = Math.imul(h, 16777619) >>> 0; } return h.toString(16).padStart(8, '0'); };
      return {
        href: location.href, urlSeed: u.searchParams.get('seed'), urlWorld: u.searchParams.get('world'), urlArchetype: u.searchParams.get('archetype'),
        seed: wf.seed, world: wf.worldArchetype, stateWorld: wf.state.worldArchetype, worldObj: world.archetype, worldName: world.archetypeName, worldDesc: world.archetypeDesc,
        terrainHash: fnv1a(world.terrain), landHash: fnv1a(world.land), year: wf.sim.year, playing: wf.state.playing,
        overviewWorldType: document.querySelector('[data-ov="worldType"]')?.textContent || '',
        overviewWorldTypeTitle: document.querySelector('[data-ov="worldType"]')?.getAttribute('title') || '',
        overviewSeed: document.querySelector('[data-ov="seed"]')?.textContent || '',
        footText: document.querySelector('#overview-view .ov-foot')?.innerText.replace(/\s+/g, ' ').trim() || '',
      };
    });
    // 1) 파라미터 없는 새 컨텍스트 반복 — 매번 다른 랜덤 시드, 유형 다양(최소 3, 5종 관찰 시 조기 종료), 새로고침 재현
    const seenTypes = new Set(); const seenSeeds = new Set();
    let visits = 0;
    while (visits < 16 && (visits < 10 || seenTypes.size < 5)) {
      visits += 1;
      const s = await openPage({ width: 1024, height: 768, query: '', pause: true, waitMs: 320 });
      try {
        const { page, qa } = s;
        const a = await readWorld(page);
        assert(Number.isInteger(a.seed) && a.seed >= 0 && a.seed < 4294967296, `방문 #${visits}: 랜덤 시드 비정수 ${a.seed}`);
        assert(WORLD_KEYS.includes(a.world) && a.world === a.worldObj && a.world === a.stateWorld, `방문 #${visits}: 유효하지 않은 유형 ${a.world}/${a.worldObj}/${a.stateWorld}`);
        assertEq(a.urlSeed, String(a.seed), `방문 #${visits}: URL seed 기록`); assertEq(a.urlWorld, a.world, `방문 #${visits}: URL world 기록`); assertEq(a.urlArchetype, null, `방문 #${visits}: archetype 제거`);
        const meta = snapshotAnalysis?.archetypes?.[a.world];
        assert(meta && a.worldName === meta.name && a.worldDesc === meta.desc, `방문 #${visits}: 유형 메타 불일치`);
        assertEq(a.overviewWorldType, a.worldName, `방문 #${visits}: 총람 유형`); assertEq(a.overviewWorldTypeTitle, a.worldDesc, `방문 #${visits}: 총람 유형 title`); assertEq(a.overviewSeed, String(a.seed), `방문 #${visits}: 총람 시드`);
        assert(a.footText.includes(`세계 유형 ${a.worldName}`) && a.footText.includes(`시드 ${a.seed}`), `방문 #${visits}: 총람 하단 문구 이상`);
        assert(!seenSeeds.has(a.seed), `방문 #${visits}: 랜덤 시드 중복 ${a.seed}`); seenSeeds.add(a.seed); seenTypes.add(a.world);
        // 새로고침 재현: 같은 시드/유형/지형 시그니처
        await page.reload({ waitUntil: 'domcontentloaded' }); await waitReady(page); await page.waitForTimeout(300);
        const b = await readWorld(page);
        assert(b.seed === a.seed && b.world === a.world && b.terrainHash === a.terrainHash && b.landHash === a.landHash, `방문 #${visits}: 새로고침 후 세계 재현 실패 ${JSON.stringify({ a: [a.seed, a.world, a.terrainHash], b: [b.seed, b.world, b.terrainHash] })}`);
        assertEq(b.urlSeed, String(a.seed), `방문 #${visits}: 새로고침 URL seed 유지`); assertEq(b.urlWorld, a.world, `방문 #${visits}: 새로고침 URL world 유지`);
        assertClean(qa, `WORLD-04 random #${visits}`);
        out.randomVisits.push({ i: visits, seed: a.seed, world: a.world, worldName: a.worldName, terrainHash: a.terrainHash, landHash: a.landHash, reloadReproduced: true });
      } finally { await s.close(); }
    }
    assert(visits >= 10, `무작위 첫 방문이 10회 미만: ${visits}`);
    assertEq(seenSeeds.size, visits, '무작위 첫 방문 시드 전부 고유');
    assert(seenTypes.size >= 3, `무작위 첫 방문 유형 다양성 부족(최소 3종): ${[...seenTypes].join(',')}`);

    // 2) URL 규칙 정규화
    const urlCases = [
      { name: 'seedOnly', query: '?seed=70417', args: { seed: 70417, world: 'classic', urlSeed: '70417', urlWorld: 'classic', hashFromMeta: true } },
      { name: 'archetypeAlias', query: '?seed=70417&archetype=twin', args: { seed: 70417, world: 'twin', urlSeed: '70417', urlWorld: 'twin', hashFromMeta: true } },
      { name: 'worldOnly', query: '?world=archipelago', args: { world: 'archipelago', urlWorld: 'archipelago' } },
      { name: 'invalidWorld', query: '?seed=70417&world=bogus', args: { seed: 70417, world: 'classic', urlSeed: '70417', urlWorld: 'classic', hashFromMeta: true } },
    ];
    for (const c of urlCases) {
      const s = await openPage({ width: 1280, height: 720, query: c.query, pause: true, waitMs: 400 });
      try {
        const { page, qa } = s;
        const a = await readWorld(page);
        assertEq(a.world, c.args.world, `${c.name}: 유효 유형`); assertEq(a.urlWorld, c.args.urlWorld, `${c.name}: URL world 정규화`); assertEq(a.urlArchetype, null, `${c.name}: archetype 제거`);
        const meta = snapshotAnalysis?.archetypes?.[c.args.world];
        assert(meta && a.worldName === meta.name && a.worldDesc === meta.desc, `${c.name}: 유형 메타 불일치`);
        assertEq(a.overviewWorldType, meta.name, `${c.name}: 총람 유형`); assertEq(a.overviewWorldTypeTitle, meta.desc, `${c.name}: 총람 유형 title`);
        if (c.args.seed != null) {
          assertEq(a.seed, c.args.seed, `${c.name}: seed`); assertEq(a.urlSeed, String(c.args.seed), `${c.name}: URL seed`); assertEq(a.overviewSeed, String(c.args.seed), `${c.name}: 총람 시드`);
        } else {
          assert(Number.isInteger(a.seed) && a.seed >= 0 && a.seed < 4294967296, `${c.name}: 랜덤 seed 비정수 ${a.seed}`);
          assertEq(a.urlSeed, String(a.seed), `${c.name}: URL seed 기록`);
        }
        if (c.args.hashFromMeta) {
          assertEq(a.terrainHash, meta.terrainHash, `${c.name}: 지형 해시(시드 70417 ${c.args.world})`);
          assertEq(a.landHash, meta.landHash, `${c.name}: 육지 해시(시드 70417 ${c.args.world})`);
        }
        assert(a.footText.includes(`세계 유형 ${meta.name}`) && a.footText.includes(`시드 ${a.seed}`), `${c.name}: 총람 하단 문구`);
        assertClean(qa, `WORLD-04 ${c.name}`);
        out.urlCases[c.name] = { query: c.query, resultUrl: a.href.replace(`http://127.0.0.1:${PORT}`, ''), seed: a.seed, world: a.world, worldName: a.worldName, terrainHash: a.terrainHash };
      } finally { await s.close(); }
    }

    // 3) 새 세계 버튼 실제 클릭 8연속 — 매번 새 시드 + 직전과 다른 유형, 상태 초기화/자동 재생/URL/총람 갱신
    {
      const s = await openPage({ width: 1440, height: 900, query: '?seed=70417&world=classic', pause: true, waitMs: 550 });
      try {
        const { page, qa } = s;
        let prev = await page.evaluate(() => ({ seed: window.__worldflow.seed, world: window.__worldflow.worldArchetype, name: window.__worldflow.sim.world.archetypeName }));
        const typesSeen = new Set([prev.world]);
        for (let i = 1; i <= 8; i += 1) {
          // 새 세계 전 상태: 문명 선택(실제 클릭) + 도구 활성(실제 클릭) + 인스펙터(보조 선택) + 연대기 필터
          await page.locator('#overview-view .rank-btn').first().click(); await page.waitForTimeout(260);
          await page.click('.tool-btn[data-tool="bless"]'); await page.waitForTimeout(120);
          await page.evaluate(() => { const wf = window.__worldflow; const sim = wf.sim; const b = sim.buildings.find((x) => x.status === 'active' && !x._isRepair); if (b) wf.selectEntity({ kind: 'building', id: b.id }); window.__prevSim = wf.sim; });
          await page.waitForTimeout(180);
          const pre = await page.evaluate(() => { const st = window.__worldflow.state; return { tool: st.activeTool, entity: st.selectedEntity, entityTitle: document.getElementById('overview-title').textContent, bannerHidden: document.getElementById('tool-banner').hidden }; });
          assert(pre.tool === 'bless' && pre.entity && pre.bannerHidden === false, `새 세계 #${i} 전 상태 준비 실패: ${JSON.stringify(pre)}`);
          await page.click('#btn-new-world');
          if (i === 1) {
            await page.waitForFunction(() => { const wf = window.__worldflow; return wf.state.busy === true && !document.getElementById('map-loading').classList.contains('is-hidden'); }, null, { timeout: 1500 });
            const during = await page.evaluate(() => ({ busy: window.__worldflow.state.busy, loadingHidden: document.getElementById('map-loading').classList.contains('is-hidden'), loadingText: document.getElementById('map-loading-text').textContent, ariaBusy: document.getElementById('btn-new-world').getAttribute('aria-busy'), btnClass: document.getElementById('btn-new-world').className }));
            assert(during.busy === true && during.loadingHidden === false && during.loadingText.includes('새로운 세계') && during.ariaBusy === 'true' && during.btnClass.includes('is-busy'), `새 세계 #${i} 로딩 상태 이상: ${JSON.stringify(during)}`);
          }
          await waitReady(page);
          const right = await page.evaluate(() => { const wf = window.__worldflow; const st = wf.state; const sim = wf.sim; const u = new URL(location.href); return {
            seed: wf.seed, world: wf.worldArchetype, worldName: sim.world.archetypeName, worldDesc: sim.world.archetypeDesc, worldObj: sim.world.archetype,
            urlSeed: u.searchParams.get('seed'), urlWorld: u.searchParams.get('world'), urlArchetype: u.searchParams.get('archetype'),
            year: sim.year, playing: st.playing, activeTool: st.activeTool, selectedCiv: st.selectedCivId, selectedEntity: st.selectedEntity, rendererEntity: st.renderer.selectedEntity,
            bannerHidden: document.getElementById('tool-banner').hidden, pressedTools: document.querySelectorAll('.tool-btn[aria-pressed="true"]').length,
            title: document.getElementById('overview-title').textContent, civHidden: document.getElementById('civ-view').hidden, entityHidden: document.getElementById('entity-view').hidden, ovHidden: document.getElementById('overview-view').hidden,
            filter: st.ui.state.filter, activeChip: document.querySelector('#chronicle-filters .chip.is-active')?.dataset.filter,
            overviewSeed: document.querySelector('[data-ov="seed"]')?.textContent || '', overviewWorldType: document.querySelector('[data-ov="worldType"]')?.textContent || '',
            overviewWorldTypeTitle: document.querySelector('[data-ov="worldType"]')?.getAttribute('title') || '',
            footText: document.querySelector('#overview-view .ov-foot')?.innerText.replace(/\s+/g, ' ').trim() || '',
            chartSimNew: st.chart.sim === sim, chartPoints: st.chart._geom?.N || 0, chartSelected: st.chart.selectedCivId,
            simChanged: sim !== window.__prevSim,
            cam: { x: st.renderer.cam.x, y: st.renderer.cam.y, z: st.renderer.cam.zoom, fit: st.renderer.fitZoom, label: document.getElementById('zoom-level').textContent },
            toasts: [...document.querySelectorAll('.toast')].map((t) => ({ kind: t.dataset.kind, text: t.innerText.replace(/\n+/g, ' | ') })),
          }; });
          assert(right.simChanged, `새 세계 #${i}: 시뮬레이션 객체 미교체`);
          assert(right.seed !== prev.seed && Number.isInteger(right.seed), `새 세계 #${i}: 시드 미변경 ${prev.seed}→${right.seed}`);
          assert(WORLD_KEYS.includes(right.world) && right.world !== prev.world, `새 세계 #${i}: 직전과 다른 유효 유형이 아님 ${prev.world}→${right.world}`);
          const meta = snapshotAnalysis?.archetypes?.[right.world];
          assert(meta && right.worldName === meta.name && right.worldDesc === meta.desc && right.worldObj === right.world, `새 세계 #${i}: 유형 메타 불일치`);
          assertEq(right.urlSeed, String(right.seed), `새 세계 #${i}: URL seed`); assertEq(right.urlWorld, right.world, `새 세계 #${i}: URL world`); assertEq(right.urlArchetype, null, `새 세계 #${i}: archetype 제거`);
          assertEq(right.overviewSeed, String(right.seed), `새 세계 #${i}: 총람 시드`); assertEq(right.overviewWorldType, right.worldName, `새 세계 #${i}: 총람 유형`); assertEq(right.overviewWorldTypeTitle, right.worldDesc, `새 세계 #${i}: 총람 유형 title`);
          assert(right.footText.includes(`세계 유형 ${right.worldName}`) && right.footText.includes(`시드 ${right.seed}`), `새 세계 #${i}: 총람 하단 문구 이상: ${right.footText}`);
          assert(right.year >= 100 && right.year <= 103, `새 세계 #${i}: 초기 연도 이상 ${right.year}`);
          assert(right.playing === true, `새 세계 #${i}: 자동 재생 아님`);
          assert(right.activeTool === null && right.selectedCiv === null && right.selectedEntity === null && right.rendererEntity === null && right.pressedTools === 0 && right.bannerHidden === true, `새 세계 #${i}: 도구/선택/인스펙터 초기화 실패: ${JSON.stringify({ tool: right.activeTool, civ: right.selectedCiv, ent: right.selectedEntity, ren: right.rendererEntity, pressed: right.pressedTools, banner: right.bannerHidden })}`);
          assert(right.title === '세계 총람' && right.civHidden === true && right.entityHidden === true && right.ovHidden === false, `새 세계 #${i}: 우측 패널 초기화 실패: ${JSON.stringify({ title: right.title, civHidden: right.civHidden, entityHidden: right.entityHidden, ovHidden: right.ovHidden })}`);
          assert(right.filter === 'all' && right.activeChip === 'all', `새 세계 #${i}: 연대기 필터 초기화 실패`);
          assert(right.chartSimNew && right.chartPoints >= 100 && right.chartSelected === null, `새 세계 #${i}: 차트 초기화 실패`);
          assert(right.toasts.some((t) => t.kind === 'info' && t.text.includes('새로운 세계') && t.text.includes(String(right.seed))), `새 세계 #${i}: 토스트 누락 ${JSON.stringify(right.toasts)}`);
          assertClose(right.cam.z, right.cam.fit, 1e-6, `새 세계 #${i}: 카메라 fit 100%`); assertEq(right.cam.label, '100%', `새 세계 #${i}: 줌 라벨`); assertClose(right.cam.x, 84, 0.01, `새 세계 #${i}: 카메라 x`); assertClose(right.cam.y, 52, 0.01, `새 세계 #${i}: 카메라 y`);
          // 자동 재생 확인(연도 증가)
          await page.waitForTimeout(520);
          const y2 = await page.evaluate(() => window.__worldflow.sim.year);
          assert(y2 > right.year, `새 세계 #${i}: 자동 재생 연도 증가 없음 ${right.year}→${y2}`);
          typesSeen.add(right.world);
          out.newWorldClicks.push({ i, seed: right.seed, world: right.world, worldName: right.worldName, year: right.year, autoYear: y2, url: `?seed=${right.urlSeed}&world=${right.urlWorld}`, toasts: right.toasts.length });
          prev = { seed: right.seed, world: right.world, name: right.worldName };
        }
        assert(typesSeen.size >= 3, `새 세계 8연속 유형 다양성 부족: ${[...typesSeen].join(',')}`);
        out.newWorldTypes = [...typesSeen];
        assertClean(qa, 'WORLD-04 newWorld x8');
      } finally { await s.close(); }
    }

    // 4) 총람 하단(.ov-foot) 1440/1280/390 레이아웃 — 넘침/잘림 없이 내부 스크롤로 도달
    for (const vp of [{ name: '1440', w: 1440, h: 900, mobile: false, dpr: 1, shot: '63-desktop-overview-foot.png' }, { name: '1280', w: 1280, h: 720, mobile: false, dpr: 1 }, { name: '390', w: 390, h: 844, mobile: true, dpr: 2, shot: '64-mobile-390-overview-foot.png' }]) {
      const s = await openPage({ width: vp.w, height: vp.h, mobile: vp.mobile, dpr: vp.dpr, query: '?seed=70417&world=twin', pause: true, waitMs: 450 });
      try {
        const { page, qa } = s;
        if (vp.mobile) {
          const b = await page.locator('.mtab[data-tab="overview"]').first().boundingBox();
          await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); await page.waitForTimeout(450);
        }
        const m = await page.evaluate(async () => {
          const scroll = document.getElementById('panel-scroll'); const view = document.getElementById('overview-view'); const foot = view.querySelector('.ov-foot');
          scroll.scrollTop = scroll.scrollHeight;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          scroll.scrollTop = scroll.scrollHeight;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const sr = scroll.getBoundingClientRect(); const fr = foot.getBoundingClientRect(); const vr = view.getBoundingClientRect();
          return {
            tab: document.body.dataset.mobileTab,
            footHidden: foot.hidden || getComputedStyle(foot).visibility === 'hidden' || foot.getBoundingClientRect().width <= 0,
            footText: foot.innerText.replace(/\s+/g, ' ').trim(),
            worldType: document.querySelector('[data-ov="worldType"]')?.textContent || '',
            worldTypeTitle: document.querySelector('[data-ov="worldType"]')?.getAttribute('title') || '',
            seed: document.querySelector('[data-ov="seed"]')?.textContent || '',
            docSW: document.documentElement.scrollWidth, iw: innerWidth, docSH: document.documentElement.scrollHeight, ih: innerHeight,
            scrollRect: { l: +sr.left.toFixed(1), t: +sr.top.toFixed(1), r: +sr.right.toFixed(1), b: +sr.bottom.toFixed(1), ch: scroll.clientHeight, sh: scroll.scrollHeight, st: scroll.scrollTop },
            footRect: { l: +fr.left.toFixed(1), t: +fr.top.toFixed(1), r: +fr.right.toFixed(1), b: +fr.bottom.toFixed(1), w: +fr.width.toFixed(1), h: +fr.height.toFixed(1), sw: foot.scrollWidth, cw: foot.clientWidth },
            viewOverflowX: view.scrollWidth > view.clientWidth + 1, footOverflowX: foot.scrollWidth > foot.clientWidth + 1,
            viewRect: { l: +vr.left.toFixed(1), r: +vr.right.toFixed(1) },
          };
        });
        const meta = snapshotAnalysis?.archetypes?.twin;
        assert(m.tab === (vp.mobile ? 'overview' : m.tab), `${vp.name}: 모바일 총람 시트 탭`);
        assert(!m.footHidden && m.worldType === meta.name && m.worldTypeTitle === meta.desc && m.seed === '70417', `${vp.name}: 총람 하단 유형/시드 표시 이상: ${JSON.stringify({ hidden: m.footHidden, wt: m.worldType, title: m.worldTypeTitle, seed: m.seed })}`);
        assert(m.footText.includes('세계 유형 쌍둥이 대륙의 세계') && m.footText.includes('시드 70417') && m.footText.includes('주소를 복사하면 같은 세계를 다시 볼 수 있습니다.'), `${vp.name}: 총람 하단 문구 이상: ${m.footText}`);
        assert(m.docSW <= vp.w + 1 && m.docSH <= vp.h + 1, `${vp.name}: 문서 넘침 sw=${m.docSW}/${vp.w}, sh=${m.docSH}/${vp.h}`);
        assert(!m.viewOverflowX && !m.footOverflowX, `${vp.name}: 총람/하단 가로 넘침 view=${m.viewOverflowX}, foot=${m.footOverflowX}`);
        assert(m.footRect.l >= m.scrollRect.l - 1.5 && m.footRect.r <= m.scrollRect.r + 1.5 && m.footRect.l >= -0.5 && m.footRect.r <= vp.w + 0.5, `${vp.name}: 하단 가로 이탈 foot=${JSON.stringify(m.footRect)} scroll=${JSON.stringify(m.scrollRect)}`);
        assert(m.footRect.t >= m.scrollRect.t - 1.5 && m.footRect.b <= m.scrollRect.b + 1.5 && m.footRect.b <= vp.h + 0.5 && m.footRect.h > 0, `${vp.name}: 내부 스크롤 후 하단 세로 잘림/이탈 foot=${JSON.stringify(m.footRect)} scroll=${JSON.stringify(m.scrollRect)}`);
        assert(m.footRect.sw <= m.footRect.cw + 1, `${vp.name}: 하단 내부 가로 넘침 ${m.footRect.sw}/${m.footRect.cw}`);
        await page.mouse.move(2, 2); await page.waitForTimeout(160);
        if (vp.shot) await shot(page, vp.shot);
        assertClean(qa, `WORLD-04 foot ${vp.name}`);
        out.footLayouts[vp.name] = { viewport: [vp.w, vp.h], scroll: m.scrollRect, foot: m.footRect, doc: [m.docSW, m.docSH], text: m.footText, worldType: m.worldType };
      } finally { await s.close(); }
    }
    metrics.worldRandom = out;
    return out;
  });

  await test('TERRITORY-01', '도시 중심 연결 영토·월경지·포위 축소 — 모든 도시 8방향 연결(중심 포함)·고립 조각 0·influenceTarget 10..150, 자연 월경지 불만/월경지 반란→봉기, 포위 연간 축소→남은 영토 승자 이전, 실제 지도/스크린샷', async () => {
    const terr = snapshotAnalysis?.territory;
    assert(terr?.firstExclave && terr?.exclaveRebel && terr?.siege, `스냅샷 영토 이정표 누락: ${JSON.stringify(terr)}`);
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const out = { exclave: null, exclaveRebel: null, siege: null, fullAudit: null, at1301: null };
      const auditInPage = () => page.evaluate(() => {
        const sim = window.__worldflow.sim; const W = sim.W; const H = sim.H; const N = W * H;
        const owner = sim.tileOwner; const ct = sim.cityTile;
        const live = sim.cities.filter((c) => c && c.alive);
        const counts = new Int32Array(sim.cities.length);
        let orphanTiles = 0, centerBad = 0, disconnected = 0, disconnectedTiles = 0, targetBad = 0, boolBad = 0, capitalExclave = 0, exclaveReasonMissing = 0, civLandMismatch = 0;
        const oneTileCities = [];
        for (let i = 0; i < N; i += 1) {
          const o = owner[i]; const ci = ct[i];
          if (o < 0) { if (ci !== -1) orphanTiles += 1; continue; }
          if (o >= sim.civs.length) { orphanTiles += 1; continue; }
          const civ = sim.civs[o]; if (!civ || !civ.alive) { orphanTiles += 1; continue; }
          if (ci < 0 || ci >= sim.cities.length) { orphanTiles += 1; continue; }
          const city = sim.cities[ci]; if (!city || !city.alive || city.ownerId !== o) { orphanTiles += 1; continue; }
          if (sim.world && sim.world.land && sim.world.land[i] !== 1) orphanTiles += 1;
          counts[ci] += 1;
        }
        for (const c of live) {
          if (c.tiles === 1) oneTileCities.push({ id: c.id, name: c.name, ownerName: sim.getCiv(c.ownerId)?.name || null });
          if (!Number.isInteger(c.influenceTarget) || c.influenceTarget < 10 || c.influenceTarget > 150) targetBad += 1;
          if (typeof c.isExclave !== 'boolean') boolBad += 1;
          if (c.isExclave && (c.isCapital || sim.civs[c.ownerId]?.capitalCityId === c.id)) capitalExclave += 1;
          if (c.isExclave) {
            const rs = Array.isArray(c.unrestReasons) ? c.unrestReasons : [];
            if (!rs.some((r) => typeof r === 'string' && r.startsWith('월경지'))) exclaveReasonMissing += 1;
          }
          if (c.tiles !== counts[c.id]) orphanTiles += Math.abs(c.tiles - counts[c.id]);
          const center = c.y * W + c.x;
          if (ct[center] !== c.id || owner[center] !== c.ownerId) { centerBad += 1; continue; }
          const seen = new Set([center]); const q = [center];
          while (q.length) {
            const cur = q.pop(); const x = cur % W; const y = Math.floor(cur / W);
            for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
              if (!dx && !dy) continue; const nx = x + dx; const ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
              const ni = ny * W + nx; if (seen.has(ni)) continue;
              if (ct[ni] !== c.id || owner[ni] !== c.ownerId) continue;
              seen.add(ni); q.push(ni);
            }
          }
          if (seen.size !== counts[c.id]) { disconnected += 1; disconnectedTiles += Math.max(0, counts[c.id] - seen.size); }
        }
        for (const civ of sim.getActiveCivs()) {
          let land = 0; for (const id of civ.cityIds) { const c = sim.cities[id]; if (c && c.alive && c.ownerId === civ.id) land += c.tiles; }
          if (land !== civ.land) civLandMismatch += 1;
        }
        return { year: sim.year, aliveCities: live.length, centerBad, disconnected, disconnectedTiles, orphanTiles, targetBad, boolBad, capitalExclave, exclaveReasonMissing, civLandMismatch, oneTileCities };
      });
      const assertAudit = (a, label, opts = {}) => {
        assert(a.aliveCities > 0, `${label}: 생존 도시 0`);
        assert(a.centerBad === 0 && a.disconnected === 0 && a.disconnectedTiles === 0 && a.orphanTiles === 0, `${label}: 영토 연결/고립 조각 위반 ${JSON.stringify(a)}`);
        assert(a.targetBad === 0 && a.boolBad === 0 && a.capitalExclave === 0 && a.civLandMismatch === 0, `${label}: influenceTarget/isExclave/수도/civ.land 위반 ${JSON.stringify(a)}`);
        if (opts.reasons !== false) assert(a.exclaveReasonMissing === 0, `${label}: 월경지 불만 사유 누락 ${JSON.stringify(a)}`);
      };

      // ── A. 자연 월경지 (동적 분석의 첫 월경지 — seed 70417 263년 카르멘) ──
      {
        const exYear = terr.firstExclave.year;
        await syncUiAfterTick(page, exYear); await page.waitForTimeout(420);
        const ex = await page.evaluate(({ cityId }) => {
          const sim = window.__worldflow.sim; const W = sim.W; const H = sim.H;
          const c = sim.getCity(cityId); const civ = c ? sim.getCiv(c.ownerId) : null; const cap = civ ? sim.getCity(civ.capitalCityId) : null;
          if (!c) return { year: sim.year, city: null };
          const center = c.y * W + c.x;
          // 수도 중심에서 같은 문명 소유 타일만 8방향 BFS → 도시 중심에 도달하는가(단절 증명)
          const seen = new Set([cap.y * W + cap.x]); const q = [cap.y * W + cap.x];
          while (q.length) { const cur = q.pop(); const x = cur % W, y = Math.floor(cur / W);
            for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
              if (!dx && !dy) continue; const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
              const ni = ny * W + nx; if (seen.has(ni) || sim.tileOwner[ni] !== c.ownerId) continue; seen.add(ni); q.push(ni);
            }
          }
          return {
            year: sim.year,
            city: { id: c.id, name: c.name, ownerId: c.ownerId, ownerName: civ?.name || null, capitalCityId: civ?.capitalCityId ?? null, tiles: c.tiles, influenceTarget: c.influenceTarget, isExclave: c.isExclave, isCapital: c.isCapital, unrest: c.unrest, reasons: Array.isArray(c.unrestReasons) ? c.unrestReasons.slice() : [], x: c.x, y: c.y },
            capital: cap ? { id: cap.id, name: cap.name, isExclave: cap.isExclave, isCapital: cap.isCapital } : null,
            capitalFloodReachesCity: seen.has(center),
            centerOwned: sim.cityTile[center] === c.id && sim.tileOwner[center] === c.ownerId,
          };
        }, { cityId: terr.firstExclave.cityId });
        assertEq(ex.year, exYear, '월경지 분석 연도');
        assert(ex.city && ex.city.id === terr.firstExclave.cityId && ex.city.name === terr.firstExclave.cityName && ex.city.ownerId === terr.firstExclave.ownerId, `자연 월경지 도시 불일치: ${JSON.stringify(ex.city)}`);
        assert(ex.city.isExclave === true && ex.city.isCapital === false, `월경지 플래그 이상: ${JSON.stringify({ isExclave: ex.city.isExclave, isCapital: ex.city.isCapital })}`);
        assert(ex.capital && ex.capital.isExclave === false && ex.capital.isCapital === true && ex.capital.id === ex.city.capitalCityId, `수도는 월경지가 아니어야 함: ${JSON.stringify(ex.capital)}`);
        assert(Array.isArray(ex.city.reasons) && ex.city.reasons.length >= 1 && ex.city.reasons.length <= 4 && ex.city.reasons[0].startsWith('월경지') && (ex.city.reasons[0].includes('+15') || ex.city.reasons[0].includes('+9')), `월경지 불만 사유 첫 줄 이상: ${JSON.stringify(ex.city.reasons)}`);
        assert(ex.capitalFloodReachesCity === false && ex.centerOwned === true, `수도 영토에서 월경지가 단절되지 않음/중심 소유 아님: ${JSON.stringify({ flood: ex.capitalFloodReachesCity, center: ex.centerOwned })}`);
        assert(ex.city.influenceTarget >= 10 && ex.city.influenceTarget <= 150, `influenceTarget 범위 이탈: ${ex.city.influenceTarget}`);
        const aEx = await auditInPage(); assertAudit(aEx, `${exYear} 월경지`);
        // 지도 시각 증거: 월경지 중심 포커스 + 도시/영토 확인
        await focusWorldPoint(page, ex.city.x + 0.5, ex.city.y + 0.5, 2.6, 1000);
        const exPt = await page.evaluate(({ x, y }) => { const r = window.__worldflow.state.renderer; const cr = document.getElementById('world-canvas').getBoundingClientRect(); const p = r.tileToScreen(x, y); return { x: cr.left + p.x, y: cr.top + p.y }; }, { x: ex.city.x, y: ex.city.y });
        await page.mouse.move(exPt.x, exPt.y); await page.waitForTimeout(300);
        const exTip = await readMapTooltip(page);
        await shot(page, '65-desktop-territory-exclave.png');
        await page.mouse.move(720, 20); await page.waitForTimeout(120);
        out.exclave = { year: exYear, city: { id: ex.city.id, name: ex.city.name, ownerName: ex.city.ownerName, tiles: ex.city.tiles, target: ex.city.influenceTarget, isExclave: ex.city.isExclave, isCapital: ex.city.isCapital, unrest: ex.city.unrest, reasons: ex.city.reasons }, capital: ex.capital, capitalFloodReachesCity: ex.capitalFloodReachesCity, audit: aEx, tooltip: exTip?.hidden ? '' : (exTip?.text || '').slice(0, 140), screenshot: '65-desktop-territory-exclave.png' };
      }

      // ── B. 포위 중 연간 영토 축소 → 함락 시 남은 영토 전체 승자 이전 (동적 분석의 첫 포위전 — 310→315 벨카르) ──
      {
        const sg = terr.siege;
        await syncUiAfterTick(page, sg.startYear); await page.waitForTimeout(420);
        const start = await page.evaluate(({ cityId }) => {
          const sim = window.__worldflow.sim; const c = sim.getCity(cityId); const W = sim.W;
          if (!c) return null;
          const us = c.underSiege ? { ...c.underSiege } : null;
          return { year: sim.year, city: { id: c.id, name: c.name, ownerId: c.ownerId, ownerName: sim.getCiv(c.ownerId)?.name || null, tiles: c.tiles, influenceTarget: c.influenceTarget, x: c.x, y: c.y, underSiege: us }, list: c._tileList.slice(), attackerCivId: us?.attackerCivId ?? null, attackerName: us ? (sim.getCiv(us.attackerCivId)?.name || null) : null, centerOwned: sim.tileOwner[c.y * W + c.x] === c.ownerId };
        }, { cityId: sg.cityId });
        assert(start && start.city.underSiege && start.city.ownerId === sg.defenderCivId && start.attackerCivId === sg.attackerCivId && start.attackerName === sg.attackerCivName, `포위 시작 상태 이상: ${JSON.stringify(start && { year: start.year, city: start.city.underSiege, owner: start.city.ownerId })}`);
        assertEq(start.year, sg.startYear, '포위 시작 연도');
        assertEq(start.city.tiles, sg.samples[0].tiles, '포위 시작 타일 수(분석 일치)');
        assert(start.centerOwned, '포위 시작 중심 타일 소유');
        let prevTiles = start.city.tiles; let prevSet = new Set(start.list);
        const steps = [{ year: start.year, tiles: prevTiles, underSiege: true }]; let absorbed = 0; let released = 0; let midShot = false;
        const auditStart = await auditInPage(); assertAudit(auditStart, `${sg.startYear} 포위 시작`, { reasons: false });
        for (let y = sg.startYear + 1; y < sg.captureYear; y += 1) {
          await tickSim(page, 1, { waitMs: 280 });
          const st = await page.evaluate(({ cityId }) => {
            const sim = window.__worldflow.sim; const c = sim.getCity(cityId); const W = sim.W;
            if (!c) return null;
            const us = c.underSiege ? { ...c.underSiege } : null;
            return { year: sim.year, ownerId: c.ownerId, tiles: c.tiles, list: c._tileList.slice(), underSiege: us, attackerCivId: us?.attackerCivId ?? null, centerOwned: sim.tileOwner[c.y * W + c.x] === c.ownerId && sim.cityTile[c.y * W + c.x] === c.id };
          }, { cityId: sg.cityId });
          assert(st && st.year === y && st.underSiege && st.ownerId === sg.defenderCivId && st.attackerCivId === sg.attackerCivId, `포위 ${y}년 상태 이상: ${JSON.stringify(st && { year: st.year, underSiege: !!st.underSiege, owner: st.ownerId })}`);
          assert(st.tiles < prevTiles, `포위 ${y}년 타일 축소 없음: ${prevTiles} → ${st.tiles}`);
          assert(prevTiles - st.tiles <= 8, `포위 ${y}년 연간 축소 상한(8) 초과: ${prevTiles - st.tiles}`);
          assert(st.centerOwned, `포위 ${y}년 중심 타일 상실`);
          const curSet = new Set(st.list);
          const removed = [...prevSet].filter((i) => !curSet.has(i));
          const expectedTiles = sg.samples.find((x) => x.year === y)?.tiles;
          if (expectedTiles != null) assertEq(st.tiles, expectedTiles, `포위 ${y}년 타일 수(분석 일치)`);
          let stepAbs = 0; let stepRel = 0;
          if (removed.length) {
            const remInfo = await page.evaluate((indices) => indices.map((idx) => {
              const sim = window.__worldflow.sim; const o = sim.tileOwner[idx]; const cid = sim.cityTile[idx]; const c = cid >= 0 ? sim.cities[cid] : null;
              return { owner: o, ownerName: o >= 0 ? (sim.getCiv(o)?.name || null) : null, cityName: c?.name || null, cityOwnerId: c?.ownerId ?? null, cityTiles: c?.tiles ?? null, cityTarget: c?.influenceTarget ?? null };
            }), removed);
            assert(remInfo.every((r) => r.owner === -1 || r.owner === sg.attackerCivId), `포위 ${y}년 이탈 타일이 공격자/무주지가 아님: ${JSON.stringify(remInfo)}`);
            const att = remInfo.filter((r) => r.owner === sg.attackerCivId);
            assert(att.every((r) => r.cityOwnerId === sg.attackerCivId && r.cityTiles <= r.cityTarget), `포위 ${y}년 공격자 도시 합류가 한도/소유 규칙 위반: ${JSON.stringify(att)}`);
            stepAbs = att.length; stepRel = remInfo.filter((r) => r.owner === -1).length;
            absorbed += stepAbs; released += stepRel;
          }
          const aStep = await auditInPage(); assertAudit(aStep, `${y} 포위 중`, { reasons: false });
          steps.push({ year: y, tiles: st.tiles, underSiege: true, removed: removed.length, absorbed: stepAbs, released: stepRel, centerOwned: st.centerOwned });
          prevTiles = st.tiles; prevSet = curSet;
          if (!midShot && y >= Math.floor((sg.startYear + sg.captureYear) / 2)) {
            midShot = true;
            await focusWorldPoint(page, start.city.x + 0.5, start.city.y + 0.5, 4.8, 900);
            const stNow = await page.evaluate((cid) => { const sim = window.__worldflow.sim; const c = sim.getCity(cid); return c ? { tiles: c.tiles, underSiege: !!c.underSiege } : null; }, sg.cityId);
            await page.mouse.move(720, 20); await page.waitForTimeout(160);
            await shot(page, '66-desktop-territory-siege-shrink.png');
            out.siegeMid = { year: y, city: start.city.name, tiles: prevTiles, underSiege: stNow?.underSiege ?? null, screenshot: '66-desktop-territory-siege-shrink.png' };
          }
        }
        // 함락 해: 1틱 진행
        await tickSim(page, 1, { waitMs: 450 });
        const prevListArr = [...prevSet];
        const cap = await page.evaluate(({ cityId, prevList }) => {
          const sim = window.__worldflow.sim; const W = sim.W; const c = sim.getCity(cityId);
          if (!c) return null;
          const list = c._tileList.slice(); const ev = sim.events.find((e) => e.type === 'conquest' && e.year === sim.year && e.cityId === cityId) || null;
          const ownerAtCenter = sim.tileOwner[c.y * W + c.x]; const cityTileAtCenter = sim.cityTile[c.y * W + c.x];
          return {
            year: sim.year, city: { id: c.id, name: c.name, ownerId: c.ownerId, ownerName: sim.getCiv(c.ownerId)?.name || null, lastOwnerId: c.lastOwnerId, lastOwnerName: sim.getCiv(c.lastOwnerId)?.name || null, capturedYear: c.capturedYear, tiles: c.tiles, influenceTarget: c.influenceTarget, underSiege: c.underSiege ? { ...c.underSiege } : null, x: c.x, y: c.y },
            list, ownerAtCenter, cityTileAtCenter,
            allRemainingOwnedAttacker: list.length > 0 && list.every((i) => sim.tileOwner[i] === c.ownerId),
            remainingKeptPrev: list.every((i) => prevList.includes(i)),
            prevRemainingCount: prevList.filter((i) => list.includes(i)).length,
            battlesAtCity: sim.battles.filter((b) => b.cityId === cityId).length,
            event: ev ? { id: ev.id, title: ev.title, text: ev.text, cityId: ev.cityId } : null,
          };
        }, { cityId: sg.cityId, prevList: prevListArr });
        assert(cap && cap.year === sg.captureYear, `포위 함락 연도 이상: ${JSON.stringify(cap && { year: cap.year, captureYear: sg.captureYear })}`);
        assert(cap.city.ownerId === sg.attackerCivId && cap.city.ownerName === sg.attackerCivName && cap.city.lastOwnerId === sg.defenderCivId && cap.city.capturedYear === sg.captureYear, `함락 후 소유권/연도 이상: ${JSON.stringify(cap.city)}`);
        assert(cap.city.underSiege === null && cap.battlesAtCity === 0, `함락 후 포위/전투 잔존: underSiege=${JSON.stringify(cap.city.underSiege)}, battles=${cap.battlesAtCity}`);
        assert(cap.city.tiles === prevTiles && cap.city.tiles === sg.tilesAtEnd && cap.list.length === cap.city.tiles, `함락 시 잔여 타일 수 이상: tiles=${cap.city.tiles}, prev=${prevTiles}, analysisEnd=${sg.tilesAtEnd}`);
        assert(cap.allRemainingOwnedAttacker === true && cap.remainingKeptPrev === true && cap.prevRemainingCount === cap.list.length, `남은 영토 전체 승자 이전 실패: allOwner=${cap.allRemainingOwnedAttacker}, kept=${cap.remainingKeptPrev}, keptCount=${cap.prevRemainingCount}/${cap.list.length}`);
        assert(cap.ownerAtCenter === cap.city.ownerId && cap.cityTileAtCenter === cap.city.id, `함락 후 중심 타일 소유/도시 불일치: owner=${cap.ownerAtCenter}, cityTile=${cap.cityTileAtCenter}`);
        assert(cap.event && cap.event.title.includes('장군') && cap.event.title.includes(start.city.name), `함락 conquest 이벤트 이상: ${JSON.stringify(cap.event)}`);
        const aCap = await auditInPage(); assertAudit(aCap, `${sg.captureYear} 함락`);
        await focusWorldPoint(page, cap.city.x + 0.5, cap.city.y + 0.5, 4.8, 950);
        await page.mouse.move(720, 20); await page.waitForTimeout(160);
        await shot(page, '67-desktop-territory-siege-capture.png');
        out.siege = {
          city: start.city.name, defender: start.city.ownerName, attacker: start.attackerName,
          startYear: sg.startYear, captureYear: sg.captureYear, startTiles: sg.samples[0].tiles,
          steps, absorbed, released, tilesAtCapture: cap.city.tiles, remainingTransferred: cap.list.length,
          event: cap.event.title, auditAtCapture: aCap, screenshots: ['66-desktop-territory-siege-shrink.png', '67-desktop-territory-siege-capture.png'],
        };
      }

      // ── C. 월경지에서 나온 자연 반란 민병대 → 봉기로 새 나라 수립 (동적 분석 — seed 70417 437년 비올라→실바나/439년 봉기) ──
      {
        const er = terr.exclaveRebel;
        await syncUiAfterTick(page, er.year); await page.waitForTimeout(420);
        const rs = await page.evaluate(({ cohortId, targetCityId }) => {
          const sim = window.__worldflow.sim;
          let c = sim.getCohort(cohortId); if (!c || c.kind !== 'rebel') c = sim.cohorts.find((x) => x.kind === 'rebel' && sim.getCity(x.targetCityId)?.isExclave) || null;
          const tc = c ? sim.getCity(c.targetCityId) : null; const civ = c ? sim.getCiv(c.civId) : null;
          return {
            year: sim.year,
            cohort: c ? { id: c.id, kind: c.kind, leaderName: c.leaderName, count: c.count, state: c.state, x: c.x, y: c.y, targetCityId: c.targetCityId, civId: c.civId, civName: civ?.name || null } : null,
            target: tc ? { id: tc.id, name: tc.name, ownerId: tc.ownerId, ownerName: sim.getCiv(tc.ownerId)?.name || null, tiles: tc.tiles, isExclave: tc.isExclave, isCapital: tc.isCapital, unrest: tc.unrest, reasons: Array.isArray(tc.unrestReasons) ? tc.unrestReasons.slice() : [], x: tc.x, y: tc.y } : null,
            details: c ? sim.getEntityDetails('cohort', c.id) : null,
          };
        }, { cohortId: er.cohortId, targetCityId: er.targetCityId });
        assertEq(rs.year, er.year, '월경지 반란 분석 연도');
        assert(rs.cohort && rs.cohort.kind === 'rebel' && rs.cohort.leaderName === er.leaderName && rs.cohort.targetCityId === er.targetCityId, `월경지 반란 코호트 불일치: ${JSON.stringify(rs.cohort)}`);
        assert(rs.target && rs.target.id === er.targetCityId && rs.target.name === er.targetCityName && rs.target.isExclave === true && rs.target.isCapital === false, `월경지 반란 목표 도시가 월경지가 아님: ${JSON.stringify(rs.target)}`);
        assert(Array.isArray(rs.target.reasons) && rs.target.reasons.length >= 1 && rs.target.reasons[0].startsWith('월경지') && rs.target.unrest >= 45, `월경지 목표 불만 사유/임계 이상: ${JSON.stringify({ unrest: rs.target.unrest, reasons: rs.target.reasons })}`);
        assert(rs.details && rs.details.status === '행군 중' && rs.details.rows.some((r) => r.label === '목표 도시' && r.value === rs.target.name), `월경지 반란 민병대 details 이상: ${JSON.stringify(rs.details)}`);
        // 실제 화면 클릭으로 반란 민병대 인스펙터 확인
        const midX = (rs.cohort.x + rs.target.x + 0.5) / 2; const midY = (rs.cohort.y + rs.target.y + 0.5) / 2;
        const dFocus = await focusWorldPoint(page, midX, midY, 5.2, 1000);
        assert(dFocus.detailLevel >= 1, `월경지 반란 고배율 진입 실패: level=${dFocus.detailLevel}`);
        let ents = await visibleEntities(page);
        const pick = pickEntity(ents, 'cohort', rs.cohort.id);
        assert(pick && pick.onCanvas, `월경지 반란 코호트가 getVisibleEntities에 없음/가려짐: ${JSON.stringify(pick)} ve=${JSON.stringify(ents.map((e) => `${e.kind}:${e.id}`))}`);
        await page.mouse.move(pick.pageX, pick.pageY); await page.waitForTimeout(320);
        const rTip = await readMapTooltip(page);
        assert(!rTip.hidden && rTip.badge === '반란 민병대' && rTip.title.includes(rs.cohort.leaderName), `월경지 반란 호버 요약 이상: ${JSON.stringify(rTip && { hidden: rTip.hidden, badge: rTip.badge, title: rTip.title })}`);
        await page.mouse.click(pick.pageX, pick.pageY); await page.waitForTimeout(470);
        const ins = (await assertInspectorMatches(page, 'cohort', rs.cohort.id, 'exclave-rebel')).ins;
        assert(ins.kindKey === 'rebel' && ins.kindLabel === '반란 민병대' && ins.status === '행군 중' && ins.rows.some((r) => r.label === '목표 도시' && r.value === rs.target.name), `월경지 반란 인스펙터 이상: ${JSON.stringify({ kind: ins.kindKey, status: ins.status, rows: ins.rows })}`);
        await page.mouse.move(720, 24); await page.waitForTimeout(140);
        await shot(page, '65b-desktop-territory-exclave-rebel.png');
        out.exclaveRebel = { year: rs.year, cohort: rs.cohort, target: rs.target, detailsStatus: rs.details.status, inspector: { title: ins.name, status: ins.status, rows: ins.rows.map((r) => `${r.label}=${r.value}`) }, screenshot: '65b-desktop-territory-exclave-rebel.png' };
        // 봉기 해: 새 문명 수립 + 도시가 새 수도가 되며 월경지 해제
        const rvYear = er.revolt?.year ?? er.year + 2;
        await syncUiAfterTick(page, rvYear); await page.waitForTimeout(450);
        const rv = await page.evaluate(({ cityId, parentCivId, eventYear, leaderName }) => {
          const sim = window.__worldflow.sim;
          const c = sim.getCity(cityId);
          const ev = sim.events.find((e) => e.type === 'independence' && e.year === eventYear && e.cityId === cityId) || null;
          const nid = ev && Array.isArray(ev.involved) ? ev.involved.find((id) => id !== ev.civId) : null;
          const nc = nid != null ? sim.getCiv(nid) : null; const parent = sim.getCiv(parentCivId);
          return {
            year: sim.year,
            city: c ? { id: c.id, name: c.name, ownerId: c.ownerId, ownerName: sim.getCiv(c.ownerId)?.name || null, isExclave: c.isExclave, isCapital: c.isCapital } : null,
            event: ev ? { id: ev.id, title: ev.title, text: ev.text, cityId: ev.cityId, involved: ev.involved || [] } : null,
            newCiv: nc ? { id: nc.id, name: nc.name, founderLeader: nc.founderLeader ?? null, bornYear: nc.bornYear, alive: nc.alive, cityIds: nc.cityIds.slice(), predecessorId: nc.predecessorId ?? null } : null,
            parent: parent ? { id: parent.id, name: parent.name, alive: parent.alive, cityCount: parent.cityCount } : null,
          };
        }, { cityId: er.targetCityId, parentCivId: er.parentCivId, eventYear: rvYear, leaderName: er.leaderName });
        assert(rv.year === rvYear && rv.event && rv.event.title.startsWith('봉기 — ') && rv.event.title.includes(er.leaderName) && rv.event.title.includes(rv.newCiv?.name || '\u0000') && rv.event.title.includes(er.targetCityName), `월경지 봉기 이벤트 이상: ${JSON.stringify(rv.event)}`);
        assert(rv.newCiv && rv.newCiv.alive === true && rv.newCiv.founderLeader === er.leaderName && rv.newCiv.bornYear === rvYear && rv.newCiv.predecessorId === null && rv.newCiv.cityIds.includes(er.targetCityId), `월경지 봉기 새 문명 이상: ${JSON.stringify(rv.newCiv)}`);
        assert(rv.city && rv.city.ownerId === rv.newCiv.id && rv.city.isCapital === true && rv.city.isExclave === false, `월경지 봉기 후 도시 상태 이상: ${JSON.stringify(rv.city)}`);
        assert(rv.parent && rv.parent.alive === true && rv.parent.cityCount >= 1, `월경지 봉기 후 원 문명 상태 이상: ${JSON.stringify(rv.parent)}`);
        const aRv = await auditInPage(); assertAudit(aRv, `${rvYear} 월경지 봉기`);
        out.exclaveRebel.revolt = { year: rvYear, event: rv.event.title, eventText: rv.event.text, newCiv: rv.newCiv, city: rv.city, parent: rv.parent, audit: aRv };
        // C에서 이어서 이 시점(월경지 봉기 해)부터 1,301년까지 매년 전 도시 영토 불변식 감사
      }

      // ── D. 월경지 봉기 해→1,301년 매년 전 도시 영토 감사(연결·중심·고립 조각·influenceTarget·isExclave·civ.land) ──
      {
        const full = await page.evaluate(() => {
          const wf = window.__worldflow; const sim = wf.sim; const W = sim.W; const H = sim.H; const N = W * H;
          const mark = new Int32Array(N); const q = new Int32Array(N); let gen = 0;
          const startYear = sim.year;
          const auditYear = () => {
            const owner = sim.tileOwner; const ct = sim.cityTile;
            let bad = false; let targetBad = 0, boolBad = 0, capEx = 0, reasonMissing = 0, disconnected = 0, detachedTiles = 0, centerBad = 0, orphan = 0, landBad = 0;
            const counts = new Int32Array(sim.cities.length);
            for (let i = 0; i < N; i += 1) {
              const o = owner[i]; const ci = ct[i];
              if (o < 0) { if (ci !== -1) orphan += 1; continue; }
              if (o >= sim.civs.length) { orphan += 1; continue; }
              const civ = sim.civs[o]; if (!civ || !civ.alive) { orphan += 1; continue; }
              if (ci < 0 || ci >= sim.cities.length) { orphan += 1; continue; }
              const c = sim.cities[ci]; if (!c || !c.alive || c.ownerId !== o) { orphan += 1; continue; }
              counts[ci] += 1;
            }
            const lives = sim.cities.filter((c) => c && c.alive);
            let exclaveCount = 0, oneTileCount = 0, owned = 0;
            for (const c of lives) {
              owned += c.tiles;
              if (c.tiles !== counts[c.id]) bad = true;
              if (counts[c.id] < 1) bad = true;
              if (!Number.isInteger(c.influenceTarget) || c.influenceTarget < 10 || c.influenceTarget > 150) targetBad += 1;
              if (typeof c.isExclave !== 'boolean') boolBad += 1;
              if (c.isExclave) {
                exclaveCount += 1;
                if (c.isCapital || sim.civs[c.ownerId]?.capitalCityId === c.id) capEx += 1;
                const rs = Array.isArray(c.unrestReasons) ? c.unrestReasons : [];
                if (!rs.some((r) => typeof r === 'string' && r.startsWith('월경지'))) reasonMissing += 1;
              }
              if (c.tiles === 1) oneTileCount += 1;
              const center = c.y * W + c.x;
              if (ct[center] !== c.id || owner[center] !== c.ownerId) { centerBad += 1; bad = true; continue; }
              gen += 1; const g = gen; mark[center] = g; let head = 0, tail = 0; q[tail++] = center; let reached = 0;
              while (head < tail) {
                const cur = q[head++]; reached += 1; const x = cur % W; const y = Math.floor(cur / W);
                for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
                  if (!dx && !dy) continue; const nx = x + dx; const ny = y + dy; if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
                  const ni = ny * W + nx; if (mark[ni] === g || ct[ni] !== c.id) continue; mark[ni] = g; q[tail++] = ni;
                }
              }
              if (reached !== counts[c.id]) { disconnected += 1; detachedTiles += Math.max(0, counts[c.id] - reached); bad = true; }
            }
            for (const civ of sim.getActiveCivs()) {
              let land = 0; for (const id of civ.cityIds) { const c = sim.cities[id]; if (c && c.alive && c.ownerId === civ.id) land += c.tiles; }
              if (land !== civ.land) landBad += 1;
            }
            return { cities: lives.length, exclaveCount, oneTileCount, owned, targetBad, boolBad, capEx, reasonMissing, disconnected, detachedTiles, centerBad, orphan, landBad, bad: bad || orphan > 0 || landBad > 0 };
          };
          let years = 0, badYears = 0; let firstBad = null;
          const t = { cityYears: 0, exclaveCityYears: 0, oneTileCityYears: 0, targetBad: 0, boolBad: 0, capEx: 0, disconnected: 0, detachedTiles: 0, centerBad: 0, orphan: 0, landBad: 0, reasonMissing: 0 };
          const exclaveNames = new Set(); const oneTileNames = new Set();
          while (sim.year <= 1301) {
            const a = auditYear(); years += 1;
            t.cityYears += a.cities; t.exclaveCityYears += a.exclaveCount; t.oneTileCityYears += a.oneTileCount;
            t.targetBad += a.targetBad; t.boolBad += a.boolBad; t.capEx += a.capEx; t.disconnected += a.disconnected; t.detachedTiles += a.detachedTiles; t.centerBad += a.centerBad; t.orphan += a.orphan; t.landBad += a.landBad; t.reasonMissing += a.reasonMissing;
            if (a.exclaveCount > 0) for (const c of sim.cities) if (c && c.alive && c.isExclave) exclaveNames.add(c.id);
            if (a.oneTileCount > 0) for (const c of sim.cities) if (c && c.alive && c.tiles === 1) oneTileNames.add(c.name);
            if (a.bad || a.targetBad || a.boolBad || a.capEx || a.disconnected || a.detachedTiles || a.centerBad) {
              badYears += 1; if (!firstBad) firstBad = { year: sim.year, bad: a.bad, targetBad: a.targetBad, disconnected: a.disconnected, centerBad: a.centerBad, orphan: a.orphan, landBad: a.landBad };
            }
            if (sim.year === 1301) break;
            sim.tick(1);
          }
          return {
            startYear, endYear: sim.year, years, badYears, firstBad,
            totals: { ...t, exclaveNamesCount: exclaveNames.size, oneTileNames: [...oneTileNames], exclaveCityShare: +(t.exclaveCityYears / Math.max(1, t.cityYears)).toFixed(4), oneTileCityShare: +(t.oneTileCityYears / Math.max(1, t.cityYears)).toFixed(4) },
          };
        });
        assertEq(full.endYear, 1301, '전체 감사 종료 연도');
        // 감사 시작 연도는 동적 분석의 월경지 봉기 해(seed 70417 439년) — 439→1,301년 863개 연도를 매년 감사한다.
        assertEq(full.startYear, terr.exclaveRebel.revolt.year, '전체 감사 시작 연도(월경지 봉기 해)');
        assertEq(full.years, 1301 - full.startYear + 1, '전체 감사 연수');
        assert(full.years >= 800 && full.badYears === 0 && full.totals.targetBad === 0 && full.totals.boolBad === 0 && full.totals.capEx === 0 && full.totals.disconnected === 0 && full.totals.detachedTiles === 0 && full.totals.centerBad === 0 && full.totals.orphan === 0 && full.totals.landBad === 0, `연도별 영토 불변식 위반: ${JSON.stringify(full).slice(0, 600)}`);
        out.fullAudit = full;
        // 1,301년 UI 갱신 + fit 100% 지도 스크린샷 + 최종 감사
        await syncUiAfterTick(page, 1301); await page.waitForTimeout(550);
        await page.evaluate(() => { const r = window.__worldflow.state.renderer; if (r && typeof r.resetView === 'function') r.resetView(); });
        await page.waitForFunction(() => !window.__worldflow.state.renderer.tween, null, { timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(450);
        const a1301 = await auditInPage(); assertAudit(a1301, '1301');
        const view = await page.evaluate(() => { const wf = window.__worldflow; const r = wf.state.renderer; const u = new URL(location.href); return { year: wf.sim.year, cam: { z: r.cam.zoom, fit: r.fitZoom, label: document.getElementById('zoom-level').textContent }, overviewWorldType: document.querySelector('[data-ov="worldType"]')?.textContent || '', overviewSeed: document.querySelector('[data-ov="seed"]')?.textContent || '', urlWorld: u.searchParams.get('world') }; });
        assertEq(view.year, 1301, '1,301년 UI 연도'); assertEq(view.overviewWorldType, '네 대륙의 세계', '1,301년 총람 유형'); assertEq(view.overviewSeed, '70417', '1,301년 총람 시드'); assertEq(view.urlWorld, 'classic', '1,301년 URL world');
        assertClose(view.cam.z, view.cam.fit, 1e-6, '1,301년 fit 100%'); assertEq(view.cam.label, '100%', '1,301년 줌 라벨');
        await page.mouse.move(720, 20); await page.waitForTimeout(140);
        await shot(page, '68-desktop-territory-1301.png');
        out.at1301 = { year: 1301, audit: a1301, cam: view.cam, overview: { worldType: view.overviewWorldType, seed: view.overviewSeed }, screenshot: '68-desktop-territory-1301.png' };
        assertClean(qa, 'TERRITORY-01');
      }
      metrics.territory = out;
      return out;
    } finally { await s.close(); }
  });

  await test('WORLD-VIS-01', '세계 유형 시각/성능 — 비고전 유형(군도·분열) 라벨 충돌 0·고배율 상세 FPS/힙·8× 실시간 진행·콘솔 0', async () => {
    const cases = [
      { key: 'archipelago', name: '군도의 세계', shot: '70-desktop-world-archipelago-live.png' },
      { key: 'fractured', name: '분열된 세계', shot: '71-desktop-world-fractured-detail.png' },
    ];
    const out = {};
    for (const c of cases) {
      const s = await openPage({ width: 1440, height: 900, query: `?seed=70417&world=${c.key}`, pause: true, waitMs: 520 });
      try {
        const { page, qa, context } = s;
        const base = await getHeapAndDom(context, page);
        const fitState = await waitDetailSettled(page, 350);
        assertEq(fitState.detailLevel, 0, `${c.key}: fit 레벨 0`);
        const labels = await page.evaluate(() => {
          const r = window.__worldflow.state.renderer; const plan = r._labelPlan;
          if (!plan) return { available: false };
          const rects = [
            ...(plan.cityLabels || []).map((l) => ({ label: l.text, x: l.x, y: l.y, w: l.w, h: l.h })),
            ...(plan.civNames || []).map((l) => ({ label: (l.chars || []).join(''), x: l.x, y: l.y, w: l.w, h: l.h })),
          ];
          const overlaps = [];
          for (let i = 0; i < rects.length; i += 1) for (let j = i + 1; j < rects.length; j += 1) {
            const a = rects[i], b = rects[j];
            if (!(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y)) overlaps.push([a.label, b.label]);
          }
          const outOfView = rects.filter((a) => a.x < -0.5 || a.y < -0.5 || a.x + a.w > r.viewW + 0.5 || a.y + a.h > r.viewH + 0.5).map((a) => a.label);
          return { available: true, total: rects.length, cityCount: (plan.cityLabels || []).length, civCount: (plan.civNames || []).length, overlapCount: overlaps.length, overlapSamples: overlaps.slice(0, 4), outOfViewCount: outOfView.length, outOfView: outOfView.slice(0, 4) };
        });
        assert(labels.available && labels.total > 0 && labels.cityCount > 0 && labels.civCount > 0 && labels.overlapCount === 0 && labels.outOfViewCount === 0, `${c.key}: fit 라벨 충돌/이탈: ${JSON.stringify(labels)}`);
        const cap = await page.evaluate(() => {
          const sim = window.__worldflow.sim;
          const acts = sim.getActiveCivs().slice().sort((a, b) => (b.pop - a.pop) || (a.id - b.id));
          const civ = acts[0]; const city = civ ? sim.getCity(civ.capitalCityId) : null;
          return civ && city ? { civName: civ.name, cityName: city.name, x: city.x + 0.5, y: city.y + 0.5 } : null;
        });
        assert(cap, `${c.key}: 수도 표본 없음`);
        const df = await focusWorldPoint(page, cap.x, cap.y, 4.6, 1000);
        assert(df.detailLevel >= 1 && df.info.buildings > 0, `${c.key}: 고배율 상세 진입/건물 렌더 실패: level=${df.detailLevel}, info=${JSON.stringify(df.info)}`);
        const fpsDetail = await sampleRaf(page, 1600);
        assert(fpsDetail.fps >= 8 && fpsDetail.max < 700, `${c.key}: 상세 FPS 이상: ${JSON.stringify(fpsDetail)}`);
        await page.mouse.move(720, 20); await page.waitForTimeout(140);
        if (c.key === 'fractured') await shot(page, c.shot);
        const afterDetail = await getHeapAndDom(context, page);
        assert(afterDetail.heapUsedMB < 120 && afterDetail.heapUsedMB - base.heapUsedMB < 45, `${c.key}: 상세 힙 이상: ${base.heapUsedMB}→${afterDetail.heapUsedMB}MB`);
        await page.evaluate(() => { const r = window.__worldflow.state.renderer; if (r && typeof r.resetView === 'function') r.resetView(); });
        await page.waitForFunction(() => !window.__worldflow.state.renderer.tween, null, { timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(380);
        await page.click('.speed-btn[data-speed="8"]'); await page.waitForTimeout(100);
        const y0 = await page.evaluate(() => window.__worldflow.sim.year);
        await page.evaluate(() => { window.__qaVfFrames = []; window.__qaVfOn = true; let last = performance.now(); const loop = (now) => { window.__qaVfFrames.push(now - last); last = now; if (window.__qaVfOn) requestAnimationFrame(loop); }; requestAnimationFrame(loop); });
        await page.click('#btn-play'); await page.waitForTimeout(4200);
        const live = await page.evaluate(() => {
          window.__qaVfOn = false; const f = (window.__qaVfFrames || []).slice(2).sort((a, b) => a - b); const sum = f.reduce((a, b) => a + b, 0); const wf = window.__worldflow; const sim = wf.sim;
          return { frames: f.length, fps: +(1000 / (sum / f.length)).toFixed(1), max: +f[f.length - 1].toFixed(1), year: sim.year, playing: wf.state.playing, speed: wf.state.speed, buildings: sim.buildings.length, roads: sim.roads.length, cohorts: sim.cohorts.length, events: sim.events.length, chronDom: document.querySelectorAll('#chronicle-list .chron-item').length, playingState: wf.state.playing };
        });
        await pauseViaUI(page); await page.waitForTimeout(220);
        const afterLive = await getHeapAndDom(context, page);
        assert(live.frames > 15 && live.fps >= 8 && live.max < 900, `${c.key}: 8× 실시간 FPS 이상: ${JSON.stringify(live)}`);
        const delta = live.year - y0;
        assert(delta >= 25, `${c.key}: 8× 4.2초 연도 진행 부족: ${y0}→${live.year}(+${delta})`);
        assert(live.playing === true && live.speed === 8, `${c.key}: 8× 재생 상태 이상: playing=${live.playing}, speed=${live.speed}`);
        assert(live.buildings > 0 && live.roads > 0 && live.cohorts > 0 && live.events > 0, `${c.key}: 8× 실시간 행위자/이벤트 누락: ${JSON.stringify({ b: live.buildings, r: live.roads, c: live.cohorts, e: live.events })}`);
        assert(live.chronDom <= 140 && afterLive.heapUsedMB < 130 && afterLive.heapUsedMB - afterDetail.heapUsedMB < 25, `${c.key}: 8× 힙/DOM 이상: heap ${afterDetail.heapUsedMB}→${afterLive.heapUsedMB}MB, dom=${afterLive.domNodes}, chron=${live.chronDom}`);
        assert(afterLive.domNodes < 9500, `${c.key}: 8× DOM 과다: ${afterLive.domNodes}`);
        if (c.key === 'archipelago') { await page.mouse.move(720, 20); await page.waitForTimeout(120); await shot(page, c.shot); }
        assertClean(qa, `WORLD-VIS-01 ${c.key}`);
        out[c.key] = {
          name: c.name, labels, detail: { year: df.year, level: df.detailLevel, pxPerTile: +df.pxPerTile.toFixed(2), buildings: df.info.buildings, city: cap.cityName, civ: cap.civName },
          fpsDetail: { fps: fpsDetail.fps, max: fpsDetail.max }, live8x: { fromYear: y0, toYear: live.year, delta, fps: live.fps, max: live.max, buildings: live.buildings, roads: live.roads, cohorts: live.cohorts, events: live.events, chronDom: live.chronDom },
          heap: { base: base.heapUsedMB, detail: afterDetail.heapUsedMB, live: afterLive.heapUsedMB, domNodes: afterLive.domNodes }, screenshot: c.shot,
        };
      } finally { await s.close(); }
    }
    metrics.worldPerf = out;
    return out;
  });
}

/* ── 메인 ──────────────────────────────────────────────────────────────── */

/* ── 8. 점진적 분열·재기·시민 혁명 + 위기 UI (Dev-S7/U6) ─────────────────── */

async function testCrisisAndCarry() {
  section('8. 점진적 분열·재기·시민 혁명 + 위기 UI (Dev-S7/U6)');

  await test('CRISIS-01', '점진적 위기·이탈·재기·시민 혁명(동적 사례) — 위기 카드/순위 배지(전쟁→위기 순서·title/aria), 1도시씩 이탈(부모 잔존·-1·새 나라 1도시·collapse 없음), 5+년 위기 끝 재기(플래그/카운트/안정·불만/연대기·배지 제거), 시민 혁명(1도시 위기→새 정권·색/영토 승계·활성 불변·계승 UI), 24 상한 다도시 반란 해산, 모바일 390 위기 배지', async () => {
    const cr = snapshotAnalysis?.crisis;
    assert(cr && cr.gradualCase && cr.revolutionCase && cr.crisisWarYear, `스냅샷 위기 분석 누락: ${JSON.stringify(cr && { g: !!cr.gradualCase, r: !!cr.revolutionCase, w: !!cr.crisisWarYear })}`);
    const g = cr.gradualCase; const rev = cr.revolutionCase;
    assert(g.enterCities >= 2 && g.firstSecession && g.recovery && g.recovery.recoveryCount >= 1, `점진적 이탈/재기 사례 이상: ${JSON.stringify({ enterCities: g.enterCities, first: g.firstSecession && g.firstSecession.year, rec: g.recovery && g.recovery.year })}`);
    assert(g.laterSecession && g.laterSecession.year >= g.recovery.year + 2, `여러 해 뒤 추가 이탈 사례 누락: ${JSON.stringify(g.laterSecession)}`);
    assert(cr.crisisWarYear.civId === g.civId && cr.crisisWarYear.year === g.enterYear && cr.crisisWarYear.wars > 0, `전쟁 중 위기 사례(전쟁→위기 배지 순서 검증용) 불일치: ${JSON.stringify({ g: { id: g.civId, year: g.enterYear }, war: cr.crisisWarYear })}`);
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa } = s;
      const out = { crisis: null, secession: null, laterSecession: null, recovery: null, revolution: null, atCap: null, mobile: null };
      // ── A. 위기 카드·순위 배지 (전쟁+위기 동시, 위기 연차 표시/증가) ──
      await syncUiAfterTick(page, g.enterYear); await page.waitForTimeout(480);
      const enter = await page.evaluate((civId) => {
        const sim = window.__worldflow.sim; const c = sim.getCiv(civId);
        return { year: sim.year, inCrisis: c.inCrisis, crisisYears: c.crisisYears, stability: +c.stability.toFixed(2), cityCount: c.cityCount, wars: Array.isArray(c.wars) ? c.wars.length : 0, active: sim.getActiveCivs().length, crisisIds: sim.getActiveCivs().filter((x) => x.inCrisis).map((x) => x.id) };
      }, g.civId);
      assert(enter.year === g.enterYear && enter.inCrisis === true && enter.crisisYears >= 1 && enter.stability < 24 && enter.cityCount === g.enterCities, `위기 진입 상태 이상: ${JSON.stringify(enter)}`);
      assert(enter.wars > 0, `전쟁 중 위기 문명이 아님: wars=${enter.wars}`);
      const ranks = await rankCrisisState(page);
      assertEq(ranks.rows.length, enter.active, '총람 순위 행 수 = 활성 문명 수');
      const targetRow = ranks.rows.find((r) => r.civId === g.civId);
      assert(targetRow && targetRow.hidden === false && targetRow.text === '위기' && targetRow.display !== 'none' && targetRow.rect.w >= 24 && targetRow.rect.h >= 14, `순위 위기 칩 표시 이상: ${JSON.stringify(targetRow)}`);
      assert(targetRow.title === '분열 위기 — 안정도가 무너져 도시들이 반란으로 이탈할 수 있습니다', `순위 위기 칩 title 이상: ${targetRow.title}`);
      assert(targetRow.aria.includes(', 분열 위기') && targetRow.btnTitle.includes('분열 위기'), `순위 행 aria/title에 위기 누락: aria=${targetRow.aria} / title=${targetRow.btnTitle}`);
      assertEq(ranks.visibleCrisis.slice().sort((a, b) => a - b).join(','), enter.crisisIds.slice().sort((a, b) => a - b).join(','), '위기 칩 표시 문명 = inCrisis 문명');
      const nonRow = ranks.rows.find((r) => !enter.crisisIds.includes(r.civId));
      assert(nonRow && nonRow.hidden === true && nonRow.title === '' && !nonRow.aria.includes('분열 위기') && !nonRow.btnTitle.includes('분열 위기'), `비위기 순위 행에 위기 칩/문구 잔존: ${JSON.stringify(nonRow)}`);
      await page.locator(`#overview-view .rank-btn[data-civ-id="${g.civId}"]`).scrollIntoViewIfNeeded(); await page.waitForTimeout(180);
      await shot(page, '76-desktop-crisis-rank.png');
      // 순위 행 실제 클릭 → 카드
      await page.click(`#overview-view .rank-btn[data-civ-id="${g.civId}"]`); await page.waitForTimeout(950);
      let card = await legacyCardState(page);
      let badges = await cardBadgeState(page);
      assert(card.sel === g.civId && card.name === g.civName && card.status === '생존' && card.deathHidden === true, `위기 문명 카드 상태 이상: ${JSON.stringify({ sel: card.sel, name: card.name, status: card.status })}`);
      assert(badges.crisis && badges.crisis.visible && badges.crisis.text === `분열 위기 · ${enter.crisisYears}년째`, `위기 배지 텍스트/표시 이상: ${JSON.stringify(badges.crisis)}`);
      assert(badges.crisis.title === '안정도가 무너져 도시들이 반란으로 이탈할 수 있습니다', `위기 배지 title 이상: ${badges.crisis.title}`);
      assert(badges.war && badges.war.visible && badges.order.war < badges.order.crisis, `배지 순서 전쟁→위기 위반: ${JSON.stringify(badges.badges.map((b) => b.cls))}`);
      if (badges.golden) assert(badges.order.crisis < badges.order.golden, `배지 순서 위기→황금기 위반: ${JSON.stringify(badges.badges.map((b) => b.cls))}`);
      assert(parseFloat(badges.crisis.fontSize) >= 9 && badges.crisis.rect.w >= 40 && badges.crisis.rect.h >= 14, `위기 배지 가독성 크기 미달: ${JSON.stringify({ fontSize: badges.crisis.fontSize, rect: badges.crisis.rect })}`);
      await page.mouse.move(720, 20); await page.waitForTimeout(100);
      await dismissToasts(page);
      await shot(page, '75-desktop-crisis-card.png');
      // 총람으로 복귀 → 비위기 문명 카드엔 배지 없음
      await page.click('#civ-view .civ-actions [data-action="deselect"]'); await page.waitForTimeout(450);
      assertEq(await page.evaluate(() => window.__worldflow.state.selectedCivId), null, '총람 복귀');
      await page.click(`#overview-view .rank-btn[data-civ-id="${nonRow.civId}"]`); await page.waitForTimeout(900);
      card = await legacyCardState(page); badges = await cardBadgeState(page);
      assert(card.sel === nonRow.civId && card.name.length > 0 && badges.crisis === null && badges.badges.every((b) => !/is-crisis/.test(b.cls)), `비위기 문명 카드에 위기 배지: ${JSON.stringify(badges)}`);
      const nonCivCrisis = await page.evaluate(() => !!window.__worldflow.sim.getCiv(window.__worldflow.state.selectedCivId)?.inCrisis);
      assertEq(nonCivCrisis, false, '비위기 검증 대상 inCrisis');
      await page.click('#civ-view .civ-actions [data-action="deselect"]'); await page.waitForTimeout(420);
      // 다음 해: 위기 연차 증가 → 카드 배지 "N년째" 갱신
      await syncUiAfterTick(page, g.sampleYear); await page.waitForTimeout(420);
      const next = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const c = sim.getCiv(civId); return { year: sim.year, inCrisis: c.inCrisis, crisisYears: c.crisisYears }; }, g.civId);
      assert(next.inCrisis === true && next.crisisYears === enter.crisisYears + 1, `위기 연차 증가 이상: ${JSON.stringify({ enter: enter.crisisYears, next: next.crisisYears, year: next.year })}`);
      await page.click(`#overview-view .rank-btn[data-civ-id="${g.civId}"]`); await page.waitForTimeout(900);
      const nextBadge = await cardBadgeState(page);
      assert(nextBadge.crisis && nextBadge.crisis.visible && nextBadge.crisis.text === `분열 위기 · ${next.crisisYears}년째`, `위기 연차 배지 갱신 이상: ${JSON.stringify(nextBadge.crisis)}`);
      out.crisis = { year: enter.year, civ: g.civName, stability: enter.stability, cities: enter.cityCount, wars: enter.wars, crisisYears: enter.crisisYears, nextCrisisYears: next.crisisYears, badgeText: badges.crisis ? badges.crisis.text : `분열 위기 · ${enter.crisisYears}년째`, badgeTitle: '안정도가 무너져 도시들이 반란으로 이탈할 수 있습니다', rankChip: { text: targetRow.text, title: targetRow.title, aria: targetRow.aria }, fontSize: nextBadge.crisis ? nextBadge.crisis.fontSize : badges.crisis.fontSize };

      // ── B. 점진적 이탈 — 위기 중 다도시 부모가 도시를 정확히 1개만 잃고 잔존, collapse 없음 ──
      const preStep = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const p = sim.getCiv(civId); return { year: sim.year, cityIds: p.cityIds.slice(), cityCount: p.cityCount, stability: +p.stability.toFixed(2), active: sim.getActiveCivs().length, events: sim.events.length, crisis: p.inCrisis, crisisYears: p.crisisYears }; }, g.civId);
      assert(preStep.crisis === true && preStep.year === g.firstSecession.year - 1, `이탈 직전 상태 이상: ${JSON.stringify({ year: preStep.year, crisis: preStep.crisis, target: g.firstSecession.year })}`);
      await tickSim(page, 1, { waitMs: 520 });
      const secede = await page.evaluate(({ parentId, targetCityId, year }) => {
        const sim = window.__worldflow.sim; const p = sim.getCiv(parentId); const tc = sim.getCity(targetCityId);
        const ev = sim.events.find((e) => e.type === 'independence' && e.year === year && e.cityId === targetCityId && /^봉기/.test(e.title || '')) || null;
        const nid = ev && Array.isArray(ev.involved) ? ev.involved.find((id) => id !== parentId) : null;
        const nc = nid != null ? sim.getCiv(nid) : null;
        const collapseEvents = sim.events.filter((e) => e.type === 'collapse' && e.year === year);
        const relatedCollapse = collapseEvents.filter((e) => e.civId === parentId || e.civId === nid || (e.involved || []).includes(parentId) || (e.involved || []).includes(nid));
        return {
          year: sim.year, event: ev ? { id: ev.id, title: ev.title, text: ev.text, importance: ev.importance, civId: ev.civId, cityId: ev.cityId, involved: ev.involved || [] } : null,
          parent: { alive: p.alive, cityCount: p.cityCount, cityIds: p.cityIds.slice(), inCrisis: p.inCrisis, stability: +p.stability.toFixed(2) },
          target: tc ? { id: tc.id, name: tc.name, ownerId: tc.ownerId, lastOwnerId: tc.lastOwnerId, unrest: tc.unrest, reasons: Array.isArray(tc.unrestReasons) ? tc.unrestReasons.slice() : [], isCapital: tc.isCapital } : null,
          newCiv: nc ? { id: nc.id, name: nc.name, alive: nc.alive, bornYear: nc.bornYear, founderLeader: nc.founderLeader ?? null, predecessorId: nc.predecessorId ?? null, cityIds: nc.cityIds.slice(), cityCount: nc.cityCount, color: nc.color?.main || '' } : null,
          active: sim.getActiveCivs().length, collapseEvents: collapseEvents.length, relatedCollapse: relatedCollapse.length, independenceAtYear: sim.events.filter((e) => e.type === 'independence' && e.year === year).length,
        };
      }, { parentId: g.civId, targetCityId: g.firstSecession.targetCityId, year: g.firstSecession.year });
      assert(secede.year === g.firstSecession.year && secede.event, `이탈 이벤트 누락: ${JSON.stringify(secede.event)}`);
      assert(secede.event.title.startsWith('봉기 — ') && secede.event.title.includes(g.firstSecession.newCivName) && secede.event.title.includes(g.firstSecession.targetCityName), `봉기 제목 이상: ${secede.event.title}`);
      assert(secede.event.text.includes('한 도시를 잃고') && secede.event.text.includes(g.firstSecession.parentName) && secede.event.text.includes(g.firstSecession.newCivName), `봉기 본문 이상: ${secede.event.text}`);
      assert(secede.parent.alive === true && secede.parent.cityCount === preStep.cityCount - 1 && secede.parent.cityIds.length === preStep.cityIds.length - 1 && !secede.parent.cityIds.includes(g.firstSecession.targetCityId), `부모 잔존/도시 -1 실패: before=${JSON.stringify(preStep.cityIds)} after=${JSON.stringify(secede.parent.cityIds)}`);
      assert(preStep.cityIds.filter((id) => id !== g.firstSecession.targetCityId).every((id) => secede.parent.cityIds.includes(id)), '부모가 남은 도시를 유지하지 못함');
      assert(secede.parent.inCrisis === true, '이탈 후 부모 위기 상태 유지 실패');
      assert(secede.newCiv && secede.newCiv.alive === true && secede.newCiv.cityCount === 1 && secede.newCiv.cityIds.length === 1 && secede.newCiv.cityIds[0] === g.firstSecession.targetCityId, `새 나라 도시 1개 아님: ${JSON.stringify(secede.newCiv)}`);
      assert(secede.newCiv.founderLeader && secede.newCiv.predecessorId === null, `새 나라 founderLeader/predecessorId 이상: ${JSON.stringify(secede.newCiv)}`);
      assert(secede.target.ownerId === secede.newCiv.id && secede.target.lastOwnerId === g.civId && secede.target.unrest === 25 && secede.target.reasons.includes('새 나라의 출범'), `이탈 도시 소유/불만 이상: ${JSON.stringify(secede.target)}`);
      assertEq(secede.relatedCollapse, 0, '단일 도시 이탈과 같은 해 부모/새 나라 collapse 이벤트');
      // 같은 해 다른 문명의 탄생·정복으로 전체 활성 수는 변할 수 있으므로, 지역 계약(부모 잔존 + 새 나라 1개 창건)과 상한만 확인한다.
      assert(secede.active >= 1 && secede.active <= cr.maxActiveCivs, `이탈 후 활성 수 상한/정합 이상: ${secede.active}`);
      // 이탈 후 부모 카드: 도시 수 -1·생존·위기 배지 유지 + 지도(잔존 영토) 스크린샷
      // (직전 순위 행 클릭으로 선택된 부모 카드가 유지되므로 같은 타일을 다시 클릭해 선택 해제하지 않는다.)
      if (await page.evaluate(() => window.__worldflow.state.selectedCivId) !== g.civId) { await page.evaluate((id) => window.__worldflow.selectCiv(id), g.civId); }
      await page.waitForTimeout(500);
      const parentCard = await page.evaluate((civId) => ({ sel: window.__worldflow.state.selectedCivId, name: document.querySelector('#civ-view .civ-name')?.textContent || '', status: document.querySelector('#civ-view .civ-status-badge')?.textContent || '', cityCount: document.querySelector('#civ-view [data-f="cityCount"]')?.textContent || '', citySim: window.__worldflow.sim.getCiv(civId)?.cityCount, crisisBadge: document.querySelector('#civ-view .civ-badge.is-crisis')?.innerText.replace(/\n+/g, ' ').trim() || '' }), g.civId);
      assert(parentCard.sel === g.civId && parentCard.name === g.firstSecession.parentName && parentCard.status === '생존' && parentCard.citySim === preStep.cityCount - 1 && parentCard.cityCount === String(parentCard.citySim) && parentCard.crisisBadge.includes('분열 위기'), `이탈 후 부모 카드 이상: ${JSON.stringify(parentCard)}`);
      await page.mouse.move(720, 20); await page.waitForTimeout(100);
      await dismissToasts(page);
      await shot(page, '78-desktop-gradual-secession.png');
      out.secession = { year: secede.year, parent: { id: g.civId, name: g.firstSecession.parentName, citiesBefore: preStep.cityCount, citiesAfter: secede.parent.cityCount, alive: secede.parent.alive, stabilityBefore: preStep.stability, stabilityAfter: secede.parent.stability, inCrisis: secede.parent.inCrisis }, newCiv: secede.newCiv, city: { id: secede.target.id, name: secede.target.name, unrest: secede.target.unrest, reasons: secede.target.reasons }, event: { title: secede.event.title, text: secede.event.text, importance: secede.event.importance }, collapsesSameYear: secede.collapseEvents, relatedCollapse: secede.relatedCollapse, activeBefore: preStep.active, activeAfter: secede.active };

      // ── C. 재기 — 위기 종료·카운트 증가·안정/불만 보정·연대기 golden "재기"·배지 제거 ──
      await syncUiAfterTick(page, g.recovery.year - 1); await page.waitForTimeout(420);
      const recPre = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const c = sim.getCiv(civId); return { year: sim.year, inCrisis: c.inCrisis, crisisYears: c.crisisYears, recoveryCount: c.recoveryCount, stability: +c.stability.toFixed(2), active: sim.getActiveCivs().length, cityIds: c.cityIds.slice(), unrest: c.cityIds.map((id) => ({ id, name: sim.getCity(id)?.name || '', unrest: sim.getCity(id)?.unrest ?? null })), recoveries: sim.events.filter((e) => e.type === 'golden' && /^재기/.test(e.title || '') && e.civId === civId).length }; }, g.civId);
      assert(recPre.inCrisis === true && recPre.stability >= 36 && recPre.year === g.recovery.year - 1, `재기 직전 상태 이상: ${JSON.stringify(recPre)}`);
      await tickSim(page, 1, { waitMs: 520 });
      const recPost = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const c = sim.getCiv(civId); const ev = sim.events.find((e) => e.type === 'golden' && /^재기/.test(e.title || '') && e.civId === civId && e.year === sim.year); return { year: sim.year, alive: c.alive, inCrisis: c.inCrisis, crisisYears: c.crisisYears, recoveryCount: c.recoveryCount, stability: +c.stability.toFixed(2), active: sim.getActiveCivs().length, cityIds: c.cityIds.slice(), unrest: c.cityIds.map((id) => ({ id, name: sim.getCity(id)?.name || '', unrest: sim.getCity(id)?.unrest ?? null })), event: ev ? { id: ev.id, type: ev.type, title: ev.title, text: ev.text, importance: ev.importance, civId: ev.civId } : null, collapseEvents: sim.events.filter((e) => e.type === 'collapse' && e.year === sim.year).length }; }, g.civId);
      assert(recPost.year === g.recovery.year && recPost.alive === true && recPost.inCrisis === false && recPost.crisisYears === 0 && recPost.recoveryCount === recPre.recoveryCount + 1, `재기 상태 전환 이상: pre=${JSON.stringify({ inCrisis: recPre.inCrisis, rc: recPre.recoveryCount })} post=${JSON.stringify({ inCrisis: recPost.inCrisis, cy: recPost.crisisYears, rc: recPost.recoveryCount })}`);
      assert(recPost.stability - recPre.stability >= 4 - 0.06, `재기 안정 +4 보정 미달: ${recPre.stability}→${recPost.stability}`);
      const preUnrestById = new Map(recPre.unrest.map((u) => [u.id, u.unrest]));
      assert(recPost.unrest.every((u) => preUnrestById.has(u.id) && u.unrest <= preUnrestById.get(u.id) - 6 + 1e-6), `재기 도시 불만 -6 보정 미달: ${JSON.stringify(recPre.unrest)} → ${JSON.stringify(recPost.unrest)}`);
      assert(recPost.event && recPost.event.type === 'golden' && recPost.event.importance === 2 && recPost.event.title === `재기 — ${g.civName}, 분열의 위기를 딛고 다시 일어서다` && recPost.event.text.includes('분열의 위기를 딛고'), `재기 golden 이벤트 이상: ${JSON.stringify(recPost.event)}`);
      assertEq(recPost.collapseEvents, 0, '재기 해 collapse 이벤트');
      // 재기 연도 UI 재구축: 위기 배지/순위 칩 제거 + 연대기 재기 클릭
      await syncUiAfterTick(page, g.recovery.year); await page.waitForTimeout(480);
      const ranksAfter = await rankCrisisState(page);
      const recRow = ranksAfter.rows.find((r) => r.civId === g.civId);
      assert(recRow && recRow.hidden === true && recRow.title === '' && !recRow.aria.includes('분열 위기') && !recRow.btnTitle.includes('분열 위기'), `재기 후 순위 위기 칩 미제거: ${JSON.stringify(recRow)}`);
      const stillCrisisIds = await page.evaluate(() => window.__worldflow.sim.getActiveCivs().filter((c) => c.inCrisis).map((c) => c.id));
      assertEq(ranksAfter.visibleCrisis.slice().sort((a, b) => a - b).join(','), stillCrisisIds.slice().sort((a, b) => a - b).join(','), '재기 후 다른 위기 문명 칩 표시 정합');
      await syncUiAfterTick(page, g.recovery.year); await page.waitForTimeout(420);
      const chronRec = await page.evaluate(({ eventId, civName }) => {
        const el = document.querySelector(`#chronicle-list .chron-btn[data-event-id="${eventId}"]`);
        const recBtn = el || [...document.querySelectorAll('#chronicle-list .chron-btn')].find((b) => b.innerText.includes('재기') && b.innerText.includes(civName));
        return recBtn ? { inDom: true, eventId: recBtn.dataset.eventId, text: recBtn.innerText.replace(/\n+/g, ' | '), title: recBtn.querySelector('.chron-title')?.textContent || '' } : { inDom: false };
      }, { eventId: recPost.event.id, civName: g.civName });
      assert(chronRec.inDom && chronRec.eventId === String(recPost.event.id) && chronRec.title.includes('재기') && chronRec.title.includes(g.civName), `연대기에 재기 이벤트 누락: ${JSON.stringify(chronRec)}`);
      const recBtn = page.locator(`#chronicle-list .chron-btn[data-event-id="${recPost.event.id}"]`); await recBtn.scrollIntoViewIfNeeded(); await recBtn.click(); await page.waitForTimeout(950);
      const recUi = await page.evaluate((civId) => { const wf = window.__worldflow; const card = document.getElementById('civ-view'); const chip = document.querySelector(`#overview-view .rank-btn[data-civ-id="${civId}"] .rank-crisis`); return { sel: wf.state.selectedCivId, title: document.getElementById('overview-title').textContent, name: card.querySelector('.civ-name')?.textContent || '', status: card.querySelector('.civ-status-badge')?.textContent || '', crisisBadge: !!card.querySelector('.civ-badge.is-crisis'), rankChipHidden: chip?.hidden ?? null, rankChipTitle: chip?.title || '', rankAria: document.querySelector(`#overview-view .rank-btn[data-civ-id="${civId}"]`)?.getAttribute('aria-label') || '', z: wf.state.renderer.cam.zoom, fit: wf.state.renderer.fitZoom, activeChron: document.querySelector('#chronicle-list .chron-item.is-active')?.dataset.eventId || '', inCrisis: wf.sim.getCiv(civId)?.inCrisis, recoveryCount: wf.sim.getCiv(civId)?.recoveryCount ?? null }; }, g.civId);
      assert(recUi.sel === g.civId && recUi.title === '문명 관찰' && recUi.name === g.civName && recUi.status === '생존' && recUi.inCrisis === false && recUi.recoveryCount === recPost.recoveryCount, `재기 연대기 클릭 후 카드 이상: ${JSON.stringify(recUi)}`);
      assert(recUi.crisisBadge === false && recUi.rankChipHidden === true && recUi.rankChipTitle === '' && !recUi.rankAria.includes('분열 위기'), `재기 후 위기 배지/칩 잔존: ${JSON.stringify(recUi)}`);
      assert(recUi.activeChron === String(recPost.event.id) && Math.abs(recUi.z / recUi.fit - 1.55) < 0.05, `재기 연대기 포커스/활성 이상: ${JSON.stringify({ active: recUi.activeChron, ratio: recUi.z / recUi.fit })}`);
      await page.mouse.move(720, 20); await page.waitForTimeout(100);
      await shot(page, '77-desktop-recovery-event.png');
      out.recovery = { year: recPost.year, civ: g.civName, stability: { before: recPre.stability, after: recPost.stability }, recoveryCount: { before: recPre.recoveryCount, after: recPost.recoveryCount }, crisisYearsAfter: recPost.crisisYears, unrestBefore: recPre.unrest, unrestAfter: recPost.unrest, event: recPost.event, chronicle: chronRec.text, crisisBadgeAfter: recUi.crisisBadge, rankChipHiddenAfter: recUi.rankChipHidden, focusRatio: +(recUi.z / recUi.fit).toFixed(3) };

      // ── D. 시민 혁명 (1도시 위기 문명 → 새 정권, 활성 수 불변·색/영토 승계·계승 UI) ──
      await syncUiAfterTick(page, rev.preYear); await page.waitForTimeout(420);
      const preRev = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const c = sim.getCiv(civId); return { year: sim.year, alive: c.alive, name: c.name, inCrisis: c.inCrisis, crisisYears: c.crisisYears, stability: +c.stability.toFixed(2), cityIds: c.cityIds.slice(), cityNames: c.cityIds.map((id) => sim.getCity(id)?.name || ''), land: c.land, colorName: c.colorName, colorMain: c.color?.main || '', colorBright: c.color?.bright || '', colorDark: c.color?.dark || '', active: sim.getActiveCivs().length, totalCivs: sim.civs.length }; }, rev.oldCivId);
      assert(preRev.alive === true && preRev.inCrisis === true && preRev.cityIds.length === 1 && preRev.year === rev.preYear, `시민 혁명 직전 상태 이상: ${JSON.stringify(preRev)}`);
      await clickTile(page, 'civ', { civId: rev.oldCivId }); await page.waitForTimeout(450);
      const preRevBadge = await cardBadgeState(page);
      assert(preRevBadge.crisis && preRevBadge.crisis.visible && preRevBadge.crisis.text === `분열 위기 · ${preRev.crisisYears}년째`, `시민 혁명 직전 위기 배지 이상: ${JSON.stringify(preRevBadge.crisis)}`);
      await page.evaluate((postYear) => { const sim = window.__worldflow.sim; let g = 0; while (sim.year < postYear && g++ < 100) sim.tick(1); window.__worldflow.refreshAll(); }, rev.year);
      await page.waitForTimeout(520);
      const revState = await page.evaluate(({ oldId, newId, oldCityIds }) => {
        const sim = window.__worldflow.sim; const oldC = sim.getCiv(oldId); const nc = sim.getCiv(newId);
        let oldTilesLeft = 0, newTiles = 0; for (let i = 0; i < sim.tileOwner.length; i += 1) { if (sim.tileOwner[i] === oldId) oldTilesLeft += 1; if (sim.tileOwner[i] === newId) newTiles += 1; }
        const ev = sim.events.find((e) => e.type === 'collapse' && e.civId === oldId);
        return { year: sim.year, active: sim.getActiveCivs().length, totalCivs: sim.civs.length, old: { alive: oldC.alive, diedYear: oldC.diedYear, cause: oldC.causeOfDeath, successorIds: (oldC.successorIds || []).slice(), heirIds: (oldC.heirIds || []).slice() }, nc: nc ? { id: nc.id, name: nc.name, alive: nc.alive, bornYear: nc.bornYear, predecessorId: nc.predecessorId, founderLeader: nc.founderLeader ?? null, cityIds: nc.cityIds.slice(), cityCount: nc.cityCount, land: nc.land, colorName: nc.colorName, colorMain: nc.color?.main || '', colorBright: nc.color?.bright || '', colorDark: nc.color?.dark || '' } : null, oldTilesLeft, newTiles, cities: oldCityIds.map((id) => { const c = sim.getCity(id); return { id, ownerId: c?.ownerId, alive: c?.alive, isCapital: c?.isCapital }; }), event: ev ? { id: ev.id, type: ev.type, year: ev.year, title: ev.title, text: ev.text, importance: ev.importance, successorIds: ev.successorIds || [], heirIds: ev.heirIds || [] } : null };
      }, { oldId: rev.oldCivId, newId: rev.newCivId, oldCityIds: preRev.cityIds });
      assert(revState.year === rev.year && revState.old.alive === false && revState.old.diedYear === rev.year && revState.old.cause === '시민 혁명', `시민 혁명 미발생/사유 이상: ${JSON.stringify(revState.old)}`);
      assert(revState.nc && revState.nc.alive === true && revState.nc.bornYear === rev.year && revState.nc.predecessorId === rev.oldCivId && revState.nc.founderLeader, `새 정권 정보 이상: ${JSON.stringify(revState.nc)}`);
      assert(revState.nc.cityCount === 1 && revState.nc.cityIds.length === 1 && revState.nc.cityIds[0] === preRev.cityIds[0] && revState.oldTilesLeft === 0 && revState.newTiles === preRev.land && revState.nc.land === preRev.land, `시민 혁명 영토/도시 승계 이상: ${JSON.stringify({ oldLeft: revState.oldTilesLeft, newTiles: revState.newTiles, oldLand: preRev.land, ncLand: revState.nc.land })}`);
      assert(revState.nc.colorMain === preRev.colorMain && revState.nc.colorBright === preRev.colorBright && revState.nc.colorDark === preRev.colorDark && revState.nc.colorName === preRev.colorName, `시민 혁명 색 계승 실패: old=${JSON.stringify({ m: preRev.colorMain, n: preRev.colorName })} new=${JSON.stringify({ m: revState.nc.colorMain, n: revState.nc.colorName })}`);
      assertEq(revState.active, preRev.active, '시민 혁명 전후 활성 수 불변'); assertEq(revState.totalCivs, preRev.totalCivs + 1, '시민 혁명 총 문명 +1(활성 불변)');
      assert(revState.cities.length === 1 && revState.cities.every((c) => c.alive === true && c.ownerId === rev.newCivId && c.isCapital === true), `시민 혁명 도시 소유/수도 이상: ${JSON.stringify(revState.cities)}`);
      assert(revState.old.successorIds.join(',') === String(rev.newCivId) && revState.old.heirIds.join(',') === String(rev.newCivId), `옛 정권 successor/heir 이상: ${JSON.stringify({ s: revState.old.successorIds, h: revState.old.heirIds })}`);
      assert(revState.event && revState.event.type === 'collapse' && revState.event.importance === 3 && revState.event.year === rev.year && revState.event.title === `멸망 — ${preRev.name}, 시민 혁명으로 스러지다`, `시민 혁명 collapse 이벤트 이상: ${JSON.stringify(revState.event)}`);
      assert(revState.event.text.includes(revState.nc.name) && revState.event.text.includes('봉기한 시민군') && revState.event.text.includes('옛 정권') && revState.event.text.includes('도시와 백성') && revState.event.text.includes('땅과 건물을 그대로 이어받') && revState.event.text.includes(revState.nc.founderLeader), `시민 혁명 본문 이상: ${revState.event.text}`);
      assert(revState.event.successorIds.join(',') === String(rev.newCivId) && revState.event.heirIds.join(',') === String(rev.newCivId), 'collapse 이벤트 successor/heir id 불일치');
      const revCard = await legacyCardState(page);
      const revBadges = await cardBadgeState(page);
      assert(revCard.sel === rev.oldCivId && revCard.name === rev.oldName && revCard.status === '멸망함' && revCard.deathText.includes('시민 혁명') && revCard.deathText.includes(String(rev.year)), `시민 혁명 옛 카드 이상: ${JSON.stringify({ sel: revCard.sel, status: revCard.status, death: revCard.deathText })}`);
      assert(revCard.legacyHidden === false && revCard.legacyTitle === '땅과 백성은 이어졌습니다' && revCard.chips.length === 1 && revCard.chips[0].id === rev.newCivId && revCard.chips[0].kind === '후계', `시민 혁명 계승 블록 이상: ${JSON.stringify({ hidden: revCard.legacyHidden, chips: revCard.chips })}`);
      assert(revBadges.crisis === null, '시민 혁명 옛 카드에 위기 배지 잔존');
      await page.mouse.move(720, 20); await page.waitForTimeout(100);
      await dismissToasts(page);
      await shot(page, '79-desktop-civic-revolution.png');
      await page.click(`#civ-view .civ-legacy-chip[data-successor-id="${rev.newCivId}"]`); await page.waitForTimeout(950);
      const heirCard = await legacyCardState(page);
      assert(heirCard.sel === rev.newCivId && heirCard.status === '생존' && heirCard.lineageHidden === false && heirCard.lineageText.includes(`${preRev.name}의 후계`) && heirCard.lineageTitle.includes(preRev.name), `시민 혁명 새 정권 "○○의 후계" 배지 이상: ${JSON.stringify({ sel: heirCard.sel, status: heirCard.status, lineage: heirCard.lineageText })}`);
      await page.mouse.move(720, 20); await page.waitForTimeout(100);
      await dismissToasts(page);
      await shot(page, '79b-desktop-civic-revolution-heir.png');
      out.revolution = { year: rev.year, old: { id: rev.oldCivId, name: preRev.name, city: preRev.cityNames[0], colorName: preRev.colorName, land: preRev.land, crisisYears: preRev.crisisYears }, new: { id: rev.newCivId, name: revState.nc.name, predecessorId: revState.nc.predecessorId, founderLeader: revState.nc.founderLeader, colorName: revState.nc.colorName, cityCount: revState.nc.cityCount, land: revState.nc.land }, activeUnchanged: revState.active === preRev.active, event: { title: revState.event.title, text: revState.event.text, importance: revState.event.importance }, card: { status: revCard.status, death: revCard.deathText, legacyTitle: revCard.legacyTitle, chipKind: revCard.chips[0].kind }, heirBadge: heirCard.lineageText };

      // ── E. 여러 해 뒤 추가 이탈 & 부모 생존 ──
      await syncUiAfterTick(page, g.laterSecession.year - 1); await page.waitForTimeout(420);
      const preLater = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const p = sim.getCiv(civId); return { year: sim.year, alive: p.alive, cityIds: p.cityIds.slice(), cityCount: p.cityCount, active: sim.getActiveCivs().length }; }, g.civId);
      await tickSim(page, 1, { waitMs: 500 });
      const later = await page.evaluate(({ parentId, targetCityId, year }) => {
        const sim = window.__worldflow.sim; const p = sim.getCiv(parentId); const tc = sim.getCity(targetCityId);
        const ev = sim.events.find((e) => e.type === 'independence' && e.year === year && e.cityId === targetCityId && /^봉기/.test(e.title || '')) || null;
        const nid = ev && Array.isArray(ev.involved) ? ev.involved.find((id) => id !== parentId) : null; const nc = nid != null ? sim.getCiv(nid) : null;
        const collapseEvents = sim.events.filter((e) => e.type === 'collapse' && e.year === year);
        return { year: sim.year, event: ev ? { title: ev.title, text: ev.text, id: ev.id } : null, parent: { alive: p.alive, cityCount: p.cityCount, cityIds: p.cityIds.slice(), inCrisis: p.inCrisis }, newCiv: nc ? { id: nc.id, name: nc.name, cityCount: nc.cityCount, cityIds: nc.cityIds.slice(), founderLeader: nc.founderLeader ?? null, predecessorId: nc.predecessorId ?? null } : null, targetOwnerId: tc?.ownerId ?? null, active: sim.getActiveCivs().length, relatedCollapse: collapseEvents.filter((e) => e.civId === parentId || e.civId === nid || (e.involved || []).includes(parentId) || (e.involved || []).includes(nid)).length };
      }, { parentId: g.civId, targetCityId: g.laterSecession.targetCityId, year: g.laterSecession.year });
      assert(later.year === g.laterSecession.year && later.event && later.event.title.startsWith('봉기 — ') && later.event.title.includes(g.laterSecession.newCivName), `추가 이탈 이벤트 이상: ${JSON.stringify(later.event)}`);
      assert(later.parent.alive === true && later.parent.cityCount === preLater.cityCount - 1 && later.parent.cityIds.length === preLater.cityIds.length - 1 && !later.parent.cityIds.includes(g.laterSecession.targetCityId), `추가 이탈 후 부모 상태 이상: before=${preLater.cityCount} after=${later.parent.cityCount}`);
      assert(later.newCiv && later.newCiv.cityCount === 1 && later.newCiv.cityIds.length === 1 && later.newCiv.cityIds[0] === g.laterSecession.targetCityId && later.newCiv.predecessorId === null && later.targetOwnerId === later.newCiv.id, `추가 이탈 새 나라 이상: ${JSON.stringify(later.newCiv)}`);
      assertEq(later.relatedCollapse, 0, '추가 이탈과 같은 해 collapse 이벤트');
      assert(later.active >= 1 && later.active <= cr.maxActiveCivs, `추가 이탈 후 활성 수 상한/정합 이상: ${later.active}`);
      out.laterSecession = { year: later.year, parent: g.civName, citiesBefore: preLater.cityCount, citiesAfter: later.parent.cityCount, alive: later.parent.alive, cityCountAt1301: g.parentCityCountAt1301, parentAliveAt1301: g.parentAliveAt1301, newCiv: later.newCiv, event: later.event.title, activeBefore: preLater.active, activeAfter: later.active };

      // ── F. 활성 24 상한 — 다도시 반란 해산(즉시 붕괴 없음), 씨앗 상한 거부 (격리된 시뮬레이션 검증) ──
      const atCap = await page.evaluate(async () => {
        const cfg = await import('./js/config.js');
        const wmod = await import('./js/world.js');
        const smod = await import('./js/simulation.js');
        const s = new smod.Simulation(wmod.generateWorld(12345), { warmStartYears: 100 });
        let capYear = null; let guard = 0;
        while (s.year <= 1301 && guard < 2000) {
          if (s.getActiveCivs().length >= cfg.MAX_ACTIVE_CIVS) { capYear = s.year; break; }
          s.tick(1); guard += 1;
        }
        if (capYear == null) return { error: 'cap not reached' };
        const active = s.getActiveCivs(); const civ = active.find((c) => c.cityCount >= 2) || active[0];
        const city = civ.cityIds.map((id) => s.getCity(id)).find((c) => c && c.alive && !c.isCapital) || s.getCity(civ.cityIds[0]);
        civ.inCrisis = true; civ.crisisYears = 1; civ.stability = 18; city.unrest = 60;
        const activeBefore = s.getActiveCivs().length;
        const citiesBefore = civ.cityIds.slice();
        const collapsesBefore = s.events.filter((e) => e.type === 'collapse').length;
        const existing = s.cohorts.filter((c) => c.kind === 'rebel' && c.civId === civ.id);
        for (const c of existing) s._removeCohort(c);
        const coh = s._spawnRebel(civ, city);
        coh.state = 'working'; const cohId = coh.id;
        s._tickRebellions();
        const cohortGone = !s.getCohort(cohId);
        const collapsesAfter = s.events.filter((e) => e.type === 'collapse').length;
        let seedReason = null; let seedTile = null;
        for (let y = 0; y < s.H && !seedReason; y += 1) for (let x = 0; x < s.W && !seedReason; x += 1) {
          const v = s.getInterventionValidity('seed', { x, y });
          if (!v.ok && String(v.reason || '').includes('최대(24개)')) { seedReason = v.reason; seedTile = { x, y }; }
        }
        const provBefore = s.providence;
        const seedRes = seedTile ? s.intervene('seed', seedTile) : null;
        return {
          maxActive: cfg.MAX_ACTIVE_CIVS, capYear, civName: civ.name, cityName: city.name,
          activeBefore, activeAfter: s.getActiveCivs().length, citiesBefore, citiesAfter: civ.cityIds.slice(),
          parentAlive: civ.alive, targetStillOwned: city.ownerId === civ.id, cohortGone,
          collapsesBefore, collapsesAfter, eventCount: s.events.length,
          seedReason, seedRes: seedRes ? { ok: seedRes.ok, message: seedRes.message || '' } : null, provUnchanged: s.providence === provBefore,
        };
      });
      assert(!atCap.error && atCap.capYear != null, `24 상한 도달 실패: ${JSON.stringify(atCap)}`);
      assertEq(atCap.maxActive, 24, '상한 24'); assertEq(atCap.activeBefore, 24, '상한 도달 활성 수'); assertEq(atCap.activeAfter, 24, '해산 후 활성 수 24');
      assert(atCap.cohortGone === true && atCap.parentAlive === true && atCap.targetStillOwned === true && atCap.citiesAfter.join(',') === atCap.citiesBefore.join(','), `상한 다도시 반란 해산 계약 위반: ${JSON.stringify(atCap)}`);
      assertEq(atCap.collapsesAfter, atCap.collapsesBefore, '상한 반란 해산 시 collapse 이벤트 0');
      assert(atCap.seedReason && atCap.seedReason.includes('최대(24개)') && atCap.seedRes && atCap.seedRes.ok === false && String(atCap.seedRes.message).includes('최대(24개)') && atCap.provUnchanged, `상한 씨앗 거부 이상: ${JSON.stringify({ reason: atCap.seedReason, res: atCap.seedRes, prov: atCap.provUnchanged })}`);
      out.atCap = atCap;

      // ── G. 모바일 390×844 — 위기 순위 칩 + 문명 카드 위기 배지 가독성/레이아웃 ──
      {
        const sm = await openPage({ width: 390, height: 844, mobile: true, dpr: 2, pause: true, waitMs: 500 });
        try {
          const { page: mp, qa: mqa } = sm;
          const mtap = async (sel) => { const b = await mp.locator(sel).first().boundingBox(); if (!b) throw new Error(`tap target not found: ${sel}`); await mp.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); };
          await syncUiAfterTick(mp, g.enterYear); await mp.waitForTimeout(460);
          await mtap('.mtab[data-tab="overview"]'); await mp.waitForTimeout(420);
          const mRanks = await rankCrisisState(mp);
          const mTarget = mRanks.rows.find((r) => r.civId === g.civId);
          const mEnter = await mp.evaluate((civId) => { const sim = window.__worldflow.sim; const c = sim.getCiv(civId); return { crisisYears: c.crisisYears, active: sim.getActiveCivs().length, crisisIds: sim.getActiveCivs().filter((x) => x.inCrisis).map((x) => x.id) }; }, g.civId);
          assertEq(mRanks.rows.length, mEnter.active, '모바일 순위 행 수');
          assert(mTarget && mTarget.hidden === false && mTarget.text === '위기' && mTarget.title === '분열 위기 — 안정도가 무너져 도시들이 반란으로 이탈할 수 있습니다' && mTarget.aria.includes(', 분열 위기'), `모바일 순위 위기 칩 이상: ${JSON.stringify(mTarget)}`);
          assertEq(mRanks.visibleCrisis.slice().sort((a, b) => a - b).join(','), mEnter.crisisIds.slice().sort((a, b) => a - b).join(','), '모바일 위기 칩 문명 정합');
          await mp.locator(`#overview-view .rank-btn[data-civ-id="${g.civId}"]`).scrollIntoViewIfNeeded(); await mp.waitForTimeout(150);
          await mtap(`#overview-view .rank-btn[data-civ-id="${g.civId}"]`); await mp.waitForTimeout(950);
          await mtap('.mtab[data-tab="overview"]'); await mp.waitForTimeout(520);
          const mBadge = await cardBadgeState(mp);
          const mState = await mp.evaluate((civId) => { const card = document.getElementById('civ-view'); const panel = document.getElementById('overview-panel'); const chip = document.querySelector(`#overview-view .rank-btn[data-civ-id="${civId}"] .rank-crisis`); const r = card.getBoundingClientRect(); const pr = panel.getBoundingClientRect(); return { sel: window.__worldflow.state.selectedCivId, tab: document.body.dataset.mobileTab, name: card.querySelector('.civ-name')?.textContent || '', status: card.querySelector('.civ-status-badge')?.textContent || '', cardCrisis: !!card.querySelector('.civ-badge.is-crisis'), rankChipHidden: chip?.hidden ?? null, docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, panelOverflowX: panel.scrollWidth > panel.clientWidth + 1, cardRight: r.right, panelRight: pr.right }; }, g.civId);
          assert(mState.sel === g.civId && mState.tab === 'overview' && mState.name === g.civName && mState.status === '생존' && mState.cardCrisis === true, `모바일 위기 카드 상태 이상: ${JSON.stringify(mState)}`);
          assert(mBadge.crisis && mBadge.crisis.visible && mBadge.crisis.text === `분열 위기 · ${mEnter.crisisYears}년째` && mBadge.crisis.title === '안정도가 무너져 도시들이 반란으로 이탈할 수 있습니다', `모바일 위기 배지 이상: ${JSON.stringify(mBadge.crisis)}`);
          assert(mBadge.war && mBadge.war.visible && mBadge.order.war < mBadge.order.crisis, `모바일 배지 순서 전쟁→위기 위반: ${JSON.stringify(mBadge.badges.map((b) => b.cls))}`);
          assert(parseFloat(mBadge.crisis.fontSize) >= 9 && mBadge.crisis.rect.w >= 40 && mBadge.crisis.rect.h >= 14, `모바일 위기 배지 가독성 미달: ${JSON.stringify({ fontSize: mBadge.crisis.fontSize, rect: mBadge.crisis.rect })}`);
          assert(mState.docW <= 391 && mState.panelOverflowX === false && mBadge.crisis.rect.right <= 391, `모바일 위기 카드 가로 넘침: ${JSON.stringify({ docW: mState.docW, panelOverflowX: mState.panelOverflowX, badgeRight: mBadge.crisis.rect.right })}`);
          await mp.mouse.move(195, 20); await mp.waitForTimeout(100);
          await shot(mp, '80-mobile-crisis-badge.png');
          out.mobile = { year: g.enterYear, civ: g.civName, crisisYears: mEnter.crisisYears, badge: mBadge.crisis.text, badgeFont: mBadge.crisis.fontSize, badgeRect: mBadge.crisis.rect, rankChip: { text: mTarget.text, title: mTarget.title, rect: mTarget.rect }, docW: mState.docW, panelOverflowX: mState.panelOverflowX };
          assertClean(mqa, 'CRISIS-01 mobile');
        } finally { await sm.close(); }
      }
      assertClean(qa, 'CRISIS-01');
      metrics.crisis = out;
      return out;
    } finally { await s.close(); }
  });

  await test('CARRY-01', '위기·이탈·재기·혁명 이후 회귀 — 영토 연결성/월경지/도시 카드·계승, 관찰(건물·반란·군단·전투) 인스펙터, 차트·연대기, 1,301년 활성 24 라벨/순위/차트/FPS/힙, 모바일 390 24문명 레이아웃', async () => {
    const cr = snapshotAnalysis?.crisis;
    const g = cr?.gradualCase; const rev = cr?.revolutionCase;
    const scene = snapshotAnalysis?.multiSiegeScene;
    const ag = snapshotAnalysis?.agent;
    assert(cr && g && rev && scene && ag?.firstBuilding, `CARRY 회귀 분석 데이터 누락: ${JSON.stringify({ g: !!g, r: !!rev, scene: !!scene })}`);
    const postRebel = cr.postCrisisRebel;
    assert(postRebel && postRebel.year > g.recovery.year, `재기 이후 반란 표본 누락: ${JSON.stringify(postRebel)}`);
    const s = await openPage({ width: 1440, height: 900, pause: true, waitMs: 500 });
    try {
      const { page, qa, context } = s;
      const out = { territory: [], card: null, inspectors: {}, chart: null, late1301: null, mobile: null };
      const auditNow = () => page.evaluate(() => {
        const sim = window.__worldflow.sim; const W = sim.W; const H = sim.H; const N = W * H;
        const owner = sim.tileOwner; const ct = sim.cityTile;
        const live = sim.cities.filter((c) => c && c.alive);
        const counts = new Int32Array(sim.cities.length);
        let orphanTiles = 0, centerBad = 0, disconnected = 0, disconnectedTiles = 0, targetBad = 0, boolBad = 0, capitalExclave = 0, exclaveReasonMissing = 0, civLandMismatch = 0;
        let exclaveCount = 0, exclaveWithReason = 0, oneTileCount = 0;
        const exclaveSamples = [];
        for (let i = 0; i < N; i += 1) {
          const o = owner[i]; const ci = ct[i];
          if (o < 0) { if (ci !== -1) orphanTiles += 1; continue; }
          if (o >= sim.civs.length) { orphanTiles += 1; continue; }
          const civ = sim.civs[o]; if (!civ || !civ.alive) { orphanTiles += 1; continue; }
          if (ci < 0 || ci >= sim.cities.length) { orphanTiles += 1; continue; }
          const city = sim.cities[ci]; if (!city || !city.alive || city.ownerId !== o) { orphanTiles += 1; continue; }
          if (sim.world && sim.world.land && sim.world.land[i] !== 1) orphanTiles += 1;
          counts[ci] += 1;
        }
        for (const c of live) {
          if (c.tiles === 1) oneTileCount += 1;
          if (!Number.isInteger(c.influenceTarget) || c.influenceTarget < 10 || c.influenceTarget > 150) targetBad += 1;
          if (typeof c.isExclave !== 'boolean') boolBad += 1;
          if (c.isExclave) {
            exclaveCount += 1;
            if (c.isCapital || sim.civs[c.ownerId]?.capitalCityId === c.id) capitalExclave += 1;
            const rs = Array.isArray(c.unrestReasons) ? c.unrestReasons : [];
            const ok = rs.some((r) => typeof r === 'string' && r.startsWith('월경지'));
            if (ok) exclaveWithReason += 1; else exclaveReasonMissing += 1;
            if (exclaveSamples.length < 4) exclaveSamples.push({ id: c.id, name: c.name, owner: sim.getCiv(c.ownerId)?.name || null, tiles: c.tiles, isExclave: c.isExclave, isCapital: c.isCapital, reason: rs.find((r) => typeof r === 'string' && r.startsWith('월경지')) || rs[0] || '' });
          }
          if (c.tiles !== counts[c.id]) orphanTiles += Math.abs(c.tiles - counts[c.id]);
          const center = c.y * W + c.x;
          if (ct[center] !== c.id || owner[center] !== c.ownerId) { centerBad += 1; continue; }
          const seen = new Set([center]); const q = [center];
          while (q.length) {
            const cur = q.pop(); const x = cur % W; const y = Math.floor(cur / W);
            for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
              if (!dx && !dy) continue; const nx = x + dx; const ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
              const ni = ny * W + nx; if (seen.has(ni)) continue;
              if (ct[ni] !== c.id || owner[ni] !== c.ownerId) continue;
              seen.add(ni); q.push(ni);
            }
          }
          if (seen.size !== counts[c.id]) { disconnected += 1; disconnectedTiles += Math.max(0, counts[c.id] - seen.size); }
        }
        for (const civ of sim.getActiveCivs()) {
          let land = 0; for (const id of civ.cityIds) { const c = sim.cities[id]; if (c && c.alive && c.ownerId === civ.id) land += c.tiles; }
          if (land !== civ.land) civLandMismatch += 1;
        }
        return { year: sim.year, active: sim.getActiveCivs().length, aliveCities: live.length, centerBad, disconnected, disconnectedTiles, orphanTiles, targetBad, boolBad, capitalExclave, exclaveCount, exclaveWithReason, exclaveReasonMissing, exclaveSamples, oneTileCount, civLandMismatch };
      });
      const assertAudit = (a, label) => {
        assert(a.aliveCities > 0, `${label}: 생존 도시 0`);
        assert(a.centerBad === 0 && a.disconnected === 0 && a.disconnectedTiles === 0 && a.orphanTiles === 0, `${label}: 영토 연결/고립 조각 위반 ${JSON.stringify(a)}`);
        assert(a.targetBad === 0 && a.boolBad === 0 && a.capitalExclave === 0 && a.civLandMismatch === 0, `${label}: influenceTarget/isExclave/수도/civ.land 위반 ${JSON.stringify(a)}`);
        assert(a.active <= 24, `${label}: 활성 24 상한 초과 ${a.active}`);
      };

      // ── A. 재기 직후(682): 영토 감사 + 부모/분열 국가 카드 + 건물 인스펙터 ──
      await syncUiAfterTick(page, g.recovery.year); await page.waitForTimeout(450);
      const a682 = await auditNow(); assertAudit(a682, `${g.recovery.year} 재기 직후`); out.territory.push({ year: a682.year, active: a682.active, cities: a682.aliveCities, exclaves: a682.exclaveCount, exclaveReasonMissing: a682.exclaveReasonMissing, oneTile: a682.oneTileCount });
      const parentInfo = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const c = sim.getCiv(civId); return { name: c.name, cityCount: c.cityCount, cityIds: c.cityIds.slice(), cityNames: c.cityIds.map((id) => sim.getCity(id)?.name || ''), inCrisis: c.inCrisis, stability: +c.stability.toFixed(2) }; }, g.civId);
      await page.click(`#overview-view .rank-btn[data-civ-id="${g.civId}"]`); await page.waitForTimeout(900);
      const cardP = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const c = sim.getCiv(civId); const list = [...document.querySelectorAll('#civ-view .city-list li')].map((li) => li.innerText.replace(/\n+/g, ' ').trim()); const badge = document.querySelector('#civ-view .civ-badge.is-crisis'); return { sel: window.__worldflow.state.selectedCivId, title: document.getElementById('overview-title').textContent, name: document.querySelector('#civ-view .civ-name')?.textContent || '', status: document.querySelector('#civ-view .civ-status-badge')?.textContent || '', cityCount: document.querySelector('#civ-view [data-f="cityCount"]')?.textContent || '', citiesCount: document.querySelector('#civ-view [data-f="citiesCount"]')?.textContent || '', list, cityNames: c.cityIds.map((id) => sim.getCity(id)?.name || ''), crisisBadge: !!badge, legacyHidden: document.querySelector('#civ-view [data-f="legacy"]')?.hidden ?? null }; }, g.civId);
      assert(cardP.sel === g.civId && cardP.title === '문명 관찰' && cardP.name === parentInfo.name && cardP.status === '생존', `재기 후 부모 카드 이상: ${JSON.stringify({ sel: cardP.sel, name: cardP.name, status: cardP.status })}`);
      assert(cardP.cityCount === String(parentInfo.cityCount) && cardP.list.length === parentInfo.cityCount && parentInfo.cityNames.every((n) => cardP.list.some((row) => row.includes(n))), `재기 후 부모 도시 목록 불일치: card=${JSON.stringify(cardP.list)} sim=${JSON.stringify(parentInfo.cityNames)}`);
      assert(cardP.crisisBadge === false && cardP.legacyHidden === true, `재기 후 부모 카드 위기/계승 블록 이상: ${JSON.stringify({ crisis: cardP.crisisBadge, legacy: cardP.legacyHidden })}`);
      out.card = { year: g.recovery.year, parent: { name: cardP.name, status: cardP.status, cities: parentInfo.cityCount, cityListCount: cardP.list.length, crisisBadge: cardP.crisisBadge }, breakaway: null };
      // 분열 국가(1도시 출발)도 총람에서 선택 가능하고 카드가 열린다
      const breakawayAlive = await page.evaluate((id) => { const c = window.__worldflow.sim.getCiv(id); return c ? { alive: c.alive, name: c.name, cityCount: c.cityCount, inCrisis: c.inCrisis } : null; }, g.firstSecession.newCivId);
      if (breakawayAlive && breakawayAlive.alive) {
        await page.click('#civ-view .civ-actions [data-action="deselect"]'); await page.waitForTimeout(400);
        await page.click(`#overview-view .rank-btn[data-civ-id="${g.firstSecession.newCivId}"]`); await page.waitForTimeout(900);
        const bCard = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, name: document.querySelector('#civ-view .civ-name')?.textContent || '', status: document.querySelector('#civ-view .civ-status-badge')?.textContent || '', cityCount: document.querySelector('#civ-view [data-f="cityCount"]')?.textContent || '', lineageHidden: document.querySelector('#civ-view [data-f="lineageBadge"]')?.hidden ?? null })); 
        assert(bCard.sel === g.firstSecession.newCivId && bCard.name === breakawayAlive.name && bCard.status === '생존' && bCard.cityCount === String(breakawayAlive.cityCount) && bCard.lineageHidden === true, `분열 국가 카드 이상: ${JSON.stringify(bCard)}`);
        out.card.breakaway = { year: g.recovery.year, name: bCard.name, status: bCard.status, cities: breakawayAlive.cityCount, lineageHidden: bCard.lineageHidden };
        await page.click('#civ-view .civ-actions [data-action="deselect"]'); await page.waitForTimeout(400);
      }
      // 건물 인스펙터(재기 후): 부모 문명 도시의 실제 건물을 고배율에서 실제 클릭
      const bCands = await page.evaluate((civId) => { const sim = window.__worldflow.sim; const civ = sim.getCiv(civId); return civ.cityIds.map((id) => { const c = sim.getCity(id); const bs = sim.buildings.filter((x) => x.cityId === id && x.status !== 'ruined'); return c && bs.length ? { cityId: id, x: c.x + 0.5, y: c.y + 0.5, count: bs.length, sample: { id: bs[0].id, name: bs[0].name, status: bs[0].status } } : null; }).filter(Boolean).sort((a, b) => b.count - a.count).slice(0, 4); }, g.civId);
      let bRes = null; let bErr = null;
      for (const cand of bCands) {
        await focusWorldPoint(page, cand.x, cand.y, 5.2, 800);
        const ents = await visibleEntities(page);
        const bp = pickEntity(ents, 'building');
        if (!bp || !bp.onCanvas) continue;
        await page.mouse.click(bp.pageX, bp.pageY); await page.waitForTimeout(450);
        try {
          const { ins, details } = await assertInspectorMatches(page, 'building', bp.id, 'carry-building');
          bRes = { id: bp.id, year: g.recovery.year, city: details.subtitle || '', name: ins.name, status: ins.status, kindKey: ins.kindKey, kindLabel: ins.kindLabel };
          break;
        } catch (e) { bErr = e; }
      }
      assert(bRes, `재기 후 건물 인스펙터 표본 실패: ${bErr?.message || 'no visible building'}`);
      out.inspectors.building = bRes;
      await page.mouse.move(720, 20); await page.waitForTimeout(80);

      // ── B. 재기 후 반란 인스펙터(동적 표본: postCrisisRebel) ──
      await syncUiAfterTick(page, postRebel.year); await page.waitForTimeout(430);
      const rc = await page.evaluate((id) => { const sim = window.__worldflow.sim; const c = sim.getCohort(id); const tc = c ? sim.getCity(c.targetCityId) : null; return c ? { id: c.id, kind: c.kind, x: c.x, y: c.y, state: c.state, leaderName: c.leaderName, targetCityId: c.targetCityId, tx: tc ? tc.x : c.x, ty: tc ? tc.y : c.y, targetName: tc?.name || '' } : null; }, postRebel.id);
      assert(rc && rc.kind === 'rebel' && rc.id === postRebel.id, `재기 후 반란 코호트 누락: ${JSON.stringify({ postRebel, rc })}`);
      let rPick = null;
      const tries = [[(rc.x + rc.tx + 0.5) / 2, (rc.y + rc.ty + 0.5) / 2, 5.4], [rc.x, rc.y, 6.2], [rc.x, rc.y, 8.0]];
      for (const [fx, fy, rel] of tries) {
        await focusWorldPoint(page, fx, fy, rel, 850);
        const p = pickEntity(await visibleEntities(page), 'cohort', rc.id);
        if (p && p.onCanvas) { rPick = p; break; }
      }
      assert(rPick, `재기 후 반란 코호트가 화면에 없음: ${JSON.stringify({ id: rc.id, x: rc.x, y: rc.y })}`);
      await page.mouse.click(rPick.pageX, rPick.pageY); await page.waitForTimeout(450);
      const rIns = (await assertInspectorMatches(page, 'cohort', rc.id, 'carry-rebel')).ins;
      assert(rIns.kindKey === 'rebel' && rIns.rows.some((r) => r.label === '지도자' && r.value === rc.leaderName), `재기 후 반란 인스펙터 이상: ${JSON.stringify({ k: rIns.kindKey, rows: rIns.rows })}`);
      out.inspectors.rebel = { year: postRebel.year, cohortId: rc.id, name: rIns.name, status: rIns.status, target: rc.targetName, leader: rc.leaderName, state: rc.state };
      await page.mouse.move(720, 20); await page.waitForTimeout(80);

      // ── C. 재기 후 다수 군단/전투 장면(771): 군단·전투 인스펙터 표본 ──
      await syncUiAfterTick(page, scene.year); await page.waitForTimeout(480);
      await focusWorldPoint(page, scene.x + 0.5, scene.y + 0.5, 4.8, 1000);
      const milScene = await page.evaluate(() => { const sim = window.__worldflow.sim; return { year: sim.year, armies: sim.armies.map((a) => ({ id: a.id, name: a.name, state: a.state })), battles: sim.battles.map((b) => ({ id: b.id, armyId: b.armyId, cityId: b.cityId, progress: b.progress })) }; });
      assert(milScene.armies.length >= 2 && milScene.battles.length >= 2, `다수 군단/전투 재현 실패: ${JSON.stringify(milScene)}`);
      let aPick = null; let aIns = null;
      for (const a of milScene.armies) {
        let enc = await visibleEntities(page);
        let p = pickEntity(enc, 'army', a.id);
        if (!p || !p.onCanvas) {
          const ax = await page.evaluate((id) => { const a2 = window.__worldflow.sim.getArmy(id); return a2 ? { x: a2.x, y: a2.y } : null; }, a.id);
          if (ax) { await focusWorldPoint(page, ax.x, ax.y, 6.0, 850); enc = await visibleEntities(page); p = pickEntity(enc, 'army', a.id); }
        }
        if (p && p.onCanvas) { aPick = p; await page.mouse.click(p.pageX, p.pageY); await page.waitForTimeout(450); aIns = (await assertInspectorMatches(page, 'army', a.id, 'carry-army')).ins; break; }
      }
      assert(aPick && aIns, `군단 인스펙터 표본 실패: ${JSON.stringify(milScene.armies)}`);
      // 전투 문서는 군단/도시 클릭과 겹치므로 계약상 보조 경로(selectEntity)로 선택해 인스펙터 정합 확인(ARMY-01과 동일)
      const bt0 = milScene.battles[0];
      await page.evaluate((id) => window.__worldflow.selectEntity({ kind: 'battle', id }), bt0.id); await page.waitForTimeout(450);
      const bIns = (await assertInspectorMatches(page, 'battle', bt0.id, 'carry-battle')).ins;
      assert(bIns.kindKey === 'battle' && bIns.progress.blockHidden === false && bIns.progress.label === '공성 진행률', `전투 인스펙터 이상: ${JSON.stringify({ k: bIns.kindKey, p: bIns.progress })}`);
      out.inspectors.army = { year: milScene.year, id: aIns.id || aPick.id, name: aIns.name, status: aIns.status, kindKey: aIns.kindKey };
      out.inspectors.battle = { year: milScene.year, id: bt0.id, name: bIns.name, status: bIns.status, progressPct: bIns.progress.now };
      await page.mouse.move(720, 20); await page.waitForTimeout(80);

      // ── D. 시민 혁명 이후(829): 영토 감사 + 새 정권 후계 배지 + 차트/연대기 ──
      await syncUiAfterTick(page, rev.year + 2); await page.waitForTimeout(480);
      const a829 = await auditNow(); assertAudit(a829, `${rev.year + 2} 시민 혁명 이후`); out.territory.push({ year: a829.year, active: a829.active, cities: a829.aliveCities, exclaves: a829.exclaveCount, exclaveReasonMissing: a829.exclaveReasonMissing, oneTile: a829.oneTileCount });
      const nc829 = await page.evaluate((id) => { const sim = window.__worldflow.sim; const c = sim.getCiv(id); return c ? { alive: c.alive, name: c.name, cityCount: c.cityCount, predecessorId: c.predecessorId, inCrisis: c.inCrisis } : null; }, rev.newCivId);
      assert(nc829 && nc829.alive === true && nc829.predecessorId === rev.oldCivId, `혁명 이후 새 정권 상태 이상: ${JSON.stringify(nc829)}`);
      await page.click(`#overview-view .rank-btn[data-civ-id="${rev.newCivId}"]`); await page.waitForTimeout(900);
      const ncCard = await page.evaluate(() => ({ sel: window.__worldflow.state.selectedCivId, name: document.querySelector('#civ-view .civ-name')?.textContent || '', status: document.querySelector('#civ-view .civ-status-badge')?.textContent || '', lineageHidden: document.querySelector('#civ-view [data-f="lineageBadge"]')?.hidden ?? null, lineageText: document.querySelector('#civ-view [data-f="lineageBadge"]')?.innerText.replace(/\n+/g, ' ').trim() || '', cityCount: document.querySelector('#civ-view [data-f="cityCount"]')?.textContent || '', legacyHidden: document.querySelector('#civ-view [data-f="legacy"]')?.hidden ?? null }));
      assert(ncCard.sel === rev.newCivId && ncCard.name === nc829.name && ncCard.status === '생존' && ncCard.lineageHidden === false && ncCard.lineageText.includes(`${rev.oldName}의 후계`) && ncCard.cityCount === String(nc829.cityCount) && ncCard.legacyHidden === true, `혁명 이후 새 정권 카드/후계 배지 이상: ${JSON.stringify(ncCard)}`);
      out.card.afterRevolution = { year: rev.year + 2, name: ncCard.name, status: ncCard.status, lineage: ncCard.lineageText, cities: nc829.cityCount };
      await page.click('#civ-view .civ-actions [data-action="deselect"]'); await page.waitForTimeout(400);
      // 차트: 829년까지 누적·혁명 collapse 마커·툴팁·연대기
      const chartInfo = await page.evaluate(({ oldId, year }) => {
        const wf = window.__worldflow; const sim = wf.sim; const c = wf.state.chart;
        const majors = (c._majorEvents || []).map((m) => ({ year: m.year, type: m.event?.type, title: m.event?.title || '' }));
        const chron = [...document.querySelectorAll('#chronicle-list .chron-item')];
        return { year: sim.year, active: sim.getActiveCivs().length, historyLen: sim.history.length, geomN: c._geom?.N || 0, yearMax: c._geom?.yearMax ?? null, chartMarkers: majors.length, collapseMarkers: majors.filter((m) => m.type === 'collapse').length, revMarkers: majors.filter((m) => m.year === year && m.type === 'collapse' && /시민 혁명/.test(m.title)), label: document.getElementById('flow-canvas').getAttribute('aria-label') || '', chronDom: chron.length, chronCountText: document.getElementById('chronicle-count').textContent, chronTopYear: document.querySelector('#chronicle-list .chron-year')?.textContent || '', chronHasRev: chron.some((el) => el.innerText.includes('시민 혁명')), collapseEvents: sim.events.filter((e) => e.type === 'collapse' && e.civId === oldId).map((e) => ({ year: e.year, title: e.title, importance: e.importance })) };
      }, { oldId: rev.oldCivId, year: rev.year });
      assertEq(chartInfo.year, rev.year + 2, '혁명 이후 연도'); assertEq(chartInfo.geomN, chartInfo.historyLen, '차트 포인트 = 역사 길이'); assertEq(chartInfo.yearMax, chartInfo.year, '차트 최대 연도');
      // 차트 마커는 같은 픽셀 열(2px)의 importance 3 이벤트를 앞선 이벤트 하나만 그리므로(관찰 항목),
      // 혁명/붕괴 마커 자체보다 차트 마커 존재·누적 포인트·연대기/이벤트 정합을 확인한다.
      assert(chartInfo.chartMarkers > 0, `차트 major 마커 누락: ${JSON.stringify({ markers: chartInfo.chartMarkers })}`);
      assert(chartInfo.label.includes(`제 ${chartInfo.year}년`) && chartInfo.label.includes('생존 문명'), `차트 aria-label 이상: ${chartInfo.label.slice(0, 80)}`);
      assert(chartInfo.chronDom <= 140 && chartInfo.chronDom > 0 && /^총 [\d,]+건$/.test(chartInfo.chronCountText) && chartInfo.chronHasRev && chartInfo.collapseEvents.length === 1 && chartInfo.collapseEvents[0].importance === 3, `연대기/이벤트 이상: ${JSON.stringify(chartInfo)}`);
      const fc = await page.locator('#flow-canvas').boundingBox();
      await page.mouse.move(fc.x + fc.width * 0.6, fc.y + fc.height * 0.5); await page.waitForTimeout(230);
      const tip = await page.evaluate(() => { const t = document.getElementById('flow-tooltip'); const wr = document.getElementById('flow-wrap').getBoundingClientRect(); const tr = t.getBoundingClientRect(); return { hidden: t.hidden, text: t.innerText.replace(/\n+/g, ' | ').slice(0, 120), inside: tr.left >= wr.left && tr.right <= wr.right && tr.top >= wr.top && tr.bottom <= wr.bottom, inViewport: tr.left >= 0 && tr.top >= 0 && tr.right <= innerWidth && tr.bottom <= innerHeight }; });
      assert(tip.hidden === false && /제 \d+년/.test(tip.text) && tip.inside && tip.inViewport, `혁명 이후 차트 툴팁 이상: ${JSON.stringify(tip)}`);
      await page.mouse.move(720, 20);
      out.chart = { year: chartInfo.year, geomN: chartInfo.geomN, markers: chartInfo.chartMarkers, collapseMarkers: chartInfo.collapseMarkers, revMarkerSkippedSameColumn: chartInfo.revMarkers.length === 0, chronDom: chartInfo.chronDom, tooltip: tip.text.slice(0, 80) };

      // ── E. 1,301년 다수 문명(활성 24) — 영토/순위/차트/라벨/FPS/힙 ──
      await syncUiAfterTick(page, 1301); await page.waitForTimeout(950);
      await page.evaluate(() => { const r = window.__worldflow.state.renderer; if (r && typeof r.resetView === 'function') r.resetView(); });
      await page.waitForFunction(() => !window.__worldflow.state.renderer.tween, null, { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(650);
      const a1301 = await auditNow(); assertAudit(a1301, '1301'); out.territory.push({ year: a1301.year, active: a1301.active, cities: a1301.aliveCities, exclaves: a1301.exclaveCount, exclaveWithReason: a1301.exclaveWithReason, exclaveReasonMissing: a1301.exclaveReasonMissing, oneTile: a1301.oneTileCount });
      assert(a1301.exclaveCount > 0, `1,301년 월경지 표본 누락: ${JSON.stringify(a1301)}`);
      const late = await page.evaluate(() => {
        const wf = window.__worldflow; const sim = wf.sim; const r = wf.state.renderer; const c = wf.state.chart; const ov = document.getElementById('overview-view');
        const rows = [...document.querySelectorAll('#overview-view .rank-item')];
        const crisisRows = [...document.querySelectorAll('#overview-view .rank-item')].filter((li) => { const chip = li.querySelector('.rank-crisis'); return chip && !chip.hidden; }).map((li) => Number(li.querySelector('.rank-btn')?.dataset.civId));
        const plan = r._labelPlan;
        const rects = plan ? [...(plan.cityLabels || []).map((l) => ({ label: l.text, x: l.x, y: l.y, w: l.w, h: l.h })), ...(plan.civNames || []).map((l) => ({ label: (l.chars || []).join(''), x: l.x, y: l.y, w: l.w, h: l.h }))] : [];
        let overlaps = 0;
        for (let i = 0; i < rects.length; i += 1) for (let j = i + 1; j < rects.length; j += 1) { const a = rects[i], b = rects[j]; if (!(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y)) overlaps += 1; }
        const outOfView = rects.filter((a) => a.x < -0.5 || a.y < -0.5 || a.x + a.w > r.viewW + 0.5 || a.y + a.h > r.viewH + 0.5).length;
        return {
          year: sim.year, active: sim.getActiveCivs().length, totalCivs: sim.civs.length, dead: sim.civs.filter((x) => !x.alive).length, events: sim.events.length,
          historyLen: sim.history.length, chartN: c._geom?.N || 0, chartYearMax: c._geom?.yearMax ?? null, chartMarkers: (c._majorEvents || []).length,
          rankRows: rows.length, crisisChipIds: crisisRows, simCrisisIds: sim.getActiveCivs().filter((x) => x.inCrisis).map((x) => x.id), rankOverflowX: ov ? ov.scrollWidth > ov.clientWidth + 1 : null,
          labelTotal: rects.length, labelCity: plan ? (plan.cityLabels || []).length : 0, labelCiv: plan ? (plan.civNames || []).length : 0, labelOverlaps: overlaps, labelOutOfView: outOfView,
          docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, panelOverflow: document.getElementById('overview-panel').scrollWidth > document.getElementById('overview-panel').clientWidth + 1,
          chronDom: document.querySelectorAll('#chronicle-list .chron-item').length, overviewCivs: document.querySelector('[data-ov="civs"]')?.textContent || '', chartLabel: document.getElementById('flow-canvas').getAttribute('aria-label') || '',
        };
      });
      assertEq(late.year, 1301, '1,301년'); assertEq(late.active, 24, '1,301년 활성 24'); assert(late.totalCivs > 40 && late.dead > 20, `1,301년 문명 규모 이상: ${JSON.stringify({ total: late.totalCivs, dead: late.dead })}`);
      assertEq(late.rankRows, 24, '1,301년 순위 행 24개'); assert(late.rankOverflowX === false && late.panelOverflow === false, `1,301년 총람 가로 넘침: rank=${late.rankOverflowX}, panel=${late.panelOverflow}`);
      assertEq(late.crisisChipIds.slice().sort((a, b) => a - b).join(','), late.simCrisisIds.slice().sort((a, b) => a - b).join(','), '1,301년 위기 칩 = 위기 문명');
      assertEq(late.chartN, 1302, '1,301년 차트 포인트 1,302'); assert(late.historyLen === 1302 && late.chartYearMax === 1301 && late.chartMarkers > 0, '1,301년 차트/역사 메타 이상');
      assert(late.chartLabel.includes('제 1301년') && late.overviewCivs === '24', `1,301년 차트/총람 표기 이상: ${JSON.stringify({ label: late.chartLabel.slice(0, 60), civs: late.overviewCivs })}`);
      assert(late.labelTotal > 0 && late.labelCity > 0 && late.labelCiv > 0 && late.labelOverlaps === 0 && late.labelOutOfView === 0, `1,301년 라벨 겹침/이탈: ${JSON.stringify({ total: late.labelTotal, city: late.labelCity, civ: late.labelCiv, overlaps: late.labelOverlaps, out: late.labelOutOfView })}`);
      assert(late.chronDom <= 140 && late.docW <= 1441, `1,301년 DOM/가로 넘침: chron=${late.chronDom}, docW=${late.docW}`);
      await page.mouse.move(720, 20); await page.waitForTimeout(120);
      await shot(page, '81-desktop-carry-1301.png');
      const fps1301 = await sampleRaf(page, 1800);
      assert(fps1301.fps >= 8 && fps1301.max < 700, `1,301년 24문명 FPS 이상: ${JSON.stringify(fps1301)}`);
      const heap1301 = await getHeapAndDom(context, page);
      assert(heap1301.heapUsedMB < 130, `1,301년 힙 과다: ${heap1301.heapUsedMB}MB`);
      out.late1301 = { active: late.active, totalCivs: late.totalCivs, dead: late.dead, events: late.events, rankRows: late.rankRows, crisisChips: late.crisisChipIds.length, exclaves: a1301.exclaveCount, chartN: late.chartN, markers: late.chartMarkers, labels: { total: late.labelTotal, city: late.labelCity, civ: late.labelCiv, overlaps: late.labelOverlaps, outOfView: late.labelOutOfView }, fps: fps1301, heapUsedMB: heap1301.heapUsedMB, domNodes: heap1301.domNodes };
      assertClean(qa, 'CARRY-01 desktop');

      // ── F. 모바일 390×844 — 1,301년 활성 24 순위/카드/차트 레이아웃 ──
      {
        const sm = await openPage({ width: 390, height: 844, mobile: true, dpr: 2, pause: true, waitMs: 500 });
        try {
          const { page: mp, qa: mqa } = sm;
          const mtap = async (sel) => { const b = await mp.locator(sel).first().boundingBox(); if (!b) throw new Error(`tap target not found: ${sel}`); await mp.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); };
          await syncUiAfterTick(mp, 1301); await mp.waitForTimeout(650);
          await mtap('.mtab[data-tab="overview"]'); await mp.waitForTimeout(520);
          const mOv = await mp.evaluate(() => { const wf = window.__worldflow; const sim = wf.sim; const ov = document.getElementById('overview-view'); const rows = [...document.querySelectorAll('#overview-view .rank-item')]; const crisisRows = rows.filter((li) => { const chip = li.querySelector('.rank-crisis'); return chip && !chip.hidden; }).map((li) => Number(li.querySelector('.rank-btn')?.dataset.civId)); return { year: sim.year, active: sim.getActiveCivs().length, simCrisis: sim.getActiveCivs().filter((c) => c.inCrisis).map((c) => c.id), rankRows: rows.length, crisisRows, ovHidden: ov.hidden, ovOverflowX: ov.scrollWidth > ov.clientWidth + 1, docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, chartN: wf.state.chart._geom?.N || 0, chartW: document.getElementById('flow-canvas')?.clientWidth || 0, chartLabel: document.getElementById('flow-canvas')?.getAttribute('aria-label') || '' }; });
          assertEq(mOv.year, 1301, '모바일 1,301년'); assertEq(mOv.active, 24, '모바일 활성 24'); assertEq(mOv.rankRows, 24, '모바일 순위 행 24');
          assert(mOv.ovHidden === false && mOv.ovOverflowX === false && mOv.docW <= 391, `모바일 1,301년 총람 레이아웃 이상: ${JSON.stringify(mOv)}`);
          assertEq(mOv.crisisRows.slice().sort((a, b) => a - b).join(','), mOv.simCrisis.slice().sort((a, b) => a - b).join(','), '모바일 1,301년 위기 칩 정합');
          assert(mOv.chartN === 1302 && mOv.chartW > 0 && mOv.chartLabel.includes('제 1301년'), `모바일 1,301년 차트 이상: ${JSON.stringify({ chartN: mOv.chartN, chartW: mOv.chartW, label: mOv.chartLabel.slice(0, 50) })}`);
          const firstId = await mp.evaluate(() => Number(document.querySelector('#overview-view .rank-btn')?.dataset.civId));
          await mtap(`#overview-view .rank-btn[data-civ-id="${firstId}"]`); await mp.waitForTimeout(950);
          const selTab = await mp.evaluate(() => ({ tab: document.body.dataset.mobileTab, sel: window.__worldflow.state.selectedCivId }));
          assert(selTab.sel === firstId, `모바일 1,301년 문명 선택 실패: ${JSON.stringify(selTab)}`);
          await mtap('.mtab[data-tab="overview"]'); await mp.waitForTimeout(520);
          const mCard = await mp.evaluate((civId) => { const wf = window.__worldflow; const c = wf.sim.getCiv(civId); const card = document.getElementById('civ-view'); const panel = document.getElementById('overview-panel'); return { sel: wf.state.selectedCivId, tab: document.body.dataset.mobileTab, name: card.querySelector('.civ-name')?.textContent || '', status: card.querySelector('.civ-status-badge')?.textContent || '', cityCount: card.querySelector('[data-f="cityCount"]')?.textContent || '', statusSim: c?.alive ? '생존' : '멸망함', citySim: c?.alive ? c.cityCount : 0, panelOverflowX: panel.scrollWidth > panel.clientWidth + 1, docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, panelOverflowY: document.getElementById('panel-scroll').scrollHeight > document.getElementById('panel-scroll').clientHeight }; }, firstId);
          assert(mCard.sel === firstId && mCard.tab === 'overview' && mCard.name.length > 0 && mCard.status === mCard.statusSim && mCard.cityCount === String(mCard.citySim) && mCard.panelOverflowX === false && mCard.docW <= 391, `모바일 1,301년 문명 카드 이상: ${JSON.stringify(mCard)}`);
          await mp.mouse.move(195, 20); await mp.waitForTimeout(100);
          await shot(mp, '82-mobile-carry-1301.png');
          assertClean(mqa, 'CARRY-01 mobile');
          out.mobile = { year: 1301, active: mOv.active, rankRows: mOv.rankRows, crisisRows: mOv.crisisRows.length, chartN: mOv.chartN, chartW: mOv.chartW, card: { name: mCard.name, status: mCard.status, cities: mCard.cityCount }, docW: mCard.docW, panelOverflowX: mCard.panelOverflowX, screenshot: '82-mobile-carry-1301.png' };
        } finally { await sm.close(); }
      }
      assertClean(qa, 'CARRY-01');
      metrics.carry = out;
      return out;
    } finally { await s.close(); }
  });
}

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  fs.mkdirSync(ART_DIR, { recursive: true });
  console.log('세계의 흐름 — QA-B 브라우저 E2E 검증');
  console.log(`root=${ROOT}`);
  console.log(`playwright-core=${PLAYWRIGHT_CORE}`);
  console.log(`chrome=${CHROME_PATH}`);
  assert(fs.existsSync(CHROME_PATH), `Chrome 실행 파일 없음: ${CHROME_PATH}`);
  const srv = await startServer();
  console.log(`server=${BASE_URL} (port ${srv.port}, prefix ${REPO_PREFIX})`);
  snapshotAnalysis = await analyzeSnapshot(srv.siteDir);
  console.log(`snapshot milestones: multiWar=${JSON.stringify(snapshotAnalysis.milestones.multiWar && { year: snapshotAnalysis.milestones.multiWar.year, target: snapshotAnalysis.milestones.multiWar.targetName, wars: snapshotAnalysis.milestones.multiWar.wars })} collapse=${JSON.stringify(snapshotAnalysis.milestones.collapse && { year: snapshotAnalysis.milestones.collapse.year, name: snapshotAnalysis.milestones.collapse.name, kind: snapshotAnalysis.milestones.collapse.kind })} firstSuccessor=${JSON.stringify(snapshotAnalysis.milestones.firstSuccessorCollapse && { year: snapshotAnalysis.milestones.firstSuccessorCollapse.year, name: snapshotAnalysis.milestones.firstSuccessorCollapse.name, heirs: snapshotAnalysis.milestones.firstSuccessorCollapse.heirIds })} firstAbsorb=${JSON.stringify(snapshotAnalysis.milestones.firstAbsorbCollapse && { year: snapshotAnalysis.milestones.firstAbsorbCollapse.year, name: snapshotAnalysis.milestones.firstAbsorbCollapse.name, heirs: snapshotAnalysis.milestones.firstAbsorbCollapse.heirIds })} majorChartYear=${snapshotAnalysis.milestones.firstMajorChartYear} at1301=${JSON.stringify(snapshotAnalysis.at1301 && { events: snapshotAnalysis.at1301.events, active: snapshotAnalysis.at1301.active, dead: snapshotAnalysis.at1301.dead })}`);
  const cr = snapshotAnalysis.crisis || {};
  console.log(`snapshot crisis: cfg=${JSON.stringify(snapshotAnalysis.config)} capYear=${cr.activeCapYear} maxActive=${cr.maxActiveObserved} crises=${cr.crisisEnters?.length} recoveries=${cr.recoveries?.length} secessions=${cr.secessions?.length} revolutions=${cr.revolutions?.length} byKind=${JSON.stringify(cr.policy?.byKind)} violations=${cr.policy?.violations?.length}/${cr.policy?.secessionViolations?.length} gradual=${JSON.stringify(cr.gradualCase && { civ: cr.gradualCase.civName, enter: cr.gradualCase.enterYear, city: cr.gradualCase.enterCities, first: cr.gradualCase.firstSecession && `${cr.gradualCase.firstSecession.year}:${cr.gradualCase.firstSecession.parentName}→${cr.gradualCase.firstSecession.newCivName}(${cr.gradualCase.firstSecession.parentCityCountBefore}→${cr.gradualCase.firstSecession.parentCityCountAfter})`, later: cr.gradualCase.laterSecession && `${cr.gradualCase.laterSecession.year}:${cr.gradualCase.laterSecession.newCivName}`, rec: cr.gradualCase.recovery && `${cr.gradualCase.recovery.year}:rc${cr.gradualCase.recovery.recoveryCount}` })} revolution=${JSON.stringify(cr.revolutionCase && { year: cr.revolutionCase.year, old: cr.revolutionCase.oldName, new: cr.revolutionCase.newCivName, preCrisis: cr.revolutionCase.preState?.inCrisis, active: `${cr.revolutionCase.activeBefore}→${cr.revolutionCase.activeAfter}` })} calamityVuln=${JSON.stringify(cr.calamityVulnerableCase && { year: cr.calamityVulnerableCase.year, civ: cr.calamityVulnerableCase.civName, stab: cr.calamityVulnerableCase.stabilityBefore })} postRebel=${JSON.stringify(cr.postCrisisRebel && { year: cr.postCrisisRebel.year, id: cr.postCrisisRebel.id, state: cr.postCrisisRebel.state })} audit=${JSON.stringify(Object.fromEntries(Object.entries(cr.policyAudit || {}).map(([k, v]) => [k, { active: v.active, maxActive: v.maxActive, crises: v.crises, rec: v.recoveries, sec: v.secessions, rev: v.revolutions, byKind: v.collapsesByKind, violations: v.violationCount }])))}`);
  const ag = snapshotAnalysis.agent || {};
  console.log(`snapshot actors: start=${JSON.stringify(ag.start)} building@${ag.firstBuilding?.year}(#${ag.firstBuilding?.id} ${ag.firstBuilding?.name} ${ag.firstBuilding?.cityName}) damaged@${ag.firstDamaged?.year}(#${ag.firstDamaged?.id}) repair@${ag.firstRepair?.year}(#${ag.firstRepair?.id}) clickableRepair@${ag.clickableRepairCase?.damagedYear}→${ag.clickableRepairCase?.repairYear}(#${ag.clickableRepairCase?.id}) ruin@${ag.firstRuin?.year}(#${ag.firstRuin?.id}) roadBuild@${ag.firstRoadBuilding?.year}(#${ag.firstRoadBuilding?.id}) roadDone@${ag.firstRoadDone?.year}(#${ag.firstRoadDone?.id}) clickableBld@${ag.firstClickableBuilding?.year}(#${ag.firstClickableBuilding?.id}) clickableRoad@${ag.firstClickableRoad?.year}(#${ag.firstClickableRoad?.id}) army@${ag.firstArmy?.year}(#${ag.firstArmy?.id} ${ag.firstArmy?.leaderName}→${ag.firstArmy?.targetCityName}) siege@${ag.firstSiege?.year}(#${ag.firstSiege?.battleId} ${ag.firstSiege?.cityName}) capture@${ag.firstCapture?.year}(${ag.firstCapture?.cityName} ${ag.firstCapture?.prevOwnerName}→${ag.firstCapture?.ownerName}) rebel@${ag.firstRebel?.year}(${ag.firstRebel?.leaderName}→${ag.firstRebel?.targetCityName}) revolt@${ag.firstRebelEvent?.year}(${ag.firstRebelEvent?.newCivName}/${ag.firstRebelEvent?.founderLeader}) armyReturn@${ag.firstArmyReturning?.year} armyGone@${ag.firstArmyGone?.year}`);
  const tr = snapshotAnalysis.territory || {};
  console.log(`snapshot territory: exclave@${tr.firstExclave?.year}(${tr.firstExclave?.cityName}/${tr.firstExclave?.ownerName} ${tr.firstExclave?.reason}) exclaveRebel@${tr.exclaveRebel?.year}(${tr.exclaveRebel?.leaderName}→${tr.exclaveRebel?.targetCityName}/revolt@${tr.exclaveRebel?.revolt?.year}) siege@${tr.siege?.startYear}→${tr.siege?.captureYear}(${tr.siege?.cityName} ${tr.siege?.samples?.map((s) => s.tiles).join('→')}) archetypes=${Object.entries(snapshotAnalysis.archetypes || {}).map(([k, v]) => `${k}:${v.land}/${v.terrainHash}`).join(', ')}`);
  browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu', '--enable-precise-memory-info'],
  });
  const chromeVersion = await browser.version();
  let fatal = null;
  try {
    await testStaticAndDeploy();
    await testDesktopFunctional();
    await testLongRunAndPerf();
    await testResponsiveA11yVisual();
    await testDetailAndHeir();
    await testLiveActors();
    await testWorldAndTerritory();
    await testCrisisAndCarry();
  } catch (err) {
    fatal = String(err?.stack || err);
    console.error('\n[FATAL] 테스트 실행 중 예외:', fatal);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* ignore */ }
    await stopServer();
  }
  const endedAt = new Date();
  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const finalHashes = hashProduction();
  const changedDuringRun = SNAPSHOT_FILES.filter((rel) => JSON.stringify(snapshotHashes[rel]) !== JSON.stringify(finalHashes[rel]));
  const summary = {
    generatedAt: endedAt.toISOString(),
    startedAt: startedAt.toISOString(),
    durationSec: +((endedAt - startedAt) / 1000).toFixed(1),
    env: {
      node: process.version, platform: process.platform, chrome: chromeVersion, headless: true, viewportBase: '1440x900',
      baseUrl: BASE_URL, prefix: REPO_PREFIX, chromePath: CHROME_PATH,
      snapshotHashes, productionChangedDuringRun: changedDuringRun.length > 0, changedDuringRun,
      snapshotAnalysis,
    },
    totals: { total: results.length, passed, failed, fatal: !!fatal },
    fatal,
    metrics,
    screenshots,
    results,
  };
  fs.writeFileSync(path.join(ART_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('\n════════════════════════════════════════════════');
  console.log(`총 ${results.length}개 테스트 — 통과 ${passed} / 실패 ${failed}${fatal ? ' / 치명적 예외 1' : ''} (${summary.durationSec}s)`);
  if (failed) {
    console.log('실패 목록:');
    for (const r of results.filter((x) => x.status === 'FAIL')) {
      console.log(` - ${r.id} ${r.name}`);
      console.log(`   ${String(r.error || '').split('\n')[0]}`);
    }
  }
  if (fatal) console.log('FATAL:', fatal);
  console.log(`summary: qa/artifacts/browser/summary.json`);
  console.log(`screenshots: ${screenshots.length}개 → qa/screenshots/`);
  process.exitCode = (failed > 0 || fatal) ? 1 : 0;
}

main().catch(async (err) => {
  console.error('[QA FATAL]', err);
  try { if (browser) await browser.close(); } catch (e) { /* ignore */ }
  await stopServer();
  process.exit(2);
});

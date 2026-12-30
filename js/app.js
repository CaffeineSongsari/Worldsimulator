/**
 * 세계의 흐름 — 애플리케이션 부트스트랩 & 메인 루프 (Dev-U)
 * generateWorld → Simulation → MapRenderer → FlowChart + GameUI 를 연결한다.
 */
import {
  DEFAULT_SEED,
  WARM_START_YEARS,
  BASE_TICKS_PER_SECOND,
  SPEED_OPTIONS,
  TICK_YEARS,
  ERAS,
  INTERVENTIONS,
  TERRAIN,
  TERRAIN_META,
  WORLD_WIDTH,
  WORLD_HEIGHT,
  WORLD_ARCHETYPES,
  WORLD_ARCHETYPE_BY_KEY,
} from './config.js';
import { generateWorld } from './world.js';
import { Simulation } from './simulation.js';
import { MapRenderer } from './renderer.js';
import { makeSeed, hashSeed } from './rng.js';
import { FlowChart } from './chart.js';
import {
  GameUI, formatNumber, formatYear, escapeHtml, icon,
  readEntityDetails, describeEntityKind, normalizeEntityRef, normalizeStatusKind,
} from './ui.js';

/* ── constants ─────────────────────────────────────────────────────────── */

const UI_THROTTLE_MS = 110;        // ~9Hz DOM 갱신
const MAX_FRAME_DT = 0.25;         // 프레임당 최대 누적 시간(초) — 탭 전환/멈춤 대비
const MAX_ACCUM = 1.5;             // 누적기 상한(틱)
const SEED_MAX = 4294967296;

/* 고배율 상세 레이어 안내 (detailLevel: 0 개요 / 1 건물 / 2 +사람들) */
const DETAIL_HINT_ZOOM = 1.2;      // fit 대비 이 배율 이상 확대했는데 아직 건물이 안 보이면 1회 안내
const DETAIL_HINT_DELAY_MS = 350;  // 연속 핀치/휠로 상세 레벨까지 바로 들어가는 경우를 걸러내는 짧은 유예
const DETAIL_HINT_TEXT = '가까이 확대하면 도시의 건물과 사람들이 보입니다.';
const MAP_MODE_TEXTS = ['정치 지도', '정치 지도 · 건물', '정치 지도 · 사람들'];
const MAP_MODE_TITLES = [
  '정치 지도 — 가까이 확대하면 도시의 건물과 사람들이 보입니다',
  '정치 지도 · 건물 — 더 확대하면 도시의 사람들도 보입니다',
  '정치 지도 · 사람들 — 도시의 건물과 사람들이 보이는 배율입니다',
];

/* ── state ─────────────────────────────────────────────────────────────── */

const state = {
  seed: DEFAULT_SEED,
  worldArchetype: 'classic',
  world: null,
  sim: null,
  renderer: null,
  chart: null,
  ui: null,
  speed: 1,
  playing: true,
  activeTool: null,
  selectedCivId: null,
  selectedEntity: null,   // { kind, id } | null — 지도에서 클릭한 관찰 대상(건물·도로·사람·군단·전투)
  labelsOn: true,
  eventCursor: 0,
  shownEvents: new Set(),
  accumulator: 0,
  lastTime: 0,
  lastUiAt: 0,
  lastUiVersion: -1,
  busy: false,
  booted: false,
  rafId: 0,
  pointer: { x: 0, y: 0, type: 'mouse' },
  hoverTile: null,
  shiftDown: false,
  touchTooltipTimer: 0,
  renderErrorLogged: false,
  detailLevel: 0,
  lastRendererDetail: 0,
  detailHintShown: false, // 확대 컨텍스트 힌트는 페이지 세션당 1회만
  detailHintTimer: 0,
  lastZoomRel: 1,
};

const dom = {};

/* ── small helpers ─────────────────────────────────────────────────────── */

function normalizeSeed(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return DEFAULT_SEED;
  return Math.abs(Math.trunc(num)) % SEED_MAX;
}

function parseSeedFromUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('seed');
    if (raw == null || raw.trim() === '') return null;
    const trimmed = raw.trim();
    if (/^-?\d+$/.test(trimmed) && Number.isSafeInteger(Number(trimmed))) return normalizeSeed(Number(trimmed));
    if (typeof hashSeed === 'function') {
      const h = Number(hashSeed(trimmed));
      if (Number.isFinite(h)) return normalizeSeed(h);
    }
  } catch (err) { /* ignore */ }
  return null;
}

function normalizeArchetypeKey(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(WORLD_ARCHETYPE_BY_KEY, key) ? key : null;
}

function archetypeKeys() {
  const keys = (Array.isArray(WORLD_ARCHETYPES) ? WORLD_ARCHETYPES : [])
    .map((a) => a && normalizeArchetypeKey(a.key))
    .filter(Boolean);
  return keys.length ? keys : ['classic'];
}

/** URL의 world/archetype 파라미터에서 유효한 세계 유형 키를 읽는다. 없거나 잘못되면 null. */
function parseWorldFromUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    for (const name of ['world', 'archetype']) {
      const key = normalizeArchetypeKey(params.get(name));
      if (key) return key;
    }
  } catch (err) { /* ignore */ }
  return null;
}

/** 직전 유형을 제외한(유형이 2종 이상일 때) 무작위 세계 유형을 고른다. */
function pickRandomArchetype(excludeKey = null) {
  const all = archetypeKeys();
  const excluded = normalizeArchetypeKey(excludeKey);
  let pool = excluded ? all.filter((k) => k !== excluded) : all;
  if (pool.length === 0) pool = all;
  const idx = Math.floor(Math.random() * pool.length) % pool.length;
  return pool[idx] || 'classic';
}

function syncSeedToUrl(seed, archetype) {
  try {
    const url = new URL(window.location.href);
    const key = normalizeArchetypeKey(archetype) || normalizeArchetypeKey(state.worldArchetype) || 'classic';
    url.searchParams.set('seed', String(seed));
    url.searchParams.set('world', key);
    url.searchParams.delete('archetype');
    window.history.replaceState(null, '', url.toString());
  } catch (err) { /* file:// 등에서는 무시 */ }
}

function freshSeed() {
  try {
    const raw = makeSeed();
    if (typeof raw === 'number' && Number.isFinite(raw)) return normalizeSeed(raw);
    if (typeof raw === 'string') {
      const n = Number(raw);
      if (Number.isFinite(n) && /^\d+$/.test(raw.trim())) return normalizeSeed(n);
      if (typeof hashSeed === 'function') {
        const h = Number(hashSeed(raw));
        if (Number.isFinite(h)) return normalizeSeed(h);
      }
    }
  } catch (err) { /* fall through */ }
  try {
    const buf = new Uint32Array(1);
    window.crypto.getRandomValues(buf);
    return normalizeSeed(buf[0] || Date.now());
  } catch (err) {
    return normalizeSeed(Date.now() ^ Math.floor(Math.random() * 1e9));
  }
}

function getCiv(sim, civId) {
  if (!sim || civId == null) return null;
  if (typeof sim.getCiv === 'function') {
    const c = sim.getCiv(civId);
    if (c) return c;
  }
  return (sim.civs || []).find((c) => c && c.id === civId) || null;
}

function normalizeTile(tile, info) {
  if (tile && Number.isFinite(Number(tile.x)) && Number.isFinite(Number(tile.y))) {
    return { x: Math.floor(Number(tile.x)), y: Math.floor(Number(tile.y)) };
  }
  if (typeof tile === 'number' && Number.isFinite(tile)) {
    return { x: tile % WORLD_WIDTH, y: Math.floor(tile / WORLD_WIDTH) };
  }
  if (info && Number.isFinite(Number(info.x)) && Number.isFinite(Number(info.y))) {
    return { x: Math.floor(Number(info.x)), y: Math.floor(Number(info.y)) };
  }
  return null;
}

/* ── fit 인셋 동기화 (H-02/H-03) ───────────────────────────────────────── */

const fitInsets = { lastKey: null, raf: 0, observers: [], bound: false };

function isLandscapePhoneLayout() {
  try {
    return window.matchMedia('(max-width: 900px) and (orientation: landscape) and (max-height: 480px)').matches;
  } catch (err) { return false; }
}

/** 도크 자식의 "보일 예정" 사각형 — 페이드 전환 중에도 일관되게 판단한다. */
function dockChildRect(child) {
  if (!child || child.hidden) return null;
  const cs = getComputedStyle(child);
  if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return null;
  // 도구 활성화 직후 힌트는 페이드아웃 중 → 예약 대상에서 제외
  if (child.id === 'dock-hint' && dom.stage && dom.stage.classList.contains('has-tool')) return null;
  const rect = child.getBoundingClientRect();
  if (!(rect.width > 0.5 && rect.height > 0.5)) return null;
  return rect;
}

/**
 * 렌더러 fit 이 비켜야 할 오버레이 인셋(캔버스 CSS px)을 계산한다.
 * - 가로 모바일은 도크/배너가 월드 바깥 좌우 여백에 있으므로 0.
 * - 그 외에는 "인셋 없이 맞췄을 때 월드가 실제로 오버레이와 겹치는 경우에만" 예약해
 *   불필요하게 지도를 축소/이동하지 않는다(예: 1440×900 기본 화면은 인셋 0 → 카메라 중심 유지).
 */
function computeFitInsets() {
  const insets = { top: 0, right: 0, bottom: 0, left: 0 };
  const r = state.renderer;
  if (!r || !state.sim || !dom.canvas || !dom.stage) return insets;
  if (isLandscapePhoneLayout()) return insets;
  const cr = dom.canvas.getBoundingClientRect();
  const cw = cr.width;
  const ch = cr.height;
  if (!(cw > 1 && ch > 1)) return insets;
  const W = r.W || WORLD_WIDTH;
  const H = r.H || WORLD_HEIGHT;
  const fitMargin = Number.isFinite(r.fitMargin) ? r.fitMargin : 0.94;
  const gap = 6; // 월드와 오버레이 사이 최소 여백
  const pad = 6; // 인셋에 더하는 여유

  // 인셋(top,bottom)을 적용했을 때의 월드 상/하단 y 를 렌더러 fit 계산과 동일하게 예측
  const predict = (topInset, bottomInset) => {
    const fitH = Math.max(1, ch - topInset - bottomInset);
    const z = Math.min(cw / W, fitH / H) * fitMargin;
    const cy = topInset + fitH / 2;
    const half = (H * z) / 2;
    return { top: cy - half, bottom: cy + half };
  };

  // 1) 활성 도구 배너 → 월드 상단과 겹칠 때만 top inset
  let top = 0;
  if (dom.toolBanner && !dom.toolBanner.hidden) {
    const br = dom.toolBanner.getBoundingClientRect();
    const bannerBottom = br.bottom - cr.top;
    if (br.height > 0.5 && bannerBottom > 0 && predict(0, 0).top < bannerBottom + gap) {
      top = Math.min(ch, Math.ceil(bannerBottom + gap));
    }
  }

  // 2) 도크(보이는 힌트/독) → top inset 이 반영된 fit 에서 월드 하단이 도크에 닿을 때만 bottom inset
  let bottom = 0;
  const dockWrap = document.querySelector('.dock-wrap');
  if (dockWrap) {
    let dockTop = Infinity;
    for (const child of dockWrap.children) {
      const rc = dockChildRect(child);
      if (rc) dockTop = Math.min(dockTop, rc.top - cr.top);
    }
    if (Number.isFinite(dockTop) && predict(top, 0).bottom > dockTop - gap) {
      const cand = Math.ceil(ch - dockTop + pad);
      // 렌더러가 30% 규칙으로 인셋을 비율 축소하지 않도록 상한 유지
      const maxBottom = Math.max(0, ch - top - Math.max(64, ch * 0.3));
      bottom = Math.min(Math.max(0, cand), Math.floor(maxBottom));
    }
  }
  insets.top = top;
  insets.bottom = bottom;
  return insets;
}

function syncFitInsets() {
  const r = state.renderer;
  if (!r || typeof r.setFitInsets !== 'function') return;
  const insets = computeFitInsets();
  const key = `${insets.top},${insets.right},${insets.bottom},${insets.left}`;
  if (key === fitInsets.lastKey) return;
  fitInsets.lastKey = key;
  try {
    r.setFitInsets(insets);
  } catch (err) {
    console.error('[세계의 흐름] fit 인셋 동기화 오류:', err);
  }
  state.lastUiAt = 0;
}

function scheduleFitInsets() {
  if (fitInsets.raf) return;
  fitInsets.raf = requestAnimationFrame(() => {
    fitInsets.raf = 0;
    syncFitInsets();
  });
}

function setupFitInsetObservers() {
  if (fitInsets.bound) return;
  fitInsets.bound = true;
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => scheduleFitInsets());
    [dom.stage, dom.toolBanner, dom.dockWrap, dom.dockDock, dom.dockHint].forEach((el) => { if (el) ro.observe(el); });
    fitInsets.observers.push(ro);
  }
  // 힌트 페이드 전환 종료 후 인셋 재확인 (도구 토글 직후)
  if (dom.dockHint) dom.dockHint.addEventListener('transitionend', () => scheduleFitInsets());
  if (document.fonts) {
    try {
      if (document.fonts.ready && document.fonts.ready.then) document.fonts.ready.then(() => scheduleFitInsets()).catch(() => {});
      if (document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', () => scheduleFitInsets());
    } catch (err) { /* ignore */ }
  }
}

/* ── UI refresh (throttled) ────────────────────────────────────────────── */

function refreshAll() {
  const sim = state.sim;
  if (!sim) return;
  if (state.ui) state.ui.refresh(sim);
  if (state.chart) state.chart.update(sim, state.selectedCivId);
  state.lastUiVersion = sim.version;
  state.lastUiAt = performance.now();
}

/* ── renderer callbacks ────────────────────────────────────────────────── */

function wireRenderer() {
  const r = state.renderer;
  if (!r) return;
  r.onTileClick = (tile, info) => handleTileClick(tile, info);
  r.onTileHover = (tile, info) => handleTileHover(tile, info);
  r.onCameraChange = (info) => handleCameraChange(info);
}

/** 렌더러의 현재 상세 레벨(0/1/2). detailLevel 우선, 없으면 getDetailInfo() 로 방어적 조회. */
function readRendererDetailLevel(renderer) {
  const r = renderer || state.renderer;
  if (!r) return 0;
  const norm = (v) => Math.max(0, Math.min(2, Math.round(Number(v) || 0)));
  if (r.detailLevel != null && Number.isFinite(Number(r.detailLevel))) return norm(r.detailLevel);
  if (typeof r.getDetailInfo === 'function') {
    try {
      const info = r.getDetailInfo();
      if (info && info.level != null && Number.isFinite(Number(info.level))) return norm(info.level);
    } catch (err) { /* ignore */ }
  }
  return 0;
}

/**
 * 지도 모드 라벨/툴팁과 확대 컨텍스트 힌트를 동기화한다.
 * - 라벨: detailLevel 0 "정치 지도", 1 "정치 지도 · 건물", 2 "정치 지도 · 사람들"
 * - 힌트: 처음 확대했는데 아직 건물 레벨에 못 미쳤을 때(level 0, fit 대비 1.2× 이상) 페이지 세션당 1회 info 토스트.
 *   이미 level ≥ 1 이면(건물이 보이므로) 생략하고 다시 띄우지 않는다.
 */
function syncMapModeUi(payload) {
  const r = state.renderer;
  if (!r) return;
  const norm = (v) => Math.max(0, Math.min(2, Math.round(Number(v) || 0)));
  const hasPayloadLevel = payload && payload.detailLevel != null && Number.isFinite(Number(payload.detailLevel));
  const level = hasPayloadLevel ? norm(payload.detailLevel) : readRendererDetailLevel(r);
  if (!hasPayloadLevel) state.lastRendererDetail = level;

  let rel = NaN;
  if (payload && payload.zoom != null && Number.isFinite(Number(payload.zoom))) rel = Number(payload.zoom);
  if (!Number.isFinite(rel)) rel = (r.fitZoom > 0 && r.cam && Number.isFinite(Number(r.cam.zoom))) ? Number(r.cam.zoom) / r.fitZoom : 1;
  state.lastZoomRel = rel;

  // fit(개요) 상태에서는 매우 큰 화면에서도 기존 라벨 "정치 지도"를 유지한다.
  const atFit = Number.isFinite(rel) && rel <= 1.005;
  const displayLevel = atFit ? 0 : level;

  if (displayLevel !== state.detailLevel) {
    state.detailLevel = displayLevel;
    const text = MAP_MODE_TEXTS[displayLevel] || MAP_MODE_TEXTS[0];
    const title = MAP_MODE_TITLES[displayLevel] || MAP_MODE_TITLES[0];
    if (dom.modeLabel && dom.modeLabel.textContent !== text) dom.modeLabel.textContent = text;
    if (dom.modePill) {
      if (dom.modePill.getAttribute('title') !== title) dom.modePill.setAttribute('title', title);
      dom.modePill.dataset.detailLevel = String(displayLevel);
    }
  }

  const cancelHintTimer = () => {
    if (state.detailHintTimer) { clearTimeout(state.detailHintTimer); state.detailHintTimer = 0; }
  };
  if (state.detailHintShown) return;
  if (level >= 1) {
    // 이미 건물이 보이는 배율까지 확대했다면 안내가 필요 없다 (이후에도 재표시하지 않음)
    cancelHintTimer();
    state.detailHintShown = true;
    return;
  }
  if (!(rel >= DETAIL_HINT_ZOOM) || state.busy || !state.sim || !state.ui) {
    // 확대 상태가 아니게 되면(전체 보기 복귀 등) 아직 안내 전이면 예약을 취소한다
    cancelHintTimer();
    return;
  }
  if (state.detailHintTimer) return;
  // 연속 핀치/휠/줌 버튼으로 상세 레벨까지 한 번에 들어가는 경우를 위해 잠시 기다렸다가
  // 여전히 건물이 보이지 않는 배율이면 그때 한 번만 안내한다.
  state.detailHintTimer = setTimeout(() => {
    state.detailHintTimer = 0;
    if (state.detailHintShown || state.busy || !state.sim || !state.ui) return;
    if (state.detailLevel >= 1 || readRendererDetailLevel(state.renderer) >= 1) { state.detailHintShown = true; return; }
    if (!(state.lastZoomRel >= DETAIL_HINT_ZOOM)) return;
    state.detailHintShown = true;
    state.ui.toast(DETAIL_HINT_TEXT, 'info', { title: '지도 확대', duration: 4600 });
  }, DETAIL_HINT_DELAY_MS);
}

function handleCameraChange(info) {
  let zoom = 1;
  let detailLevel = null;
  if (typeof info === 'number') zoom = info;
  else if (info && Number.isFinite(Number(info.zoom))) {
    zoom = Number(info.zoom);
    if (info.detailLevel != null && Number.isFinite(Number(info.detailLevel))) detailLevel = Number(info.detailLevel);
  } else if (info && Number.isFinite(Number(info.scale))) zoom = Number(info.scale);
  if (!Number.isFinite(zoom) || zoom <= 0) zoom = 1;
  const pct = Math.round(zoom * 100);
  if (dom.zoomLevel && dom.zoomLevel.textContent !== `${pct}%`) dom.zoomLevel.textContent = `${pct}%`;
  syncMapModeUi(detailLevel != null ? { zoom, detailLevel } : { zoom });
}

/* ── event ingestion (eventCursor) ─────────────────────────────────────── */

function handleNewEvents(newEvents) {
  const sim = state.sim;
  if (!sim || !newEvents || newEvents.length === 0) return;
  const fresh = [];
  for (const ev of newEvents) {
    if (!ev) continue;
    if (state.shownEvents.has(ev.id)) continue;
    state.shownEvents.add(ev.id);
    fresh.push(ev);
  }
  if (fresh.length === 0) return;
  if (state.renderer && typeof state.renderer.handleEvents === 'function') {
    try { state.renderer.handleEvents(fresh); } catch (err) { console.error('[세계의 흐름] 시각 효과 처리 오류:', err); }
  }
  if (state.ui) state.ui.addEvents(fresh, sim);
}

/** sim.events 에 새로 추가된 사건을 정확히 한 번씩 처리한다. */
function drainEvents() {
  const sim = state.sim;
  if (!sim) return;
  const events = Array.isArray(sim.events) ? sim.events : [];
  if (state.eventCursor > events.length) {
    state.eventCursor = events.length;
    return;
  }
  if (events.length === state.eventCursor) return;
  const fresh = events.slice(state.eventCursor);
  state.eventCursor = events.length;
  handleNewEvents(fresh);
}

/* ── selection & focus ─────────────────────────────────────────────────── */

/** 렌더러의 선택 엔티티 강조를 동기화한다(구버전 렌더러는 조용히 무시). */
function syncRendererEntitySelection(ref) {
  const r = state.renderer;
  if (!r || typeof r.setSelectedEntity !== 'function') return;
  try { r.setSelectedEntity(ref ? { kind: ref.kind, id: ref.id } : null); } catch (err) { console.error('[세계의 흐름] 엔티티 선택 동기화 오류:', err); }
}

function selectEntity(rawEntity, opts = {}) {
  const sim = state.sim;
  if (!sim) return;
  const ref = normalizeEntityRef(rawEntity);
  if (!ref) return;
  const prev = state.selectedEntity;
  const same = !!(prev && prev.kind === ref.kind && prev.id === ref.id);
  state.selectedEntity = { kind: ref.kind, id: ref.id };
  state.selectedCivId = null;
  const r = state.renderer;
  if (r) {
    if (typeof r.setSelectedCiv === 'function') {
      try { r.setSelectedCiv(null); } catch (err) { console.error('[세계의 흐름] 선택 동기화 오류:', err); }
    }
    syncRendererEntitySelection(state.selectedEntity);
  }
  if (state.ui) state.ui.setSelectedEntity({ kind: ref.kind, id: ref.id }, sim);
  if (!same || opts.source === 'ui') state.hoverTile = null;
  refreshAll();
}

function selectCiv(civId, opts = {}) {
  const sim = state.sim;
  if (!sim) return;
  const { focus = false, source = 'ui' } = opts;
  const next = civId == null ? null : civId;
  if (next != null && !getCiv(sim, next)) return;
  // 문명 선택/해제·총람 복귀 시 엔티티 인스펙터 선택을 해제한다.
  const hadEntity = state.selectedEntity != null;
  if (hadEntity) {
    state.selectedEntity = null;
    syncRendererEntitySelection(null);
  }
  const changed = state.selectedCivId !== next;
  state.selectedCivId = next;
  if (state.renderer && typeof state.renderer.setSelectedCiv === 'function') {
    try { state.renderer.setSelectedCiv(next); } catch (err) { console.error('[세계의 흐름] 선택 동기화 오류:', err); }
  }
  if (state.ui) state.ui.setSelectedCiv(next, sim);
  if (focus && next != null) focusCivCapital(next, 1.35);
  if (next != null && (source === 'overview' || source === 'legend' || source === 'chronicle')) {
    if (state.ui) state.ui.closeMobilePanel();
  }
  if (changed || hadEntity) state.hoverTile = null; // 도구 유효성/툴팁 갱신
  refreshAll();
}

function focusCivCapital(civId, zoom = 1.4) {
  const sim = state.sim;
  if (!sim) return;
  const civ = getCiv(sim, civId);
  if (!civ) return;
  let x = Number.isFinite(civ.capitalX) ? civ.capitalX : NaN;
  let y = Number.isFinite(civ.capitalY) ? civ.capitalY : NaN;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    const cap = typeof sim.getCity === 'function' ? sim.getCity(civ.capitalCityId) : null;
    if (cap && Number.isFinite(cap.x) && Number.isFinite(cap.y)) { x = cap.x; y = cap.y; }
  }
  if (Number.isFinite(x) && Number.isFinite(y) && state.renderer && typeof state.renderer.focusOn === 'function') {
    try { state.renderer.focusOn(x, y, zoom); } catch (err) { console.error('[세계의 흐름] 시선 이동 오류:', err); }
  }
  if (state.ui) state.ui.closeMobilePanel();
}

const ENTITY_DETAIL_KINDS = new Set(['building', 'road', 'cohort']);

/**
 * 인스펙터 '위치로 이동' 배율(fit 기준 상대배율).
 * 건물/도로/코호트/반란은 상세 레벨이 보이도록 4.6, 군단/전투는 3.0을 기본으로 하되
 * 작은 뷰포트(가로 모바일 등)에서도 건물 레벨(level 1) 이상이 보이도록 보정하고
 * 렌더러의 최소/최대 배율 범위 안으로 클램프한다.
 */
function entityFocusZoom(kind) {
  const r = state.renderer;
  const detailed = ENTITY_DETAIL_KINDS.has(kind);
  let rel = detailed ? 4.6 : 3.0;
  if (r) {
    try {
      const fit = Number(r.fitZoom) || 0;
      if (fit > 0) {
        let bThr = 9.2;
        if (typeof r.getDetailInfo === 'function') {
          const info = r.getDetailInfo();
          const bt = info && Number(info.buildingThreshold);
          if (Number.isFinite(bt) && bt > 0) bThr = bt;
        }
        if (detailed) {
          const need = (bThr * 1.12) / fit;
          if (need > rel) rel = need;
        }
        const minRel = Number(r.minZoom) > 0 ? Number(r.minZoom) / fit : 1;
        const maxRel = Number(r.maxZoom) > 0 ? Number(r.maxZoom) / fit : 9;
        rel = Math.max(minRel, Math.min(maxRel * 0.98, rel));
      }
    } catch (err) { /* ignore */ }
  }
  return rel;
}

function focusEntityAt(kind, x, y) {
  const r = state.renderer;
  const nx = Number(x);
  const ny = Number(y);
  if (!r || typeof r.focusOn !== 'function' || !Number.isFinite(nx) || !Number.isFinite(ny)) return;
  try { r.focusOn(nx, ny, entityFocusZoom(kind)); } catch (err) { console.error('[세계의 흐름] 시선 이동 오류:', err); }
}

function handleChronicleClick(ev) {
  const sim = state.sim;
  if (!ev || !sim) return;
  let x = Number.isFinite(Number(ev.x)) ? Number(ev.x) : NaN;
  let y = Number.isFinite(Number(ev.y)) ? Number(ev.y) : NaN;
  if ((!Number.isFinite(x) || !Number.isFinite(y)) && ev.cityId != null) {
    const city = typeof sim.getCity === 'function' ? sim.getCity(ev.cityId) : null;
    if (city && Number.isFinite(city.x) && Number.isFinite(city.y)) { x = city.x; y = city.y; }
  }
  let civId = ev.civId;
  if (civId == null && Array.isArray(ev.involved) && ev.involved.length) civId = ev.involved[0];
  if (civId != null && getCiv(sim, civId)) {
    // selectCiv 가 엔티티 인스펙터 선택 해제 + 렌더러 선택 해제까지 동기화한다.
    selectCiv(civId, { source: 'chronicle' });
  } else if (state.selectedEntity != null) {
    // 문명과 무관한 사건을 클릭해도 인스펙터는 닫고 총람으로 돌아간다.
    selectCiv(null, { source: 'chronicle' });
  }
  if (Number.isFinite(x) && Number.isFinite(y) && state.renderer && typeof state.renderer.focusOn === 'function') {
    try { state.renderer.focusOn(x, y, 1.55); } catch (err) { /* ignore */ }
  }
  if (state.ui) state.ui.closeMobilePanel();
  state.hoverTile = null;
  refreshAll();
}

/* ── map tile interactions ─────────────────────────────────────────────── */

function handleTileClick(tileRaw, info) {
  const sim = state.sim;
  const tile = normalizeTile(tileRaw, info);
  if (!sim || !tile) return;
  const target = { x: tile.x, y: tile.y };

  if (state.activeTool) {
    const tool = INTERVENTIONS[state.activeTool];
    if (!tool) { setActiveTool(null); return; }
    const prov = Math.floor(Number(sim.providence) || 0);
    if (prov < tool.cost) {
      state.ui.toast(
        `섭리가 부족합니다. ${tool.name}에는 섭리 ${tool.cost}이(가) 필요하지만 지금은 ${prov}뿐입니다.`,
        'warning',
        { title: '섭리 부족' },
      );
      return;
    }
    let validity = { ok: true };
    if (typeof sim.getInterventionValidity === 'function') {
      try { validity = sim.getInterventionValidity(state.activeTool, target) || { ok: true }; } catch (err) { validity = { ok: true }; }
    }
    if (!validity.ok) {
      state.ui.toast(validity.reason || '여기에는 그 섭리를 내릴 수 없습니다.', 'error', { title: tool.name });
      state.hoverTile = null;
      refreshAll();
      return;
    }
    let result = null;
    try {
      result = sim.intervene(state.activeTool, target);
    } catch (err) {
      console.error('[세계의 흐름] intervene 처리 오류:', err);
      result = { ok: false, message: '개입을 처리하지 못했습니다.' };
    }
    drainEvents();
    if (result && result.event && !state.shownEvents.has(result.event.id)) {
      handleNewEvents([result.event]);
    }
    if (result && result.ok) {
      state.ui.toast(result.message || `${tool.name}의 힘이 세계에 스며들었습니다.`, 'success', { title: tool.name });
      setActiveTool(null);
    } else {
      state.ui.toast((result && result.message) || validity.reason || '섭리를 내릴 수 없습니다.', 'error', { title: tool.name });
    }
    state.hoverTile = null;
    refreshAll();
    return;
  }

  // 도구 없음: info.entity 가 있으면 문명 선택보다 우선해 관찰 대상으로 선택한다.
  const entity = info ? normalizeEntityRef(info.entity) : null;
  if (entity) {
    selectEntity(entity, { source: 'map' });
    return;
  }

  // 도구 없음 · 엔티티 없음: 타일 소유 문명 선택 / 무주지·바다는 선택 해제
  let civId = null;
  if (typeof sim.getCivAtTile === 'function') {
    try {
      const c = sim.getCivAtTile(tile.x, tile.y);
      civId = c == null ? null : (typeof c === 'object' ? c.id : c);
    } catch (err) { civId = null; }
  } else if (info && info.civ != null) {
    civId = typeof info.civ === 'object' ? info.civ.id : info.civ;
  }
  if (civId == null || !getCiv(sim, civId)) {
    if (state.selectedCivId != null || state.selectedEntity != null) selectCiv(null, { source: 'map' });
    return;
  }
  const wantsFocus = state.shiftDown || (info && info.shiftKey === true);
  if (civId === state.selectedCivId && !wantsFocus) {
    selectCiv(null, { source: 'map' }); // 같은 문명 재클릭 → 선택 해제
    return;
  }
  selectCiv(civId, { focus: wantsFocus, source: 'map' });
}

/** 지도 호버 툴팁용 엔티티 요약(제목·상태·핵심 1~2행). 엔티티가 사라졌으면 빈 문자열. */
function buildEntityTooltipHtml(sim, entity) {
  if (!entity) return '';
  const d = readEntityDetails(sim, entity.kind, entity.id);
  if (!d) return '';
  const meta = describeEntityKind(sim, entity.kind, entity.id, d);
  const civ = d.civId != null ? getCiv(sim, d.civId) : null;
  const rawCol = typeof d.color === 'string' ? d.color.trim() : '';
  const col = (/^#[0-9a-fA-F]{3,8}$/.test(rawCol) && rawCol) || (civ && civ.color && civ.color.main) || '#8fa3ad';
  const sk = normalizeStatusKind(d.statusKind);
  let html = `<div class="tt-head"><span class="tt-dot" style="--c:${escapeHtml(col)}"></span><span class="tt-title">${escapeHtml(d.title || meta.label)}</span><span class="tt-badge">${escapeHtml(meta.label)}</span></div>`;
  if (d.subtitle) html += `<div class="tt-sub">${escapeHtml(d.subtitle)}</div>`;
  const rows = [];
  if (d.status) rows.push(`<div class="tt-row"><span>상태</span><strong class="tt-status is-${sk}">${escapeHtml(d.status)}</strong></div>`);
  for (const r of (Array.isArray(d.rows) ? d.rows : []).filter(Boolean).slice(0, 2)) {
    rows.push(`<div class="tt-row"><span>${escapeHtml(r.label ?? '')}</span><strong>${escapeHtml(r.value ?? '')}</strong></div>`);
  }
  if (rows.length) html += `<div class="tt-rows">${rows.join('')}</div>`;
  return html;
}

/** 활성 도구의 유효성 안내 줄(기존 도구 툴팁과 동일 문구/클래스). */
function buildToolValidityHtml(sim, x, y) {
  if (!state.activeTool || !INTERVENTIONS[state.activeTool]) return '';
  const tool = INTERVENTIONS[state.activeTool];
  let v = { ok: false, reason: '' };
  if (typeof sim.getInterventionValidity === 'function') {
    try { v = sim.getInterventionValidity(state.activeTool, { x, y }) || v; } catch (err) { v = { ok: false, reason: '' }; }
  }
  const provNow = Math.floor(Number(sim.providence) || 0);
  const provEnough = provNow >= tool.cost;
  let text;
  let okCls;
  if (!provEnough) {
    okCls = 'is-bad';
    text = `섭리가 부족합니다 (필요 ${tool.cost} · 현재 ${provNow}).`;
  } else if (v.ok) {
    okCls = 'is-ok';
    text = `${tool.name}을(를) 내릴 수 있습니다. 클릭해 개입하세요.`;
  } else {
    okCls = 'is-bad';
    text = v.reason || '여기에는 이 섭리를 내릴 수 없습니다.';
  }
  return `<div class="tt-valid ${okCls}">${icon(v.ok && provEnough ? 'check' : 'info')}<span>${escapeHtml(text)}</span></div>`;
}

function handleTileHover(tileRaw, info) {
  const sim = state.sim;
  const world = state.world;
  const tile = normalizeTile(tileRaw, info);
  if (!sim || !world || !tile) {
    state.hoverTile = null;
    if (state.ui) state.ui.hideMapTooltip();
    return;
  }
  const { x, y } = tile;
  const entity = info ? normalizeEntityRef(info.entity) : null;
  // 같은 타일이라도 그 위의 엔티티가 바뀌면 툴팁을 갱신한다.
  const key = entity ? `${x},${y}|${entity.kind}:${entity.id}` : `${x},${y}`;
  if (state.hoverTile === key) {
    if (state.ui) state.ui.positionMapTooltip(state.pointer.x, state.pointer.y);
    return;
  }
  state.hoverTile = key;

  let html = '';
  let entityShown = false;
  if (entity) {
    const entHtml = buildEntityTooltipHtml(sim, entity);
    if (entHtml) {
      html = entHtml;
      entityShown = true;
    }
  }

  if (!entityShown) {
    const idx = y * WORLD_WIDTH + x;
    let terrainId = TERRAIN.GRASSLAND;
    if (world.terrain && idx >= 0 && idx < world.terrain.length) terrainId = world.terrain[idx];
    const terrain = TERRAIN_META[terrainId] || { name: '알 수 없는 땅', land: true };
    const isWater = terrain.land === false || terrainId === TERRAIN.DEEP_OCEAN || terrainId === TERRAIN.OCEAN || terrainId === TERRAIN.COAST;

    let city = info && info.city && typeof info.city === 'object' ? info.city : null;
    let civId = info && info.civ != null ? (typeof info.civ === 'object' ? info.civ.id : info.civ) : null;
    if (city == null && typeof sim.getCityAtTile === 'function') {
      try { city = sim.getCityAtTile(x, y, 2.2) || null; } catch (err) { city = null; }
    }
    if (civId == null && typeof sim.getCivAtTile === 'function') {
      try {
        const c = sim.getCivAtTile(x, y);
        civId = c == null ? null : (typeof c === 'object' ? c.id : c);
      } catch (err) { civId = null; }
    }
    const cityAlive = !!(city && (city.alive !== false) && city.ownerId != null);
    if (cityAlive && civId == null) civId = city.ownerId;
    let civ = civId != null ? getCiv(sim, civId) : null;
    if (cityAlive && city.ownerId != null) {
      const owner = getCiv(sim, city.ownerId);
      if (owner) civ = owner;
    }

    if (city && cityAlive) {
      const cCiv = civ || getCiv(sim, city.ownerId);
      const color = (cCiv && cCiv.color && cCiv.color.main) || '#8fa3ad';
      const isCap = !!cCiv && (city.id === cCiv.capitalCityId || city.isCapital === true);
      html += `<div class="tt-head"><span class="tt-dot" style="--c:${escapeHtml(color)}"></span><span>${escapeHtml(city.name || '이름 없는 도시')}</span>${isCap ? '<span class="tt-badge">수도</span>' : ''}</div>`;
      html += `<div class="tt-sub">${escapeHtml(cCiv ? cCiv.name : '주인 없는 도시')}${cCiv ? ` · ${escapeHtml((ERAS[cCiv.era] || ERAS[0]).name)}` : ''}</div>`;
      html += `<div class="tt-rows">
        <div class="tt-row"><span>인구</span><strong>${escapeHtml(formatNumber(city.pop || 0))}</strong></div>
        <div class="tt-row"><span>도시 연혁</span><strong>${Number.isFinite(city.foundedYear) ? `${escapeHtml(formatYear(city.foundedYear))} 건설` : '알 수 없음'}</strong></div>
        <div class="tt-row"><span>지형</span><strong>${escapeHtml(terrain.name)}</strong></div>
      </div>`;
    } else if (civ) {
      const color = (civ.color && civ.color.main) || '#8fa3ad';
      html += `<div class="tt-head"><span class="tt-dot" style="--c:${escapeHtml(color)}"></span><span>${escapeHtml(civ.name)}</span></div>`;
      html += `<div class="tt-sub">${escapeHtml((ERAS[civ.era] || ERAS[0]).name)} · ${escapeHtml(civ.traitLabel || '기질 미상')}${civ.alive === false ? ' · 멸망한 문명의 옛 땅' : ''}</div>`;
      html += `<div class="tt-rows">
        <div class="tt-row"><span>인구</span><strong>${escapeHtml(formatNumber(civ.pop || 0))}</strong></div>
        <div class="tt-row"><span>도시</span><strong>${Math.round(Number(civ.cityCount) || 0)}곳</strong></div>
        <div class="tt-row"><span>지형</span><strong>${escapeHtml(terrain.name)}</strong></div>
      </div>`;
    } else {
      const label = isWater ? '바다' : '무주지';
      const suit = isWater ? '—' : `${Math.round((world.suitability ? Number(world.suitability[idx]) || 0 : 0) * 100)}%`;
      html += `<div class="tt-head">${icon(isWater ? 'flow' : 'seed')}<span>${escapeHtml(terrain.name)}</span><span class="tt-badge">${label}</span></div>`;
      html += `<div class="tt-sub">${isWater ? '어떤 문명도 이 물결을 다스리지 못합니다.' : '아직 어떤 문명의 깃발도 꽂히지 않은 땅입니다.'}</div>`;
      html += `<div class="tt-rows">
        <div class="tt-row"><span>지형</span><strong>${escapeHtml(terrain.name)}</strong></div>
        <div class="tt-row"><span>거주 적합도</span><strong>${suit}</strong></div>
      </div>`;
    }
  }

  html += buildToolValidityHtml(sim, x, y);

  if (state.ui) {
    state.ui.showMapTooltip(html);
    state.ui.positionMapTooltip(state.pointer.x, state.pointer.y);
  }
}

/* ── tools ─────────────────────────────────────────────────────────────── */

function setActiveTool(toolId, opts = {}) {
  const sim = state.sim;
  if (!sim) return;
  if (toolId == null || !INTERVENTIONS[toolId]) {
    if (state.activeTool == null) return;
    state.activeTool = null;
    if (state.renderer && typeof state.renderer.setActiveTool === 'function') {
      try { state.renderer.setActiveTool(null); } catch (err) { /* ignore */ }
    }
    if (state.ui) {
      state.ui.showToolBanner(null);
      state.ui.syncTools(sim, null);
    }
    state.hoverTile = null;
    if (opts.announce !== false && state.ui && state.activeTool == null) state.ui.announce('섭리 도구를 취소했습니다.');
    syncFitInsets();
    scheduleFitInsets();
    refreshAll();
    return;
  }
  const tool = INTERVENTIONS[toolId];
  const prov = Math.floor(Number(sim.providence) || 0);
  if (prov < tool.cost) {
    state.ui.toast(
      `섭리가 부족합니다. ${tool.name}에는 섭리 ${tool.cost}이(가) 필요하지만 지금은 ${prov}뿐입니다.`,
      'warning',
      { title: '섭리 부족' },
    );
    state.ui.syncTools(sim, state.activeTool);
    return;
  }
  state.activeTool = toolId;
  if (state.renderer && typeof state.renderer.setActiveTool === 'function') {
    try { state.renderer.setActiveTool(toolId); } catch (err) { console.error('[세계의 흐름] 도구 동기화 오류:', err); }
  }
  state.ui.showToolBanner(toolId);
  state.ui.syncTools(sim, toolId);
  state.ui.closeMobilePanel();
  state.ui.hideMapTooltip();
  state.hoverTile = null;
  state.ui.announce(`${tool.name} 도구를 선택했습니다. ${tool.hint || ''}`);
  syncFitInsets();
  scheduleFitInsets();
  refreshAll();
}

function toggleTool(toolId) {
  if (state.activeTool === toolId) setActiveTool(null);
  else setActiveTool(toolId);
}

function cancelTool() {
  if (state.activeTool != null) setActiveTool(null);
}

/* ── playback controls ─────────────────────────────────────────────────── */

function setPlaying(next) {
  const was = state.playing;
  state.playing = !!next;
  state.accumulator = 0;
  state.lastTime = performance.now();
  if (state.ui) state.ui.setPlayState(state.playing, state.speed);
  if (was !== state.playing) refreshAll();
}

function togglePlay() {
  setPlaying(!state.playing);
}

function setSpeed(speed) {
  const s = Number(speed);
  if (!SPEED_OPTIONS.includes(s)) return;
  state.speed = s;
  state.lastTime = performance.now();
  if (state.ui) state.ui.setPlayState(state.playing, state.speed);
}

function zoomBy(factor) {
  if (state.renderer && typeof state.renderer.zoomBy === 'function') {
    try { state.renderer.zoomBy(factor); } catch (err) { console.error('[세계의 흐름] 확대 오류:', err); }
  }
}

function resetView() {
  if (state.renderer && typeof state.renderer.resetView === 'function') {
    try { state.renderer.resetView(); } catch (err) { console.error('[세계의 흐름] 시점 초기화 오류:', err); }
  }
}

function setLabels(on, announce = true) {
  state.labelsOn = !!on;
  if (state.renderer && typeof state.renderer.setShowLabels === 'function') {
    try { state.renderer.setShowLabels(state.labelsOn); } catch (err) { /* ignore */ }
  }
  const btn = dom.btnLabels;
  if (btn) {
    btn.setAttribute('aria-pressed', state.labelsOn ? 'true' : 'false');
    btn.innerHTML = `${icon(state.labelsOn ? 'tag' : 'eye-off', 'icon-sm')}<span>라벨</span>`;
    btn.title = state.labelsOn ? '문명·도시 이름 라벨 숨기기 (L)' : '문명·도시 이름 라벨 표시 (L)';
  }
  if (announce && state.ui) state.ui.announce(state.labelsOn ? '지도 라벨을 표시합니다.' : '지도 라벨을 숨깁니다.');
}

/* ── world loading ─────────────────────────────────────────────────────── */

function paintDelay(ms = 40) {
  return new Promise((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve, ms));
  });
}

async function newWorld() {
  if (state.busy) return;
  let seed = freshSeed();
  if (seed === state.seed) seed = normalizeSeed(seed + 7919 + Math.floor(Math.random() * 1000));
  const archetype = pickRandomArchetype(state.worldArchetype);
  await loadWorld(seed, { reason: 'new', archetype, loadingText: '새로운 세계를 빚는 중…' });
}

async function loadWorld(seed, opts = {}) {
  if (state.busy) return;
  state.busy = true;
  const isFirst = !state.booted;
  const requestedArchetype = normalizeArchetypeKey(opts.archetype)
    || normalizeArchetypeKey(state.worldArchetype)
    || 'classic';
  const ui = state.ui;
  if (ui) {
    ui.hideFatal();
    ui.hideMapTooltip();
    ui.setNewWorldBusy(true);
    ui.setLoading(true, opts.loadingText || (isFirst ? '세계를 빚는 중…' : '새로운 세계를 빚는 중…'));
  }
  // 로딩 오버레이가 화면에 그려질 틈을 준다 (무거운 동기 생성 전).
  await paintDelay(isFirst ? 30 : 50);

  let world = null;
  let sim = null;
  let resolvedArchetype = requestedArchetype;
  try {
    world = generateWorld(seed, { archetype: requestedArchetype });
    if (!world) throw new Error('generateWorld 가 세계를 반환하지 않았습니다.');
    // 구버전/부분 구현 world.js 방어: 유형 메타데이터를 world 객체에 보장한다.
    resolvedArchetype = normalizeArchetypeKey(world.archetype) || requestedArchetype;
    const meta = WORLD_ARCHETYPE_BY_KEY[resolvedArchetype] || WORLD_ARCHETYPE_BY_KEY.classic;
    if (normalizeArchetypeKey(world.archetype) !== resolvedArchetype) world.archetype = resolvedArchetype;
    if (!world.archetypeName) world.archetypeName = meta ? meta.name : resolvedArchetype;
    if (!world.archetypeDesc) world.archetypeDesc = meta ? meta.desc : '';
    sim = new Simulation(world, { warmStartYears: WARM_START_YEARS });
    if (!sim) throw new Error('Simulation 생성에 실패했습니다.');
    if (state.renderer) {
      if (typeof state.renderer.setSimulation === 'function') {
        state.renderer.setSimulation(sim, world);
      } else {
        if (typeof state.renderer.destroy === 'function') state.renderer.destroy();
        state.renderer = new MapRenderer(dom.canvas, world, sim);
      }
    } else {
      state.renderer = new MapRenderer(dom.canvas, world, sim);
    }
    wireRenderer();
  } catch (err) {
    console.error('[세계의 흐름] 세계를 불러오지 못했습니다:', err);
    state.busy = false;
    if (ui) {
      ui.setNewWorldBusy(false);
      if (isFirst) {
        ui.showFatal('세계를 생성하는 중 문제가 발생했습니다. 다시 시도해 주세요.');
      } else {
        ui.setLoading(false);
        ui.toast('새 세계를 빚지 못했습니다. 잠시 후 다시 시도해 주세요.', 'error', { title: '새 세계' });
      }
    }
    state.lastTime = performance.now();
    state.accumulator = 0;
    return;
  }

  state.seed = seed;
  state.worldArchetype = resolvedArchetype;
  state.world = world;
  state.sim = sim;
  state.activeTool = null;
  state.selectedCivId = null;
  state.selectedEntity = null;
  state.playing = true; // 새 세계는 항상 살아 움직이는 상태로 시작한다
  state.accumulator = 0;
  state.lastTime = performance.now();
  state.lastUiAt = 0;
  state.lastUiVersion = -1;
  state.hoverTile = null;
  state.pointer.x = 0;
  state.pointer.y = 0;
  const events = Array.isArray(sim.events) ? sim.events : [];
  state.eventCursor = events.length; // warm start 사건은 과거 기록: 시각효과 없이 연대기에만
  state.shownEvents = new Set(events.map((ev) => ev.id));

  // renderer 상태 동기화
  const r = state.renderer;
  if (r) {
    try {
      if (typeof r.setSelectedCiv === 'function') r.setSelectedCiv(null);
      if (typeof r.setSelectedEntity === 'function') r.setSelectedEntity(null);
      if (typeof r.setActiveTool === 'function') r.setActiveTool(null);
      if (typeof r.setShowLabels === 'function') r.setShowLabels(state.labelsOn);
      if (typeof r.resize === 'function') r.resize();
    } catch (err) { console.error('[세계의 흐름] 렌더러 초기화 오류:', err); }
  }

  // UI / 차트 초기화
  if (state.chart) state.chart.reset();
  ui.resetForWorld(sim, world, seed);
  ui.setSelectedCiv(null, sim);
  ui.setPlayState(state.playing, state.speed);
  if (state.chart) state.chart.update(sim, null);
  if (r && typeof r.render === 'function') {
    try { r.render(0); } catch (err) { reportRenderError(err); }
  }
  // 새 세계: 렌더러에 저장된 이전 인셋이 남아 있을 수 있으므로 현재 레이아웃 기준으로 다시 동기화
  fitInsets.lastKey = null;
  syncFitInsets();
  scheduleFitInsets();
  refreshAll();
  syncMapModeUi(); // 새 세계는 fit(개요) 상태: 라벨을 "정치 지도"로 되돌리고 상세 레벨 캐시를 갱신
  syncSeedToUrl(seed, resolvedArchetype);
  // 레이아웃/폰트가 안정된 다음 프레임에 캔버스 크기와 인셋을 한 번 더 확정
  requestAnimationFrame(() => {
    const rr = state.renderer;
    if (!rr || state.busy) return;
    try { if (typeof rr.resize === 'function') rr.resize(); } catch (err) { /* ignore */ }
    fitInsets.lastKey = null;
    syncFitInsets();
  });

  state.booted = true;
  state.busy = false;
  ui.setNewWorldBusy(false);
  ui.setLoading(false);
  hideFatalSafe();
  if (!isFirst) {
    ui.toast(`새로운 세계가 태어났습니다. (시드 ${seed})`, 'info', { title: '새 세계' });
  }
  ui.announce(`제 ${sim.year}년, 세계가 준비되었습니다. 지도를 클릭해 문명을 관찰하세요.`);
}

function hideFatalSafe() {
  if (state.ui && typeof state.ui.hideFatal === 'function') state.ui.hideFatal();
}

function reportRenderError(err) {
  if (state.renderErrorLogged) return;
  state.renderErrorLogged = true;
  console.error('[세계의 흐름] 렌더링 오류:', err);
}

/* ── main loop ─────────────────────────────────────────────────────────── */

function frame(now) {
  state.rafId = requestAnimationFrame(frame);
  const sim = state.sim;
  if (!sim) {
    state.lastTime = now;
    return;
  }
  let dt = (now - state.lastTime) / 1000;
  state.lastTime = now;
  if (!Number.isFinite(dt) || dt < 0) dt = 0;
  if (dt > MAX_FRAME_DT) dt = MAX_FRAME_DT;

  if (state.playing && !state.busy) {
    state.accumulator += dt * BASE_TICKS_PER_SECOND * state.speed;
    if (state.accumulator > MAX_ACCUM) state.accumulator = MAX_ACCUM;
    const maxTicksPerFrame = Math.max(3, Math.ceil(BASE_TICKS_PER_SECOND * state.speed * MAX_FRAME_DT) + 3);
    let ticks = 0;
    while (state.accumulator >= 1 && ticks < maxTicksPerFrame) {
      state.accumulator -= 1;
      try {
        sim.tick(TICK_YEARS);
      } catch (err) {
        console.error('[세계의 흐름] 시뮬레이션 진행 오류:', err);
        state.playing = false;
        if (state.ui) {
          state.ui.setPlayState(false, state.speed);
          state.ui.toast('시뮬레이션을 진행하는 중 문제가 발생해 일시정지했습니다.', 'error');
        }
        break;
      }
      ticks += 1;
      drainEvents();
    }
    if (state.accumulator > MAX_ACCUM) state.accumulator = 0;
  } else {
    state.accumulator = 0;
  }

  if (state.renderer && typeof state.renderer.render === 'function') {
    try {
      state.renderer.render(dt);
    } catch (err) {
      reportRenderError(err);
    }
  }

  // 렌더러의 상세 레벨이 바뀌면(줌/리사이즈/새 세계) 콜백 누락과 무관하게 모드 라벨을 맞춘다.
  if (state.renderer) {
    const rlv = readRendererDetailLevel(state.renderer);
    if (rlv !== state.lastRendererDetail) syncMapModeUi();
  }

  // DOM 갱신은 스로틀(약 9Hz): 시뮬레이션이 진행되어 version 이 바뀐 경우에만
  if (sim.version !== state.lastUiVersion && now - state.lastUiAt >= UI_THROTTLE_MS) {
    refreshAll();
  }
}

/* ── keyboard & pointer wiring ─────────────────────────────────────────── */

function isTypingTarget(target) {
  if (!target || !(target instanceof Element)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
}

function isButtonLike(target) {
  if (!target || !(target instanceof Element)) return false;
  return !!target.closest('button, a, [role="button"], [role="tab"], [role="toolbar"] button');
}

function onKeydown(e) {
  if (e.defaultPrevented) return;
  if (state.ui && state.ui.isModalOpen()) return; // 모달 내부 키 처리는 ui.js 가 담당
  if (isTypingTarget(e.target)) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const key = e.key;
  const code = e.code;

  if (key === 'Escape') {
    if (state.activeTool != null) {
      e.preventDefault();
      setActiveTool(null);
    } else if (state.ui && state.ui.getMobileTab() !== 'map') {
      e.preventDefault();
      state.ui.closeMobilePanel();
    } else if (state.selectedEntity != null) {
      // 선택적 동작: 엔티티 인스펙터를 닫고 총람으로 (문명 선택 해제 동작은 기존 그대로)
      e.preventDefault();
      selectCiv(null, { source: 'keyboard' });
      if (state.ui) state.ui.announce('관찰 대상 선택을 해제했습니다.');
    }
    return;
  }
  if (key === ' ' || key === 'Spacebar' || code === 'Space') {
    // 포커스된 버튼/링크는 기본 동작(클릭)에 맡긴다
    if (isButtonLike(e.target)) return;
    if (e.repeat) return;
    e.preventDefault();
    togglePlay();
    return;
  }
  const digitIdx = ['1', '2', '3', '4'].includes(key)
    ? ['1', '2', '3', '4'].indexOf(key)
    : ['Digit1', 'Digit2', 'Digit3', 'Digit4'].indexOf(code);
  if (digitIdx >= 0) {
    const s = SPEED_OPTIONS[digitIdx];
    if (s) {
      e.preventDefault();
      setSpeed(s);
    }
    return;
  }
  if (key === '+' || key === '=' || code === 'NumpadAdd') {
    e.preventDefault();
    zoomBy(1.25);
    return;
  }
  if (key === '-' || key === '_' || code === 'NumpadSubtract') {
    e.preventDefault();
    zoomBy(0.8);
    return;
  }
  if (key === 'f' || key === 'F') {
    if (e.repeat) return;
    e.preventDefault();
    resetView();
    return;
  }
  if (key === 'l' || key === 'L') {
    if (e.repeat) return;
    e.preventDefault();
    setLabels(!state.labelsOn);
    return;
  }
  if (key === '?' || key === 'h' || key === 'H') {
    if (e.repeat) return;
    e.preventDefault();
    if (state.ui) state.ui.openHelp();
  }
}

function wireChrome() {
  // header buttons
  dom.btnHelp.addEventListener('click', () => state.ui.openHelp());
  dom.btnNewWorld.addEventListener('click', () => { newWorld(); });
  dom.btnLabels.addEventListener('click', () => setLabels(!state.labelsOn));

  // map controls
  dom.btnZoomIn.addEventListener('click', () => zoomBy(1.25));
  dom.btnZoomOut.addEventListener('click', () => zoomBy(0.8));
  dom.btnResetView.addEventListener('click', () => resetView());

  // transport
  dom.btnPlay.addEventListener('click', () => togglePlay());
  dom.speedGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.speed-btn[data-speed]');
    if (!btn) return;
    setSpeed(Number(btn.dataset.speed));
  });

  // fatal retry
  if (dom.btnFatalRetry) {
    dom.btnFatalRetry.addEventListener('click', () => {
      try { window.location.reload(); } catch (err) { /* ignore */ }
    });
  }

  // H-01: 지도를 포인터로 누르면 이전에 포커스가 남아 있던 버튼(새 세계/도움말/속도 등)으로
  // Space 키가 전달되지 않도록 캔버스로 포커스를 옮긴다. (키보드 Tab 포커스 흐름은 그대로 유지)
  // 캡처 단계로 스테이지에 등록해 렌더러의 preventDefault 보다 먼저 실행되게 한다.
  dom.stage.addEventListener('pointerdown', (e) => {
    if (e.target !== dom.canvas) return;
    if (document.activeElement !== dom.canvas) {
      try { dom.canvas.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
    }
  }, true);

  // pointer tracking on map stage (tooltip placement)
  dom.stage.addEventListener('pointermove', (e) => {
    const rect = dom.stage.getBoundingClientRect();
    state.pointer.x = e.clientX - rect.left;
    state.pointer.y = e.clientY - rect.top;
    state.pointer.type = e.pointerType || 'mouse';
    if (state.hoverTile && state.ui) state.ui.positionMapTooltip(state.pointer.x, state.pointer.y);
  });
  dom.stage.addEventListener('pointerleave', () => {
    state.hoverTile = null;
    if (state.ui) state.ui.hideMapTooltip();
  });
  dom.stage.addEventListener('pointerdown', (e) => {
    if (state.ui) state.ui.hideMapTooltip();
    if (e.pointerType === 'touch') {
      clearTimeout(state.touchTooltipTimer);
      state.touchTooltipTimer = setTimeout(() => {
        state.hoverTile = null;
        if (state.ui) state.ui.hideMapTooltip();
      }, 3800);
    }
  });

  // keyboard
  document.addEventListener('keydown', onKeydown);
  window.addEventListener('keydown', (e) => { if (e.key === 'Shift') state.shiftDown = true; });
  window.addEventListener('keyup', (e) => { if (e.key === 'Shift') state.shiftDown = false; });
  window.addEventListener('blur', () => {
    state.shiftDown = false;
    state.lastTime = performance.now();
    state.accumulator = 0;
  });
  document.addEventListener('visibilitychange', () => {
    // 탭 비활성/복귀 시 누적 폭주 방지
    state.lastTime = performance.now();
    state.accumulator = 0;
  });

  // window resize (ResizeObserver 보강)
  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (state.chart) state.chart.resize();
      if (state.renderer && typeof state.renderer.resize === 'function') {
        try { state.renderer.resize(); } catch (err) { /* ignore */ }
      }
      scheduleFitInsets();
    }, 140);
  });

  setupFitInsetObservers();

  window.addEventListener('pagehide', () => {
    if (state.rafId) cancelAnimationFrame(state.rafId);
    if (state.chart) state.chart.destroy();
    if (state.renderer && typeof state.renderer.destroy === 'function') {
      try { state.renderer.destroy(); } catch (err) { /* ignore */ }
    }
  });
}

/* ── bootstrap ─────────────────────────────────────────────────────────── */

async function init() {
  dom.canvas = document.getElementById('world-canvas');
  dom.stage = document.getElementById('map-stage');
  dom.btnHelp = document.getElementById('btn-help');
  dom.btnNewWorld = document.getElementById('btn-new-world');
  dom.btnLabels = document.getElementById('btn-labels');
  dom.btnZoomIn = document.getElementById('btn-zoom-in');
  dom.btnZoomOut = document.getElementById('btn-zoom-out');
  dom.btnResetView = document.getElementById('btn-reset-view');
  dom.zoomLevel = document.getElementById('zoom-level');
  dom.modePill = document.getElementById('map-mode-pill');
  dom.modeLabel = document.getElementById('map-mode-label');
  dom.btnPlay = document.getElementById('btn-play');
  dom.speedGroup = document.getElementById('speed-group');
  dom.btnFatalRetry = document.getElementById('btn-fatal-retry');
  dom.flowCanvas = document.getElementById('flow-canvas');
  dom.flowTooltip = document.getElementById('flow-tooltip');
  dom.flowEmpty = document.getElementById('flow-empty');
  dom.toolBanner = document.getElementById('tool-banner');
  dom.dockWrap = document.querySelector('.dock-wrap');
  dom.dockDock = document.getElementById('tool-dock');
  dom.dockHint = document.getElementById('dock-hint');

  const ui = new GameUI({
    onSelectCiv: (civId, opts = {}) => selectCiv(civId, opts),
    onFocusCiv: (civId) => focusCivCapital(civId, 1.35),
    onDeselectCiv: () => selectCiv(null, { source: 'ui' }),
    onFocusCapital: (civId) => focusCivCapital(civId, 1.45),
    onFocusPoint: (x, y) => {
      if (state.renderer && typeof state.renderer.focusOn === 'function') {
        try { state.renderer.focusOn(x, y, 1.6); } catch (err) { /* ignore */ }
      }
      ui.closeMobilePanel();
    },
    onChronicleClick: (ev) => handleChronicleClick(ev),
    onFocusEntity: (opts = {}) => {
      focusEntityAt(opts.kind, opts.x, opts.y);
      ui.closeMobilePanel();
    },
    onToolToggle: (toolId) => toggleTool(toolId),
    onCancelTool: () => cancelTool(),
    onMobileTab: () => {
      // 탭 전환 시 지도 호버 툴팁이 시트 위에 남지 않도록 정리
      state.hoverTile = null;
      ui.hideMapTooltip();
      scheduleFitInsets();
    },
  });
  state.ui = ui;
  if (dom.modePill) dom.modePill.dataset.detailLevel = '0';
  ui.setPlayState(state.playing, state.speed);

  // 차트
  state.chart = new FlowChart(dom.flowCanvas, {
    tooltipEl: dom.flowTooltip,
    emptyEl: dom.flowEmpty,
  });
  state.chart.reset();

  wireChrome();
  setLabels(true, false);

  // 디버그/자동화 확인용 읽기 핸들 (선택)
  try {
    Object.defineProperty(window, '__worldflow', {
      value: Object.freeze({
        get sim() { return state.sim; },
        get state() { return state; },
        get seed() { return state.seed; },
        get worldArchetype() { return state.worldArchetype; },
        selectCiv,
        selectEntity,
        focusEntityAt,
        setActiveTool,
        setSpeed,
        setPlaying,
        refreshAll,
        syncFitInsets,
      }),
      configurable: true,
    });
  } catch (err) { /* ignore */ }

  // 부팅 규칙: seed+world → 그대로 / seed만 → classic / world만 → 랜덤 시드 + 지정 유형 /
  // 둘 다 없음 → 랜덤 시드 + 랜덤 유형 (?seed=70417로 기존 기본 세계를 명시적으로 열 수 있다)
  const urlSeed = parseSeedFromUrl();
  const urlWorld = parseWorldFromUrl();
  let initialSeed;
  let initialArchetype;
  if (urlSeed != null) {
    initialSeed = urlSeed;
    initialArchetype = urlWorld || 'classic';
  } else if (urlWorld) {
    initialSeed = freshSeed();
    initialArchetype = urlWorld;
  } else {
    initialSeed = freshSeed();
    initialArchetype = pickRandomArchetype(null);
  }
  state.worldArchetype = initialArchetype;
  state.lastTime = performance.now();
  state.rafId = requestAnimationFrame(frame);
  await loadWorld(initialSeed, { reason: 'initial', archetype: initialArchetype, loadingText: '세계를 빚는 중…' });
}

init().catch((err) => {
  console.error('[세계의 흐름] 초기화 오류:', err);
  try {
    if (state.ui) state.ui.showFatal('초기화 중 문제가 발생했습니다. 페이지를 새로고침해 주세요.');
    else {
      const el = document.getElementById('map-loading-text');
      if (el) el.textContent = '세계를 불러오지 못했습니다. 페이지를 새로고침해 주세요.';
    }
  } catch (e) { /* ignore */ }
});

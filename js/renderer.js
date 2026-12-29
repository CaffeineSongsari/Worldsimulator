/**
 * 세계의 흐름 — MapRenderer (Dev-R)
 *
 * "살아있는 고지도": Canvas 2D 기반 월드맵 렌더러.
 *  - 지형은 세계 해상도 고정(타일당 6px, 약 1008×624)의 오프스크린 캔버스에 한 번만 굽습니다:
 *    1px/타일 저해상도 색면(고도 명암·바다 깊이 그라데이션·종이 그레인)을 부드럽게 업스케일한 뒤
 *    해안선(글로우+모래빛+잉크), 등고선, 강, 산맥/구릉/숲 텍스처를 그려 넣습니다.
 *  - 문명 영토 채움은 sim.version 변경 시에만 재생성하고, 국경선·도시·라벨·이펙트·고배율
 *    벡터 디테일(해안선/강/산맥/나무)은 매 프레임 화면 공간에서 그려 모든 줌에서 선명합니다.
 *  - 바다 배경+비네트는 리사이즈 시 백스토어 해상도로 한 번 구워 1:1 블릿합니다.
 *  - 최상위에서 DOM에 접근하지 않으므로 Node에서 import 가능합니다.
 *
 * 좌표계 규약
 *  - 타일 (x, y)는 [x, x+1) × [y, y+1) 영역을 차지하며 중심은 (x+0.5, y+0.5).
 *  - sim의 city / ruin / event / effects 좌표는 타일 인덱스(정수) 기준 → 내부에서 +0.5.
 *  - world.rivers의 points는 이미 타일 중심 기준 연속 좌표(예: 154.5, 10.5).
 *  - 공개 API(tileToScreen / screenToTile / onTileClick / focusOn)의 좌표는
 *    캔버스 CSS 픽셀(캔버스 좌상단 기준)과 타일 인덱스입니다. tileToScreen은 타일 중심을 반환.
 *  - onCameraChange / focusOn의 zoom은 "전체 지도 fit = 1"인 상대 배율입니다.
 *  - setFitInsets({top,right,bottom,left})로 fit이 피할 오버레이 인셋(캔버스 CSS px)을 지정하면
 *    fit 기준(100%)·줌·포커스·리셋·좌표 변환이 모두 그 사각형 안에서 일관되게 동작합니다.
 *  - 지도 위 pointerdown(마우스/터치/펜) 시 캔버스로 포커스를 옮겨(preventScroll) Space 등
 *    단축키가 이전에 포커스된 버튼을 재실행하지 않도록 합니다.
 */
import {
  WORLD_WIDTH, WORLD_HEIGHT, TERRAIN, TERRAIN_META, CIV_PALETTE,
  INTERVENTIONS, EVENT_META,
} from './config.js';

/* ============================================================================
 * 1. 상수 & 순수 헬퍼
 * ========================================================================== */

const TAU = Math.PI * 2;

const TERRAIN_PAD = 2;          // 저해상도 베이스 이미지의 타일 패딩(경계 보간용)
const TERRAIN_SCALE = 6;        // 구운 지형 레이어: 타일당 픽셀 (세계 해상도 고정, 약 1008×624)
const OWNER_SRC_SCALE = 2;      // 영토 채움 저해상도 소스: 타일당 픽셀
const TILE_CENTER = 0.5;

const FIT_MARGIN = 0.94;
const MIN_ZOOM_REL = 1.0;       // fit 기준 최소 배율 (전체 지도보다 더 축소되지 않음)
const MAX_ZOOM_REL = 9;         // fit 기준 최대 배율
const MIN_MAX_ZOOM = 34;        // 최대 절대 배율(px/tile) 하한
const MAX_DPR = 2;

const FOCUS_DURATION = 0.6;     // focusOn 이징 시간(초)
const DOUBLE_TAP_MS = 320;
const DOUBLE_TAP_DIST = 26;     // CSS px
const DOUBLE_TAP_FACTOR = 1.75;
const DRAG_THRESHOLD = 5;       // CSS px — 이 미만 이동은 클릭
const HOVER_THROTTLE_MS = 55;
const INERTIA_DECAY = 6.5;      // 지수 감쇠율(1/s) — 약 0.5초 내 자연 정지
const INERTIA_MIN_SPEED = 150;  // px/s
const INERTIA_MAX_WORLD_SPEED = 45; // tiles/s
const WHEEL_ZOOM_RATE = 0.0017;

const EFFECT_MIN_UNIT = 7.5;    // 이펙트 크기 산정에 쓰는 최소 px/tile (멀리서도 보이게)
const EFFECT_FIT_BOOST = 1.75;  // fit 배율 대비 이펙트 최소 확대율
const MAX_PARTICLES = 600;
const MAX_EFFECTS = 64;
const MAX_NEW_EFFECTS_PER_BATCH = 32;
const EVENT_YEAR_TOLERANCE = 4; // 늦게 전달된 사건도 이 년도까지는 이펙트 생성

const DETAIL_MOUNTAIN_REL = 1.45; // 이 배율 이상에서 산맥/구릉 벡터 묘사
const DETAIL_COAST_REL = 1.8;     // 이 배율 이상에서 해안선을 벡터로 다시 그림
const DETAIL_FOREST_REL = 2.05;   // 이 배율 이상에서 나무 텍스처 묘사
const DETAIL_FOREST_MAX_VISIBLE = 420;
const DETAIL_FOREST_HIGHLIGHT_REL = 3.2; // 이 배율 이상에서만 나무 하이라이트 점 추가

/* 라벨/오버레이 (M-03) */
const OVERLAY_REFRESH_MS = 150;   // 오버레이 DOM 사각형 재수집 주기(ms)
const OVERLAY_PAD = 3;            // 오버레이 사각형 여유(px)
const LABEL_MARKER_PAD = 2.4;     // 도시 마커 충돌 박스 여유(px)
const LABEL_TEXT_PAD = 2;         // 라벨-라벨 최소 간격(px)
const REALM_MAX_LABELS = 10;      // 문명명 라벨 최대 개수

/* 시각 팔레트 (config.js 색과 조화) */
const SEA_BG = '#081c28';
const COAST_SHALLOW = { r: 56, g: 126, b: 140 };
const WARM_PAPER = { r: 214, g: 196, b: 158 };
const SNOW_TINT = { r: 235, g: 240, b: 236 };
const HILLSHADE_STRENGTH = 0.72;
const HILLSHADE_HEIGHT_SCALE = 26;

const FONT_SERIF = "'Noto Serif KR','Nanum Myeongjo','Batang','Apple SD Gothic Neo',Georgia,serif";
const FONT_SANS = "'Pretendard','Noto Sans KR','Malgun Gothic','Apple SD Gothic Neo',system-ui,sans-serif";

/* config 색 파싱 캐시 */
const TERRAIN_RGB = {};
for (const key of Object.keys(TERRAIN_META)) {
  const meta = TERRAIN_META[key];
  TERRAIN_RGB[key] = { base: hexToRgb(meta.color), shade: hexToRgb(meta.shade) };
}
const PALETTE_RGB = CIV_PALETTE.map((c) => ({
  main: hexToRgb(c.main), bright: hexToRgb(c.bright), dark: hexToRgb(c.dark),
}));

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function num(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

function hexToRgb(hex) {
  if (typeof hex !== 'string') return { r: 200, g: 200, b: 200 };
  let h = hex.trim();
  if (h[0] === '#') h = h.slice(1);
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const n = parseInt(h, 16);
  if (!Number.isFinite(n)) return { r: 200, g: 200, b: 200 };
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** rgba() — color는 {r,g,b} 또는 [r,g,b] */
function rgba(c, a) {
  if (Array.isArray(c)) return `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
  return `rgba(${c.r | 0},${c.g | 0},${c.b | 0},${a})`;
}

function mixRgb(a, b, t) {
  return { r: lerp(a.r, b.r, t), g: lerp(a.g, b.g, t), b: lerp(a.b, b.b, t) };
}

function scaleRgb(c, k) {
  return { r: c.r * k, g: c.g * k, b: c.b * k };
}

/** 결정론적 2D/3D 해시 → [0, 1) */
function hash2(x, y, seed = 0) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function lerpPt(a, b, t) {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];
}

/** 3×3 이항 블러(경계 클램프) */
function blurField3(src, W, H) {
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const y0 = y > 0 ? y - 1 : 0;
    const y1 = y < H - 1 ? y + 1 : H - 1;
    for (let x = 0; x < W; x++) {
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x < W - 1 ? x + 1 : W - 1;
      const s = src[y0 * W + x0] + 2 * src[y0 * W + x] + src[y0 * W + x1]
        + 2 * src[y * W + x0] + 4 * src[y * W + x] + 2 * src[y * W + x1]
        + src[y1 * W + x0] + 2 * src[y1 * W + x] + src[y1 * W + x1];
      out[y * W + x] = s / 16;
    }
  }
  return out;
}

/**
 * Marching squares — field[y*W+x] (타일 중심 스칼라장)의 level 등고선을 폴리라인으로 추출.
 * 반환 좌표는 타일 중심 기준 연속 좌표(타일 (x,y) 중심 = (x+0.5, y+0.5)).
 */
function marchingSquares(field, W, H, level, filterFn) {
  if (W < 2 || H < 2) return [];
  const segs = [];
  const interp = (v1, v2) => {
    const d = v2 - v1;
    return Math.abs(d) < 1e-9 ? 0.5 : (level - v1) / d;
  };
  for (let y = 0; y < H - 1; y++) {
    for (let x = 0; x < W - 1; x++) {
      const a = field[y * W + x];
      const b = field[y * W + x + 1];
      const c = field[(y + 1) * W + x + 1];
      const d = field[(y + 1) * W + x];
      let idx = 0;
      if (a > level) idx |= 8;
      if (b > level) idx |= 4;
      if (c > level) idx |= 2;
      if (d > level) idx |= 1;
      if (idx === 0 || idx === 15) continue;
      const top = () => [x + interp(a, b) + 0.5, y + 0.5];
      const right = () => [x + 1.5, y + interp(b, c) + 0.5];
      const bottom = () => [x + interp(d, c) + 0.5, y + 1.5];
      const left = () => [x + 0.5, y + interp(a, d) + 0.5];
      const add = (p, q) => {
        if (filterFn) {
          const mx = (p[0] + q[0]) * 0.5 - 0.5;
          const my = (p[1] + q[1]) * 0.5 - 0.5;
          if (!filterFn(mx, my)) return;
        }
        segs.push({ a: p, b: q });
      };
      switch (idx) {
        case 1: add(left(), bottom()); break;
        case 2: add(bottom(), right()); break;
        case 3: add(left(), right()); break;
        case 4: add(top(), right()); break;
        case 5: {
          const centerHigh = (a + b + c + d) * 0.25 > level;
          if (centerHigh) { add(top(), right()); add(bottom(), left()); } else { add(top(), left()); add(bottom(), right()); }
          break;
        }
        case 6: add(top(), bottom()); break;
        case 7: add(top(), left()); break;
        case 8: add(top(), left()); break;
        case 9: add(top(), bottom()); break;
        case 10: {
          const centerHigh = (a + b + c + d) * 0.25 > level;
          if (centerHigh) { add(top(), right()); add(left(), bottom()); } else { add(top(), left()); add(bottom(), right()); }
          break;
        }
        case 11: add(top(), right()); break;
        case 12: add(left(), right()); break;
        case 13: add(bottom(), right()); break;
        case 14: add(left(), bottom()); break;
        default: break;
      }
    }
  }
  return chainSegments(segs);
}

/** 정렬되지 않은 선분들을 끝점 매칭으로 폴리라인으로 연결 */
function chainSegments(segs) {
  if (!segs.length) return [];
  const keyOf = (p) => `${Math.round(p[0] * 1024)}:${Math.round(p[1] * 1024)}`;
  const adj = new Map();
  for (let i = 0; i < segs.length; i++) {
    const ka = keyOf(segs[i].a);
    const kb = keyOf(segs[i].b);
    if (ka === kb) continue;
    if (!adj.has(ka)) adj.set(ka, []);
    if (!adj.has(kb)) adj.set(kb, []);
    adj.get(ka).push(i);
    adj.get(kb).push(i);
  }
  const used = new Uint8Array(segs.length);
  const take = (key) => {
    const list = adj.get(key);
    if (!list) return -1;
    for (let k = 0; k < list.length; k++) {
      if (!used[list[k]]) return list[k];
    }
    return -1;
  };
  const lines = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    if (keyOf(segs[i].a) === keyOf(segs[i].b)) continue;
    const line = [segs[i].a, segs[i].b];
    for (let guard = 0; guard < 40000; guard++) {
      const key = keyOf(line[line.length - 1]);
      const ni = take(key);
      if (ni < 0) break;
      used[ni] = 1;
      const s = segs[ni];
      line.push(keyOf(s.a) === key ? s.b : s.a);
    }
    for (let guard = 0; guard < 40000; guard++) {
      const key = keyOf(line[0]);
      const ni = take(key);
      if (ni < 0) break;
      used[ni] = 1;
      const s = segs[ni];
      line.unshift(keyOf(s.b) === key ? s.a : s.b);
    }
    if (line.length >= 2) lines.push(line);
  }
  return lines;
}

/** Catmull-Rom 스플라인으로 폴리라인을 부드럽게 샘플링 */
function smoothCatmullRom(points, segments = 6) {
  if (points.length < 3) return points.slice();
  const out = [];
  const n = points.length;
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i > 0 ? i - 1 : 0];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2 < n ? i + 2 : n - 1];
    for (let s = 0; s < segments; s++) {
      const t = s / segments;
      const t2 = t * t;
      const t3 = t2 * t;
      out.push({
        x: 0.5 * ((2 * p1.x) + (-p0.x + p2.x) * t
          + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2
          + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
        y: 0.5 * ((2 * p1.y) + (-p0.y + p2.y) * t
          + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2
          + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
      });
    }
  }
  out.push(points[n - 1]);
  return out;
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function traceStar(ctx, cx, cy, spikes, outer, inner, rot = -Math.PI / 2) {
  ctx.beginPath();
  for (let i = 0; i < spikes * 2; i++) {
    const r = i % 2 === 0 ? outer : inner;
    const a = rot + (i * Math.PI) / spikes;
    const px = cx + Math.cos(a) * r;
    const py = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function nowMs() {
  return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}

function rectsOverlap(a, b, pad = 2) {
  return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
}

/* ============================================================================
 * 2. MapRenderer
 * ========================================================================== */

export class MapRenderer {
  /**
   * @param {HTMLCanvasElement} canvas  UI가 제공하는 canvas#world-canvas
   * @param {object} world  generateWorld() 결과 (없어도 방어)
   * @param {object} sim    Simulation 인스턴스 (없어도 방어)
   * @param {object} [options]
   *   - showLabels {boolean}  라벨 표시(기본 true)
   *   - showFrame  {boolean}  지도 가장자리 프레임/비네트(기본 true)
   *   - interactive {boolean} 포인터 입력 처리(기본 true)
   *   - fitMargin  {number}   fit 여백 계수(기본 0.94)
   *   - autoResize {boolean}  ResizeObserver 사용(기본 true)
   *   - onTileClick / onTileHover / onCameraChange : 콜백을 옵션으로도 전달 가능
   */
  constructor(canvas, world, sim, options = {}) {
    const opts = options || {};
    this.canvas = canvas || null;
    this.ctx = (canvas && typeof canvas.getContext === 'function') ? canvas.getContext('2d') : null;

    this.showLabels = opts.showLabels !== false;
    this.showFrame = opts.showFrame !== false;
    this.interactive = opts.interactive !== false;
    this.autoResize = opts.autoResize !== false;
    this.fitMargin = clamp(num(opts.fitMargin, FIT_MARGIN), 0.6, 1.2);

    /* 앱이 할당하는 공개 콜백 */
    this.onTileClick = typeof opts.onTileClick === 'function' ? opts.onTileClick : null;
    this.onTileHover = typeof opts.onTileHover === 'function' ? opts.onTileHover : null;
    this.onCameraChange = typeof opts.onCameraChange === 'function' ? opts.onCameraChange : null;

    /* 월드/시뮬레이션 상태 */
    this.world = null;
    this.sim = null;
    this.W = 0;
    this.H = 0;
    this.terrainBase = null;
    this.decor = { mountains: [], hills: [], forests: [] };
    this.terrainCanvas = null;
    this.landMaskCanvas = null;
    this.ownerLowCanvas = null;
    this.ownerFillCanvas = null;

    /* 동적 레이어 캐시 */
    this.builtVersion = null;
    this.builtSelected = undefined;
    this.borderData = null;
    this.warFronts = [];
    this._warPairsCache = [];
    this.seedCandidates = [];
    this.selectedCiv = null;
    this.activeTool = null;
    this._civColorCache = new Map();

    /* 뷰포트/카메라 */
    this.viewW = 0;
    this.viewH = 0;
    this.dpr = 1;
    this.fitZoom = 0;
    this.minZoom = 0;
    this.maxZoom = 0;
    this.cam = { x: 0, y: 0, zoom: 0, initialized: false };
    this.tween = null;
    this.inertia = null;
    this.cameraDirty = false;
    this.lastNotifiedZoom = null;
    this.bgCanvas = null;
    // 전체 보기(fit)가 피해야 할 캔버스 CSS px 인셋과 실제 사용 가능 사각형
    this.fitInsets = { top: 0, right: 0, bottom: 0, left: 0 };
    this.fitRect = { x: 0, y: 0, w: 0, h: 0 };

    /* 라벨 배치 캐시 / 오버레이 회피 */
    this._overlayRects = [];
    this._overlayRectsAt = -Infinity;
    this._overlayDirty = true;
    this._labelPlan = null;
    this._labelCacheKey = '';
    this._measureCache = new Map();

    /* 이펙트/파티클 */
    this.time = 0;
    this.effects = [];
    this.particles = [];
    this._sprites = new Map();
    this.reducedMotion = false;

    /* 입력 상태 */
    this._pointers = new Map();
    this._drag = null;
    this._pinch = null;
    this._suppressClick = false;
    this._lastTap = null;
    this._pointer = { x: 0, y: 0, inside: false };
    this._hoverPending = null;
    this._hoverKey = '';
    this._hoverLastEmit = 0;
    this._hoverTimer = null;
    this.destroyed = false;

    this._initReducedMotion();
    this._bindHandlers();

    this.world = world || (sim && sim.world) || null;
    this.sim = sim || null;
    this._buildWorldLayers();
    this._attachListeners();
    this.resize();
    this._syncLayers();
    this.render(0);
  }

  /* --------------------------------------------------------------------------
   * 2.1 공개 API
   * ------------------------------------------------------------------------ */

  /** 새 시뮬레이션/세계로 교체. 카메라 리셋, 레이어/이펙트 캐시 초기화. */
  setSimulation(sim, world) {
    if (this.destroyed) return;
    const nextWorld = world || (sim && sim.world) || this.world || null;
    this.sim = sim || null;
    this._clearEffects();
    this.tween = null;
    this.inertia = null;
    this.selectedCiv = null;
    this.builtSelected = undefined;
    this.borderData = null;
    this.builtVersion = null;
    this._hoverPending = null;
    this._hoverKey = '';
    this._lastTap = null;
    if (nextWorld !== this.world || !this.terrainCanvas) {
      this.world = nextWorld;
      this._buildWorldLayers();
    }
    if (this.viewW > 0 && this.viewH > 0) this._recomputeZoomBounds();
    const fc = this._fitCamera();
    if (fc.zoom > 0) {
      this.cam.x = fc.x;
      this.cam.y = fc.y;
      this.cam.zoom = fc.zoom;
      this.cam.initialized = true;
    }
    this._overlayDirty = true;
    this._labelPlan = null;
    this._labelCacheKey = '';
    this.cameraDirty = true;
    this._syncLayers();
    this.lastNotifiedZoom = null; // 새 세계에서 카메라가 fit으로 재배치되었음을 항상 통지
    this._flushCameraCallback();
    if (this.ctx) this.render(0);
  }

  /** 선택 문명 강조 (국경/수도/라벨). null로 해제. */
  setSelectedCiv(civId) {
    const next = (civId == null || !Number.isFinite(Number(civId)) || Number(civId) < 0) ? null : Number(civId);
    if (this.selectedCiv === next) return;
    this.selectedCiv = next;
    if (this.terrainReady()) {
      this._syncLayers();
    }
  }

  /** 활성 섭리 도구. 커서 변경 + 도구별 시각 힌트. null로 해제. */
  setActiveTool(toolId) {
    this.activeTool = toolId || null;
    // 도구 활성/해제 시 독 힌트·배너 표시가 바뀌므로 오버레이 회피 사각형을 다시 읽는다
    this._overlayDirty = true;
    this._updateCursor();
  }

  /** 도시/문명/폐허 라벨 표시 여부 (아이콘은 유지). */
  setShowLabels(show) {
    this.showLabels = !!show;
    this._overlayDirty = true;
  }

  /**
   * 전체 보기(fit)가 피해야 할 오버레이 인셋을 캔버스 CSS px로 설정한다. (H-02/H-03)
   *
   * @param {{top?: number, right?: number, bottom?: number, left?: number}} insets
   *   캔버스 좌상단 기준 여백(px). 월드는 (left, top, width-right-left, height-top-bottom)
   *   사각형 안에 fitMargin과 함께 맞춰지고 그 사각형의 중앙에 배치된다.
   *
   * 동작 규칙
   *  - fit 기준(100%)·onCameraChange({zoom})·zoomBy·focusOn·resetView·좌표 변환이 모두 새 fit과 일관.
   *  - 호출 시 카메라가 fit 상태(또는 초기화 전)이면 새 fit으로 즉시 재배치한다.
   *  - 사용자가 이미 확대/팬한 상태면 카메라를 강제로 되돌리지 않고 fit 기준값만 갱신한다
   *    (이후 resetView()에서 새 inset이 적용된 fit으로 복귀).
   *  - resize()/setSimulation()에서도 저장된 inset을 유지해 재계산한다. 기본값은 모두 0.
   */
  setFitInsets(insets) {
    if (this.destroyed) return;
    const src = insets || {};
    const next = {
      top: Math.max(0, num(src.top, 0)),
      right: Math.max(0, num(src.right, 0)),
      bottom: Math.max(0, num(src.bottom, 0)),
      left: Math.max(0, num(src.left, 0)),
    };
    const prev = this.fitInsets || { top: 0, right: 0, bottom: 0, left: 0 };
    const changed = prev.top !== next.top || prev.right !== next.right || prev.bottom !== next.bottom || prev.left !== next.left;
    // 새 inset을 반영하기 전의 카메라 상태를 판정해야 한다
    const wasAtFit = this._isCameraAtFit() && !this.tween;
    this.fitInsets = next;
    if (!(this.viewW > 0 && this.viewH > 0)) return; // 아직 크기 미확정: 저장만 하고 resize()에서 반영
    if (!changed && this.fitRect.w > 0) return;
    this._recomputeZoomBounds();
    this._labelPlan = null;
    this._labelCacheKey = '';
    this._overlayDirty = true;
    if (!this.cam.initialized || wasAtFit) {
      // fit 상태 유지: 새 fit으로 즉시 재배치
      this.tween = null;
      this.inertia = null;
      const fc = this._fitCamera();
      this.cam.x = fc.x;
      this.cam.y = fc.y;
      this.cam.zoom = fc.zoom;
      this.cam.initialized = true;
      this.lastNotifiedZoom = null; // 카메라가 이동했으므로 zoom이 1 그대로여도 통지
    } else {
      // 사용자가 확대/팬한 상태: 카메라 유지, 유효 범위만 새 fit 기준으로 갱신
      const z = clamp(this.cam.zoom, this.minZoom, this.maxZoom);
      if (Math.abs(z - this.cam.zoom) > 1e-9) {
        this.cam.zoom = z;
        this.lastNotifiedZoom = null;
      }
      this._clampCamera();
      // 진행 중인 트윈이 있으면 목표 배율도 새 범위 안으로 보정
      if (this.tween) this.tween.toZ = clamp(this.tween.toZ, this.minZoom, this.maxZoom);
    }
    this.cameraDirty = true;
    this._flushCameraCallback();
    if (this.ctx) this.render(0);
  }

  /** 부드러운 카메라 이동. zoom은 fit 기준 상대 배율(1 = 전체 지도). 약 600ms. */
  focusOn(x, y, zoom = 1.1) {
    if (this.destroyed || !this.W || !this.fitZoom) return;
    const tx = num(x, this.W / 2) + TILE_CENTER;
    const ty = num(y, this.H / 2) + TILE_CENTER;
    const rel = (Number.isFinite(zoom) && zoom > 0) ? zoom : 1.1;
    const tz = clamp(this.fitZoom * rel, this.minZoom, this.maxZoom);
    this._startTween(tx, ty, tz, this.reducedMotion ? 0.25 : FOCUS_DURATION);
    this.cameraDirty = true;
  }

  /** 버튼용 줌 (현재 배율 × factor). 뷰포트 중심 기준. */
  zoomBy(factor) {
    if (this.destroyed || !this.fitZoom) return;
    const f = Number(factor);
    if (!Number.isFinite(f) || f <= 0) return;
    const target = clamp(this.cam.zoom * f, this.minZoom, this.maxZoom);
    if (Math.abs(target - this.cam.zoom) < 1e-6) return;
    this._startTween(this.cam.x, this.cam.y, target, this.reducedMotion ? 0.08 : 0.2);
    this.cameraDirty = true;
  }

  /** 전체 지도 fit(inset 적용)으로 즉시 복귀. */
  resetView() {
    if (this.destroyed || !this.fitZoom) return;
    this.tween = null;
    this.inertia = null;
    const fc = this._fitCamera();
    this.cam.zoom = fc.zoom;
    this.cam.x = fc.x;
    this.cam.y = fc.y;
    this.cam.initialized = true;
    this.cameraDirty = true;
    this.lastNotifiedZoom = null; // 팬 후 복귀 등 zoom 변화가 없어도 카메라 이동을 통지
    this._flushCameraCallback();
  }

  /** 새 사건 배열을 받아 위치 기반 시각효과 생성. */
  handleEvents(events) {
    if (this.destroyed || !Array.isArray(events) || !events.length) return;
    let created = 0;
    for (let i = 0; i < events.length; i++) {
      if (created >= MAX_NEW_EFFECTS_PER_BATCH) break;
      const ev = events[i];
      if (!ev || typeof ev !== 'object') continue;
      if (ev.year != null && this.sim && this.sim.year != null && ev.year < this.sim.year - EVENT_YEAR_TOLERANCE) continue;
      if (this._spawnForEvent(ev)) created++;
    }
  }

  /** 캔버스 CSS 크기/DPR에 맞춰 백스토어 갱신. */
  resize() {
    if (this.destroyed || !this.canvas) return;
    const canvas = this.canvas;
    let cw = 0;
    let ch = 0;
    if (typeof canvas.getBoundingClientRect === 'function') {
      const rect = canvas.getBoundingClientRect();
      cw = rect.width;
      ch = rect.height;
    }
    if (!(cw > 0.5 && ch > 0.5)) {
      cw = canvas.clientWidth || 0;
      ch = canvas.clientHeight || 0;
    }
    if (!(cw > 0.5 && ch > 0.5)) {
      // 숨김/0 크기: 상태 유지, 백스토어 건드리지 않음 (다시 보일 때 ResizeObserver가 호출)
      return;
    }
    const dpr = clamp(num(globalThis.devicePixelRatio, 1), 1, MAX_DPR);
    const bw = Math.max(1, Math.round(cw * dpr));
    const bh = Math.max(1, Math.round(ch * dpr));

    const oldFit = this.fitZoom;
    const oldRel = oldFit > 0 ? this.cam.zoom / oldFit : 1;

    this.viewW = cw;
    this.viewH = ch;
    this.dpr = dpr;
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;

    this._recomputeZoomBounds();
    if (!this.cam.initialized || !(oldFit > 0)) {
      // 최초 크기 확정(또는 숨김→복귀): 저장된 inset을 반영한 fit으로 배치
      const fc = this._fitCamera();
      this.cam.zoom = fc.zoom;
      this.cam.x = fc.x;
      this.cam.y = fc.y;
      this.cam.initialized = true;
    } else {
      this.cam.zoom = clamp(this.fitZoom * oldRel, this.minZoom, this.maxZoom);
      this._clampCamera();
    }
    // 크기 변경 중에는 진행 중 트윈을 취소(대상 좌표가 새 뷰포트와 어긋나므로)
    if (this.tween) this.tween = null;
    this.bgCanvas = null;
    this._overlayDirty = true;
    this._labelPlan = null;
    this._labelCacheKey = '';
    this.cameraDirty = true;
  }

  /**
   * 매 프레임 호출. dt는 초 단위(큰 값은 ms로 간주해 관용 처리).
   */
  render(dt = 1 / 60) {
    if (this.destroyed || !this.ctx) return;
    let step = Number.isFinite(dt) ? dt : 0;
    if (step > 1.5) step /= 1000; // ms로 전달된 경우 허용
    step = clamp(step, 0, 0.25);

    this._updateCamera(step);
    this._updateEffects(step);
    this.time += step;
    this._syncLayers();

    const ctx = this.ctx;
    if (!(this.viewW > 0.5 && this.viewH > 0.5)) {
      this._flushCameraCallback();
      return;
    }

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.shadowBlur = 0;
    ctx.shadowColor = 'transparent';
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'miter';
    ctx.setLineDash([]);
    ctx.imageSmoothingEnabled = true;

    this._drawBackground(ctx);
    if (this.world && this.terrainCanvas) {
      this._drawTerrain(ctx);
      this._drawOwnerFill(ctx);
      // 육지/바다 윤곽·강·산맥·나무 기호는 영토 채색 위에 얹어 또렷하게 보이도록 한다
      this._drawDetailSymbols(ctx);
      this._drawBorders(ctx);
      this._drawWarFronts(ctx);
      this._drawRuins(ctx);
      this._drawToolHighlights(ctx);
      this._drawCitiesAndLabels(ctx);
      this._drawEffects(ctx);
      this._drawFrame(ctx);
    }
    this._flushHoverIfNeeded();
    this._flushCameraCallback();
  }

  /** 리스너/옵저버/rAF/타이머 정리. */
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    const c = this.canvas;
    if (c && c.removeEventListener) {
      c.removeEventListener('pointerdown', this._onPointerDown);
      c.removeEventListener('pointermove', this._onPointerMove);
      c.removeEventListener('pointerup', this._onPointerUp);
      c.removeEventListener('pointercancel', this._onPointerUp);
      c.removeEventListener('pointerleave', this._onPointerLeave);
      c.removeEventListener('wheel', this._onWheel);
      c.removeEventListener('dblclick', this._onDblClick);
      c.removeEventListener('contextmenu', this._onContextMenu);
    }
    if (typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('resize', this._onWindowResize);
    }
    if (this._resizeObserver) {
      try { this._resizeObserver.disconnect(); } catch (e) { /* noop */ }
      this._resizeObserver = null;
    }
    if (this._motionQuery) {
      try {
        if (this._motionQuery.removeEventListener) this._motionQuery.removeEventListener('change', this._onMotionChange);
        else if (this._motionQuery.removeListener) this._motionQuery.removeListener(this._onMotionChange);
      } catch (e) { /* noop */ }
      this._motionQuery = null;
    }
    if (this._hoverTimer != null) {
      clearTimeout(this._hoverTimer);
      this._hoverTimer = null;
    }
    this._pointers.clear();
    this._drag = null;
    this._pinch = null;
    this._hoverPending = null;
    this._clearEffects();
    this.terrainCanvas = null;
    this.landMaskCanvas = null;
    this.ownerLowCanvas = null;
    this.ownerFillCanvas = null;
    this.terrainBase = null;
    this.borderData = null;
    this._labelPlan = null;
    this._labelCacheKey = '';
    this._overlayRects = [];
    this._measureCache.clear();
    this.onTileClick = null;
    this.onTileHover = null;
    this.onCameraChange = null;
  }

  /** CSS 픽셀(캔버스 좌상단 기준) → 타일 인덱스 {x,y} 또는 null(월드 밖). */
  screenToTile(sx, sy) {
    if (!this.W || !this.cam.zoom) return null;
    const w = this._screenToWorld(num(sx, 0), num(sy, 0));
    const tx = Math.floor(w.x);
    const ty = Math.floor(w.y);
    if (tx < 0 || ty < 0 || tx >= this.W || ty >= this.H) return null;
    return { x: tx, y: ty };
  }

  /** 타일 인덱스 {x,y}의 중심 → CSS 픽셀 {x,y}. */
  tileToScreen(x, y) {
    if (!this.cam.zoom) return { x: 0, y: 0 };
    return this._worldToScreen(num(x, 0) + TILE_CENTER, num(y, 0) + TILE_CENTER);
  }

  /* --------------------------------------------------------------------------
   * 2.2 내부: 기본 상태/유틸
   * ------------------------------------------------------------------------ */

  terrainReady() {
    return !!(this.terrainCanvas && this.terrainBase && this.W > 0);
  }

  /**
   * inset을 반영한 fit 사각형/배율 계산.
   * fitRect = 캔버스 CSS px 기준 "(left, top, width-right-left, height-top-bottom)".
   * 인셋이 과도해 사용 가능 영역이 최소 크기(뷰포트의 30%, 최소 64px) 미만이 되면 비율을 유지해 축소한다.
   */
  _recomputeZoomBounds() {
    const cw = this.viewW;
    const ch = this.viewH;
    const W = this.W || WORLD_WIDTH;
    const H = this.H || WORLD_HEIGHT;
    if (!(cw > 0 && ch > 0)) {
      this.fitRect = { x: 0, y: 0, w: Math.max(0, cw), h: Math.max(0, ch) };
      return;
    }
    const ins = this.fitInsets || { top: 0, right: 0, bottom: 0, left: 0 };
    let left = clamp(num(ins.left, 0), 0, cw);
    let right = clamp(num(ins.right, 0), 0, cw);
    let top = clamp(num(ins.top, 0), 0, ch);
    let bottom = clamp(num(ins.bottom, 0), 0, ch);
    const minW = Math.min(cw, Math.max(64, cw * 0.30));
    const minH = Math.min(ch, Math.max(64, ch * 0.30));
    if (left + right > cw - minW) {
      const k = Math.max(0, cw - minW) / Math.max(1e-6, left + right);
      left *= k;
      right *= k;
    }
    if (top + bottom > ch - minH) {
      const k = Math.max(0, ch - minH) / Math.max(1e-6, top + bottom);
      top *= k;
      bottom *= k;
    }
    const w = Math.max(1, cw - left - right);
    const h = Math.max(1, ch - top - bottom);
    this.fitRect = { x: left, y: top, w, h };
    this.fitZoom = Math.max(0.01, Math.min(w / W, h / H) * this.fitMargin);
    this.minZoom = this.fitZoom * MIN_ZOOM_REL;
    this.maxZoom = Math.max(this.fitZoom * MAX_ZOOM_REL, MIN_MAX_ZOOM);
  }

  /**
   * fitRect 중앙에 월드 전체를 맞춘 카메라.
   * 월드 중심(W/2, H/2)이 화면의 fitRect 중앙에 오도록 cam을 보정한다:
   *   screen(worldCenter) = (worldCenter - cam) * z + viewCenter = rectCenter
   *   → cam = worldCenter + (viewCenter - rectCenter) / z
   */
  _fitCamera() {
    const fz = this.fitZoom;
    if (!(fz > 0)) return { x: this.W / 2, y: this.H / 2, zoom: fz };
    const rect = this.fitRect;
    if (!(rect && rect.w > 0 && rect.h > 0)) return { x: this.W * 0.5, y: this.H * 0.5, zoom: fz };
    const rectCx = rect.x + rect.w * 0.5;
    const rectCy = rect.y + rect.h * 0.5;
    return {
      x: this.W * 0.5 + (this.viewW * 0.5 - rectCx) / fz,
      y: this.H * 0.5 + (this.viewH * 0.5 - rectCy) / fz,
      zoom: fz,
    };
  }

  /** 현재 카메라가 (현재 fit 기준) 전체 보기 상태인지 */
  _isCameraAtFit() {
    if (!this.cam.initialized) return true;
    if (!(this.fitZoom > 0)) return true;
    const fc = this._fitCamera();
    if (!(fc.zoom > 0)) return true;
    return Math.abs(this.cam.zoom - fc.zoom) <= fc.zoom * 0.004
      && Math.abs(this.cam.x - fc.x) <= 0.05
      && Math.abs(this.cam.y - fc.y) <= 0.05;
  }

  _screenToWorld(sx, sy) {
    const z = this.cam.zoom || 1;
    return {
      x: (sx - this.viewW * 0.5) / z + this.cam.x,
      y: (sy - this.viewH * 0.5) / z + this.cam.y,
    };
  }

  _worldToScreen(wx, wy) {
    const z = this.cam.zoom || 1;
    return {
      x: (wx - this.cam.x) * z + this.viewW * 0.5,
      y: (wy - this.cam.y) * z + this.viewH * 0.5,
    };
  }

  _viewBounds(pad = 0) {
    const z = this.cam.zoom || 1;
    const hw = this.viewW / (2 * z) + pad;
    const hh = this.viewH / (2 * z) + pad;
    return { x0: this.cam.x - hw, y0: this.cam.y - hh, x1: this.cam.x + hw, y1: this.cam.y + hh };
  }

  /**
   * fitRect(인셋 적용 사용 가능 사각형) 기준 카메라 중심 클램프.
   *  - 축 방향으로 fitRect가 월드보다 넓으면(줌 아웃) 월드를 fitRect 중앙에 고정
   *  - 좁으면(줌 인) fitRect 안에 월드가 항상 덮이도록(빈 바깥 바다가 보이지 않도록) 범위 제한
   * 기본 inset 0에서는 기존 동작(전체 캔버스 기준)과 동일하다.
   */
  _clampCenter(cx, cy, z) {
    const W = this.W;
    const H = this.H;
    const vw = this.viewW;
    const vh = this.viewH;
    let rect = this.fitRect;
    if (!(rect && rect.w > 0.5 && rect.h > 0.5)) rect = { x: 0, y: 0, w: vw, h: vh };
    let x = cx;
    let y = cy;
    // X
    if (rect.w / z >= W) {
      x = W * 0.5 + (vw * 0.5 - (rect.x + rect.w * 0.5)) / z;
    } else {
      const lo = (vw * 0.5 - rect.x) / z;
      const hi = W + (vw * 0.5 - (rect.x + rect.w)) / z;
      x = clamp(x, lo, Math.max(lo, hi));
    }
    // Y
    if (rect.h / z >= H) {
      y = H * 0.5 + (vh * 0.5 - (rect.y + rect.h * 0.5)) / z;
    } else {
      const lo = (vh * 0.5 - rect.y) / z;
      const hi = H + (vh * 0.5 - (rect.y + rect.h)) / z;
      y = clamp(y, lo, Math.max(lo, hi));
    }
    return { x, y };
  }

  _clampCamera() {
    const c = this._clampCenter(this.cam.x, this.cam.y, this.cam.zoom);
    this.cam.x = c.x;
    this.cam.y = c.y;
  }

  _startTween(tx, ty, tz, dur) {
    const target = this._clampCenter(tx, ty, tz);
    this.inertia = null;
    if (!(dur > 0.001)) {
      this.cam.x = target.x;
      this.cam.y = target.y;
      this.cam.zoom = tz;
      this.tween = null;
      this.cameraDirty = true;
      return;
    }
    this.tween = {
      t: 0,
      dur,
      fromX: this.cam.x,
      fromY: this.cam.y,
      fromZ: this.cam.zoom,
      toX: target.x,
      toY: target.y,
      toZ: tz,
    };
  }

  _zoomAt(sx, sy, factor, dur) {
    const nz = clamp(this.cam.zoom * factor, this.minZoom, this.maxZoom);
    if (Math.abs(nz - this.cam.zoom) < 1e-6) return;
    const w = this._screenToWorld(sx, sy);
    const tx = w.x - (sx - this.viewW * 0.5) / nz;
    const ty = w.y - (sy - this.viewH * 0.5) / nz;
    this._startTween(tx, ty, nz, dur);
  }

  _updateCamera(step) {
    let changed = false;
    if (this.tween) {
      const tw = this.tween;
      tw.t += step;
      const k = clamp(tw.t / tw.dur, 0, 1);
      const e = easeInOutCubic(k);
      this.cam.x = lerp(tw.fromX, tw.toX, e);
      this.cam.y = lerp(tw.fromY, tw.toY, e);
      this.cam.zoom = Math.exp(lerp(Math.log(tw.fromZ), Math.log(tw.toZ), e));
      if (k >= 1) {
        this.cam.x = tw.toX;
        this.cam.y = tw.toY;
        this.cam.zoom = tw.toZ;
        this.tween = null;
        // 트윈 도중 inset/크기가 바뀌었을 수 있으므로 종료 시 유효 범위로 보정
        if (this.fitZoom > 0) {
          this.cam.zoom = clamp(this.cam.zoom, this.minZoom, this.maxZoom);
          this._clampCamera();
        }
      }
      changed = true;
    } else if (this.inertia && step > 0) {
      const I = this.inertia;
      const px = this.cam.x;
      const py = this.cam.y;
      this.cam.x += I.vx * step;
      this.cam.y += I.vy * step;
      this._clampCamera();
      if (Math.abs(this.cam.x - px) < 1e-9) I.vx = 0;
      if (Math.abs(this.cam.y - py) < 1e-9) I.vy = 0;
      const dec = Math.exp(-INERTIA_DECAY * step);
      I.vx *= dec;
      I.vy *= dec;
      if (Math.hypot(I.vx, I.vy) < 0.25) this.inertia = null;
      changed = true;
    }
    if (changed) {
      this.cameraDirty = true;
      if (this._pointer.inside && !(this._drag && this._drag.moved)) {
        this._scheduleHover(this._pointer.x, this._pointer.y);
      }
    }
  }

  _flushCameraCallback() {
    if (!this.cameraDirty) return;
    this.cameraDirty = false;
    if (typeof this.onCameraChange !== 'function') return;
    const zoom = this.fitZoom > 0 ? this.cam.zoom / this.fitZoom : 1;
    if (this.lastNotifiedZoom != null && Math.abs(zoom - this.lastNotifiedZoom) < 1e-4) return;
    this.lastNotifiedZoom = zoom;
    this.onCameraChange({ zoom });
  }

  /* --------------------------------------------------------------------------
   * 2.3 내부: 시뮬레이션 접근자 (방어적)
   * ------------------------------------------------------------------------ */

  _getCiv(id) {
    if (id == null || !this.sim) return null;
    if (typeof this.sim.getCiv === 'function') {
      try {
        const c = this.sim.getCiv(id);
        if (c) return c;
      } catch (e) { /* fallthrough */ }
    }
    const civs = this.sim.civs;
    return Array.isArray(civs) && civs[id] ? civs[id] : null;
  }

  _getCity(id) {
    if (id == null || !this.sim) return null;
    if (typeof this.sim.getCity === 'function') {
      try {
        const c = this.sim.getCity(id);
        if (c) return c;
      } catch (e) { /* fallthrough */ }
    }
    const cities = this.sim.cities;
    return Array.isArray(cities) && cities[id] ? cities[id] : null;
  }

  _civColor(id) {
    const key = String(id);
    let col = this._civColorCache.get(key);
    if (col) return col;
    const civ = this._getCiv(id);
    const p = (civ && civ.color) || {};
    const fb = PALETTE_RGB[((id | 0) % PALETTE_RGB.length + PALETTE_RGB.length) % PALETTE_RGB.length] || PALETTE_RGB[0];
    col = {
      main: hexToRgb(p.main || ''),
      bright: hexToRgb(p.bright || ''),
      dark: hexToRgb(p.dark || ''),
    };
    // 파싱 실패(누락) 필드는 팔레트로 보완
    if (!p.main) col.main = { ...fb.main };
    if (!p.bright) col.bright = { ...fb.bright };
    if (!p.dark) col.dark = { ...fb.dark };
    this._civColorCache.set(key, col);
    return col;
  }

  _ownerAt(x, y) {
    const sim = this.sim;
    if (!sim || !this.W) return -1;
    const arr = sim.tileOwner;
    if (!arr || x < 0 || y < 0 || x >= this.W || y >= this.H) return -1;
    const i = y * this.W + x;
    const v = arr[i];
    return (typeof v === 'number' && v >= 0) ? v : -1;
  }

  /** 타일 인덱스 기준 반경 내 가장 가까운 생존 도시 (내부용) */
  _findCityNearTile(tileX, tileY, radius) {
    const sim = this.sim;
    const cities = sim && sim.cities;
    if (!Array.isArray(cities)) return null;
    let best = null;
    let bd = radius * radius;
    for (let i = 0; i < cities.length; i++) {
      const c = cities[i];
      if (!c || c.alive === false || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
      const dx = c.x - tileX;
      const dy = c.y - tileY;
      const d = dx * dx + dy * dy;
      if (d <= bd) { bd = d; best = c; }
    }
    return best;
  }

  /** 문명의 대표 월드 좌표(중심 좌표계). preferCapital이면 수도 우선. */
  _civAnchorWorld(id, preferCapital) {
    const civ = this._getCiv(id);
    if (preferCapital && civ && Number.isFinite(civ.capitalX) && Number.isFinite(civ.capitalY)) {
      return { x: civ.capitalX + TILE_CENTER, y: civ.capitalY + TILE_CENTER };
    }
    if (this.borderData && this.borderData.anchors) {
      const a = this.borderData.anchors.get(id);
      if (a) return { x: a.x, y: a.y };
    }
    if (civ && Number.isFinite(civ.capitalX) && Number.isFinite(civ.capitalY)) {
      return { x: civ.capitalX + TILE_CENTER, y: civ.capitalY + TILE_CENTER };
    }
    return null;
  }

  /* ============================================================================
   * 3. 월드 레이어 (한 번만 생성)
   * ========================================================================== */

  _createCanvas(w, h) {
    if (typeof document === 'undefined') return null;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  _buildWorldLayers() {
    const world = this.world || {};
    const W = Math.round(clamp(num(world.width, WORLD_WIDTH), 8, 512));
    const H = Math.round(clamp(num(world.height, WORLD_HEIGHT), 8, 512));
    this.W = W;
    this.H = H;
    this._civColorCache = new Map();
    this.borderData = null;
    this.builtVersion = null;
    this.builtSelected = undefined;
    this.seedCandidates = [];
    this.warFronts = [];
    this._warPairsCache = [];
    this.coastLines = [];
    this.riverStrokes = [];
    this._clearEffects();
    this._hoverPending = null;
    this._hoverKey = '';

    if (typeof document === 'undefined') {
      // DOM 없는 환경(import 검증 등): 캔버스 없이 최소 상태만 유지
      this.terrainCanvas = null;
      this.terrainBase = null;
      return;
    }

    /* ---- 필드 추출 (일부 누락되어도 안전) ---- */
    const N = W * H;
    const wTerrain = (world.terrain && world.terrain.length >= N) ? world.terrain : null;
    const wLand = (world.land && world.land.length >= N) ? world.land : null;
    const wElev = (world.elevation && world.elevation.length >= N) ? world.elevation : null;
    const wMoist = (world.moisture && world.moisture.length >= N) ? world.moisture : null;
    const wTemp = (world.temperature && world.temperature.length >= N) ? world.temperature : null;
    const wSuit = (world.suitability && world.suitability.length >= N) ? world.suitability : null;
    const seaLevel = clamp(num(world.seaLevel, 0.4), 0.05, 0.9);
    const hasAnyData = !!(wTerrain || wLand || wElev);

    const terrainIds = new Uint8Array(N);
    const land = new Uint8Array(N);
    const elevation = new Float32Array(N);
    const moisture = new Float32Array(N);
    const temperature = new Float32Array(N);
    const suitability = new Float32Array(N);

    for (let y = 0; y < H; y++) {
      const latWarmth = 1 - Math.abs((y + 0.5) / H - 0.5) * 2; // 월드 온도 기본값(적도 따뜻)
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        let t = wTerrain ? wTerrain[i] : -1;
        let meta = (t >= 0 && TERRAIN_META[t]) ? TERRAIN_META[t] : null;
        let isLand;
        if (wLand) isLand = wLand[i] ? 1 : 0;
        else if (wElev) isLand = wElev[i] > seaLevel ? 1 : 0;
        else if (meta) isLand = meta.land ? 1 : 0;
        else isLand = 0;
        if (t < 0 || !meta) {
          t = hasAnyData ? (isLand ? TERRAIN.GRASSLAND : (wElev && wElev[i] > seaLevel * 0.6 ? TERRAIN.OCEAN : TERRAIN.DEEP_OCEAN)) : TERRAIN.DEEP_OCEAN;
          if (!hasAnyData) isLand = 0;
          else if (!wLand && !wElev && meta) isLand = (TERRAIN_META[t] && TERRAIN_META[t].land) ? 1 : 0;
        }
        terrainIds[i] = t;
        land[i] = isLand;
        elevation[i] = clamp(wElev ? wElev[i] : (isLand ? 0.58 : 0.22), 0, 1);
        moisture[i] = clamp(wMoist ? wMoist[i] : 0.5, 0, 1);
        temperature[i] = clamp(wTemp ? wTemp[i] : latWarmth, 0, 1);
        suitability[i] = clamp(wSuit ? wSuit[i] : (isLand ? 0.45 : 0), 0, 1);
      }
    }

    /* ---- 바다 → 가장 가까운 육지까지의 거리(Chamfer) ---- */
    const dist = new Float32Array(N);
    for (let i = 0; i < N; i++) dist[i] = land[i] ? 0 : 1e6;
    const D2 = 1.41421356;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        let d = dist[i];
        if (x > 0) d = Math.min(d, dist[i - 1] + 1);
        if (y > 0) {
          d = Math.min(d, dist[i - W] + 1);
          if (x > 0) d = Math.min(d, dist[i - W - 1] + D2);
          if (x < W - 1) d = Math.min(d, dist[i - W + 1] + D2);
        }
        dist[i] = d;
      }
    }
    for (let y = H - 1; y >= 0; y--) {
      for (let x = W - 1; x >= 0; x--) {
        const i = y * W + x;
        let d = dist[i];
        if (x < W - 1) d = Math.min(d, dist[i + 1] + 1);
        if (y < H - 1) {
          d = Math.min(d, dist[i + W] + 1);
          if (x < W - 1) d = Math.min(d, dist[i + W + 1] + D2);
          if (x > 0) d = Math.min(d, dist[i + W - 1] + D2);
        }
        dist[i] = d;
      }
    }

    this.terrainBase = {
      terrain: terrainIds, land, elevation, moisture, temperature, suitability, dist, seaLevel,
    };

    /* ---- 장식(산맥/구릉/숲) 목록 & 해안 스칼라장/랜드 마스크 ---- */
    this._buildDecor();
    // 해안선 스칼라장: 0.5*land + 0.5*blur3(land) → 반올림된 해안 컨투어(iso 0.5)가 타일 모서리를 부드럽게 잇는다.
    // 영토 채움 마스크도 같은 장을 써서 채색이 해안선 밖으로 각지게 새지 않는다.
    const landBlur = blurField3(land, W, H);
    const coastField = new Float32Array(N);
    for (let i = 0; i < N; i++) coastField[i] = 0.5 * land[i] + 0.5 * landBlur[i];
    this._buildLandMask(coastField);

    /* ---- 베이스 컬러 이미지 → 지형 캔버스 업스케일 ---- */
    const lowCanvas = this._buildBaseImage();
    const S = TERRAIN_SCALE;
    const tc = this._createCanvas(W * S, H * S);
    const tctx = tc.getContext('2d');
    tctx.imageSmoothingEnabled = true;
    tctx.imageSmoothingQuality = 'high';
    const PAD = TERRAIN_PAD;
    tctx.drawImage(lowCanvas, 0, 0, lowCanvas.width, lowCanvas.height, -PAD * S, -PAD * S, lowCanvas.width * S, lowCanvas.height * S);
    tctx.save();
    tctx.scale(S, S); // 이후 타일 단위로 그림
    this._paintTerrainOverlays(tctx, coastField);
    tctx.restore();
    // 고지도 종이 질감(미세 그레인) — 육지에만 1:1 픽셀 패턴으로 덧입힘
    const grain = this._makeGrainCanvas();
    if (grain && this.landMaskCanvas) {
      const gLayer = this._createCanvas(tc.width, tc.height);
      const gx = gLayer.getContext('2d');
      gx.fillStyle = gx.createPattern(grain, 'repeat');
      gx.fillRect(0, 0, gLayer.width, gLayer.height);
      gx.globalCompositeOperation = 'destination-in';
      gx.imageSmoothingEnabled = true;
      gx.imageSmoothingQuality = 'high';
      gx.drawImage(this.landMaskCanvas, 0, 0, this.landMaskCanvas.width, this.landMaskCanvas.height, 0, 0, gLayer.width, gLayer.height);
      tctx.save();
      tctx.globalAlpha = 0.8;
      tctx.drawImage(gLayer, 0, 0);
      tctx.restore();
    }
    this.terrainCanvas = tc;

    /* ---- 영토 채움 캔버스 ---- */
    this.ownerFillCanvas = this._createCanvas(W * S, H * S);
    this.ownerLowCanvas = null;
  }

  _makeGrainCanvas() {
    const size = 128;
    const c = this._createCanvas(size, size);
    if (!c) return null;
    const g = c.getContext('2d');
    const img = g.createImageData(size, size);
    const d = img.data;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const n = hash2(x, y, 991);
        const o = (y * size + x) * 4;
        if (n > 0.84) {
          d[o] = 255; d[o + 1] = 246; d[o + 2] = 224;
          d[o + 3] = Math.round(((n - 0.84) / 0.16) * 30);
        } else if (n < 0.14) {
          d[o] = 8; d[o + 1] = 18; d[o + 2] = 26;
          d[o + 3] = Math.round(((0.14 - n) / 0.14) * 26);
        }
      }
    }
    g.putImageData(img, 0, 0);
    return c;
  }

  _buildBaseImage() {
    const W = this.W;
    const H = this.H;
    const { terrain, land, elevation, moisture, temperature, dist, seaLevel } = this.terrainBase;
    const PAD = TERRAIN_PAD;
    const PW = W + PAD * 2;
    const PH = H + PAD * 2;

    /* --- 고도장(패딩) + 3×3 스무딩 --- */
    const hp = new Float32Array(PW * PH);
    for (let py = 0; py < PH; py++) {
      const iy = clamp(py - PAD, 0, H - 1);
      for (let px = 0; px < PW; px++) {
        const ix = clamp(px - PAD, 0, W - 1);
        const i = iy * W + ix;
        hp[py * PW + px] = land[i] ? elevation[i] : Math.min(elevation[i], seaLevel) * 0.5;
      }
    }
    const hs = new Float32Array(PW * PH);
    for (let py = 0; py < PH; py++) {
      const y0 = py > 0 ? py - 1 : 0;
      const y1 = py < PH - 1 ? py + 1 : PH - 1;
      for (let px = 0; px < PW; px++) {
        const x0 = px > 0 ? px - 1 : 0;
        const x1 = px < PW - 1 ? px + 1 : PW - 1;
        hs[py * PW + px] = (hp[y0 * PW + x0] + 2 * hp[y0 * PW + px] + hp[y0 * PW + x1]
          + 2 * hp[py * PW + x0] + 4 * hp[py * PW + px] + 2 * hp[py * PW + x1]
          + hp[y1 * PW + x0] + 2 * hp[y1 * PW + px] + hp[y1 * PW + x1]) / 16;
      }
    }

    const low = this._createCanvas(PW, PH);
    const lctx = low.getContext('2d');
    const img = lctx.createImageData(PW, PH);
    const data = img.data;
    const deepSea = { r: 8, g: 31, b: 44 };
    const oceanFallback = TERRAIN_RGB[TERRAIN.DEEP_OCEAN] ? TERRAIN_RGB[TERRAIN.DEEP_OCEAN].base : deepSea;
    const deepTint = { r: 7, g: 22, b: 34 };

    for (let py = 0; py < PH; py++) {
      const iy = clamp(py - PAD, 0, H - 1);
      for (let px = 0; px < PW; px++) {
        const ix = clamp(px - PAD, 0, W - 1);
        const i = iy * W + ix;
        const t = terrain[i];
        const meta = TERRAIN_META[t];
        const rgb = TERRAIN_RGB[t];
        const baseC = rgb ? rgb.base : oceanFallback;
        let c;
        if (land[i]) {
          const e = elevation[i];
          const m = moisture[i];
          const tmp = temperature[i];
          const shadeC = TERRAIN_RGB[t] ? TERRAIN_RGB[t].shade : baseC;
          c = { r: baseC.r, g: baseC.g, b: baseC.b };
          // 건조할수록 shade 쪽으로, 추울수록 서리 기운
          c = mixRgb(c, shadeC, (1 - m) * 0.12);
          if (tmp < 0.24) c = mixRgb(c, SNOW_TINT, (0.24 - tmp) * 1.3);
          if (e > 0.8 && t !== TERRAIN.SNOW) c = mixRgb(c, SNOW_TINT, Math.min(0.4, (e - 0.8) * 1.6));

          // 고도 기반 명암 (북서쪽 광원)
          const xl = px > 0 ? px - 1 : 0;
          const xr = px < PW - 1 ? px + 1 : PW - 1;
          const yu = py > 0 ? py - 1 : 0;
          const yd = py < PH - 1 ? py + 1 : PH - 1;
          const gx = (hs[py * PW + xr] - hs[py * PW + xl]) * 0.5 * HILLSHADE_HEIGHT_SCALE;
          const gy = (hs[yd * PW + px] - hs[yu * PW + px]) * 0.5 * HILLSHADE_HEIGHT_SCALE;
          const len = Math.sqrt(1 + gx * gx + gy * gy);
          const lit = clamp((1 + gx + gy) / len, 0.5, 1.55);
          const shadeK = 1 + (lit - 1) * HILLSHADE_STRENGTH;
          c.r *= shadeK;
          c.g *= shadeK;
          c.b *= shadeK;
          if (lit > 1) c = mixRgb(c, { r: 255, g: 236, b: 190 }, Math.min(0.24, (lit - 1) * 0.30));
          else c = mixRgb(c, { r: 14, g: 32, b: 44 }, Math.min(0.32, (1 - lit) * 0.46));

          // 미세 그레인 + 고지도 종이 톤
          const n = hash2(ix, iy, 17) - 0.5;
          c = scaleRgb(c, 1 + n * 0.07);
          c = mixRgb(c, WARM_PAPER, 0.045);
        } else {
          const d = dist[i];
          const s = Math.exp(-d / 2.6);
          c = mixRgb(baseC, COAST_SHALLOW, Math.min(0.74, Math.pow(s, 1.25) * 0.68));
          // 아주 깊은 바다는 더 어둡게
          if (d > 7) c = mixRgb(c, deepTint, Math.min(0.35, (d - 7) * 0.035));
          const n = hash2(ix, iy, 31) - 0.5;
          c = scaleRgb(c, 1 + n * 0.055);
          if (!meta) c = mixRgb(c, deepSea, 0.2);
        }
        const o = (py * PW + px) * 4;
        data[o] = clamp(c.r, 0, 255) | 0;
        data[o + 1] = clamp(c.g, 0, 255) | 0;
        data[o + 2] = clamp(c.b, 0, 255) | 0;
        data[o + 3] = 255;
      }
    }
    lctx.putImageData(img, 0, 0);
    return low;
  }

  _buildDecor() {
    const W = this.W;
    const H = this.H;
    const { terrain, land, elevation, temperature } = this.terrainBase;
    const decor = { mountains: [], hills: [], forests: [] };
    let minE = Infinity;
    let maxE = -Infinity;
    for (let i = 0; i < W * H; i++) {
      if (!land[i]) continue;
      const e = elevation[i];
      if (e < minE) minE = e;
      if (e > maxE) maxE = e;
    }
    if (!Number.isFinite(minE)) { minE = 0; maxE = 1; }
    const range = Math.max(0.08, maxE - minE);
    this.landRange = { minE, maxE: minE + range };

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (!land[i]) continue;
        const t = terrain[i];
        if (t === TERRAIN.MOUNTAIN) {
          const r1 = hash2(x, y, 101);
          const r2 = hash2(x, y, 202);
          const r3 = hash2(x, y, 303);
          const elevN = clamp((elevation[i] - minE) / range, 0, 1);
          // 능선이 이웃 타일과 과하게 겹치지 않도록 낮고 넓은 고전 지도식 봉우리
          const h = 0.5 + 0.34 * elevN + (r3 - 0.5) * 0.12;
          const ox = (r1 - 0.5) * 0.24;
          const bh = 0.32 + 0.12 * r2;
          const baseY = 0.28 + (r3 - 0.5) * 0.08;
          const apex = [ox - 0.03, baseY - h];
          const baseL = [ox - bh, baseY];
          const baseR = [ox + bh, baseY];
          const ridge = [ox + bh * 0.22, baseY];
          const temp = temperature[i];
          const snow = elevN > 0.8 || temp < 0.24;
          const line = 0.2 + 0.07 * r1;
          const sL = snow ? lerpPt(apex, baseL, line) : null;
          const sM = snow ? lerpPt(apex, ridge, line + 0.1) : null;
          const sR = snow ? lerpPt(apex, baseR, line) : null;
          decor.mountains.push({ x, y, elevN, temp, warm: temp > 0.6 && elevN < 0.55, snow, h, ox, bh, baseY, apex, baseL, baseR, ridge, sL, sM, sR });
        } else if (t === TERRAIN.HILLS) {
          const r1 = hash2(x, y, 111);
          const r2 = hash2(x, y, 222);
          const r3 = hash2(x, y, 333);
          decor.hills.push({
            x, y,
            bumps: [
              { dx: -0.14, dy: 0.1, r: 0.22 + r1 * 0.07 },
              { dx: 0.15, dy: 0.14, r: 0.17 + r2 * 0.06 + r3 * 0.03 },
            ],
          });
        } else if (t === TERRAIN.FOREST || t === TERRAIN.JUNGLE) {
          const trees = [];
          for (let k = 0; k < 3; k++) {
            const a = hash2(x, y, 400 + k * 7);
            const b = hash2(x, y, 500 + k * 7);
            const c = hash2(x, y, 600 + k * 7);
            trees.push({ dx: (a - 0.5) * 0.56, dy: (b - 0.5) * 0.52, r: 0.145 + c * 0.075 });
          }
          decor.forests.push({ x, y, jungle: t === TERRAIN.JUNGLE, trees });
        }
      }
    }
    this.decor = decor;
  }

  /**
   * 랜드 마스크(타일당 1px, 알파 = 해안 스칼라장의 부드러운 임계).
   * 업스케일 시 50% 알파 등치선이 지형 해안 컨투어와 정확히 일치한다.
   */
  _buildLandMask(coastField) {
    const W = this.W;
    const H = this.H;
    const c = this._createCanvas(W, H);
    if (!c) return;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(W, H);
    const data = img.data;
    for (let i = 0; i < W * H; i++) {
      const v = clamp((coastField[i] - 0.36) / 0.28, 0, 1);
      const o = i * 4;
      data[o] = 255;
      data[o + 1] = 255;
      data[o + 2] = 255;
      data[o + 3] = Math.round(v * 255);
    }
    ctx.putImageData(img, 0, 0);
    this.landMaskCanvas = c;
  }

  /* --------------------------------------------------------------------------
   * 3.1 지형 오버레이 (ctx는 타일 단위로 스케일된 상태)
   * ------------------------------------------------------------------------ */

  _paintTerrainOverlays(ctx, coastField) {
    const W = this.W;
    const H = this.H;
    const { land, dist, elevation } = this.terrainBase;

    /* (1) 잔잔한 파도 표시 */
    const waves = new Path2D();
    const waveCount = Math.max(24, Math.round((W * H) / 62));
    for (let k = 0; k < waveCount; k++) {
      const tx = Math.floor(hash2(k, 1, 7) * W);
      const ty = Math.floor(hash2(k, 2, 7) * H);
      const i = ty * W + tx;
      if (land[i] || dist[i] < 1.3) continue;
      const px = tx + 0.5 + (hash2(k, 3, 7) - 0.5) * 0.6;
      const py = ty + 0.5 + (hash2(k, 4, 7) - 0.5) * 0.6;
      const s = 0.26 + hash2(k, 5, 7) * 0.3;
      waves.moveTo(px - s, py);
      waves.quadraticCurveTo(px - s * 0.5, py - s * 0.36, px, py);
      waves.quadraticCurveTo(px + s * 0.5, py + s * 0.36, px + s, py);
      waves.moveTo(px - s * 0.55, py + s * 0.44);
      waves.quadraticCurveTo(px - s * 0.1, py + s * 0.2, px + s * 0.4, py + s * 0.36);
    }
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(170,222,228,0.13)';
    ctx.lineWidth = 0.065;
    ctx.stroke(waves);
    ctx.restore();

    /* (2) 숲/밀림 캐노피 얼룩 + 구릉 음영 (저배율용 베이크) */
    const fDark = new Path2D();
    const fLight = new Path2D();
    const jDark = new Path2D();
    const jLight = new Path2D();
    const { terrain } = this.terrainBase;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const t = terrain[i];
        if (t !== TERRAIN.FOREST && t !== TERRAIN.JUNGLE) continue;
        const isJ = t === TERRAIN.JUNGLE;
        const blobs = isJ ? 4 : 3;
        for (let b = 0; b < blobs; b++) {
          const r1 = hash2(x, y, 50 + b);
          const r2 = hash2(x, y, 60 + b);
          const r3 = hash2(x, y, 70 + b);
          const cx = x + 0.5 + (r1 - 0.5) * 0.46;
          const cy = y + 0.5 + (r2 - 0.5) * 0.46;
          const rad = 0.11 + r3 * 0.1;
          const target = b === 0 ? (isJ ? jDark : fDark) : (isJ ? jLight : fLight);
          target.moveTo(cx + rad, cy);
          target.arc(cx, cy, rad, 0, TAU);
        }
      }
    }
    ctx.save();
    ctx.fillStyle = 'rgba(10,34,24,0.26)';
    ctx.fill(fDark);
    ctx.fillStyle = 'rgba(156,196,116,0.16)';
    ctx.fill(fLight);
    ctx.fillStyle = 'rgba(6,34,28,0.28)';
    ctx.fill(jDark);
    ctx.fillStyle = 'rgba(96,176,112,0.15)';
    ctx.fill(jLight);
    ctx.restore();

    /* (3) 해안선 (스무스 컨투어): 글로우 → 모래빛 하이라이트 → 어두운 잉크 */
    const coastLines = marchingSquares(coastField, W, H, 0.5);
    const coastPath = new Path2D();
    // 고배율 벡터 오버레이용으로 보관 (바운딩 박스 포함)
    this.coastLines = coastLines.map((line) => {
      let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
      for (let k = 0; k < line.length; k++) {
        const px = line[k][0];
        const py = line[k][1];
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (py < y0) y0 = py;
        if (py > y1) y1 = py;
      }
      return { pts: line, x0, y0, x1, y1 };
    });
    for (const line of coastLines) {
      coastPath.moveTo(line[0][0], line[0][1]);
      for (let k = 1; k < line.length; k++) coastPath.lineTo(line[k][0], line[k][1]);
    }
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // 바다쪽 은은한 글로우
    ctx.save();
    ctx.strokeStyle = 'rgba(104,196,208,0.13)';
    ctx.lineWidth = 1.0;
    ctx.shadowColor = 'rgba(96,188,202,0.42)';
    ctx.shadowBlur = 5;
    ctx.stroke(coastPath);
    ctx.restore();
    // 따뜻한 모래빛 해안 하이라이트
    ctx.strokeStyle = 'rgba(240,224,180,0.44)';
    ctx.lineWidth = 0.28;
    ctx.stroke(coastPath);
    // 어두운 잉크 라인
    ctx.strokeStyle = 'rgba(12,24,28,0.74)';
    ctx.lineWidth = 0.105;
    ctx.stroke(coastPath);
    ctx.restore();

    /* (4) 고도 등고선 (희미한 지도 질감) */
    if (this.landRange) {
      const { minE, maxE } = this.landRange;
      const range = maxE - minE;
      if (range > 0.07) {
        const elevSmooth = blurField3(elevation, W, H);
        const contourPath = new Path2D();
        const levels = [minE + range * 0.42, minE + range * 0.7];
        const isLandTile = (fx, fy) => {
          const ix = clamp(Math.floor(fx), 0, W - 1);
          const iy = clamp(Math.floor(fy), 0, H - 1);
          return land[iy * W + ix] === 1;
        };
        for (const lv of levels) {
          const lines = marchingSquares(elevSmooth, W, H, lv, isLandTile);
          for (const line of lines) {
            contourPath.moveTo(line[0][0], line[0][1]);
            for (let k = 1; k < line.length; k++) contourPath.lineTo(line[k][0], line[k][1]);
          }
        }
        ctx.save();
        ctx.strokeStyle = 'rgba(26,36,34,0.16)';
        ctx.lineWidth = 0.055;
        ctx.lineJoin = 'round';
        ctx.stroke(contourPath);
        ctx.restore();
      }
    }

    /* (5) 강 (곡선 폴리라인 + 옅은 하이라이트) */
    this._paintRivers(ctx);

    /* (6) 산맥/구릉 베이크 (저배율에서도 능선이 보이도록) */
    this._paintBakedRelief(ctx);

    /* (7) 지도 가장자리 비네트 */
    const edge = 3.2;
    const grad = (x0, y0, x1, y1) => {
      const g = ctx.createLinearGradient(x0, y0, x1, y1);
      g.addColorStop(0, 'rgba(3,10,16,0.42)');
      g.addColorStop(1, 'rgba(3,10,16,0)');
      return g;
    };
    ctx.save();
    ctx.fillStyle = grad(0, 0, 0, edge);
    ctx.fillRect(0, 0, W, edge);
    ctx.fillStyle = grad(0, H, 0, H - edge);
    ctx.fillRect(0, H - edge, W, edge);
    ctx.fillStyle = grad(0, 0, edge, 0);
    ctx.fillRect(0, 0, edge, H);
    ctx.fillStyle = grad(W, 0, W - edge, 0);
    ctx.fillRect(W - edge, 0, edge, H);
    ctx.restore();
  }

  _paintRivers(ctx) {
    const world = this.world || {};
    const W = this.W;
    const H = this.H;
    const rivers = Array.isArray(world.rivers) ? world.rivers : null;
    const strokes = [];
    if (rivers && rivers.length) {
      for (const r of rivers) {
        if (!r || !Array.isArray(r.points) || r.points.length < 2) continue;
        const pts = [];
        for (const p of r.points) {
          const x = num(p && p.x, NaN);
          const y = num(p && p.y, NaN);
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          // 강 폴리라인 좌표는 이미 타일 중심 기준 연속 좌표 (예: 154.5, 10.5)
          const wx = x;
          const wy = y;
          const prev = pts[pts.length - 1];
          if (prev && Math.abs(prev.x - wx) < 1e-4 && Math.abs(prev.y - wy) < 1e-4) continue;
          pts.push({ x: wx, y: wy });
        }
        if (pts.length < 2) continue;
        const smooth = smoothCatmullRom(pts, 6);
        const w = 0.105 + 0.075 * clamp(num(r.width, 1.2), 0.6, 3.4);
        let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
        for (let k = 0; k < smooth.length; k++) {
          const px = smooth[k].x;
          const py = smooth[k].y;
          if (px < x0) x0 = px;
          if (px > x1) x1 = px;
          if (py < y0) y0 = py;
          if (py > y1) y1 = py;
        }
        strokes.push({ pts: smooth, w, x0, y0, x1, y1 });
      }
    } else if (world.river && world.river.length >= W * H) {
      // 폴리라인이 없을 때의 폴백: 강 타일을 점/선분으로 잇기
      const river = world.river;
      const segs = new Path2D();
      const dots = new Path2D();
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const v = river[y * W + x];
          if (!v) continue;
          const cx = x + 0.5;
          const cy = y + 0.5;
          let linked = false;
          if (x < W - 1 && river[y * W + x + 1]) { segs.moveTo(cx, cy); segs.lineTo(cx + 1, cy); linked = true; }
          if (y < H - 1 && river[(y + 1) * W + x]) { segs.moveTo(cx, cy); segs.lineTo(cx, cy + 1); linked = true; }
          if (!linked) { dots.moveTo(cx + 0.1, cy); dots.arc(cx, cy, 0.1, 0, TAU); }
        }
      }
      ctx.save();
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(22,56,74,0.85)';
      ctx.lineWidth = 0.15;
      ctx.stroke(segs);
      ctx.strokeStyle = 'rgba(128,190,208,0.6)';
      ctx.lineWidth = 0.07;
      ctx.stroke(segs);
      ctx.fillStyle = 'rgba(22,56,74,0.8)';
      ctx.fill(dots);
      ctx.restore();
      return;
    }
    this.riverStrokes = strokes;
    if (!strokes.length) return;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of strokes) {
      const path = new Path2D();
      path.moveTo(s.pts[0].x, s.pts[0].y);
      for (let i = 1; i < s.pts.length; i++) path.lineTo(s.pts[i].x, s.pts[i].y);
      ctx.strokeStyle = 'rgba(16,48,68,0.9)';
      ctx.lineWidth = s.w;
      ctx.stroke(path);
      ctx.strokeStyle = 'rgba(110,184,212,0.78)';
      ctx.lineWidth = s.w * 0.5;
      ctx.stroke(path);
      ctx.strokeStyle = 'rgba(226,244,250,0.42)';
      ctx.lineWidth = Math.max(0.03, s.w * 0.18);
      ctx.stroke(path);
    }
    ctx.restore();
  }

  _paintBakedRelief(ctx) {
    const { mountains, hills } = this.decor;

    /* 구릉: 작은 반원 두 개 + 하이라이트 */
    if (hills.length) {
      const dark = new Path2D();
      const lit = new Path2D();
      for (const h of hills) {
        const bx = h.x + 0.5;
        const by = h.y + 0.5;
        for (const b of h.bumps) {
          const cx = bx + b.dx;
          const cy = by + b.dy;
          dark.moveTo(cx - b.r, cy);
          dark.arc(cx, cy, b.r, Math.PI, TAU);
          dark.closePath();
          const r2 = b.r * 0.6;
          const cx2 = cx - b.r * 0.16;
          const cy2 = cy - b.r * 0.1;
          lit.moveTo(cx2 - r2, cy2);
          lit.arc(cx2, cy2, r2, Math.PI, TAU);
          lit.closePath();
        }
      }
      ctx.save();
      ctx.fillStyle = 'rgba(22,34,32,0.10)';
      ctx.fill(dark);
      ctx.fillStyle = 'rgba(250,238,206,0.09)';
      ctx.fill(lit);
      ctx.restore();
    }

    /* 산맥: 그림자 + 좌면(밝음)/우면(어두움) + 설산 캡 */
    if (mountains.length) {
      const shadow = new Path2D();
      const lit = new Path2D();
      const dark = new Path2D();
      const snow = new Path2D();
      for (const m of mountains) {
        const bx = m.x + 0.5;
        const by = m.y + 0.5;
        const shx = bx + m.ox + 0.17;
        const shy = by + m.baseY + 0.02;
        shadow.moveTo(shx + m.bh * 0.95, shy);
        shadow.ellipse(shx, shy, m.bh * 0.95, 0.11, 0, 0, TAU);
        const ax = bx + m.apex[0];
        const ay = by + m.apex[1];
        const lx = bx + m.baseL[0];
        const ly = by + m.baseL[1];
        const rx = bx + m.baseR[0];
        const ry = by + m.baseR[1];
        const gx = bx + m.ridge[0];
        const gy = by + m.ridge[1];
        lit.moveTo(ax, ay); lit.lineTo(lx, ly); lit.lineTo(gx, gy); lit.closePath();
        dark.moveTo(ax, ay); dark.lineTo(gx, gy); dark.lineTo(rx, ry); dark.closePath();
        if (m.snow) {
          snow.moveTo(ax, ay);
          snow.lineTo(bx + m.sL[0], by + m.sL[1]);
          snow.lineTo(bx + m.sM[0], by + m.sM[1]);
          snow.lineTo(bx + m.sR[0], by + m.sR[1]);
          snow.closePath();
        }
      }
      ctx.save();
      ctx.fillStyle = 'rgba(4,12,16,0.20)';
      ctx.fill(shadow);
      ctx.fillStyle = 'rgba(220,212,194,0.80)';
      ctx.fill(lit);
      ctx.fillStyle = 'rgba(50,62,70,0.86)';
      ctx.fill(dark);
      ctx.fillStyle = 'rgba(244,247,244,0.86)';
      ctx.fill(snow);
      ctx.restore();
    }
  }

  /* ============================================================================
   * 4. 동적 레이어 (sim.version 변경 시에만 재생성)
   * ========================================================================== */

  _syncLayers() {
    if (!this.terrainReady()) return;
    const sim = this.sim;
    const v = sim ? (Number.isFinite(sim.version) ? sim.version : 0) : -1;
    let rebuilt = false;
    if (this.builtVersion !== v || !this.borderData) {
      this._rebuildDynamic();
      this.builtVersion = v;
      rebuilt = true;
    }
    if (this.builtSelected !== this.selectedCiv || rebuilt || !this.ownerFillCanvas) {
      this._buildOwnerFill();
      this.builtSelected = this.selectedCiv;
    }
  }

  _rebuildDynamic() {
    const W = this.W;
    const H = this.H;
    const N = W * H;
    const sim = this.sim;
    const land = this.terrainBase.land;
    const suit = this.terrainBase.suitability;
    const owner = (sim && sim.tileOwner && sim.tileOwner.length >= N) ? sim.tileOwner : null;

    const casing = [];
    const byCiv = new Map();
    const frontMap = new Map();
    const sums = new Map(); // civId → {sx, sy, n}

    const addEdge = (civId, edge) => {
      let list = byCiv.get(civId);
      if (!list) { list = []; byCiv.set(civId, list); }
      list.push(edge);
    };
    const ownerOf = (i) => {
      if (!owner) return -1;
      const v = owner[i];
      return typeof v === 'number' && v >= 0 ? v : -1;
    };
    // 8방향 모두 육지로 둘러싸인 1타일 내륙 호수 — 사각형 국경선을 그리지 않는다
    const isEnclosedLake = (sx, sy) => {
      if (sx < 0 || sy < 0 || sx >= W || sy >= H) return false;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const xx = sx + dx;
          const yy = sy + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          if (land[yy * W + xx] !== 1) return false;
        }
      }
      return true;
    };
    // 문명 영토에 완전히 둘러싸인 1타일 무주지(구멍) — 체크박스 같은 사각 테두리를 피한다
    const isEnclosedWildHole = (sx, sy, c) => {
      if (sx <= 0 || sy <= 0 || sx >= W - 1 || sy >= H - 1) return false;
      const ii = sy * W + sx;
      if (land[ii] !== 1 || ownerOf(ii) >= 0) return false;
      return ownerOf(ii - 1) === c && ownerOf(ii + 1) === c && ownerOf(ii - W) === c && ownerOf(ii + W) === c;
    };

    if (owner) {
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          const c = ownerOf(i);
          if (c >= 0) {
            let s = sums.get(c);
            if (!s) { s = { sx: 0, sy: 0, n: 0 }; sums.set(c, s); }
            s.sx += x + 0.5;
            s.sy += y + 0.5;
            s.n += 1;
          }
          // 오른쪽/아래 이웃만 검사 (경계당 한 번)
          for (let dir = 0; dir < 2; dir++) {
            const dx = dir === 0 ? 1 : 0;
            const dy = dir === 0 ? 0 : 1;
            const nx = x + dx;
            const ny = y + dy;
            let nc = -1;
            let nLand = false;
            if (nx < W && ny < H) {
              nc = ownerOf(ny * W + nx);
              nLand = nc >= 0 ? true : land[ny * W + nx] === 1;
            }
            if (c === nc) continue;
            if (c < 0 && nc < 0) continue;
            const curLand = c >= 0 ? true : land[i] === 1;
            const isCoast = !(curLand && nLand && (c >= 0 || land[i] === 1));
            // 공유 변의 기하 (타일 경계 좌표계)
            let x0; let y0; let x1; let y1;
            if (dx === 1) { x0 = x + 1; y0 = y; x1 = x + 1; y1 = y + 1; } else { x0 = x; y0 = y + 1; x1 = x + 1; y1 = y + 1; }
            // 1타일 내륙 호수/무주지 구멍에 접한 변은 국경선을 생략 (지형 해안선·채움으로 자연스럽게 처리)
            let skipEdge = false;
            if (c >= 0 && nc < 0 && nx < W && ny < H) {
              const ni = ny * W + nx;
              skipEdge = land[ni] !== 1 ? isEnclosedLake(nx, ny) : isEnclosedWildHole(nx, ny, c);
            } else if (nc >= 0 && c < 0) {
              skipEdge = land[i] !== 1 ? isEnclosedLake(x, y) : isEnclosedWildHole(x, y, nc);
            }
            if (skipEdge) continue;
            const coastEdge = isCoast || (c >= 0 && nc < 0 && !nLand) || (nc >= 0 && c < 0 && !curLand);
            if (!coastEdge) casing.push({ x0, y0, x1, y1 });
            if (c >= 0) addEdge(c, { x0, y0, x1, y1, nx: dx, ny: dy, other: nc, coast: coastEdge });
            if (nc >= 0) addEdge(nc, { x0, y0, x1, y1, nx: -dx, ny: -dy, other: c, coast: coastEdge });
            if (c >= 0 && nc >= 0 && c !== nc) {
              const lo = Math.min(c, nc);
              const hi = Math.max(c, nc);
              const key = `${lo}:${hi}`;
              let list = frontMap.get(key);
              if (!list) { list = []; frontMap.set(key, list); }
              if (c < nc) list.push({ x0, y0, x1, y1 });
            }
          }
        }
      }
    }

    /* 문명 라벨 앵커: 영토 무게중심에 가장 가까운 소유 타일 */
    const anchors = new Map();
    if (owner && sums.size) {
      const best = new Map();
      for (const [c, s] of sums) {
        best.set(c, { cx: s.sx / s.n, cy: s.sy / s.n, d: Infinity, x: s.cx || 0, y: 0 });
      }
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const c = ownerOf(y * W + x);
          if (c < 0) continue;
          const b = best.get(c);
          if (!b) continue;
          const dx = x + 0.5 - b.cx;
          const dy = y + 0.5 - b.cy;
          const d = dx * dx + dy * dy;
          if (d < b.d) { b.d = d; b.x = x; b.y = y; }
        }
      }
      for (const [c, b] of best) {
        const s = sums.get(c);
        anchors.set(c, { x: b.x + 0.5, y: b.y + 0.5, tiles: s.n });
      }
    }

    /* 전쟁 프론트 캐시 */
    const pairs = [];
    if (sim) {
      if (typeof sim.getWarPairs === 'function') {
        try {
          const wp = sim.getWarPairs();
          if (Array.isArray(wp)) {
            for (const p of wp) if (p && p.a != null && p.b != null && p.a !== p.b) pairs.push({ a: Math.min(p.a, p.b), b: Math.max(p.a, p.b) });
          }
        } catch (e) { /* ignore */ }
      }
      if (!pairs.length && Array.isArray(sim.civs)) {
        for (const civ of sim.civs) {
          if (!civ || civ.alive === false || !Array.isArray(civ.wars)) continue;
          for (const enemy of civ.wars) {
            if (enemy == null || enemy === civ.id) continue;
            pairs.push({ a: Math.min(civ.id, enemy), b: Math.max(civ.id, enemy) });
          }
        }
      }
    }
    const seen = new Set();
    const warPairs = [];
    for (const p of pairs) {
      const key = `${p.a}:${p.b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      warPairs.push(p);
    }
    this._warPairsCache = warPairs;
    this.warFronts = warPairs.map((p) => ({
      a: p.a, b: p.b, edges: frontMap.get(`${p.a}:${p.b}`) || [], nextSpark: 0,
    }));

    /* 씨앗 도구 후보 타일: 무주지 + 육지 + 적합도 ≥ 0.35 + 도시와 거리 ≥ 5 */
    const nearCity = new Uint8Array(N);
    const cities = (sim && Array.isArray(sim.cities)) ? sim.cities : [];
    for (let k = 0; k < cities.length; k++) {
      const c = cities[k];
      if (!c || c.alive === false || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
      const cx = Math.round(c.x);
      const cy = Math.round(c.y);
      for (let dy = -5; dy <= 5; dy++) {
        const yy = cy + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -5; dx <= 5; dx++) {
          if (dx * dx + dy * dy >= 25) continue;
          const xx = cx + dx;
          if (xx < 0 || xx >= W) continue;
          nearCity[yy * W + xx] = 1;
        }
      }
    }
    const cand = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (ownerOf(i) >= 0) continue;
        if (!land[i] || suit[i] < 0.35 || nearCity[i]) continue;
        cand.push({ x, y, s: suit[i] });
      }
    }
    if (cand.length > 650) {
      cand.sort((a, b) => b.s - a.s);
      cand.length = 650;
    }
    this.seedCandidates = cand;

    this.borderData = { casing, byCiv, anchors, civIds: Array.from(byCiv.keys()) };

    // 장기 실행 시 문명 색 캐시가 무한히 커지지 않게 정리
    if (this._civColorCache.size > 96) {
      const keep = new Set(Array.from(byCiv.keys()).map(String));
      if (this.selectedCiv != null) keep.add(String(this.selectedCiv));
      for (const k of Array.from(this._civColorCache.keys())) if (!keep.has(k)) this._civColorCache.delete(k);
    }
  }

  _buildOwnerFill() {
    const W = this.W;
    const H = this.H;
    if (!W || !H || !this.landMaskCanvas || !this.ownerFillCanvas) return;
    const S = TERRAIN_SCALE;
    const SS = OWNER_SRC_SCALE;
    const lw = W * SS;
    const lh = H * SS;
    const sim = this.sim;
    const owner = (sim && sim.tileOwner && sim.tileOwner.length >= W * H) ? sim.tileOwner : null;
    const land = this.terrainBase.land;
    const sel = this.selectedCiv;
    const anySel = sel != null;

    if (!this.ownerLowCanvas) {
      this.ownerLowCanvas = this._createCanvas(lw, lh);
    }
    const lowCtx = this.ownerLowCanvas.getContext('2d');
    const img = lowCtx.createImageData(lw, lh);
    const data = img.data;

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (!land[i]) continue;
        let c = -1;
        if (owner) {
          const v = owner[i];
          if (typeof v === 'number' && v >= 0) c = v;
        }
        if (c < 0) continue;
        const col = this._civColor(c);
        const civ = this._getCiv(c);
        const dead = !!(civ && civ.alive === false);
        let alpha = (c === sel) ? 0.48 : (anySel ? 0.30 : 0.35);
        if (dead) alpha *= 0.5;
        let rgb = (c === sel) ? mixRgb(col.main, col.bright, 0.12) : mixRgb(col.main, col.dark, 0.16);
        if (dead) rgb = mixRgb(rgb, { r: 118, g: 120, b: 122 }, 0.45);
        const R = clamp(Math.round(rgb.r), 0, 255);
        const G = clamp(Math.round(rgb.g), 0, 255);
        const B = clamp(Math.round(rgb.b), 0, 255);
        const A = Math.round(alpha * 255);
        for (let yy = 0; yy < SS; yy++) {
          for (let xx = 0; xx < SS; xx++) {
            const o = ((y * SS + yy) * lw + (x * SS + xx)) * 4;
            data[o] = R;
            data[o + 1] = G;
            data[o + 2] = B;
            data[o + 3] = A;
          }
        }
      }
    }
    lowCtx.putImageData(img, 0, 0);

    const fc = this.ownerFillCanvas;
    const fctx = fc.getContext('2d');
    fctx.save();
    fctx.setTransform(1, 0, 0, 1, 0, 0);
    fctx.globalCompositeOperation = 'source-over';
    fctx.globalAlpha = 1;
    fctx.clearRect(0, 0, fc.width, fc.height);
    fctx.imageSmoothingEnabled = true;
    fctx.imageSmoothingQuality = 'high';
    fctx.drawImage(this.ownerLowCanvas, 0, 0, lw, lh, 0, 0, W * S, H * S);
    fctx.globalCompositeOperation = 'destination-in';
    fctx.drawImage(this.landMaskCanvas, 0, 0, this.landMaskCanvas.width, this.landMaskCanvas.height, 0, 0, W * S, H * S);
    fctx.restore();
  }

  /* ============================================================================
   * 5. 매 프레임 렌더링
   * ========================================================================== */

  /**
   * 바다 배경 + 화면 비네트를 백스토어 해상도로 한 번 구워 매 프레임 1:1 블릿.
   * (작은 캔버스를 확대해 그리면 소프트웨어 래스터에서 수 ms가 들지만 1:1 복사는 저렴)
   */
  _buildBackgroundCanvas() {
    const vw = this.viewW;
    const vh = this.viewH;
    if (!(vw > 0 && vh > 0)) return;
    const bw = Math.max(1, Math.round(vw * this.dpr));
    const bh = Math.max(1, Math.round(vh * this.dpr));
    const c = this._createCanvas(bw, bh);
    if (!c) return;
    const g = c.getContext('2d');
    const bg = g.createRadialGradient(bw * 0.5, bh * 0.42, Math.min(bw, bh) * 0.1, bw * 0.5, bh * 0.5, Math.hypot(bw, bh) * 0.62);
    bg.addColorStop(0, '#0e3040');
    bg.addColorStop(0.55, '#081f2c');
    bg.addColorStop(1, '#040f17');
    g.fillStyle = bg;
    g.fillRect(0, 0, bw, bh);
    // 화면 전체 비네트도 함께 굽는다
    const vg = g.createRadialGradient(bw * 0.5, bh * 0.5, Math.min(bw, bh) * 0.36, bw * 0.5, bh * 0.5, Math.hypot(bw, bh) * 0.6);
    vg.addColorStop(0, 'rgba(2,8,13,0)');
    vg.addColorStop(1, 'rgba(2,8,13,0.5)');
    g.fillStyle = vg;
    g.fillRect(0, 0, bw, bh);
    this.bgCanvas = c;
  }

  _drawBackground(ctx) {
    if (!this.bgCanvas && typeof document !== 'undefined') this._buildBackgroundCanvas();
    if (this.bgCanvas) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(this.bgCanvas, 0, 0, this.viewW, this.viewH);
    } else {
      ctx.fillStyle = SEA_BG;
      ctx.fillRect(0, 0, this.viewW, this.viewH);
    }
  }

  /** 월드 좌표 [0,W]×[0,H]에 정확히 대응하는 오프스크린 이미지를 보이는 부분만 잘라 그림 */
  _drawWorldImage(ctx, img) {
    const W = this.W;
    const H = this.H;
    const z = this.cam.zoom;
    const v = this._viewBounds(0.02);
    const x0 = Math.max(0, v.x0);
    const y0 = Math.max(0, v.y0);
    const x1 = Math.min(W, v.x1);
    const y1 = Math.min(H, v.y1);
    if (x1 <= x0 || y1 <= y0) return;
    const ix = img.width / W;
    const iy = img.height / H;
    const s = this._worldToScreen(x0, y0);
    ctx.drawImage(
      img,
      x0 * ix, y0 * iy, (x1 - x0) * ix, (y1 - y0) * iy,
      s.x, s.y, (x1 - x0) * z, (y1 - y0) * z,
    );
  }

  _drawTerrain(ctx) {
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    // 지형 베이스는 부드러운 색면 + 벡터 디테일 구조라 bilinear('low')로도 고품질과 시각 차이가 거의 없고
    // 소프트웨어 래스터에서 수 배 빠르다.
    ctx.imageSmoothingQuality = 'low';
    this._drawWorldImage(ctx, this.terrainCanvas);
    ctx.restore();
  }

  _drawOwnerFill(ctx) {
    if (!this.ownerFillCanvas) return;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    // 영토 채움은 부드러운 수채화 번짐 레이어라 bilinear로 충분
    ctx.imageSmoothingQuality = 'low';
    this._drawWorldImage(ctx, this.ownerFillCanvas);
    ctx.restore();
  }

  /**
   * 고배율에서 강·해안선을 벡터로 다시 그려 선명하게 (구운 지형은 확대 시 부드러워지므로).
   * 굵은 모래빛 라인 위에 가는 잉크 라인을 얹어 고지도 해안선 느낌을 유지.
   */
  _drawVectorHydro(ctx, rel) {
    const z = this.cam.zoom;
    const view = this._viewBounds(0.6);
    const cam = this.cam;
    const ox = this.viewW * 0.5;
    const oy = this.viewH * 0.5;
    /**
     * 폴리라인 중 화면과 교차하는 구간(런)만 Path2D에 추가해 테셀레이션 비용을 줄인다.
     * (큰 해안선 폴리라인 전체를 매 프레임 스트로크하면 소프트웨어 래스터에서 수 ms 소요)
     */
    const traceVisible = (path, pts, isPair) => {
      const pad = 28 / z;
      const vx0 = view.x0 - pad;
      const vx1 = view.x1 + pad;
      const vy0 = view.y0 - pad;
      const vy1 = view.y1 + pad;
      let drawing = false;
      let prevX = 0;
      let prevY = 0;
      let hasPrev = false;
      for (let k = 0; k < pts.length; k++) {
        const wx = isPair ? pts[k][0] : pts[k].x;
        const wy = isPair ? pts[k][1] : pts[k].y;
        const px = (wx - cam.x) * z + ox;
        const py = (wy - cam.y) * z + oy;
        const inView = wx >= vx0 && wx <= vx1 && wy >= vy0 && wy <= vy1;
        if (inView) {
          if (!drawing) {
            if (hasPrev) {
              path.moveTo(prevX, prevY);
              path.lineTo(px, py);
            } else {
              path.moveTo(px, py);
            }
            drawing = true;
          } else {
            path.lineTo(px, py);
          }
        } else if (drawing) {
          path.lineTo(px, py);
          drawing = false;
        }
        prevX = px;
        prevY = py;
        hasPrev = true;
      }
    };
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // 강
    if (rel >= 2.0 && this.riverStrokes && this.riverStrokes.length) {
      for (let i = 0; i < this.riverStrokes.length; i++) {
        const s = this.riverStrokes[i];
        if (s.x1 < view.x0 || s.x0 > view.x1 || s.y1 < view.y0 || s.y0 > view.y1) continue;
        const path = new Path2D();
        traceVisible(path, s.pts, false);
        const w = s.w * z;
        ctx.strokeStyle = 'rgba(16,48,68,0.86)';
        ctx.lineWidth = Math.max(1.2, w);
        ctx.stroke(path);
        ctx.strokeStyle = 'rgba(118,190,214,0.78)';
        ctx.lineWidth = Math.max(0.6, w * 0.46);
        ctx.stroke(path);
      }
    }
    // 해안선
    if (rel >= DETAIL_COAST_REL && this.coastLines && this.coastLines.length) {
      const path = new Path2D();
      let count = 0;
      for (let i = 0; i < this.coastLines.length; i++) {
        const c = this.coastLines[i];
        if (c.x1 < view.x0 || c.x0 > view.x1 || c.y1 < view.y0 || c.y0 > view.y1) continue;
        traceVisible(path, c.pts, true);
        count++;
      }
      if (count) {
        ctx.strokeStyle = 'rgba(244,228,186,0.42)';
        ctx.lineWidth = Math.max(2.0, Math.min(4.2, z * 0.15));
        ctx.stroke(path);
        ctx.strokeStyle = 'rgba(10,22,26,0.72)';
        ctx.lineWidth = Math.max(1.0, Math.min(2.0, z * 0.07));
        ctx.stroke(path);
      }
    }
    ctx.restore();
  }

  /** 고배율에서 해안선/강/산맥/구릉/나무를 벡터로 다시 그려 선명하게 */
  _drawDetailSymbols(ctx) {
    const rel = this.cam.zoom / this.fitZoom;
    if (rel < DETAIL_MOUNTAIN_REL) return;
    this._drawVectorHydro(ctx, rel);
    const z = this.cam.zoom;
    const view = this._viewBounds(1.3);
    const cam = this.cam;
    const ox = this.viewW * 0.5;
    const oy = this.viewH * 0.5;
    const sx = (wx) => (wx - cam.x) * z + ox;
    const sy = (wy) => (wy - cam.y) * z + oy;

    /* --- 산맥 --- */
    const mountains = this.decor.mountains;
    if (mountains.length) {
      const lit = new Path2D();
      const dark = new Path2D();
      const warmLit = new Path2D();
      const warmDark = new Path2D();
      const snow = new Path2D();
      const ridge = new Path2D();
      let count = 0;
      for (let k = 0; k < mountains.length; k++) {
        const m = mountains[k];
        if (m.x + 1.2 < view.x0 || m.x - 0.3 > view.x1 || m.y + 1.0 < view.y0 || m.y - 0.8 > view.y1) continue;
        const bx = sx(m.x + 0.5);
        const by = sy(m.y + 0.5);
        const ax = bx + m.apex[0] * z;
        const ay = by + m.apex[1] * z;
        const lx = bx + m.baseL[0] * z;
        const ly = by + m.baseL[1] * z;
        const rx = bx + m.baseR[0] * z;
        const ry = by + m.baseR[1] * z;
        const gx = bx + m.ridge[0] * z;
        const gy = by + m.ridge[1] * z;
        const lp = m.warm ? warmLit : lit;
        const dp = m.warm ? warmDark : dark;
        lp.moveTo(ax, ay); lp.lineTo(lx, ly); lp.lineTo(gx, gy); lp.closePath();
        dp.moveTo(ax, ay); dp.lineTo(gx, gy); dp.lineTo(rx, ry); dp.closePath();
        ridge.moveTo(ax, ay); ridge.lineTo(gx, gy);
        if (m.snow) {
          snow.moveTo(ax, ay);
          snow.lineTo(bx + m.sL[0] * z, by + m.sL[1] * z);
          snow.lineTo(bx + m.sM[0] * z, by + m.sM[1] * z);
          snow.lineTo(bx + m.sR[0] * z, by + m.sR[1] * z);
          snow.closePath();
        }
        count++;
      }
      if (count) {
        ctx.save();
        ctx.lineJoin = 'round';
        ctx.fillStyle = 'rgba(214,206,188,0.84)';
        ctx.fill(lit);
        ctx.fillStyle = 'rgba(50,62,70,0.88)';
        ctx.fill(dark);
        ctx.fillStyle = 'rgba(224,198,158,0.84)';
        ctx.fill(warmLit);
        ctx.fillStyle = 'rgba(92,72,54,0.88)';
        ctx.fill(warmDark);
        // 면 외곽선은 생략(명암 대비로 형태를 읽음)하고 능선 하이라이트만 그림
        ctx.strokeStyle = 'rgba(250,246,232,0.42)';
        ctx.lineWidth = Math.max(0.7, z * 0.04);
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.stroke(ridge);
        ctx.fillStyle = 'rgba(246,248,245,0.94)';
        ctx.fill(snow);
        ctx.restore();
      }
    }

    // 구릉은 구운 지형(베이크)의 반원 음영으로 충분하므로 고배율 벡터 묘사는 생략 (성능/시각 절충)
    if (rel < DETAIL_FOREST_REL) return;

    /* --- 숲/밀림 --- */
    const forests = this.decor.forests;
    if (!forests.length) return;
    const vis = [];
    for (let k = 0; k < forests.length; k++) {
      const f = forests[k];
      if (f.x + 0.9 < view.x0 || f.x - 0.2 > view.x1 || f.y + 0.9 < view.y0 || f.y - 0.2 > view.y1) continue;
      vis.push(f);
    }
    if (!vis.length) return;
    const stride = vis.length > DETAIL_FOREST_MAX_VISIBLE ? Math.ceil(vis.length / DETAIL_FOREST_MAX_VISIBLE) : 1;
    const wantHi = rel >= DETAIL_FOREST_HIGHLIGHT_REL;
    const darkF = new Path2D();
    const darkJ = new Path2D();
    const litF = new Path2D();
    const litJ = new Path2D();
    const hi = wantHi ? new Path2D() : null;
    for (let k = 0; k < vis.length; k += stride) {
      const f = vis[k];
      const bx = sx(f.x + 0.5);
      const by = sy(f.y + 0.5);
      const dd = f.jungle ? darkJ : darkF;
      const ll = f.jungle ? litJ : litF;
      for (const t of f.trees) {
        const tx = bx + t.dx * z;
        const ty = by + t.dy * z;
        const r = t.r * z;
        dd.moveTo(tx + r, ty);
        dd.arc(tx, ty, r, 0, TAU);
        const lx = tx - r * 0.28;
        const ly = ty - r * 0.3;
        const lr = r * 0.72;
        ll.moveTo(lx + lr, ly);
        ll.arc(lx, ly, lr, 0, TAU);
        if (wantHi) {
          const hx = tx - r * 0.38;
          const hy = ty - r * 0.42;
          const hr = Math.max(0.5, r * 0.28);
          hi.moveTo(hx + hr, hy);
          hi.arc(hx, hy, hr, 0, TAU);
        }
      }
    }
    ctx.save();
    ctx.fillStyle = 'rgba(18,48,34,0.70)';
    ctx.fill(darkF);
    ctx.fillStyle = 'rgba(10,44,36,0.72)';
    ctx.fill(darkJ);
    ctx.fillStyle = 'rgba(122,168,96,0.64)';
    ctx.fill(litF);
    ctx.fillStyle = 'rgba(84,152,94,0.60)';
    ctx.fill(litJ);
    if (wantHi) {
      ctx.fillStyle = 'rgba(214,232,162,0.32)';
      ctx.fill(hi);
    }
    ctx.restore();
  }

  /* --------------------------------------------------------------------------
   * 5.1 국경선 / 전쟁 프론트
   * ------------------------------------------------------------------------ */

  _drawBorders(ctx) {
    const bd = this.borderData;
    if (!bd) return;
    const view = this._viewBounds(0.6);
    const z = this.cam.zoom;
    const cam = this.cam;
    const cx = this.viewW * 0.5;
    const cy = this.viewH * 0.5;
    const lineW = clamp(z * 0.26, 1.25, 2.4);
    const casingW = lineW + 1.5;

    /* 1) 바깥 어두운 테두리 (모든 육지 국경) */
    const casing = new Path2D();
    let casingCount = 0;
    const edgesC = bd.casing;
    for (let i = 0; i < edgesC.length; i++) {
      const e = edgesC[i];
      const minX = e.x0 < e.x1 ? e.x0 : e.x1;
      const maxX = e.x0 > e.x1 ? e.x0 : e.x1;
      const minY = e.y0 < e.y1 ? e.y0 : e.y1;
      const maxY = e.y0 > e.y1 ? e.y0 : e.y1;
      if (maxX < view.x0 || minX > view.x1 || maxY < view.y0 || minY > view.y1) continue;
      casing.moveTo((e.x0 - cam.x) * z + cx, (e.y0 - cam.y) * z + cy);
      casing.lineTo((e.x1 - cam.x) * z + cx, (e.y1 - cam.y) * z + cy);
      casingCount++;
    }
    ctx.save();
    // 타일 변 단위 선분이라 square 캡이 모서리를 자연스럽게 잇고 round 캡보다 훨씬 저렴하다
    ctx.lineCap = 'square';
    ctx.lineJoin = 'bevel';
    if (casingCount) {
      ctx.strokeStyle = 'rgba(6,12,16,0.76)';
      ctx.lineWidth = casingW;
      ctx.stroke(casing);
    }

    /* 2) 문명별 색 라인 (선택 문명은 마지막에 더 밝고 두껍게) */
    const sel = this.selectedCiv;
    for (const id of bd.civIds) {
      if (id === sel) continue;
      this._strokeCivBorders(ctx, id, false, view, lineW, casingW);
    }
    if (sel != null && bd.byCiv.has(sel)) {
      this._strokeCivBorders(ctx, sel, true, view, lineW, casingW);
    }
    ctx.restore();
  }

  _strokeCivBorders(ctx, id, isSelected, view, lineW, casingW) {
    const edges = this.borderData.byCiv.get(id);
    if (!edges || !edges.length) return;
    const col = this._civColor(id);
    const anySel = this.selectedCiv != null;
    const z = this.cam.zoom;
    const cam = this.cam;
    const cx = this.viewW * 0.5;
    const cy = this.viewH * 0.5;
    const wCol = isSelected ? lineW * 1.7 : lineW;
    const wCoast = lineW * 0.82;
    // 육지 국경: 어두운 테두리 바깥(= 자기 영토 쪽)에 문명색 라인이 나란히 놓이도록 안쪽으로 오프셋
    const offLand = casingW * 0.5 + wCol * 0.28;
    const offCoast = wCoast * 0.45;
    // 해안 국경선은 타일 변을 따라가므로 고배율에서는 매끄러운 해안선 벡터/채움과 어긋나 보인다.
    // fit 부근에서만 그려 해안선을 부드럽게 강조하고, 확대하면 지형 해안선과 채움에 맡긴다.
    const coastMul = clamp((1.9 - z / this.fitZoom) / 0.45, 0, 1);

    let landPath = null;
    let coastPath = null;
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      if (e.coast && coastMul <= 0.01) continue;
      const minX = e.x0 < e.x1 ? e.x0 : e.x1;
      const maxX = e.x0 > e.x1 ? e.x0 : e.x1;
      const minY = e.y0 < e.y1 ? e.y0 : e.y1;
      const maxY = e.y0 > e.y1 ? e.y0 : e.y1;
      if (maxX < view.x0 || minX > view.x1 || maxY < view.y0 || minY > view.y1) continue;
      const off = e.coast ? offCoast : -offLand;
      const ox = e.nx * off;
      const oy = e.ny * off;
      const x0 = (e.x0 - cam.x) * z + cx + ox;
      const y0 = (e.y0 - cam.y) * z + cy + oy;
      const x1 = (e.x1 - cam.x) * z + cx + ox;
      const y1 = (e.y1 - cam.y) * z + cy + oy;
      if (e.coast) {
        if (!coastPath) coastPath = new Path2D();
        coastPath.moveTo(x0, y0);
        coastPath.lineTo(x1, y1);
      } else {
        if (!landPath) landPath = new Path2D();
        landPath.moveTo(x0, y0);
        landPath.lineTo(x1, y1);
      }
    }

    const lineRgb = mixRgb(col.bright, col.main, 0.25);
    ctx.save();
    ctx.lineCap = 'square';
    ctx.lineJoin = 'bevel';
    if (coastPath) {
      ctx.strokeStyle = rgba(anySel && !isSelected ? col.main : lineRgb, (isSelected ? 0.92 : 0.72) * coastMul);
      ctx.lineWidth = wCoast;
      ctx.stroke(coastPath);
    }
    if (landPath) {
      if (isSelected) {
        // shadowBlur 대신 넓은 반투명 스트로크로 은은한 발광 (소프트웨어 래스터에서도 빠름)
        ctx.strokeStyle = rgba(col.bright, 0.20);
        ctx.lineWidth = wCol + 6.5;
        ctx.stroke(landPath);
        ctx.strokeStyle = rgba(col.bright, 0.24);
        ctx.lineWidth = wCol + 3;
        ctx.stroke(landPath);
        ctx.strokeStyle = rgba(mixRgb(col.bright, { r: 255, g: 255, b: 255 }, 0.38), 1);
      } else {
        ctx.strokeStyle = rgba(anySel ? mixRgb(lineRgb, col.dark, 0.12) : lineRgb, anySel ? 0.82 : 0.95);
      }
      ctx.lineWidth = wCol;
      ctx.stroke(landPath);
    }
    ctx.restore();
  }

  _drawWarFronts(ctx) {
    const conflicts = this.warFronts;
    if (!conflicts || !conflicts.length) return;
    const z = this.cam.zoom;
    const cam = this.cam;
    const cx = this.viewW * 0.5;
    const cy = this.viewH * 0.5;
    const view = this._viewBounds(0.6);
    const t = this.time;
    const pulse = 0.5 + 0.5 * Math.sin(t * 4.6);
    const lineW = clamp(z * 0.32, 1.8, 3.2);

    for (let w = 0; w < conflicts.length; w++) {
      const wf = conflicts[w];
      if (wf.edges.length) {
        const path = new Path2D();
        let count = 0;
        for (let i = 0; i < wf.edges.length; i++) {
          const e = wf.edges[i];
          const minX = e.x0 < e.x1 ? e.x0 : e.x1;
          const maxX = e.x0 > e.x1 ? e.x0 : e.x1;
          const minY = e.y0 < e.y1 ? e.y0 : e.y1;
          const maxY = e.y0 > e.y1 ? e.y0 : e.y1;
          if (maxX < view.x0 || minX > view.x1 || maxY < view.y0 || minY > view.y1) continue;
          path.moveTo((e.x0 - cam.x) * z + cx, (e.y0 - cam.y) * z + cy);
          path.lineTo((e.x1 - cam.x) * z + cx, (e.y1 - cam.y) * z + cy);
          count++;
        }
        if (count) {
          ctx.save();
          ctx.lineCap = 'square';
          ctx.lineJoin = 'bevel';
          // 넓은 저알파 스트로크 = 붉은 글로우 (비용 큰 shadowBlur 회피)
          ctx.strokeStyle = `rgba(255,84,48,${0.10 + 0.08 * pulse})`;
          ctx.lineWidth = lineW * 4.6;
          ctx.stroke(path);
          ctx.strokeStyle = `rgba(255,72,44,${0.28 + 0.38 * pulse})`;
          ctx.lineWidth = lineW * 2.1;
          ctx.stroke(path);
          ctx.strokeStyle = `rgba(255,192,146,${0.42 + 0.42 * (1 - pulse)})`;
          ctx.lineWidth = lineW * 0.8;
          ctx.stroke(path);
          ctx.restore();
        }
        // 국경 충돌 섬광(작은 스파크) — 과하지 않게 드문드문
        if (count && t >= wf.nextSpark) {
          wf.nextSpark = t + 0.13 + Math.random() * 0.15;
          const e = wf.edges[(Math.random() * wf.edges.length) | 0];
          if (e) {
            const ex = lerp(e.x0, e.x1, Math.random());
            const ey = lerp(e.y0, e.y1, Math.random());
            this._spawnClashSpark(ex, ey);
          }
        }
      } else {
        // 공유 국경이 없는 전쟁: 양쪽 수도에 붉은 펄스 링
        for (const id of [wf.a, wf.b]) {
          const p = this._civAnchorWorld(id, true);
          if (!p) continue;
          if (p.x < view.x0 || p.x > view.x1 || p.y < view.y0 || p.y > view.y1) continue;
          const s = this._worldToScreen(p.x, p.y);
          const r = (2.0 + 0.7 * pulse) * Math.max(z, 6);
          ctx.save();
          ctx.strokeStyle = `rgba(255,96,64,${0.22 + 0.26 * pulse})`;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(s.x, s.y, r, 0, TAU);
          ctx.stroke();
          ctx.restore();
        }
      }
    }
  }

  _spawnClashSpark(wx, wy) {
    if (this.particles.length >= MAX_PARTICLES - 2) return;
    this._spawnParticle({
      x: wx, y: wy, vx: this._rnd(-1.6, 1.6), vy: this._rnd(-2.0, -0.2),
      gravity: 2.4, drag: 1.6, life: this._rnd(0.22, 0.42), size: this._rnd(0.09, 0.16),
      color: [255, 214, 160], alpha: 1, shape: 'spark', additive: true,
    });
    this._spawnParticle({
      x: wx, y: wy, vx: this._rnd(-0.2, 0.2), vy: this._rnd(-0.5, -0.1),
      gravity: 0, drag: 1.2, life: this._rnd(0.24, 0.4), size: this._rnd(0.24, 0.4),
      color: [255, 128, 86], alpha: 0.85, shape: 'sprite', additive: true,
    });
  }

  /* --------------------------------------------------------------------------
   * 5.2 폐허 / 도구 하이라이트 / 도시·라벨
   * ------------------------------------------------------------------------ */

  _drawRuins(ctx) {
    const sim = this.sim;
    const ruins = sim && Array.isArray(sim.ruins) ? sim.ruins : null;
    if (!ruins || !ruins.length) return;
    const z = this.cam.zoom;
    const rel = z / this.fitZoom;
    const view = this._viewBounds(1);
    ctx.save();
    ctx.lineCap = 'round';
    for (let i = 0; i < ruins.length; i++) {
      const r = ruins[i];
      if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.y)) continue;
      const ax = r.x + TILE_CENTER;
      const ay = r.y + TILE_CENTER;
      if (ax < view.x0 || ax > view.x1 || ay < view.y0 || ay > view.y1) continue;
      const s = this._worldToScreen(ax, ay);
      const size = clamp(z * 0.3, 2.4, 5.2);
      // 어두운 외곽 → 잿빛 X 표식 + 받침선
      ctx.strokeStyle = 'rgba(6,12,16,0.62)';
      ctx.lineWidth = Math.max(1, size * 0.42) + 1.5;
      this._traceRuinMark(ctx, s.x, s.y, size);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(196,192,182,0.82)';
      ctx.lineWidth = Math.max(1, size * 0.42);
      this._traceRuinMark(ctx, s.x, s.y, size);
      ctx.stroke();
      if (this.showLabels && rel >= 2.5 && typeof r.name === 'string' && r.name) {
        ctx.font = `italic 600 ${clamp(10 + (rel - 2.5) * 1.2, 10, 12.5)}px ${FONT_SERIF}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(6,12,16,0.7)';
        ctx.lineWidth = 2.6;
        ctx.strokeText(r.name, s.x, s.y + size + 3);
        ctx.fillStyle = 'rgba(206,202,192,0.86)';
        ctx.fillText(r.name, s.x, s.y + size + 3);
      }
    }
    ctx.restore();
  }

  _traceRuinMark(ctx, x, y, size) {
    ctx.beginPath();
    ctx.moveTo(x - size, y - size * 0.7); ctx.lineTo(x + size, y + size * 0.7);
    ctx.moveTo(x + size, y - size * 0.7); ctx.lineTo(x - size, y + size * 0.7);
    ctx.moveTo(x - size * 1.25, y + size * 1.05); ctx.lineTo(x + size * 1.25, y + size * 1.05);
  }

  _getEligibleCivs(tool) {
    const res = new Set();
    const sim = this.sim;
    if (!sim) return res;
    const civs = Array.isArray(sim.civs) ? sim.civs : [];
    if (tool === 'peace') {
      for (const p of this._warPairsCache) {
        if (this._getCiv(p.a)) res.add(p.a);
        if (this._getCiv(p.b)) res.add(p.b);
      }
      if (!res.size) {
        for (const c of civs) {
          if (c && c.alive !== false && Array.isArray(c.wars) && c.wars.length) res.add(c.id);
        }
      }
    } else {
      for (const c of civs) if (c && c.alive !== false) res.add(c.id);
    }
    return res;
  }

  _buildCivGlowPath(civId, view) {
    const bd = this.borderData;
    if (!bd) return null;
    const edges = bd.byCiv.get(civId);
    if (!edges || !edges.length) return null;
    const z = this.cam.zoom;
    const cam = this.cam;
    const cx = this.viewW * 0.5;
    const cy = this.viewH * 0.5;
    const skipCoast = (z / this.fitZoom) >= 1.9;
    const path = new Path2D();
    let count = 0;
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      if (skipCoast && e.coast) continue;
      const minX = e.x0 < e.x1 ? e.x0 : e.x1;
      const maxX = e.x0 > e.x1 ? e.x0 : e.x1;
      const minY = e.y0 < e.y1 ? e.y0 : e.y1;
      const maxY = e.y0 > e.y1 ? e.y0 : e.y1;
      if (maxX < view.x0 || minX > view.x1 || maxY < view.y0 || minY > view.y1) continue;
      path.moveTo((e.x0 - cam.x) * z + cx, (e.y0 - cam.y) * z + cy);
      path.lineTo((e.x1 - cam.x) * z + cx, (e.y1 - cam.y) * z + cy);
      count++;
    }
    return count ? path : null;
  }

  _pointerTile() {
    if (!this._pointer.inside) return null;
    if (this._drag && this._drag.moved) return null;
    if (this._pinch) return null;
    return this.screenToTile(this._pointer.x, this._pointer.y);
  }

  _isToolValidAt(tool, tile) {
    if (!tile || !this.sim) return false;
    const owner = this._ownerAt(tile.x, tile.y);
    const base = this.terrainBase;
    switch (tool) {
      case 'bless':
      case 'reveal': {
        if (owner < 0) return false;
        const civ = this._getCiv(owner);
        return !civ || civ.alive !== false;
      }
      case 'peace': {
        if (owner < 0) return false;
        for (const p of this._warPairsCache) if (p.a === owner || p.b === owner) return true;
        const civ = this._getCiv(owner);
        return !!(civ && Array.isArray(civ.wars) && civ.wars.length > 0);
      }
      case 'calamity': {
        return !!this._findCityNearTile(tile.x, tile.y, 12);
      }
      case 'seed': {
        if (owner >= 0) return false;
        if (!base || !base.land || !base.land[tile.y * this.W + tile.x]) return false;
        if (base.suitability[tile.y * this.W + tile.x] < 0.35) return false;
        return !this._findCityNearTile(tile.x, tile.y, 5);
      }
      default:
        return true;
    }
  }

  _drawToolHighlights(ctx) {
    const tool = this.activeTool;
    if (!tool || !this.sim || !this.bordersReady()) return;
    const meta = INTERVENTIONS[tool];
    const col = hexToRgb(meta ? meta.color : '#e6d7b0');
    const z = this.cam.zoom;
    const view = this._viewBounds(0.8);
    const t = this.time;
    const pulse = 0.5 + 0.5 * Math.sin(t * 3.6);
    const hoverTile = this._pointerTile();
    const hoverCiv = hoverTile ? this._ownerAt(hoverTile.x, hoverTile.y) : -1;

    if (tool === 'bless' || tool === 'reveal' || tool === 'peace') {
      /* 문명 영토 위 은은한 빛 */
      const eligible = this._getEligibleCivs(tool);
      ctx.save();
      ctx.lineCap = 'square';
      ctx.lineJoin = 'bevel';
      const baseW = clamp(z * 0.62, 4, 9);
      for (const id of eligible) {
        const path = this._buildCivGlowPath(id, view);
        if (!path) continue;
        const strong = hoverTile && id === hoverCiv;
        const lw = strong ? baseW * 1.5 : baseW;
        // 넓고 옅은 빛무리 + 얇은 코어 라인
        ctx.strokeStyle = rgba(col, strong ? 0.16 + 0.09 * pulse : 0.07 + 0.05 * pulse);
        ctx.lineWidth = lw * 2.4;
        ctx.stroke(path);
        ctx.strokeStyle = rgba(col, strong ? 0.46 + 0.26 * pulse : 0.20 + 0.12 * pulse);
        ctx.lineWidth = lw * 0.8;
        ctx.stroke(path);
      }
      ctx.restore();
    } else if (tool === 'calamity') {
      /* 도시 주변 붉은 링 */
      const cities = Array.isArray(this.sim.cities) ? this.sim.cities : [];
      const hoverCity = hoverTile ? this._findCityNearTile(hoverTile.x, hoverTile.y, 1.6) : null;
      ctx.save();
      for (let i = 0; i < cities.length; i++) {
        const c = cities[i];
        if (!c || c.alive === false || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
        const ax = c.x + TILE_CENTER;
        const ay = c.y + TILE_CENTER;
        if (ax < view.x0 || ax > view.x1 || ay < view.y0 || ay > view.y1) continue;
        const s = this._worldToScreen(ax, ay);
        const strong = !!(hoverCity && hoverCity.id === c.id);
        const baseR = Math.max(1.9 * z, 16);
        const r = baseR + (strong ? 3 : 1.4) * Math.sin(t * 4 + (c.id || 0));
        ctx.beginPath();
        ctx.arc(s.x, s.y, r, 0, TAU);
        ctx.strokeStyle = rgba(col, strong ? 0.95 : 0.34 + 0.22 * pulse);
        ctx.lineWidth = strong ? 2.2 : 1.4;
        ctx.stroke();
        if (strong) {
          ctx.fillStyle = rgba(col, 0.11);
          ctx.fill();
        }
      }
      ctx.restore();
    } else if (tool === 'seed') {
      /* 무주지의 비옥한 땅 후보 타일 녹색 펄스 */
      const cand = this.seedCandidates;
      if (cand && cand.length) {
        const path = new Path2D();
        const dotR = Math.max(z * 0.27, 1.5) + pulse * Math.max(z * 0.05, 0.4);
        for (let i = 0; i < cand.length; i++) {
          const c = cand[i];
          if (c.x + 0.6 < view.x0 || c.x - 0.5 > view.x1 || c.y + 0.6 < view.y0 || c.y - 0.5 > view.y1) continue;
          const s = this._worldToScreen(c.x + 0.5, c.y + 0.5);
          path.moveTo(s.x + dotR, s.y);
          path.arc(s.x, s.y, dotR, 0, TAU);
        }
        const green = { r: 156, g: 222, b: 134 };
        ctx.save();
        ctx.fillStyle = rgba(green, 0.12 + 0.10 * pulse);
        ctx.fill(path);
        ctx.strokeStyle = rgba(mixRgb(green, { r: 255, g: 255, b: 255 }, 0.25), 0.34 + 0.22 * pulse);
        ctx.lineWidth = Math.max(0.9, z * 0.055);
        ctx.stroke(path);
        ctx.restore();
      }
    }

    /* 호버 타일 표시 (도구 색, 내부 조건상 유효하지 않으면 흐리게) */
    if (hoverTile) {
      const valid = this._isToolValidAt(tool, hoverTile);
      const tilePx = this._worldToScreen(hoverTile.x, hoverTile.y);
      const size = z;
      const pad = Math.max(1.5, z * 0.12);
      ctx.save();
      roundRectPath(ctx, tilePx.x + pad, tilePx.y + pad, size - pad * 2, size - pad * 2, Math.max(2, z * 0.22));
      ctx.fillStyle = rgba(col, valid ? 0.10 + 0.06 * pulse : 0.025);
      ctx.fill();
      ctx.strokeStyle = valid ? rgba(col, 0.88) : 'rgba(198,190,178,0.5)';
      ctx.lineWidth = Math.max(1.4, z * 0.14);
      ctx.stroke();
      ctx.restore();
    }
  }

  bordersReady() {
    return !!(this.borderData && this.terrainBase && this.W > 0);
  }

  _drawCitiesAndLabels(ctx) {
    const sim = this.sim;
    if (!sim) return;
    const cities = Array.isArray(sim.cities) ? sim.cities : [];
    const z = this.cam.zoom;
    const rel = z / this.fitZoom;
    const sel = this.selectedCiv;
    const anySel = sel != null;
    const view = this._viewBounds(1.6);
    const sizeScale = clamp(0.86 + (rel - 1) * 0.075, 0.86, 1.3);
    const t = this.time;

    const markers = [];
    for (let i = 0; i < cities.length; i++) {
      const c = cities[i];
      if (!c || c.alive === false || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
      const ax = c.x + TILE_CENTER;
      const ay = c.y + TILE_CENTER;
      if (ax < view.x0 || ax > view.x1 || ay < view.y0 || ay > view.y1) continue;
      const ownerId = (c.ownerId != null) ? c.ownerId : -1;
      const civ = this._getCiv(ownerId);
      const isCap = c.isCapital === true || (civ && civ.capitalCityId === c.id);
      const pop = Math.max(0, num(c.pop, 0));
      const pScale = clamp(0.78 + Math.log10(1 + pop) * 0.14, 0.82, 1.42);
      const r = (isCap ? 6.8 * (0.86 + 0.2 * pScale) : 3.3 * pScale) * sizeScale;
      const s = this._worldToScreen(ax, ay);
      markers.push({
        city: c, civId: ownerId, isCap, isSel: anySel && ownerId === sel,
        r, sx: s.x, sy: s.y, pop,
      });
    }
    if (!markers.length) return;

    /* ---- 1) 도시 마커: 일반 도시 → 수도 순 ---- */
    ctx.save();
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      if (m.isCap) continue;
      const col = this._civColor(m.civId);
      const r = m.r;
      ctx.fillStyle = 'rgba(5,11,16,0.55)';
      ctx.beginPath(); ctx.arc(m.sx, m.sy, r + 2.1, 0, TAU); ctx.fill();
      ctx.fillStyle = rgba(col.main, 0.96);
      ctx.beginPath(); ctx.arc(m.sx, m.sy, r, 0, TAU); ctx.fill();
      ctx.strokeStyle = rgba(col.bright, 0.95);
      ctx.lineWidth = 1.25;
      ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      ctx.beginPath(); ctx.arc(m.sx - r * 0.3, m.sy - r * 0.32, Math.max(0.7, r * 0.28), 0, TAU); ctx.fill();
      if (m.isSel) {
        ctx.strokeStyle = rgba(col.bright, 0.8);
        ctx.lineWidth = 1.25;
        ctx.beginPath(); ctx.arc(m.sx, m.sy, r + 4.2, 0, TAU); ctx.stroke();
      }
    }
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      if (!m.isCap) continue;
      const col = this._civColor(m.civId);
      const R = m.r;
      ctx.fillStyle = 'rgba(4,10,14,0.6)';
      ctx.beginPath(); ctx.arc(m.sx, m.sy, R + 3.3, 0, TAU); ctx.fill();
      // 발광 테두리: 넓은 반투명 링 + 본 링 (shadowBlur 회피)
      ctx.strokeStyle = rgba(col.bright, m.isSel ? 0.30 : 0.20);
      ctx.lineWidth = 5.5;
      ctx.beginPath(); ctx.arc(m.sx, m.sy, R, 0, TAU); ctx.stroke();
      ctx.strokeStyle = rgba(col.bright, 1);
      ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.arc(m.sx, m.sy, R, 0, TAU); ctx.stroke();
      ctx.fillStyle = 'rgba(10,18,24,0.95)';
      ctx.beginPath(); ctx.arc(m.sx, m.sy, R - 1.6, 0, TAU); ctx.fill();
      ctx.fillStyle = rgba(col.dark, 0.85);
      ctx.beginPath(); ctx.arc(m.sx, m.sy, R - 2.3, 0, TAU); ctx.fill();
      // 수도 별
      const g = ctx.createLinearGradient(m.sx - R * 0.6, m.sy - R * 0.6, m.sx + R * 0.6, m.sy + R * 0.6);
      g.addColorStop(0, '#fff9e6');
      g.addColorStop(1, rgba(mixRgb(col.bright, { r: 255, g: 244, b: 210 }, 0.35), 1));
      traceStar(ctx, m.sx, m.sy, 5, R * 0.8, R * 0.34);
      ctx.fillStyle = g;
      ctx.fill();
      if (m.isSel) {
        const pr = R + 5 + Math.sin(t * 3.2) * 1.3;
        ctx.strokeStyle = rgba(col.bright, 0.5 + 0.25 * Math.sin(t * 3.2 + 1));
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.arc(m.sx, m.sy, pr, 0, TAU); ctx.stroke();
      }
    }
    ctx.restore();

    if (!this.showLabels) return;

    /* ---- 2) 라벨: 오버레이 회피 + 통합 충돌 회피 (줌/팬/버전/선택/크기/오버레이 변경 시에만 재계산) ---- */
    const overlays = this._getOverlayRects();
    const key = this._labelLayoutKey(overlays, rel);
    let plan = this._labelPlan;
    if (!plan || this._labelCacheKey !== key) {
      plan = this._layoutLabels(markers, overlays, rel);
      this._labelPlan = plan;
      this._labelCacheKey = key;
    }
    this._drawLabelPlan(ctx, plan);
  }

  _labelLayoutKey(overlays, rel) {
    const cam = this.cam;
    const sim = this.sim;
    const ver = sim ? (sim.version != null ? sim.version : 0) : -1;
    let key = `${cam.x.toFixed(3)},${cam.y.toFixed(3)},${cam.zoom.toFixed(4)},${this.fitZoom.toFixed(4)},${this.viewW}x${this.viewH},${ver},${this.selectedCiv == null ? '' : this.selectedCiv},${Math.round(rel * 1000)}`;
    for (let i = 0; i < overlays.length; i++) {
      const o = overlays[i];
      key += `|${Math.round(o.x)},${Math.round(o.y)},${Math.round(o.w)},${Math.round(o.h)}`;
    }
    return key;
  }

  /** measureText 캐시 (팬/줌 중 매 프레임 라벨 재배치 비용 절감) */
  _measureText(font, text) {
    const key = `${font}|${text}`;
    const cache = this._measureCache;
    let w = cache.get(key);
    if (w === undefined) {
      const ctx = this.ctx;
      if (!ctx) return text.length * 8;
      if (cache.size > 800) cache.clear();
      ctx.font = font;
      w = ctx.measureText(text).width;
      cache.set(key, w);
    }
    return w;
  }

  /**
   * 라벨 배치 계획 수립 (화면 좌표 기준).
   * 도시 라벨과 문명명 라벨을 하나의 사각형 집합(occupied)으로 관리하고
   * 우선순위(선택 문명 > 수도 > 인구 많은 도시 > 일반 도시 > 문명명)대로 배치한다.
   * 후보 위치(8방향 + 강조 라벨은 원거리 8방향)를 모두 시도해도 겹치면 생략한다.
   */
  _layoutLabels(markers, overlays, rel) {
    const plan = { cityLabels: [], civNames: [] };
    const occupied = [];
    // 1) 오버레이 금지 영역 (모드 pill, 줌 컨트롤/배지, 도구 독, 배너, 토스트)
    for (let i = 0; i < overlays.length; i++) occupied.push(overlays[i]);
    // 2) 도시 마커 박스
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      const hr = m.r + LABEL_MARKER_PAD;
      occupied.push({ x: m.sx - hr, y: m.sy - hr, w: hr * 2, h: hr * 2 });
    }
    const viewL = 2;
    const viewT = 2;
    const viewR = this.viewW - 2;
    const viewB = this.viewH - 2;
    const fsBase = clamp(11.5 * (0.9 + (rel - 1) * 0.05), 11, 15);
    const showAll = rel >= 2.3;
    let optionalBudget = showAll ? Infinity : Math.max(1, Math.round((rel - 1) * 22));

    // 우선순위: 선택 문명 > 수도 > 인구 많은 도시 > 일반 도시
    const cand = markers.map((m) => {
      let pr = Math.log10(1 + m.pop);
      if (m.isCap) pr += 50;
      if (m.isSel) pr += 100;
      if (rel >= 1.7) pr += 3;
      return { m, pr };
    }).sort((a, b) => b.pr - a.pr);

    const canPlace = (r, pad) => {
      if (r.x < viewL || r.y < viewT || r.x + r.w > viewR || r.y + r.h > viewB) return false;
      for (let oi = 0; oi < occupied.length; oi++) {
        if (rectsOverlap(r, occupied[oi], pad)) return false;
      }
      return true;
    };
    const buildTries = (m, w, h, forced) => {
      const g = m.r + 5.5;
      const tries = [
        { x: m.sx + g, y: m.sy - h * 0.5 },                       // 오른쪽
        { x: m.sx - g - w, y: m.sy - h * 0.5 },                   // 왼쪽
        { x: m.sx - w * 0.5, y: m.sy - g - h },                   // 위
        { x: m.sx - w * 0.5, y: m.sy + g },                       // 아래
        { x: m.sx + g * 0.72, y: m.sy - g * 0.72 - h },           // 우상
        { x: m.sx + g * 0.72, y: m.sy + g * 0.72 },               // 우하
        { x: m.sx - g * 0.72 - w, y: m.sy - g * 0.72 - h },       // 좌상
        { x: m.sx - g * 0.72 - w, y: m.sy + g * 0.72 },           // 좌하
      ];
      if (forced) {
        // 선택 문명/수도는 조금 더 먼 거리의 후보 위치까지 시도해 표시 확률을 높인다
        const g2 = g + Math.max(12, h * 1.15);
        const g3 = g + Math.max(22, h * 2.2);
        tries.push(
          { x: m.sx + g2, y: m.sy - h * 0.5 },
          { x: m.sx - g2 - w, y: m.sy - h * 0.5 },
          { x: m.sx - w * 0.5, y: m.sy - g2 - h },
          { x: m.sx - w * 0.5, y: m.sy + g2 },
          { x: m.sx + g3 * 0.72, y: m.sy - g3 * 0.72 - h },
          { x: m.sx + g3 * 0.72, y: m.sy + g3 * 0.72 },
          { x: m.sx - g3 * 0.72 - w, y: m.sy - g3 * 0.72 - h },
          { x: m.sx - g3 * 0.72 - w, y: m.sy + g3 * 0.72 },
        );
      }
      return tries;
    };
    const pushCityLabel = (m, placed, label, fs, font, padX) => {
      const col = this._civColor(m.civId);
      plan.cityLabels.push({
        text: label, x: placed.x, y: placed.y, w: placed.w, h: placed.h,
        fs, font, padX, isCap: m.isCap, isSel: m.isSel,
        fill: m.isSel ? 'rgba(12,22,30,0.9)' : (m.isCap ? 'rgba(8,16,22,0.84)' : 'rgba(8,15,21,0.72)'),
        stroke: rgba(col.bright, m.isSel ? 0.95 : (m.isCap ? 0.62 : 0.36)),
        strokeW: m.isSel ? 1.4 : 1,
        textColor: m.isSel ? '#fff8e8' : (m.isCap ? '#f6eedb' : '#e8e1d1'),
      });
    };
    let firstInfo = null; // 라벨이 하나도 배치되지 않을 때를 대비한 최우선 후보

    for (let ci = 0; ci < cand.length; ci++) {
      const m = cand[ci].m;
      const forced = m.isCap || m.isSel;
      if (!forced && optionalBudget <= 0) continue;
      const label = (m.city && typeof m.city.name === 'string') ? m.city.name : '';
      if (!label) continue;
      const fs = m.isCap ? fsBase + 1.2 : fsBase;
      const font = m.isCap ? `700 ${fs}px ${FONT_SERIF}` : `600 ${fs}px ${FONT_SANS}`;
      const tw = this._measureText(font, label);
      const padX = 7;
      const padY = 3.5;
      const w = Math.ceil(tw + padX * 2);
      const h = Math.ceil(fs + padY * 2);
      if (!firstInfo) firstInfo = { m, label, fs, font, padX, w, h };
      const tries = buildTries(m, w, h, forced);
      let placed = null;
      for (let k = 0; k < tries.length; k++) {
        const r = { x: tries[k].x, y: tries[k].y, w, h };
        if (canPlace(r, LABEL_TEXT_PAD)) { placed = r; break; }
      }
      if (!placed) continue;
      if (!forced) optionalBudget--;
      occupied.push(placed);
      pushCityLabel(m, placed, label, fs, font, padX);
    }

    // 안전장치: 과도한 충돌로 도시 라벨이 하나도 안 남는 경우 최우선 라벨 1개는 표시
    if (plan.cityLabels.length === 0 && firstInfo) {
      const fi = firstInfo;
      const tries = buildTries(fi.m, fi.w, fi.h, true);
      let placed = null;
      for (let k = 0; k < tries.length && !placed; k++) {
        const r = { x: tries[k].x, y: tries[k].y, w: fi.w, h: fi.h };
        if (r.x >= viewL && r.y >= viewT && r.x + r.w <= viewR && r.y + r.h <= viewB) placed = r;
      }
      if (!placed) {
        placed = {
          x: clamp(fi.m.sx - fi.w * 0.5, viewL, Math.max(viewL, viewR - fi.w)),
          y: clamp(fi.m.sy - fi.h * 0.5, viewT, Math.max(viewT, viewB - fi.h)),
          w: fi.w, h: fi.h,
        };
      }
      occupied.push(placed);
      pushCityLabel(fi.m, placed, fi.label, fi.fs, fi.font, fi.padX);
    }

    /* ---- 3) 문명명 (최하위 우선순위, 같은 occupied 집합 사용) ---- */
    plan.civNames = this._layoutCivNames(occupied, rel, this.selectedCiv);
    return plan;
  }

  /**
   * 문명명 라벨 배치 (도시 라벨 다음, 최하위 우선순위).
   * occupied(오버레이+마커+도시 라벨+앞서 배치된 문명명)를 피해 상하 후보 위치를 시도하고,
   * 자리가 없으면 생략한다. 배치는 선택 문명 → 영토 큰 순, 그리기는 비선택 → 선택(위) 순.
   */
  _layoutCivNames(occupied, rel, sel) {
    const out = [];
    const bd = this.borderData;
    const sim = this.sim;
    if (!bd || !bd.anchors || !bd.anchors.size || !sim) return out;
    const civs = Array.isArray(sim.civs) ? sim.civs : [];
    const viewL = 4;
    const viewT = 4;
    const viewR = this.viewW - 4;
    const viewB = this.viewH - 4;
    const fsBase = clamp(13 + (rel - 1) * 2.1, 13, 19);
    const list = [];
    for (let i = 0; i < civs.length; i++) {
      const civ = civs[i];
      if (!civ || civ.alive === false) continue;
      const a = bd.anchors.get(civ.id);
      if (!a || a.tiles < 8) continue;
      const s = this._worldToScreen(a.x, a.y);
      if (s.x < viewL || s.x > viewR || s.y < viewT || s.y > viewB) continue;
      list.push({ civ, s, isSel: sel != null && civ.id === sel, tiles: a.tiles });
    }
    if (!list.length) return out;
    list.sort((p, q) => ((q.isSel ? 1 : 0) - (p.isSel ? 1 : 0)) || (q.tiles - p.tiles));
    let placedN = 0;
    for (let i = 0; i < list.length && placedN < REALM_MAX_LABELS; i++) {
      const { civ, s, isSel } = list[i];
      const name = typeof civ.name === 'string' ? civ.name : '';
      if (!name) continue;
      const fs = Math.round(fsBase + (isSel ? 2 : 0));
      const spacing = Math.max(1.5, fs * 0.16);
      const font = `700 ${fs}px ${FONT_SERIF}`;
      const chars = Array.from(name);
      const widths = [];
      let total = 0;
      for (let k = 0; k < chars.length; k++) {
        const cw = this._measureText(font, chars[k]);
        widths.push(cw);
        total += cw + (k < chars.length - 1 ? spacing : 0);
      }
      const w = Math.ceil(total) + 8;
      const h = fs + 8;
      const offsets = [0, -fs * 1.9, fs * 1.9, -fs * 3.6, fs * 3.6, -fs * 5.2, fs * 5.2];
      if (isSel) offsets.push(-fs * 6.8, fs * 6.8);
      let placed = null;
      for (let k = 0; k < offsets.length; k++) {
        const r = { x: s.x - w * 0.5, y: s.y - h * 0.5 + offsets[k], w, h };
        if (r.x < viewL || r.y < viewT || r.x + r.w > viewR || r.y + r.h > viewB) continue;
        let hit = false;
        for (let oi = 0; oi < occupied.length; oi++) {
          if (rectsOverlap(r, occupied[oi], LABEL_TEXT_PAD + 1)) { hit = true; break; }
        }
        if (!hit) { placed = r; break; }
      }
      if (!placed) continue;
      occupied.push(placed);
      placedN++;
      const col = this._civColor(civ.id);
      out.push({
        chars, widths, spacing, x: placed.x, y: placed.y, w, h, fs, font, isSel,
        // 글자 외곽선(strokeText)은 소프트웨어 래스터에서 비싸므로 옅은 어두운 플레이트로 가독성 확보
        plateFill: isSel ? 'rgba(8,17,24,0.54)' : 'rgba(8,17,24,0.36)',
        textFill: rgba(mixRgb(col.bright, { r: 255, g: 250, b: 236 }, 0.4), isSel ? 0.98 : 0.88),
        drawOrder: isSel ? 1 : 0,
      });
    }
    out.sort((a, b) => a.drawOrder - b.drawOrder);
    return out;
  }

  /** 캐시된 라벨 배치 계획을 그림 (문명명 뒤 → 도시 캡슐 앞) */
  _drawLabelPlan(ctx, plan) {
    if (!plan || (!plan.civNames.length && !plan.cityLabels.length)) return;
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (let i = 0; i < plan.civNames.length; i++) {
      const c = plan.civNames[i];
      roundRectPath(ctx, c.x, c.y + 1.5, c.w, c.h - 3, (c.h - 3) * 0.5);
      ctx.fillStyle = c.plateFill;
      ctx.fill();
      ctx.font = c.font;
      ctx.fillStyle = c.textFill;
      let px = c.x + 4;
      const py = c.y + c.h * 0.5 + 0.5;
      for (let k = 0; k < c.chars.length; k++) {
        ctx.fillText(c.chars[k], px, py);
        px += c.widths[k] + c.spacing;
      }
    }
    for (let i = 0; i < plan.cityLabels.length; i++) {
      const l = plan.cityLabels[i];
      roundRectPath(ctx, l.x, l.y, l.w, l.h, l.h * 0.5);
      ctx.fillStyle = l.fill;
      ctx.fill();
      ctx.strokeStyle = l.stroke;
      ctx.lineWidth = l.strokeW;
      ctx.stroke();
      ctx.font = l.font;
      ctx.fillStyle = l.textColor;
      ctx.fillText(l.text, l.x + l.padX, l.y + l.h * 0.5 + 0.5);
    }
    ctx.restore();
  }

  /* --------------------------------------------------------------------------
   * 5.3 오버레이 회피 사각형 (DOM 오버레이 → 캔버스 로컬 CSS px)
   * ------------------------------------------------------------------------ */

  /** 라벨이 겹치면 안 되는 DOM 오버레이 사각형 목록. 캔버스 부모 기준으로 주기적으로 갱신. */
  _getOverlayRects() {
    const canvas = this.canvas;
    if (!canvas || typeof document === 'undefined' || !canvas.parentElement) return [];
    const now = nowMs();
    if (!this._overlayDirty && this._overlayRects && (now - this._overlayRectsAt) < OVERLAY_REFRESH_MS) {
      return this._overlayRects;
    }
    this._overlayRects = this._collectOverlayRects();
    this._overlayRectsAt = now;
    this._overlayDirty = false;
    return this._overlayRects;
  }

  _collectOverlayRects() {
    const out = [];
    const canvas = this.canvas;
    const parent = canvas && canvas.parentElement;
    if (!parent || typeof getComputedStyle !== 'function') return out;
    let cr;
    try { cr = canvas.getBoundingClientRect(); } catch (err) { return out; }
    if (!cr || !(cr.width > 0.5 && cr.height > 0.5)) return out;
    const isVisible = (el, cs) => {
      if (!el || el.hidden) return false;
      const s = cs || getComputedStyle(el);
      if (!s) return false;
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false;
      const op = parseFloat(s.opacity);
      if (Number.isFinite(op) && op <= 0.05) return false;
      return true;
    };
    const add = (el, pad) => {
      let r;
      try { r = el.getBoundingClientRect(); } catch (err) { return; }
      if (!(r.width > 0.5 && r.height > 0.5)) return;
      const x0 = Math.max(0, r.left - cr.left - pad);
      const y0 = Math.max(0, r.top - cr.top - pad);
      const x1 = Math.min(cr.width, r.right - cr.left + pad);
      const y1 = Math.min(cr.height, r.bottom - cr.top + pad);
      if (x1 - x0 > 0.5 && y1 - y0 > 0.5) out.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    };
    // 1) 상시/토글 오버레이 블록: 모드 pill, 줌 컨트롤(+줌 배지), 도구 배너
    const blocks = parent.querySelectorAll('.map-mode, .map-controls, .tool-banner');
    for (let i = 0; i < blocks.length; i++) {
      const el = blocks[i];
      if (isVisible(el, getComputedStyle(el))) add(el, OVERLAY_PAD);
    }
    // 2) 도구 독: 래퍼 전체가 아니라 실제로 보이는 자식(힌트/도크)별로
    const docks = parent.querySelectorAll('.dock-wrap');
    for (let i = 0; i < docks.length; i++) {
      const wrap = docks[i];
      if (!isVisible(wrap, getComputedStyle(wrap))) continue;
      let any = false;
      for (let k = 0; k < wrap.children.length; k++) {
        const ch = wrap.children[k];
        if (isVisible(ch, getComputedStyle(ch))) { add(ch, OVERLAY_PAD); any = true; }
      }
      if (!any) add(wrap, OVERLAY_PAD);
    }
    // 3) 토스트: 일시적이므로 보이는 개별 토스트만
    const toasts = parent.querySelectorAll('.toast-container > *');
    for (let i = 0; i < toasts.length; i++) {
      const el = toasts[i];
      if (isVisible(el, getComputedStyle(el))) add(el, 2);
    }
    return out;
  }

  _drawFrame(ctx) {
    if (!this.showFrame) return;

    /* 지도 가장자리 이중 금빛 프레임 + 모서리 장식 (화면 비네트는 배경 캔버스에 포함) */
    const z = this.cam.zoom;
    const p0 = this._worldToScreen(0, 0);
    const x = p0.x;
    const y = p0.y;
    const w = this.W * z;
    const h = this.H * z;
    if (x > this.viewW + 24 || y > this.viewH + 24 || x + w < -24 || y + h < -24) return;
    ctx.save();
    ctx.lineJoin = 'miter';
    ctx.strokeStyle = 'rgba(4,10,15,0.55)';
    ctx.lineWidth = 6;
    ctx.strokeRect(x - 3, y - 3, w + 6, h + 6);
    ctx.strokeStyle = 'rgba(224,192,128,0.55)';
    ctx.lineWidth = 1.6;
    ctx.strokeRect(x - 4, y - 4, w + 8, h + 8);
    ctx.strokeStyle = 'rgba(224,192,128,0.25)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x - 9, y - 9, w + 18, h + 18);
    ctx.fillStyle = 'rgba(240,214,156,0.85)';
    const corners = [[x - 4, y - 4], [x + w + 4, y - 4], [x - 4, y + h + 4], [x + w + 4, y + h + 4]];
    for (let i = 0; i < corners.length; i++) {
      const cx = corners[i][0];
      const cy = corners[i][1];
      ctx.beginPath();
      ctx.moveTo(cx, cy - 5); ctx.lineTo(cx + 5, cy); ctx.lineTo(cx, cy + 5); ctx.lineTo(cx - 5, cy);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  /* ============================================================================
   * 6. 시각효과 (이벤트 → 이펙트/파티클)
   * ========================================================================== */

  _clearEffects() {
    this.effects.length = 0;
    this.particles.length = 0;
  }

  _rnd(a, b) {
    return a + Math.random() * (b - a);
  }

  _spawnParticle(p) {
    if (this.particles.length >= MAX_PARTICLES) return false;
    p.maxLife = p.life;
    p.age = 0;
    this.particles.push(p);
    return true;
  }

  _addEffect(e) {
    if (!Number.isFinite(e.age)) e.age = 0;
    if (!Number.isFinite(e.dur)) e.dur = 2;
    this.effects.push(e);
    if (this.effects.length > MAX_EFFECTS) this.effects.splice(0, this.effects.length - MAX_EFFECTS);
    return e;
  }

  _addRing(o) {
    return this._addEffect({
      kind: 'ring',
      x: o.x, y: o.y,
      r0: o.r0 != null ? o.r0 : 0.2,
      r1: o.r1 != null ? o.r1 : 3,
      dur: o.dur != null ? o.dur : 1,
      age: -(o.delay || 0),
      color: o.color || [255, 255, 255],
      alpha: o.alpha != null ? o.alpha : 0.9,
      width: o.width != null ? o.width : 0.12,
      fill: !!o.fill,
      additive: o.additive !== false,
      solid: !!o.solid,
    });
  }

  _spawnForEvent(ev) {
    const type = ev.type;
    if (type === 'intervene') return this._handleInterveneEvent(ev);
    if (type === 'war') return this._spawnWarEffect(ev);
    if (type === 'conquest') {
      const pos = this._resolveEventPos(ev, null);
      if (!pos) return false;
      this._fxConquest(pos.x, pos.y);
      return true;
    }
    if (type === 'collapse') {
      const pos = this._resolveEventPos(ev, null);
      if (!pos) return false;
      this._fxCollapse(pos.x, pos.y, 2.4);
      return true;
    }
    if (type === 'found') {
      const pos = this._resolveEventPos(ev, null);
      if (!pos) return false;
      this._fxFound(pos.x, pos.y);
      return true;
    }
    if (type === 'disaster') {
      const pos = this._resolveEventPos(ev, null);
      if (!pos) return false;
      this._fxDisaster(pos.x, pos.y);
      return true;
    }
    if (type === 'peace') {
      const pos = this._resolveEventPos(ev, null);
      if (!pos) return false;
      this._fxPeace(pos.x, pos.y, 2.0, false);
      return true;
    }
    if (type === 'city') {
      const pos = this._resolveEventPos(ev, null);
      if (!pos) return false;
      this._fxShimmer(pos.x, pos.y, this._eventColor(ev, [158, 200, 204]), 1.5, 6);
      return true;
    }
    if (type === 'era') {
      // 새 시대 도약: 계시(reveal)와 같은 빛무리/광선 (intervene 이벤트에 effects가 실리지 않아도 표현됨)
      const pos = this._resolveEventPos(ev, null);
      if (!pos) return false;
      this._fxRevealLike(pos.x, pos.y, 2.6, false);
      return true;
    }
    if (type === 'golden') {
      // 황금기: 금빛 기둥 + 상승하는 입자 (계시 도구의 결과도 이 이벤트로 전달됨)
      const pos = this._resolveEventPos(ev, null);
      if (!pos) return false;
      const gold = this._eventColor(ev, [246, 213, 124]);
      this._addEffect({ kind: 'bless', x: pos.x, y: pos.y, age: 0, dur: 2.8, radius: 2.0, acc: 0, seed: Math.random() * 10 });
      this._fxShimmer(pos.x, pos.y, gold, 2.3, 16);
      return true;
    }
    if (type === 'independence') {
      const pos = this._resolveEventPos(ev, null);
      if (!pos) return false;
      this._fxShimmer(pos.x, pos.y, this._eventColor(ev, [206, 164, 224]), 2.3, 10);
      return true;
    }
    return false;
  }

  _eventColor(ev, fallback) {
    const meta = EVENT_META && EVENT_META[ev.type];
    if (meta && meta.color) {
      const c = hexToRgb(meta.color);
      return [c.r, c.g, c.b];
    }
    return fallback;
  }

  /** 이벤트/효과 힌트에서 월드 중심 좌표(타일 + 0.5) 해석 */
  _resolveEventPos(ev, fx) {
    const fxX = fx && Number.isFinite(fx.x) ? fx.x : null;
    const fxY = fx && Number.isFinite(fx.y) ? fx.y : null;
    const evX = ev && Number.isFinite(ev.x) ? ev.x : null;
    const evY = ev && Number.isFinite(ev.y) ? ev.y : null;
    const tx = fxX != null ? fxX : evX;
    const ty = fxY != null ? fxY : evY;
    if (tx != null && ty != null) {
      return { x: tx + TILE_CENTER, y: ty + TILE_CENTER, tileX: tx, tileY: ty };
    }
    const cityId = (fx && fx.cityId != null) ? fx.cityId : (ev ? ev.cityId : null);
    if (cityId != null) {
      const c = this._getCity(cityId);
      if (c && Number.isFinite(c.x) && Number.isFinite(c.y)) {
        return { x: c.x + TILE_CENTER, y: c.y + TILE_CENTER, tileX: c.x, tileY: c.y, city: c };
      }
    }
    const civId = (fx && fx.civId != null) ? fx.civId : (ev ? ev.civId : null);
    if (civId != null) {
      const p = this._civAnchorWorld(civId, true);
      if (p) return { x: p.x, y: p.y, tileX: p.x - TILE_CENTER, tileY: p.y - TILE_CENTER };
    }
    if (ev && Array.isArray(ev.involved) && ev.involved.length) {
      const p = this._civAnchorWorld(ev.involved[0], true);
      if (p) return { x: p.x, y: p.y, tileX: p.x - TILE_CENTER, tileY: p.y - TILE_CENTER };
    }
    return null;
  }

  _inferTool(ev, fx) {
    const direct = (fx && fx.type) || ev.tool || ev.toolId || ev.effectType || ev.intervention || null;
    if (direct && INTERVENTIONS[direct]) return direct;
    const hay = `${ev.title || ''} ${ev.text || ''}`;
    for (const k of Object.keys(INTERVENTIONS)) {
      if (hay.includes(INTERVENTIONS[k].name)) return k;
    }
    return null;
  }

  _handleInterveneEvent(ev) {
    const raw = ev.effects != null ? ev.effects : (ev.effect != null ? ev.effect : null);
    const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : []);
    let made = 0;
    if (list.length) {
      for (let i = 0; i < list.length; i++) {
        const fx = list[i];
        if (!fx || typeof fx !== 'object') continue;
        const tool = this._inferTool(ev, fx);
        if (!tool) continue;
        const pos = this._resolveEventPos(ev, fx);
        if (!pos) continue;
        if (this._fxForTool(tool, pos, ev, fx)) made++;
      }
    } else {
      // 실제 앱은 raw Event만 전달하므로 제목/본문에서 도구를 추론한다.
      // 원문에 effects.type이 직접 실려 있으면 그것을 우선 사용.
      const tool = this._inferTool(ev, null);
      const pos = this._resolveEventPos(ev, null);
      if (tool && pos && this._fxForTool(tool, pos, ev, null)) made++;
    }
    if (made === 0) {
      // 도구를 알아볼 수 없어도 섭리 사건이라면 은은한 빛무리라도 남긴다
      const pos = this._resolveEventPos(ev, null);
      if (pos) {
        this._fxShimmer(pos.x, pos.y, [240, 226, 190], 2.0, 10);
        made++;
      }
    }
    return made > 0;
  }

  _fxRevealLike(x, y, radius, big) {
    this._addEffect({
      kind: 'reveal', x, y, age: 0, dur: 2.9,
      radius: clamp(radius, 1.6, 5.0), acc: 0, seed: Math.random(),
    });
    this._addRing({ x, y, r0: 0.3, r1: big ? 4.6 : 3.6, dur: 1.5, color: [255, 228, 158], alpha: 0.85, width: 0.14 });
    this._addRing({ x, y, r0: 0.3, r1: big ? 3.2 : 2.5, dur: 1.2, color: [255, 248, 220], alpha: 0.7, width: 0.09, delay: 0.22 });
  }

  /*
   * 도구별 이펙트. sim.effects.radius는 "대상 탐색 반경"(4~12타일)이라
   * 시각 크기에는 쓰지 않고 도구별로 조율한 고정 반경을 사용한다.
   */
  _fxForTool(tool, pos, ev, fx) {
    switch (tool) {
      case 'bless': {
        this._addEffect({
          kind: 'bless', x: pos.x, y: pos.y, age: 0, dur: 3.0,
          radius: 2.1, acc: 0, seed: Math.random() * 10,
        });
        return true;
      }
      case 'reveal': {
        this._fxRevealLike(pos.x, pos.y, 2.7, true);
        return true;
      }
      case 'peace': {
        this._fxPeace(pos.x, pos.y, 2.2, true);
        return true;
      }
      case 'calamity': {
        // 도시를 향해 떨어지는 운석: cityId/근처 도시 우선
        let target = null;
        const cityId = (fx && fx.cityId != null) ? fx.cityId : (ev ? ev.cityId : null);
        if (cityId != null) target = this._getCity(cityId);
        if (!target) {
          const sim = this.sim;
          const cities = sim && Array.isArray(sim.cities) ? sim.cities : [];
          let bd = 14 * 14;
          for (let i = 0; i < cities.length; i++) {
            const c = cities[i];
            if (!c || c.alive === false || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
            const dx = c.x - pos.tileX;
            const dy = c.y - pos.tileY;
            const d = dx * dx + dy * dy;
            if (d <= bd) { bd = d; target = c; }
          }
        }
        const hx = target ? target.x + TILE_CENTER : pos.x;
        const hy = target ? target.y + TILE_CENTER : pos.y;
        this._addEffect({
          kind: 'meteor', x: hx, y: hy, age: 0, dur: 3.6, fallT: 0.62,
          R: 3.0, impacted: false, seed: Math.random() * 10, trailAcc: 0, emberAcc: 0,
        });
        return true;
      }
      case 'seed': {
        this._addEffect({
          kind: 'seed', x: pos.x, y: pos.y, age: 0, dur: 2.7,
          radius: 1.8, acc: 0, seed: Math.random() * 10,
        });
        this._addRing({ x: pos.x, y: pos.y, r0: 0.25, r1: 2.8, dur: 1.5, color: [166, 224, 140], alpha: 0.85, width: 0.12 });
        this._addRing({ x: pos.x, y: pos.y, r0: 0.2, r1: 2.0, dur: 1.2, color: [214, 246, 190], alpha: 0.7, width: 0.08, delay: 0.2 });
        return true;
      }
      default:
        return false;
    }
  }

  _fxPeace(x, y, radius, big) {
    this._addEffect({ kind: 'peace', x, y, age: 0, dur: 2.9, radius: clamp(radius, 1.2, 4.5), acc: 0, seed: Math.random() * 10 });
    const n = big ? 3 : 2;
    for (let i = 0; i < n; i++) {
      this._addRing({
        x, y, r0: 0.3, r1: (big ? 3.2 : 2.2) + i * 0.8, dur: 1.8 + i * 0.2,
        color: i % 2 ? [236, 246, 252] : [160, 214, 236],
        alpha: 0.8 - i * 0.14, width: 0.11 - i * 0.02, delay: i * 0.32,
      });
    }
  }

  _fxConquest(x, y) {
    this._addRing({ x, y, r0: 0.3, r1: 3.4, dur: 1.1, color: [255, 116, 84], alpha: 0.95, width: 0.17 });
    this._addRing({ x, y, r0: 0.2, r1: 2.2, dur: 0.85, color: [255, 214, 180], alpha: 0.85, width: 0.1, delay: 0.06 });
    this._addRing({ x, y, r0: 0.5, r1: 4.4, dur: 1.5, color: [255, 90, 60], alpha: 0.4, width: 0.1, delay: 0.15 });
    this._addEffect({ kind: 'flash', x, y, age: 0, dur: 0.42, r0: 0.4, r1: 2.8, color: [255, 190, 150], alpha: 0.7 });
    this._burstSparks(x, y, 14, [255, 200, 150], 1.5, 4.5, 0.12, 0.24, 0.35, 0.8);
  }

  _fxCollapse(x, y, radius) {
    this._addEffect({ kind: 'collapse', x, y, age: 0, dur: 3.0, radius: clamp(radius, 1.4, 4.5), acc: 0, seed: Math.random() * 10 });
    this._addRing({ x, y, r0: 0.3, r1: 3.4, dur: 1.3, color: [186, 144, 224], alpha: 0.85, width: 0.14 });
    this._addRing({ x, y, r0: 0.3, r1: 2.4, dur: 1.1, color: [226, 206, 240], alpha: 0.6, width: 0.08, delay: 0.2 });
  }

  _fxFound(x, y) {
    this._addRing({ x, y, r0: 0.2, r1: 1.8, dur: 1.5, color: [158, 218, 140], alpha: 0.85, width: 0.11 });
    this._addRing({ x, y, r0: 0.15, r1: 1.1, dur: 1.1, color: [214, 240, 190], alpha: 0.6, width: 0.07, delay: 0.15 });
    this._spawnMotes(x, y, 8, [[170, 226, 144], [206, 240, 176]], 0.8, [-0.35, 0.35], [-1.0, -0.3], [0.16, 0.3], [0.8, 1.5],
      { twinkle: true, additive: true, alpha: 0.9 });
  }

  _fxDisaster(x, y) {
    this._addEffect({ kind: 'disaster', x, y, age: 0, dur: 2.9, radius: 1.5, acc: 0, smokeAcc: 0, seed: Math.random() * 10 });
    this._addRing({ x, y, r0: 0.25, r1: 2.4, dur: 1.2, color: [255, 138, 84], alpha: 0.72, width: 0.12 });
  }

  _fxShimmer(x, y, color, r1, count) {
    this._addRing({ x, y, r0: 0.2, r1, dur: 1.6, color, alpha: 0.8, width: 0.11 });
    this._addRing({ x, y, r0: 0.15, r1: r1 * 0.62, dur: 1.1, color: [255, 250, 236], alpha: 0.55, width: 0.07, delay: 0.14 });
    this._spawnMotes(x, y, count, [color, [255, 246, 220]], r1 * 0.42, [-0.3, 0.3], [-1.0, -0.3], [0.15, 0.3], [0.8, 1.5],
      { twinkle: true, additive: true, alpha: 0.85 });
  }

  _spawnWarEffect(ev) {
    const ids = [];
    if (Array.isArray(ev.involved)) {
      for (const id of ev.involved) {
        if (Number.isFinite(id) && !ids.includes(id)) ids.push(id);
      }
    }
    if (ids.length < 2) {
      let a = Number.isFinite(ev.civId) ? ev.civId : null;
      let b = null;
      if (a != null) {
        for (const p of this._warPairsCache) {
          if (p.a === a) { b = p.b; break; }
          if (p.b === a) { b = p.a; break; }
        }
        if (b == null) {
          const civ = this._getCiv(a);
          if (civ && Array.isArray(civ.wars) && civ.wars.length) b = civ.wars[0];
        }
      }
      if (a != null && b != null) { ids.length = 0; ids.push(a, b); }
    }
    const pts = [];
    for (let i = 0; i < Math.min(ids.length, 2); i++) {
      const p = this._civAnchorWorld(ids[i], true);
      if (p) pts.push(p);
    }
    if (pts.length < 2) {
      const pos = this._resolveEventPos(ev, null);
      if (!pos) return false;
      this._addRing({ x: pos.x, y: pos.y, r0: 0.3, r1: 3.0, dur: 1.0, color: [255, 110, 80], alpha: 0.85, width: 0.14 });
      this._addRing({ x: pos.x, y: pos.y, r0: 0.3, r1: 2.0, dur: 0.75, color: [255, 200, 160], alpha: 0.7, width: 0.09, delay: 0.08 });
      return true;
    }
    this._addEffect({
      kind: 'war', x: pts[0].x, y: pts[0].y, x2: pts[1].x, y2: pts[1].y,
      age: 0, dur: 1.3, seed: Math.random() * 100,
    });
    for (const p of pts) {
      this._addRing({ x: p.x, y: p.y, r0: 0.2, r1: 2.2, dur: 0.9, color: [255, 110, 80], alpha: 0.8, width: 0.11 });
      this._burstSparks(p.x, p.y, 8, [255, 200, 150], 1.2, 3.6, 0.1, 0.2, 0.3, 0.65);
    }
    return true;
  }

  /* --------------------------------------------------------------------------
   * 6.1 파티클 스폰 헬퍼
   * ------------------------------------------------------------------------ */

  _spawnMotes(x, y, count, colors, spread, vxRange, vyRange, sizeRange, lifeRange, opts = {}) {
    let n = count;
    if (this.reducedMotion) n = Math.ceil(n * 0.45);
    for (let i = 0; i < n; i++) {
      if (this.particles.length >= MAX_PARTICLES) return;
      const col = colors[(Math.random() * colors.length) | 0];
      const ang = Math.random() * TAU;
      const rad = Math.sqrt(Math.random()) * spread;
      this._spawnParticle({
        x: x + Math.cos(ang) * rad,
        y: y + Math.sin(ang) * rad * 0.72,
        vx: this._rnd(vxRange[0], vxRange[1]),
        vy: this._rnd(vyRange[0], vyRange[1]),
        gravity: opts.gravity != null ? opts.gravity : 0,
        drag: opts.drag != null ? opts.drag : 0.4,
        life: this._rnd(lifeRange[0], lifeRange[1]),
        size: this._rnd(sizeRange[0], sizeRange[1]),
        color: col,
        alpha: opts.alpha != null ? opts.alpha : 0.9,
        shape: opts.shape || 'sprite',
        additive: opts.additive !== false,
        twinkle: !!opts.twinkle,
        swayPhase: Math.random() * TAU,
        rot: Math.random() * TAU,
        rotSpeed: this._rnd(-2.2, 2.2),
      });
    }
  }

  _burstSparks(x, y, count, color, spMin, spMax, sizeMin, sizeMax, lifeMin, lifeMax) {
    let n = count;
    if (this.reducedMotion) n = Math.ceil(n * 0.45);
    for (let i = 0; i < n; i++) {
      if (this.particles.length >= MAX_PARTICLES) return;
      const ang = Math.random() * TAU;
      const sp = this._rnd(spMin, spMax);
      this._spawnParticle({
        x, y, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp - 0.5,
        gravity: 3.2, drag: 1.5, life: this._rnd(lifeMin, lifeMax), size: this._rnd(sizeMin, sizeMax),
        color, alpha: 0.95, shape: 'spark', additive: true,
      });
    }
  }

  _spawnAcc(e, key, rate, dt) {
    e[key] = (e[key] || 0) + rate * dt;
    const n = Math.floor(e[key]);
    e[key] -= n;
    return n;
  }

  _spawnExplosion(e) {
    const x = e.x;
    const y = e.y;
    const R = e.R;
    const rm = this.reducedMotion;
    this._addEffect({ kind: 'flash', x, y, age: 0, dur: 0.55, r0: 0.6, r1: R * 1.9, color: [255, 236, 190], alpha: 0.95 });
    this._addRing({ x, y, r0: 0.3, r1: R * 1.5, dur: 0.95, color: [255, 178, 96], alpha: 0.95, width: 0.2 });
    this._addRing({ x, y, r0: 0.2, r1: R * 0.95, dur: 0.65, color: [255, 240, 210], alpha: 0.85, width: 0.12, delay: 0.05 });
    this._addRing({ x, y, r0: 0.6, r1: R * 2.1, dur: 1.3, color: [255, 120, 60], alpha: 0.5, width: 0.11, delay: 0.12 });

    // 화염 (부드러운 스프라이트, 가산 합성)
    const nFire = rm ? 18 : 44;
    const fireCols = [[255, 208, 112], [255, 160, 72], [255, 112, 52], [255, 232, 170]];
    for (let i = 0; i < nFire; i++) {
      if (this.particles.length >= MAX_PARTICLES) break;
      const ang = Math.random() * TAU;
      const rad = Math.sqrt(Math.random()) * 0.5;
      const sp = this._rnd(1.0, R * 1.6 + 1.2);
      const col = fireCols[(Math.random() * fireCols.length) | 0];
      this._spawnParticle({
        x: x + Math.cos(ang) * rad, y: y + Math.sin(ang) * rad,
        vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp * 0.8 - 0.6,
        gravity: 1.5, drag: 2.2, life: this._rnd(0.5, 1.2), size: this._rnd(0.5, 1.15),
        color: col, alpha: 0.9, shape: 'sprite', additive: true,
      });
    }
    // 불똥
    this._burstSparks(x, y, 34, [255, 232, 170], 2.8, 9.0, 0.16, 0.32, 0.35, 0.85);
    // 연기 (어두운 회갈색, 소스-오버)
    const nSmoke = rm ? 8 : 22;
    for (let i = 0; i < nSmoke; i++) {
      if (this.particles.length >= MAX_PARTICLES) break;
      this._spawnParticle({
        x: x + this._rnd(-0.45, 0.45), y: y + this._rnd(-0.35, 0.35),
        vx: this._rnd(-0.55, 0.55), vy: this._rnd(-1.5, -0.3),
        gravity: -0.1, drag: 1.0, life: this._rnd(1.4, 2.6), size: this._rnd(0.85, 1.5), grow: 1.1,
        color: [64, 58, 56], alpha: 0.56, shape: 'sprite', additive: false,
      });
    }
  }

  /* --------------------------------------------------------------------------
   * 6.2 이펙트/파티클 업데이트
   * ------------------------------------------------------------------------ */

  _updateEffects(dt) {
    /* 파티클 */
    const ps = this.particles;
    for (let i = ps.length - 1; i >= 0; i--) {
      const p = ps[i];
      p.life -= dt;
      if (p.life <= 0) {
        ps[i] = ps[ps.length - 1];
        ps.pop();
        continue;
      }
      p.age += dt;
      p.vy += (p.gravity || 0) * dt;
      const drag = Math.exp(-(p.drag || 0) * dt);
      p.vx *= drag;
      p.vy *= drag;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (p.rotSpeed) p.rot = (p.rot || 0) + p.rotSpeed * dt;
    }

    /* 이펙트 */
    if (!this.effects.length) return;
    const rm = this.reducedMotion;
    for (let i = this.effects.length - 1; i >= 0; i--) {
      const e = this.effects[i];
      e.age += dt;
      if (e.age >= 0) {
        switch (e.kind) {
          case 'meteor': {
            if (!e.impacted && e.age >= e.fallT) {
              e.impacted = true;
              this._spawnExplosion(e);
            }
            const z = this.cam.zoom || 1;
            const fz = this._fxUnit();
            if (!e.impacted && e.age < e.fallT) {
              // 낙하 궤적 위 연기 자국
              const n = this._spawnAcc(e, 'trailAcc', rm ? 18 : 42, dt);
              const k = Math.pow(clamp(e.age / e.fallT, 0, 1), 2);
              const offX = -8.0 * fz / z;
              const offY = 11.0 * fz / z;
              for (let j = 0; j < n; j++) {
                this._spawnParticle({
                  x: e.x + offX * (1 - k) + this._rnd(-0.2, 0.2), y: e.y + offY * (1 - k) + this._rnd(-0.2, 0.2),
                  vx: this._rnd(-0.25, 0.25), vy: this._rnd(-0.6, 0.1), gravity: -0.15, drag: 1.2,
                  life: this._rnd(0.5, 1.0), size: this._rnd(0.45, 0.85), grow: 1.3,
                  color: Math.random() < 0.4 ? [132, 104, 88] : [86, 76, 72], alpha: 0.46, shape: 'sprite', additive: false,
                });
              }
            }
            if (e.impacted && e.age < e.fallT + 1.8) {
              // 잔불: 불티가 타오르며 떠오름
              const n = this._spawnAcc(e, 'emberAcc', rm ? 8 : 18, dt);
              const cols = [[255, 170, 80], [255, 120, 56], [255, 214, 130]];
              for (let j = 0; j < n; j++) {
                if (this.particles.length >= MAX_PARTICLES) break;
                const ang = Math.random() * TAU;
                const rad = Math.sqrt(Math.random()) * e.R * 0.72;
                this._spawnParticle({
                  x: e.x + Math.cos(ang) * rad, y: e.y + Math.sin(ang) * rad * 0.8,
                  vx: this._rnd(-0.4, 0.4), vy: this._rnd(-1.7, -0.55), gravity: -0.25, drag: 0.6,
                  life: this._rnd(0.8, 1.6), size: this._rnd(0.2, 0.42),
                  color: cols[(Math.random() * cols.length) | 0], alpha: 0.95, shape: 'sprite', additive: true,
                  twinkle: true, swayPhase: Math.random() * TAU,
                });
              }
            }
            break;
          }
          case 'bless': {
            if (e.age < 1.9) {
              const n = this._spawnAcc(e, 'acc', rm ? 9 : 24, dt);
              const cols = [[255, 226, 146], [255, 240, 190], [246, 200, 108]];
              for (let j = 0; j < n; j++) {
                if (this.particles.length >= MAX_PARTICLES) break;
                this._spawnParticle({
                  x: e.x + this._rnd(-e.radius, e.radius), y: e.y + this._rnd(-e.radius * 0.7, e.radius * 0.7),
                  vx: this._rnd(-0.28, 0.28), vy: this._rnd(-1.6, -0.55), gravity: -0.05, drag: 0.35,
                  life: this._rnd(1.2, 2.1), size: this._rnd(0.22, 0.44),
                  color: cols[(Math.random() * cols.length) | 0], alpha: 0.95, shape: 'sprite', additive: true,
                  twinkle: true, swayPhase: Math.random() * TAU,
                });
              }
            }
            break;
          }
          case 'reveal': {
            if (e.age < 1.6) {
              const n = this._spawnAcc(e, 'acc', rm ? 5 : 11, dt);
              const cols = [[255, 240, 190], [255, 222, 140], [255, 252, 236]];
              for (let j = 0; j < n; j++) {
                if (this.particles.length >= MAX_PARTICLES) break;
                const ang = Math.random() * TAU;
                const rad = Math.sqrt(Math.random()) * e.radius * 0.85;
                this._spawnParticle({
                  x: e.x + Math.cos(ang) * rad, y: e.y + Math.sin(ang) * rad * 0.8,
                  vx: this._rnd(-0.5, 0.5), vy: this._rnd(-1.2, -0.3), gravity: -0.08, drag: 0.5,
                  life: this._rnd(0.8, 1.6), size: this._rnd(0.18, 0.36),
                  color: cols[(Math.random() * cols.length) | 0], alpha: 0.95, shape: 'sprite', additive: true,
                  twinkle: true, swayPhase: Math.random() * TAU,
                });
              }
            }
            break;
          }
          case 'peace': {
            if (e.age < 1.8) {
              const n = this._spawnAcc(e, 'acc', rm ? 4 : 8, dt);
              const cols = [[214, 238, 250], [176, 222, 240], [250, 253, 255]];
              for (let j = 0; j < n; j++) {
                if (this.particles.length >= MAX_PARTICLES) break;
                const ang = Math.random() * TAU;
                const rad = Math.sqrt(Math.random()) * e.radius;
                this._spawnParticle({
                  x: e.x + Math.cos(ang) * rad, y: e.y + Math.sin(ang) * rad * 0.75,
                  vx: this._rnd(-0.2, 0.2), vy: this._rnd(-0.8, -0.25), gravity: -0.04, drag: 0.4,
                  life: this._rnd(1.0, 1.9), size: this._rnd(0.16, 0.32),
                  color: cols[(Math.random() * cols.length) | 0], alpha: 0.9, shape: 'sprite', additive: true,
                  twinkle: true, swayPhase: Math.random() * TAU,
                });
              }
            }
            break;
          }
          case 'seed': {
            if (e.age < 1.5) {
              const n = this._spawnAcc(e, 'acc', rm ? 5 : 10, dt);
              const leafCols = [[150, 208, 120], [108, 186, 100], [188, 228, 146]];
              for (let j = 0; j < n; j++) {
                if (this.particles.length >= MAX_PARTICLES) break;
                const ang = Math.random() * TAU;
                const rad = Math.sqrt(Math.random()) * e.radius * 0.85;
                const isLeaf = Math.random() < 0.72;
                this._spawnParticle({
                  x: e.x + Math.cos(ang) * rad, y: e.y + Math.sin(ang) * rad * 0.7,
                  vx: this._rnd(-0.32, 0.32), vy: this._rnd(-1.05, -0.35), gravity: isLeaf ? -0.12 : -0.03, drag: 0.5,
                  life: this._rnd(0.9, 1.7), size: isLeaf ? this._rnd(0.2, 0.34) : this._rnd(0.14, 0.26),
                  color: leafCols[(Math.random() * leafCols.length) | 0], alpha: 0.92,
                  shape: isLeaf ? 'leaf' : 'sprite', additive: !isLeaf,
                  rot: Math.random() * TAU, rotSpeed: this._rnd(-3, 3),
                });
              }
            }
            break;
          }
          case 'collapse': {
            if (e.age < 1.7) {
              const n = this._spawnAcc(e, 'acc', rm ? 7 : 15, dt);
              const cols = [[122, 110, 134], [100, 96, 110], [144, 126, 158]];
              for (let j = 0; j < n; j++) {
                if (this.particles.length >= MAX_PARTICLES) break;
                const ang = Math.random() * TAU;
                const rad = Math.sqrt(Math.random()) * e.radius;
                this._spawnParticle({
                  x: e.x + Math.cos(ang) * rad, y: e.y + Math.sin(ang) * rad * 0.8 - 0.2,
                  vx: this._rnd(-0.45, 0.45), vy: this._rnd(-0.5, 0.35), gravity: 0.85, drag: 0.7,
                  life: this._rnd(1.3, 2.3), size: this._rnd(0.3, 0.62), grow: 0.5,
                  color: cols[(Math.random() * cols.length) | 0], alpha: 0.5, shape: 'sprite', additive: false,
                });
              }
            }
            break;
          }
          case 'disaster': {
            if (e.age < 2.0) {
              const n = this._spawnAcc(e, 'acc', rm ? 5 : 11, dt);
              const cols = [[255, 168, 78], [255, 118, 54], [255, 212, 128]];
              for (let j = 0; j < n; j++) {
                if (this.particles.length >= MAX_PARTICLES) break;
                this._spawnParticle({
                  x: e.x + this._rnd(-0.7, 0.7), y: e.y + this._rnd(-0.5, 0.5),
                  vx: this._rnd(-0.45, 0.45), vy: this._rnd(-1.4, -0.4), gravity: -0.22, drag: 0.5,
                  life: this._rnd(0.7, 1.5), size: this._rnd(0.2, 0.42),
                  color: cols[(Math.random() * cols.length) | 0], alpha: 0.95, shape: 'sprite', additive: true,
                  twinkle: true, swayPhase: Math.random() * TAU,
                });
              }
              const ns = this._spawnAcc(e, 'smokeAcc', rm ? 2 : 4, dt);
              for (let j = 0; j < ns; j++) {
                if (this.particles.length >= MAX_PARTICLES) break;
                this._spawnParticle({
                  x: e.x + this._rnd(-0.5, 0.5), y: e.y + this._rnd(-0.4, 0.3),
                  vx: this._rnd(-0.3, 0.3), vy: this._rnd(-1.2, -0.45), gravity: -0.08, drag: 0.8,
                  life: this._rnd(1.3, 2.2), size: this._rnd(0.5, 0.9), grow: 1.0,
                  color: [66, 60, 58], alpha: 0.42, shape: 'sprite', additive: false,
                });
              }
            }
            break;
          }
          default: break;
        }
      }
      if (e.age >= e.dur) {
        this.effects.splice(i, 1);
      }
    }
  }

  /* --------------------------------------------------------------------------
   * 6.3 이펙트/파티클 그리기
   * ------------------------------------------------------------------------ */

  /** 이펙트 크기 단위(px/tile). 멀리서 볼 때는 fit 배율보다 키워 세계적 사건이 잘 보이게. */
  _fxUnit() {
    return Math.max(this.cam.zoom, this.fitZoom * EFFECT_FIT_BOOST, EFFECT_MIN_UNIT);
  }

  _getSprite(color) {
    const key = `${color[0] | 0},${color[1] | 0},${color[2] | 0}`;
    let spr = this._sprites.get(key);
    if (spr) return spr;
    if (typeof document === 'undefined') return null;
    if (this._sprites.size > 48) this._sprites.clear();
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 32;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
    grad.addColorStop(0, rgba(color, 1));
    grad.addColorStop(0.28, rgba(color, 0.78));
    grad.addColorStop(0.6, rgba(color, 0.26));
    grad.addColorStop(1, rgba(color, 0));
    g.fillStyle = grad;
    g.fillRect(0, 0, 32, 32);
    spr = c;
    this._sprites.set(key, spr);
    return spr;
  }

  _drawEffects(ctx) {
    if (!this.effects.length && !this.particles.length) return;
    const fz = this._fxUnit();

    for (let i = 0; i < this.effects.length; i++) {
      const e = this.effects[i];
      if (e.age < 0) continue;
      switch (e.kind) {
        case 'ring': this._drawRing(ctx, e, fz); break;
        case 'flash': this._drawFlash(ctx, e, fz); break;
        case 'meteor': this._drawMeteor(ctx, e, fz); break;
        case 'bless': this._drawBless(ctx, e, fz); break;
        case 'reveal': this._drawReveal(ctx, e, fz); break;
        case 'peace': this._drawSoftGlow(ctx, e, fz, [150, 210, 236], 0.42); break;
        case 'seed': this._drawSeed(ctx, e, fz); break;
        case 'collapse': this._drawSoftGlow(ctx, e, fz, [170, 124, 212], 0.42); break;
        case 'disaster': this._drawDisaster(ctx, e, fz); break;
        case 'war': this._drawWar(ctx, e, fz); break;
        default: break;
      }
    }
    this._drawParticles(ctx, false);
    this._drawParticles(ctx, true);
  }

  _drawParticles(ctx, additive) {
    if (!this.particles.length) return;
    const z = this.cam.zoom;
    const fz = this._fxUnit();
    const vw = this.viewW;
    const vh = this.viewH;
    ctx.save();
    ctx.globalCompositeOperation = additive ? 'lighter' : 'source-over';
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      if (!!p.additive !== additive) continue;
      const sx = (p.x - this.cam.x) * z + vw * 0.5;
      const sy = (p.y - this.cam.y) * z + vh * 0.5;
      if (sx < -70 || sy < -70 || sx > vw + 70 || sy > vh + 70) continue;
      const lifeT = clamp(1 - p.life / p.maxLife, 0, 1);
      const fadeIn = Math.min(1, lifeT * 8 + 0.12);
      const fadeOut = Math.pow(1 - lifeT, 1.15);
      let a = (p.alpha != null ? p.alpha : 0.9) * fadeIn * fadeOut;
      if (p.twinkle) a *= 0.65 + 0.35 * Math.sin(p.age * 11 + (p.swayPhase || 0));
      if (a <= 0.005) continue;
      const sizePx = Math.max(0.8, p.size * fz * (1 + (p.grow || 0) * lifeT));
      ctx.globalAlpha = a > 1 ? 1 : a;
      if (p.shape === 'sprite') {
        const spr = this._getSprite(p.color);
        if (!spr) continue;
        const d = sizePx * 3.2;
        ctx.drawImage(spr, sx - d * 0.5, sy - d * 0.5, d, d);
      } else if (p.shape === 'spark') {
        const sp = Math.hypot(p.vx, p.vy) || 1;
        const len = Math.max(1.5, sp * z * 0.05 + sizePx);
        const ux = p.vx / sp;
        const uy = p.vy / sp;
        ctx.strokeStyle = rgba(p.color, 1);
        ctx.lineWidth = Math.max(1, sizePx * 0.55);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(sx - ux * len, sy - uy * len);
        ctx.lineTo(sx, sy);
        ctx.stroke();
      } else if (p.shape === 'leaf') {
        ctx.save();
        ctx.translate(sx, sy);
        ctx.rotate(p.rot || 0);
        ctx.fillStyle = rgba(p.color, 1);
        ctx.beginPath();
        ctx.ellipse(0, 0, sizePx * 1.2, sizePx * 0.55, 0, 0, TAU);
        ctx.fill();
        ctx.restore();
      } else {
        ctx.fillStyle = rgba(p.color, 1);
        ctx.beginPath();
        ctx.arc(sx, sy, sizePx, 0, TAU);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  _drawRing(ctx, e, fz) {
    const p = clamp(e.age / e.dur, 0, 1);
    const ease = 1 - Math.pow(1 - p, 2.4);
    const r = lerp(e.r0, e.r1, ease) * fz;
    if (r < 0.3) return;
    const s = this._worldToScreen(e.x, e.y);
    if (s.x < -r - 20 || s.y < -r - 20 || s.x > this.viewW + r + 20 || s.y > this.viewH + r + 20) return;
    const a = Math.pow(1 - p, 1.5) * e.alpha;
    ctx.save();
    if (e.additive) ctx.globalCompositeOperation = 'lighter';
    ctx.beginPath();
    ctx.arc(s.x, s.y, r, 0, TAU);
    if (e.fill) {
      ctx.fillStyle = rgba(e.color, a * 0.2);
      ctx.fill();
    }
    ctx.strokeStyle = rgba(e.color, a);
    ctx.lineWidth = Math.max(1, e.width * fz * (0.7 + 0.5 * (1 - p)));
    ctx.stroke();
    ctx.restore();
  }

  _drawFlash(ctx, e, fz) {
    const p = clamp(e.age / e.dur, 0, 1);
    const s = this._worldToScreen(e.x, e.y);
    const R = lerp(e.r0, e.r1, 1 - Math.pow(1 - p, 2.5)) * fz;
    const a = Math.pow(1 - p, 2) * (e.alpha != null ? e.alpha : 1);
    if (a <= 0.004 || R < 1) return;
    const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, R);
    g.addColorStop(0, rgba(e.color, a));
    g.addColorStop(0.35, rgba(e.color, a * 0.55));
    g.addColorStop(1, rgba(e.color, 0));
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(s.x, s.y, R, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  _drawSoftGlow(ctx, e, fz, color, strength) {
    const p = clamp(e.age / e.dur, 0, 1);
    const fade = p < 0.16 ? p / 0.16 : Math.pow(1 - (p - 0.16) / 0.84, 1.3);
    if (fade <= 0.004) return;
    const s = this._worldToScreen(e.x, e.y);
    const R = Math.max(14, e.radius * fz * 1.5);
    if (s.x < -R || s.y < -R || s.x > this.viewW + R || s.y > this.viewH + R) return;
    const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, R);
    g.addColorStop(0, rgba(color, strength * fade));
    g.addColorStop(0.5, rgba(color, strength * 0.42 * fade));
    g.addColorStop(1, rgba(color, 0));
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(s.x, s.y, R, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  _drawMeteor(ctx, e, fz) {
    const s = this._worldToScreen(e.x, e.y);
    const p = clamp(e.age / e.fallT, 0, 1);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    if (!e.impacted) {
      // 하늘(북동)에서 대상으로 낙하
      const offX = 8.0 * fz;
      const offY = -11.0 * fz;
      const k = p * p * (1.6 - 0.6 * p);
      const hx = s.x + offX * (1 - k);
      const hy = s.y + offY * (1 - k);
      const dl = Math.hypot(offX, offY) || 1;
      const ux = -offX / dl;
      const uy = -offY / dl;
      const trailLen = 6.2 * fz * (0.35 + 0.65 * k);
      const grad = ctx.createLinearGradient(hx, hy, hx + ux * trailLen, hy + uy * trailLen);
      grad.addColorStop(0, 'rgba(255,246,220,0.95)');
      grad.addColorStop(0.22, 'rgba(255,174,86,0.8)');
      grad.addColorStop(0.6, 'rgba(255,110,54,0.32)');
      grad.addColorStop(1, 'rgba(255,90,40,0)');
      ctx.strokeStyle = grad;
      ctx.lineWidth = Math.max(3.4, 0.8 * fz);
      ctx.beginPath();
      ctx.moveTo(hx, hy);
      ctx.lineTo(hx + ux * trailLen, hy + uy * trailLen);
      ctx.stroke();
      // 꼬리 옆 잔불 가닥
      ctx.strokeStyle = `rgba(255,150,72,${0.35 + 0.25 * k})`;
      ctx.lineWidth = Math.max(1.6, 0.3 * fz);
      ctx.beginPath();
      ctx.moveTo(hx, hy);
      ctx.lineTo(hx + ux * trailLen * 0.62 + uy * 0.75 * fz, hy + uy * trailLen * 0.62 - ux * 0.75 * fz);
      ctx.stroke();
      // 운석 핵
      const hr = Math.max(10, 1.6 * fz);
      const hg = ctx.createRadialGradient(hx, hy, 0, hx, hy, hr);
      hg.addColorStop(0, 'rgba(255,255,244,1)');
      hg.addColorStop(0.32, 'rgba(255,222,140,0.95)');
      hg.addColorStop(0.68, 'rgba(255,130,58,0.5)');
      hg.addColorStop(1, 'rgba(255,100,40,0)');
      ctx.fillStyle = hg;
      ctx.beginPath();
      ctx.arc(hx, hy, hr, 0, TAU);
      ctx.fill();
    } else {
      // 착탄 후 잔불 광휘
      const tAfter = e.age - e.fallT;
      const glowA = Math.max(0, 1 - tAfter / 1.5);
      if (glowA > 0.004) {
        const R = (2.2 + 1.8 * Math.min(1, tAfter * 3.2)) * fz;
        const flick = 0.82 + 0.18 * Math.sin(e.age * 42 + e.seed * 10);
        const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, R);
        g.addColorStop(0, `rgba(255,238,196,${0.9 * glowA * flick})`);
        g.addColorStop(0.3, `rgba(255,152,66,${0.64 * glowA * flick})`);
        g.addColorStop(0.68, `rgba(202,62,26,${0.3 * glowA})`);
        g.addColorStop(1, 'rgba(120,30,10,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(s.x, s.y, R, 0, TAU);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  _drawBless(ctx, e, fz) {
    const s = this._worldToScreen(e.x, e.y);
    const p = clamp(e.age / e.dur, 0, 1);
    const fade = p < 0.18 ? p / 0.18 : Math.pow(1 - (p - 0.18) / 0.82, 1.25);
    if (fade <= 0.004) return;
    const R = Math.max(12, e.radius * fz);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, R * 1.45 + 8);
    g.addColorStop(0, `rgba(255,226,144,${0.58 * fade})`);
    g.addColorStop(0.5, `rgba(246,196,98,${0.26 * fade})`);
    g.addColorStop(1, 'rgba(246,190,80,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(s.x, s.y, R * 1.45 + 8, 0, TAU);
    ctx.fill();
    // 하늘로 뻗는 빛기둥
    const bh = R * 2.8;
    const bw = R * 0.9;
    const lg = ctx.createLinearGradient(s.x, s.y + R * 0.3, s.x, s.y - bh);
    lg.addColorStop(0, 'rgba(255,230,150,0)');
    lg.addColorStop(0.28, `rgba(255,226,140,${0.42 * fade})`);
    lg.addColorStop(1, 'rgba(255,240,190,0)');
    ctx.fillStyle = lg;
    ctx.beginPath();
    ctx.ellipse(s.x, s.y - bh * 0.44, bw, bh * 0.55, 0, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  _drawReveal(ctx, e, fz) {
    const s = this._worldToScreen(e.x, e.y);
    const p = clamp(e.age / e.dur, 0, 1);
    const fade = p < 0.15 ? p / 0.15 : Math.pow(1 - (p - 0.15) / 0.85, 1.25);
    if (fade <= 0.004) return;
    const ease = easeOutCubic(clamp(e.age / (e.dur * 0.62), 0, 1));
    const R0 = Math.max(10, e.radius * fz);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    // 중심 광휘
    const haloR = R0 * (0.9 + 1.5 * ease);
    const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, haloR);
    g.addColorStop(0, `rgba(255,248,224,${0.62 * fade})`);
    g.addColorStop(0.4, `rgba(255,220,140,${0.34 * fade})`);
    g.addColorStop(1, 'rgba(255,200,110,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(s.x, s.y, haloR, 0, TAU);
    ctx.fill();
    // 퍼져 나가는 광선
    const nRays = 14;
    const baseRot = e.seed * TAU + e.age * 0.24;
    const inner = Math.max(4, R0 * 0.3);
    for (let i = 0; i < nRays; i++) {
      const rnd = hash2(i, 7, 31);
      const ang = baseRot + (i / nRays) * TAU + (rnd - 0.5) * 0.22;
      const len = (2.3 + 2.5 * hash2(i, 3, 17)) * fz * (0.3 + 0.7 * ease) * (0.82 + 0.18 * Math.sin(e.age * 5 + i * 1.9));
      const half = 0.05 + 0.035 * rnd;
      const ca = Math.cos(ang); const sa = Math.sin(ang);
      const ct = Math.cos(half); const st = Math.sin(half);
      // 각도 ang±half 방향
      const lx = ca * ct - sa * st; const ly = sa * ct + ca * st;
      const rx = ca * ct + sa * st; const ry = sa * ct - ca * st;
      ctx.beginPath();
      ctx.moveTo(s.x + lx * inner, s.y + ly * inner);
      ctx.lineTo(s.x + ca * len, s.y + sa * len);
      ctx.lineTo(s.x + rx * inner, s.y + ry * inner);
      ctx.closePath();
      ctx.fillStyle = `rgba(255,232,160,${0.26 * fade * (0.6 + 0.4 * rnd)})`;
      ctx.fill();
    }
    ctx.restore();
  }

  _drawSeed(ctx, e, fz) {
    this._drawSoftGlow(ctx, e, fz, [150, 220, 132], 0.4);
    const p = clamp(e.age / e.dur, 0, 1);
    const fade = p < 0.15 ? p / 0.15 : Math.pow(1 - (p - 0.15) / 0.85, 1.2);
    if (fade <= 0.004) return;
    // 새싹이 자라나는 모습
    const grow = easeOutCubic(clamp(e.age / 1.1, 0, 1));
    const s = this._worldToScreen(e.x, e.y);
    const unit = Math.max(9, fz * 1.15);
    const h = unit * (0.25 + 0.95 * grow);
    const stemA = fade * 0.95;
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.lineCap = 'round';
    ctx.strokeStyle = `rgba(176,232,150,${stemA})`;
    ctx.lineWidth = Math.max(1.6, unit * 0.1);
    ctx.beginPath();
    ctx.moveTo(s.x, s.y + unit * 0.12);
    ctx.quadraticCurveTo(s.x - unit * 0.08, s.y - h * 0.5, s.x, s.y - h);
    ctx.stroke();
    // 두 잎
    const leafLen = unit * (0.18 + 0.42 * grow);
    const leafW = Math.max(1.4, leafLen * 0.42);
    ctx.fillStyle = `rgba(168,228,136,${fade * 0.95})`;
    for (const dir of [-1, 1]) {
      ctx.save();
      ctx.translate(s.x, s.y - h + leafLen * 0.25);
      ctx.rotate(dir * (0.55 + 0.25 * grow));
      ctx.beginPath();
      ctx.ellipse(dir * leafLen * 0.55, 0, leafLen * 0.6, leafW, 0, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
    ctx.restore();
  }

  _drawDisaster(ctx, e, fz) {
    const s = this._worldToScreen(e.x, e.y);
    const p = clamp(e.age / e.dur, 0, 1);
    const fade = p < 0.1 ? p / 0.1 : Math.pow(1 - (p - 0.1) / 0.9, 1.4);
    if (fade <= 0.004) return;
    const flick = 0.78 + 0.22 * Math.sin(e.age * 36 + e.seed * 9);
    const R = Math.max(12, 1.6 * fz) * (0.85 + 0.15 * flick);
    const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, R);
    g.addColorStop(0, `rgba(255,210,140,${0.62 * fade * flick})`);
    g.addColorStop(0.4, `rgba(255,124,58,${0.36 * fade * flick})`);
    g.addColorStop(1, 'rgba(200,60,24,0)');
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(s.x, s.y, R, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  _drawWar(ctx, e, fz) {
    const p = clamp(e.age / e.dur, 0, 1);
    const a = p < 0.1 ? p / 0.1 : Math.pow(1 - (p - 0.1) / 0.9, 1.4);
    if (a <= 0.004) return;
    const s1 = this._worldToScreen(e.x, e.y);
    const s2 = this._worldToScreen(e.x2, e.y2);
    const dx = s2.x - s1.x;
    const dy = s2.y - s1.y;
    const dist = Math.hypot(dx, dy) || 1;
    const nx = -dy / dist;
    const ny = dx / dist;
    const segs = clamp(Math.round(dist / 26), 5, 22);
    const tick = Math.floor(e.age / 0.07);
    const seedInt = Math.floor(e.seed * 97);

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let strand = 0; strand < 2; strand++) {
      const amp = Math.min(26, dist * 0.09) * (strand === 0 ? 1 : 0.62);
      const ox = strand === 0 ? 0 : nx * 7;
      const oy = strand === 0 ? 0 : ny * 7;
      ctx.beginPath();
      ctx.moveTo(s1.x + ox, s1.y + oy);
      for (let i = 1; i < segs; i++) {
        const t = i / segs;
        const env = Math.sin(t * Math.PI);
        const j = (hash2(tick + strand * 31, i, seedInt) - 0.5) * 2 * amp * env;
        ctx.lineTo(s1.x + dx * t + nx * (j + ox), s1.y + dy * t + ny * (j + oy));
      }
      ctx.lineTo(s2.x + ox, s2.y + oy);
      const flash = 0.55 + 0.45 * Math.abs(Math.sin(e.age * 34 + strand * 1.3 + e.seed));
      if (strand === 0) {
        ctx.shadowColor = 'rgba(255,90,50,0.9)';
        ctx.shadowBlur = 12;
        ctx.strokeStyle = `rgba(255,78,44,${0.55 * a * flash})`;
        ctx.lineWidth = Math.max(3.5, fz * 0.72);
        ctx.stroke();
        ctx.shadowBlur = 0;
        ctx.strokeStyle = `rgba(255,214,170,${0.9 * a * flash})`;
        ctx.lineWidth = Math.max(1.6, fz * 0.22);
        ctx.stroke();
      } else {
        ctx.strokeStyle = `rgba(255,120,80,${0.5 * a * (1 - flash * 0.5)})`;
        ctx.lineWidth = Math.max(1.5, fz * 0.16);
        ctx.stroke();
      }
    }
    // 양 끝의 섬광
    const R = Math.max(10, fz * 1.6) * (0.75 + 0.25 * Math.sin(e.age * 30 + e.seed));
    const ends = [s1, s2];
    for (let k = 0; k < 2; k++) {
      const s = ends[k];
      if (s.x < -R || s.y < -R || s.x > this.viewW + R || s.y > this.viewH + R) continue;
      const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, R);
      g.addColorStop(0, `rgba(255,230,200,${0.85 * a})`);
      g.addColorStop(0.4, `rgba(255,120,70,${0.55 * a})`);
      g.addColorStop(1, 'rgba(255,80,40,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(s.x, s.y, R, 0, TAU);
      ctx.fill();
    }
    ctx.restore();
  }

  /* ============================================================================
   * 7. 입력 처리 (포인터 팬/핀치/휠/더블탭, 호버 스로틀)
   * ========================================================================== */

  _bindHandlers() {
    this._onPointerDown = this._handlePointerDown.bind(this);
    this._onPointerMove = this._handlePointerMove.bind(this);
    this._onPointerUp = this._handlePointerUp.bind(this);
    this._onPointerLeave = this._handlePointerLeave.bind(this);
    this._onWheel = this._handleWheel.bind(this);
    this._onDblClick = (e) => { if (e && e.preventDefault) e.preventDefault(); };
    this._onContextMenu = (e) => { if (e && e.preventDefault) e.preventDefault(); };
    this._onWindowResize = () => { this.resize(); };
    this._onMotionChange = (e) => { this.reducedMotion = !!(e && e.matches); };
    this._onResizeObserved = () => {
      if (this.destroyed) return;
      this.resize();
      if (this.ctx) this.render(0);
    };
  }

  _initReducedMotion() {
    this.reducedMotion = false;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    try {
      this._motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reducedMotion = !!this._motionQuery.matches;
      if (this._motionQuery.addEventListener) this._motionQuery.addEventListener('change', this._onMotionChange);
      else if (this._motionQuery.addListener) this._motionQuery.addListener(this._onMotionChange);
    } catch (e) {
      this._motionQuery = null;
    }
  }

  _attachListeners() {
    const c = this.canvas;
    if (c) {
      if (c.style) {
        c.style.touchAction = 'none';
        if (!c.style.cursor) c.style.cursor = 'grab';
      }
      c.addEventListener('pointerdown', this._onPointerDown);
      c.addEventListener('pointermove', this._onPointerMove);
      c.addEventListener('pointerup', this._onPointerUp);
      c.addEventListener('pointercancel', this._onPointerUp);
      c.addEventListener('pointerleave', this._onPointerLeave);
      c.addEventListener('wheel', this._onWheel, { passive: false });
      c.addEventListener('dblclick', this._onDblClick);
      c.addEventListener('contextmenu', this._onContextMenu);
      if (this.autoResize && typeof ResizeObserver !== 'undefined') {
        try {
          this._resizeObserver = new ResizeObserver(this._onResizeObserved);
          this._resizeObserver.observe(c.parentElement || c);
        } catch (e) {
          this._resizeObserver = null;
        }
      }
    }
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('resize', this._onWindowResize);
    }
    this._updateCursor();
  }

  _localPoint(e) {
    const c = this.canvas;
    if (c && typeof c.getBoundingClientRect === 'function') {
      const r = c.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    }
    return { x: e.clientX || 0, y: e.clientY || 0 };
  }

  _updateCursor() {
    const c = this.canvas;
    if (!c || !c.style) return;
    let cur = this.activeTool ? 'crosshair' : 'grab';
    if ((this._drag && this._drag.moved) || this._pinch) cur = 'grabbing';
    c.style.cursor = cur;
  }

  /** 캔버스로 포커스 이동 (스크롤 유발 없음). 이미 포커스면 아무 일도 하지 않는다. */
  _focusCanvas() {
    const c = this.canvas;
    if (!c || typeof c.focus !== 'function') return;
    if (typeof document !== 'undefined' && document.activeElement === c) return;
    try {
      c.focus({ preventScroll: true });
    } catch (err) {
      try { c.focus(); } catch (err2) { /* noop */ }
    }
  }

  _handlePointerDown(e) {
    if (!this.interactive || this.destroyed) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // H-01: 아래 preventDefault() 때문에 마우스/터치/펜으로 지도를 눌러도 포커스가 이전 버튼에 남는다.
    // 그 상태로 Space 등을 누르면 브라우저가 이전 버튼을 재실행하므로, 지도 포인터다운 시 캔버스로 포커스를 옮긴다.
    // (드래그/클릭/핀치 포함, preventScroll로 스크롤 없음, canvas는 텍스트 입력이 아니라 가상키보드도 뜨지 않음)
    this._focusCanvas();
    const p = this._localPoint(e);
    try { if (this.canvas.setPointerCapture) this.canvas.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
    this._pointers.set(e.pointerId, p);
    this._pointer.x = p.x;
    this._pointer.y = p.y;
    this._pointer.inside = e.pointerType !== 'touch';
    this.tween = null;
    this.inertia = null;

    if (this._pointers.size === 1) {
      this._drag = {
        id: e.pointerId, startX: p.x, startY: p.y, startCamX: this.cam.x, startCamY: this.cam.y,
        moved: false, pointerType: e.pointerType || 'mouse', samples: [{ x: p.x, y: p.y, t: nowMs() }],
      };
      this._pinch = null;
      this._suppressClick = false;
    } else if (this._pointers.size === 2) {
      this._beginPinch();
      this._drag = null;
    }
    this._updateCursor();
    if (e.cancelable) e.preventDefault();
  }

  _beginPinch() {
    const pts = Array.from(this._pointers.values());
    if (pts.length < 2) return;
    const a = pts[0];
    const b = pts[1];
    const mid = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    this._pinch = {
      d0: Math.max(d, 1),
      worldMid: this._screenToWorld(mid.x, mid.y),
      zoom0: this.cam.zoom,
    };
  }

  _handlePointerMove(e) {
    if (this.destroyed) return;
    const p = this._localPoint(e);
    if (e.pointerType !== 'touch') {
      this._pointer.x = p.x;
      this._pointer.y = p.y;
      this._pointer.inside = true;
    }
    if (this._pointers.has(e.pointerId)) this._pointers.set(e.pointerId, p);

    /* 핀치 줌 + 팬 */
    if (this._pinch && this._pointers.size >= 2) {
      const pts = Array.from(this._pointers.values());
      const a = pts[0];
      const b = pts[1];
      const mid = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const pn = this._pinch;
      const nz = clamp(pn.zoom0 * (d / pn.d0), this.minZoom, this.maxZoom);
      this.cam.zoom = nz;
      this.cam.x = pn.worldMid.x - (mid.x - this.viewW * 0.5) / nz;
      this.cam.y = pn.worldMid.y - (mid.y - this.viewH * 0.5) / nz;
      this._clampCamera();
      this.cameraDirty = true;
      if (e.cancelable) e.preventDefault();
      return;
    }

    /* 드래그 팬 */
    if (this._drag && this._drag.id === e.pointerId) {
      const d = this._drag;
      const dx = p.x - d.startX;
      const dy = p.y - d.startY;
      if (!d.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD) d.moved = true;
      if (d.moved) {
        const z = this.cam.zoom;
        this.cam.x = d.startCamX - dx / z;
        this.cam.y = d.startCamY - dy / z;
        this._clampCamera();
        this.cameraDirty = true;
        const now = nowMs();
        d.samples.push({ x: p.x, y: p.y, t: now });
        while (d.samples.length > 2 && now - d.samples[0].t > 110) d.samples.shift();
        this._updateCursor();
        if (e.cancelable) e.preventDefault();
      }
      return;
    }

    /* 호버 (마우스/펜) */
    if (e.pointerType !== 'touch') this._scheduleHover(p.x, p.y);
  }

  _handlePointerUp(e) {
    if (this.destroyed) return;
    const p = this._localPoint(e);
    const wasTracked = this._pointers.delete(e.pointerId);
    try {
      if (this.canvas.hasPointerCapture && this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
    } catch (err) { /* noop */ }

    if (this._pinch) {
      this._pinch = null;
      this._drag = null;
      if (this._pointers.size === 1) {
        // 남은 손가락으로 계속 팬 (탭 불가)
        const entry = this._pointers.entries().next().value;
        if (entry) {
          this._drag = {
            id: entry[0], startX: entry[1].x, startY: entry[1].y, startCamX: this.cam.x, startCamY: this.cam.y,
            moved: true, pointerType: 'touch', samples: [],
          };
        }
      } else {
        this._suppressClick = false;
      }
      if (e.pointerType === 'touch' && this._pointers.size === 0) this._pointer.inside = false;
      this._updateCursor();
      return;
    }

    if (this._drag && this._drag.id === e.pointerId) {
      const d = this._drag;
      this._drag = null;
      if (wasTracked) {
        if (e.type === 'pointerup' && !d.moved && !this._suppressClick) {
          this._handleTap(p.x, p.y, d.pointerType, nowMs());
        } else if (e.type === 'pointerup' && d.moved) {
          this._startInertia(d);
        }
      }
      if (this._pointers.size === 0) this._suppressClick = false;
      if (d.pointerType === 'touch') this._pointer.inside = false;
      this._updateCursor();
      if (d.pointerType !== 'touch' && this._pointer.inside) this._scheduleHover(p.x, p.y);
    } else if (this._pointers.size === 0) {
      this._suppressClick = false;
    }
  }

  _handlePointerLeave(e) {
    if (this.destroyed) return;
    if (e && e.pointerType === 'touch') return;
    if (this._drag && this._drag.moved) return;
    this._pointer.inside = false;
    this._emitHoverNull();
  }

  _handleWheel(e) {
    if (this.destroyed) return;
    if (!this.interactive) return;
    if (e.cancelable) e.preventDefault();
    const p = this._localPoint(e);
    this._pointer.x = p.x;
    this._pointer.y = p.y;
    this._pointer.inside = true;
    this.tween = null;
    this.inertia = null;
    const unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? this.viewH : 1);
    const dy = (e.deltaY || 0) * unit;
    if (!dy) return;
    const factor = clamp(Math.exp(-dy * WHEEL_ZOOM_RATE), 0.55, 1.8);
    this._zoomAt(p.x, p.y, factor, 0);
    this._flushCameraCallback();
    if (e.pointerType !== 'touch') this._scheduleHover(p.x, p.y);
  }

  _startInertia(d) {
    const s = d.samples;
    if (!s || s.length < 2) return;
    const a = s[s.length - 2];
    const b = s[s.length - 1];
    const dt = (b.t - a.t) / 1000;
    if (!(dt > 0.001) || nowMs() - b.t > 90) return;
    const vxPx = (b.x - a.x) / dt;
    const vyPx = (b.y - a.y) / dt;
    if (Math.hypot(vxPx, vyPx) < INERTIA_MIN_SPEED) return;
    const z = this.cam.zoom || 1;
    let vx = -vxPx / z;
    let vy = -vyPx / z;
    const sp = Math.hypot(vx, vy);
    if (sp > INERTIA_MAX_WORLD_SPEED) {
      vx = (vx / sp) * INERTIA_MAX_WORLD_SPEED;
      vy = (vy / sp) * INERTIA_MAX_WORLD_SPEED;
    }
    this.inertia = { vx, vy };
  }

  _handleTap(sx, sy, pointerType, now) {
    const last = this._lastTap;
    if (!this.activeTool && last && now - last.t < DOUBLE_TAP_MS && Math.hypot(sx - last.x, sy - last.y) < DOUBLE_TAP_DIST
      && sx > 0 && sy > 0 && sx < this.viewW && sy < this.viewH) {
      this._lastTap = null;
      this._zoomAt(sx, sy, DOUBLE_TAP_FACTOR, 0.32);
      return;
    }
    this._lastTap = { x: sx, y: sy, t: now };
    const tile = this.screenToTile(sx, sy);
    if (!tile) return;
    const info = this._makeInfo(sx, sy, tile);
    if (typeof this.onTileClick === 'function') this.onTileClick(tile, info);
  }

  /* --------------------------------------------------------------------------
   * 7.1 호버 스로틀 & 정보 객체
   * ------------------------------------------------------------------------ */

  _emptyInfo(screenX = null, screenY = null) {
    return {
      cityId: null, civId: null, city: null, civ: null, terrain: null, terrainName: null,
      land: false, suitability: 0, screenX, screenY, worldX: null, worldY: null, x: null, y: null,
    };
  }

  _makeInfo(sx, sy, tile) {
    const info = this._emptyInfo(sx, sy);
    if (!tile) return info;
    info.x = tile.x;
    info.y = tile.y;
    const w = this._screenToWorld(sx, sy);
    info.worldX = w.x;
    info.worldY = w.y;
    const base = this.terrainBase;
    if (base) {
      const i = tile.y * this.W + tile.x;
      const t = base.terrain[i];
      const tm = TERRAIN_META[t];
      info.terrain = t;
      info.terrainName = tm ? tm.name : null;
      info.land = base.land[i] === 1;
      info.suitability = base.suitability[i];
    }
    const sim = this.sim;
    if (!sim) return info;
    let city = null;
    if (typeof sim.getCityAtTile === 'function') {
      try { city = sim.getCityAtTile(tile.x, tile.y, 1.6) || null; } catch (e) { city = null; }
    } else {
      city = this._findCityNearTile(tile.x, tile.y, 1.6);
    }
    if (city && city.alive !== false) {
      info.city = city;
      info.cityId = city.id;
    }
    let civId = null;
    if (typeof sim.getCivAtTile === 'function') {
      try {
        // 계약상 "소유 문명 또는 null" — 구현에 따라 Civ 객체 또는 id를 반환하므로 둘 다 허용
        const got = sim.getCivAtTile(tile.x, tile.y);
        civId = (got && typeof got === 'object') ? got.id : got;
      } catch (e) { civId = null; }
    } else {
      const own = sim.tileOwner;
      if (own && own.length > tile.y * this.W + tile.x) civId = own[tile.y * this.W + tile.x];
    }
    if ((civId == null || civId < 0) && info.city && info.city.ownerId != null) civId = info.city.ownerId;
    if (civId != null && civId >= 0) {
      info.civId = civId;
      info.civ = this._getCiv(civId) || null;
    }
    return info;
  }

  _scheduleHover(sx, sy) {
    if (this.destroyed) return;
    const tile = this.screenToTile(sx, sy);
    if (!tile) {
      const info = this._emptyInfo(null, null);
      this._hoverPending = { tile: null, info, key: 'null' };
      this._flushHover();
      return;
    }
    const info = this._makeInfo(sx, sy, tile);
    const key = `${tile.x},${tile.y},${info.cityId == null ? '' : info.cityId},${info.civId == null ? '' : info.civId}`;
    this._hoverPending = { tile, info, key };
    const now = nowMs();
    const wait = HOVER_THROTTLE_MS - (now - this._hoverLastEmit);
    if (wait <= 0) {
      this._flushHover();
    } else if (this._hoverTimer == null) {
      this._hoverTimer = setTimeout(() => {
        this._hoverTimer = null;
        if (!this.destroyed) this._flushHover();
      }, wait);
    }
  }

  _flushHover() {
    const pending = this._hoverPending;
    this._hoverPending = null;
    if (!pending) return;
    if (this._hoverTimer != null) {
      clearTimeout(this._hoverTimer);
      this._hoverTimer = null;
    }
    if (pending.key === this._hoverKey) return;
    this._hoverKey = pending.key;
    this._hoverLastEmit = nowMs();
    if (typeof this.onTileHover === 'function') this.onTileHover(pending.tile, pending.info);
  }

  _flushHoverIfNeeded() {
    if (this._hoverPending && this._hoverTimer == null) {
      const now = nowMs();
      if (now - this._hoverLastEmit >= HOVER_THROTTLE_MS) this._flushHover();
      else {
        this._hoverTimer = setTimeout(() => {
          this._hoverTimer = null;
          if (!this.destroyed) this._flushHover();
        }, HOVER_THROTTLE_MS - (now - this._hoverLastEmit));
      }
    }
  }

  _emitHoverNull() {
    this._hoverPending = null;
    if (this._hoverTimer != null) {
      clearTimeout(this._hoverTimer);
      this._hoverTimer = null;
    }
    if (this._hoverKey === 'null') return;
    this._hoverKey = 'null';
    this._hoverLastEmit = nowMs();
    if (typeof this.onTileHover === 'function') this.onTileHover(null, this._emptyInfo(null, null));
  }
}

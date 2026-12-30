/**
 * 세계의 흐름 — MapRenderer (Dev-R)
 *
 * "살아있는 고지도": Canvas 2D 기반 월드맵 렌더러.
 *  - 지형은 세계 해상도 고정(타일당 6px, 약 1008×624)의 오프스크린 캔버스에 한 번만 굽습니다:
 *    1px/타일 저해상도 색면(고도 명암·바다 깊이 그라데이션·종이 그레인)을 부드럽게 업스케일한 뒤
 *    해안선(글로우+모래빛+잉크), 등고선, 강, 산맥/구릉/숲 텍스처를 그려 넣습니다.
 *  - 문명 영토 채움은 sim.version 변경 시에만 재생성하고, 국경선·도시·라벨·이펙트·고배율
 *    벡터 디테일(해안선/강/산맥/나무)은 매 프레임 화면 공간에서 그려 모든 줌에서 선명합니다.
 *  - 고배율 정착지 디테일(Dev-R3): 절대 배율(px/tile) 기준 2단계 레이어.
 *      레벨 0(저배율) = 추가 드로잉 없음 / 레벨 1 = 시대별 건물·밭·도로·성벽·광장·항구 /
 *      레벨 2 = 사람·연기·배·깃발·분수·모닥불 등 생동감. 레이아웃은 도시별 결정론적 캐시이며,
 *      카메라가 멈춘 광역 뷰에서는 도시별 정적 스프라이트 1:1 블릿 + 동적 오버레이로 비용을 줄입니다.
 *      공개: renderer.detailLevel(0/1/2), renderer.getDetailInfo(), onCameraChange({ zoom, detailLevel }).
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

/* 고배율 정착지 디테일 (Dev-R3): 절대 배율(px/tile) 기준 2단계 레이어
 *  - 레벨 1(건물·도로·밭·성벽·항구)  : cam.zoom ≥ DETAIL_BUILDING_PX
 *  - 레벨 2(사람·연기·배·깃발)        : cam.zoom ≥ DETAIL_PEOPLE_PX
 *  fit(전체 보기)은 모든 뷰포트에서 두 임계값보다 한참 아래라 레벨 0 = 아무것도 그리지 않는다. */
const DETAIL_BUILDING_PX = 9.2;      // 건물 레벨 임계값 (px/tile)
const DETAIL_PEOPLE_PX = 13.4;       // 사람 레벨 임계값 (px/tile)
const DETAIL_BUILD_FADE = 0.12;      // 임계값 통과 후 페이드 인에 필요한 추가 비율(×임계값)
const DETAIL_PEOPLE_FADE = 0.12;
const DETAIL_LOD_PX = 32;            // 이 미만 벡터 드로잉은 실루엣 중심 간략 LOD(창·문·지붕·깃발·사람 유지, 미세 장식은 근거리에서)
const DETAIL_PEOPLE_FULL_PX = 36;    // 이 배율 이상에서만 사람을 풀 디테일(팔·소품·머리카락)로 그림 (그 미만은 간략 피규어)
const DETAIL_SPRITE_MAX_PX = 34;     // 이 배율 미만 + 카메라 정지 시 도시별 정적 스프라이트 캐시 사용(광역·중거리 뷰 60fps)
const DETAIL_SPRITE_STABLE_FRAMES = 2; // 스프라이트 캐시를 굽기 시작하기까지 필요한 줌 고정 프레임 수
const DETAIL_BAKE_PER_FRAME = 2;     // 프레임당 새로 굽는 도시 스프라이트 상한(히치 방지)
const DETAIL_SPRITE_PIXEL_BUDGET = 6500000; // 스프라이트 캔버스 총 픽셀 예산 (초과 시 화면 밖 스프라이트부터 정리)
let _detailBake = null;              // 스프라이트 굽기 중 동적 요소(깃발·풍차 날개·모닥불·분수) 수집 컨텍스트 (렌더 중에만 사용)
const DETAIL_LAYOUT_VERSION = 4;     // 레이아웃 알고리즘/키 변경 시 캐시 무효화
const DETAIL_MAX_BUILDINGS = 16;     // 도시당 건물 상한
const DETAIL_MAX_PEOPLE = 300;       // 화면 전체 사람 상한 (250~400 범위)
const DETAIL_CACHE_LIMIT = 420;      // 도시 레이아웃 캐시 상한
const DETAIL_POP_TIERS = [35, 90, 160, 240, 340, 460, 600, 760, 950, 1180, 1450]; // 인구 구간 → 0..11
const DETAIL_ERA_COUNT = [0, 0, 0, 1, 1, 2, 2]; // 시대별 건물 수 보정 (3~16채)
const DETAIL_PEOPLE_PALETTES = {
  skin: ['#f1c9a5', '#e5b88f', '#d3a276', '#b9805a', '#96633f', '#79502f', '#f6d7ba'],
  hair: ['#2a211c', '#3b2a1d', '#563a24', '#7c5b36', '#a98a5c', '#6f6c66', '#d6d0c4', '#402a20'],
  cloth: ['#7d5a44', '#50646c', '#687a55', '#8e7052', '#4d5a78', '#8b5a5a', '#b9a582', '#5e7a70', '#9a8460', '#6b5872', '#7d7f86', '#a4634a'],
  pants: ['#3c3a3a', '#4a4038', '#333f4a', '#54483c', '#2f3a36', '#423a4c'],
  modernCoat: ['#2f3d52', '#4b5142', '#5a3f3f', '#383b40', '#6b6357', '#3e4f5c', '#7a5a45'],
  soot: ['#5b4a40', '#4c4a47', '#6a4a3a', '#3e4a55', '#746250'],
};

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

/* ---- 고배율 정착지 디테일: 순수 헬퍼 ---- */

/** 인구 → 0..11 구간 (같은 구간이면 같은 마을: 건물 수가 단계적으로만 늘어난다) */
function detailPopTier(pop) {
  let t = 0;
  for (let i = 0; i < DETAIL_POP_TIERS.length; i++) {
    if (pop >= DETAIL_POP_TIERS[i]) t = i + 1; else break;
  }
  return t;
}

/** 도시 id/좌표 기반 결정론적 PRNG (Math.random 미사용) */
function makeHashRng(seed) {
  let s = (seed | 0) || 0x9e3779b9;
  return function next() {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 색 혼합/명도 조절 → CSS rgb/rgba 문자열 (레이아웃 빌드 시에만 호출) */
function cssColor(a, b, t = 0, k = 1, alpha = 1) {
  const ca = typeof a === 'string' ? hexToRgb(a) : a;
  const cb = b == null ? ca : (typeof b === 'string' ? hexToRgb(b) : b);
  const r = clamp(Math.round(lerp(ca.r, cb.r, t) * k), 0, 255);
  const g = clamp(Math.round(lerp(ca.g, cb.g, t) * k), 0, 255);
  const bl = clamp(Math.round(lerp(ca.b, cb.b, t) * k), 0, 255);
  return alpha >= 1 ? `rgb(${r},${g},${bl})` : `rgba(${r},${g},${bl},${alpha})`;
}

/** 4점 다각형 path (할당 없음). fill()이 암묵적으로 닫으므로 closePath 생략 (소프트웨어 래스터 비용 절감) */
function pathQuad(ctx, x0, y0, x1, y1, x2, y2, x3, y3) {
  ctx.beginPath();
  ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.lineTo(x2, y2); ctx.lineTo(x3, y3);
}

function pathTri(ctx, x0, y0, x1, y1, x2, y2) {
  ctx.beginPath();
  ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.lineTo(x2, y2);
}

function pathRect(ctx, x, y, w, h) {
  ctx.beginPath();
  ctx.rect(x, y, w, h);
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

    /* 고배율 정착지 디테일 레이어 (공개: detailLevel, getDetailInfo()) */
    this.detailLevel = 0;
    this._detailBuildFade = 0;
    this._detailPeopleFade = 0;
    this._detailFrameId = 0;
    this._detailInfo = {
      level: 0, pxPerTile: 0, buildings: 0, people: 0,
      buildingThreshold: DETAIL_BUILDING_PX, peopleThreshold: DETAIL_PEOPLE_PX,
      realBuildings: 0, roads: 0, cohorts: 0, armies: 0, battles: 0,
    };
    this._detailCityCache = new Map();
    this._detailSpriteZoom = 0;
    this._detailSpriteDpr = 0;
    this._detailZoomStableFrames = 0;

    /* 실제 세계 엔티티 (Dev-R4): sim.buildings/roads/cohorts/armies/battles + 히트테스트 */
    this.selectedEntity = null;          // { kind, id } | null
    this._hoverEntity = null;            // { kind, id } | null
    this._entFrame = 0;
    this._entMotion = new Map();         // 'c:<id>' / 'a:<id>' → 보간 상태
    this._bldAnim = new Map();           // buildingId → { p, target, status, frame, stale }
    this._bldByCity = new Map();         // cityId → Building[]
    this._bldSigByCity = new Map();      // cityId → 레이아웃 키용 시그니처
    this._bldIndexVersion = null;
    this._bldIndexRef = null;
    this._realSpecs = new Map();         // buildingId → 시각 스펙 캐시
    this._cohortFigCache = new Map();    // cohortId → 피규어 템플릿
    this._armyFigCache = new Map();      // armyId → 병사/기수 템플릿
    this._realDrawList = [];
    this._cohortDrawBuf = [];
    this._armyDrawBuf = [];
    this._chipPlaced = [];
    this._battleByCity = new Map();
    this._visibleEntities = [];          // 마지막 계산된 클릭 가능 엔티티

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
    this._clearDetailCache();
    this._resetEntityState();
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

  /**
   * 관찰 대상 엔티티 선택 강조 (Dev-R4).
   * @param {{kind: string, id: number}|null} entity  kind ∈ 'building'|'road'|'cohort'|'army'|'battle'
   *   null(또는 잘못된 값)이면 선택 해제. setSimulation/destroy 시 자동 초기화된다.
   */
  setSelectedEntity(entity) {
    if (this.destroyed) return;
    if (!entity || typeof entity !== 'object' || !ENTITY_KIND_SET.has(entity.kind)) {
      this._setSelectedEntityRaw(null);
      return;
    }
    const id = Number(entity.id);
    if (!Number.isFinite(id)) { this._setSelectedEntityRaw(null); return; }
    this._setSelectedEntityRaw({ kind: entity.kind, id });
  }

  _setSelectedEntityRaw(next) {
    const cur = this.selectedEntity;
    if (!cur && !next) return;
    if (cur && next && cur.kind === next.kind && cur.id === next.id) return;
    this.selectedEntity = next;
    this._labelPlan = null;
    this._labelCacheKey = '';
  }

  /**
   * 현재 카메라/뷰에서 클릭 가능한(그려진) 엔티티 목록. QA/UI가 클릭 좌표를 찾기 좋게 한다.
   * @returns {Array<{kind: string, id: number, x: number, y: number, screenX: number, screenY: number, radius: number}>}
   *   x,y = 월드 타일 좌표(연속 좌표계), screenX,screenY = 캔버스 CSS px, radius = 클릭 히트 반경(px).
   *   우선순위 순(군단 → 코호트 → 건물 → 도로 → 전투)으로 정렬되며, 화면 밖 엔티티는 제외된다.
   *   공사 현장에 배정된 작업 중 인부 코호트는 자기 현장(건물/도로) 바로 뒤에 놓여 현장이 우선 선택된다.
   *   레벨 0(개요)에서는 군단만 포함된다(건물·도로·코호트·전투는 상세 레벨 1+에서만 그려짐).
   */
  getVisibleEntities() {
    if (this.destroyed) return [];
    this._computeVisibleEntities();
    const src = this._visibleEntities;
    const out = [];
    for (let i = 0; i < src.length; i++) {
      const e = src[i];
      out.push({
        kind: e.kind, id: e.id, x: e.x, y: e.y,
        screenX: e.screenX, screenY: e.screenY, radius: e.radius,
      });
    }
    return out;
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

  /**
   * 마지막 render 기준 고배율 상세 레이어 정보.
   * @returns {{level: 0|1|2, pxPerTile: number, buildings: number, people: number,
   *            buildingThreshold: number, peopleThreshold: number}}
   *  - level 0: 전체 보기 등 저배율(추가 레이어 없음)
   *  - level 1: 건물·도로·밭·항구 등 정착지 (cam.zoom ≥ buildingThreshold px/tile)
   *  - level 2: 사람·연기·배·깃발 등 생동감 (cam.zoom ≥ peopleThreshold px/tile)
   *  - buildings/people: 마지막 프레임에 화면에 실제로 그린 수
   *  - buildingThreshold/peopleThreshold: 현재 뷰포트의 유효 임계값(px/tile). 기본 9.2 / 13.4이며,
   *    fit 자체가 9.2px/tile을 넘는 대형 화면(2560+)에서는 fit=레벨 0을 유지하도록 두 값을 비례 상향한다.
   */
  getDetailInfo() {
    const info = this._detailInfo;
    return {
      level: info.level, pxPerTile: info.pxPerTile, buildings: info.buildings, people: info.people,
      buildingThreshold: info.buildingThreshold, peopleThreshold: info.peopleThreshold,
      realBuildings: info.realBuildings || 0, roads: info.roads || 0, cohorts: info.cohorts || 0,
      armies: info.armies || 0, battles: info.battles || 0,
    };
  }

  /**
   * 현재 뷰포트에서 유효한 상세 임계값(px/tile).
   * 기본은 절대 임계값(9.2 / 13.4)이지만, 2560 이상 대형 화면처럼 fit 자체가 9.2px/tile을 넘으면
   * "전체 보기(fit)에서는 아무 것도 추가로 그리지 않는다"를 유지하기 위해 두 임계값을 비례 상향한다.
   */
  _detailThresholds() {
    const fit = this.fitZoom > 0 ? this.fitZoom : 0;
    const k = fit > 0 ? Math.max(1, (fit * 1.06) / DETAIL_BUILDING_PX) : 1;
    return { b: DETAIL_BUILDING_PX * k, p: DETAIL_PEOPLE_PX * k };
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
      // 고배율 상세 레벨/페이드 갱신 (레벨 0이면 아래 상세 레이어는 즉시 반환)
      this._updateDetailState();
      this._updateEntities(step);
      this._drawTerrain(ctx);
      this._drawOwnerFill(ctx);
      // 육지/바다 윤곽·강·산맥·나무 기호는 영토 채색 위에 얹어 또렷하게 보이도록 한다
      this._drawDetailSymbols(ctx);
      this._drawBorders(ctx);
      this._drawWarFronts(ctx);
      this._drawRuins(ctx);
      // 실제 도로(레벨 1+) → 정착지(배경 마을 + 실제 건물) → 도구 하이라이트
      this._drawRoadsOverlay(ctx);
      this._drawSettlementDetail(ctx);
      this._drawToolHighlights(ctx);
      // 실제 코호트(레벨 1+) → 공사 진행률 바(라벨/코호트 위) → 군단/전투(모든 줌 레벨)
      this._drawCohorts(ctx);
      this._drawBuildingBars(ctx);
      this._drawArmiesAndBattles(ctx);
      this._drawCitiesAndLabels(ctx);
      this._drawEffects(ctx);
      this._drawFrame(ctx);
    } else {
      this._updateDetailState();
      this._updateEntities(step);
    }
    this._computeVisibleEntities();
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
    this._clearDetailCache();
    this._resetEntityState();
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
    const zoom = this.fitZoom > 0 ? this.cam.zoom / this.fitZoom : 1;
    // 콜백 시점의 카메라 배율 기준 상세 레벨 (직후 render()의 _updateDetailState와 동일 규칙)
    // resetView/setFitInsets/setSimulation처럼 render() 전에 콜백이 나가는 경우에도 최신 레벨을 보낸다.
    const z = (this.cam.initialized && this.W > 0 && this.terrainReady()) ? this.cam.zoom : 0;
    const thr = this._detailThresholds();
    const lvl = z >= thr.p ? 2 : (z >= thr.b ? 1 : 0);
    if (this.detailLevel !== lvl) this.detailLevel = lvl;
    if (typeof this.onCameraChange !== 'function') return;
    if (this.lastNotifiedZoom != null && Math.abs(zoom - this.lastNotifiedZoom) < 1e-4) return;
    this.lastNotifiedZoom = zoom;
    // detailLevel: 0(없음) / 1(건물) / 2(사람) — UI 줌 힌트·모드 표시용
    this.onCameraChange({ zoom, detailLevel: lvl });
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
    this._clearDetailCache();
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
    // 고배율 정착지가 보이면 도시 마커(특히 큰 수도 별)를 줄여 중심 광장/문장처럼 조화롭게 둔다
    const detailFade = this._detailBuildFade;
    const sizeScale = clamp(0.86 + (rel - 1) * 0.075, 0.86, 1.3) * (1 - 0.36 * detailFade);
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
      // 이번 프레임에 그린 정착지 클러스터 반지름(px) — 라벨/문명명이 건물·사람을 가리지 않게 예약
      let detailR = 0;
      if (detailFade > 0) {
        const entry = this._detailCityCache.get(c.id);
        if (entry && entry.frame === this._detailFrameId) detailR = entry.labelR * z;
      }
      const siege = (c.underSiege && typeof c.underSiege === 'object') ? c.underSiege : null;
      const unrest = Math.max(0, num(c.unrest, 0));
      const siegeRingR = siege ? (detailFade > 0.05 ? Math.max(r + 9, z * 0.72) : Math.max(r + 8.5, 13)) : 0;
      markers.push({
        city: c, civId: ownerId, isCap, isSel: anySel && ownerId === sel,
        r, sx: s.x, sy: s.y, pop, detailR, siege, unrest, siegeRingR,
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

    // 도시 상태 표식(포위 경고 링·교전 바, 불만 불씨, 점령 후 깃발): 마커 위, 라벨 아래
    this._drawCityStatus(ctx, markers, rel, detailFade, t);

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
    const se = this.selectedEntity;
    let key = `${cam.x.toFixed(3)},${cam.y.toFixed(3)},${cam.zoom.toFixed(4)},${this.fitZoom.toFixed(4)},${this.viewW}x${this.viewH},${ver},${this.selectedCiv == null ? '' : this.selectedCiv},${Math.round(rel * 1000)},${se ? se.kind + se.id : ''}`;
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
    // 2) 도시 마커 박스 (+ 고배율 정착지 클러스터 영역: 모든 도시 라벨이 건물·사람·밭을 피하도록 예약)
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      const hr = m.r + LABEL_MARKER_PAD;
      occupied.push({ x: m.sx - hr, y: m.sy - hr, w: hr * 2, h: hr * 2 });
      if (m.detailR > 0) {
        const dr = m.detailR;
        occupied.push({ x: m.sx - dr, y: m.sy - dr * 1.32, w: dr * 2, h: dr * 2.2 });
      }
      // 포위/불만 표식·교전 바·점령 깃발이 차지하는 자리
      if (m.siege) {
        const sr = m.siegeRingR || 14;
        occupied.push({ x: m.sx - 30, y: m.sy + sr + 3, w: 60, h: 24 });       // 교전 진행 바 + % 텍스트(링 아래)
        occupied.push({ x: m.sx + m.r + 1, y: m.sy - m.r - 22, w: 36, h: 26 }); // 포위 아이콘/태그
      }
      if (m.unrest >= 60) {
        if (m.siege) {
          const sr = m.siegeRingR || 14;
          occupied.push({ x: m.sx + Math.max(sr, m.r) + 3, y: m.sy - 7, w: 76, h: 26 });
        } else {
          occupied.push({ x: m.sx + m.r - 2, y: m.sy - m.r - 30, w: 62, h: 26 });
        }
      }
      // 최근 점령 도시의 새 깃발 자리(도시 마커 왼쪽 아래)
      if (m.city && m.city.capturedYear != null && this.sim && this.sim.year != null) {
        const dy = num(this.sim.year, 0) - num(m.city.capturedYear, 0);
        if (dy >= 0 && dy <= 4) occupied.push({ x: m.sx - m.r - 24, y: m.sy + m.r - 24, w: 28, h: 42 });
      }
    }
    // 실제 엔티티(군단/코호트) 라벨·마커 영역: 도시/문명명 라벨이 겹치지 않게 예약
    const entObs = this._collectEntityLabelObstacles(rel);
    for (let i = 0; i < entObs.length; i++) occupied.push(entObs[i]);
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
      const detailR = m.detailR || 0;
      const g = Math.max(m.r + 5.5, detailR > 0 ? detailR + 6 : 0);
      const tries = [];
      if (detailR > 0) {
        // 상세 레벨: 클러스터 위쪽을 우선 후보로 두어 건물·사람을 가리지 않게 한다
        const topOff = detailR * 1.32 + 4;
        tries.push({ x: m.sx - w * 0.5, y: m.sy - topOff - h });                 // 클러스터 바로 위
        tries.push({ x: m.sx + g * 0.62, y: m.sy - topOff - h * 0.35 });         // 우상(바깥)
        tries.push({ x: m.sx - g * 0.62 - w, y: m.sy - topOff - h * 0.35 });     // 좌상(바깥)
      }
      tries.push(
        { x: m.sx + g, y: m.sy - h * 0.5 },                       // 오른쪽
        { x: m.sx - g - w, y: m.sy - h * 0.5 },                   // 왼쪽
        { x: m.sx - w * 0.5, y: m.sy - g - h },                   // 위
        { x: m.sx - w * 0.5, y: m.sy + g },                       // 아래
        { x: m.sx + g * 0.72, y: m.sy - g * 0.72 - h },           // 우상
        { x: m.sx + g * 0.72, y: m.sy + g * 0.72 },               // 우하
        { x: m.sx - g * 0.72 - w, y: m.sy - g * 0.72 - h },       // 좌상
        { x: m.sx - g * 0.72 - w, y: m.sy + g * 0.72 },           // 좌하
      );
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
      entity: null,
    };
  }

  _makeInfo(sx, sy, tile) {
    const info = this._emptyInfo(sx, sy);
    if (!tile) return info;
    info.x = tile.x;
    info.y = tile.y;
    // 클릭/호버 가능한 실제 엔티티(군단 → 코호트 → 건물 → 도로 → 전투). 기존 도시/문명 정보는 그대로 유지된다.
    info.entity = this._hitTestEntity(sx, sy);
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
    this._hoverEntity = info.entity ? { kind: info.entity.kind, id: info.entity.id } : null;
    const ek = info.entity ? `${info.entity.kind}:${info.entity.id}` : '';
    const key = `${tile.x},${tile.y},${info.cityId == null ? '' : info.cityId},${info.civId == null ? '' : info.civId},${ek}`;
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
    this._hoverEntity = null;
    if (this._hoverTimer != null) {
      clearTimeout(this._hoverTimer);
      this._hoverTimer = null;
    }
    if (this._hoverKey === 'null') return;
    this._hoverKey = 'null';
    this._hoverLastEmit = nowMs();
    if (typeof this.onTileHover === 'function') this.onTileHover(null, this._emptyInfo(null, null));
  }

  /* ============================================================================
   * 8. 고배율 정착지 디테일 레이어 (Dev-R3)
   *  - 레벨 0: 아무 것도 안 함 (기존 지도 그대로)
   *  - 레벨 1: 도시별 결정론적 마을(밭·길·성벽·광장·항구·시대별 건물) — 도시별 캐시 레이아웃 재사용
   *  - 레벨 2: 사람·연기·배·깃발·모닥불·분수 등 생동감 (this.time 기반, reducedMotion 시 정지)
   *  - 레이어 순서: 지형/영토/숲·산맥/국경/폐허 위, 도구 하이라이트/도시 마커/라벨/이펙트 아래
   * ========================================================================== */

  _clearDetailCache() {
    if (!this._detailCityCache) this._detailCityCache = new Map();
    if (this._detailCityCache.size) {
      for (const v of this._detailCityCache.values()) v.sprite = null;
      this._detailCityCache.clear();
    }
    this._detailSpriteZoom = -1;
    this._detailSpriteDpr = -1;
    this._detailZoomStableFrames = 0;
    this.detailLevel = 0;
    this._detailBuildFade = 0;
    this._detailPeopleFade = 0;
    if (this._detailInfo) {
      this._detailInfo.level = 0;
      this._detailInfo.pxPerTile = 0;
      this._detailInfo.buildings = 0;
      this._detailInfo.people = 0;
      this._detailInfo.realBuildings = 0;
      this._detailInfo.roads = 0;
      this._detailInfo.cohorts = 0;
      this._detailInfo.armies = 0;
      this._detailInfo.battles = 0;
    }
  }

  /** 렌더 시작 시 절대 배율(px/tile)로 상세 레벨/페이드 결정. 레벨 0이면 O(1). */
  _updateDetailState() {
    const info = this._detailInfo;
    info.buildings = 0;
    info.people = 0;
    const thr = this._detailThresholds();
    info.buildingThreshold = thr.b;
    info.peopleThreshold = thr.p;
    const z = (this.cam.initialized && this.W > 0 && this.terrainReady()) ? this.cam.zoom : 0;
    info.pxPerTile = z;
    // 도시 스프라이트 캐시는 "정지된 같은 배율"에서만 유효: 배율/DPR이 바뀌면 즉시 폐기하고 줌 고정 프레임 수를 리셋
    const sZoom = this._detailSpriteZoom;
    const sDpr = this._detailSpriteDpr;
    if (!(sZoom > 0) || sDpr !== this.dpr || Math.abs(z - sZoom) > Math.max(0.015, sZoom * 0.003)) {
      if (this._detailCityCache.size) {
        for (const v of this._detailCityCache.values()) if (v.sprite) v.sprite = null;
      }
      this._detailSpriteZoom = z;
      this._detailSpriteDpr = this.dpr;
      this._detailZoomStableFrames = 0;
    } else if (this._detailZoomStableFrames < 100000) {
      this._detailZoomStableFrames++;
    }
    if (!(z >= thr.b)) {
      this.detailLevel = 0;
      this._detailBuildFade = 0;
      this._detailPeopleFade = 0;
      info.level = 0;
      return;
    }
    const bFade = clamp((z - thr.b) / (thr.b * DETAIL_BUILD_FADE), 0, 1);
    const pFade = z >= thr.p ? clamp((z - thr.p) / (thr.p * DETAIL_PEOPLE_FADE), 0, 1) : 0;
    this._detailBuildFade = bFade;
    this._detailPeopleFade = pFade;
    this.detailLevel = z >= thr.p ? 2 : 1;
    info.level = this.detailLevel;
  }

  /** 도시 레이아웃 캐시 조회/생성 (키: 도시 id·소유자·시대·인구 구간·수도·해안·좌표·버전) */
  _getCityDetail(city) {
    if (!city || !this.sim || !this.terrainBase) return null;
    if (city.alive === false || !Number.isFinite(city.x) || !Number.isFinite(city.y)) return null;
    const ownerId = city.ownerId != null ? city.ownerId : -1;
    const civ = this._getCiv(ownerId);
    const era = clamp(Math.round(num(civ && civ.era, 0)), 0, 6);
    const pop = Math.max(0, num(city.pop, 0));
    const popTier = detailPopTier(pop);
    const isCap = city.isCapital === true || !!(civ && civ.capitalCityId === city.id);
    const coastal = city.coastal === true;
    const tx0 = Math.round(city.x);
    const ty0 = Math.round(city.y);
    // 실제 건물 구성(시그니처)이 바뀌면 배경 레이아웃을 다시 만든다(실제 건물 배치를 피하기 위해)
    const rsig = (this._bldSigByCity && this._bldSigByCity.get(city.id)) || '';
    const key = `${city.id}|${ownerId}|${era}|${popTier}|${isCap ? 1 : 0}|${coastal ? 1 : 0}|${tx0},${ty0}|${DETAIL_LAYOUT_VERSION}|${rsig}`;
    const cache = this._detailCityCache;
    let entry = cache.get(city.id);
    if (entry && entry.key === key) return entry;
    const col = this._civColor(ownerId);
    entry = this._buildCityDetail(city, ownerId, col, era, popTier, pop, isCap, coastal, tx0, ty0, key);
    cache.set(city.id, entry);
    if (cache.size > DETAIL_CACHE_LIMIT) {
      let drop = cache.size - DETAIL_CACHE_LIMIT + 24;
      for (const [k, v] of cache) {
        if (drop <= 0) break;
        if (v.frame === this._detailFrameId) continue;
        cache.delete(k);
        drop--;
      }
      if (cache.size > DETAIL_CACHE_LIMIT * 1.5) cache.clear();
    }
    return entry;
  }

  /**
   * 도시 하나의 정착지 레이아웃을 결정론적으로 생성 (모든 좌표는 도시 타일 중심 기준 상대 타일 좌표).
   * 렌더 중에는 캐시만 재사용하며, 생성은 도시/시대/인구 구간/소유자/수도·해안 여부가 바뀔 때만 일어난다.
   */
  _buildCityDetail(city, ownerId, col, era, popTier, pop, isCap, coastal, tx0, ty0, key) {
    const W = this.W;
    const H = this.H;
    const N = W * H;
    const base = this.terrainBase;
    const terrain = base.terrain;
    const land = base.land;
    const sim = this.sim;
    const cityTile = (sim && sim.cityTile && sim.cityTile.length >= N) ? sim.cityTile : null;
    const tileOwner = (sim && sim.tileOwner && sim.tileOwner.length >= N) ? sim.tileOwner : null;
    const river = (this.world && this.world.river && this.world.river.length >= N) ? this.world.river : null;
    const cx = tx0 + TILE_CENTER;
    const cy = ty0 + TILE_CENTER;

    // 실제 건물 모드(Dev-R4): 이 도시에 sim.buildings가 있으면 그것들이 중심이 되고,
    // 절차적 타운은 배경 주택·밭·광장으로 축소된다. 하나도 없으면 기존 절차적 타운 폴백.
    const realList = (this._bldByCity && this._bldByCity.get(city.id)) || null;
    const realMode = !!(realList && realList.length);
    let hasRealMarket = false;
    let hasRealHarbor = false;
    if (realMode) {
      for (let k = 0; k < realList.length; k++) {
        const rt = realList[k].type;
        if (rt === 'market') hasRealMarket = true;
        else if (rt === 'harbor') hasRealHarbor = true;
      }
    }

    // 결정론적 시드: 도시 id/좌표/소유자/시대/인구 구간/수도·해안 여부/버전
    const seed = (
      Math.imul(tx0 + 11, 73856093) ^ Math.imul(ty0 + 29, 19349663)
      ^ Math.imul((city.id | 0) + 3, 83492791) ^ Math.imul(ownerId + 5, 2654435761)
      ^ Math.imul(era + 1, 972663749) ^ Math.imul(popTier + 1, 374761393)
      ^ (isCap ? 0x5bd1e995 : 0) ^ (coastal ? 0x27d4eb2d : 0) ^ (DETAIL_LAYOUT_VERSION * 7919)
    ) | 0;
    const rnd = makeHashRng(seed);
    const pick = (arr) => arr[Math.floor(rnd() * arr.length) % arr.length];
    const colCss = { main: cssColor(col.main), bright: cssColor(col.bright), dark: cssColor(col.dark) };

    /* ---- 가까운 다른 도시(클러스터/밭 충돌 방지) ---- */
    const near = [];
    const cities = Array.isArray(sim.cities) ? sim.cities : [];
    for (let k = 0; k < cities.length; k++) {
      const o = cities[k];
      if (!o || o === city || o.id === city.id || o.alive === false || !Number.isFinite(o.x) || !Number.isFinite(o.y)) continue;
      const ox = o.x + TILE_CENTER - cx;
      const oy = o.y + TILE_CENTER - cy;
      if (Math.abs(ox) < 5.5 && Math.abs(oy) < 4.8) near.push(ox, oy);
    }
    const nearOtherCity = (px, py) => {
      for (let k = 0; k < near.length; k += 2) {
        if (Math.abs(px - near[k]) < 1.08 && Math.abs(py - near[k + 1]) < 0.95) return true;
      }
      return false;
    };
    const idxAt = (px, py) => {
      const tx = Math.floor(cx + px);
      const ty = Math.floor(cy + py);
      if (tx < 0 || ty < 0 || tx >= W || ty >= H) return -1;
      return ty * W + tx;
    };
    // 0: 이 도시 영토(cityTile) · 1: 같은 문명/중립 · 2: 기타 육지 · -1: 불가(물/산맥/설원/강/다른 도시 중심)
    const siteClass = (px, py) => {
      const i = idxAt(px, py);
      if (i < 0) return -1;
      if (!land[i]) return -1;
      const t = terrain[i];
      if (t === TERRAIN.MOUNTAIN || t === TERRAIN.SNOW) return -1;
      if (river && river[i] > 0) return -1;
      if (nearOtherCity(px, py)) return -1;
      if (cityTile) {
        if (cityTile[i] === city.id) return 0;
        if (tileOwner && tileOwner[i] === ownerId) return 1;
        return 2;
      }
      if (tileOwner) return tileOwner[i] === ownerId ? 0 : 1;
      return 0;
    };

    const count = realMode
      ? clamp(2 + Math.floor(popTier / 3) + (isCap ? 1 : 0), 2, 6)   // 실제 건물이 중심 → 배경 주택은 소수만
      : clamp(3 + popTier + DETAIL_ERA_COUNT[era] + (isCap ? 1 : 0), 3, DETAIL_MAX_BUILDINGS);
    const rMax = clamp(0.50 + 0.064 * count + (isCap ? 0.08 : 0) + (popTier >= 8 ? 0.05 : 0), 0.70, 1.76);
    const plazaR = clamp(0.23 + 0.016 * popTier + (isCap ? 0.05 : 0), 0.24, 0.37);
    const used = new Set();
    // 실제 건물 중심(도시 중심 상대 오프셋)과 점유 타일 — 배경 건물/밭/소품이 겹치지 않게 비워 둔다
    const realRel = [];
    let maxRealDist = 0;
    if (realMode) {
      for (let k = 0; k < realList.length; k++) {
        const rb = realList[k];
        if (!rb || !Number.isFinite(rb.x) || !Number.isFinite(rb.y)) continue;
        const rx = rb.x - cx;
        const ry = rb.y - cy;
        realRel.push(rx, ry);
        const dd = Math.hypot(rx, ry * 0.92);
        if (dd > maxRealDist) maxRealDist = dd;
        const rtx = Math.floor(rb.x);
        const rty = Math.floor(rb.y);
        if (rtx >= 0 && rty >= 0 && rtx < W && rty < H) used.add(rty * W + rtx);
      }
    }
    const nearReal = (px, py, r) => {
      for (let k = 0; k < realRel.length; k += 2) {
        if (Math.abs(px - realRel[k]) < r && Math.abs(py - realRel[k + 1]) < r) return true;
      }
      return false;
    };

    /* ---- 1) 밭: 클러스터 주변 평탄한 초원/건조초원/사바나 (도시 영토 우선) ---- */
    const fieldCands = [];
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        if (dx === 0 && dy === 0) continue;
        const distC = Math.hypot(dx, dy * 1.12);
        if (distC < Math.max(0.82, rMax * 0.6) || distC > rMax + 1.15) continue;
        const i = idxAt(dx, dy);
        if (i < 0 || !land[i]) continue;
        const t = terrain[i];
        if (t !== TERRAIN.GRASSLAND && t !== TERRAIN.STEPPE && t !== TERRAIN.SAVANNA) continue;
        if (river && river[i] > 0) continue;
        if (nearOtherCity(dx, dy)) continue;
        let tier = 0;
        if (cityTile) {
          if (cityTile[i] === city.id) tier = 0;
          else if (tileOwner && tileOwner[i] === ownerId) tier = 1;
          else if (!tileOwner || tileOwner[i] < 0) tier = 2;
          else tier = 3;
        } else if (tileOwner && tileOwner[i] !== ownerId) tier = 2;
        if (tier > 1) continue;
        fieldCands.push({ i, x: dx, y: dy, t, tier, score: tier * 1.6 + Math.abs(distC - (rMax + 0.35)) * 0.55 + rnd() * 0.9 });
      }
    }
    fieldCands.sort((a, b) => a.score - b.score);
    let wantFields = era === 0 ? 2 : (popTier >= 6 ? 3 + (rnd() < 0.5 ? 1 : 0) : (popTier >= 2 ? 3 : 2));
    if (realMode) wantFields = Math.min(wantFields, popTier >= 4 ? 2 : 1);
    const fieldCrops = [
      ['#bda85e', '#a08a45', '#d0bc76'], // 밀
      ['#8fa658', '#779046', '#a4bb6c'], // 채소/풀
      ['#ad8d60', '#91734b', '#bd9f72'], // 갈아엎은 흙
      ['#c6b167', '#ab9550', '#d6c27c'], // 황금 들판
    ];
    const fields = [];
    for (let k = 0; k < fieldCands.length && fields.length < wantFields; k++) {
      const fc = fieldCands[k];
      if (used.has(fc.i)) continue;
      // 실제 건물 타일과 인접 타일은 밭으로 쓰지 않는다
      if (realMode && (nearReal(fc.x, fc.y, 0.95) || nearReal(fc.x, fc.y + 1, 0.9) || nearReal(fc.x, fc.y - 1, 0.9))) continue;
      used.add(fc.i);
      const cropIdx = fc.t === TERRAIN.GRASSLAND ? (rnd() < 0.55 ? 1 : 0) : (rnd() < 0.55 ? 0 : 3);
      const cs = fieldCrops[cropIdx === 0 && rnd() < 0.25 ? 3 : cropIdx];
      fields.push({
        x: fc.x + (rnd() - 0.5) * 0.05, y: fc.y + (rnd() - 0.5) * 0.05,
        w: 0.80 - rnd() * 0.07, h: 0.60 - rnd() * 0.05,
        rot: (rnd() - 0.5) * 0.5, rows: 4 + (rnd() < 0.5 ? 1 : 0),
        base: cs[0], stripe: cs[1], edge: cs[2], fence: rnd() < 0.45,
      });
    }

    /* ---- 2) 항구: 인근 바다 타일 + 인접 육지(부두/배/등대/크레인) ---- */
    let harbor = null;
    // 실제 harbor 건물이 있으면 절차적 항구는 생략(실제 건물이 부두·크레인·등대를 그림)
    if (!hasRealHarbor) {
      let bestScore = 1e9;
      let best = null;
      const nb = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          if (!dx && !dy) continue;
          const wxT = tx0 + dx;
          const wyT = ty0 + dy;
          if (wxT < 0 || wyT < 0 || wxT >= W || wyT >= H) continue;
          const wi = wyT * W + wxT;
          if (land[wi]) continue;
          const d = Math.hypot(dx, dy);
          if (d > 3.0) continue;
          let adj = null;
          for (let n = 0; n < 4; n++) {
            const lxT = wxT + nb[n][0];
            const lyT = wyT + nb[n][1];
            if (lxT < 0 || lyT < 0 || lxT >= W || lyT >= H) continue;
            const li = lyT * W + lxT;
            if (!land[li] || used.has(li)) continue;
            const tt = terrain[li];
            if (tt === TERRAIN.MOUNTAIN || tt === TERRAIN.SNOW) continue;
            const lox = lxT + TILE_CENTER - cx;
            const loy = lyT + TILE_CENTER - cy;
            if (nearOtherCity(lox, loy)) continue;
            let tier = 0;
            if (cityTile) tier = cityTile[li] === city.id ? 0 : ((tileOwner && tileOwner[li] === ownerId) || !tileOwner || tileOwner[li] < 0 ? 1 : 3);
            else if (tileOwner && tileOwner[li] !== ownerId) tier = 2;
            if (!adj || tier < adj.tier) adj = { x: lox, y: loy, tier, i: li };
          }
          if (!adj) continue;
          const wterr = terrain[wi];
          const score = d + adj.tier * 1.3 + (wterr === TERRAIN.COAST || wterr === TERRAIN.OCEAN ? 0 : 0.8) + rnd() * 0.25;
          if (score < bestScore) { bestScore = score; best = { wx: dx, wy: dy, lx: adj.x, ly: adj.y }; }
        }
      }
      if (best) {
        const lx = best.lx;
        const ly = best.ly;
        const wx = best.wx + TILE_CENTER;
        const wy = best.wy + TILE_CENTER;
        let ux = wx - lx;
        let uy = wy - ly;
        const ul = Math.hypot(ux, uy) || 1;
        ux /= ul; uy /= ul;
        const x0 = lx + ux * 0.16;
        const y0 = ly + uy * 0.16;
        const x1 = wx + ux * 0.06;
        const y1 = wy + uy * 0.06;
        const perpX = -uy;
        const perpY = ux;
        let boatSide = 1;
        const bti = idxAt(wx - ux * 0.2 + perpX * 0.36, wy - uy * 0.2 + perpY * 0.36);
        if (bti < 0 || land[bti]) boatSide = -1;
        const bx = wx - ux * 0.2 + perpX * 0.36 * boatSide;
        const by = wy - uy * 0.2 + perpY * 0.36 * boatSide;
        let light = null;
        if ((isCap && era >= 2) || (popTier >= 6 && era >= 3)) {
          const lgx = lerp(x0, x1, 0.56) - perpX * boatSide * 0.34;
          const lgy = lerp(y0, y1, 0.56) - perpY * boatSide * 0.34;
          const gi = idxAt(lgx, lgy);
          if (gi >= 0 && !land[gi]) light = { x: lgx, y: lgy };
        }
        harbor = {
          x0, y0, x1, y1, ux, uy, boatX: bx, boatY: by, boatAng: Math.atan2(uy, ux), boatSide,
          light, crane: era === 4 || era === 5, man: true,
        };
      }
    }

    /* ---- 3) 건물 종류 구성: 시대별 풀 + 랜드마크 ---- */
    const ERA_LANDMARKS = ['chief_hut', 'temple', 'academy', 'castle', 'palace', 'clocktower', 'tvTower'];
    const ERA_POOLS = [
      ['hut', 'hut', 'hut', 'tent', 'tent', 'longhouse'],
      ['mud', 'mud', 'mud', 'hipstone', 'hipstone', 'hipstone', 'obelisk'],
      ['tiled', 'tiled', 'tiled', 'villa', 'villa', 'tiled'],
      ['timber', 'timber', 'timber', 'stonehouse', 'stonehouse', 'timber'],
      ['townhouse', 'townhouse', 'townhouse', 'guild', 'guild', 'warehouse', 'windmill'],
      ['rowhouse', 'rowhouse', 'rowhouse', 'factory', 'factory', 'warehouse', 'station'],
      ['midrise', 'midrise', 'office', 'office', 'apartment', 'apartment', 'glass', 'glass'],
    ];
    const kinds = [];
    let landmarkKind = null;
    if (!realMode) {
      if (isCap) landmarkKind = ERA_LANDMARKS[era];
      else if (era === 3 && count >= 8) landmarkKind = 'church';
      else if (era === 4 && count >= 10) landmarkKind = 'palace';
      else if (era === 5 && count >= 11) landmarkKind = 'clocktower';
      else if (era === 6 && count >= 11) landmarkKind = 'glass';
      if (landmarkKind) kinds.push(landmarkKind);
      if (era === 2 && ((isCap && count >= 10) || (!isCap && count >= 13))) kinds.push('theater');
      if (era === 3 && isCap && count >= 9) kinds.push('church');
      if (era === 4 && coastal && count >= 6) kinds.push('warehouse');
      if (era === 5 && count >= 5) kinds.push('factory');
      if (era === 6 && count >= 8) kinds.push('glass');
    }
    // 실제 건물 모드의 배경 주택 풀: 작고 수수한 주거 위주(랜드마크/성벽/대형 시설은 실제 건물이 담당)
    const BG_POOLS = [
      ['hut', 'hut', 'tent'],
      ['mud', 'mud', 'hipstone'],
      ['tiled', 'tiled', 'villa'],
      ['timber', 'stonehouse', 'timber'],
      ['townhouse', 'townhouse', 'guild'],
      ['rowhouse', 'rowhouse', 'warehouse'],
      ['midrise', 'midrise', 'office'],
    ];
    const pool = realMode ? BG_POOLS[era] : ERA_POOLS[era];
    const kindCount = {};
    for (let k = 0; k < kinds.length; k++) kindCount[kinds[k]] = (kindCount[kinds[k]] || 0) + 1;
    const kindLimit = { factory: 2, glass: 2, guild: 2, warehouse: 2, church: 1, theater: 1, palace: 1, castle: 1, clocktower: 1, tvTower: 1, windmill: 1, station: 1, obelisk: 2 };
    let guard = 0;
    while (kinds.length < count && guard++ < 120) {
      let k = pool[Math.floor(rnd() * pool.length) % pool.length];
      if (k === 'windmill' && (coastal || (kindCount.windmill || 0) >= 1)) k = 'townhouse';
      if (k === 'warehouse' && era === 4 && !coastal && rnd() < 0.5) k = 'guild';
      const lim = kindLimit[k] || 99;
      if ((kindCount[k] || 0) >= lim) continue;
      kinds.push(k);
      kindCount[k] = (kindCount[k] || 0) + 1;
    }
    while (kinds.length < count) kinds.push(pool[0]);

    /* ---- 4) 건물 배치: 타일 유효성(도시 영토 우선) + 간격 + 결정론적 후보 슬롯 ---- */
    const buildings = [];
    const fits = (b, px, py, maxTier) => {
      const tier = siteClass(px, py);
      if (tier < 0 || tier > maxTier) return false;
      const i = idxAt(px, py);
      if (i >= 0 && used.has(i)) return false;
      if (realMode && nearReal(px, py, 0.9)) return false;
      if (Math.hypot(px, py * 1.25) < plazaR + b.w * 0.34) return false;
      for (let k = 0; k < buildings.length; k++) {
        const o = buildings[k];
        const rx = (b.w + o.w) * 0.5 + 0.07;
        const ry = (b.d + o.d) * 0.5 + 0.045;
        const nx = (px - o.x) / rx;
        const ny = (py - o.y) / ry;
        if (nx * nx + ny * ny < 1) return false;
      }
      return true;
    };
    const cand = [];
    {
      const GOLD = 2.39996323;
      const seedAng = rnd() * TAU;
      const candN = count * 6;
      for (let idx = 0; idx < candN; idx++) {
        const round = Math.floor(idx / count);
        const i = idx % count;
        const ang = idx * GOLD + seedAng + (round === 0 ? (rnd() - 0.5) * 0.4 : (rnd() - 0.5) * 1.0);
        const baseR = Math.sqrt((i + 0.5) / count);
        const radF = round === 0 ? 0.98 : (0.72 + 0.5 * rnd()) * (1 + 0.04 * round);
        const rr = rMax * Math.min(1.24, baseR * radF + (round > 0 ? 0.06 * rnd() : 0));
        cand.push(Math.cos(ang) * rr, Math.sin(ang) * rr * 0.82);
      }
    }
    if (landmarkKind) {
      const b = detailMakeBuilding(landmarkKind, col, rnd, { landmark: true, era });
      const dyTop = -(plazaR + b.d * 0.5 + 0.12);
      const pref = [
        [0, dyTop], [b.w * 0.3, dyTop + 0.12], [-b.w * 0.3, dyTop + 0.12],
        [plazaR + b.w * 0.5 + 0.16, -plazaR * 0.15], [-(plazaR + b.w * 0.5 + 0.16), -plazaR * 0.15],
        [0, dyTop - 0.24], [b.w * 0.42, dyTop + 0.04], [-b.w * 0.42, dyTop + 0.04],
      ];
      let placed = false;
      for (let pass = 0; pass < 3 && !placed; pass++) {
        for (let k = 0; k < pref.length; k++) {
          if (!fits(b, pref[k][0], pref[k][1], pass)) continue;
          b.x = pref[k][0]; b.y = pref[k][1]; buildings.push(b); placed = true; break;
        }
      }
      if (!placed) {
        for (let pass = 0; pass < 3 && !placed; pass++) {
          for (let k = 0; k < cand.length; k += 2) {
            if (!fits(b, cand[k], cand[k + 1], pass)) continue;
            b.x = cand[k]; b.y = cand[k + 1]; buildings.push(b); placed = true; break;
          }
        }
      }
      if (!placed) { b.x = 0; b.y = dyTop; buildings.push(b); }
    }
    const startKind = landmarkKind ? 1 : 0;
    for (let bi = startKind; bi < kinds.length; bi++) {
      const b = detailMakeBuilding(kinds[bi], col, rnd, { landmark: false, era, bg: realMode });
      let placed = false;
      for (let pass = 0; pass < 3 && !placed; pass++) {
        for (let k = 0; k < cand.length; k += 2) {
          if (!fits(b, cand[k], cand[k + 1], pass)) continue;
          b.x = cand[k]; b.y = cand[k + 1]; buildings.push(b); placed = true; break;
        }
      }
    }
    // 공간이 극히 부족한 섬 도시 등: 최소 3채 보장(중심 타일은 항상 육지). 실제 건물 모드에서는 생략.
    if (!realMode && buildings.length < 3) {
      const fb = [[0.44, 0.34], [-0.46, 0.30], [0.34, -0.52], [-0.36, -0.5], [0.55, -0.1], [-0.56, -0.08]];
      for (let k = 0; k < fb.length && buildings.length < 3; k++) {
        if (siteClass(fb[k][0], fb[k][1]) < 0) continue;
        const b = detailMakeBuilding(era === 0 ? 'hut' : (era === 6 ? 'midrise' : ERA_POOLS[era][0]), col, rnd, { landmark: false, era });
        b.x = fb[k][0]; b.y = fb[k][1];
        buildings.push(b);
      }
    }

    /* ---- 5) 클러스터 크기/라벨 여유 + 그리기 정렬(뒤 → 앞) ---- */
    let clusterR = rMax * 0.9;
    let topExt = 0.95;
    for (let k = 0; k < buildings.length; k++) {
      const b = buildings[k];
      const e = Math.hypot(b.x, b.y * 1.18) + b.w * 0.40;
      if (e > clusterR) clusterR = e;
      const top = -(b.y - b.topExt);
      if (top > topExt) topExt = top;
    }
    clusterR = clamp(clusterR, 0.7, 1.85);
    // 실제 건물이 흩어져 있으면 흙바닥 클리어링/라벨 예약 반경이 실제 건물 범위를 덮도록 확장
    if (realMode) clusterR = clamp(Math.max(clusterR, maxRealDist + 0.58), 0.85, 2.9);
    // 실제 건물 모드도 라벨 예약 반경은 2.25타일로 제한(도시 이름이 클러스터에서 너무 멀리 떠내려가지 않게)
    const labelR = clamp(Math.max(clusterR, topExt * 0.8) + 0.3, 0.84, realMode ? 2.25 : 2.08);
    buildings.sort((a, b) => (a.y + a.d * 0.5) - (b.y + b.d * 0.5));

    /* ---- 6) 길: 광장 → 주요 건물/항구/밭 ---- */
    const roads = [];
    const roadKind = era === 6 ? 1 : (era >= 4 ? 2 : 0); // 0 흙길, 1 아스팔트, 2 자갈·포석
    const roadW = era === 6 ? 0.15 : (era === 5 ? 0.13 : 0.11);
    const addRoad = (tx, ty, kind, width) => {
      const dxr0 = tx;
      const dyr0 = ty - 0.02;
      const len0 = Math.hypot(dxr0, dyr0);
      if (len0 < 0.16) return null;
      const ux = dxr0 / len0;
      const uy = dyr0 / len0;
      const sx0 = ux * plazaR * 0.94;
      const sy0 = uy * plazaR * 0.80 + 0.02;
      const dxr = tx - sx0;
      const dyr = ty - sy0;
      const len = Math.hypot(dxr, dyr);
      if (len < 0.12) return null;
      const bend = (rnd() - 0.5) * 0.34 * len;
      const mx = (sx0 + tx) * 0.5 - (dyr / len) * bend;
      const my = (sy0 + ty) * 0.5 + (dxr / len) * bend;
      let road;
      if (siteClass(mx, my) < 0) road = { pts: [sx0, sy0, tx, ty], kind, w: width };
      else road = { pts: [sx0, sy0, mx, my, tx, ty], kind, w: width };
      roads.push(road);
      return road;
    };
    const roadTargets = [];
    {
      const byAng = buildings.map((b, idx) => ({ idx, ang: Math.atan2(b.y, b.x) })).sort((a, b) => a.ang - b.ang);
      const want = Math.min(4, Math.max(2, Math.round(buildings.length / 3)));
      const step = byAng.length / Math.max(1, want);
      for (let k = 0; k < want && byAng.length; k++) {
        const t = byAng[Math.floor(k * step + step * 0.35) % byAng.length];
        if (t && !roadTargets.some((r) => r.b === buildings[t.idx])) roadTargets.push({ b: buildings[t.idx], road: null });
      }
    }
    for (let k = 0; k < roadTargets.length; k++) {
      const b = roadTargets[k].b;
      roadTargets[k].road = addRoad(b.x, b.y + b.d * 0.5 + 0.05, roadKind, roadW);
    }
    let harborRoad = null;
    if (harbor) harborRoad = addRoad(harbor.x0, harbor.y0, roadKind, roadW + 0.01);
    let fieldRoad = null;
    if (fields.length) fieldRoad = addRoad(fields[0].x, fields[0].y + fields[0].h * 0.26, 0, 0.08);

    /* ---- 7) 광장·소품(분수/천막/모닥불) ---- */
    const props = { stalls: [], fountain: null, campfire: null, park: null };
    const propFree = (px, py, r) => {
      if (siteClass(px, py) < 0) return false;
      if (realMode && nearReal(px, py, 0.72)) return false;
      for (let k = 0; k < buildings.length; k++) {
        const o = buildings[k];
        if (Math.hypot(px - o.x, py - o.y) < r + o.w * 0.42) return false;
      }
      return true;
    };
    if (!hasRealMarket && era >= 1 && count >= 6) {
      const wantStalls = count >= 10 ? 2 : 1;
      const baseAng = rnd() * TAU;
      for (let s = 0; s < 7 && props.stalls.length < wantStalls; s++) {
        const a = baseAng + s * 1.37 + (rnd() - 0.5) * 0.4;
        const px = Math.cos(a) * (plazaR + 0.27);
        const py = Math.sin(a) * (plazaR + 0.27) * 0.82 + 0.04;
        if (!propFree(px, py, 0.16)) continue;
        let ok = true;
        for (let k = 0; k < props.stalls.length; k++) if (Math.hypot(px - props.stalls[k].x, py - props.stalls[k].y) < 0.5) ok = false;
        if (!ok) continue;
        props.stalls.push({
          x: px, y: py, flip: rnd() < 0.5,
          col: rnd() < 0.65 ? colCss.main : pick(['#b5574a', '#4f7f8a', '#c29a52', '#6d8a5a']),
          col2: '#efe4cc',
        });
      }
    }
    if ((era === 2 || era === 3 || era === 4 || era === 6) && (isCap || count >= 9)) {
      for (let s = 0; s < 6; s++) {
        const a = rnd() * TAU;
        const px = Math.cos(a) * (plazaR + 0.08);
        const py = Math.sin(a) * (plazaR + 0.08) * 0.85 + 0.02;
        if (!propFree(px, py, 0.1)) continue;
        props.fountain = { x: px, y: py, r: 0.105, modern: era >= 6 };
        break;
      }
    }
    if (era === 0) {
      const a = rnd() * TAU;
      props.campfire = { x: Math.cos(a) * plazaR * 0.62, y: Math.sin(a) * plazaR * 0.55 + 0.02 };
    }
    if (era === 6 && count >= 8) {
      // 현대 도시 공원 (광장 근처 빈 자리)
      for (let s = 0; s < 6; s++) {
        const a = rnd() * TAU;
        const px = Math.cos(a) * (plazaR + 0.42);
        const py = Math.sin(a) * (plazaR + 0.42) * 0.85 + 0.04;
        if (!propFree(px, py, 0.2)) continue;
        let ok = true;
        for (let k = 0; k < props.stalls.length; k++) if (Math.hypot(px - props.stalls[k].x, py - props.stalls[k].y) < 0.46) ok = false;
        for (let k = 0; k < fields.length; k++) if (Math.hypot(px - fields[k].x, py - fields[k].y) < 0.66) ok = false;
        if (props.fountain && Math.hypot(px - props.fountain.x, py - props.fountain.y) < 0.42) ok = false;
        if (!ok) continue;
        props.park = { x: px, y: py, seed: rnd() };
        break;
      }
    }

    /* ---- 8) 성벽/목책 링 (수도: 여명기 목책, 고대~근세 성벽 / 중세 중대 도시) ---- */
    let walls = null;
    if (!realMode && ((isCap && era <= 4) || (era === 3 && count >= 7))) {
      const wRx = rMax + 0.17;
      const wRy = rMax * 0.80 + 0.15;
      const gateAng = [];
      const addGate = (a, tol) => {
        if (!Number.isFinite(a)) return;
        for (let g = 0; g < gateAng.length; g++) if (detailAngleDiff(gateAng[g], a) < tol) return;
        gateAng.push(a);
      };
      for (let k = 0; k < roads.length && gateAng.length < 3; k++) {
        const pts = roads[k].pts;
        if (roads[k].w < 0.09) continue;
        addGate(Math.atan2(-pts[1] + 0.02, -pts[0]), 0.78);
      }
      if (harbor) addGate(Math.atan2(harbor.y0 - 0.02, harbor.x0), 0.6);
      if (!gateAng.length) gateAng.push(Math.PI * 0.5);
      const wallStyle = era === 0 ? 0 : (era === 1 ? 1 : 2); // 0 목책, 1 석조, 2 중세 성벽
      const gateHalf = wallStyle === 0 ? 0.17 : 0.21;
      const NSEG = 60;
      const segs = [];
      const crenels = [];
      const posts = [];
      let prevOk = false;
      let ppx = 0;
      let ppy = 0;
      for (let k = 0; k <= NSEG; k++) {
        const a = (k / NSEG) * TAU;
        const px = Math.cos(a) * wRx;
        const py = Math.sin(a) * wRy + 0.02;
        let ok = true;
        for (let g = 0; g < gateAng.length; g++) if (detailAngleDiff(a, gateAng[g]) < gateHalf) { ok = false; break; }
        if (ok) {
          const i = idxAt(px, py);
          if (i < 0 || !land[i] || used.has(i) || (river && river[i] > 0) || nearOtherCity(px, py)) ok = false;
        }
        if (ok && prevOk) segs.push(ppx, ppy, px, py);
        if (!ok && prevOk) posts.push(ppx, ppy);
        if (ok && !prevOk && k > 0) posts.push(px, py);
        if (ok && (wallStyle === 1 || wallStyle === 2) && (k % 2 === 0)) {
          let nx = Math.cos(a) / wRx;
          let ny = Math.sin(a) / wRy;
          const nl = Math.hypot(nx, ny) || 1;
          nx /= nl; ny /= nl;
          const tx = -ny;
          const ty = nx;
          const cx0 = px + nx * 0.03;
          const cy0 = py + ny * 0.03;
          const ht = 0.036;
          const hn = 0.03;
          crenels.push(
            cx0 - tx * ht - nx * hn, cy0 - ty * ht - ny * hn,
            cx0 + tx * ht - nx * hn, cy0 + ty * ht - ny * hn,
            cx0 + tx * ht + nx * hn, cy0 + ty * ht + ny * hn,
            cx0 - tx * ht + nx * hn, cy0 - ty * ht + ny * hn,
          );
        }
        prevOk = ok;
        ppx = px;
        ppy = py;
      }
      if (segs.length >= 10) {
        const cols = [
          { dk: 'rgba(46,32,20,0.85)', base: '#80603f', lt: '#b38f62', post: '#7a5a3b', postDk: '#4d3825', roof: cssColor(col.main, '#8b6a45', 0.74), roofLt: cssColor(col.bright, '#cfa97a', 0.7) },
          { dk: 'rgb(116,100,76)', base: '#cdb992', lt: '#e9dab9', post: '#c3ae87', postDk: '#8b7757', roof: cssColor(col.main, '#b9a37e', 0.5), roofLt: cssColor(col.bright, '#e6d5b0', 0.5) },
          { dk: 'rgb(72,68,62)', base: '#a9a294', lt: '#d6cfc0', post: '#a49d8f', postDk: '#686258', roof: cssColor(col.main, '#5b6070', 0.62), roofLt: cssColor(col.bright, '#dfe0dc', 0.68) },
        ][wallStyle];
        walls = { style: wallStyle, segs, crenels, posts, cols, rx: wRx, ry: wRy };
      }
    }

    /* ---- 9) 사람: 역할·경로·의상 (결정론적, 레벨 2에서만 그림) ---- */
    const P = DETAIL_PEOPLE_PALETTES;
    const people = [];
    const civilianTop = () => {
      const r = rnd();
      if (era === 6) return r < 0.38 ? pick(P.modernCoat) : pick(P.cloth);
      if (era === 5) return r < 0.32 ? pick(P.soot) : pick(P.cloth);
      if (r < 0.3) return cssColor(col.main, '#796b5a', 0.42 + rnd() * 0.16);
      return pick(P.cloth);
    };
    const peopleCap = realMode ? 9 : 17;
    const addPerson = (role, kind, mode, extra) => {
      if (people.length >= peopleCap || !extra) return null;
      const baseH = kind === 'child' ? 0.325 : (kind === 'elder' ? 0.36 : 0.385);
      const h = baseH * (0.95 + rnd() * 0.12);
      let top = civilianTop();
      let hat = 0;
      let prop = 0;
      let dress = false;
      let cloak = 0;
      if (role === 'farmer') {
        if (era < 6) top = rnd() < 0.45 ? cssColor(col.main, '#8a7a62', 0.5) : pick(['#8a7554', '#7c6a4f', '#6f7a55', '#92795a']);
        hat = era >= 5 ? 1 : 2;
        prop = mode === 'work' ? 4 : 5;
        dress = rnd() < 0.25 && era < 5;
      } else if (role === 'guard') {
        top = cssColor(col.dark, '#5c646c', 0.3 + rnd() * 0.2);
        hat = era >= 5 ? 1 : 4;
        prop = extra.flag ? 3 : 2;
      } else if (role === 'peddler') {
        if (rnd() < 0.55) top = cssColor(col.main, '#77664f', 0.42);
        hat = era === 4 ? 6 : (era === 6 ? 0 : (era >= 3 ? 1 : 2));
        prop = 5;
        dress = rnd() < 0.3 && era < 5;
      } else if (role === 'dock') {
        top = era >= 5 ? pick(P.soot) : pick(['#6d7a86', '#7b6a55', '#5d6f7a', '#8a7a64']);
        hat = era >= 6 ? 1 : (rnd() < 0.5 ? 1 : 2);
        prop = extra.crate ? 6 : 5;
      } else if (role === 'worker') {
        top = pick(P.soot);
        hat = 1;
        prop = extra.hammer ? 9 : 6;
      } else if (role === 'citizen') {
        top = pick(P.modernCoat);
        hat = rnd() < 0.28 ? 1 : 0;
        prop = extra.bag ? 7 : 0;
        dress = rnd() < 0.36;
        cloak = rnd() < 0.25 ? 1 : 0;
      } else if (role === 'child') {
        top = rnd() < 0.5 ? cssColor(col.main, '#9a8a70', 0.45) : pick(P.cloth);
        hat = rnd() < 0.3 ? 1 : 0;
        dress = rnd() < 0.4;
      } else if (kind === 'elder') {
        if (era >= 3) hat = rnd() < 0.4 ? 1 : (rnd() < 0.5 ? 3 : 0);
        else hat = rnd() < 0.5 ? 2 : 0;
        prop = 8;
        cloak = rnd() < 0.5 ? 1 : 0;
        dress = rnd() < 0.35 && era < 5;
      } else {
        if (era >= 5) hat = rnd() < 0.42 ? 1 : 0;
        else { const hr = rnd(); hat = hr < 0.3 ? 2 : (hr < 0.62 ? 3 : (hr < 0.82 ? 1 : 0)); }
        dress = rnd() < 0.26 && era < 5;
        cloak = rnd() < 0.16 ? 1 : 0;
        if (extra.bag) prop = 7;
      }
      const p = {
        role, kind, mode, h, top, bottom: pick(P.pants), accent: rnd() < 0.7 ? colCss.bright : pick(['#d9c9a8', '#c9b28c']),
        skin: pick(P.skin), hair: pick(P.hair), hat, prop, dress: dress ? 1 : 0, cloak,
        x: 0, y: 0, face: rnd() < 0.5 ? 1 : -1,
        path: null, closed: false, total: 0, cum: null, speed: 0.24 + rnd() * 0.12, phase: rnd() * 10,
      };
      if (mode === 'stand' || mode === 'work') {
        p.x = extra.x;
        p.y = extra.y;
        if (extra.face) p.face = extra.face;
      }
      people.push(p);
      return p;
    };
    const setPath = (p, pts, closed, speed) => {
      if (!p) return null;
      const cum = [0];
      let total = 0;
      const n = pts.length / 2;
      const m = closed ? n : n - 1;
      for (let k = 0; k < m; k++) {
        const a = (k % n) * 2;
        const b2 = ((k + 1) % n) * 2;
        total += Math.hypot(pts[b2] - pts[a], pts[b2 + 1] - pts[a + 1]);
        cum.push(total);
      }
      p.path = pts;
      p.closed = !!closed;
      p.total = total;
      p.cum = cum;
      if (speed != null) p.speed = speed;
      p.phase = rnd() * total;
      return p;
    };
    const plazaLoop = (r, n, cw) => {
      const pts = [];
      for (let k = 0; k < n; k++) {
        const a = (k / n) * TAU * (cw ? 1 : -1) + 0.35;
        pts.push(Math.cos(a) * r, Math.sin(a) * r * 0.84 + 0.02);
      }
      return pts;
    };
    const walkRoutes = [];
    for (let k = 0; k < roadTargets.length; k++) if (roadTargets[k].road) walkRoutes.push(roadTargets[k].road.pts);
    if (harborRoad) walkRoutes.push(harborRoad.pts);

    // 9-1) 농부: 밭 타일에서 김매기(작업) 또는 이랑 왕복
    for (let fi = 0; fi < fields.length && fi < 4; fi++) {
      const f = fields[fi];
      const ax = Math.cos(f.rot);
      const ay = Math.sin(f.rot);
      const pxr = -ay;
      const pyr = ax;
      const rowO = (rnd() - 0.5) * f.h * 0.4;
      if (rnd() < 0.55) {
        addPerson('farmer', rnd() < 0.22 ? 'elder' : 'adult', 'work', {
          x: f.x + pxr * rowO + ax * (rnd() - 0.5) * f.w * 0.3, y: f.y + pyr * rowO + ay * (rnd() - 0.5) * f.w * 0.3,
          face: ax >= 0 ? 1 : -1,
        });
      } else {
        const p = addPerson('farmer', 'adult', 'path', {});
        if (p) {
          setPath(p, [
            f.x - ax * f.w * 0.36 + pxr * rowO, f.y - ay * f.w * 0.36 + pyr * rowO,
            f.x + ax * f.w * 0.36 + pxr * rowO, f.y + ay * f.w * 0.36 + pyr * rowO,
          ], false, 0.15 + rnd() * 0.05);
        }
      }
    }
    // 9-2) 부두 일꾼
    if (harbor) {
      const nDock = popTier >= 6 ? 2 : 1;
      for (let k = 0; k < nDock; k++) {
        const p = addPerson('dock', k === 1 ? 'elder' : 'adult', 'path', { crate: k === 0 });
        if (p) {
          const f0 = 0.14 + k * 0.22;
          setPath(p, [
            lerp(harbor.x0, harbor.x1, f0), lerp(harbor.y0, harbor.y1, f0) + 0.012,
            lerp(harbor.x0, harbor.x1, 0.9), lerp(harbor.y0, harbor.y1, 0.9) + 0.012,
          ], false, 0.15 + rnd() * 0.06);
        }
      }
    }
    // 9-3) 시장 행상 (천막 뒤)
    for (let k = 0; k < props.stalls.length; k++) {
      const st = props.stalls[k];
      addPerson('peddler', rnd() < 0.25 ? 'elder' : 'adult', 'stand', { x: st.x + (st.flip ? 0.015 : -0.015), y: st.y - 0.075, face: st.flip ? -1 : 1 });
    }
    // 9-4) 수도 경비병/깃발병
    const guardCount = isCap ? 2 : ((era >= 3 && count >= 9) ? 1 : 0);
    for (let k = 0; k < guardCount; k++) {
      const gx = (k === 0 ? -1 : 1) * (plazaR * 0.74 + 0.05);
      const gy = -plazaR * 0.78 - 0.03 + k * 0.025;
      addPerson('guard', 'adult', 'stand', { x: gx, y: gy, face: k === 0 ? 1 : -1, flag: k === 0 });
    }
    // 9-5) 아이들: 광장 주위를 작은 원으로 뛰어놀기
    const nChild = popTier >= 6 ? 2 : (popTier >= 3 ? 1 : 0);
    for (let k = 0; k < nChild; k++) {
      const p = addPerson('child', 'child', 'path', {});
      if (p) setPath(p, plazaLoop(plazaR * (0.52 + k * 0.15), 6, k % 2 === 0), true, 0.26 + rnd() * 0.1);
    }
    // 9-6) 시대별 특수 보행자 (산업 작업자 / 현대 보행자)
    if (era === 5) {
      for (let k = 0; k < 2; k++) {
        const p = addPerson('worker', 'adult', 'path', { hammer: k === 0 });
        if (!p) continue;
        if (walkRoutes.length) setPath(p, walkRoutes[k % walkRoutes.length].slice(), false, 0.18 + rnd() * 0.06);
        else setPath(p, plazaLoop(plazaR * (0.68 + 0.12 * k), 6, k % 2 === 0), true, 0.2);
      }
    } else if (era === 6) {
      for (let k = 0; k < 2; k++) {
        const p = addPerson('citizen', 'adult', 'path', { bag: rnd() < 0.7 });
        if (!p) continue;
        if (walkRoutes.length) setPath(p, walkRoutes[(k + 1) % walkRoutes.length].slice(), false, 0.24 + rnd() * 0.1);
        else setPath(p, plazaLoop(plazaR * (0.7 + 0.1 * k), 7, k % 2 === 1), true, 0.24);
      }
    }
    // 9-7) 일반 주민: 광장 한 바퀴 / 도로 왕복 / 노인은 서서 쉼
    const generalTarget = clamp(3 + Math.floor(popTier * 0.68) + (isCap ? 2 : 0) + (era >= 3 ? 1 : 0), 3, 9);
    for (let k = 0; k < generalTarget; k++) {
      const kr = rnd();
      const kindP = kr < 0.1 ? 'child' : (kr < 0.27 ? 'elder' : 'adult');
      if (kindP === 'elder' && rnd() < 0.45) {
        const a = rnd() * TAU;
        addPerson('elder', 'elder', 'stand', {
          x: Math.cos(a) * (plazaR + 0.07), y: Math.sin(a) * plazaR * 0.78 + 0.03, face: rnd() < 0.5 ? 1 : -1,
        });
        continue;
      }
      const useRoad = walkRoutes.length > 0 && (k % 2 === 1);
      const citizen = era === 6;
      const p = addPerson(citizen ? 'citizen' : 'walker', kindP === 'child' ? 'child' : kindP, 'path', { bag: citizen && rnd() < 0.55 });
      if (!p) continue;
      if (useRoad) {
        const pts = walkRoutes[(k >> 1) % walkRoutes.length].slice();
        if (rnd() < 0.5) reverseFlat(pts);
        setPath(p, pts, false, 0.18 + rnd() * 0.1);
      } else {
        setPath(p, plazaLoop(plazaR * (0.62 + rnd() * 0.24), 6 + (k % 3), k % 2 === 0), true, 0.18 + rnd() * 0.1);
      }
    }

    /* ---- 10) 연기 배출구 + 색상/광장/지면 팔레트 ---- */
    const emitters = [];
    for (let k = 0; k < buildings.length && emitters.length < 10; k++) {
      const b = buildings[k];
      if (b.stacks && b.stacks.length) {
        for (let s = 0; s < b.stacks.length && emitters.length < 10; s++) {
          const st = b.stacks[s];
          emitters.push({ x: b.x + st.x, y: b.y + st.yTop, dark: 1, rate: 0.24 + rnd() * 0.08, off: rnd(), size: 0.06 + rnd() * 0.03 });
        }
      } else if (b.chimney && b.chimX != null) {
        emitters.push({ x: b.x + b.chimX, y: b.y - b.h - b.rh * 0.72, dark: era >= 5 ? 1 : 0, rate: 0.1 + rnd() * 0.03, off: rnd(), size: 0.042 + rnd() * 0.014 });
      }
    }
    const clearStops = era === 6
      ? ['rgba(118,120,120,0.42)', 'rgba(126,128,127,0.28)', 'rgba(134,136,134,0.11)', 'rgba(134,136,134,0)']
      : (era <= 1
        ? ['rgba(152,126,88,0.46)', 'rgba(158,132,94,0.31)', 'rgba(164,138,100,0.12)', 'rgba(164,138,100,0)']
        : ['rgba(136,114,86,0.44)', 'rgba(144,122,94,0.29)', 'rgba(150,128,100,0.11)', 'rgba(150,128,100,0)']);
    const plazaStyle = era === 6 ? 3 : (era === 5 ? 2 : (era <= 1 ? 0 : 1));
    const plaza = {
      r: plazaR, x: 0, y: 0.02, style: plazaStyle,
      fill: plazaStyle === 3 ? 'rgba(148,152,155,0.78)' : (plazaStyle === 2 ? 'rgba(142,134,124,0.74)' : (plazaStyle === 0 ? 'rgba(176,148,106,0.66)' : 'rgba(180,168,146,0.76)')),
      rim: plazaStyle === 3 ? 'rgba(76,82,86,0.75)' : 'rgba(92,78,60,0.55)',
      inner: plazaStyle === 3 ? 'rgba(184,188,190,0.5)' : 'rgba(214,200,172,0.42)',
    };

    /* ---- 11) 스프라이트 캐시용 경계(도시 중심 기준 상대 타일) ---- */
    let bMinX = -(clusterR + 0.45);
    let bMaxX = clusterR + 0.45;
    let bMinY = -(clusterR * 0.82 + 0.45);
    let bMaxY = clusterR * 0.82 + 0.5;
    for (let k = 0; k < buildings.length; k++) {
      const b = buildings[k];
      if (b.x - b.w * 0.8 < bMinX) bMinX = b.x - b.w * 0.8;
      if (b.x + b.w * 0.8 > bMaxX) bMaxX = b.x + b.w * 0.8;
      if (b.y - b.topExt - 0.24 < bMinY) bMinY = b.y - b.topExt - 0.24;
      if (b.y + b.d * 0.7 + 0.14 > bMaxY) bMaxY = b.y + b.d * 0.7 + 0.14;
    }
    for (let k = 0; k < fields.length; k++) {
      const f = fields[k];
      const e = Math.hypot(f.w, f.h) * 0.5 + 0.14;
      if (f.x - e < bMinX) bMinX = f.x - e;
      if (f.x + e > bMaxX) bMaxX = f.x + e;
      if (f.y - e < bMinY) bMinY = f.y - e;
      if (f.y + e > bMaxY) bMaxY = f.y + e;
    }
    for (let k = 0; k < roads.length; k++) {
      const pts = roads[k].pts;
      for (let p = 0; p < pts.length; p += 2) {
        if (pts[p] - 0.22 < bMinX) bMinX = pts[p] - 0.22;
        if (pts[p] + 0.22 > bMaxX) bMaxX = pts[p] + 0.22;
        if (pts[p + 1] - 0.22 < bMinY) bMinY = pts[p + 1] - 0.22;
        if (pts[p + 1] + 0.22 > bMaxY) bMaxY = pts[p + 1] + 0.22;
      }
    }
    if (walls) {
      if (-walls.rx - 0.4 < bMinX) bMinX = -walls.rx - 0.4;
      if (walls.rx + 0.4 > bMaxX) bMaxX = walls.rx + 0.4;
      if (-walls.ry - 0.7 < bMinY) bMinY = -walls.ry - 0.7;
      if (walls.ry + 0.7 > bMaxY) bMaxY = walls.ry + 0.7;
    }
    if (harbor) {
      const hx0 = Math.min(harbor.x0, harbor.x1, harbor.boatX) - 0.7;
      const hx1 = Math.max(harbor.x0, harbor.x1, harbor.boatX) + 0.7;
      const hy0 = Math.min(harbor.y0, harbor.y1, harbor.boatY - 0.9) - 0.45;
      const hy1 = Math.max(harbor.y0, harbor.y1, harbor.boatY) + 0.55;
      if (hx0 < bMinX) bMinX = hx0;
      if (hx1 > bMaxX) bMaxX = hx1;
      if (hy0 < bMinY) bMinY = hy0;
      if (hy1 > bMaxY) bMaxY = hy1;
      if (harbor.light) {
        if (harbor.light.x - 0.3 < bMinX) bMinX = harbor.light.x - 0.3;
        if (harbor.light.x + 0.3 > bMaxX) bMaxX = harbor.light.x + 0.3;
        if (harbor.light.y - 0.55 < bMinY) bMinY = harbor.light.y - 0.55;
        if (harbor.light.y + 0.25 > bMaxY) bMaxY = harbor.light.y + 0.25;
      }
    }

    return {
      key, cityId: city.id, cx, cy, era, popTier, isCap, coastal: coastal || !!harbor,
      rMax, plazaR, clusterR, labelR, colCss,
      clearStops, clearGrad: null, clearGradCtx: null, plaza, fields, roads, walls, harbor, props,
      buildings, people, peoplePose: new Float32Array(people.length * 5), emitters, frame: -1,
      bounds: { x0: bMinX, y0: bMinY, x1: bMaxX, y1: bMaxY },
      sprite: null,
    };
  }

  /**
   * 도시 하나의 "정적" 부분(지면·밭·길·성벽·광장·소품·항구 구조물·건물)을 현재 배율(z×dpr)의
   * 오프스크린 캔버스에 1회 구워 둔다. 깃발·풍차 날개·분수·모닥불은 굽지 않고 기록만 해
   * 매 프레임 라이브 오버레이로 그린다. 실패 시 null(벡터 폴백).
   */
  _bakeCitySprite(ctx, layout, z) {
    if (typeof document === 'undefined') return null;
    const b = layout.bounds;
    const scale = z * this.dpr;
    const w = Math.ceil((b.x1 - b.x0) * scale);
    const h = Math.ceil((b.y1 - b.y0) * scale);
    if (!(w > 0 && h > 0) || w > 2048 || h > 2048 || w * h > 3600000) return null;
    const canvas = this._createCanvas(w, h);
    if (!canvas) return null;
    const sctx = canvas.getContext('2d');
    if (!sctx) return null;
    sctx.setTransform(scale, 0, 0, scale, -b.x0 * scale, -b.y0 * scale);
    sctx.globalAlpha = 1;
    sctx.globalCompositeOperation = 'source-over';
    sctx.imageSmoothingEnabled = true;
    sctx.lineJoin = 'round';
    sctx.lineCap = 'round';
    const bake = { flags: [], sails: [], fire: [], fountain: [], tx: 0, ty: 0, minX: b.x0, minY: b.y0 };
    _detailBake = bake;
    try {
      // 광역 스프라이트는 간략 LOD(far=true)로 굽는다 → 같은 배율의 벡터 폴백과 외형이 일치하고 굽기 비용도 낮다
      this._drawCityDetail(sctx, layout, 0, true, 0, 1, 0, false);
    } catch (e) {
      _detailBake = null;
      return null;
    }
    _detailBake = null;
    const sprite = {
      canvas, zoom: z, dpr: this.dpr, scale,
      ax: -b.x0 * scale, ay: -b.y0 * scale, w, h,
      flags: bake.flags, sails: bake.sails, fire: bake.fire, fountain: bake.fountain,
    };
    layout.sprite = sprite;
    // 메모리 예산: 화면 밖 스프라이트부터 정리 (현재 프레임에 그린 도시는 유지)
    let totalPx = w * h;
    for (const v of this._detailCityCache.values()) {
      if (v === layout || !v.sprite) continue;
      totalPx += v.sprite.w * v.sprite.h;
    }
    if (totalPx > DETAIL_SPRITE_PIXEL_BUDGET) {
      for (const v of this._detailCityCache.values()) {
        if (v === layout || !v.sprite) continue;
        if (v.frame !== this._detailFrameId) v.sprite = null;
      }
    }
    return sprite;
  }

  /** 스프라이트 위에 매 프레임 그리는 동적 요소(깃발·풍차 날개·분수·모닥불·배·연기·사람). 그린 사람 수 반환. */
  _drawCityDynamic(ctx, layout, spr, animT, animate, pFade, peopleLeft, baseA, far) {
    // 깃발 (도시 로컬 타일 좌표)
    for (let k = 0; k < spr.flags.length; k++) {
      const f = spr.flags[k];
      drawFlag(ctx, f.x, f.y, f.poleH, f.size, f.colA, f.colB, animT, animate, f.phase);
    }
    for (let k = 0; k < spr.sails.length; k++) {
      const s = spr.sails[k];
      drawDetailWindmillSails(ctx, s.x, s.y, s.variant, s.beam, s.hub, s.hubDk, animT, animate);
    }
    for (let k = 0; k < spr.fountain.length; k++) drawDetailFountain(ctx, spr.fountain[k], animT, animate && pFade > 0, false);
    for (let k = 0; k < spr.fire.length; k++) drawDetailCampfire(ctx, spr.fire[k], animT, animate && pFade > 0, false);
    // 배: 레벨 1은 정지 자세, 레벨 2는 흔들림 + 뱃사공 + 증기
    const showPeople = pFade > 0 && peopleLeft > 0;
    if (layout.harbor) drawDetailHarborLive(ctx, layout.harbor, layout, animT, animate && pFade > 0, !far, showPeople);
    let drawn = 0;
    if (pFade > 0) {
      ctx.globalAlpha = pFade;
      if (layout.emitters.length) drawDetailSmoke(ctx, layout.emitters, animT, animate);
      if (peopleLeft > 0) {
        drawn = this._drawPeopleGroup(ctx, layout, animT, animate, far, peopleLeft);
        if (showPeople && layout.harbor && drawn < peopleLeft) drawn++; // 뱃사공
      }
      ctx.globalAlpha = baseA;
    }
    return drawn;
  }

  /** 도시 주민 일괄 드로잉: 위치/위상을 한 번 계산해 그림자를 한 path로 깔고 피규어를 그린다. */
  _drawPeopleGroup(ctx, layout, animT, animate, far, maxCount) {
    const ps = layout.people;
    const n = Math.min(ps.length, maxCount);
    if (n <= 0) return 0;
    const pose = layout.peoplePose;
    const pos = _PPOS;
    const staticMode = !animate;
    // 1) 위치/위상 계산 (레이아웃 캐시의 Float32Array 재사용 — 프레임 할당 없음)
    for (let k = 0; k < n; k++) {
      const p = ps[k];
      const o = k * 5;
      if (p.mode === 'work') {
        pose[o] = p.x; pose[o + 1] = p.y; pose[o + 2] = p.face || 1; pose[o + 3] = 0; pose[o + 4] = 0;
      } else {
        detailPersonPosition(p, animT, staticMode, pos);
        pose[o] = pos.x; pose[o + 1] = pos.y; pose[o + 2] = pos.face; pose[o + 3] = pos.walk; pose[o + 4] = pos.moving ? 1 : 0;
      }
    }
    // 2) 접지 그림자 일괄(한 번의 fill)
    ctx.fillStyle = 'rgba(6,10,12,0.30)';
    ctx.beginPath();
    for (let k = 0; k < n; k++) {
      const h = ps[k].h;
      const px = pose[k * 5];
      const py = pose[k * 5 + 1];
      ctx.moveTo(px + 0.012 + h * 0.21, py + 0.012);
      ctx.ellipse(px + 0.012, py + 0.012, h * 0.21, h * 0.085, 0, 0, TAU);
    }
    ctx.fill();
    // 3) 피규어 본체 (그림자 생략)
    for (let k = 0; k < n; k++) {
      const o = k * 5;
      drawDetailFigure(ctx, ps[k], pose[o], pose[o + 1], pose[o + 2], pose[o + 4] !== 0, pose[o + 3], animT, staticMode, 1, false, far);
    }
    return n;
  }

  /**
   * 고배율 정착지 레이어: 화면 안 도시만 골라 캐시 레이아웃으로 그림. 레벨 0이면 즉시 반환.
   *  - 배율 < DETAIL_SPRITE_MAX_PX 이고 줌이 고정되면: 도시별 정적 스프라이트 1:1 블릿 + 동적 오버레이 (광역 뷰 60fps)
   *  - 줌 애니메이션 중/스프라이트 미생성/고배율: 벡터 드로잉(원거리는 간략 LOD, 근거리는 풀 디테일)
   */
  _drawSettlementDetail(ctx) {
    const info = this._detailInfo;
    info.buildings = 0;
    info.people = 0;
    const bFade = this._detailBuildFade;
    if (!(bFade > 0) || !this.terrainReady() || !this.sim) return;
    const cities = Array.isArray(this.sim.cities) ? this.sim.cities : null;
    if (!cities || !cities.length) return;
    // 실제 건물 인덱스(도시별 목록/시그니처) 동기화 — 버전 변경 시에만 재구성
    this._syncBuildingIndex();
    const z = this.cam.zoom;
    const pFade = this._detailPeopleFade;
    const view = this._viewBounds(3.2);
    const frameId = ++this._detailFrameId;
    const animate = !this.reducedMotion;
    const animT = animate ? this.time : 0;
    const far = z < DETAIL_LOD_PX;
    const farPeople = z < DETAIL_PEOPLE_FULL_PX;
    const camX = this.cam.x;
    const camY = this.cam.y;
    const ox = this.viewW * 0.5;
    const oy = this.viewH * 0.5;
    const dpr = this.dpr;
    const spriteAllowed = z < DETAIL_SPRITE_MAX_PX && this._detailZoomStableFrames >= DETAIL_SPRITE_STABLE_FRAMES;
    let bakesLeft = spriteAllowed ? DETAIL_BAKE_PER_FRAME : 0;
    let nB = 0;
    let nP = 0;
    for (let i = 0; i < cities.length; i++) {
      const city = cities[i];
      if (!city || city.alive === false || !Number.isFinite(city.x) || !Number.isFinite(city.y)) continue;
      const ax = city.x + TILE_CENTER;
      const ay = city.y + TILE_CENTER;
      if (ax < view.x0 - 1.0 || ax > view.x1 + 1.0 || ay < view.y0 - 1.0 || ay > view.y1 + 1.0) continue;
      const layout = this._getCityDetail(city);
      if (!layout) continue;
      const ext = layout.rMax + 1.9;
      if (ax + ext < view.x0 || ax - ext > view.x1 || ay + ext < view.y0 || ay - ext > view.y1) continue;
      layout.frame = frameId;
      const sx = (ax - camX) * z + ox;
      const sy = (ay - camY) * z + oy;
      const peopleLeft = pFade > 0 ? Math.max(0, DETAIL_MAX_PEOPLE - nP) : 0;
      let spr = spriteAllowed ? layout.sprite : null;
      if (spriteAllowed && !spr && bakesLeft > 0) {
        bakesLeft--;
        spr = this._bakeCitySprite(ctx, layout, z);
      }
      if (spr) {
        // 정적 스프라이트: 디바이스 픽셀 1:1 블릿 (imageSmoothing off → 선명·초고속)
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = bFade;
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(spr.canvas, Math.round(sx * dpr - spr.ax), Math.round(sy * dpr - spr.ay));
        // 동적 오버레이: 도시 로컬 타일 좌표계(dpr*z)로 직접 전환
        ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * sx, dpr * sy);
        ctx.globalAlpha = bFade;
        ctx.imageSmoothingEnabled = true;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        const drawnP = this._drawCityDynamic(ctx, layout, spr, animT, animate, pFade, peopleLeft, bFade, true);
        ctx.restore();
        nB += layout.buildings.length;
        nP += drawnP;
        continue;
      }
      // 벡터 폴백: 도시 로컬 타일 좌표계
      ctx.save();
      ctx.globalAlpha = bFade;
      ctx.translate(sx, sy);
      ctx.scale(z, z);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      const drawnP = this._drawCityDetail(ctx, layout, animT, far, pFade, bFade, peopleLeft, animate, farPeople);
      ctx.restore();
      nB += layout.buildings.length;
      nP += drawnP;
    }
    // 실제 sim.buildings: 배경 마을 위에 실제 위치·상태대로 그림 (건설/활성/손상/폐허)
    const nReal = this._drawRealBuildings(ctx, frameId, bFade, far, animate, animT, view);
    info.realBuildings = nReal;
    info.buildings = nB + nReal;
    info.people = nP;
  }

  /** 도시 하나를 도시-로컬 타일 좌표계(ctx는 translate+scale(z) 완료)로 그림. 그린 사람 수 반환. */
  _drawCityDetail(ctx, layout, animT, far, pFade, baseA, peopleLeft, animate, peopleFar) {
    const fine = !far;
    const pFar = peopleFar == null ? far : peopleFar;
    // 1) 맨 흙바닥(클리어링): 가장자리가 사라지는 방사형 그라데이션(컨텍스트별 1회 생성 후 재사용)
    if (!layout.clearGrad || layout.clearGradCtx !== ctx) {
      const st = layout.clearStops;
      const g = ctx.createRadialGradient(0, 0, 0.06, 0, 0, 1);
      g.addColorStop(0, st[0]);
      g.addColorStop(0.52, st[1]);
      g.addColorStop(0.82, st[2]);
      g.addColorStop(1, st[3]);
      layout.clearGrad = g;
      layout.clearGradCtx = ctx;
    }
    const crx = layout.clusterR + 0.36;
    const cry = layout.clusterR * 0.82 + 0.28;
    ctx.translate(0, 0.06);
    ctx.scale(crx, cry);
    ctx.fillStyle = layout.clearGrad;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, TAU);
    ctx.fill();
    ctx.scale(1 / crx, 1 / cry);
    ctx.translate(0, -0.06);
    // 2) 밭
    if (layout.fields.length) {
      ctx.globalAlpha = baseA * 0.94;
      drawDetailFields(ctx, layout.fields, fine);
      ctx.globalAlpha = baseA;
    }
    // 3) 길
    if (layout.roads.length) drawDetailRoads(ctx, layout.roads, fine);
    // 4) 성벽/목책
    if (layout.walls) drawDetailWalls(ctx, layout.walls, far);
    // 5) 광장
    drawDetailPlaza(ctx, layout.plaza);
    // 6) 항구(부두·배·등대·크레인) — 배 흔들림/뱃사공은 레벨 2
    const showPeople = pFade > 0 && peopleLeft > 0;
    if (layout.harbor) drawDetailHarbor(ctx, layout.harbor, layout, animT, animate && pFade > 0, fine, showPeople);
    // 7) 소품 (원거리 LOD에서는 간략 드로잉)
    if (layout.props.fountain) drawDetailFountain(ctx, layout.props.fountain, animT, animate && pFade > 0, far);
    for (let k = 0; k < layout.props.stalls.length; k++) drawDetailStall(ctx, layout.props.stalls[k], far);
    if (layout.props.campfire) drawDetailCampfire(ctx, layout.props.campfire, animT, animate && pFade > 0, far);
    if (layout.props.park) drawDetailPark(ctx, layout.props.park);
    // 8) 건물 (뒤 → 앞): 원거리 LOD에서는 그림자를 한 번에 깔아 드로우 콜을 줄인다
    const bs = layout.buildings;
    if (far) {
      drawDetailShadows(ctx, bs);
      for (let k = 0; k < bs.length; k++) drawDetailBuildingFar(ctx, bs[k], animT, animate);
    } else {
      for (let k = 0; k < bs.length; k++) drawDetailBuilding(ctx, bs[k], animT, animate, true);
    }
    // 9) 연기·증기 + 10) 사람 (레벨 2)
    let drawn = 0;
    if (pFade > 0) {
      ctx.globalAlpha = pFade;
      if (layout.emitters.length) drawDetailSmoke(ctx, layout.emitters, animT, animate);
      if (peopleLeft > 0) {
        drawn = this._drawPeopleGroup(ctx, layout, animT, animate, pFar, peopleLeft);
        if (showPeople && layout.harbor && drawn < peopleLeft) drawn++; // 뱃사공(배와 함께 그림)
      }
    }
    return drawn;
  }

  /* ============================================================================
   * 8.1 실제 세계 엔티티 (Dev-R4): 건물·도로·코호트·군단·전투
   *  - sim.buildings/roads/cohorts/armies/battles를 방어적으로 읽어 시각화한다.
   *  - 코호트/군단 위치는 틱 사이를 지수 보간(먼 거리 점프는 스냅)하고,
   *    정지 중에도 걷기/작전/불꽃/연기 애니메이션은 시간 기반으로 유지한다.
   *  - 매 프레임 클릭 가능 엔티티를 계산해 onTileClick/onTileHover의 info.entity로 전달한다.
   * ========================================================================== */

  _simList(name) {
    const sim = this.sim;
    if (!sim) return EMPTY_SIM_LIST;
    const arr = sim[name];
    return Array.isArray(arr) ? arr : EMPTY_SIM_LIST;
  }

  _resetEntityState() {
    this.selectedEntity = null;
    this._hoverEntity = null;
    this._entFrame = 0;
    if (this._entMotion) this._entMotion.clear();
    if (this._bldAnim) this._bldAnim.clear();
    if (this._bldByCity) this._bldByCity.clear();
    if (this._bldSigByCity) this._bldSigByCity.clear();
    this._bldIndexVersion = null;
    this._bldIndexRef = null;
    if (this._realSpecs) this._realSpecs.clear();
    if (this._cohortFigCache) this._cohortFigCache.clear();
    if (this._armyFigCache) this._armyFigCache.clear();
    if (this._realDrawList) this._realDrawList.length = 0;
    if (this._cohortDrawBuf) this._cohortDrawBuf.length = 0;
    if (this._armyDrawBuf) this._armyDrawBuf.length = 0;
    if (this._chipPlaced) this._chipPlaced.length = 0;
    if (this._battleByCity) this._battleByCity.clear();
    this._visibleEntities = [];
  }

  _isSelected(kind, id) {
    const s = this.selectedEntity;
    return !!(s && s.kind === kind && s.id === id);
  }

  _isHovered(kind, id) {
    const h = this._hoverEntity;
    return !!(h && h.kind === kind && h.id === id);
  }

  /** sim.buildings를 도시별로 인덱싱(시뮬레이션 버전 변경 시에만 재구성). */
  _syncBuildingIndex(force = false) {
    const sim = this.sim;
    const list = this._simList('buildings');
    const ver = sim ? (sim.version != null ? sim.version : null) : null;
    if (!force && this._bldIndexRef === list && this._bldIndexVersion === ver) return;
    this._bldIndexRef = list;
    this._bldIndexVersion = ver;
    const byCity = this._bldByCity;
    const sig = this._bldSigByCity;
    byCity.clear();
    sig.clear();
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
      const cid = b.cityId != null ? b.cityId : -1;
      let arr = byCity.get(cid);
      if (!arr) { arr = []; byCity.set(cid, arr); }
      arr.push(b);
      // 레이아웃 키용 시그니처: 건물 집합/타입/위치만(상태·진행률 변화로는 배경 레이아웃을 다시 만들지 않는다)
      const tx = b.tx != null ? b.tx : Math.floor(b.x);
      const ty = b.ty != null ? b.ty : Math.floor(b.y);
      sig.set(cid, (sig.get(cid) || '') + `${b.id}:${b.type}:${tx},${ty};`);
    }
  }

  /** 매 프레임: 건물 진행률/상태 전환, 코호트·군단 위치 보간 상태 갱신. */
  _updateEntities(step) {
    const f = (this._entFrame = (this._entFrame + 1) | 0);
    const sim = this.sim;
    if (!sim) return;
    const dt = this.reducedMotion ? 0 : step;

    // 1) 건물: 인덱스 + 진행률 보간 + 상태 전환 이펙트
    const buildings = this._simList('buildings');
    if (buildings.length) {
      this._syncBuildingIndex();
      const anims = this._bldAnim;
      const view = this._viewBounds(3.5);
      for (let i = 0; i < buildings.length; i++) {
        const b = buildings[i];
        if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
        const status = b.status || 'active';
        const target = status === 'building' ? clamp(num(b.progress, 0), 0, 1) : 1;
        let an = anims.get(b.id);
        if (!an) {
          an = { p: target, target, status, frame: f, stale: 0 };
          anims.set(b.id, an);
          continue;
        }
        if (an.status !== status) {
          // 공사 완료/피해 전환: 화면 근처면 먼지·빛무리 한 번
          if (this._detailBuildFade > 0 && f > 2 && b.x > view.x0 && b.x < view.x1 && b.y > view.y0 && b.y < view.y1) {
            const col = this._civColor(b.civId);
            if (an.status === 'building' && status === 'active') {
              this._addRing({ x: b.x, y: b.y - 0.1, r0: 0.15, r1: 1.15, dur: 0.85, color: [col.bright.r, col.bright.g, col.bright.b], alpha: 0.55, width: 0.08 });
              this._spawnMotes(b.x, b.y - 0.15, 6, ['#f2e2bc', '#fff3d4', '#d9c090'], 0.42, [-0.5, 0.5], [-1.3, -0.3], [0.07, 0.14], [0.45, 0.85], { gravity: 0.6, drag: 0.8 });
            } else if (status === 'damaged' || status === 'ruined') {
              this._spawnMotes(b.x, b.y - 0.1, 6, ['#b8ab9a', '#8e8275', '#d8805c'], 0.38, [-0.6, 0.6], [-1.0, -0.1], [0.08, 0.16], [0.4, 0.8], { gravity: 0.8, drag: 0.9 });
            }
          }
          an.status = status;
        }
        an.target = target;
        an.frame = f;
        const d = target - an.p;
        if (Math.abs(d) < 0.004) an.p = target;
        else if (dt > 0) an.p += d * (1 - Math.exp(-2.6 * dt));
        else an.p = target;
      }
      // 삭제된 건물의 애니메이션 상태 정리
      if ((f & 127) === 0 && anims.size > 0) {
        for (const [id, an] of anims) {
          if (an.frame === f) { an.stale = 0; continue; }
          an.stale++;
          if (an.stale > 30) anims.delete(id);
        }
      }
    }

    // 2) 코호트·군단 위치 보간
    const cohorts = this._simList('cohorts');
    for (let i = 0; i < cohorts.length; i++) {
      const c = cohorts[i];
      if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
      this._moveEntity(`c:${c.id}`, c.x, c.y, dt, 4.2, 19);
    }
    const armies = this._simList('armies');
    for (let i = 0; i < armies.length; i++) {
      const a = armies[i];
      if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
      this._moveEntity(`a:${a.id}`, a.x, a.y, dt, 6.5, 13);
    }

    // 3) 사라진 엔티티 보간 상태 정리
    if ((f & 127) === 0 && this._entMotion.size > 0) {
      for (const [key, m] of this._entMotion) {
        if (m.frame === f) { m.stale = 0; continue; }
        m.stale = (m.stale || 0) + 1;
        if (m.stale > 24) this._entMotion.delete(key);
      }
    }
  }

  /** 지수 보간 이동: 새 틱 목표로 부드럽게 접근, 먼 거리/저모션은 즉시 스냅. */
  _moveEntity(key, tx, ty, dt, snapDist, rate) {
    let m = this._entMotion.get(key);
    if (!m) {
      const h = hash2(Math.round(tx * 37), Math.round(ty * 53), 7);
      m = { x: tx, y: ty, tx, ty, dx: 0, dy: 0, moving: false, walk: h * 6, face: 1, frame: this._entFrame, stale: 0 };
      this._entMotion.set(key, m);
      return m;
    }
    m.frame = this._entFrame;
    if (m.tx !== tx || m.ty !== ty) {
      const jx = tx - m.x;
      const jy = ty - m.y;
      const jump = Math.hypot(jx, jy);
      if (this.reducedMotion || jump > snapDist) {
        // 먼 거리 순간이동/저모션: 스냅(걷기 위상은 진행시켜 정지 자세가 튀지 않게)
        m.walk += Math.min(jump, 3) * 6;
        m.x = tx; m.y = ty;
      }
      if (Math.abs(jx) > 0.004) m.face = jx > 0 ? 1 : -1;
      m.tx = tx; m.ty = ty;
    }
    const rdx = m.tx - m.x;
    const rdy = m.ty - m.y;
    const rem = Math.hypot(rdx, rdy);
    if (rem > 0.0025) {
      if (dt > 0) {
        const k = 1 - Math.exp(-rate * dt);
        let nx = m.x + rdx * k;
        let ny = m.y + rdy * k;
        if (Math.hypot(m.tx - nx, m.ty - ny) < 0.004) { nx = m.tx; ny = m.ty; }
        const sd = Math.hypot(nx - m.x, ny - m.y);
        if (sd > 0.00025) {
          m.walk += sd * 9.5;
          if (Math.abs(rdx) > 0.003) m.face = rdx > 0 ? 1 : -1;
          m.dx = rdx; m.dy = rdy;
        }
        m.x = nx; m.y = ny;
        m.moving = sd > 0.0006 || Math.hypot(m.tx - m.x, m.ty - m.y) > 0.02;
      } else {
        m.moving = !this.reducedMotion && Math.hypot(m.tx - m.x, m.ty - m.y) > 0.02;
      }
    } else {
      m.moving = false;
    }
    return m;
  }

  _bldProgress(b) {
    if ((b.status || 'active') !== 'building') return 1;
    const an = this._bldAnim.get(b.id);
    return an ? an.p : clamp(num(b.progress, 0), 0, 1);
  }

  _battleWorld(bt) {
    if (!bt) return null;
    if (Number.isFinite(bt.x) && Number.isFinite(bt.y)) return { x: bt.x, y: bt.y };
    const c = bt.cityId != null ? this._getCity(bt.cityId) : null;
    if (c && Number.isFinite(c.x) && Number.isFinite(c.y)) return { x: c.x + TILE_CENTER, y: c.y + TILE_CENTER };
    return null;
  }

  /** 작업 중인 인부 코호트가 배정된 '공사 중' 건물/도로를 반환한다. 없으면 null. */
  _workingBuilderSite(c) {
    const sim = this.sim;
    if (!sim || !c || c.kind !== 'builder' || c.state !== 'working') return null;
    if (c.targetBuildingId !== null && c.targetBuildingId !== undefined) {
      let b = null;
      if (typeof sim.getBuilding === 'function') {
        try { b = sim.getBuilding(c.targetBuildingId); } catch (e) { b = null; }
      }
      if (!b) {
        const list = this._simList('buildings');
        for (let i = 0; i < list.length; i++) {
          if (list[i] && list[i].id === c.targetBuildingId) { b = list[i]; break; }
        }
      }
      if (!b || (b.status || 'active') !== 'building') return null;
      if (b.civId != null && c.civId != null && b.civId !== c.civId) return null;
      return { kind: 'building', id: b.id, entity: b };
    }
    if (c.targetRoadId !== null && c.targetRoadId !== undefined) {
      let r = null;
      if (typeof sim.getRoad === 'function') {
        try { r = sim.getRoad(c.targetRoadId); } catch (e) { r = null; }
      }
      if (!r) {
        const list = this._simList('roads');
        for (let i = 0; i < list.length; i++) {
          if (list[i] && list[i].id === c.targetRoadId) { r = list[i]; break; }
        }
      }
      if (!r || (r.status || 'active') !== 'building') return null;
      if (r.civId != null && c.civId != null && r.civId !== c.civId) return null;
      return { kind: 'road', id: r.id, entity: r };
    }
    return null;
  }

  /** 현재 카메라/뷰 기준 클릭 가능 엔티티 목록을 계산(this._visibleEntities 재사용). */
  _computeVisibleEntities() {
    const out = this._visibleEntities;
    out.length = 0;
    const sim = this.sim;
    if (!sim || !this.W || !this.terrainReady() || !(this.viewW > 0.5 && this.viewH > 0.5)) return out;
    const z = this.cam.zoom;
    const rel = this.fitZoom > 0 ? z / this.fitZoom : 1;
    const detail = this._detailBuildFade > 0.08;
    const vw = this.viewW;
    const vh = this.viewH;
    const inView = (sx, sy, pad) => sx >= -pad && sx <= vw + pad && sy >= -pad && sy <= vh + pad;

    // --- 1) 군단 (모든 줌 레벨) ---
    const armies = this._simList('armies');
    for (let i = 0; i < armies.length; i++) {
      const a = armies[i];
      if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
      const m = this._entMotion.get(`a:${a.id}`);
      const px = m ? m.x : a.x;
      const py = m ? m.y : a.y;
      const s = this._worldToScreen(px, py);
      const anchor = this._armyAnchor(a, s, z, detail);
      const pill = this._armyPill(a, z, detail, rel);
      let coreR;
      let pillBox;
      if (detail) {
        // 상세: 무리 핵(원) + 위쪽 라벨 칩(사각형)의 합집합이 히트 영역
        coreR = Math.max(16, Math.min(46, z * 0.48));
        const topY = anchor.sy - (z * 0.96 + 8);
        pillBox = { x: anchor.sx - pill.w * 0.5 - 2, y: topY - pill.h - 2, w: pill.w + 4, h: pill.h + 4 };
      } else {
        // 개요: 병력 수 필 전체가 하나의 캡슐 마커
        coreR = Math.max(ARMY_MIN_HIT, pill.w * 0.5 + 2);
        pillBox = { x: anchor.sx - pill.w * 0.5 - 1, y: anchor.sy - pill.h * 0.5 - 1, w: pill.w + 2, h: pill.h + 2 };
      }
      let visible = inView(anchor.sx, anchor.sy, coreR + 4);
      if (!visible && pillBox) visible = pillBox.x + pillBox.w > 0 && pillBox.x < vw && pillBox.y + pillBox.h > 0 && pillBox.y < vh;
      if (!visible) continue;
      out.push({
        kind: 'army', id: a.id, x: a.x, y: a.y,
        screenX: anchor.sx, screenY: anchor.sy, radius: coreR,
        _army: 1, _coreR: coreR, _pillBox: pillBox,
      });
    }

    if (detail) {
      // --- 2) 코호트 (레벨 1+) ---
      const cohorts = this._simList('cohorts');
      for (let i = 0; i < cohorts.length; i++) {
        const c = cohorts[i];
        if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
        const m = this._entMotion.get(`c:${c.id}`);
        const px = m ? m.x : c.x;
        const py = m ? m.y : c.y;
        const s = this._worldToScreen(px, py);
        const rad = Math.max(COHORT_MIN_HIT, Math.min(22, z * 0.3));
        let sx = s.x;
        let sy = s.y;
        let ax = c.x;
        let ay = c.y;
        let siteKind = null;
        let siteId = null;
        // 작업 중 인부가 자기 공사 현장(건물/도로) 중심을 가리지 않도록 히트 기준점을
        // 실제 작업 피규어 위치(그리기 siteShift: -0.12, +0.34) 쪽으로 옮기되,
        // 현장 히트 영역 바깥에 두어 현장·인부 모두 자기 중심 클릭이 성립하게 한다.
        const site = (c.kind === 'builder' && c.state === 'working') ? this._workingBuilderSite(c) : null;
        if (site) {
          siteKind = site.kind;
          siteId = site.id;
          const DX = -0.12;
          const DY = 0.34;
          if (site.kind === 'building' && Number.isFinite(site.entity.x) && Number.isFinite(site.entity.y)) {
            const sb = this._worldToScreen(site.entity.x, site.entity.y);
            const vis = this._getRealVisual(site.entity);
            const f = vis && vis.foot ? vis.foot : null;
            const footBottom = sb.y + (f ? f.y1 : 0.3) * z + 4;
            sx = sb.x + DX * z;
            sy = Math.max(sb.y + DY * z, footBottom + 1);
            ax = site.entity.x + DX;
            ay = site.entity.y + (sy - sb.y) / z;
          } else if (site.kind === 'road'
            && Number.isFinite(site.entity.ax) && Number.isFinite(site.entity.ay)
            && Number.isFinite(site.entity.bx) && Number.isFinite(site.entity.by)) {
            const mx = (site.entity.ax + site.entity.bx) * 0.5;
            const my = (site.entity.ay + site.entity.by) * 0.5;
            const sm = this._worldToScreen(mx, my);
            const len = Math.hypot(DX, DY) || 1;
            const ux = DX / len;
            const uy = DY / len;
            const off = Math.max(len * z, ROAD_HIT_R + 2);
            sx = sm.x + ux * off;
            sy = sm.y + uy * off;
            ax = mx + ux * (off / z);
            ay = my + uy * (off / z);
          }
        }
        if (!inView(sx, sy, rad + 6)) continue;
        const ent = { kind: 'cohort', id: c.id, x: ax, y: ay, screenX: sx, screenY: sy, radius: rad };
        if (siteKind) {
          ent._siteKind = siteKind;
          ent._siteId = siteId;
        }
        out.push(ent);
      }
      // --- 3) 건물 (레벨 1+): 드로잉 박스 + 4px ---
      const buildings = this._simList('buildings');
      for (let i = 0; i < buildings.length; i++) {
        const b = buildings[i];
        if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
        const s = this._worldToScreen(b.x, b.y);
        const vis = this._getRealVisual(b);
        if (!vis) continue;
        const f = vis.foot;
        const x0 = s.x + f.x0 * z - 4;
        const y0 = s.y + f.y0 * z - 4;
        const x1 = s.x + f.x1 * z + 4;
        const y1 = s.y + f.y1 * z + 4;
        if (x1 < 0 || y1 < 0 || x0 > vw || y0 > vh) continue;
        out.push({
          kind: 'building', id: b.id, x: b.x, y: b.y,
          screenX: (x0 + x1) * 0.5, screenY: (y0 + y1) * 0.5,
          radius: Math.max(10, Math.min(64, Math.hypot(x1 - x0, y1 - y0) * 0.5)),
          _box: 1, _x0: x0, _y0: y0, _x1: x1, _y1: y1,
        });
      }
      // --- 4) 도로 (레벨 1+, 중간점 14px) ---
      const roads = this._simList('roads');
      for (let i = 0; i < roads.length; i++) {
        const r = roads[i];
        if (!r || !Number.isFinite(r.ax) || !Number.isFinite(r.ay) || !Number.isFinite(r.bx) || !Number.isFinite(r.by)) continue;
        const mx = (r.ax + r.bx) * 0.5;
        const my = (r.ay + r.by) * 0.5;
        const s = this._worldToScreen(mx, my);
        const a = this._worldToScreen(r.ax, r.ay);
        const b2 = this._worldToScreen(r.bx, r.by);
        if (!segIntersectsView(a.x, a.y, b2.x, b2.y, vw, vh, 16)) continue;
        if (!inView(s.x, s.y, ROAD_HIT_R)) continue;
        out.push({ kind: 'road', id: r.id, x: mx, y: my, screenX: s.x, screenY: s.y, radius: ROAD_HIT_R });
      }
      // --- 5) 전투 (레벨 1+, 교전 지점) ---
      const battles = this._simList('battles');
      for (let i = 0; i < battles.length; i++) {
        const bt = battles[i];
        if (!bt) continue;
        const pos = this._battleWorld(bt);
        if (!pos) continue;
        const s = this._worldToScreen(pos.x, pos.y);
        const rad = Math.max(12, Math.min(26, z * 0.45));
        if (!inView(s.x, s.y, rad)) continue;
        out.push({ kind: 'battle', id: bt.id, x: pos.x, y: pos.y, screenX: s.x, screenY: s.y, radius: rad });
      }
    }
    // 공사 현장에 배정된 작업 중 인부 코호트는 자기 현장 바로 뒤로 옮긴다.
    // (현장 중심 클릭은 현장이 우선, 이동 중 인부·상인·반란 민병대의 기존 우선순위는 유지)
    let hasWorkingBuilder = false;
    for (let i = 0; i < out.length; i++) { if (out[i]._siteKind) { hasWorkingBuilder = true; break; } }
    if (hasWorkingBuilder) {
      for (let i = 0; i < out.length; i++) {
        const e = out[i];
        if (!e._siteKind) continue;
        for (let k = 0; k < out.length; k++) {
          const s = out[k];
          if (s !== e && s.kind === e._siteKind && s.id === e._siteId) { e._followSite = k; break; }
        }
      }
      let moved = false;
      for (let i = 0; i < out.length; i++) { if (out[i]._followSite != null) { moved = true; break; } }
      if (moved) {
        const ordered = [];
        for (let i = 0; i < out.length; i++) {
          const e = out[i];
          if (e._followSite != null) continue;
          ordered.push(e);
          for (let j = 0; j < out.length; j++) {
            const w = out[j];
            if (w._followSite === i) ordered.push(w);
          }
        }
        out.length = 0;
        for (let i = 0; i < ordered.length; i++) out.push(ordered[i]);
      }
    }
    // 상위 우선순위 엔티티에 중심이 가려진 항목은 제외한다.
    // → getVisibleEntities()의 각 항목 (screenX, screenY)를 클릭하면 반드시 그 엔티티가 선택된다.
    if (out.length > 1) {
      const hitsAt = (p, sx, sy) => {
        if (p._army) {
          const dx = sx - p.screenX;
          const dy = sy - p.screenY;
          if (dx * dx + dy * dy <= p._coreR * p._coreR) return true;
          const b = p._pillBox;
          return !!(b && sx >= b.x && sx <= b.x + b.w && sy >= b.y && sy <= b.y + b.h);
        }
        if (p._box) return sx >= p._x0 && sx <= p._x1 && sy >= p._y0 && sy <= p._y1;
        const dx = sx - p.screenX;
        const dy = sy - p.screenY;
        return dx * dx + dy * dy <= p.radius * p.radius;
      };
      let w = 0;
      for (let i = 0; i < out.length; i++) {
        const e = out[i];
        let hidden = false;
        for (let k = 0; k < w; k++) {
          if (hitsAt(out[k], e.screenX, e.screenY)) { hidden = true; break; }
        }
        if (!hidden) out[w++] = e;
      }
      out.length = w;
    }
    return out;
  }

  /** 화면 좌표 → 최우선 엔티티(군단 → 코호트 → 건물 → 도로 → 전투). 없으면 null.
   *  공사 현장에 배정된 작업 중 인부 코호트는 자기 현장 뒤에 놓여 현장이 우선한다. */
  _hitTestEntity(sx, sy) {
    this._computeVisibleEntities();
    const list = this._visibleEntities;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (e._army) {
        // 군단: 무리 핵(원) 또는 병력/지도자 라벨 칩(사각형)
        const dx = sx - e.screenX;
        const dy = sy - e.screenY;
        if (dx * dx + dy * dy <= e._coreR * e._coreR) return { kind: e.kind, id: e.id };
        const b = e._pillBox;
        if (b && sx >= b.x && sx <= b.x + b.w && sy >= b.y && sy <= b.y + b.h) return { kind: e.kind, id: e.id };
      } else if (e._box) {
        if (sx >= e._x0 && sx <= e._x1 && sy >= e._y0 && sy <= e._y1) return { kind: e.kind, id: e.id };
      } else {
        const dx = sx - e.screenX;
        const dy = sy - e.screenY;
        if (dx * dx + dy * dy <= e.radius * e.radius) return { kind: e.kind, id: e.id };
      }
    }
    return null;
  }

  /* ---- 8.1.1 실제 건물 시각 스펙/드로잉 ---- */

  /** 건물 id별 시각 스펙(타입·시대·문명색 기준 캐시). */
  _getRealVisual(b) {
    let civ = b.civId != null ? this._getCiv(b.civId) : null;
    if (!civ && b.cityId != null) {
      const city = this._getCity(b.cityId);
      const owner = city ? (city.ownerId != null ? city.ownerId : (city.civId != null ? city.civId : null)) : null;
      if (owner != null) civ = this._getCiv(owner);
    }
    const colId = b.civId != null ? b.civId : (civ && civ.id != null ? civ.id : 0);
    const era = clamp(Math.round(num(b.eraStyle, civ && civ.era != null ? civ.era : 0)), 0, 6);
    const type = typeof b.type === 'string' && b.type ? b.type : 'housing';
    const key = `${type}|${era}|${colId}`;
    let vis = this._realSpecs.get(b.id);
    if (vis && vis.key === key) return vis;
    vis = buildRealVisual(type, era, colId, this._civColor(colId), key, b, this);
    this._realSpecs.set(b.id, vis);
    if (this._realSpecs.size > 700) {
      const live = new Set();
      const arr = this._simList('buildings');
      for (let i = 0; i < arr.length; i++) live.add(arr[i].id);
      for (const k of this._realSpecs.keys()) if (!live.has(k)) this._realSpecs.delete(k);
    }
    return vis;
  }

  /** sim.buildings를 실제 위치·상태대로 그림. 그린 건물 수 반환. */
  _drawRealBuildings(ctx, frameId, bFade, far, animate, animT, view) {
    const list = this._simList('buildings');
    if (!list.length) return 0;
    const drawList = this._realDrawList;
    drawList.length = 0;
    const pad = 2.4;
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
      if (b.x < view.x0 - pad || b.x > view.x1 + pad || b.y < view.y0 - pad || b.y > view.y1 + pad) continue;
      const vis = this._getRealVisual(b);
      if (!vis) continue;
      drawList.push({ b, vis, y: b.y });
    }
    if (!drawList.length) return 0;
    drawList.sort((a, q) => a.y - q.y);
    const z = this.cam.zoom;
    const camX = this.cam.x;
    const camY = this.cam.y;
    const ox = this.viewW * 0.5;
    const oy = this.viewH * 0.5;
    for (let i = 0; i < drawList.length; i++) {
      const it = drawList[i];
      const b = it.b;
      const vis = it.vis;
      const sx = (b.x - camX) * z + ox;
      const sy = (b.y - camY) * z + oy;
      const f = vis.foot;
      if (sx + f.x1 * z < -20 || sx + f.x0 * z > this.viewW + 20 || sy + f.y1 * z < -20 || sy + f.y0 * z > this.viewH + 20) continue;
      const selected = this._isSelected('building', b.id);
      const hovered = this._isHovered('building', b.id);
      ctx.save();
      ctx.globalAlpha = bFade;
      ctx.translate(sx, sy);
      ctx.scale(z, z);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      drawRealVisualLocal(ctx, vis, b, this._bldProgress(b), animT, animate, far, selected, hovered);
      ctx.restore();
      // 선택/호버 강조(스크린 공간: 링/점선 박스 + 선택 화살표)
      if (selected || hovered) {
        ctx.save();
        ctx.globalAlpha = bFade;
        const x0 = sx + f.x0 * z - 3;
        const y0 = sy + f.y0 * z - 3;
        const w = (f.x1 - f.x0) * z + 6;
        const h = (f.y1 - f.y0) * z + 6;
        roundRectPath(ctx, x0, y0, w, h, Math.min(9, w * 0.2));
        if (selected) {
          ctx.fillStyle = 'rgba(255,240,200,0.10)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(255,236,190,0.95)';
          ctx.lineWidth = 2;
          ctx.setLineDash([7, 4]);
          ctx.lineDashOffset = animate ? -((animT * 14) % 22) : 0;
          ctx.stroke();
          ctx.setLineDash([]);
          const bob = animate ? Math.sin(animT * 4.2) * 2 : 0;
          const ax = sx;
          const ay = y0 - 5 + bob;
          ctx.fillStyle = '#ffe9ae';
          ctx.strokeStyle = 'rgba(20,14,8,0.88)';
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(ax, ay + 7); ctx.lineTo(ax - 5.5, ay); ctx.lineTo(ax + 5.5, ay); ctx.closePath();
          ctx.fill(); ctx.stroke();
        } else {
          ctx.strokeStyle = 'rgba(255,244,214,0.55)';
          ctx.lineWidth = 1.4;
          ctx.stroke();
        }
        ctx.restore();
      }
    }
    return drawList.length;
  }

  /* ---- 8.1.2 실제 도로 ---- */

  _drawRoadsOverlay(ctx) {
    const info = this._detailInfo;
    info.roads = 0;
    const bFade = this._detailBuildFade;
    if (!(bFade > 0) || !this.terrainReady() || !this.sim) return;
    const roads = this._simList('roads');
    if (!roads.length) return;
    const z = this.cam.zoom;
    const camX = this.cam.x;
    const camY = this.cam.y;
    const ox = this.viewW * 0.5;
    const oy = this.viewH * 0.5;
    const vw = this.viewW;
    const vh = this.viewH;
    const animate = !this.reducedMotion;
    const animT = animate ? this.time : 0;
    const fine = z >= 17;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = bFade;
    let drawn = 0;
    for (let i = 0; i < roads.length; i++) {
      const r = roads[i];
      if (!r || !Number.isFinite(r.ax) || !Number.isFinite(r.ay) || !Number.isFinite(r.bx) || !Number.isFinite(r.by)) continue;
      const ax = (r.ax - camX) * z + ox;
      const ay = (r.ay - camY) * z + oy;
      const bx = (r.bx - camX) * z + ox;
      const by = (r.by - camY) * z + oy;
      if (!segIntersectsView(ax, ay, bx, by, vw, vh, 44)) continue;
      drawn++;
      const civ = this._getCiv(r.civId);
      const era = clamp(Math.round(num(civ && civ.era, 0)), 0, 6);
      const col = this._civColor(r.civId != null ? r.civId : 0);
      const colCss = { main: rgba(col.main, 1), bright: rgba(col.bright, 1), dark: rgba(col.dark, 1) };
      const kind = era <= 1 ? 0 : (era <= 4 ? 1 : 2);
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const w = clamp(z * 0.105, 2.1, 8.5);
      const selected = this._isSelected('road', r.id);
      const hovered = this._isHovered('road', r.id);
      const status = r.status || 'active';
      const prog = status === 'building' ? clamp(num(r.progress, 0), 0, 1) : 1;
      const mx = (ax + bx) * 0.5;
      const my = (ay + by) * 0.5;
      // 문명색 은은한 외곽 광
      ctx.strokeStyle = rgba(col.main, selected ? 0.44 : 0.20);
      ctx.lineWidth = w + (selected ? 9 : 5.5);
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      if (status !== 'building') {
        drawRoadBody(ctx, ax, ay, ux, uy, len, w, kind, colCss, fine);
      } else {
        // 미완성: 예정 선 점선 + 완공 구간 토공/노면 + 말뚝 + 진행률
        ctx.save();
        ctx.strokeStyle = 'rgba(246,236,212,0.62)';
        ctx.lineWidth = Math.max(1.3, w * 0.34);
        ctx.setLineDash([Math.max(5, w * 1.8), Math.max(4, w * 1.4)]);
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
        ctx.restore();
        const ex = ax + dx * prog;
        const ey = ay + dy * prog;
        if (prog > 0.015) {
          ctx.lineCap = 'round';
          ctx.strokeStyle = 'rgba(92,70,46,0.72)';
          ctx.lineWidth = Math.max(2.2, w * 0.86) + 1.6;
          ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(ex, ey); ctx.stroke();
          ctx.strokeStyle = kind === 0 ? '#c9a878' : (kind === 1 ? '#bdb29c' : '#7c746a');
          ctx.lineWidth = Math.max(1.8, w * 0.72);
          ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(ex, ey); ctx.stroke();
        }
        // 말뚝: 시작/중간/끝 + 진행 선단
        const stakes = [0.06, 0.34, 0.66, 0.94, Math.min(0.98, Math.max(0.03, prog))];
        const ph = clamp(z * 0.16, 3.5, 8);
        for (let k = 0; k < stakes.length; k++) {
          const t = stakes[k];
          const px = ax + dx * t;
          const py = ay + dy * t;
          ctx.strokeStyle = 'rgba(24,18,12,0.75)';
          ctx.lineWidth = Math.max(2.6, w * 0.3 + 1.4);
          ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px, py - ph); ctx.stroke();
          ctx.strokeStyle = k === 4 ? '#ffd98c' : '#d9b782';
          ctx.lineWidth = Math.max(1.4, w * 0.22);
          ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px, py - ph); ctx.stroke();
          ctx.fillStyle = k === 4 ? '#ffe6ad' : '#c9a066';
          ctx.beginPath(); ctx.arc(px, py - ph, Math.max(1.5, w * 0.22), 0, TAU); ctx.fill();
        }
        // 진행률 바 + % (중간점 위)
        const bw = clamp(z * 2.0, 34, 60);
        const above = Math.max(10, w + 8);
        const showPct = z >= 12.5 || selected || hovered;
        drawMiniBar(ctx, mx, my - above - (showPct ? 11 : 0), bw, 6, prog, colCss.main, 'rgba(248,236,208,0.8)');
        if (showPct) {
          ctx.font = `700 10px ${FONT_SANS}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.lineJoin = 'round';
          ctx.strokeStyle = 'rgba(8,12,16,0.88)';
          ctx.lineWidth = 3;
          const txt = `${Math.round(prog * 100)}%`;
          ctx.strokeText(txt, mx, my - above - 1);
          ctx.fillStyle = '#fff3d6';
          ctx.fillText(txt, mx, my - above - 1);
        }
        // 진행 선단의 작은 깃발
        const along = clamp(z * 0.22, 5, 11);
        ctx.strokeStyle = 'rgba(24,18,12,0.85)';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(ex, ey); ctx.lineTo(ex, ey - along); ctx.stroke();
        ctx.fillStyle = colCss.main;
        const wv = animate ? Math.sin(animT * 6 + i) * 1.6 : 0;
        pathTri(ctx, ex, ey - along, ex + along * 0.9 + wv, ey - along * 0.72, ex, ey - along * 0.42); ctx.fill();
      }
      if (selected || hovered) {
        const pulse = animate ? 0.5 + 0.5 * Math.sin(animT * 4) : 0.6;
        ctx.save();
        ctx.strokeStyle = selected ? 'rgba(255,236,184,0.95)' : 'rgba(255,244,214,0.6)';
        ctx.lineWidth = selected ? 2 : 1.4;
        ctx.beginPath(); ctx.arc(mx, my, ROAD_HIT_R - 2 + (selected ? pulse * 1.8 : 0), 0, TAU); ctx.stroke();
        if (selected) {
          ctx.strokeStyle = 'rgba(255,232,170,0.4)';
          ctx.lineWidth = 3;
          ctx.setLineDash([5, 5]);
          ctx.lineDashOffset = animate ? -((animT * 12) % 10) : 0;
          ctx.beginPath(); ctx.arc(mx, my, ROAD_HIT_R + 2.5, 0, TAU); ctx.stroke();
        }
        ctx.restore();
      }
    }
    ctx.restore();
    info.roads = drawn;
  }

  /** 선택된 엔티티(코호트/군단)의 남은 경로를 화면 공간 점선+화살촉으로 강조. */
  _drawEntityPath(ctx, ent, wx, wy, kind, z, animT, animate, alpha, colorCss) {
    const path = Array.isArray(ent.path) ? ent.path : null;
    if (!path || !path.length) return;
    let startIdx = 0;
    if (kind === 'army' && Number.isFinite(ent.pathIndex)) startIdx = clamp(Math.floor(ent.pathIndex), 0, path.length);
    const camX = this.cam.x;
    const camY = this.cam.y;
    const ox = this.viewW * 0.5;
    const oy = this.viewH * 0.5;
    let lx = (wx - camX) * z + ox;
    let ly = (wy - camY) * z + oy;
    let prevX = lx;
    let prevY = ly;
    let any = false;
    ctx.save();
    ctx.globalAlpha = alpha != null ? alpha : 1;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = colorCss || 'rgba(255,236,184,0.88)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.lineDashOffset = animate ? -((animT * 18) % 10) : 0;
    ctx.beginPath();
    ctx.moveTo(lx, ly);
    for (let i = startIdx; i < path.length; i++) {
      const p = path[i];
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      const sx = (p.x - camX) * z + ox;
      const sy = (p.y - camY) * z + oy;
      if (Math.hypot(sx - lx, sy - ly) < 0.5) continue;
      prevX = lx; prevY = ly;
      ctx.lineTo(sx, sy);
      lx = sx; ly = sy; any = true;
    }
    ctx.stroke();
    ctx.setLineDash([]);
    if (any) {
      // 목적지 화살촉
      const a = Math.atan2(ly - prevY, lx - prevX);
      ctx.fillStyle = colorCss || 'rgba(255,236,184,0.95)';
      ctx.strokeStyle = 'rgba(10,14,18,0.8)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(lx + Math.cos(a) * 9, ly + Math.sin(a) * 9);
      ctx.lineTo(lx + Math.cos(a + 2.5) * 6, ly + Math.sin(a + 2.5) * 6);
      ctx.lineTo(lx + Math.cos(a - 2.5) * 6, ly + Math.sin(a - 2.5) * 6);
      ctx.closePath();
      ctx.fill(); ctx.stroke();
    }
    ctx.restore();
  }

  /* ---- 8.1.3 실제 코호트(인부/상인/반란 민병대) ---- */

  _getCohortFigures(c) {
    const kind = c.kind || 'builder';
    const colId = c.civId != null ? c.civId : 0;
    const civ = this._getCiv(colId);
    const era = clamp(Math.round(num(civ && civ.era, 0)), 0, 6);
    const wantFig = clamp(Math.round(num(c.figures, kind === 'rebel' ? 5 : (kind === 'merchant' ? 2 : 3))), 2, 6);
    const key = `${kind}|${wantFig}|${colId}|${era}|${c.leaderName || ''}`;
    let tpl = this._cohortFigCache.get(c.id);
    if (tpl && tpl.key === key) { tpl.frame = this._entFrame; return tpl; }
    const col = this._civColor(colId);
    const colCss = { main: cssColor(col.main), bright: cssColor(col.bright), dark: cssColor(col.dark) };
    tpl = buildCohortTemplate(c, kind, wantFig, era, colCss);
    tpl.col = col;
    tpl.key = key;
    tpl.frame = this._entFrame;
    this._cohortFigCache.set(c.id, tpl);
    if (this._cohortFigCache.size > 360) {
      for (const [k, v] of this._cohortFigCache) {
        if (this._cohortFigCache.size <= 280) break;
        if (v.frame !== this._entFrame) this._cohortFigCache.delete(k);
      }
    }
    return tpl;
  }

  _drawCohorts(ctx) {
    const info = this._detailInfo;
    info.cohorts = 0;
    const bFade = this._detailBuildFade;
    if (!(bFade > 0) || !this.terrainReady() || !this.sim) return;
    const list = this._simList('cohorts');
    if (!list.length) return;
    const z = this.cam.zoom;
    const rel = this.fitZoom > 0 ? z / this.fitZoom : 1;
    const vw = this.viewW;
    const vh = this.viewH;
    const view = this._viewBounds(1.6);
    const animate = !this.reducedMotion;
    const animT = animate ? this.time : 0;
    const far = z < DETAIL_LOD_PX;            // 레벨 1: 간략 실루엣 / 레벨 2+: 캐릭터 디테일
    const camX = this.cam.x;
    const camY = this.cam.y;
    const ox = vw * 0.5;
    const oy = vh * 0.5;
    const draws = this._cohortDrawBuf || (this._cohortDrawBuf = []);
    draws.length = 0;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
      if (c.x < view.x0 || c.x > view.x1 || c.y < view.y0 || c.y > view.y1) continue;
      const m = this._entMotion.get(`c:${c.id}`);
      const wx = m ? m.x : c.x;
      const wy = m ? m.y : c.y;
      const sx = (wx - camX) * z + ox;
      const sy = (wy - camY) * z + oy;
      if (sx < -60 || sx > vw + 60 || sy < -80 || sy > vh + 50) continue;
      draws.push({ c, m, wx, wy, sx, sy, selected: this._isSelected('cohort', c.id), hovered: this._isHovered('cohort', c.id), tpl: null });
    }
    if (!draws.length) return;
    draws.sort((a, q) => a.wy - q.wy);
    let figBudget = 240;
    let drawnGroups = 0;
    for (let i = 0; i < draws.length; i++) {
      const d = draws[i];
      const c = d.c;
      const m = d.m;
      const tpl = this._getCohortFigures(c);
      d.tpl = tpl;
      const working = c.state === 'working';
      const moving = !!(m && m.moving);
      const face = (m && m.face) || 1;
      const walk = m ? m.walk : 0;
      if (d.selected) this._drawEntityPath(ctx, c, d.wx, d.wy, 'cohort', z, animT, animate, bFade, 'rgba(255,236,184,0.9)');
      ctx.save();
      ctx.globalAlpha = bFade;
      ctx.translate(d.sx, d.sy);
      ctx.scale(z, z);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      const used = drawCohortLocal(ctx, tpl, c, {
        working, moving, face, walk, animT, animate, far, figBudget, selected: d.selected, hovered: d.hovered,
      });
      ctx.restore();
      figBudget -= used;
      drawnGroups++;
    }
    info.cohorts = drawnGroups;

    // ---- 라벨(화면 공간): 레벨 2 근처 또는 선택/호버 시 읽기 좋게 표시, 겹치면 일부 생략 ----
    const showLabels = z >= 12.6 || rel >= 2.05;
    let wantAny = false;
    for (let i = 0; i < draws.length; i++) if (draws[i].selected || draws[i].hovered) { wantAny = true; break; }
    if (!showLabels && !wantAny) return;
    const placed = this._chipPlaced || (this._chipPlaced = []);
    placed.length = 0;
    // 군단 라벨/마커가 차지할 자리는 미리 예약해 코호트 라벨이 그 위에 겹치지 않게 한다
    {
      const armies = this._simList('armies');
      for (let i = 0; i < armies.length; i++) {
        const a = armies[i];
        if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
        const m = this._entMotion.get(`a:${a.id}`);
        const s = this._worldToScreen(m ? m.x : a.x, m ? m.y : a.y);
        const anchor = this._armyAnchor(a, s, z, true);
        const pill = this._armyPill(a, z, true, rel);
        const topY = anchor.sy - (z * 0.96 + 8);
        placed.push({ x: anchor.sx - pill.w * 0.5 - 3, y: topY - pill.h - 3, w: pill.w + 6, h: pill.h + 6 });
      }
    }
    const order = draws.slice().sort((a, q) => {
      const pa = (a.selected ? 4 : 0) + (a.hovered ? 2 : 0) + (a.c.kind === 'rebel' ? 1 : 0);
      const pq = (q.selected ? 4 : 0) + (q.hovered ? 2 : 0) + (q.c.kind === 'rebel' ? 1 : 0);
      return pq - pa;
    });
    let labelCount = 0;
    for (let i = 0; i < order.length; i++) {
      const d = order[i];
      const c = d.c;
      const tpl = d.tpl;
      const force = d.selected || d.hovered;
      if (!force && (!showLabels || labelCount >= 16)) continue;
      const lines = cohortLabelParts(c, tpl, far, force);
      const sz = measureChip(ctx, lines);
      const workingBuilder = tpl.kind === 'builder' && c.state === 'working';
      const lift = (tpl.kind === 'rebel' ? 0.90 : (tpl.kind === 'merchant' ? 0.56 : 0.50)) * z + (far ? 11 : 14);
      // 현장 작업 중 인부 라벨은 무리 아래에 두어 건물·진행률 바를 가리지 않게 한다
      let bottomY = workingBuilder ? d.sy + (0.34 + 0.16) * z + 10 + sz.h : d.sy - lift;
      let cx = d.sx;
      const w = sz.w;
      if (cx - w * 0.5 < 4) cx = 4 + w * 0.5;
      if (cx + w * 0.5 > vw - 4) cx = vw - 4 - w * 0.5;
      const rect = { x: cx - w * 0.5 - 2, y: bottomY - sz.h - 2, w: w + 4, h: sz.h + 4 };
      if (!force) {
        const hitsPlaced = () => {
          for (let k = 0; k < placed.length; k++) if (rectsOverlap(rect, placed[k], 2)) return true;
          return false;
        };
        if (workingBuilder && (rect.y + rect.h > vh - 2 || hitsPlaced())) {
          bottomY = d.sy - lift;
          rect.y = bottomY - sz.h - 2;
        }
        if (hitsPlaced() && (tpl.kind === 'rebel' || tpl.kind === 'merchant')) {
          // 반란 민병대/상인 라벨은 위가 막히면 아래쪽 대체 위치 시도
          bottomY = d.sy + (tpl.kind === 'rebel' ? 0.22 : 0.16) * z + 12 + sz.h;
          rect.y = bottomY - sz.h - 2;
        }
        if (hitsPlaced()) continue;
        if (rect.y < 2) { bottomY += 2 - rect.y; rect.y = 2; }
        if (rect.y + rect.h > vh - 2) continue;
      }
      placed.push(rect);
      const fill = tpl.kind === 'rebel' ? 'rgba(46,12,10,0.88)' : 'rgba(8,13,18,0.82)';
      const stroke = d.selected ? 'rgba(255,236,184,0.95)'
        : (tpl.kind === 'rebel' ? 'rgba(255,150,104,0.8)' : rgba(tpl.col, tpl.kind === 'merchant' ? 0.8 : 0.55));
      paintChip(ctx, cx, bottomY, lines, sz.w, sz.h, {
        fill, stroke, lineWidth: d.selected ? 1.6 : 1,
        accent: tpl.kind === 'rebel' ? '#ff7a4a' : (tpl.kind === 'merchant' ? tpl.cargoCss : tpl.colCss.bright),
      });
      labelCount++;
    }
  }

  /** 공사 중 건물의 진행률 바 + % (코호트 라벨 위 레이어, 스크린 공간). */
  _drawBuildingBars(ctx) {
    const bFade = this._detailBuildFade;
    if (!(bFade > 0) || !this.terrainReady()) return;
    const list = this._simList('buildings');
    if (!list.length) return;
    const z = this.cam.zoom;
    const camX = this.cam.x;
    const camY = this.cam.y;
    const ox = this.viewW * 0.5;
    const oy = this.viewH * 0.5;
    const view = this._viewBounds(1.8);
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (!b || (b.status || 'active') !== 'building' || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
      if (b.x < view.x0 || b.x > view.x1 || b.y < view.y0 || b.y > view.y1) continue;
      const vis = this._getRealVisual(b);
      if (!vis) continue;
      const sx = (b.x - camX) * z + ox;
      const sy = (b.y - camY) * z + oy;
      const f = vis.foot;
      const p = clamp(this._bldProgress(b), 0, 1);
      const bw = clamp(z * 1.5, 44, 86);
      const bh = 7;
      const by = sy + f.y0 * z - 14;
      if (by < 16 || by > this.viewH - 24) continue;
      const col = this._civColor(b.civId);
      const selected = this._isSelected('building', b.id);
      ctx.save();
      ctx.globalAlpha = bFade;
      drawMiniBar(ctx, sx, by, bw, bh, p, rgba(col.bright, 1), selected ? 'rgba(255,244,210,0.98)' : 'rgba(248,236,208,0.9)');
      ctx.font = `700 10px ${FONT_SANS}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.lineJoin = 'round';
      const txt = `${Math.round(p * 100)}%`;
      ctx.strokeStyle = 'rgba(8,12,16,0.92)';
      ctx.lineWidth = 3;
      ctx.strokeText(txt, sx, by - 5);
      ctx.fillStyle = '#fff3d6';
      ctx.fillText(txt, sx, by - 5);
      ctx.restore();
    }
  }

  /* ---- 8.1.4 실제 군단/전투 (모든 줌 레벨) ---- */

  /** 공성 중 군단은 도시/전장 중심(포위 링·교전 바)과 겹치지 않게 화면 px 기준 위로 띄워 그린다. */
  _armyAnchor(a, s, z, detail) {
    let offY = 0;
    if (a && a.state === 'sieging') offY = detail ? -Math.max(24, z * 0.84) : -42;
    return { sx: s.x, sy: s.y + offY, oy: offY, ex: s.x, ey: s.y };
  }

  /** 군단 마커/라벨 텍스트 모델(그리기·히트테스트·라벨 회피 공용). */
  _armyPill(a, z, detail, rel) {
    const strength = Math.max(0, Math.round(num(a.strength, 0)));
    const st = a.state || 'marching';
    const word = st === 'sieging' ? '공성 중' : (st === 'returning' ? '귀환 중' : '행군 중');
    if (!detail) {
      const text = fmtShortCount(strength);
      const font = `700 10.5px ${FONT_SANS}`;
      const tw = this._measureText(font, text);
      const badge = st === 'marching' ? 0 : 12;
      return {
        compact: true, lines: [{ text, font, size: 10.5, color: '#fff4dc' }],
        w: Math.ceil(tw + 26 + badge), h: 20, badge, state: st, word, strength,
      };
    }
    const name = (a.leaderName && String(a.leaderName)) || (a.name && String(a.name)) || '장군';
    const l1 = { text: name, font: `700 10.5px ${FONT_SANS}`, size: 10.5, color: '#fff6e2' };
    const l2 = {
      text: `병력 ${strength} · ${word}`, font: `600 9.5px ${FONT_SANS}`, size: 9.5,
      color: st === 'sieging' ? '#ffc7a2' : (st === 'returning' ? '#cfd9e2' : '#f0dfbe'),
    };
    const tw = Math.max(this._measureText(l1.font, l1.text), this._measureText(l2.font, l2.text));
    return {
      compact: false, lines: [l1, l2], w: Math.ceil(tw + 22), h: 28, badge: 0,
      state: st, word, strength, name,
    };
  }

  _getArmyFigures(a) {
    const colId = a.civId != null ? a.civId : 0;
    const civ = this._getCiv(colId);
    const era = clamp(Math.round(num(civ && civ.era, 0)), 0, 6);
    const figN = clamp(Math.round(num(a.figures, 5)), 4, 8);
    const key = `${colId}|${era}|${figN}|${a.leaderName || ''}|${a.id}`;
    let tpl = this._armyFigCache.get(a.id);
    if (tpl && tpl.key === key) { tpl.frame = this._entFrame; return tpl; }
    const col = this._civColor(colId);
    const colCss = { main: cssColor(col.main), bright: cssColor(col.bright), dark: cssColor(col.dark) };
    tpl = buildArmyTemplate(a, era, figN, colCss, colId);
    tpl.col = col;
    tpl.key = key;
    tpl.frame = this._entFrame;
    this._armyFigCache.set(a.id, tpl);
    if (this._armyFigCache.size > 160) {
      for (const [k, v] of this._armyFigCache) {
        if (this._armyFigCache.size <= 120) break;
        if (v.frame !== this._entFrame) this._armyFigCache.delete(k);
      }
    }
    return tpl;
  }

  /** 도시/코호트 라벨이 군단·코호트 라벨/마커와 겹치지 않게 예약할 사각형 목록. */
  _collectEntityLabelObstacles(rel) {
    const out = [];
    if (!this.sim || !this.terrainReady()) return out;
    const detail = this._detailBuildFade > 0.08;
    const z = this.cam.zoom;
    const vw = this.viewW, vh = this.viewH;
    const armies = this._simList('armies');
    for (let i = 0; i < armies.length; i++) {
      const a = armies[i];
      if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
      const m = this._entMotion.get(`a:${a.id}`);
      const s = this._worldToScreen(m ? m.x : a.x, m ? m.y : a.y);
      const anchor = this._armyAnchor(a, s, z, detail);
      const pill = this._armyPill(a, z, detail, rel);
      if (!detail) {
        if (anchor.sx < -40 || anchor.sx > vw + 40 || anchor.sy < -30 || anchor.sy > vh + 30) continue;
        out.push({ x: anchor.sx - pill.w * 0.5 - 2, y: anchor.sy - pill.h * 0.5 - 2, w: pill.w + 4, h: pill.h + 4 });
      } else {
        const top = anchor.sy - (z * 0.96 + 8);
        if (anchor.sx < -60 || anchor.sx > vw + 60 || anchor.sy < -60 || anchor.sy > vh + 70) continue;
        out.push({ x: anchor.sx - pill.w * 0.5 - 2, y: top - pill.h - 2, w: pill.w + 4, h: pill.h + 4 });
        const hw = Math.min(40, Math.max(18, z * 0.5));
        out.push({ x: anchor.sx - hw, y: anchor.sy - hw * 0.55, w: hw * 2, h: hw * 0.8 });
      }
    }
    if (detail) {
      const cohorts = this._simList('cohorts');
      for (let i = 0; i < cohorts.length; i++) {
        const c = cohorts[i];
        if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
        const sel = this._isSelected('cohort', c.id);
        // 반란 민병대/선택된 코호트 라벨만 예약(과도한 회피 방지)
        if (c.kind !== 'rebel' && !sel) continue;
        const m = this._entMotion.get(`c:${c.id}`);
        const s = this._worldToScreen(m ? m.x : c.x, m ? m.y : c.y);
        if (s.x < -50 || s.x > vw + 50 || s.y < -50 || s.y > vh + 60) continue;
        const lift = (c.kind === 'rebel' ? 0.90 : 0.50) * z + 14;
        const w = c.kind === 'rebel' ? 96 : 64;
        out.push({ x: s.x - w * 0.5, y: s.y - lift - 28, w, h: 30 });
      }
    }
    return out;
  }

  _drawArmyPath(ctx, a, wx, wy, z, animT, animate, selected, hovered, alpha) {
    const path = Array.isArray(a.path) ? a.path : null;
    if (!path || !path.length || typeof Path2D !== 'function') return;
    let startIdx = 0;
    if (Number.isFinite(a.pathIndex)) startIdx = clamp(Math.floor(a.pathIndex), 0, path.length);
    const state = a.state || 'marching';
    const camX = this.cam.x;
    const camY = this.cam.y;
    const ox = this.viewW * 0.5;
    const oy = this.viewH * 0.5;
    const x0 = (wx - camX) * z + ox;
    const y0 = (wy - camY) * z + oy;
    let lx = x0;
    let ly = y0;
    let prevX = x0;
    let prevY = y0;
    let any = false;
    const p2d = new Path2D();
    p2d.moveTo(lx, ly);
    for (let i = startIdx; i < path.length; i++) {
      const p = path[i];
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      const sx = (p.x - camX) * z + ox;
      const sy = (p.y - camY) * z + oy;
      if (Math.hypot(sx - lx, sy - ly) < 0.5) continue;
      prevX = lx; prevY = ly;
      p2d.lineTo(sx, sy);
      lx = sx; ly = sy; any = true;
    }
    if (!any) return;
    const col = this._civColor(a.civId);
    const strong = selected || hovered;
    ctx.save();
    ctx.globalAlpha = alpha != null ? alpha : 1;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash(state === 'returning' ? (strong ? [5, 4] : [2, 5]) : (strong ? [8, 5] : [6, 6]));
    ctx.lineDashOffset = animate ? -((animT * (strong ? 20 : 11)) % 60) : 0;
    // 어두운 케이싱 → 문명색 점선(어떤 지형 위에서도 읽히게, 과하지 않게)
    ctx.strokeStyle = selected ? 'rgba(24,18,10,0.72)' : 'rgba(8,12,16,0.5)';
    ctx.lineWidth = selected ? 4.6 : (hovered ? 3.8 : 3.4);
    ctx.stroke(p2d);
    ctx.strokeStyle = selected ? 'rgba(255,238,190,0.96)'
      : (state === 'returning' ? rgba(col.bright, hovered ? 0.92 : 0.74) : rgba(col.bright, hovered ? 0.98 : 0.88));
    ctx.lineWidth = selected ? 2.6 : (hovered ? 2.1 : 1.7);
    ctx.stroke(p2d);
    ctx.setLineDash([]);
    // 목적지 화살촉
    const ang = Math.atan2(ly - prevY, lx - prevX);
    const size = strong ? 9.5 : 7;
    ctx.fillStyle = selected ? 'rgba(255,238,190,0.98)' : rgba(col.bright, 0.95);
    ctx.strokeStyle = 'rgba(8,12,16,0.75)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(lx + Math.cos(ang) * size, ly + Math.sin(ang) * size);
    ctx.lineTo(lx + Math.cos(ang + 2.45) * size * 0.66, ly + Math.sin(ang + 2.45) * size * 0.66);
    ctx.lineTo(lx + Math.cos(ang - 2.45) * size * 0.66, ly + Math.sin(ang - 2.45) * size * 0.66);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    if (strong) {
      ctx.strokeStyle = 'rgba(255,238,190,0.85)';
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.arc(lx, ly, 5.5, 0, TAU); ctx.stroke();
    }
    ctx.restore();
  }

  /** 공성 화살/사다리(스크린 공간) — 군단 클러스터 위에 그린다. */
  _drawSiegeFire(ctx, a, wx, wy, anchor, siege, z, animT, animate, far, col) {
    const camX = this.cam.x;
    const camY = this.cam.y;
    const ox = this.viewW * 0.5;
    const oy = this.viewH * 0.5;
    const cx = (wx + siege.vx * siege.dist - camX) * z + ox;
    const cy = (wy + siege.vy * siege.dist - camY) * z + oy;
    const sx = anchor.sx;
    const sy = anchor.sy - Math.min(16, z * 0.28);
    const dx = cx - sx;
    const dy = cy - sy;
    const dist = Math.hypot(dx, dy);
    if (dist < 8) return;
    // 화살 포물선(3~4발, 시간 기반 주기)
    const n = far ? 3 : 4;
    ctx.lineCap = 'round';
    for (let k = 0; k < n; k++) {
      const ph = (((animate ? animT * 0.62 + k * 0.27 + (a.id || 0) * 0.13 : 0.32 + k * 0.19) % 1) + 1) % 1;
      if (!animate && ph > 0.88) continue;
      const arc = Math.min(46, dist * 0.34);
      const x = sx + dx * ph;
      const y = sy + dy * ph - Math.sin(Math.PI * ph) * arc;
      const tx = dx;
      const ty = dy - Math.cos(Math.PI * ph) * Math.PI * arc;
      const tl = Math.hypot(tx, ty) || 1;
      const ax = tx / tl;
      const ay = ty / tl;
      ctx.strokeStyle = 'rgba(24,16,10,0.82)';
      ctx.lineWidth = 2.8;
      ctx.beginPath(); ctx.moveTo(x - ax * 6, y - ay * 6); ctx.lineTo(x + ax * 6, y + ay * 6); ctx.stroke();
      ctx.strokeStyle = 'rgba(255,234,192,0.96)';
      ctx.lineWidth = 1.25;
      ctx.beginPath(); ctx.moveTo(x - ax * 6, y - ay * 6); ctx.lineTo(x + ax * 5, y + ay * 5); ctx.stroke();
      ctx.fillStyle = '#ffe9c4';
      ctx.beginPath();
      ctx.moveTo(x + ax * 8.5, y + ay * 8.5);
      ctx.lineTo(x + ax * 4 - ay * 2.7, y + ay * 4 + ax * 2.7);
      ctx.lineTo(x + ax * 4 + ay * 2.7, y + ay * 4 - ax * 2.7);
      ctx.closePath();
      ctx.fill();
    }
    // 사다리(근접 공성): 군단과 도시 사이에 기대어 세운 사다리
    if (siege.dist <= 3.6 && !far) {
      const mx = sx + dx * 0.64;
      const my = sy + dy * 0.64;
      const ang = Math.atan2(dy, dx);
      const ll = clamp(z * 0.62, 16, 34);
      ctx.save();
      ctx.translate(mx, my);
      ctx.rotate(ang);
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(20,14,10,0.85)';
      ctx.lineWidth = 4.4;
      ctx.beginPath(); ctx.moveTo(-2, -7); ctx.lineTo(-2, 7); ctx.moveTo(ll - 2, -6); ctx.lineTo(ll - 2, 6); ctx.stroke();
      ctx.strokeStyle = '#bd9160';
      ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.moveTo(-2, -7); ctx.lineTo(-2, 7); ctx.moveTo(ll - 2, -6); ctx.lineTo(ll - 2, 6); ctx.stroke();
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let r = 0.14; r < 0.95; r += 0.2) { ctx.moveTo(-2 + ll * r, -6.4 + r * 1.4); ctx.lineTo(-2 + ll * r, 6.4 - r * 1.4); }
      ctx.stroke();
      ctx.restore();
    }
  }

  /** 군단·전투·점령 표식 (모든 줌 레벨). 레벨 0에서는 도로/건물/코호트를 그리지 않지만 군단/전투 마커는 표시. */
  _drawArmiesAndBattles(ctx) {
    const info = this._detailInfo;
    info.armies = 0;
    info.battles = 0;
    const sim = this.sim;
    if (!sim || !this.terrainReady()) return;
    const armies = this._simList('armies');
    const battles = this._simList('battles');
    if (!armies.length && !battles.length) return;
    const z = this.cam.zoom;
    const rel = this.fitZoom > 0 ? z / this.fitZoom : 1;
    const vw = this.viewW;
    const vh = this.viewH;
    const camX = this.cam.x;
    const camY = this.cam.y;
    const ox = vw * 0.5;
    const oy = vh * 0.5;
    const detail = this._detailBuildFade > 0.08;
    const bFade = this._detailBuildFade;
    const animate = !this.reducedMotion;
    const animT = animate ? this.time : 0;
    const far = z < DETAIL_LOD_PX;
    const view = this._viewBounds(2.8);
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // 도시별 전투 인덱스
    const battleByCity = this._battleByCity;
    battleByCity.clear();
    for (let i = 0; i < battles.length; i++) {
      const bt = battles[i];
      if (bt && bt.cityId != null) battleByCity.set(bt.cityId, bt);
    }

    // 1) 행군/귀환 경로 (점선, 과하지 않게; 선택/호버 시 강조). 공성 중은 화살/사다리로 대체.
    for (let i = 0; i < armies.length; i++) {
      const a = armies[i];
      if (!a) continue;
      if ((a.state || 'marching') === 'sieging') continue;
      const m = this._entMotion.get(`a:${a.id}`);
      const wx = m ? m.x : num(a.x, 0);
      const wy = m ? m.y : num(a.y, 0);
      this._drawArmyPath(ctx, a, wx, wy, z, animT, animate, this._isSelected('army', a.id), this._isHovered('army', a.id), detail ? bFade : 1);
    }

    // 2) 전투 지점 효과(상세 레벨): 연기·불씨·충돌 섬광
    if (detail && battles.length) {
      ctx.save();
      ctx.globalAlpha = bFade;
      for (let i = 0; i < battles.length; i++) {
        const bt = battles[i];
        if (!bt) continue;
        const pos = this._battleWorld(bt);
        if (!pos) continue;
        if (pos.x < view.x0 || pos.x > view.x1 || pos.y < view.y0 || pos.y > view.y1) continue;
        const sx = (pos.x - camX) * z + ox;
        const sy = (pos.y - camY) * z + oy;
        const atk = this._civColor(bt.attackerCivId);
        const def = this._civColor(bt.defenderCivId);
        ctx.save();
        ctx.translate(sx, sy);
        ctx.scale(z, z);
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        drawBattleLocal(ctx, bt, atk, def, animT, animate, far, z);
        ctx.restore();
        info.battles++;
      }
      ctx.restore();
    }

    // 3) 군단: 모든 줌 레벨
    const draws = this._armyDrawBuf;
    draws.length = 0;
    for (let i = 0; i < armies.length; i++) {
      const a = armies[i];
      if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
      const m = this._entMotion.get(`a:${a.id}`);
      const wx = m ? m.x : a.x;
      const wy = m ? m.y : a.y;
      const s = this._worldToScreen(wx, wy);
      if (s.x < -110 || s.x > vw + 110 || s.y < -120 || s.y > vh + 120) continue;
      const anchor = this._armyAnchor(a, s, z, detail);
      const pill = this._armyPill(a, z, detail, rel);
      // 행군 방향(다음 waypoint 기준) — 개요 마커의 진행 화살표에 사용
      let dir = null;
      if ((a.state || 'marching') === 'marching' && Array.isArray(a.path) && a.path.length) {
        const pi = Number.isFinite(a.pathIndex) ? clamp(Math.floor(a.pathIndex), 0, a.path.length - 1) : 0;
        const wp = a.path[pi] || a.path[a.path.length - 1];
        if (wp && Number.isFinite(wp.x) && Number.isFinite(wp.y)) {
          const ddx = wp.x - wx;
          const ddy = wp.y - wy;
          const dl = Math.hypot(ddx, ddy);
          if (dl > 0.25) dir = { ux: ddx / dl, uy: ddy / dl };
        }
      }
      draws.push({ a, m, wx, wy, s, anchor, pill, dir, selected: this._isSelected('army', a.id), hovered: this._isHovered('army', a.id) });
    }
    draws.sort((p, q) => p.wy - q.wy);
    let drawn = 0;
    for (let i = 0; i < draws.length; i++) {
      const d = draws[i];
      const a = d.a;
      const anchor = d.anchor;
      const pill = d.pill;
      const state = a.state || 'marching';
      const col = this._civColor(a.civId);
      const colCss = { main: rgba(col.main, 1), bright: rgba(col.bright, 1), dark: rgba(col.dark, 1) };
      const sel = d.selected;
      const hov = d.hovered;
      if (!detail) {
        // ---- 개요: 문명색 방패/깃발 + 병력 수 필 (모든 줌에서 식별) ----
        ctx.save();
        drawArmyCompactMarker(ctx, anchor, pill, col, colCss, state, animate, animT, sel, hov, d.dir);
        ctx.restore();
      } else {
        // ---- 상세: 병사 무리 + 기수 지도자 + 깃발 + 행군 먼지 + 공성 병기 ----
        const m = d.m;
        const moving = !!(m && m.moving) && state !== 'sieging';
        const face = (m && m.face) || 1;
        const walk = m ? m.walk : 0;
        if (sel || hov) {
          ctx.save();
          ctx.globalAlpha = bFade;
          const rx = Math.max(18, z * 0.56);
          const ry = Math.max(8, z * 0.24);
          const pulse = animate ? 0.5 + 0.5 * Math.sin(animT * 4.2 + (a.id || 0)) : 0.6;
          ctx.strokeStyle = sel ? 'rgba(255,238,190,0.95)' : 'rgba(255,246,220,0.55)';
          ctx.lineWidth = sel ? 2.2 : 1.5;
          ctx.beginPath();
          ctx.ellipse(anchor.sx, anchor.sy, rx + (sel ? pulse * 2.2 : 0), ry + (sel ? pulse : 0), 0, 0, TAU);
          ctx.stroke();
          if (sel) {
            ctx.strokeStyle = 'rgba(255,232,170,0.38)';
            ctx.lineWidth = 3.4;
            ctx.beginPath(); ctx.ellipse(anchor.sx, anchor.sy, rx + 4, ry + 2, 0, 0, TAU); ctx.stroke();
          }
          ctx.restore();
        }
        // 공성 목표 방향(월드 기준)
        let siege = null;
        if (state === 'sieging') {
          let tw = null;
          if (Number.isFinite(a.targetCityId)) {
            const tc = this._getCity(a.targetCityId);
            if (tc && Number.isFinite(tc.x) && Number.isFinite(tc.y)) tw = { x: tc.x + TILE_CENTER, y: tc.y + TILE_CENTER };
          }
          if (!tw) {
            for (let k = 0; k < battles.length && !tw; k++) {
              const bt = battles[k];
              if (bt && bt.armyId === a.id) tw = this._battleWorld(bt);
            }
          }
          if (tw) {
            let vx = tw.x - d.wx;
            let vy = tw.y - d.wy;
            const vl = Math.hypot(vx, vy);
            if (vl < 0.05) { vx = 1; vy = 0; } else { vx /= vl; vy /= vl; }
            siege = { vx, vy, dist: vl };
          }
        }
        const tpl = this._getArmyFigures(a);
        ctx.save();
        ctx.globalAlpha = bFade;
        ctx.translate(anchor.sx, anchor.sy);
        ctx.scale(z, z);
        drawArmyClusterLocal(ctx, tpl, a, {
          moving, face, walk, animT, animate, far, siege, selected: sel,
        });
        ctx.restore();
        if (siege) {
          ctx.save();
          ctx.globalAlpha = bFade;
          this._drawSiegeFire(ctx, a, d.wx, d.wy, anchor, siege, z, animT, animate, far, col);
          ctx.restore();
        }
        // 라벨(지도자 이름 + 병력 수 + 상태) — 읽기 좋게 화면 공간에 그린다
        ctx.save();
        ctx.globalAlpha = Math.min(1, bFade + 0.25);
        const topY = anchor.sy - (z * 0.96 + 8);
        const stroke = sel ? 'rgba(255,238,190,0.96)' : (state === 'sieging' ? 'rgba(255,150,110,0.82)' : rgba(col.bright, 0.74));
        paintChip(ctx, anchor.sx, topY, pill.lines, pill.w, pill.h, {
          fill: state === 'sieging' ? 'rgba(34,12,10,0.88)' : 'rgba(8,13,18,0.86)',
          stroke, lineWidth: sel ? 1.7 : 1,
          accent: state === 'returning' ? 'rgba(196,210,224,0.9)' : colCss.bright,
        });
        ctx.restore();
      }
      drawn++;
    }
    info.armies = drawn;
    ctx.restore();
  }

  /** 도시 상태 표식: 포위 경고 링/교전 바/아이콘(모든 줌), 불만 불씨(≥60), 점령 후 깃발(상세). */
  _drawCityStatus(ctx, markers, rel, detailFade, t) {
    const sim = this.sim;
    if (!sim) return;
    const animate = !this.reducedMotion;
    const btByCity = this._battleByCity;
    const detail = detailFade > 0.08;
    let captionBudget = 10;
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      const c = m.city;
      if (m.siege) {
        const sr = m.siegeRingR || 14;
        const pulse = animate ? 0.5 + 0.5 * Math.sin(t * 3.4 + (c.id || 0)) : 0.7;
        const bt = btByCity && btByCity.get(c.id);
        const selE = this.selectedEntity;
        const selB = !!(selE && selE.kind === 'battle' && bt && (selE.id === bt.id || selE.id === bt.armyId));
        ctx.save();
        // 붉은 포위 링: 은은한 내부 채움 + 어두운 케이싱 + 회전 점선 + (선택 시) 금빛 강조 링
        ctx.fillStyle = selB ? `rgba(255,120,80,${(0.13 + 0.06 * pulse).toFixed(3)})` : `rgba(255,84,56,${(0.07 + 0.05 * pulse).toFixed(3)})`;
        ctx.beginPath(); ctx.arc(m.sx, m.sy, sr, 0, TAU); ctx.fill();
        ctx.strokeStyle = 'rgba(12,8,8,0.62)';
        ctx.lineWidth = selB ? 5.4 : 4.6;
        ctx.beginPath(); ctx.arc(m.sx, m.sy, sr, 0, TAU); ctx.stroke();
        ctx.strokeStyle = selB ? `rgba(255,150,104,${(0.85 + 0.15 * pulse).toFixed(3)})` : `rgba(255,104,72,${(0.72 + 0.24 * pulse).toFixed(3)})`;
        ctx.lineWidth = selB ? 2.8 : 2.2;
        ctx.setLineDash([7, 5]);
        ctx.lineDashOffset = animate ? -((t * 16) % 12) : 0;
        ctx.beginPath(); ctx.arc(m.sx, m.sy, sr, 0, TAU); ctx.stroke();
        ctx.setLineDash([]);
        if (selB) {
          ctx.strokeStyle = `rgba(255,238,190,${(0.78 + 0.22 * pulse).toFixed(3)})`;
          ctx.lineWidth = 2.2;
          ctx.beginPath(); ctx.arc(m.sx, m.sy, sr + 5 + pulse * 2, 0, TAU); ctx.stroke();
        }
        // 교전(공성) 진행 바: 공격자(문명색) vs 수비자
        const prog = clamp(num(bt ? bt.progress : (m.siege ? m.siege.progress : 0), 0), 0, 1);
        const atkId = (bt && bt.attackerCivId != null) ? bt.attackerCivId : (m.siege ? m.siege.attackerCivId : null);
        const atk = this._civColor(atkId != null ? atkId : 0);
        const def = this._civColor(m.civId != null ? m.civId : 0);
        // 교전 바는 링 아래쪽에 둔다(군단 클러스터·라벨은 링 위쪽을 쓰므로 겹치지 않는다)
        const bw = 46;
        const bh = 6;
        const bx = Math.round(m.sx - bw * 0.5);
        const by = Math.round(m.sy + sr + 10);
        roundRectPath(ctx, bx - 1, by - 1, bw + 2, bh + 2, (bh + 2) * 0.5);
        ctx.fillStyle = 'rgba(8,12,16,0.86)'; ctx.fill();
        roundRectPath(ctx, bx + 1, by + 1, bw - 2, bh - 2, (bh - 2) * 0.5);
        ctx.fillStyle = rgba(def.dark, 0.9); ctx.fill();
        const fw = Math.max(0, (bw - 2) * prog);
        if (fw > 1.2) {
          roundRectPath(ctx, bx + 1, by + 1, Math.max(3, fw), bh - 2, Math.min(2, fw * 0.5));
          ctx.fillStyle = rgba(atk.bright, 0.96); ctx.fill();
        }
        roundRectPath(ctx, bx - 1, by - 1, bw + 2, bh + 2, (bh + 2) * 0.5);
        ctx.strokeStyle = 'rgba(255,220,196,0.55)'; ctx.lineWidth = 1; ctx.stroke();
        if (detail || rel >= 2.2) {
          ctx.font = `700 9.5px ${FONT_SANS}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.lineJoin = 'round';
          const txt = `공성 ${Math.round(prog * 100)}%`;
          ctx.strokeStyle = 'rgba(8,10,14,0.9)';
          ctx.lineWidth = 3;
          ctx.strokeText(txt, m.sx, by + bh + 4);
          ctx.fillStyle = '#ffe2ce';
          ctx.fillText(txt, m.sx, by + bh + 4);
        }
        ctx.restore();
        // 포위 아이콘(원형 배지 + 교차 검): 개요에서도 명확
        const ix = m.sx + m.r + 8;
        const iy = m.sy - m.r - 8;
        const ir = detail ? 9.5 : 8;
        ctx.save();
        ctx.fillStyle = 'rgba(40,10,8,0.92)';
        ctx.beginPath(); ctx.arc(ix, iy, ir, 0, TAU); ctx.fill();
        ctx.strokeStyle = `rgba(255,116,84,${(0.82 + 0.18 * pulse).toFixed(3)})`;
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.strokeStyle = '#ffe2d2';
        ctx.lineWidth = 1.7;
        ctx.lineCap = 'round';
        const q = ir * 0.5;
        ctx.beginPath();
        ctx.moveTo(ix - q, iy - q); ctx.lineTo(ix + q, iy + q);
        ctx.moveTo(ix + q, iy - q); ctx.lineTo(ix - q, iy + q);
        ctx.stroke();
        if ((detail || rel >= 2.2) && captionBudget > 0) {
          captionBudget--;
          ctx.font = `700 9.5px ${FONT_SANS}`;
          const txt = '포위';
          const tw = ctx.measureText(txt).width;
          const px = ix + ir + 3;
          roundRectPath(ctx, px, iy - 8, tw + 8, 16, 5);
          ctx.fillStyle = 'rgba(46,12,10,0.9)'; ctx.fill();
          ctx.strokeStyle = 'rgba(255,128,96,0.7)'; ctx.lineWidth = 1; ctx.stroke();
          ctx.fillStyle = '#ffe6d6';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(txt, px + 4, iy + 0.5);
        }
        ctx.restore();
      }
      // 불만 표식 (unrest ≥ 60): 붉은 불씨/불꽃 배지 + (상세/근접) '불만 N' 배지
      if (m.unrest >= 60) {
        // 포위 중에는 불만 배지를 링 오른쪽 옆에 두어(위쪽은 군단 마커·포위 아이콘 자리)
        const srU = m.siegeRingR || 14;
        const ux = m.siege ? m.sx + Math.max(srU, m.r) + 12 : m.sx + m.r + 8;
        const uy = m.siege ? m.sy + 6 : m.sy - m.r - 8;
        const pulse = animate ? 0.5 + 0.5 * Math.sin(t * 4.6 + (c.id || 0) * 1.7) : 0.7;
        const showPill = detail || rel >= 1.85;
        ctx.save();
        const fr = detail ? 6.2 : 5.2;
        ctx.fillStyle = 'rgba(36,12,8,0.92)';
        ctx.beginPath(); ctx.arc(ux, uy, fr + 2.4, 0, TAU); ctx.fill();
        ctx.strokeStyle = `rgba(255,138,72,${(0.75 + 0.25 * pulse).toFixed(3)})`;
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.fillStyle = '#ff7a3c';
        ctx.beginPath();
        ctx.moveTo(ux, uy - fr);
        ctx.quadraticCurveTo(ux + fr * 0.95, uy - fr * 0.1, ux + fr * 0.42, uy + fr * 0.7);
        ctx.quadraticCurveTo(ux, uy + fr * 0.95, ux - fr * 0.42, uy + fr * 0.7);
        ctx.quadraticCurveTo(ux - fr * 0.95, uy - fr * 0.1, ux, uy - fr);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#ffd36a';
        ctx.beginPath(); ctx.ellipse(ux, uy + fr * 0.28, fr * 0.3, fr * 0.42, 0, 0, TAU); ctx.fill();
        if (showPill && captionBudget > 0) {
          captionBudget--;
          ctx.font = `700 9.5px ${FONT_SANS}`;
          const txt = `불만 ${Math.round(m.unrest)}`;
          const tw = ctx.measureText(txt).width;
          const px = ux + fr + 4;
          roundRectPath(ctx, px, uy - 8.5, tw + 10, 17, 5);
          ctx.fillStyle = 'rgba(34,14,10,0.88)'; ctx.fill();
          ctx.strokeStyle = 'rgba(255,144,84,0.72)'; ctx.lineWidth = 1; ctx.stroke();
          ctx.fillStyle = '#ffe0c0';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(txt, px + 5, uy + 0.5);
        }
        ctx.restore();
      }
      // 점령 후 깃발 교체 표시(상세): 최근 함락 도시에 새 주인 색 깃발이 꽂힌다
      if (detail && c.capturedYear != null && sim.year != null) {
        const dtY = num(sim.year, 0) - num(c.capturedYear, 0);
        if (dtY >= 0 && dtY <= 4) {
          // 점령 후 깃발 교체: 도시 마커 왼쪽 아래에 새 주인 색의 큰 깃발을 꽂는다
          const col = this._civColor(m.civId);
          const fx = Math.round(m.sx - m.r - 14);
          const fy = Math.round(m.sy + m.r + 10);
          ctx.save();
          ctx.globalAlpha = Math.min(1, detailFade * (dtY <= 2 ? 1 : 0.72) + 0.1);
          const h = clamp(this.cam.zoom * 0.74, 22, 36);
          ctx.lineCap = 'round';
          ctx.strokeStyle = 'rgba(20,14,10,0.95)';
          ctx.lineWidth = 4.2;
          ctx.beginPath(); ctx.moveTo(fx, fy); ctx.lineTo(fx, fy - h); ctx.stroke();
          ctx.strokeStyle = '#d8b47c';
          ctx.lineWidth = 1.8;
          ctx.beginPath(); ctx.moveTo(fx, fy); ctx.lineTo(fx, fy - h); ctx.stroke();
          const wv = animate ? Math.sin(t * 5.2 + (c.id || 0)) * 2.4 : 0.8;
          const fw = h * 0.62;
          const fh = h * 0.46;
          ctx.fillStyle = rgba(col.main, 0.98);
          ctx.strokeStyle = 'rgba(16,12,10,0.82)';
          ctx.lineWidth = 1.3;
          ctx.beginPath();
          ctx.moveTo(fx, fy - h);
          ctx.quadraticCurveTo(fx + fw * 0.45, fy - h - 2 + wv * 0.4, fx + fw, fy - h + 1 + wv * 0.7);
          ctx.lineTo(fx + fw * 0.7, fy - h + fh * 0.5);
          ctx.lineTo(fx + fw, fy - h + fh + wv * 0.4);
          ctx.quadraticCurveTo(fx + fw * 0.45, fy - h + fh - 1, fx, fy - h + fh * 0.92);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = rgba(col.bright, 0.95);
          ctx.beginPath(); ctx.arc(fx + fw * 0.42, fy - h + fh * 0.46, fh * 0.2, 0, TAU); ctx.fill();
          ctx.restore();
        }
      }
    }
  }
}

/* ============================================================================
 * 9. 고배율 정착지 디테일: 드로잉 헬퍼 & 미니어처 건물 (모듈 스코프, 할당 최소화)
 *  - 모든 건물은 "타일 단위" 로컬 좌표계에서 그린다(도시별 translate + scale(z) 1회).
 *  - 3/4 탑뷰: 접지 그림자 → 앞면/옆면 벽 → 지붕(맞배·우진각·평지붕·돔·첨탑…) → 창/문/깃발/굴뚝.
 *  - 색은 layout 빌드 시 detailPalette()로 미리 계산해 문자열로 캐시(렌더 중 색 변환 없음).
 * ========================================================================== */

function detailAngleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= TAU;
  while (d < -Math.PI) d += TAU;
  return Math.abs(d);
}

/** [x0,y0,x1,y1,...] 평면 배열을 제자리에서 뒤집는다 (경로 왕복 방향 반전) */
function reverseFlat(pts) {
  let i = 0;
  let j = pts.length - 2;
  while (i < j) {
    const x = pts[i]; const y = pts[i + 1];
    pts[i] = pts[j]; pts[i + 1] = pts[j + 1];
    pts[j] = x; pts[j + 1] = y;
    i += 2; j -= 2;
  }
  return pts;
}

/* ---- 건물 종류별 기본 치수 (타일 단위). 실제 크기는 결정론적 지터를 더해 detailMakeBuilding에서 확정 ---- */
const DETAIL_KIND_SPECS = {
  hut:        { arch: 'roundhut', style: 'thatch', w: 0.42, d: 0.36, h: 0.20, rh: 0.30 },
  tent:       { arch: 'tent', style: 'thatch', w: 0.46, d: 0.38, h: 0.22, rh: 0.26 },
  longhouse:  { arch: 'gable', style: 'thatch', w: 0.72, d: 0.42, h: 0.20, rh: 0.24, skewK: 0.12, gableWall: true },
  chief_hut:  { arch: 'roundhut', style: 'thatch', w: 0.62, d: 0.50, h: 0.28, rh: 0.44, landmark: true, banner: true },
  mud:        { arch: 'mud', style: 'mud', w: 0.52, d: 0.42, h: 0.30, rh: 0.04, skewK: 0.12 },
  hipstone:   { arch: 'hip', style: 'sandstone', w: 0.48, d: 0.40, h: 0.28, rh: 0.17, skewK: 0.14 },
  obelisk:    { arch: 'obelisk', style: 'sandstone', w: 0.26, d: 0.24, h: 0.80, rh: 0.12 },
  temple:     { arch: 'columned', style: 'sandstone', w: 0.90, d: 0.54, h: 0.34, rh: 0.20, cols: 4, landmark: true },
  tiled:      { arch: 'gable', style: 'terracotta', w: 0.52, d: 0.40, h: 0.28, rh: 0.20, skewK: 0.16 },
  villa:      { arch: 'gable', style: 'terracotta', w: 0.68, d: 0.46, h: 0.30, rh: 0.20, skewK: 0.16, portico: true, big: true },
  academy:    { arch: 'columned', style: 'terracotta', w: 0.90, d: 0.54, h: 0.34, rh: 0.18, cols: 4, dome: true, landmark: true },
  theater:    { arch: 'amphitheater', style: 'sandstone', w: 0.94, d: 0.76, h: 0.30, rh: 0.28, landmark: true },
  timber:     { arch: 'gable', style: 'timber', w: 0.47, d: 0.38, h: 0.35, rh: 0.28, skewK: 0.15, beams: true, gableWall: true },
  stonehouse: { arch: 'gable', style: 'stone', w: 0.51, d: 0.40, h: 0.33, rh: 0.25, skewK: 0.16 },
  church:     { arch: 'church', style: 'stone', w: 0.72, d: 0.50, h: 0.44, rh: 0.54, landmark: true },
  castle:     { arch: 'castle', style: 'stone', w: 0.96, d: 0.66, h: 0.50, rh: 0.32, landmark: true },
  watchtower: { arch: 'tower', style: 'stone', w: 0.36, d: 0.32, h: 0.74, rh: 0.28, skewK: 0.1, crenel: true, banner: true },
  townhouse:  { arch: 'gable', style: 'brick', w: 0.44, d: 0.36, h: 0.42, rh: 0.26, skewK: 0.15, gableStep: true },
  guild:      { arch: 'gable', style: 'brick', w: 0.68, d: 0.44, h: 0.46, rh: 0.30, skewK: 0.15, dormer: true, banner: true, big: true },
  palace:     { arch: 'dome', style: 'palace', w: 0.94, d: 0.56, h: 0.42, rh: 0.32, cols: 4, landmark: true },
  warehouse:  { arch: 'gable', style: 'brick', w: 0.74, d: 0.44, h: 0.30, rh: 0.20, skewK: 0.12, wideDoor: true, big: true },
  windmill:   { arch: 'windmill', style: 'timber', w: 0.38, d: 0.34, h: 0.52, rh: 0.20 },
  rowhouse:   { arch: 'gable', style: 'industrial', w: 0.42, d: 0.34, h: 0.40, rh: 0.20, skewK: 0.14, houseChimney: true },
  factory:    { arch: 'factory', style: 'industrial', w: 0.86, d: 0.50, h: 0.38, rh: 0.16, stacks: 2, big: true },
  station:    { arch: 'station', style: 'industrial', w: 0.86, d: 0.48, h: 0.38, rh: 0.22, clock: true, big: true },
  clocktower: { arch: 'tower', style: 'brick', w: 0.40, d: 0.34, h: 0.94, rh: 0.30, skewK: 0.08, clock: true, landmark: true },
  midrise:    { arch: 'flat', style: 'concrete', w: 0.50, d: 0.42, h: 0.62, rh: 0, floors: 5, cols: 3, skewK: 0.10 },
  office:     { arch: 'flat', style: 'concrete', w: 0.56, d: 0.44, h: 0.84, rh: 0, floors: 8, cols: 4, skewK: 0.10, band: true },
  apartment:  { arch: 'flat', style: 'modern', w: 0.48, d: 0.40, h: 0.66, rh: 0, floors: 6, cols: 3, skewK: 0.10, balconies: true },
  glass:      { arch: 'glass', style: 'glass', w: 0.50, d: 0.44, h: 1.02, rh: 0, floors: 9, cols: 4, skewK: 0.12 },
  tvTower:    { arch: 'tv', style: 'concrete', w: 0.46, d: 0.40, h: 1.55, rh: 0.2, landmark: true },
};

/** 건물 팔레트: 문명 대표색(지붕/깃발/장식) + 자연 소재(석/목/벽돌/기와)를 조화롭게 혼합 */
function detailPalette(style, col, v) {
  const main = col.main;
  const k = 0.93 + v * 0.14;
  const acc = cssColor(main, null, 0, 0.98);
  const accLt = cssColor(col.bright, null, 0, 1);
  const accDk = cssColor(col.dark, null, 0, 1);
  const shade = 'rgba(10,14,18,0.22)';
  let wall; let side; let roof; let roofDk; let roofLt; let roofLine; let trim; let door; let win; let lit;
  let beams = null; let glass = null;
  switch (style) {
    case 'thatch':
      wall = cssColor('#8f6d4b', null, 0, k); side = cssColor('#6a4f36', null, 0, k);
      roof = cssColor(main, '#b5945c', 0.84, k); roofDk = cssColor(main, '#7e6238', 0.86, k * 0.86);
      roofLt = cssColor(main, '#d6b97c', 0.86, k); roofLine = cssColor(main, '#94764a', 0.86, 0.92);
      trim = '#5a3f29'; door = '#33251a'; win = '#2a2119'; lit = '#f0b55e'; beams = '#4f3824';
      break;
    case 'mud':
      wall = cssColor('#b98e62', null, 0, k); side = cssColor('#8d6a48', null, 0, k);
      roof = cssColor(main, '#a9825a', 0.8, k); roofDk = cssColor(main, '#7a5c40', 0.84, k * 0.88);
      roofLt = cssColor(main, '#d0ad80', 0.84, k); roofLine = cssColor('#8a6847', null, 0, 0.92);
      trim = '#e2cda6'; door = '#4c3523'; win = '#33281e'; lit = '#f2bf6a'; beams = '#6d5136';
      break;
    case 'sandstone':
      wall = cssColor('#d3bd95', null, 0, k); side = cssColor('#a08b69', null, 0, k);
      roof = cssColor(main, '#b7a17c', 0.46, k); roofDk = cssColor(main, '#7e6c50', 0.55, k * 0.86);
      roofLt = cssColor(main, '#e6d9bc', 0.5, k); roofLine = cssColor(main, '#8d7a5c', 0.55, 0.92);
      trim = '#efe3c9'; door = '#5b4632'; win = '#3a3229'; lit = '#f0c170'; beams = '#7c6a4c';
      break;
    case 'terracotta':
      // 고전 시대: 붉은 테라코타 기와가 주인공, 문명색은 은은한 기와빛 틴트로만 섞는다
      wall = cssColor('#dccfb5', null, 0, k); side = cssColor('#ad9a7c', null, 0, k);
      roof = cssColor(main, '#b85c3c', 0.82, k); roofDk = cssColor(main, '#7c3b27', 0.86, k * 0.88);
      roofLt = cssColor(main, '#e89a6c', 0.78, k); roofLine = cssColor(main, '#8f442c', 0.84, 0.92);
      trim = '#f0e6d0'; door = '#553b28'; win = '#2e3438'; lit = '#f4c66e'; beams = '#6d5640';
      break;
    case 'timber':
      wall = cssColor('#ddd2bc', null, 0, k); side = cssColor('#b3a288', null, 0, k);
      roof = cssColor(main, '#5b6070', 0.62, k); roofDk = cssColor(main, '#3b404c', 0.66, k * 0.86);
      roofLt = cssColor(main, '#dfe0dc', 0.68, k); roofLine = cssColor(main, '#434855', 0.64, 0.92);
      trim = '#4a3625'; door = '#4b321f'; win = '#2c3138'; lit = '#f2c571'; beams = '#4a3625';
      break;
    case 'stone':
      wall = cssColor('#b3ac9e', null, 0, k); side = cssColor('#827c70', null, 0, k);
      roof = cssColor(main, '#575d6c', 0.6, k); roofDk = cssColor(main, '#383d49', 0.64, k * 0.86);
      roofLt = cssColor(main, '#dbdcd8', 0.66, k); roofLine = cssColor(main, '#414653', 0.62, 0.92);
      trim = '#e1d7c2'; door = '#463222'; win = '#2b3037'; lit = '#f2c571'; beams = '#4a3625';
      break;
    case 'brick':
      wall = cssColor('#a2634b', null, 0, k); side = cssColor('#733f30', null, 0, k);
      roof = cssColor(main, '#4c5562', 0.62, k); roofDk = cssColor(main, '#303741', 0.66, k * 0.86);
      roofLt = cssColor(main, '#c9ced4', 0.68, k); roofLine = cssColor(main, '#363e49', 0.64, 0.92);
      trim = '#e4d6bd'; door = '#3b2a20'; win = '#2b3138'; lit = '#f2c163'; beams = '#5d4030';
      break;
    case 'palace':
      wall = cssColor('#d8c8a8', null, 0, k); side = cssColor('#a3906f', null, 0, k);
      roof = cssColor(main, '#5d9c8c', 0.56, k); roofDk = cssColor(main, '#3d6c62', 0.6, k * 0.86);
      roofLt = cssColor(main, '#d2e6d8', 0.56, k); roofLine = cssColor(main, '#48786d', 0.58, 0.92);
      trim = '#f2e7cf'; door = '#4f3a29'; win = '#3a3f42'; lit = '#f4c874'; beams = '#8d7c60';
      break;
    case 'industrial':
      wall = cssColor('#8e5442', null, 0, k); side = cssColor('#5f3428', null, 0, k);
      roof = cssColor(main, '#4d5057', 0.76, k); roofDk = cssColor(main, '#34373d', 0.8, k * 0.9);
      roofLt = cssColor(main, '#9aa0a8', 0.8, k); roofLine = cssColor('#3d4046', null, 0, 0.92);
      trim = '#cfc0a5'; door = '#33251e'; win = '#23282e'; lit = '#f0b659'; beams = '#5b3a2c';
      break;
    case 'modern':
      wall = cssColor('#c8b9a3', null, 0, k); side = cssColor('#9a8b77', null, 0, k);
      roof = '#8b8d8a'; roofDk = '#646763'; roofLt = '#e0d6c3'; roofLine = '#6f716e';
      trim = '#e8ddc9'; door = '#3c444b'; win = '#5a7b8d'; lit = '#f4d07a';
      break;
    case 'glass':
      wall = cssColor('#6f9bb1', null, 0, k); side = cssColor('#4a748b', null, 0, k);
      roof = cssColor(main, '#7b98a8', 0.72, k); roofDk = cssColor(main, '#3f6176', 0.74, k * 0.88);
      roofLt = cssColor(main, '#b9ddea', 0.66, k); roofLine = cssColor('#3e6075', null, 0, 0.95);
      trim = cssColor(main, '#a6bcc7', 0.56, k); door = '#2f3b44'; win = '#8fb9cc'; lit = '#f6d88e';
      glass = '#a8d0e0';
      break;
    case 'concrete':
    default:
      wall = cssColor('#b9bec2', null, 0, k); side = cssColor('#8a9197', null, 0, k);
      roof = '#8c949b'; roofDk = '#616970'; roofLt = cssColor(main, '#dde1e3', 0.8, k); roofLine = '#6b737a';
      trim = cssColor(main, '#e7eaec', 0.82, k); door = '#3c444b'; win = '#5d7f93'; lit = '#f2d07e';
      break;
  }
  return { wall, side, roof, roofDk, roofLt, roofLine, trim, door, win, lit, beams, glass, acc, accLt, accDk, shade };
}

/** 결정론적 건물 스펙 생성 (rng는 makeHashRng) */
function detailMakeBuilding(kind, col, rnd, opts = {}) {
  const spec = DETAIL_KIND_SPECS[kind] || DETAIL_KIND_SPECS.hut;
  const era = opts.era != null ? opts.era : 0;
  const landmark = opts.landmark === true || spec.landmark === true;
  // opts.bg: 실제 건물 주변의 배경 주택(작게) / opts.wMul·hMul·style: 실제 건물 변형용
  const lmK = (landmark ? 1.05 : 1) * (opts.bg ? 0.8 : 1) * (opts.scale || 1);
  const wM = opts.wMul || 1;
  const hM = (opts.hMul || 1) * (opts.bg ? 0.72 : 1);
  const w = spec.w * lmK * wM * (0.93 + rnd() * 0.14);
  const d = spec.d * lmK * wM * (0.93 + rnd() * 0.14);
  let h = spec.h * (0.94 + rnd() * 0.12) * hM;
  if (opts.bg && h > 0.42) h = 0.42;
  if (landmark && (spec.arch === 'tv' || spec.arch === 'glass' || spec.arch === 'tower')) h *= 1.07;
  const rh = spec.rh * (0.92 + rnd() * 0.16) * lmK * hM;
  const side = rnd() < 0.5 ? -1 : 1;
  const sk = spec.skewK != null ? spec.skewK : 0.12;
  const flatish = spec.arch === 'flat' || spec.arch === 'glass' || spec.arch === 'gable' || spec.arch === 'hip' || spec.arch === 'mud';
  const skew = flatish ? side * w * sk : 0;
  let style = opts.style || spec.style;
  if (!opts.style) {
    if (kind === 'warehouse') style = era === 4 ? 'timber' : 'brick';
    if (kind === 'watchtower' && era <= 1) style = 'sandstone';
  }
  const c = detailPalette(style, col, rnd());
  const b = {
    kind, arch: spec.arch, style, c, x: 0, y: 0, w, d, h, rh, skew, side,
    landmark, variant: 1 + Math.floor(rnd() * 997),
    cols: spec.cols || 0, floors: spec.floors || 0,
    litSeed: 1 + Math.floor(rnd() * 89), litCut: 5 + Math.floor(rnd() * 7),
    doorOff: (rnd() - 0.5) * 0.36,
    banner: spec.banner === true, clock: spec.clock === true, crenel: spec.crenel === true,
    dome: spec.dome === true, portico: spec.portico === true, gableWall: spec.gableWall === true,
    beams: spec.beams === true, dormer: spec.dormer === true, wideDoor: spec.wideDoor === true,
    band: spec.band === true, balconies: spec.balconies === true, gableStep: spec.gableStep === true,
    houseChimney: spec.houseChimney === true, chimney: false, chimX: 0, stacks: null, extraTop: 0, topExt: 0,
  };
  if (b.arch === 'gable') {
    if (b.houseChimney) b.chimney = true;
    else if (era >= 4 && b.style !== 'thatch' && rnd() < 0.6) b.chimney = true;
    if (b.chimney) b.chimX = (rnd() - 0.5) * w * 0.34 + skew * 0.5;
  }
  if (spec.stacks) {
    const nStack = landmark ? 2 : 1 + (rnd() < 0.55 ? 1 : 0);
    b.stacks = [];
    const stackH = (0.72 + rnd() * 0.22) * (landmark ? 1.05 : 1);
    const baseX = (rnd() < 0.5 ? -1 : 1) * w * 0.27;
    for (let k = 0; k < nStack; k++) {
      const sx = baseX + (k === 0 ? 0 : -baseX * 0.95) + (k ? (rnd() - 0.5) * 0.05 : 0);
      const sh = stackH * (k === 0 ? 1 : 0.86 + rnd() * 0.1);
      const yBase = -h - rh * 0.5 - d * 0.04;
      b.stacks.push({ x: sx, yBase, yTop: yBase - sh, w: 0.105, h: sh });
    }
    b.extraTop = stackH + 0.05;
  }
  if (b.arch === 'tv') b.extraTop = 0.36;
  if (b.arch === 'glass') b.extraTop = 0.17;
  if (b.arch === 'castle' || b.arch === 'church' || b.arch === 'tower') b.extraTop = 0.16;
  if (b.arch === 'columned' && b.dome) b.extraTop = 0.2;
  if (b.arch === 'dome') b.extraTop = 0.2;
  if (b.arch === 'windmill') b.extraTop = 0.24;
  b.topExt = h + rh + b.extraTop;
  return b;
}

/* ---- 3/4 탑뷰 박스 지오메트리 (공유 스크래치 _BOX: 호출 즉시 사용) ---- */
const _BOX = {
  flx: 0, fly: 0, frx: 0, fry: 0, blx: 0, bly: 0, brx: 0, bry: 0,
  ax: 0, ay: 0, bx: 0, by: 0, cx: 0, cy: 0, dx: 0, dy: 0, skew: 0, w: 0, d: 0, h: 0,
};

function boxGeom(w, d, h, skew) {
  const B = _BOX;
  const hw = w * 0.5;
  const hd = d * 0.5;
  B.w = w; B.d = d; B.h = h; B.skew = skew;
  B.flx = -hw; B.fly = hd; B.frx = hw; B.fry = hd;
  B.blx = -hw + skew; B.bly = -hd; B.brx = hw + skew; B.bry = -hd;
  B.ax = -hw; B.ay = hd - h; B.bx = hw; B.by = hd - h;
  B.cx = hw + skew; B.cy = -hd - h; B.dx = -hw + skew; B.dy = -hd - h;
  return B;
}

/** 접지 그림자 + 보이는 옆면/앞면 벽 + 아래 그늘. 지오메트리는 _BOX에 남는다. */
function drawBoxWalls(ctx, w, d, h, skew, c) {
  const B = boxGeom(w, d, h, skew);
  // 접지 그림자
  ctx.fillStyle = 'rgba(7,11,13,0.30)';
  ctx.beginPath();
  ctx.ellipse(skew * 0.35 + w * 0.07, d * 0.36, w * 0.6, d * 0.44, 0, 0, TAU);
  ctx.fill();
  // 옆면
  ctx.fillStyle = c.side;
  if (skew >= 0) pathQuad(ctx, B.frx, B.fry, B.brx, B.bry, B.cx, B.cy, B.bx, B.by);
  else pathQuad(ctx, B.flx, B.fly, B.blx, B.bly, B.dx, B.dy, B.ax, B.ay);
  ctx.fill();
  // 앞면
  ctx.fillStyle = c.wall;
  pathQuad(ctx, B.flx, B.fly, B.frx, B.fry, B.bx, B.by, B.ax, B.ay);
  ctx.fill();
  // 아래쪽 그늘 띠
  const sh = Math.min(h * 0.3, 0.1);
  ctx.fillStyle = c.shade;
  pathQuad(ctx, B.flx, B.fly, B.frx, B.fry, B.frx, B.fry - sh, B.flx, B.fly - sh);
  ctx.fill();
  return B;
}

/** 평지붕 상판 + 파라펫 테두리 (_BOX 사용) */
function drawFlatTop(ctx, b, thick) {
  const B = _BOX;
  const c = b.c;
  ctx.fillStyle = c.roof;
  pathQuad(ctx, B.dx, B.dy, B.cx, B.cy, B.bx, B.by, B.ax, B.ay);
  ctx.fill();
  // 윗면 안쪽 그늘(깊이감)
  ctx.fillStyle = c.roofDk;
  pathQuad(ctx, B.dx + (B.ax - B.dx) * 0.16, B.dy + (B.ay - B.dy) * 0.16 + 0.01,
    B.cx + (B.bx - B.cx) * 0.16, B.cy + (B.by - B.cy) * 0.16 + 0.01,
    B.bx + (B.cx - B.bx) * 0.16, B.by + (B.cy - B.by) * 0.16 - 0.01,
    B.ax + (B.dx - B.ax) * 0.16, B.ay + (B.dy - B.ay) * 0.16 - 0.01);
  ctx.fill();
  // 파라펫(앞/옆 테두리)
  ctx.strokeStyle = c.roofLt;
  ctx.lineWidth = thick || 0.045;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(B.dx, B.dy); ctx.lineTo(B.ax, B.ay); ctx.lineTo(B.bx, B.by); ctx.lineTo(B.cx, B.cy);
  ctx.stroke();
  if (c === b.c) {
    // 파라펫 앞쪽 밝은 면
    ctx.strokeStyle = c.wall;
    ctx.lineWidth = (thick || 0.045) * 0.55;
    ctx.beginPath();
    ctx.moveTo(B.ax, B.ay - 0.008); ctx.lineTo(B.bx, B.by - 0.008); ctx.lineTo(B.cx, B.cy - 0.008);
    ctx.stroke();
  }
}

/** 맞배지붕 (thatch는 두툼한 처마, 기와/슬레이트는 줄무늬). _BOX 사용. */
function drawGableRoof(ctx, b, fine) {
  const B = _BOX;
  const c = b.c;
  const hw = B.w * 0.5;
  const hd = B.d * 0.5;
  const h = B.h;
  const skew = B.skew;
  const ow = b.style === 'thatch' ? 0.075 : 0.05;
  const rh = b.rh;
  const ridgeY = -h - rh;
  const rlx = -hw + skew * 0.5 + ow * 0.15;
  const rrx = hw + skew * 0.5 - ow * 0.15;
  const eax = -hw - ow;
  const eay = hd - h + ow * 0.62;
  const ebx = hw + ow;
  const eby = hd - h + ow * 0.62;
  // 처마 밑 그늘
  ctx.fillStyle = c.shade;
  pathRect(ctx, -hw, hd - h, hw * 2, 0.035);
  ctx.fill();
  // 보이는 박공면(삼각형)
  if (skew >= 0) {
    if (b.gableWall) {
      ctx.fillStyle = c.wall;
      pathTri(ctx, ebx, eby, B.cx + ow, B.cy, rrx, ridgeY); ctx.fill();
      if (b.beams && fine) {
        ctx.strokeStyle = c.beams; ctx.lineWidth = 0.024; ctx.lineCap = 'butt';
        ctx.beginPath();
        ctx.moveTo(B.cx + ow - 0.012, B.cy + 0.02); ctx.lineTo(B.cx + ow - 0.012, ridgeY + (B.cy - ridgeY) * 0.45);
        ctx.moveTo((ebx + rrx) * 0.5, (eby + ridgeY) * 0.5 + 0.01); ctx.lineTo(rrx - 0.012, ridgeY + 0.045);
        ctx.stroke();
      }
    } else {
      ctx.fillStyle = c.roofDk;
      pathTri(ctx, ebx, eby, B.cx + ow, B.cy, rrx, ridgeY); ctx.fill();
    }
  } else if (b.gableWall) {
    ctx.fillStyle = c.wall;
    pathTri(ctx, eax, eay, B.dx - ow, B.dy, rlx, ridgeY); ctx.fill();
    if (b.beams && fine) {
      ctx.strokeStyle = c.beams; ctx.lineWidth = 0.024; ctx.lineCap = 'butt';
      ctx.beginPath();
      ctx.moveTo(B.dx - ow + 0.012, B.dy + 0.02); ctx.lineTo(B.dx - ow + 0.012, ridgeY + (B.dy - ridgeY) * 0.45);
      ctx.moveTo((eax + rlx) * 0.5, (eay + ridgeY) * 0.5 + 0.01); ctx.lineTo(rlx + 0.012, ridgeY + 0.045);
      ctx.stroke();
    }
  } else {
    ctx.fillStyle = c.roofDk;
    pathTri(ctx, eax, eay, B.dx - ow, B.dy, rlx, ridgeY); ctx.fill();
  }
  // 앞 경사면
  ctx.fillStyle = c.roof;
  pathQuad(ctx, eax, eay, ebx, eby, rrx, ridgeY, rlx, ridgeY);
  ctx.fill();
  // 기와/슬레이트 줄무늬
  if (fine && b.style !== 'thatch') {
    ctx.strokeStyle = c.roofLine;
    ctx.lineWidth = 0.014;
    ctx.lineCap = 'butt';
    ctx.beginPath();
    for (let r = 1; r <= 2; r++) {
      const t = r / 3;
      ctx.moveTo(lerp(eax, rlx, t), lerp(eay, ridgeY, t));
      ctx.lineTo(lerp(ebx, rrx, t), lerp(eby, ridgeY, t));
    }
    ctx.stroke();
  }
  if (b.style === 'thatch') {
    // 처마 프린지 + 이엉 결
    ctx.strokeStyle = c.roofDk;
    ctx.lineWidth = 0.03;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(eax + 0.01, eay); ctx.lineTo(ebx - 0.01, eby);
    ctx.stroke();
    if (fine) {
      ctx.lineWidth = 0.016;
      ctx.beginPath();
      for (let r = 0; r < 3; r++) {
        const u = 0.2 + r * 0.3;
        const x0 = lerp(eax, ebx, u);
        const x1 = lerp(rlx, rrx, u);
        ctx.moveTo(lerp(x0, x1, 0.26), lerp(eay, ridgeY, 0.26));
        ctx.lineTo(lerp(x0, x1, 0.74), lerp(eay, ridgeY, 0.74));
      }
      ctx.stroke();
    }
  }
  // 용마루
  ctx.strokeStyle = c.roofLt;
  ctx.lineWidth = b.style === 'thatch' ? 0.045 : 0.028;
  ctx.beginPath(); ctx.moveTo(rlx, ridgeY); ctx.lineTo(rrx, ridgeY); ctx.stroke();
  if (b.style === 'thatch') {
    ctx.strokeStyle = c.roofDk;
    ctx.lineWidth = 0.018;
    ctx.beginPath(); ctx.moveTo(rlx, ridgeY + 0.028); ctx.lineTo(rrx, ridgeY + 0.028); ctx.stroke();
  }
  // 처마 끝선
  if (fine) {
    ctx.strokeStyle = b.style === 'thatch' ? c.roofDk : 'rgba(16,20,24,0.30)';
    ctx.lineWidth = 0.016;
    ctx.beginPath(); ctx.moveTo(eax, eay); ctx.lineTo(ebx, eby); ctx.stroke();
  }
}

/** 우진각(힙)지붕. _BOX 사용. */
function drawHipRoof(ctx, b, fine) {
  const B = _BOX;
  const c = b.c;
  const hw = B.w * 0.5;
  const hd = B.d * 0.5;
  const h = B.h;
  const skew = B.skew;
  const ow = 0.05;
  const rh = b.rh;
  const ridgeY = -h - rh;
  const cxm = skew * 0.5;
  const half = Math.max(0.015, hw - B.d * 0.56) - ow * 0.4;
  const rlx = cxm - half;
  const rrx = cxm + half;
  const eax = -hw - ow;
  const eay = hd - h + ow * 0.62;
  const ebx = hw + ow;
  const eby = hd - h + ow * 0.62;
  ctx.fillStyle = c.shade;
  pathRect(ctx, -hw, hd - h, hw * 2, 0.035);
  ctx.fill();
  if (skew >= 0) {
    ctx.fillStyle = c.roofDk;
    pathTri(ctx, ebx, eby, B.cx + ow, B.cy, rrx, ridgeY); ctx.fill();
  } else {
    ctx.fillStyle = c.roofDk;
    pathTri(ctx, eax, eay, B.dx - ow, B.dy, rlx, ridgeY); ctx.fill();
  }
  ctx.fillStyle = c.roof;
  pathQuad(ctx, eax, eay, ebx, eby, rrx, ridgeY, rlx, ridgeY); ctx.fill();
  if (fine) {
    ctx.strokeStyle = c.roofLine;
    ctx.lineWidth = 0.014;
    ctx.beginPath();
    ctx.moveTo(lerp(eax, rlx, 0.5), lerp(eay, ridgeY, 0.5));
    ctx.lineTo(lerp(ebx, rrx, 0.5), lerp(eby, ridgeY, 0.5));
    ctx.stroke();
  }
  ctx.strokeStyle = c.roofLt;
  ctx.lineWidth = 0.03;
  ctx.beginPath(); ctx.moveTo(rlx, ridgeY); ctx.lineTo(rrx, ridgeY); ctx.stroke();
}

/** 스프라이트 굽기 중 로컬 좌표 → 도시 중심 기준 좌표 (현재 CTM 역산, 실패 시 폴백) */
function bakePoint(ctx, x, y) {
  const B = _detailBake;
  if (typeof ctx.getTransform === 'function') {
    try {
      const m = ctx.getTransform();
      if (m && Math.abs(m.a) > 1e-6) return { x: x + m.e / m.a + B.minX, y: y + m.f / m.a + B.minY };
    } catch (e) { /* ignore */ }
  }
  return { x: x + B.tx, y: y + B.ty };
}

/** 작은 깃발(깃대 + 두 겹 펄럭이는 페넌트). x,y는 깃대 밑동. 스프라이트 굽기 중에는 기록만 한다. */
function drawFlag(ctx, x, y, poleH, size, colorA, colorB, animT, animate, phase) {
  const ph = phase || 0;
  if (_detailBake) {
    const pt = bakePoint(ctx, x, y);
    _detailBake.flags.push({ x: pt.x, y: pt.y, poleH, size, colA: colorA, colB: colorB, phase: ph });
    return;
  }
  ctx.strokeStyle = 'rgba(30,22,16,0.92)';
  ctx.lineWidth = Math.max(0.018, size * 0.14);
  ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y - poleH); ctx.stroke();
  const topX = x;
  const topY = y - poleH;
  const fw = size * 2.0;
  const fh = size * 1.05;
  const wv = animate ? Math.sin(animT * 5 + ph) * 0.2 : 0.08;
  ctx.fillStyle = colorB;
  ctx.beginPath();
  ctx.moveTo(topX, topY);
  ctx.quadraticCurveTo(topX + fw * 0.5, topY - fh * 0.22 + wv * fh, topX + fw, topY + fh * 0.04 + wv * fh * 0.5);
  ctx.lineTo(topX + fw * 0.82, topY + fh);
  ctx.quadraticCurveTo(topX + fw * 0.42, topY + fh * 0.8 - wv * fh * 0.8, topX, topY + fh);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = colorA;
  ctx.beginPath();
  ctx.moveTo(topX, topY);
  ctx.quadraticCurveTo(topX + fw * 0.25, topY - fh * 0.1 + wv * fh, topX + fw * 0.52, topY + fh * 0.03 + wv * fh * 0.6);
  ctx.lineTo(topX + fw * 0.43, topY + fh * 0.92);
  ctx.quadraticCurveTo(topX + fw * 0.2, topY + fh * 0.76 - wv * fh * 0.6, topX, topY + fh);
  ctx.closePath();
  ctx.fill();
}

/** 굴뚝: yBase는 지붕 속 밑동, 위로 h */
function drawChimney(ctx, x, yBase, w, h, c) {
  ctx.fillStyle = c.side;
  pathRect(ctx, x - w * 0.5, yBase - h, w, h); ctx.fill();
  ctx.fillStyle = c.wall;
  pathRect(ctx, x - w * 0.5, yBase - h, w * 0.66, h); ctx.fill();
  ctx.fillStyle = c.roofDk;
  pathRect(ctx, x - w * 0.6, yBase - h - 0.026, w * 1.2, 0.036); ctx.fill();
  if (w > 0.055) {
    ctx.fillStyle = c.door;
    pathRect(ctx, x - w * 0.24, yBase - h + 0.004, w * 0.48, 0.022); ctx.fill();
  }
}

/** 공장 굴뚝(원뿔대) */
function drawStack(ctx, x, yBase, yTop, w, c, fine) {
  ctx.fillStyle = c.wall;
  pathQuad(ctx, x - w * 0.5, yBase, x + w * 0.5, yBase, x + w * 0.36, yTop, x - w * 0.36, yTop); ctx.fill();
  ctx.fillStyle = c.side;
  pathQuad(ctx, x + w * 0.1, yBase, x + w * 0.5, yBase, x + w * 0.36, yTop, x + w * 0.08, yTop); ctx.fill();
  ctx.fillStyle = c.roofDk;
  pathRect(ctx, x - w * 0.42, yTop - 0.012, w * 0.84, 0.045); ctx.fill();
  if (fine) {
    ctx.fillStyle = c.trim;
    const hh = yBase - yTop;
    pathRect(ctx, x - w * 0.44, yBase - hh * 0.46, w * 0.88, 0.016); ctx.fill();
    pathRect(ctx, x - w * 0.42, yBase - hh * 0.7, w * 0.84, 0.014); ctx.fill();
  }
}

/** 경사진 옆면 위의 평행사변형 (창/패널). u: 앞(0)→뒤(1), v: 위(0)→아래(1) */
function sideQuad(ctx, w, d, h, skew, u0, u1, v0, v1, fill) {
  const sx0 = skew >= 0 ? w * 0.5 : -w * 0.5;
  const xA = sx0 + skew * u0;
  const xB = sx0 + skew * u1;
  const tA = lerp(d * 0.5, -d * 0.5, u0);
  const tB = lerp(d * 0.5, -d * 0.5, u1);
  const yT0 = tA - h;
  const yB0 = tA;
  const yT1 = tB - h;
  const yB1 = tB;
  ctx.fillStyle = fill;
  pathQuad(ctx, xA, lerp(yT0, yB0, v0), xB, lerp(yT1, yB1, v0), xB, lerp(yT1, yB1, v1), xA, lerp(yT0, yB0, v1));
  ctx.fill();
}

/** 시대별 박공집(초가/기와/목골조/석조/벽돌 타운하우스/길드/창고) */
function drawDetailGable(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const skew = b.skew;
  const B = drawBoxWalls(ctx, w, d, h, skew, c);
  const yb = B.fly;
  const yt = B.ay;
  // 1) 포르티코(고전 빌라): 기둥 2개 + 작은 박공
  if (b.portico) {
    const py0 = yt + h * 0.24;
    const px0 = Math.min(w * 0.2, 0.155);
    ctx.fillStyle = c.trim;
    pathRect(ctx, -px0 - 0.03, py0, 0.06, yb - py0); ctx.fill();
    pathRect(ctx, px0 - 0.03, py0, 0.06, yb - py0); ctx.fill();
    ctx.fillStyle = c.shade;
    pathRect(ctx, -px0 + 0.012, py0, 0.018, yb - py0); ctx.fill();
    pathRect(ctx, px0 + 0.012, py0, 0.018, yb - py0); ctx.fill();
    ctx.fillStyle = c.roofDk;
    pathTri(ctx, -px0 - 0.07, py0 + 0.012, px0 + 0.07, py0 + 0.012, 0, py0 - 0.125); ctx.fill();
    ctx.fillStyle = c.roof;
    pathTri(ctx, -px0 - 0.055, py0 + 0.004, px0 + 0.01, py0 + 0.004, 0, py0 - 0.112); ctx.fill();
    ctx.strokeStyle = c.roofLt; ctx.lineWidth = 0.02;
    ctx.beginPath(); ctx.moveTo(-px0 - 0.04, py0); ctx.lineTo(0, py0 - 0.108); ctx.lineTo(px0 + 0.02, py0); ctx.stroke();
  }
  // 2) 목골조/석재·벽돌 모서리
  const twoFloors = h >= 0.385 || b.floors >= 2 || b.style === 'timber' || b.style === 'brick' || b.style === 'industrial';
  if (b.beams) {
    ctx.strokeStyle = c.beams;
    ctx.lineWidth = 0.022;
    ctx.lineCap = 'butt';
    ctx.beginPath();
    ctx.moveTo(-w * 0.5 + 0.015, yb); ctx.lineTo(-w * 0.5 + 0.015, yt + 0.01);
    ctx.moveTo(w * 0.5 - 0.015, yb); ctx.lineTo(w * 0.5 - 0.015, yt + 0.01);
    ctx.moveTo(-w * 0.5 + 0.015, yt + h * 0.5); ctx.lineTo(w * 0.5 - 0.015, yt + h * 0.5);
    ctx.moveTo(-w * 0.5 + 0.02, yb - 0.01); ctx.lineTo(-w * 0.06, yt + h * 0.52);
    ctx.moveTo(w * 0.5 - 0.02, yb - 0.01); ctx.lineTo(w * 0.08, yt + h * 0.52);
    ctx.moveTo(-w * 0.5 + 0.06, yt + h * 0.52); ctx.lineTo(-w * 0.3, yt + 0.02);
    ctx.moveTo(w * 0.5 - 0.06, yt + h * 0.52); ctx.lineTo(w * 0.3, yt + 0.02);
    ctx.stroke();
  } else if (fine && (b.style === 'brick' || b.style === 'stone' || b.style === 'terracotta')) {
    ctx.fillStyle = c.trim;
    for (let k = 0; k < 3; k++) {
      const yy = yt + h * (0.1 + k * 0.3);
      pathRect(ctx, -w * 0.5, yy, 0.032, h * 0.1); ctx.fill();
      pathRect(ctx, w * 0.5 - 0.032, yy, 0.032, h * 0.1); ctx.fill();
    }
  }
  // 3) 문
  const dw = b.wideDoor ? w * 0.34 : Math.min(w * 0.2, 0.105);
  const dh = b.wideDoor ? Math.min(h * 0.8, 0.21) : Math.min(h * 0.54, 0.15);
  const dxc = b.wideDoor ? 0 : b.doorOff * w * 0.85;
  ctx.fillStyle = c.trim;
  pathRect(ctx, dxc - dw * 0.5 - 0.012, yb - dh - 0.016, dw + 0.024, dh + 0.012); ctx.fill();
  ctx.fillStyle = c.door;
  pathRect(ctx, dxc - dw * 0.5, yb - dh, dw, dh); ctx.fill();
  if (b.wideDoor) {
    ctx.strokeStyle = c.trim;
    ctx.lineWidth = 0.016;
    ctx.beginPath();
    ctx.moveTo(0, yb - dh); ctx.lineTo(0, yb);
    ctx.moveTo(-dw * 0.25, yb - dh); ctx.lineTo(-dw * 0.25, yb);
    ctx.moveTo(dw * 0.25, yb - dh); ctx.lineTo(dw * 0.25, yb);
    ctx.stroke();
  } else if (fine) {
    ctx.fillStyle = c.roofLt;
    ctx.beginPath(); ctx.arc(dxc + dw * 0.24, yb - dh * 0.5, 0.012, 0, TAU); ctx.fill();
  }
  // 4) 창문 (1~2층)
  const rows = twoFloors ? 2 : 1;
  const ww = Math.min(w * 0.115, 0.068);
  const wh = Math.min(h * (twoFloors ? 0.19 : 0.24), 0.082);
  let wi = 0;
  for (let r = 0; r < rows; r++) {
    const wy = r === 0 ? yt + h * 0.15 : yt + h * 0.56;
    for (let s = -1; s <= 1; s++) {
      if (s === 0) {
        if (rows === 2 && r === 1) continue;
        if (w < 0.56 || b.wideDoor) continue;
      }
      const wx = s * w * 0.29 - ww * 0.5;
      if (r === rows - 1 && Math.abs(s * w * 0.29 - dxc) < dw * 0.5 + ww * 0.62) continue;
      ctx.fillStyle = c.trim;
      pathRect(ctx, wx - 0.011, wy - 0.011, ww + 0.022, wh + 0.022); ctx.fill();
      const lit = ((wi * 17 + b.litSeed) % 29) < b.litCut;
      ctx.fillStyle = lit ? c.lit : c.win;
      pathRect(ctx, wx, wy, ww, wh); ctx.fill();
      if (fine) {
        ctx.strokeStyle = c.trim;
        ctx.lineWidth = 0.01;
        ctx.beginPath();
        ctx.moveTo(wx + ww * 0.5, wy); ctx.lineTo(wx + ww * 0.5, wy + wh);
        ctx.moveTo(wx, wy + wh * 0.5); ctx.lineTo(wx + ww, wy + wh * 0.5);
        ctx.stroke();
      }
      wi++;
    }
  }
  // 5) 지붕
  drawGableRoof(ctx, b, fine);
  const ridgeY = -h - rh;
  // 6) 계단식 박공(근세 타운하우스)
  if (b.gableStep && skew > 0) {
    ctx.fillStyle = c.trim;
    for (let k = 0; k < 3; k++) {
      const t = 0.2 + k * 0.25;
      const bx0 = w * 0.5 + 0.05 - t * w * 0.4;
      const by0 = lerp(-d * 0.5 - h, ridgeY, t * 0.72) - 0.025;
      pathRect(ctx, bx0 - 0.032, by0, 0.064, 0.05); ctx.fill();
    }
  }
  // 7) 다락방 창(돔머)
  if (b.dormer) {
    const dx0 = skew * 0.3 + w * 0.06;
    const dy0 = -h - rh * 0.42;
    ctx.fillStyle = c.wall;
    pathRect(ctx, dx0 - 0.08, dy0 - 0.07, 0.16, 0.13); ctx.fill();
    ctx.fillStyle = c.roofDk;
    pathTri(ctx, dx0 - 0.1, dy0 - 0.06, dx0 + 0.1, dy0 - 0.06, dx0, dy0 - 0.2); ctx.fill();
    ctx.fillStyle = c.win;
    pathRect(ctx, dx0 - 0.042, dy0 - 0.045, 0.084, 0.08); ctx.fill();
  }
  // 8) 굴뚝
  if (b.chimney) drawChimney(ctx, b.chimX, ridgeY + rh * 0.3, 0.07, 0.15, c);
  // 9) 깃발(길드/공공 건물)
  if (b.banner) drawFlag(ctx, w * 0.5 * (skew >= 0 ? 1 : -1) * 0.72 + skew * 0.5, ridgeY + 0.02, 0.23, 0.052, c.acc, c.accLt, animT, animate, b.variant * 0.1);
}

/** 우진각 고대 석조 가옥 */
function drawDetailHip(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const skew = b.skew;
  const B = drawBoxWalls(ctx, w, d, h, skew, c);
  const yb = B.fly;
  const yt = B.ay;
  // 문
  const dw = Math.min(w * 0.2, 0.1);
  const dh = Math.min(h * 0.56, 0.15);
  const dxc = b.doorOff * w * 0.8;
  ctx.fillStyle = c.trim;
  pathRect(ctx, dxc - dw * 0.5 - 0.013, yb - dh - 0.016, dw + 0.026, dh + 0.012); ctx.fill();
  ctx.fillStyle = c.door;
  pathRect(ctx, dxc - dw * 0.5, yb - dh, dw, dh); ctx.fill();
  // 작은 창 2개
  const ww = 0.06;
  const wh = Math.min(h * 0.22, 0.062);
  const wy = yt + h * 0.24;
  for (let s = -1; s <= 1; s++) {
    const wx = s * w * 0.3 - ww * 0.5;
    if (Math.abs(s * w * 0.3 - dxc) < dw * 0.5 + ww * 0.8) continue;
    ctx.fillStyle = c.trim;
    pathRect(ctx, wx - 0.01, wy - 0.01, ww + 0.02, wh + 0.02); ctx.fill();
    ctx.fillStyle = ((s + 1) * 7 + b.litSeed) % 29 < b.litCut ? c.lit : c.win;
    pathRect(ctx, wx, wy, ww, wh); ctx.fill();
  }
  drawHipRoof(ctx, b, fine);
  // 처마 밝은 띠
  ctx.strokeStyle = c.trim;
  ctx.lineWidth = 0.022;
  ctx.beginPath(); ctx.moveTo(-w * 0.5 - 0.03, B.ay + 0.012); ctx.lineTo(w * 0.5 + 0.03, B.by + 0.012); ctx.stroke();
  if (b.chimney) drawChimney(ctx, b.chimX * 0.7, -h - b.rh * 0.55, 0.06, 0.12, c);
}

/** 고대 흙벽집: 평지붕 + 파라펫 + 차양 + 작은 창 */
function drawDetailMud(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const skew = b.skew;
  const B = drawBoxWalls(ctx, w, d, h, skew, c);
  const yb = B.fly;
  const yt = B.ay;
  // 흙벽 결
  if (fine) {
    ctx.strokeStyle = c.roofLine;
    ctx.lineWidth = 0.012;
    ctx.beginPath();
    ctx.moveTo(-w * 0.32, yt + h * 0.3); ctx.lineTo(-w * 0.24, yt + h * 0.36);
    ctx.moveTo(w * 0.18, yt + h * 0.68); ctx.lineTo(w * 0.28, yt + h * 0.62);
    ctx.stroke();
  }
  drawFlatTop(ctx, b, 0.05);
  // 옥상 계단실/환기구
  ctx.fillStyle = c.wall;
  pathRect(ctx, -w * 0.18, B.dy - 0.02, w * 0.26, 0.075); ctx.fill();
  ctx.fillStyle = c.roofLt;
  pathRect(ctx, -w * 0.2, B.dy - 0.032, w * 0.3, 0.018); ctx.fill();
  ctx.fillStyle = c.side;
  pathRect(ctx, w * 0.08, B.dy - 0.02, w * 0.07, 0.075); ctx.fill();
  // 천 차양(문명색) + 문
  const awx = b.doorOff * w * 0.8;
  const dh = Math.min(h * 0.54, 0.14);
  const dw = Math.min(w * 0.15, 0.09);
  ctx.fillStyle = c.acc;
  pathQuad(ctx, awx - w * 0.11, yt + 0.025, awx + w * 0.16, yt + 0.025, awx + w * 0.19, yt + 0.1, awx - w * 0.14, yt + 0.1); ctx.fill();
  ctx.strokeStyle = c.accDk; ctx.lineWidth = 0.014;
  ctx.beginPath(); ctx.moveTo(awx - w * 0.14, yt + 0.1); ctx.lineTo(awx + w * 0.19, yt + 0.1); ctx.stroke();
  ctx.fillStyle = c.door;
  pathRect(ctx, awx - dw * 0.2, yb - dh, dw, dh); ctx.fill();
  // 창 1~2개
  const ww = 0.058;
  const wh = Math.min(h * 0.22, 0.06);
  const wy = yt + h * 0.44;
  for (let s = -1; s <= 1; s += 2) {
    const wx = s * w * 0.3 - ww * 0.5;
    if (Math.abs(s * w * 0.3 - (awx - dw * 0.2 + dw * 0.5)) < 0.1) continue;
    ctx.fillStyle = c.trim;
    pathRect(ctx, wx - 0.01, wy - 0.01, ww + 0.02, wh + 0.02); ctx.fill();
    ctx.fillStyle = ((s + 2) * 5 + b.litSeed) % 29 < b.litCut ? c.lit : c.win;
    pathRect(ctx, wx, wy, ww, wh); ctx.fill();
  }
}

/** 현대 중·고층(콘크리트/아파트/오피스): 창 그리드 + 발코니/가로 띠 창 + 옥상 설비 */
function drawDetailFlatModern(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const skew = b.skew;
  const B = drawBoxWalls(ctx, w, d, h, skew, c);
  const yb = B.fly;
  const yt = B.ay;
  const floors = b.floors || 5;
  const cols = b.cols || 3;
  const padX = w * 0.14;
  const padTop = Math.max(0.05, h * 0.08);
  const padBot = Math.min(h * 0.14, 0.13);
  const gh = (h - padTop - padBot) / floors;
  // 앞면 창
  if (b.band) {
    // 사무실: 가로 띠 창 + 군데군데 불 켜진 칸
    const bw = w - padX * 1.2;
    for (let f = 0; f < floors; f++) {
      const y = yt + padTop + f * gh + gh * 0.2;
      ctx.fillStyle = c.win;
      pathRect(ctx, -w * 0.5 + padX * 0.6, y, bw, gh * 0.54); ctx.fill();
      for (let k = 0; k < cols; k++) {
        if (((f * 5 + k * 11 + b.litSeed) % 23) >= b.litCut) continue;
        ctx.fillStyle = c.lit;
        pathRect(ctx, -w * 0.5 + padX * 0.6 + (k + 0.12) * (bw / cols), y + gh * 0.05, (bw / cols) * 0.74, gh * 0.44); ctx.fill();
      }
    }
  } else {
    const gw = (w - padX * 2) / cols;
    for (let f = 0; f < floors; f++) {
      const y = yt + padTop + f * gh + gh * 0.16;
      for (let k = 0; k < cols; k++) {
        const x = -w * 0.5 + padX + k * gw + gw * 0.16;
        const lit = ((f * 5 + k * 17 + b.litSeed * 3) % 29) < b.litCut;
        ctx.fillStyle = lit ? c.lit : c.win;
        pathRect(ctx, x, y, gw * 0.68, gh * (b.balconies ? 0.5 : 0.62)); ctx.fill();
        if (fine && !lit && ((f + k) % 3 === 0)) {
          ctx.fillStyle = c.roofLt;
          pathRect(ctx, x, y, gw * 0.2, gh * 0.56); ctx.fill();
        }
      }
      if (b.balconies) {
        ctx.fillStyle = c.trim;
        pathRect(ctx, -w * 0.5 + padX * 0.55, yt + padTop + (f + 1) * gh - gh * 0.12, w - padX * 1.1, gh * 0.1); ctx.fill();
        ctx.fillStyle = c.roofDk;
        pathRect(ctx, -w * 0.5 + padX * 0.55, yt + padTop + (f + 1) * gh - gh * 0.03, w - padX * 1.1, 0.012); ctx.fill();
      }
    }
  }
  // 옆면 창 (비스듬한 평행사변형)
  for (let f = 0; f < floors; f++) {
    const v0 = (padTop + f * gh + gh * 0.2) / h;
    const v1 = (padTop + f * gh + gh * 0.72) / h;
    if (v1 > 0.93) continue;
    const lit = ((f * 7 + b.litSeed) % 23) < b.litCut;
    sideQuad(ctx, w, d, h, skew, 0.2, 0.5, v0, v1, lit ? c.lit : c.win);
    if (fine) sideQuad(ctx, w, d, h, skew, 0.66, 0.86, v0, v1, c.win);
  }
  if (b.band) {
    // 문명색 크라운 띠
    ctx.fillStyle = c.acc;
    pathRect(ctx, -w * 0.5, yt + 0.004, w, Math.max(0.03, h * 0.035)); ctx.fill();
  }
  // 로비/현관
  const dw = Math.min(w * 0.3, 0.15);
  const dh = Math.min(0.14, h * 0.24);
  ctx.fillStyle = c.trim;
  pathRect(ctx, -dw * 0.5 - 0.016, yb - dh - 0.018, dw + 0.032, dh + 0.018); ctx.fill();
  ctx.fillStyle = c.door;
  pathRect(ctx, -dw * 0.5, yb - dh, dw, dh); ctx.fill();
  ctx.fillStyle = c.lit;
  pathRect(ctx, -dw * 0.5 + 0.014, yb - dh + 0.014, dw - 0.028, dh * 0.5); ctx.fill();
  // 옥상
  drawFlatTop(ctx, b, 0.045);
  // 옥상 설비(급수탱크/계단실/안테나)
  const rx0 = skew * 0.3 + w * 0.06;
  const ry0 = -h - 0.02;
  ctx.fillStyle = c.wall;
  pathRect(ctx, rx0 - 0.09, ry0 - 0.09, 0.17, 0.085); ctx.fill();
  ctx.fillStyle = c.side;
  pathRect(ctx, rx0 - 0.09, ry0 - 0.03, 0.17, 0.025); ctx.fill();
  ctx.fillStyle = c.roofDk;
  pathRect(ctx, rx0 - 0.09, ry0 - 0.1, 0.17, 0.022); ctx.fill();
  if (fine || b.landmark) {
    ctx.strokeStyle = c.roofLine;
    ctx.lineWidth = 0.022;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(rx0 - w * 0.24, ry0 - 0.04); ctx.lineTo(rx0 - w * 0.24, ry0 - 0.24); ctx.stroke();
    const bl = animate ? Math.sin(animT * 2.4 + b.variant) > -0.2 : true;
    ctx.fillStyle = bl ? '#e8604f' : '#8a3f37';
    ctx.beginPath(); ctx.arc(rx0 - w * 0.24, ry0 - 0.25, 0.022, 0, TAU); ctx.fill();
  }
}

/** 현대 유리 타워: 반사 띠 + 창 그리드 + 불 켜진 사무실 + 문명색 크라운 + 안테나 */
function drawDetailGlass(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const skew = b.skew;
  const B = drawBoxWalls(ctx, w, d, h, skew, c);
  const yb = B.fly;
  const yt = B.ay;
  const floors = b.floors || 9;
  const cols = b.cols || 4;
  const padX = w * 0.1;
  const padTop = 0.05;
  const padBot = Math.min(0.16, h * 0.16);
  const gw = (w - padX * 2) / cols;
  const gh = (h - padTop - padBot) / floors;
  // 반사 하이라이트 세로 띠(뒤)
  ctx.fillStyle = c.glass;
  pathRect(ctx, -w * 0.5 + padX + gw * 0.92, yt + padTop, gw * 0.9, h - padTop - padBot); ctx.fill();
  pathRect(ctx, -w * 0.5 + padX + gw * (cols - 1.35), yt + padTop, gw * 0.55, h - padTop - padBot); ctx.fill();
  // 유리 패널 + 불 켜진 칸
  for (let f = 0; f < floors; f++) {
    const y = yt + padTop + f * gh;
    for (let k = 0; k < cols; k++) {
      const x = -w * 0.5 + padX + k * gw;
      ctx.fillStyle = ((f * 7 + k * 13 + b.litSeed * 5) % 31) < b.litCut ? c.lit : c.win;
      pathRect(ctx, x + 0.008, y + 0.01, gw - 0.016, gh - 0.02); ctx.fill();
    }
  }
  // 창틀(멀리언): 가로/세로
  ctx.strokeStyle = c.roofLine;
  ctx.lineWidth = 0.014;
  ctx.lineCap = 'butt';
  ctx.beginPath();
  for (let f = 0; f <= floors; f++) {
    const y = yt + padTop + f * gh;
    ctx.moveTo(-w * 0.5 + padX - 0.008, y); ctx.lineTo(w * 0.5 - padX + 0.008, y);
  }
  for (let k = 0; k <= cols; k++) {
    const x = -w * 0.5 + padX + k * gw;
    ctx.moveTo(x, yt + padTop); ctx.lineTo(x, yb - padBot);
  }
  ctx.stroke();
  // 옆면 유리 (파란 평행사변형 + 불 켜진 칸)
  for (let f = 0; f < floors; f++) {
    const v0 = (padTop + f * gh + gh * 0.1) / h;
    const v1 = (padTop + f * gh + gh * 0.84) / h;
    if (v1 > 0.94) continue;
    sideQuad(ctx, w, d, h, skew, 0.08, 0.86, v0, v1, c.side);
    if (((f * 5 + b.litSeed) % 31) < b.litCut) sideQuad(ctx, w, d, h, skew, 0.16, 0.5, v0, v1, c.lit);
    else sideQuad(ctx, w, d, h, skew, 0.1, 0.42, v0, v1, c.wall);
  }
  // 크라운(문명색) + 옥상
  ctx.fillStyle = c.acc;
  pathRect(ctx, -w * 0.5, yt - 0.003, w, Math.max(0.038, h * 0.032)); ctx.fill();
  drawFlatTop(ctx, b, 0.04);
  // 로비
  const dw = Math.min(w * 0.4, 0.2);
  const dh = Math.min(0.15, h * 0.15);
  ctx.fillStyle = c.trim;
  pathRect(ctx, -dw * 0.5 - 0.014, yb - dh - 0.02, dw + 0.028, dh + 0.014); ctx.fill();
  ctx.fillStyle = c.door;
  pathRect(ctx, -dw * 0.5, yb - dh, dw, dh); ctx.fill();
  ctx.fillStyle = c.lit;
  pathRect(ctx, -dw * 0.5 + 0.016, yb - dh + 0.02, dw * 0.4, dh * 0.6); ctx.fill();
  ctx.fillStyle = c.glass;
  pathRect(ctx, 0.02, yb - dh + 0.02, dw * 0.4, dh * 0.6); ctx.fill();
  // 안테나 + 항공 장애등
  const mx = skew * 0.5;
  ctx.strokeStyle = c.roofLine;
  ctx.lineWidth = 0.026;
  ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(mx, -h); ctx.lineTo(mx, -h - 0.17); ctx.stroke();
  const bl = animate ? Math.sin(animT * 2.6 + b.variant) > -0.3 : true;
  ctx.fillStyle = bl ? '#e8604f' : '#8a3f37';
  ctx.beginPath(); ctx.arc(mx, -h - 0.18, 0.026, 0, TAU); ctx.fill();
  // 랜드마크 타워: 꼭대기 장식 깃발
  if (b.landmark) drawFlag(ctx, mx, -h - 0.02, 0.2, 0.045, c.acc, c.accLt, animT, animate, b.variant * 0.2);
}

/** 신전/학당: 계단 기단 + 열주 + 엔타블러처 + 박공(또는 작은 돔) */
function drawDetailColumned(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const colN = b.cols || 4;
  // 1) 기단(계단 2단)
  ctx.save();
  ctx.translate(0, d * 0.12);
  drawBoxWalls(ctx, w * 1.02, d * 0.8, 0.1, 0.02, c);
  drawFlatTop(ctx, { c: { roof: c.wall, roofDk: c.side, roofLt: c.trim, wall: c.trim } }, 0.035);
  ctx.restore();
  // 2) 내부 건물(셀라) + 지붕
  ctx.save();
  ctx.translate(0, -d * 0.1);
  const cw = w * 0.68;
  const cd = d * 0.46;
  const ch = h * 0.74;
  drawBoxWalls(ctx, cw, cd, ch, w * 0.035, c);
  // 셀라 문
  ctx.fillStyle = c.door;
  pathRect(ctx, -cw * 0.14, cd * 0.5 - ch * 0.78, cw * 0.28, ch * 0.78); ctx.fill();
  ctx.fillStyle = c.roofDk;
  ctx.beginPath(); ctx.arc(0, cd * 0.5 - ch * 0.78, cw * 0.14, Math.PI, 0); ctx.fill();
  // 셀라 지붕
  if (b.dome) {
    // 학당: 낮은 지붕 + 중앙 돔
    drawFlatTop(ctx, { c: { roof: c.roofDk, roofDk: c.roofDk, roofLt: c.trim, wall: c.trim } }, 0.03);
  } else {
    drawGableRoof(ctx, { c, style: b.style, rh: rh * 0.62, gableWall: false }, fine);
  }
  ctx.restore();
  // 3) 앞 열주
  const colTop = d * 0.27 - h * 0.94;
  const colBot = d * 0.31;
  const span = w * 0.43;
  ctx.fillStyle = c.trim;
  const cwCol = Math.min(0.062, (w * 0.9) / colN * 0.42);
  for (let k = 0; k < colN; k++) {
    const cx0 = -span + (k / (colN - 1)) * span * 2;
    // 기둥 몸통
    pathRect(ctx, cx0 - cwCol * 0.5, colTop, cwCol, colBot - colTop); ctx.fill();
    // 오른쪽 그늘
    ctx.fillStyle = c.shade;
    pathRect(ctx, cx0 + cwCol * 0.08, colTop, cwCol * 0.42, colBot - colTop); ctx.fill();
    // 머리/밑동
    ctx.fillStyle = c.wall;
    pathRect(ctx, cx0 - cwCol * 0.72, colTop - 0.025, cwCol * 1.44, 0.032); ctx.fill();
    pathRect(ctx, cx0 - cwCol * 0.72, colBot - 0.018, cwCol * 1.44, 0.025); ctx.fill();
    ctx.fillStyle = c.trim;
  }
  // 4) 엔타블러처(가로 들보)
  const entY = colTop - 0.085;
  ctx.fillStyle = c.wall;
  pathRect(ctx, -w * 0.5, entY, w, 0.075); ctx.fill();
  ctx.fillStyle = c.shade;
  pathRect(ctx, -w * 0.5, entY + 0.048, w, 0.027); ctx.fill();
  ctx.fillStyle = c.acc;
  pathRect(ctx, -w * 0.5, entY + 0.012, w, 0.02); ctx.fill();
  // 5) 박공(또는 돔)
  const pedY = entY;
  if (b.dome) {
    // 작은 돔 + 깃발 (학당)
    const rx0 = 0;
    const baseY = pedY - 0.01;
    ctx.fillStyle = c.wall;
    pathRect(ctx, rx0 - w * 0.2, baseY - 0.12, w * 0.4, 0.13); ctx.fill();
    ctx.fillStyle = c.shade;
    pathRect(ctx, rx0 + w * 0.06, baseY - 0.12, w * 0.14, 0.13); ctx.fill();
    ctx.fillStyle = c.trim;
    pathRect(ctx, rx0 - w * 0.23, baseY - 0.14, w * 0.46, 0.03); ctx.fill();
    // 돔
    ctx.fillStyle = c.roof;
    ctx.beginPath();
    ctx.ellipse(rx0, baseY - 0.14, w * 0.19, rh * 0.95, 0, Math.PI, 0, false);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = c.roofDk;
    ctx.beginPath();
    ctx.ellipse(rx0, baseY - 0.14, w * 0.19, rh * 0.95, 0, Math.PI * 1.62, 0, false);
    ctx.lineTo(rx0 + w * 0.19, baseY - 0.14);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = c.roofLt;
    ctx.beginPath();
    ctx.ellipse(rx0 - w * 0.07, baseY - 0.14 - rh * 0.52, w * 0.05, rh * 0.22, -0.5, 0, TAU); ctx.fill();
    // 꼭대기 + 깃발
    ctx.fillStyle = c.accLt;
    ctx.beginPath(); ctx.arc(rx0, baseY - 0.14 - rh * 0.95, 0.032, 0, TAU); ctx.fill();
    drawFlag(ctx, rx0, baseY - 0.16 - rh * 0.95, 0.2, 0.048, c.acc, c.accLt, animT, animate, 0.9);
    // 양쪽 작은 박공
    ctx.fillStyle = c.roof;
    pathTri(ctx, -w * 0.5, pedY, -w * 0.3, pedY, -w * 0.4, pedY - 0.07); ctx.fill();
    ctx.fillStyle = c.roofDk;
    pathTri(ctx, w * 0.3, pedY, w * 0.5, pedY, w * 0.4, pedY - 0.07); ctx.fill();
  } else {
    const apexY = pedY - rh * 1.05;
    ctx.fillStyle = c.roof;
    pathTri(ctx, -w * 0.52, pedY + 0.008, w * 0.52, pedY + 0.008, 0, apexY); ctx.fill();
    ctx.fillStyle = c.roofDk;
    pathTri(ctx, 0, apexY, w * 0.52, pedY + 0.008, w * 0.1, pedY + 0.008); ctx.fill();
    // 박공 안쪽 장식(작은 삼각 + 문양)
    ctx.fillStyle = c.acc;
    pathTri(ctx, -w * 0.34, pedY - 0.006, w * 0.34, pedY - 0.006, 0, pedY - rh * 0.66); ctx.fill();
    ctx.fillStyle = c.roofLt;
    ctx.beginPath(); ctx.arc(0, pedY - rh * 0.36, Math.min(0.045, rh * 0.25), 0, TAU); ctx.fill();
    // 꼭대기 장식
    ctx.fillStyle = c.accLt;
    ctx.beginPath(); ctx.arc(0, apexY, 0.042, 0, TAU); ctx.fill();
    ctx.fillStyle = c.accDk;
    ctx.beginPath(); ctx.arc(0.012, apexY + 0.012, 0.02, 0, TAU); ctx.fill();
    if (b.landmark) drawFlag(ctx, 0, apexY - 0.03, 0.2, 0.048, c.acc, c.accLt, animT, animate, 0.3);
  }
}

/** 근세 돔 궁전/시청: 열주 현관 + 페디먼트 + 드럼 + 큰 돔 + 깃발 */
function drawDetailDome(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const colN = b.cols || 4;
  const B = drawBoxWalls(ctx, w, d, h, 0, c);
  const yb = B.fly;
  const yt = B.ay;
  // 양쪽 날개 파빌리온 느낌의 세로 벽기둥
  ctx.fillStyle = c.trim;
  pathRect(ctx, -w * 0.5, yt, w * 0.085, h); ctx.fill();
  pathRect(ctx, w * 0.5 - w * 0.085, yt, w * 0.085, h); ctx.fill();
  ctx.fillStyle = c.shade;
  pathRect(ctx, -w * 0.5 + w * 0.06, yt, w * 0.025, h); ctx.fill();
  pathRect(ctx, w * 0.5 - w * 0.085, yt, w * 0.025, h); ctx.fill();
  // 중앙 열주 현관
  const span = w * 0.3;
  const colBot = yb;
  const colTop = yb - h * 0.92;
  const cwCol = Math.min(0.058, (span * 2) / colN * 0.4);
  for (let k = 0; k < colN; k++) {
    const cx0 = -span + (k / (colN - 1)) * span * 2;
    ctx.fillStyle = c.trim;
    pathRect(ctx, cx0 - cwCol * 0.5, colTop, cwCol, colBot - colTop); ctx.fill();
    ctx.fillStyle = c.shade;
    pathRect(ctx, cx0 + cwCol * 0.08, colTop, cwCol * 0.4, colBot - colTop); ctx.fill();
    ctx.fillStyle = c.wall;
    pathRect(ctx, cx0 - cwCol * 0.72, colTop - 0.02, cwCol * 1.44, 0.03); ctx.fill();
  }
  // 문 (열주 뒤)
  ctx.fillStyle = c.door;
  pathRect(ctx, -w * 0.09, yb - h * 0.68, w * 0.18, h * 0.68); ctx.fill();
  ctx.beginPath(); ctx.arc(0, yb - h * 0.68, w * 0.09, Math.PI, 0); ctx.fill();
  ctx.fillStyle = c.lit;
  pathRect(ctx, -w * 0.035, yb - h * 0.62, w * 0.07, h * 0.3); ctx.fill();
  // 현관 엔타블러처 + 페디먼트
  const entY = colTop - 0.075;
  ctx.fillStyle = c.wall;
  pathRect(ctx, -w * 0.4, entY, w * 0.8, 0.068); ctx.fill();
  ctx.fillStyle = c.acc;
  pathRect(ctx, -w * 0.4, entY + 0.014, w * 0.8, 0.018); ctx.fill();
  ctx.fillStyle = c.shade;
  pathRect(ctx, -w * 0.4, entY + 0.045, w * 0.8, 0.023); ctx.fill();
  const pedApex = entY - 0.13;
  ctx.fillStyle = c.roofDk;
  pathTri(ctx, -w * 0.42, entY + 0.004, w * 0.42, entY + 0.004, 0, pedApex - 0.012); ctx.fill();
  ctx.fillStyle = c.roof;
  pathTri(ctx, -w * 0.4, entY, w * 0.4, entY, 0, pedApex); ctx.fill();
  ctx.fillStyle = c.accLt;
  ctx.beginPath(); ctx.arc(0, entY - 0.045, 0.032, 0, TAU); ctx.fill();
  // 옥상 + 드럼 + 돔
  drawFlatTop(ctx, b, 0.042);
  const drumW = w * 0.46;
  const drumH = 0.17;
  const drumTop = -h - drumH;
  ctx.fillStyle = c.wall;
  pathRect(ctx, -drumW * 0.5, drumTop, drumW, drumH + 0.01); ctx.fill();
  ctx.fillStyle = c.shade;
  pathRect(ctx, drumW * 0.1, drumTop, drumW * 0.4, drumH + 0.01); ctx.fill();
  // 드럼 창/기둥 줄
  ctx.fillStyle = c.door;
  for (let k = -2; k <= 2; k++) pathRect(ctx, k * drumW * 0.17 - 0.022, drumTop + drumH * 0.28, 0.044, drumH * 0.48);
  ctx.fill();
  ctx.fillStyle = c.trim;
  pathRect(ctx, -drumW * 0.56, drumTop - 0.03, drumW * 1.12, 0.04); ctx.fill();
  // 돔
  const dcy = drumTop - 0.03;
  const drx = w * 0.31;
  const dry = rh + 0.14;
  ctx.fillStyle = c.roof;
  ctx.beginPath();
  ctx.ellipse(0, dcy, drx, dry, 0, Math.PI, 0, false);
  ctx.closePath(); ctx.fill();
  // 오른쪽 그늘
  ctx.fillStyle = c.roofDk;
  ctx.beginPath();
  ctx.ellipse(0, dcy, drx, dry, 0, Math.PI * 1.6, 0, false);
  ctx.lineTo(drx, dcy);
  ctx.closePath(); ctx.fill();
  // 하이라이트
  ctx.fillStyle = c.roofLt;
  ctx.beginPath();
  ctx.ellipse(-drx * 0.38, dcy - dry * 0.5, drx * 0.2, dry * 0.17, -0.6, 0, TAU); ctx.fill();
  // 리브(골) 2줄
  if (fine) {
    ctx.strokeStyle = c.roofLine; ctx.lineWidth = 0.016;
    ctx.beginPath();
    ctx.moveTo(-drx * 0.5, dcy - dry * 0.08); ctx.quadraticCurveTo(-drx * 0.26, dcy - dry * 0.86, 0, dcy - dry);
    ctx.moveTo(drx * 0.32, dcy - dry * 0.22); ctx.quadraticCurveTo(drx * 0.28, dcy - dry * 0.74, 0, dcy - dry);
    ctx.stroke();
  }
  // 꼭대기 장식 + 깃발
  ctx.fillStyle = c.trim;
  pathRect(ctx, -drx * 0.1, dcy - dry - 0.055, drx * 0.2, 0.06); ctx.fill();
  ctx.fillStyle = c.accLt;
  ctx.beginPath(); ctx.arc(0, dcy - dry - 0.085, 0.045, 0, TAU); ctx.fill();
  drawFlag(ctx, 0, dcy - dry - 0.1, 0.26, 0.056, c.acc, c.accLt, animT, animate, 0.2);
  // 현관 계단
  ctx.fillStyle = c.trim;
  pathRect(ctx, -w * 0.24, yb - 0.008, w * 0.48, 0.032); ctx.fill();
  ctx.fillStyle = c.shade;
  pathRect(ctx, -w * 0.24, yb + 0.012, w * 0.48, 0.016); ctx.fill();
}

/** 여명기 원형 오두막(수도는 원추형 대형 + 토템/깃발) */
function drawDetailRoundHut(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const h = b.h;
  const rh = b.rh;
  const rx = w * 0.5;
  const ry = w * 0.21;
  const cy0 = b.d * 0.14;
  const topY = cy0 - h;
  // 접지 그림자
  ctx.fillStyle = 'rgba(7,11,13,0.30)';
  ctx.beginPath(); ctx.ellipse(0.035, cy0 + ry * 0.42, rx * 1.16, ry * 1.02, 0, 0, TAU); ctx.fill();
  // 벽체 실루엣
  ctx.fillStyle = c.wall;
  ctx.beginPath();
  ctx.moveTo(-rx, topY);
  ctx.lineTo(-rx, cy0);
  ctx.ellipse(0, cy0, rx, ry, 0, Math.PI, 0, true);
  ctx.lineTo(rx, topY);
  ctx.closePath();
  ctx.fill();
  // 오른쪽 그늘
  ctx.fillStyle = c.shade;
  ctx.beginPath();
  ctx.moveTo(rx * 0.2, topY);
  ctx.lineTo(rx, topY);
  ctx.lineTo(rx, cy0);
  ctx.ellipse(0, cy0, rx, ry, 0, 0, Math.PI * 0.5, false);
  ctx.closePath();
  ctx.fill();
  // 벽 띠 장식
  ctx.strokeStyle = c.roofLt;
  ctx.lineWidth = 0.024;
  ctx.beginPath(); ctx.ellipse(0, topY + h * 0.34, rx, ry * 0.92, 0, 0.12, Math.PI - 0.12); ctx.stroke();
  // 문
  const dw = Math.min(w * 0.24, 0.12);
  const dh = Math.min(h * 0.68, 0.17);
  const dx0 = (b.doorOff || 0) * rx * 1.1;
  ctx.fillStyle = c.door;
  ctx.beginPath();
  ctx.moveTo(dx0 - dw * 0.5, cy0 + ry * 0.42);
  ctx.lineTo(dx0 - dw * 0.5, cy0 + ry * 0.42 - dh * 0.7);
  ctx.quadraticCurveTo(dx0, cy0 + ry * 0.42 - dh * 1.25, dx0 + dw * 0.5, cy0 + ry * 0.42 - dh * 0.7);
  ctx.lineTo(dx0 + dw * 0.5, cy0 + ry * 0.42);
  ctx.closePath();
  ctx.fill();
  // 원추형 지붕
  const ex = rx * 1.3;
  const ey = ry * 1.2;
  const apexY = topY - rh;
  ctx.fillStyle = c.roof;
  ctx.beginPath();
  ctx.moveTo(-ex, topY + 0.012);
  ctx.lineTo(0.015, apexY);
  ctx.lineTo(ex, topY + 0.012);
  ctx.ellipse(0, topY + 0.012, ex, ey, 0, 0, Math.PI, false);
  ctx.closePath();
  ctx.fill();
  // 지붕 오른쪽 그늘
  ctx.fillStyle = c.roofDk;
  ctx.beginPath();
  ctx.moveTo(0.015, apexY);
  ctx.lineTo(ex, topY + 0.012);
  ctx.ellipse(0, topY + 0.012, ex, ey, 0, 0, Math.PI * 0.5, false);
  ctx.closePath();
  ctx.fill();
  // 이엉 결
  if (fine) {
    ctx.strokeStyle = c.roofLine;
    ctx.lineWidth = 0.02;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (let k = -1; k <= 1; k++) {
      ctx.moveTo(k * 0.045, apexY + rh * 0.3);
      ctx.lineTo(k * ex * 0.42, topY + 0.02 + Math.abs(k) * 0.0);
    }
    ctx.stroke();
  }
  // 처마 밝은 테두리
  ctx.strokeStyle = c.roofLt;
  ctx.lineWidth = 0.028;
  ctx.beginPath(); ctx.ellipse(0, topY + 0.012, ex, ey, 0, 0.15, Math.PI - 0.15); ctx.stroke();
  // 꼭대기 묶음 + 깃발/토템
  ctx.fillStyle = c.roofDk;
  ctx.beginPath(); ctx.arc(0.015, apexY + 0.012, 0.04, 0, TAU); ctx.fill();
  if (b.banner) {
    drawFlag(ctx, 0.015, apexY + 0.02, 0.28, 0.06, c.acc, c.accLt, animT, animate, 0.6);
    // 토템 기둥 표식
    ctx.fillStyle = c.acc;
    pathRect(ctx, -w * 0.28, topY + 0.07, 0.05, 0.07); ctx.fill();
    ctx.fillStyle = c.accLt;
    pathRect(ctx, -w * 0.28, topY + 0.1, 0.05, 0.018); ctx.fill();
  }
}

/** 여명기 천막(가죽/천 A프레임) */
function drawDetailTent(ctx, b) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const baseY = d * 0.22;
  const apexY = -h - rh + 0.04;
  const hw = w * 0.5;
  ctx.fillStyle = 'rgba(7,11,13,0.28)';
  ctx.beginPath(); ctx.ellipse(0.035, baseY + 0.035, hw * 1.08, d * 0.29, 0, 0, TAU); ctx.fill();
  // 뒤쪽 어두운 면
  ctx.fillStyle = c.roofDk;
  pathTri(ctx, 0.05, apexY, hw * 0.92, baseY - 0.015, 0.0, baseY + 0.075); ctx.fill();
  // 앞 천
  ctx.fillStyle = c.roof;
  ctx.beginPath();
  ctx.moveTo(-hw, baseY);
  ctx.quadraticCurveTo(-hw * 0.56, (baseY + apexY) * 0.5 - 0.02, 0.0, apexY);
  ctx.quadraticCurveTo(hw * 0.6, (baseY + apexY) * 0.5, hw * 0.86, baseY);
  ctx.quadraticCurveTo(0, baseY + d * 0.22, -hw, baseY);
  ctx.closePath();
  ctx.fill();
  // 문(어두운 삼각형)
  ctx.fillStyle = c.door;
  pathTri(ctx, -hw * 0.26, baseY + 0.02, hw * 0.22, baseY - 0.002, -hw * 0.01, apexY + (baseY - apexY) * 0.34); ctx.fill();
  // 문명색 띠
  ctx.strokeStyle = c.acc;
  ctx.lineWidth = 0.05;
  ctx.lineCap = 'round';
  const ty = lerp(apexY, baseY, 0.38);
  ctx.beginPath(); ctx.moveTo(-hw * 0.42, ty + 0.025); ctx.quadraticCurveTo(0, ty - 0.026, hw * 0.4, ty + 0.018); ctx.stroke();
  // 교차 장대
  ctx.strokeStyle = '#4a3626';
  ctx.lineWidth = 0.028;
  ctx.beginPath();
  ctx.moveTo(-0.036, apexY + 0.035); ctx.lineTo(0.046, apexY - 0.08);
  ctx.moveTo(0.036, apexY + 0.035); ctx.lineTo(-0.036, apexY - 0.075);
  ctx.stroke();
}

/** 고대 오벨리스크/기념비 */
function drawDetailObelisk(ctx, b, fine) {
  const c = b.c;
  const w = b.w;
  const h = b.h;
  const d = b.d;
  const bw = w * 0.5;
  const tw = w * 0.27;
  const baseY = d * 0.3;
  const topY = -h * 0.84;
  ctx.fillStyle = 'rgba(7,11,13,0.28)';
  ctx.beginPath(); ctx.ellipse(0.04, baseY + 0.03, bw * 1.5, d * 0.34, 0, 0, TAU); ctx.fill();
  // 2단 받침
  ctx.fillStyle = c.wall;
  pathRect(ctx, -bw * 1.35, baseY - 0.09, bw * 2.7, 0.09); ctx.fill();
  ctx.fillStyle = c.side;
  pathQuad(ctx, bw * 0.9, baseY - 0.09, bw * 1.35, baseY - 0.09, bw * 1.35, baseY - 0.02, bw * 0.9, baseY - 0.02); ctx.fill();
  ctx.fillStyle = c.trim;
  pathRect(ctx, -bw * 1.35, baseY - 0.105, bw * 2.7, 0.025); ctx.fill();
  ctx.fillStyle = c.wall;
  pathRect(ctx, -bw * 1.05, baseY - 0.16, bw * 2.1, 0.06); ctx.fill();
  ctx.fillStyle = c.trim;
  pathRect(ctx, -bw * 1.05, baseY - 0.175, bw * 2.1, 0.022); ctx.fill();
  const y0 = baseY - 0.16;
  // 기둥 몸체 (원뿔대)
  ctx.fillStyle = c.wall;
  pathQuad(ctx, -bw, y0, bw, y0, tw, topY, -tw, topY); ctx.fill();
  ctx.fillStyle = c.side;
  pathQuad(ctx, bw * 0.28, y0, bw, y0, tw, topY, tw * 0.3, topY); ctx.fill();
  // 금빛 피라미디온
  ctx.fillStyle = '#b8923f';
  pathTri(ctx, -tw * 1.08, topY + 0.004, tw * 1.08, topY + 0.004, 0.008, topY - 0.15); ctx.fill();
  ctx.fillStyle = '#f0d07a';
  pathTri(ctx, -tw * 1.0, topY, 0.008, topY - 0.148, 0.008, topY); ctx.fill();
  // 상형문자 힌트
  if (fine) {
    ctx.strokeStyle = c.roofLine;
    ctx.lineWidth = 0.018;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (let k = 0; k < 4; k++) {
      const yy = lerp(y0, topY, 0.16 + k * 0.14);
      ctx.moveTo(-tw * 0.55, yy); ctx.lineTo(tw * 0.12, yy);
    }
    ctx.stroke();
  }
}

/** 고전 원형극장(반원 계단식 관람석) */
function drawDetailAmphitheater(ctx, b, animT, animate, fine) {
  const c = b.c;
  const rx = b.w * 0.5;
  const ry = b.d * 0.4;
  const cy0 = 0.02;
  ctx.fillStyle = 'rgba(7,11,13,0.28)';
  ctx.beginPath(); ctx.ellipse(0.04, cy0 + 0.1, rx * 1.05, ry * 1.08, 0, 0, TAU); ctx.fill();
  // 바깥 벽(아래쪽 입면)
  ctx.fillStyle = c.side;
  ctx.beginPath();
  ctx.moveTo(-rx, cy0);
  ctx.ellipse(0, cy0, rx, ry, 0, Math.PI, 0, true);
  ctx.lineTo(rx, cy0 + 0.12);
  ctx.ellipse(0, cy0 + 0.12, rx, ry, 0, 0, Math.PI, false);
  ctx.closePath();
  ctx.fill();
  // 외벽 아치 입구 3개
  ctx.fillStyle = c.door;
  for (let k = -1; k <= 1; k++) {
    const ax = k * rx * 0.44;
    const ay = cy0 + 0.12 + ry * Math.sqrt(Math.max(0.1, 1 - Math.pow(k * 0.44, 2))) * 0.66;
    ctx.beginPath();
    ctx.arc(ax, ay, 0.048, Math.PI, 0);
    ctx.lineTo(ax + 0.048, ay + 0.065);
    ctx.lineTo(ax - 0.048, ay + 0.065);
    ctx.closePath();
    ctx.fill();
  }
  // 관람석 단(동심 타원)
  ctx.fillStyle = c.wall;
  ctx.beginPath(); ctx.ellipse(0, cy0, rx, ry, 0, 0, TAU); ctx.fill();
  for (let r = 0; r < 4; r++) {
    const k = 1 - (r + 1) * 0.19;
    ctx.fillStyle = r === 3 ? c.wall : (r % 2 === 0 ? c.roof : c.trim);
    ctx.beginPath(); ctx.ellipse(0, cy0, rx * k, ry * k, 0, 0, TAU); ctx.fill();
  }
  // 아레나 바닥
  ctx.fillStyle = '#c8b38c';
  ctx.beginPath(); ctx.ellipse(0, cy0, rx * 0.2, ry * 0.2, 0, 0, TAU); ctx.fill();
  // 방사형 계단선
  if (fine) {
    ctx.strokeStyle = c.roofDk;
    ctx.lineWidth = 0.022;
    ctx.beginPath();
    for (let k = 0; k < 8; k++) {
      const a = k * Math.PI * 0.25 + 0.2;
      ctx.moveTo(Math.cos(a) * rx * 0.25, cy0 + Math.sin(a) * ry * 0.25);
      ctx.lineTo(Math.cos(a) * rx * 0.79, cy0 + Math.sin(a) * ry * 0.79);
    }
    ctx.stroke();
  }
  // 문명색 깃발
  drawFlag(ctx, 0, cy0 + ry * 0.72, 0.2, 0.05, c.acc, c.accLt, animT, animate, 0.4);
}

/** 중세 성당/사원: 신랑 + 종탑 + 높은 첨탑 + 장미창 + 십자 */
function drawDetailChurch(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  // 1) 신랑(왼쪽 뒤)
  ctx.save();
  ctx.translate(-w * 0.14, 0.05);
  const nw = w * 0.74;
  const nd = d * 0.7;
  const nh = h * 0.72;
  const nrh = rh * 0.42;
  const Bn = drawBoxWalls(ctx, nw, nd, nh, nw * 0.1, c);
  // 신랑 창(앞 + 측면)
  const winX = -nw * 0.24;
  ctx.fillStyle = c.lit;
  ctx.beginPath();
  ctx.moveTo(winX - 0.04, Bn.ay + nh * 0.84);
  ctx.lineTo(winX - 0.04, Bn.ay + nh * 0.44);
  ctx.arc(winX, Bn.ay + nh * 0.44, 0.04, Math.PI, 0);
  ctx.lineTo(winX + 0.04, Bn.ay + nh * 0.84);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = c.shade;
  pathRect(ctx, winX, Bn.ay + nh * 0.42, 0.04, nh * 0.42); ctx.fill();
  sideQuad(ctx, nw, nd, nh, nw * 0.1, 0.2, 0.36, 0.24, 0.78, c.lit);
  sideQuad(ctx, nw, nd, nh, nw * 0.1, 0.55, 0.71, 0.24, 0.78, c.win);
  drawGableRoof(ctx, { c, style: b.style, rh: nrh, gableWall: true, beams: false }, fine);
  ctx.restore();
  // 2) 종탑 + 첨탑
  ctx.save();
  ctx.translate(w * 0.17, d * 0.12);
  const tw = w * 0.38;
  const td = d * 0.56;
  const th = h * 1.24;
  const trh = rh * 0.94;
  const Bt = drawBoxWalls(ctx, tw, td, th, tw * 0.09, c);
  // 포탈(아치 문)
  const dw = tw * 0.3;
  const dh = 0.16;
  ctx.fillStyle = c.trim;
  pathRect(ctx, -dw * 0.5 - 0.016, Bt.fly - dh - 0.02, dw + 0.032, dh + 0.02); ctx.fill();
  ctx.beginPath(); ctx.arc(0, Bt.fly - dh - 0.02, dw * 0.5 + 0.016, Math.PI, 0); ctx.fill();
  ctx.fillStyle = c.door;
  ctx.beginPath();
  ctx.moveTo(-dw * 0.5, Bt.fly);
  ctx.lineTo(-dw * 0.5, Bt.fly - dh * 0.62);
  ctx.arc(0, Bt.fly - dh * 0.62, dw * 0.5, Math.PI, 0);
  ctx.lineTo(dw * 0.5, Bt.fly);
  ctx.closePath();
  ctx.fill();
  // 장미창
  const rseY = Bt.ay + th * 0.2;
  const rseR = Math.min(tw * 0.23, 0.068);
  ctx.fillStyle = c.trim; ctx.beginPath(); ctx.arc(0, rseY, rseR * 1.3, 0, TAU); ctx.fill();
  ctx.fillStyle = c.lit; ctx.beginPath(); ctx.arc(0, rseY, rseR, 0, TAU); ctx.fill();
  ctx.strokeStyle = c.roofDk; ctx.lineWidth = 0.016;
  ctx.beginPath();
  ctx.moveTo(-rseR, rseY); ctx.lineTo(rseR, rseY);
  ctx.moveTo(0, rseY - rseR); ctx.lineTo(0, rseY + rseR);
  ctx.stroke();
  // 종루 창
  const bw2 = tw * 0.16;
  const bh2 = th * 0.16;
  for (let s = -1; s <= 1; s += 2) {
    const bx = s * tw * 0.16;
    const bTop = Bt.ay + th * 0.46;
    ctx.fillStyle = c.win;
    ctx.beginPath();
    ctx.moveTo(bx - bw2 * 0.5, bTop);
    ctx.lineTo(bx - bw2 * 0.5, bTop - bh2 * 0.5);
    ctx.arc(bx, bTop - bh2 * 0.5, bw2 * 0.5, Math.PI, 0);
    ctx.lineTo(bx + bw2 * 0.5, bTop);
    ctx.closePath();
    ctx.fill();
  }
  // 첨탑
  const skew = tw * 0.09;
  const topY = -th;
  const apexY = topY - trh;
  ctx.fillStyle = c.trim;
  pathRect(ctx, -tw * 0.62, topY - 0.03, tw * 1.24, 0.045); ctx.fill();
  const ex = tw * 0.64;
  const acx = skew * 0.5;
  ctx.fillStyle = c.roof;
  pathTri(ctx, acx - ex, topY - 0.026, acx + skew * 0.2, topY - 0.026 - td * 0.12, acx, apexY); ctx.fill();
  ctx.fillStyle = c.roofDk;
  pathTri(ctx, acx + skew * 0.2, topY - 0.026 - td * 0.12, acx + ex, topY - 0.026, acx, apexY); ctx.fill();
  ctx.strokeStyle = c.roofLt; ctx.lineWidth = 0.022;
  ctx.beginPath(); ctx.moveTo(acx, apexY + 0.02); ctx.lineTo(acx, topY - 0.02); ctx.stroke();
  // 십자 + 꼭대기 구슬
  ctx.strokeStyle = '#d9b65e'; ctx.lineWidth = 0.034; ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(acx, apexY + 0.01); ctx.lineTo(acx, apexY - 0.13);
  ctx.moveTo(acx - 0.055, apexY - 0.085); ctx.lineTo(acx + 0.055, apexY - 0.085);
  ctx.stroke();
  ctx.fillStyle = c.accLt; ctx.beginPath(); ctx.arc(acx, apexY, 0.036, 0, TAU); ctx.fill();
  ctx.restore();
}

/** 중세 성채(수도 랜드마크): 커튼월 + 총안 천수각 + 원뿔지붕 원탑 2개 + 깃발 */
function drawDetailCastle(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  // 1) 안쪽 성벽 커튼
  ctx.save();
  ctx.translate(0, -d * 0.12);
  const cw = w * 0.84;
  const cd = d * 0.5;
  const chh = h * 0.6;
  const Bc = drawBoxWalls(ctx, cw, cd, chh, w * 0.03, c);
  ctx.fillStyle = c.wall;
  for (let k = 0; k < 5; k++) {
    const t = (k + 0.3) / 5;
    pathRect(ctx, -cw * 0.5 + t * cw - cw * 0.065, Bc.ay - 0.065, cw * 0.13, 0.075); ctx.fill();
  }
  ctx.fillStyle = c.side;
  for (let k = 0; k < 2; k++) {
    const t = (k + 0.4) / 2;
    const mx = lerp(Bc.bx, Bc.cx, t) - cw * 0.05;
    const my = lerp(Bc.by, Bc.cy, t);
    pathRect(ctx, mx, my - 0.065, cw * 0.1, 0.075); ctx.fill();
  }
  drawFlatTop(ctx, { c: { roof: c.roofDk, roofDk: c.roofDk, roofLt: c.trim, wall: c.trim } }, 0.032);
  ctx.restore();
  // 2) 중앙 천수각
  ctx.save();
  ctx.translate(0, 0.03);
  const kw = w * 0.46;
  const kd = d * 0.56;
  const kh = h * 1.06;
  const B = drawBoxWalls(ctx, kw, kd, kh, kw * 0.07, c);
  // 총안
  ctx.fillStyle = c.wall;
  for (let k = 0; k < 4; k++) {
    const mx = -kw * 0.46 + k * kw * 0.27;
    pathRect(ctx, mx, B.ay - 0.07, kw * 0.16, 0.082); ctx.fill();
  }
  ctx.fillStyle = c.side;
  for (let k = 0; k < 2; k++) {
    const t = (k + 0.35) / 2;
    const mx = lerp(B.bx, B.cx, t) - kw * 0.06;
    const my = lerp(B.by, B.cy, t);
    pathRect(ctx, mx, my - 0.07, kw * 0.14, 0.082); ctx.fill();
  }
  // 화살 구멍 창 (하나는 불 켜짐)
  ctx.fillStyle = c.win;
  pathRect(ctx, -kw * 0.3, B.ay + kh * 0.24, kw * 0.1, kh * 0.17); ctx.fill();
  pathRect(ctx, kw * 0.2, B.ay + kh * 0.24, kw * 0.1, kh * 0.17); ctx.fill();
  ctx.fillStyle = c.lit;
  pathRect(ctx, -kw * 0.05, B.ay + kh * 0.24, kw * 0.1, kh * 0.17); ctx.fill();
  // 성문(아치)
  const gw = kw * 0.26;
  const gh2 = Math.min(0.19, kh * 0.34);
  ctx.fillStyle = c.trim;
  ctx.beginPath();
  ctx.moveTo(-gw * 0.5 - 0.022, B.fly);
  ctx.lineTo(-gw * 0.5 - 0.022, B.fly - gh2 - 0.015);
  ctx.arc(0, B.fly - gh2 - 0.015, gw * 0.5 + 0.022, Math.PI, 0);
  ctx.lineTo(gw * 0.5 + 0.022, B.fly);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = c.door;
  ctx.beginPath();
  ctx.moveTo(-gw * 0.5, B.fly);
  ctx.lineTo(-gw * 0.5, B.fly - gh2);
  ctx.arc(0, B.fly - gh2, gw * 0.5, Math.PI, 0);
  ctx.lineTo(gw * 0.5, B.fly);
  ctx.closePath();
  ctx.fill();
  // 천수각 위 큰 깃발
  drawFlag(ctx, 0.01, -kh - 0.04, 0.3, 0.064, c.acc, c.accLt, animT, animate, 0.5);
  ctx.restore();
  // 3) 좌우 원탑
  for (let s = -1; s <= 1; s += 2) {
    ctx.save();
    ctx.translate(s * w * 0.37, d * 0.1 + (s > 0 ? 0.035 : 0));
    const tw2 = w * 0.25;
    const td2 = d * 0.4;
    const th2 = h * (s > 0 ? 1.02 : 0.9);
    const Bt = drawBoxWalls(ctx, tw2, td2, th2, tw2 * 0.06, c);
    // 총안
    ctx.fillStyle = c.wall;
    for (let k = 0; k < 3; k++) {
      pathRect(ctx, -tw2 * 0.46 + k * tw2 * 0.33, Bt.ay - 0.06, tw2 * 0.2, 0.072); ctx.fill();
    }
    // 창
    ctx.fillStyle = c.win;
    pathRect(ctx, -tw2 * 0.1, Bt.ay + th2 * 0.26, tw2 * 0.2, th2 * 0.16); ctx.fill();
    // 원뿔 지붕
    const topY = -th2;
    const ex = tw2 * 0.64;
    const apexY = topY - 0.3;
    ctx.fillStyle = c.shade;
    pathRect(ctx, -tw2 * 0.5, topY - 0.012, tw2, 0.04); ctx.fill();
    ctx.fillStyle = c.roof;
    pathTri(ctx, -ex, topY, 0.0, apexY, tw2 * 0.16, topY - td2 * 0.05); ctx.fill();
    ctx.fillStyle = c.roofDk;
    pathTri(ctx, tw2 * 0.16, topY - td2 * 0.05, ex, topY, 0.0, apexY); ctx.fill();
    ctx.fillStyle = c.accLt;
    ctx.beginPath(); ctx.arc(0, apexY, 0.03, 0, TAU); ctx.fill();
    drawFlag(ctx, 0, apexY - 0.01, 0.16, 0.042, c.acc, c.accLt, animT, animate, 0.5 + s);
    ctx.restore();
  }
}

/** 감시탑(총안+깃발) / 시계탑(시계판+뾰족 지붕) */
function drawDetailTower(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const skew = b.skew;
  const B = drawBoxWalls(ctx, w, d, h, skew, c);
  const yb = B.fly;
  if (b.beams && fine) {
    ctx.strokeStyle = c.beams; ctx.lineWidth = 0.024; ctx.lineCap = 'butt';
    ctx.beginPath();
    ctx.moveTo(-w * 0.5 + 0.014, yb); ctx.lineTo(-w * 0.5 + 0.014, B.ay + 0.01);
    ctx.moveTo(w * 0.5 - 0.014, yb); ctx.lineTo(w * 0.5 - 0.014, B.ay + 0.01);
    ctx.moveTo(-w * 0.5 + 0.014, B.ay + h * 0.5); ctx.lineTo(w * 0.5 - 0.014, B.ay + h * 0.5);
    ctx.stroke();
  }
  if (b.clock) {
    // 시계판
    const cy0 = B.ay + h * 0.15;
    const cr = Math.min(w * 0.3, 0.1);
    ctx.fillStyle = c.trim; ctx.beginPath(); ctx.arc(0, cy0, cr * 1.2, 0, TAU); ctx.fill();
    ctx.fillStyle = '#f5eedb'; ctx.beginPath(); ctx.arc(0, cy0, cr, 0, TAU); ctx.fill();
    ctx.strokeStyle = '#3a3128'; ctx.lineWidth = 0.022; ctx.lineCap = 'round';
    const minA = animate ? animT * 0.35 : 0.6;
    ctx.beginPath();
    ctx.moveTo(0, cy0); ctx.lineTo(0, cy0 - cr * 0.62);
    ctx.moveTo(0, cy0); ctx.lineTo(Math.cos(minA) * cr * 0.48, cy0 + Math.sin(minA) * cr * 0.48);
    ctx.stroke();
    // 아치 창 2개
    const wy = B.ay + h * 0.4;
    const wh = h * 0.17;
    ctx.fillStyle = ((b.litSeed + 3) % 29) < b.litCut + 4 ? c.lit : c.win;
    pathRect(ctx, -w * 0.26, wy, w * 0.2, wh); ctx.fill();
    pathRect(ctx, w * 0.06, wy, w * 0.2, wh); ctx.fill();
    // 문
    ctx.fillStyle = c.trim; pathRect(ctx, -w * 0.18 - 0.012, yb - 0.15, w * 0.36 + 0.024, 0.15); ctx.fill();
    ctx.fillStyle = c.door; pathRect(ctx, -w * 0.18, yb - 0.135, w * 0.36, 0.135); ctx.fill();
  } else {
    // 감시탑 창 + 문
    ctx.fillStyle = c.win;
    pathRect(ctx, -w * 0.13, B.ay + h * 0.24, w * 0.26, h * 0.13); ctx.fill();
    ctx.fillStyle = ((b.litSeed + 5) % 29) < b.litCut ? c.lit : c.win;
    pathRect(ctx, -w * 0.13, B.ay + h * 0.52, w * 0.26, h * 0.13); ctx.fill();
    ctx.fillStyle = c.door;
    pathRect(ctx, -w * 0.17, yb - 0.13, w * 0.34, 0.13); ctx.fill();
  }
  const topY = -h;
  if (b.crenel) {
    // 총안
    ctx.fillStyle = c.roof;
    pathQuad(ctx, B.ax, B.ay, B.bx, B.by, B.cx, B.cy, B.dx, B.dy); ctx.fill();
    ctx.fillStyle = c.wall;
    for (let k = 0; k < 3; k++) {
      const mx = lerp(B.ax, B.bx, (k + 0.2) / 3);
      pathRect(ctx, mx, B.ay - 0.07, w * 0.19, 0.085); ctx.fill();
    }
    ctx.fillStyle = c.side;
    for (let k = 0; k < 2; k++) {
      const t = (k + 0.3) / 2;
      const mx = lerp(B.bx, B.cx, t) - w * 0.08;
      const my = lerp(B.by, B.cy, t);
      pathRect(ctx, mx, my - 0.07, w * 0.18, 0.085); ctx.fill();
    }
    // 작은 목조 전망 발코니
    ctx.fillStyle = c.beams || c.trim;
    pathRect(ctx, -w * 0.56, topY - 0.09, w * 1.12, 0.03); ctx.fill();
    ctx.fillStyle = c.trim;
    pathRect(ctx, -w * 0.52, topY - 0.06, w * 0.05, 0.065); ctx.fill();
    pathRect(ctx, w * 0.47, topY - 0.06, w * 0.05, 0.065); ctx.fill();
    ctx.fillStyle = c.wall;
    ctx.beginPath(); ctx.arc(skew * 0.5, topY - 0.11, 0.06, Math.PI, TAU); ctx.fill();
    drawFlag(ctx, skew * 0.5, topY - 0.11, 0.3, 0.062, c.acc, c.accLt, animT, animate, 1.1);
  } else {
    // 처마 + 갤러리 + 4각 첨탑
    ctx.fillStyle = c.trim;
    pathRect(ctx, -w * 0.58, topY - 0.045, w * 1.16, 0.05); ctx.fill();
    ctx.fillStyle = c.shade;
    pathRect(ctx, -w * 0.5, topY - 0.012, w, 0.032); ctx.fill();
    const spBase = topY - 0.04;
    const apexY = topY - rh * 1.32;
    const ex = w * 0.58;
    const cx0 = skew * 0.5;
    ctx.fillStyle = c.roof;
    pathTri(ctx, cx0 - ex, spBase + 0.018, cx0 + skew * 0.2, spBase - d * 0.08, cx0, apexY); ctx.fill();
    if (fine) {
      ctx.strokeStyle = c.roofLine; ctx.lineWidth = 0.016;
      ctx.beginPath();
      ctx.moveTo(cx0 - ex * 0.4, lerp(spBase + 0.012, apexY, 0.45)); ctx.lineTo(cx0 + skew * 0.08, lerp(spBase - d * 0.04, apexY, 0.45));
      ctx.stroke();
    }
    ctx.fillStyle = c.roofDk;
    pathTri(ctx, cx0 + skew * 0.2, spBase - d * 0.08, cx0 + ex, spBase + 0.018, cx0, apexY); ctx.fill();
    ctx.strokeStyle = c.roofLt; ctx.lineWidth = 0.022;
    ctx.beginPath(); ctx.moveTo(cx0, apexY + 0.02); ctx.lineTo(cx0, spBase); ctx.stroke();
    ctx.fillStyle = c.accLt;
    ctx.beginPath(); ctx.arc(cx0, apexY, 0.036, 0, TAU); ctx.fill();
    drawFlag(ctx, cx0, apexY - 0.025, 0.2, 0.05, c.acc, c.accLt, animT, animate, 0.5);
  }
}

/** 산업시대 역사(아치형 유리 지붕 + 시계 박공 + 큰 아치 창) */
function drawDetailStation(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const B = drawBoxWalls(ctx, w, d, h, 0, c);
  const yb = B.fly;
  const yt = B.ay;
  // 큰 아치 창 2 + 중앙 출입구
  for (let k = -1; k <= 1; k += 2) {
    const wx = k * w * 0.31;
    const ww = w * 0.2;
    const wh = h * 0.56;
    const yTop = yt + h * 0.14;
    ctx.fillStyle = c.trim;
    ctx.beginPath();
    ctx.moveTo(wx - ww * 0.5 - 0.014, yTop + wh + 0.012);
    ctx.lineTo(wx - ww * 0.5 - 0.014, yTop + ww * 0.4);
    ctx.arc(wx, yTop + ww * 0.4, ww * 0.5 + 0.014, Math.PI, 0);
    ctx.lineTo(wx + ww * 0.5 + 0.014, yTop + wh + 0.012);
    ctx.closePath();
    ctx.fill();
    const lit = ((k + 2) * 11 + b.litSeed) % 29 < b.litCut + 4;
    ctx.fillStyle = lit ? c.lit : c.win;
    ctx.beginPath();
    ctx.moveTo(wx - ww * 0.5, yTop + wh);
    ctx.lineTo(wx - ww * 0.5, yTop + ww * 0.4);
    ctx.arc(wx, yTop + ww * 0.4, ww * 0.5, Math.PI, 0);
    ctx.lineTo(wx + ww * 0.5, yTop + wh);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = c.roofDk; ctx.lineWidth = 0.016;
    ctx.beginPath();
    ctx.moveTo(wx, yTop + ww * 0.4); ctx.lineTo(wx, yTop + wh);
    ctx.moveTo(wx - ww * 0.5, yTop + wh * 0.62); ctx.lineTo(wx + ww * 0.5, yTop + wh * 0.62);
    ctx.stroke();
  }
  // 중앙 출입구
  const dw = w * 0.15;
  const dh = h * 0.62;
  ctx.fillStyle = c.trim;
  ctx.beginPath();
  ctx.moveTo(-dw * 0.5 - 0.014, yb); ctx.lineTo(-dw * 0.5 - 0.014, yb - dh * 0.6);
  ctx.arc(0, yb - dh * 0.6, dw * 0.5 + 0.014, Math.PI, 0);
  ctx.lineTo(dw * 0.5 + 0.014, yb); ctx.closePath(); ctx.fill();
  ctx.fillStyle = c.door;
  ctx.beginPath();
  ctx.moveTo(-dw * 0.5, yb); ctx.lineTo(-dw * 0.5, yb - dh * 0.6);
  ctx.arc(0, yb - dh * 0.6, dw * 0.5, Math.PI, 0);
  ctx.lineTo(dw * 0.5, yb); ctx.closePath(); ctx.fill();
  // 아치형 유리 지붕(배럴 볼트)
  const rx = w * 0.55;
  const arc = -h - rh * 2.15;
  ctx.fillStyle = c.roofLt;
  ctx.beginPath();
  ctx.moveTo(-rx, -h + 0.02);
  ctx.quadraticCurveTo(0, arc, rx, -h + 0.02);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = c.shade;
  ctx.beginPath();
  ctx.moveTo(0, -h + 0.02);
  ctx.quadraticCurveTo(rx * 0.7, -h - rh * 1.5, rx, -h + 0.02);
  ctx.closePath();
  ctx.fill();
  // 지붕 리브
  ctx.strokeStyle = c.roofDk; ctx.lineWidth = 0.026; ctx.lineCap = 'round';
  ctx.beginPath();
  for (let k = -1; k <= 1; k++) {
    const bx = k * rx * 0.48;
    ctx.moveTo(bx, -h + 0.02);
    ctx.quadraticCurveTo(bx * 1.12, -h - rh * 1.5 + 0.02, bx * 1.22, -h - rh * 1.28 + 0.02);
  }
  ctx.stroke();
  // 중앙 시계 박공
  const gy = -h - rh * 0.58;
  ctx.fillStyle = c.wall;
  pathTri(ctx, -w * 0.17, -h + 0.045, w * 0.17, -h + 0.045, 0, gy - 0.07); ctx.fill();
  ctx.strokeStyle = c.trim; ctx.lineWidth = 0.04; ctx.lineJoin = 'round';
  ctx.beginPath(); ctx.moveTo(-w * 0.17, -h + 0.035); ctx.lineTo(0, gy - 0.075); ctx.lineTo(w * 0.17, -h + 0.035); ctx.stroke();
  ctx.fillStyle = c.trim; ctx.beginPath(); ctx.arc(0, -h - rh * 0.25, 0.088, 0, TAU); ctx.fill();
  ctx.fillStyle = '#f5eedb'; ctx.beginPath(); ctx.arc(0, -h - rh * 0.25, 0.068, 0, TAU); ctx.fill();
  ctx.strokeStyle = '#3a3128'; ctx.lineWidth = 0.026; ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(0, -h - rh * 0.25); ctx.lineTo(0, -h - rh * 0.25 - 0.042);
  ctx.moveTo(0, -h - rh * 0.25); ctx.lineTo(0.03, -h - rh * 0.25 + 0.012);
  ctx.stroke();
}

/** 산업시대 벽돌 공장: 톱니지붕 + 불 켜진 창 + 높은 굴뚝(연기는 레벨 2) */
function drawDetailFactory(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const B = drawBoxWalls(ctx, w, d, h, 0, c);
  const yb = B.fly;
  const yt = B.ay;
  // 창 4개 + 중앙 큰 문
  const ww = w * 0.1;
  const wh = h * 0.48;
  const wy = yt + h * 0.15;
  let wi = 0;
  const xs = [-0.39, -0.25, 0.25, 0.39];
  for (let k = 0; k < xs.length; k++) {
    const wx = xs[k] * w - ww * 0.5;
    ctx.fillStyle = c.trim;
    pathRect(ctx, wx - 0.012, wy - 0.012, ww + 0.024, wh + 0.024); ctx.fill();
    const lit = ((wi * 13 + b.litSeed * 3) % 29) < b.litCut + 5;
    ctx.fillStyle = lit ? c.lit : c.win;
    pathRect(ctx, wx, wy, ww, wh); ctx.fill();
    ctx.strokeStyle = c.roofDk; ctx.lineWidth = 0.012;
    ctx.beginPath();
    ctx.moveTo(wx + ww * 0.5, wy); ctx.lineTo(wx + ww * 0.5, wy + wh);
    ctx.moveTo(wx, wy + wh * 0.5); ctx.lineTo(wx + ww, wy + wh * 0.5);
    ctx.stroke();
    wi++;
  }
  const dw = w * 0.15;
  const dh = h * 0.78;
  ctx.fillStyle = c.trim;
  pathRect(ctx, -dw * 0.5 - 0.014, yb - dh - 0.016, dw + 0.028, dh + 0.008); ctx.fill();
  ctx.fillStyle = c.door;
  pathRect(ctx, -dw * 0.5, yb - dh, dw, dh); ctx.fill();
  ctx.strokeStyle = c.trim; ctx.lineWidth = 0.016;
  ctx.beginPath();
  ctx.moveTo(0, yb - dh); ctx.lineTo(0, yb);
  for (let k = 1; k < 4; k++) { ctx.moveTo(-dw * 0.5, yb - dh * (k / 4)); ctx.lineTo(dw * 0.5, yb - dh * (k / 4)); }
  ctx.stroke();
  // 톱니지붕 3개
  drawFlatTop(ctx, b, 0.032);
  const nT = 3;
  const span = w * 0.9;
  const x0 = -span * 0.5;
  const tw = span / nT;
  for (let k = 0; k < nT; k++) {
    const sx0 = x0 + k * tw;
    ctx.fillStyle = c.roofDk;
    pathTri(ctx, sx0, -h + 0.012, sx0 + tw * 0.9, -h - rh, sx0 + tw - 0.012, -h + 0.012); ctx.fill();
    ctx.strokeStyle = c.roofLt; ctx.lineWidth = 0.024;
    ctx.beginPath(); ctx.moveTo(sx0 + 0.01, -h + 0.004); ctx.lineTo(sx0 + tw * 0.9, -h - rh + 0.012); ctx.stroke();
    // 수직 유리면
    ctx.fillStyle = ((k * 7 + b.litSeed) % 23) < b.litCut + 5 ? c.lit : c.win;
    pathRect(ctx, sx0 + tw - 0.07, -h - rh * 0.86, 0.05, rh * 0.82); ctx.fill();
    ctx.strokeStyle = c.roofDk; ctx.lineWidth = 0.014;
    ctx.beginPath(); ctx.moveTo(sx0 + tw - 0.07, -h - rh * 0.86); ctx.lineTo(sx0 + tw - 0.07, -h - 0.004); ctx.stroke();
  }
  // 굴뚝
  if (b.stacks) {
    for (let k = 0; k < b.stacks.length; k++) {
      const st = b.stacks[k];
      drawStack(ctx, st.x, st.yBase, st.yTop, st.w, c, fine);
    }
  }
}

/** 근세/산업 풍차: 회전하는 날개 4개 (reducedMotion이면 정지) */
function drawDetailWindmill(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const B = drawBoxWalls(ctx, w, d, h, 0, c);
  const yb = B.fly;
  const yt = B.ay;
  // 문 + 창
  ctx.fillStyle = c.trim; pathRect(ctx, -w * 0.17, yb - 0.165, w * 0.34, 0.165); ctx.fill();
  ctx.fillStyle = c.door; pathRect(ctx, -w * 0.15, yb - 0.15, w * 0.3, 0.15); ctx.fill();
  ctx.fillStyle = c.win; pathRect(ctx, -w * 0.1, yt + h * 0.28, w * 0.2, h * 0.16); ctx.fill();
  ctx.strokeStyle = c.beams; ctx.lineWidth = 0.024; ctx.lineCap = 'butt';
  ctx.beginPath();
  ctx.moveTo(-w * 0.5 + 0.014, yt); ctx.lineTo(-w * 0.5 + 0.014, yb);
  ctx.moveTo(w * 0.5 - 0.014, yt); ctx.lineTo(w * 0.5 - 0.014, yb);
  ctx.moveTo(-w * 0.5 + 0.014, yt + h * 0.52); ctx.lineTo(w * 0.5 - 0.014, yt + h * 0.52);
  ctx.stroke();
  // 원뿔 지붕
  const topY = -h;
  const ex = w * 0.64;
  const apexY = topY - rh * 1.12;
  ctx.fillStyle = c.shade; pathRect(ctx, -w * 0.5, topY - 0.012, w, 0.036); ctx.fill();
  ctx.fillStyle = c.roof;
  pathTri(ctx, -ex, topY, 0, apexY, w * 0.16, topY - d * 0.05); ctx.fill();
  ctx.fillStyle = c.roofDk;
  pathTri(ctx, w * 0.16, topY - d * 0.05, ex, topY, 0, apexY); ctx.fill();
  // 날개 4개 (스프라이트 굽기 중에는 기록만 하고 라이브 오버레이로 회전)
  const hubY = topY + rh * 0.3;
  if (_detailBake) {
    const pt = bakePoint(ctx, 0, hubY);
    _detailBake.sails.push({ x: pt.x, y: pt.y, variant: b.variant, beam: c.beams, hub: c.trim, hubDk: c.door });
  } else {
    drawDetailWindmillSails(ctx, 0, hubY, b.variant, c.beams, c.trim, c.door, animT, animate);
  }
}

/** 풍차 날개 4개(허브 포함). x,y = 허브 중심 (도시 로컬 좌표) */
function drawDetailWindmillSails(ctx, x, y, variant, beam, hub, hubDk, animT, animate) {
  const ang0 = animate ? animT * 0.55 + variant : 0.55;
  ctx.save();
  ctx.translate(x, y);
  for (let k = 0; k < 4; k++) {
    ctx.save();
    ctx.rotate(ang0 + k * Math.PI * 0.5);
    ctx.strokeStyle = beam; ctx.lineWidth = 0.036; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0.45, 0); ctx.stroke();
    ctx.fillStyle = k % 2 === 0 ? '#eadfc7' : '#d7c9ac';
    pathQuad(ctx, 0.1, -0.022, 0.44, -0.022, 0.42, -0.135, 0.135, -0.115); ctx.fill();
    ctx.strokeStyle = 'rgba(70,54,36,0.75)'; ctx.lineWidth = 0.016;
    ctx.beginPath();
    ctx.moveTo(0.13, -0.068); ctx.lineTo(0.43, -0.078);
    ctx.moveTo(0.2, -0.03); ctx.lineTo(0.21, -0.115);
    ctx.stroke();
    ctx.restore();
  }
  ctx.fillStyle = hub; ctx.beginPath(); ctx.arc(0, 0, 0.048, 0, TAU); ctx.fill();
  ctx.fillStyle = hubDk; ctx.beginPath(); ctx.arc(0, 0, 0.022, 0, TAU); ctx.fill();
  ctx.restore();
}

/** 현대 전망/방송 타워(수도 랜드마크): 기단 로비 + 원뿔대 샤프트 + 전망대 포드 + 안테나 + 장애등 */
function drawDetailTvTower(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  // 기단 로비
  const pw = w * 0.82;
  const pd = d * 0.66;
  const ph = 0.17;
  ctx.save();
  ctx.translate(0, d * 0.05);
  const B = drawBoxWalls(ctx, pw, pd, ph, 0, c);
  ctx.fillStyle = c.win;
  pathRect(ctx, -pw * 0.39, B.ay + 0.04, pw * 0.3, ph * 0.46); ctx.fill();
  pathRect(ctx, pw * 0.09, B.ay + 0.04, pw * 0.3, ph * 0.46); ctx.fill();
  ctx.fillStyle = c.lit;
  pathRect(ctx, pw * 0.09, B.ay + 0.04, pw * 0.14, ph * 0.46); ctx.fill();
  ctx.fillStyle = c.door;
  pathRect(ctx, -0.038, B.fly - 0.09, 0.076, 0.09); ctx.fill();
  drawFlatTop(ctx, { c: { roof: c.roof, roofDk: c.roofDk, roofLt: c.roofLt, wall: c.trim } }, 0.034);
  ctx.fillStyle = c.acc;
  pathRect(ctx, -pw * 0.5, B.ay + 0.004, pw, 0.022); ctx.fill();
  ctx.restore();
  // 샤프트
  const baseY = -ph + d * 0.02;
  const topY = -h;
  const hwB = 0.066;
  const hwT = 0.024;
  ctx.fillStyle = c.wall;
  pathQuad(ctx, -hwB, baseY, hwB, baseY, hwT, topY, -hwT, topY); ctx.fill();
  ctx.fillStyle = c.side;
  pathQuad(ctx, hwB * 0.22, baseY, hwB, baseY, hwT, topY, hwT * 0.22, topY); ctx.fill();
  // 문명색 고리
  ctx.fillStyle = c.acc;
  const r1 = lerp(baseY, topY, 0.34);
  const r2 = lerp(baseY, topY, 0.56);
  pathQuad(ctx, -0.052, r1, 0.052, r1, 0.045, r1 - 0.05, -0.045, r1 - 0.05); ctx.fill();
  pathQuad(ctx, -0.043, r2, 0.043, r2, 0.038, r2 - 0.044, -0.038, r2 - 0.044); ctx.fill();
  // 전망대 포드 (문명색 띠 + 유리 창띠 + 불 켜진 창)
  const podY = lerp(baseY, topY, 0.73);
  ctx.fillStyle = 'rgba(7,11,13,0.26)';
  ctx.beginPath(); ctx.ellipse(0.02, podY + 0.06, 0.1, 0.04, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = c.roofDk;
  ctx.beginPath(); ctx.ellipse(0, podY + 0.052, 0.085, 0.04, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = c.acc;
  ctx.beginPath(); ctx.ellipse(0, podY + 0.032, 0.245, 0.095, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = c.wall;
  ctx.beginPath(); ctx.ellipse(0, podY, 0.24, 0.096, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = c.side;
  ctx.beginPath(); ctx.ellipse(0.02, podY + 0.036, 0.228, 0.052, 0, 0.08, Math.PI - 0.08); ctx.fill();
  ctx.fillStyle = c.win;
  ctx.beginPath(); ctx.ellipse(0, podY - 0.01, 0.212, 0.056, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = c.lit;
  for (let k = 0; k < 6; k++) {
    if ((k * 5 + b.litSeed) % 23 >= b.litCut + 7) continue;
    const lx = -0.15 + k * 0.06;
    pathRect(ctx, lx - 0.02, podY - 0.04, 0.044, 0.032); ctx.fill();
  }
  ctx.fillStyle = c.trim;
  ctx.beginPath(); ctx.ellipse(0, podY - 0.054, 0.155, 0.042, 0, 0, TAU); ctx.fill();
  // 안테나 마스트 + 보조 안테나
  ctx.strokeStyle = c.roofLine; ctx.lineWidth = 0.034; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(0, podY - 0.055); ctx.lineTo(0, -h - 0.33); ctx.stroke();
  ctx.lineWidth = 0.024;
  ctx.beginPath();
  ctx.moveTo(-0.06, podY - 0.04); ctx.lineTo(-0.06, podY - 0.15);
  ctx.moveTo(0.06, podY - 0.04); ctx.lineTo(0.06, podY - 0.15);
  ctx.stroke();
  // 항공 장애등
  const bl = animate ? Math.sin(animT * 2.8 + b.variant) > -0.25 : true;
  if (bl) { ctx.fillStyle = 'rgba(255,120,96,0.28)'; ctx.beginPath(); ctx.arc(0, -h - 0.345, 0.085, 0, TAU); ctx.fill(); }
  ctx.fillStyle = bl ? '#ff6a55' : '#8f3b32';
  ctx.beginPath(); ctx.arc(0, -h - 0.345, 0.032, 0, TAU); ctx.fill();
}

/** 건물 아키타입 디스패처: 건물 앵커로 이동 후 해당 시대 건축 양식으로 그림 (save/restore 대신 translate 왕복) */
function drawDetailBuilding(ctx, b, animT, animate, fine) {
  ctx.translate(b.x, b.y);
  switch (b.arch) {
    case 'gable': drawDetailGable(ctx, b, animT, animate, fine); break;
    case 'hip': drawDetailHip(ctx, b, animT, animate, fine); break;
    case 'mud': drawDetailMud(ctx, b, animT, animate, fine); break;
    case 'flat': drawDetailFlatModern(ctx, b, animT, animate, fine); break;
    case 'glass': drawDetailGlass(ctx, b, animT, animate, fine); break;
    case 'columned': drawDetailColumned(ctx, b, animT, animate, fine); break;
    case 'dome': drawDetailDome(ctx, b, animT, animate, fine); break;
    case 'roundhut': drawDetailRoundHut(ctx, b, animT, animate, fine); break;
    case 'tent': drawDetailTent(ctx, b); break;
    case 'obelisk': drawDetailObelisk(ctx, b, fine); break;
    case 'amphitheater': drawDetailAmphitheater(ctx, b, animT, animate, fine); break;
    case 'church': drawDetailChurch(ctx, b, animT, animate, fine); break;
    case 'castle': drawDetailCastle(ctx, b, animT, animate, fine); break;
    case 'tower': drawDetailTower(ctx, b, animT, animate, fine); break;
    case 'station': drawDetailStation(ctx, b, animT, animate, fine); break;
    case 'factory': drawDetailFactory(ctx, b, animT, animate, fine); break;
    case 'windmill': drawDetailWindmill(ctx, b, animT, animate, fine); break;
    case 'tv': drawDetailTvTower(ctx, b, animT, animate, fine); break;
    default: break;
  }
  ctx.translate(-b.x, -b.y);
}

/* ---- 원거리 LOD(px/tile < DETAIL_LOD_PX): 건물 실루엣 중심 간략 드로잉 ----
 * 광역 뷰(늦은 게임에서 수십 도시가 동시에 보이는 배율)에서 드로우 콜을 1/3 이하로 줄인다.
 * 같은 레이아웃/팔레트를 쓰므로 근거리 LOD로 넘어갈 때 형태·색은 그대로고 세부 묘사만 살아난다. */

function drawFlagFar(ctx, x, y, poleH, size, colA, colB, animT, animate, phase) {
  if (_detailBake) {
    const pt = bakePoint(ctx, x, y);
    _detailBake.flags.push({ x: pt.x, y: pt.y, poleH, size: size * 1.02, colA, colB, phase: phase || 0 });
    return;
  }
  ctx.strokeStyle = 'rgba(30,22,16,0.92)';
  ctx.lineWidth = Math.max(0.024, size * 0.2);
  ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y - poleH); ctx.stroke();
  const wv = animate ? Math.sin(animT * 5 + phase) * 0.25 : 0.1;
  const top = y - poleH;
  ctx.fillStyle = colB;
  ctx.beginPath();
  ctx.moveTo(x, top);
  ctx.quadraticCurveTo(x + size, top - size * 0.25 + wv * size, x + size * 1.9, top + wv * size * 0.5);
  ctx.lineTo(x + size * 1.5, top + size * 1.05);
  ctx.quadraticCurveTo(x + size * 0.7, top + size * 0.8 - wv * size * 0.8, x, top + size * 1.05);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = colA;
  ctx.beginPath();
  ctx.moveTo(x, top);
  ctx.quadraticCurveTo(x + size * 0.5, top - size * 0.1 + wv * size, x + size, top + wv * size * 0.6);
  ctx.lineTo(x + size * 0.85, top + size * 0.98);
  ctx.quadraticCurveTo(x + size * 0.4, top + size * 0.78 - wv * size * 0.6, x, top + size * 1.05);
  ctx.closePath();
  ctx.fill();
}

/** 원거리 LOD용 그림자 일괄 배치: 도시의 모든 건물 접지 그림자를 한 path로 */
function drawDetailShadows(ctx, bs) {
  ctx.fillStyle = 'rgba(7,11,13,0.28)';
  ctx.beginPath();
  for (let k = 0; k < bs.length; k++) {
    const b = bs[k];
    let sx; let sy; let rx; let ry;
    if (b.arch === 'roundhut') { sx = b.x + 0.035; sy = b.y + b.d * 0.14 + b.w * 0.09; rx = b.w * 0.58; ry = b.w * 0.22; }
    else if (b.arch === 'tent') { sx = b.x + 0.035; sy = b.y + b.d * 0.25; rx = b.w * 0.5; ry = b.d * 0.29; }
    else if (b.arch === 'obelisk' || b.arch === 'tv') continue;
    else if (b.arch === 'amphitheater') { sx = b.x + 0.04; sy = b.y + 0.12; rx = b.w * 0.52; ry = b.d * 0.43; }
    else { sx = b.x + b.skew * 0.35 + b.w * 0.07; sy = b.y + b.d * 0.36; rx = b.w * 0.6; ry = b.d * 0.44; }
    ctx.moveTo(sx + rx, sy);
    ctx.ellipse(sx, sy, rx, ry, 0, 0, TAU);
  }
  ctx.fill();
}

/** 원거리 LOD 박스 몸체: 옆면 + 앞면만 (그림자는 drawDetailShadows에서 일괄) */
function drawWallsFar(ctx, w, d, h, skew, c) {
  const B = boxGeom(w, d, h, skew);
  ctx.fillStyle = c.side;
  if (skew >= 0) pathQuad(ctx, B.frx, B.fry, B.brx, B.bry, B.cx, B.cy, B.bx, B.by);
  else pathQuad(ctx, B.flx, B.fly, B.blx, B.bly, B.dx, B.dy, B.ax, B.ay);
  ctx.fill();
  ctx.fillStyle = c.wall;
  pathQuad(ctx, B.flx, B.fly, B.frx, B.fry, B.bx, B.by, B.ax, B.ay);
  ctx.fill();
  return B;
}

function drawDetailGableFar(ctx, b, animT, animate) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const skew = b.skew;
  const B = drawWallsFar(ctx, w, d, h, skew, c);
  const yb = B.fly;
  const yt = B.ay;
  // 문 + 창 (한 path)
  const ww = Math.max(0.078, w * 0.13);
  const wh = Math.max(0.082, h * 0.21);
  const wy = yt + h * 0.16;
  const dw = Math.min(w * 0.2, 0.1);
  const dh = Math.min(h * 0.52, 0.14);
  const dx = b.doorOff * w * 0.8 - dw * 0.5;
  ctx.fillStyle = c.win;
  ctx.beginPath();
  ctx.rect(-w * 0.29 - ww * 0.5, wy, ww, wh);
  ctx.rect(w * 0.29 - ww * 0.5, wy, ww, wh);
  if (h > 0.36) {
    ctx.rect(-w * 0.29 - ww * 0.5, wy + h * 0.36, ww, wh);
    ctx.rect(w * 0.29 - ww * 0.5, wy + h * 0.36, ww, wh);
  }
  ctx.rect(dx, yb - dh, dw, dh);
  ctx.fill();
  // 지붕(맞배): 박공 끝 + 앞 경사면
  const ow = b.style === 'thatch' ? 0.075 : 0.05;
  const ridgeY = -h - rh;
  const rlx = -w * 0.5 + skew * 0.5 + ow * 0.15;
  const rrx = w * 0.5 + skew * 0.5 - ow * 0.15;
  const eax = -w * 0.5 - ow;
  const eay = d * 0.5 - h + ow * 0.62;
  const ebx = w * 0.5 + ow;
  const eby = eay;
  ctx.fillStyle = b.gableWall ? c.wall : c.roofDk;
  if (skew >= 0) pathTri(ctx, ebx, eby, w * 0.5 + skew + ow, -d * 0.5 - h, rrx, ridgeY);
  else pathTri(ctx, eax, eay, -w * 0.5 + skew - ow, -d * 0.5 - h, rlx, ridgeY);
  ctx.fill();
  ctx.fillStyle = c.roof;
  pathQuad(ctx, eax, eay, ebx, eby, rrx, ridgeY, rlx, ridgeY);
  ctx.fill();
  if (b.chimney) {
    ctx.fillStyle = c.side;
    ctx.fillRect(b.chimX - 0.034, ridgeY + rh * 0.1, 0.068, 0.15);
  }
  if (b.banner || b.landmark) drawFlagFar(ctx, rrx - 0.02, ridgeY, 0.26, 0.058, c.acc, c.accLt, animT, animate, b.variant * 0.1);
}

function drawDetailHipFar(ctx, b) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const skew = b.skew;
  const B = drawWallsFar(ctx, w, d, h, skew, c);
  const yb = B.fly;
  // 문 + 창 한 path
  ctx.fillStyle = c.win;
  ctx.beginPath();
  ctx.rect(-w * 0.34, B.ay + h * 0.24, 0.07, 0.07);
  ctx.rect(w * 0.22, B.ay + h * 0.24, 0.07, 0.07);
  ctx.rect(b.doorOff * w * 0.8 - 0.04, yb - Math.min(h * 0.54, 0.14), 0.085, Math.min(h * 0.54, 0.14));
  ctx.fill();
  // 우진각 지붕
  const ow = 0.05;
  const rh = b.rh;
  const ridgeY = -h - rh;
  const cxm = skew * 0.5;
  const half = Math.max(0.015, w * 0.5 - d * 0.56) - ow * 0.4;
  const eax = -w * 0.5 - ow;
  const eay = d * 0.5 - h + ow * 0.62;
  const ebx = w * 0.5 + ow;
  ctx.fillStyle = c.roofDk;
  if (skew >= 0) pathTri(ctx, ebx, eay, w * 0.5 + skew + ow, -d * 0.5 - h, cxm + half, ridgeY);
  else pathTri(ctx, eax, eay, -w * 0.5 + skew - ow, -d * 0.5 - h, cxm - half, ridgeY);
  ctx.fill();
  ctx.fillStyle = c.roof;
  pathQuad(ctx, eax, eay, ebx, eay, cxm + half, ridgeY, cxm - half, ridgeY);
  ctx.fill();
}

function drawDetailMudFar(ctx, b) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const skew = b.skew;
  const B = drawWallsFar(ctx, w, d, h, skew, c);
  // 평지붕
  ctx.fillStyle = c.roof;
  pathQuad(ctx, B.dx, B.dy, B.cx, B.cy, B.bx, B.by, B.ax, B.ay);
  ctx.fill();
  // 문 + 창 한 path
  const dx = b.doorOff * w * 0.7 - 0.042;
  const dh = Math.min(h * 0.52, 0.14);
  ctx.fillStyle = c.win;
  ctx.beginPath();
  ctx.rect(-w * 0.32, B.ay + h * 0.42, 0.07, 0.07);
  ctx.rect(w * 0.2, B.ay + h * 0.42, 0.07, 0.07);
  ctx.rect(dx, B.fly - dh, 0.085, dh);
  ctx.fill();
  // 천 차양 힌트(문명색)
  ctx.fillStyle = c.acc;
  ctx.fillRect(b.doorOff * w * 0.8 - w * 0.1, B.ay + 0.03, w * 0.22, 0.07);
}

function drawDetailRoundHutFar(ctx, b, animT, animate) {
  const c = b.c;
  const w = b.w;
  const h = b.h;
  const rh = b.rh;
  const rx = w * 0.5;
  const ry = w * 0.21;
  const cy0 = b.d * 0.14;
  const topY = cy0 - h;
  // 벽체
  ctx.fillStyle = c.wall;
  ctx.beginPath();
  ctx.moveTo(-rx, topY);
  ctx.lineTo(-rx, cy0);
  ctx.ellipse(0, cy0, rx, ry, 0, Math.PI, 0, true);
  ctx.lineTo(rx, topY);
  ctx.closePath();
  ctx.fill();
  // 문
  const dh = Math.min(h * 0.66, 0.16);
  ctx.fillStyle = c.door;
  ctx.fillRect((b.doorOff || 0) * rx - 0.05, cy0 + ry * 0.42 - dh, 0.1, dh);
  // 원추 지붕
  const ex = rx * 1.3;
  const ey = ry * 1.2;
  const apexY = topY - rh;
  ctx.fillStyle = c.roof;
  ctx.beginPath();
  ctx.moveTo(-ex, topY + 0.012);
  ctx.lineTo(0.015, apexY);
  ctx.lineTo(ex, topY + 0.012);
  ctx.ellipse(0, topY + 0.012, ex, ey, 0, 0, Math.PI, false);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = c.roofDk;
  ctx.beginPath();
  ctx.moveTo(0.015, apexY);
  ctx.lineTo(ex, topY + 0.012);
  ctx.ellipse(0, topY + 0.012, ex, ey, 0, 0, Math.PI * 0.5, false);
  ctx.closePath();
  ctx.fill();
  if (b.banner) drawFlagFar(ctx, 0.015, apexY + 0.03, 0.3, 0.062, c.acc, c.accLt, animT, animate, 0.6);
}

function drawDetailTentFar(ctx, b) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const hw = w * 0.5;
  const baseY = d * 0.22;
  const apexY = -h - rh + 0.04;
  ctx.fillStyle = c.roof;
  ctx.beginPath();
  ctx.moveTo(-hw, baseY);
  ctx.lineTo(0, apexY);
  ctx.lineTo(hw * 0.86, baseY);
  ctx.quadraticCurveTo(0, baseY + d * 0.22, -hw, baseY);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = c.roofDk;
  pathTri(ctx, 0.04, apexY, hw * 0.9, baseY - 0.01, -0.02, baseY + d * 0.2);
  ctx.fill();
  ctx.fillStyle = c.acc;
  const ty = lerp(apexY, baseY, 0.44);
  pathQuad(ctx, -hw * 0.4, ty + 0.02, hw * 0.36, ty + 0.02, hw * 0.34, ty - 0.045, -hw * 0.4, ty - 0.04);
  ctx.fill();
  ctx.fillStyle = c.door;
  pathTri(ctx, -hw * 0.22, baseY + 0.016, hw * 0.18, baseY, 0, apexY + (baseY - apexY) * 0.42);
  ctx.fill();
}

function drawDetailObeliskFar(ctx, b) {
  const c = b.c;
  const w = b.w;
  const h = b.h;
  const d = b.d;
  const bw = w * 0.5;
  const tw = w * 0.27;
  const baseY = d * 0.3;
  const topY = -h * 0.84;
  ctx.fillStyle = c.wall;
  ctx.beginPath();
  ctx.rect(-bw * 1.3, baseY - 0.16, bw * 2.6, 0.16);
  ctx.fill();
  ctx.fillStyle = c.trim;
  ctx.fillRect(-bw * 1.35, baseY - 0.17, bw * 2.7, 0.03);
  ctx.fillStyle = c.side;
  pathQuad(ctx, bw * 0.25, baseY - 0.16, bw, baseY - 0.16, tw, topY, tw * 0.25, topY);
  ctx.fill();
  ctx.fillStyle = c.wall;
  pathQuad(ctx, -bw, baseY - 0.16, bw * 0.3, baseY - 0.16, tw, topY, -tw, topY);
  ctx.fill();
  ctx.fillStyle = '#e6c672';
  pathTri(ctx, -tw * 1.08, topY + 0.004, tw * 1.08, topY + 0.004, 0.008, topY - 0.15);
  ctx.fill();
}

function drawDetailFlatFar(ctx, b) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const skew = b.skew;
  const B = drawWallsFar(ctx, w, d, h, skew, c);
  const yt = B.ay;
  // 평지붕
  ctx.fillStyle = c.roof;
  pathQuad(ctx, B.dx, B.dy, B.cx, B.cy, B.bx, B.by, B.ax, B.ay);
  ctx.fill();
  ctx.fillStyle = c.roofLt;
  ctx.fillRect(-w * 0.5, yt - 0.024, w, 0.036);
  // 창: 어두운 창 한 path + 불 켜진 창 한 path
  const floors = b.floors || 5;
  const cols = b.cols || 3;
  const padX = w * 0.14;
  const padTop = Math.max(0.05, h * 0.08);
  const padBot = Math.min(h * 0.14, 0.13);
  const gh = (h - padTop - padBot) / floors;
  const gw = (w - padX * 2) / cols;
  ctx.fillStyle = c.win;
  ctx.beginPath();
  if (b.band) {
    for (let f = 0; f < floors; f++) ctx.rect(-w * 0.5 + padX * 0.6, yt + padTop + f * gh + gh * 0.2, w - padX * 1.2, gh * 0.54);
  } else {
    for (let f = 0; f < floors; f++) {
      const y = yt + padTop + f * gh + gh * 0.16;
      for (let k = 0; k < cols; k++) ctx.rect(-w * 0.5 + padX + k * gw + gw * 0.16, y, gw * 0.68, gh * 0.6);
    }
  }
  ctx.fill();
  ctx.fillStyle = c.lit;
  ctx.beginPath();
  if (b.band) {
    const bw = w - padX * 1.2;
    for (let f = 0; f < floors; f++) {
      for (let k = 0; k < cols; k++) {
        if ((f * 5 + k * 11 + b.litSeed) % 23 >= b.litCut) continue;
        ctx.rect(-w * 0.5 + padX * 0.6 + (k + 0.12) * (bw / cols), yt + padTop + f * gh + gh * 0.25, (bw / cols) * 0.74, gh * 0.44);
      }
    }
  } else {
    for (let f = 0; f < floors; f++) {
      const y = yt + padTop + f * gh + gh * 0.16;
      for (let k = 0; k < cols; k++) {
        if ((f * 5 + k * 17 + b.litSeed * 3) % 29 < b.litCut) ctx.rect(-w * 0.5 + padX + k * gw + gw * 0.16, y, gw * 0.68, gh * 0.6);
      }
    }
  }
  ctx.fill();
  if (b.band) {
    ctx.fillStyle = c.acc;
    ctx.fillRect(-w * 0.5, yt + 0.006, w, Math.max(0.036, h * 0.04));
  }
  // 현관
  const dw = Math.min(w * 0.3, 0.15);
  const dh = Math.min(0.14, h * 0.24);
  ctx.fillStyle = c.door;
  ctx.fillRect(-dw * 0.5, B.fly - dh, dw, dh);
  // 옥상 설비
  ctx.fillStyle = c.wall;
  ctx.fillRect(skew * 0.3 + w * 0.06 - 0.085, -h - 0.1, 0.17, 0.085);
}

function drawDetailGlassFar(ctx, b, animT, animate) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const skew = b.skew;
  const B = drawWallsFar(ctx, w, d, h, skew, c);
  const yt = B.ay;
  const floors = b.floors || 9;
  const cols = b.cols || 4;
  const padX = w * 0.1;
  const padBot = Math.min(0.16, h * 0.16);
  const gw = (w - padX * 2) / cols;
  // 반사 띠 + 불 켜진 창 (2 path)
  ctx.fillStyle = c.glass;
  ctx.beginPath();
  ctx.rect(-w * 0.5 + padX + gw * 0.92, yt + 0.05, gw * 0.9, h - 0.05 - padBot);
  ctx.rect(-w * 0.5 + padX + gw * (cols - 1.35), yt + 0.05, gw * 0.55, h - 0.05 - padBot);
  ctx.fill();
  ctx.fillStyle = c.lit;
  ctx.beginPath();
  const gh = (h - 0.05 - padBot) / floors;
  for (let f = 0; f < floors; f++) {
    for (let k = 0; k < cols; k++) {
      if ((f * 7 + k * 13 + b.litSeed * 5) % 31 >= b.litCut) continue;
      ctx.rect(-w * 0.5 + padX + k * gw + 0.012, yt + 0.05 + f * gh + 0.014, gw - 0.024, gh - 0.03);
    }
  }
  ctx.fill();
  // 옆면 밝은 유리 한 줄
  sideQuad(ctx, w, d, h, skew, 0.14, 0.5, 0.08, 0.86, c.side);
  // 크라운 + 옥상
  ctx.fillStyle = c.acc;
  ctx.fillRect(-w * 0.5, yt - 0.004, w, Math.max(0.04, h * 0.034));
  ctx.fillStyle = c.roof;
  pathQuad(ctx, B.dx, B.dy, B.cx, B.cy, B.bx, B.by, B.ax, B.ay);
  ctx.fill();
  // 현관
  const dw = Math.min(w * 0.4, 0.2);
  const dh = Math.min(0.15, h * 0.15);
  ctx.fillStyle = c.door;
  ctx.fillRect(-dw * 0.5, B.fly - dh, dw, dh);
  // 안테나 + 장애등
  const mx = skew * 0.5;
  ctx.strokeStyle = c.roofLine;
  ctx.lineWidth = 0.03;
  ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(mx, -h); ctx.lineTo(mx, -h - 0.18); ctx.stroke();
  ctx.fillStyle = (animate ? Math.sin(animT * 2.6 + b.variant) > -0.3 : true) ? '#e8604f' : '#8a3f37';
  ctx.beginPath(); ctx.arc(mx, -h - 0.19, 0.03, 0, TAU); ctx.fill();
}

function drawDetailColumnedFar(ctx, b, animT, animate, fine) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const colN = b.cols || 4;
  // 기단
  ctx.save();
  ctx.translate(0, d * 0.12);
  const Bp = drawWallsFar(ctx, w * 1.02, d * 0.8, 0.1, 0.02, c);
  ctx.fillStyle = c.wall;
  pathQuad(ctx, Bp.dx, Bp.dy, Bp.cx, Bp.cy, Bp.bx, Bp.by, Bp.ax, Bp.ay);
  ctx.fill();
  ctx.restore();
  // 셀라 + 지붕
  const cw = w * 0.68;
  const cd = d * 0.46;
  const ch = h * 0.74;
  ctx.save();
  ctx.translate(0, -d * 0.1);
  drawWallsFar(ctx, cw, cd, ch, w * 0.035, c);
  ctx.fillStyle = c.roofDk;
  pathQuad(ctx, -cw * 0.5, cd * 0.5 - ch + 0.001, cw * 0.5, cd * 0.5 - ch + 0.001, cw * 0.5 + w * 0.035, -cd * 0.5 - ch, -cw * 0.5 + w * 0.035, -cd * 0.5 - ch);
  ctx.fill();
  ctx.restore();
  // 열주(한 path) + 엔타블러처 + 박공
  const colTop = d * 0.27 - h * 0.94;
  const colBot = d * 0.31;
  const span = w * 0.43;
  const cwCol = Math.min(0.07, (w * 0.9) / colN * 0.46);
  ctx.fillStyle = c.trim;
  ctx.beginPath();
  for (let k = 0; k < colN; k++) {
    const cx0 = -span + (k / (colN - 1)) * span * 2;
    ctx.rect(cx0 - cwCol * 0.5, colTop, cwCol, colBot - colTop);
  }
  ctx.fill();
  const entY = colTop - 0.085;
  ctx.fillStyle = c.wall;
  ctx.fillRect(-w * 0.5, entY, w, 0.075);
  ctx.fillStyle = c.acc;
  ctx.fillRect(-w * 0.5, entY + 0.012, w, 0.022);
  if (b.dome) {
    const baseY = entY - 0.01;
    ctx.fillStyle = c.roof;
    ctx.beginPath();
    ctx.ellipse(0, baseY - 0.04, w * 0.2, rh * 1.05, 0, Math.PI, 0, false);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = c.wall;
    ctx.fillRect(-w * 0.17, baseY - 0.05, w * 0.34, 0.06);
    drawFlagFar(ctx, 0, baseY - 0.1 - rh * 0.95, 0.22, 0.05, c.acc, c.accLt, animT, animate, 0.9);
  } else {
    const apexY = entY - rh * 1.05;
    ctx.fillStyle = c.roof;
    pathTri(ctx, -w * 0.52, entY + 0.01, w * 0.52, entY + 0.01, 0, apexY);
    ctx.fill();
    ctx.fillStyle = c.acc;
    pathTri(ctx, -w * 0.3, entY - 0.004, w * 0.3, entY - 0.004, 0, entY - rh * 0.62);
    ctx.fill();
    ctx.fillStyle = c.accLt;
    ctx.beginPath(); ctx.arc(0, apexY, 0.05, 0, TAU); ctx.fill();
    if (b.landmark) drawFlagFar(ctx, 0, apexY - 0.02, 0.24, 0.052, c.acc, c.accLt, animT, animate, 0.3);
  }
}

function drawDetailDomeFar(ctx, b, animT, animate) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const colN = b.cols || 4;
  const B = drawWallsFar(ctx, w, d, h, 0, c);
  // 열주(한 path) + 문
  const span = w * 0.3;
  const colTop = B.fly - h * 0.92;
  const cwCol = Math.min(0.064, (span * 2) / colN * 0.44);
  ctx.fillStyle = c.door;
  ctx.fillRect(-w * 0.09, B.fly - h * 0.68, w * 0.18, h * 0.68);
  ctx.fillStyle = c.trim;
  ctx.beginPath();
  for (let k = 0; k < colN; k++) {
    const cx0 = -span + (k / (colN - 1)) * span * 2;
    ctx.rect(cx0 - cwCol * 0.5, colTop, cwCol, B.fly - colTop);
  }
  ctx.fill();
  // 엔타블러처 + 박공
  const entY = colTop - 0.075;
  ctx.fillStyle = c.wall;
  ctx.fillRect(-w * 0.4, entY, w * 0.8, 0.068);
  ctx.fillStyle = c.acc;
  ctx.fillRect(-w * 0.4, entY + 0.014, w * 0.8, 0.02);
  ctx.fillStyle = c.roof;
  pathTri(ctx, -w * 0.42, entY + 0.004, w * 0.42, entY + 0.004, 0, entY - 0.13);
  ctx.fill();
  // 드럼 + 돔
  const drumW = w * 0.46;
  const drumH = 0.17;
  const drumTop = -h - drumH;
  ctx.fillStyle = c.wall;
  ctx.fillRect(-drumW * 0.5, drumTop, drumW, drumH + 0.01);
  ctx.fillStyle = c.trim;
  ctx.fillRect(-drumW * 0.56, drumTop - 0.03, drumW * 1.12, 0.04);
  const dcy = drumTop - 0.03;
  const drx = w * 0.31;
  const dry = rh + 0.14;
  ctx.fillStyle = c.roof;
  ctx.beginPath();
  ctx.ellipse(0, dcy, drx, dry, 0, Math.PI, 0, false);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = c.roofDk;
  ctx.beginPath();
  ctx.ellipse(0, dcy, drx, dry, 0, Math.PI * 1.6, 0, false);
  ctx.lineTo(drx, dcy);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = c.accLt;
  ctx.beginPath(); ctx.arc(0, dcy - dry - 0.06, 0.05, 0, TAU); ctx.fill();
  drawFlagFar(ctx, 0, dcy - dry - 0.08, 0.28, 0.058, c.acc, c.accLt, animT, animate, 0.2);
}

function drawDetailTowerFar(ctx, b, animT, animate) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const skew = b.skew;
  const B = drawWallsFar(ctx, w, d, h, skew, c);
  if (b.clock) {
    const cy0 = B.ay + h * 0.15;
    const cr = Math.min(w * 0.3, 0.1);
    ctx.fillStyle = c.trim; ctx.beginPath(); ctx.arc(0, cy0, cr * 1.2, 0, TAU); ctx.fill();
    ctx.fillStyle = '#f5eedb'; ctx.beginPath(); ctx.arc(0, cy0, cr, 0, TAU); ctx.fill();
    ctx.fillStyle = c.lit;
    ctx.fillRect(-w * 0.22, B.ay + h * 0.4 + h * 0.03, w * 0.18, h * 0.14);
    ctx.fillStyle = c.door;
    ctx.fillRect(-w * 0.17, B.fly - 0.135, w * 0.34, 0.135);
  } else {
    ctx.fillStyle = c.win;
    ctx.beginPath();
    ctx.rect(-w * 0.13, B.ay + h * 0.24, w * 0.26, h * 0.13);
    ctx.rect(-w * 0.13, B.ay + h * 0.52, w * 0.26, h * 0.13);
    ctx.rect(-w * 0.17, B.fly - 0.13, w * 0.34, 0.13);
    ctx.fill();
  }
  const topY = -h;
  if (b.crenel) {
    ctx.fillStyle = c.wall;
    ctx.fillRect(-w * 0.58, B.ay - 0.08, w * 1.16, 0.1);
    ctx.fillStyle = c.roofDk;
    ctx.fillRect(-w * 0.55, B.ay - 0.12, w * 0.24, 0.06);
    ctx.fillRect(w * 0.31, B.ay - 0.12, w * 0.24, 0.06);
    drawFlagFar(ctx, skew * 0.5, B.ay - 0.1, 0.3, 0.06, c.acc, c.accLt, animT, animate, 1.1);
  } else {
    ctx.fillStyle = c.trim;
    ctx.fillRect(-w * 0.6, topY - 0.05, w * 1.2, 0.055);
    const apexY = topY - rh * 1.34;
    const ex = w * 0.6;
    const cx0 = skew * 0.5;
    ctx.fillStyle = c.roof;
    pathTri(ctx, cx0 - ex, topY - 0.02, cx0 + skew * 0.2, topY - 0.02 - d * 0.08, cx0, apexY);
    ctx.fill();
    ctx.fillStyle = c.roofDk;
    pathTri(ctx, cx0 + skew * 0.2, topY - 0.02 - d * 0.08, cx0 + ex, topY - 0.02, cx0, apexY);
    ctx.fill();
    ctx.fillStyle = c.accLt;
    ctx.beginPath(); ctx.arc(cx0, apexY, 0.04, 0, TAU); ctx.fill();
    drawFlagFar(ctx, cx0, apexY - 0.03, 0.2, 0.05, c.acc, c.accLt, animT, animate, 0.5);
  }
}

function drawDetailFactoryFar(ctx, b, animT, animate) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  const rh = b.rh;
  const B = drawWallsFar(ctx, w, d, h, 0, c);
  // 창(한 path) + 문
  const ww = w * 0.1;
  const wh = h * 0.48;
  const wy = B.ay + h * 0.15;
  ctx.fillStyle = c.win;
  ctx.beginPath();
  for (let k = 0; k < 4; k++) ctx.rect([-0.39, -0.25, 0.25, 0.39][k] * w - ww * 0.5, wy, ww, wh);
  ctx.fill();
  ctx.fillStyle = c.lit;
  ctx.beginPath();
  for (let k = 0; k < 4; k++) if (((k * 13 + b.litSeed * 3) % 29) < b.litCut + 5) ctx.rect([-0.39, -0.25, 0.25, 0.39][k] * w - ww * 0.5, wy, ww, wh);
  ctx.fill();
  const dw = w * 0.15;
  const dh = h * 0.78;
  ctx.fillStyle = c.door;
  ctx.fillRect(-dw * 0.5, B.fly - dh, dw, dh);
  // 톱니지붕: 어두운 경사(한 path) + 유리면(한 path)
  ctx.fillStyle = c.roofDk;
  ctx.beginPath();
  const nT = 3;
  const span = w * 0.9;
  const x0 = -span * 0.5;
  const tw = span / nT;
  for (let k = 0; k < nT; k++) {
    const sx0 = x0 + k * tw;
    ctx.moveTo(sx0, -h + 0.012);
    ctx.lineTo(sx0 + tw * 0.9, -h - rh);
    ctx.lineTo(sx0 + tw - 0.012, -h + 0.012);
  }
  ctx.fill();
  ctx.fillStyle = c.win;
  ctx.beginPath();
  for (let k = 0; k < nT; k++) ctx.rect(x0 + k * tw + tw - 0.07, -h - rh * 0.86, 0.05, rh * 0.82);
  ctx.fill();
  ctx.fillStyle = c.lit;
  ctx.beginPath();
  for (let k = 0; k < nT; k++) {
    if (((k * 7 + b.litSeed) % 23) < b.litCut + 4) ctx.rect(x0 + k * tw + tw - 0.07, -h - rh * 0.86, 0.05, rh * 0.82);
  }
  ctx.fill();
  // 굴뚝
  if (b.stacks) {
    for (let k = 0; k < b.stacks.length; k++) {
      const st = b.stacks[k];
      ctx.fillStyle = c.wall;
      pathQuad(ctx, st.x - st.w * 0.5, st.yBase, st.x + st.w * 0.5, st.yBase, st.x + st.w * 0.36, st.yTop, st.x - st.w * 0.36, st.yTop);
      ctx.fill();
      ctx.fillStyle = c.roofDk;
      ctx.fillRect(st.x - st.w * 0.42, st.yTop - 0.014, st.w * 0.84, 0.05);
    }
  }
}

function drawDetailTvFar(ctx, b, animT, animate) {
  const c = b.c;
  const w = b.w;
  const d = b.d;
  const h = b.h;
  // 기단 로비
  const pw = w * 0.82;
  const pd = d * 0.66;
  const ph = 0.17;
  ctx.save();
  ctx.translate(0, d * 0.05);
  const B = drawWallsFar(ctx, pw, pd, ph, 0, c);
  ctx.fillStyle = c.acc;
  ctx.fillRect(-pw * 0.5, B.ay + 0.005, pw, 0.026);
  ctx.fillStyle = c.win;
  ctx.beginPath();
  ctx.rect(-pw * 0.39, B.ay + 0.045, pw * 0.3, ph * 0.46);
  ctx.rect(pw * 0.09, B.ay + 0.045, pw * 0.3, ph * 0.46);
  ctx.fill();
  ctx.restore();
  // 샤프트
  const baseY = -ph + d * 0.02;
  const topY = -h;
  const hwB = 0.07;
  const hwT = 0.026;
  ctx.fillStyle = c.wall;
  pathQuad(ctx, -hwB, baseY, hwB, baseY, hwT, topY, -hwT, topY);
  ctx.fill();
  ctx.fillStyle = c.side;
  pathQuad(ctx, hwB * 0.25, baseY, hwB, baseY, hwT, topY, hwT * 0.25, topY);
  ctx.fill();
  // 문명색 고리
  ctx.fillStyle = c.acc;
  const r1 = lerp(baseY, topY, 0.34);
  const r2 = lerp(baseY, topY, 0.56);
  pathQuad(ctx, -0.056, r1, 0.056, r1, 0.05, r1 - 0.055, -0.05, r1 - 0.055);
  ctx.fill();
  pathQuad(ctx, -0.046, r2, 0.046, r2, 0.042, r2 - 0.048, -0.042, r2 - 0.048);
  ctx.fill();
  // 전망대 포드
  const podY = lerp(baseY, topY, 0.73);
  ctx.fillStyle = c.acc;
  ctx.beginPath(); ctx.ellipse(0, podY + 0.03, 0.25, 0.1, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = c.wall;
  ctx.beginPath(); ctx.ellipse(0, podY, 0.245, 0.1, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = c.win;
  ctx.beginPath(); ctx.ellipse(0, podY - 0.01, 0.21, 0.058, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = c.lit;
  ctx.beginPath();
  for (let k = 0; k < 6; k++) {
    if ((k * 5 + b.litSeed) % 23 >= b.litCut + 6) continue;
    ctx.rect(-0.17 + k * 0.06, podY - 0.04, 0.042, 0.03);
  }
  ctx.fill();
  // 안테나 + 장애등
  ctx.strokeStyle = c.roofLine;
  ctx.lineWidth = 0.034;
  ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(0, podY - 0.05); ctx.lineTo(0, -h - 0.33); ctx.stroke();
  ctx.fillStyle = (animate ? Math.sin(animT * 2.8 + b.variant) > -0.25 : true) ? '#ff6a55' : '#8f3b32';
  ctx.beginPath(); ctx.arc(0, -h - 0.345, 0.04, 0, TAU); ctx.fill();
}

/** 원거리 LOD 디스패처: 흔한 아키타입은 간략 드로잉, 희귀 복합 건물은 기존 드로잉(세부 생략) 재사용 */
function drawDetailBuildingFar(ctx, b, animT, animate) {
  ctx.translate(b.x, b.y);
  switch (b.arch) {
    case 'gable': drawDetailGableFar(ctx, b, animT, animate); break;
    case 'hip': drawDetailHipFar(ctx, b); break;
    case 'mud': drawDetailMudFar(ctx, b); break;
    case 'roundhut': drawDetailRoundHutFar(ctx, b, animT, animate); break;
    case 'tent': drawDetailTentFar(ctx, b); break;
    case 'flat': drawDetailFlatFar(ctx, b); break;
    case 'glass': drawDetailGlassFar(ctx, b, animT, animate); break;
    case 'columned': drawDetailColumnedFar(ctx, b, animT, animate, false); break;
    case 'dome': drawDetailDomeFar(ctx, b, animT, animate); break;
    case 'tower': drawDetailTowerFar(ctx, b, animT, animate); break;
    case 'factory': drawDetailFactoryFar(ctx, b, animT, animate); break;
    case 'tv': drawDetailTvFar(ctx, b, animT, animate); break;
    case 'obelisk': drawDetailObeliskFar(ctx, b); break;
    case 'church': drawDetailChurch(ctx, b, animT, animate, false); break;
    case 'castle': drawDetailCastle(ctx, b, animT, animate, false); break;
    case 'station': drawDetailStation(ctx, b, animT, animate, false); break;
    case 'windmill': drawDetailWindmill(ctx, b, animT, animate, false); break;
    case 'amphitheater': drawDetailAmphitheater(ctx, b, animT, animate, false); break;
    default: break;
  }
  ctx.translate(-b.x, -b.y);
}

/* ============================================================================
 * 9.1 정착지 지면 레이어: 밭·길·성벽·광장·항구·소품
 * ========================================================================== */

/** 줄무늬 밭(2~4개): 밭둑 + 이랑 + 작물 색 + (근거리) 울타리 기둥. 이랑은 한 path로 배치. */
function drawDetailFields(ctx, fields, fine) {
  ctx.lineCap = 'butt';
  for (let k = 0; k < fields.length; k++) {
    const f = fields[k];
    const cs = Math.cos(f.rot);
    const sn = Math.sin(f.rot);
    const hw = f.w * 0.5;
    const hh = f.h * 0.5;
    const x = f.x;
    const y = f.y;
    // 밭둑(약간 확장한 어두운 사각형)
    const ehw = hw + 0.045;
    const ehh = hh + 0.045;
    ctx.fillStyle = 'rgba(86,72,50,0.55)';
    pathQuad(ctx,
      x - ehw * cs + ehh * sn, y - ehw * sn - ehh * cs,
      x + ehw * cs + ehh * sn, y + ehw * sn - ehh * cs,
      x + ehw * cs - ehh * sn, y + ehw * sn + ehh * cs,
      x - ehw * cs - ehh * sn, y - ehw * sn + ehh * cs);
    ctx.fill();
    // 밭 바탕
    ctx.fillStyle = f.base;
    pathQuad(ctx,
      x - hw * cs + hh * sn, y - hw * sn - hh * cs,
      x + hw * cs + hh * sn, y + hw * sn - hh * cs,
      x + hw * cs - hh * sn, y + hw * sn + hh * cs,
      x - hw * cs - hh * sn, y - hw * sn + hh * cs);
    ctx.fill();
    // 이랑(교차 줄무늬 밴드) — 한 path에 모아 한 번에 채움
    const rows = f.rows;
    const rowH = f.h / rows;
    const ix = hw * 0.9;
    ctx.fillStyle = f.stripe;
    ctx.beginPath();
    for (let r = 0; r < rows; r++) {
      const ya = -hh + (r + 0.22) * rowH;
      const yb = -hh + (r + 0.74) * rowH;
      ctx.moveTo(x - ix * cs + ya * sn, y - ix * sn - ya * cs);
      ctx.lineTo(x + ix * cs + ya * sn, y + ix * sn - ya * cs);
      ctx.lineTo(x + ix * cs + yb * sn, y + ix * sn - yb * cs);
      ctx.lineTo(x - ix * cs + yb * sn, y - ix * sn - yb * cs);
      ctx.closePath();
    }
    ctx.fill();
    if (!fine) continue;
    // 밝은 마루 하이라이트
    ctx.strokeStyle = f.edge;
    ctx.lineWidth = 0.028;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (let r = 0; r < rows; r++) {
      const ya = -hh + (r + 0.08) * rowH;
      ctx.moveTo(x - ix * 0.9 * cs + ya * sn, y - ix * 0.9 * sn - ya * cs);
      ctx.lineTo(x + ix * 0.9 * cs + ya * sn, y + ix * 0.9 * sn - ya * cs);
    }
    ctx.stroke();
    // 울타리(기둥 + 가로대)
    if (f.fence) {
      const ax = hw * 0.86;
      ctx.strokeStyle = 'rgba(96,74,48,0.8)';
      ctx.lineWidth = 0.03;
      ctx.beginPath();
      for (let s = -1; s <= 1; s += 2) {
        const ly = s * (hh + 0.035);
        ctx.moveTo(x - ax * cs - ly * sn, y - ax * sn + ly * cs);
        ctx.lineTo(x + ax * cs - ly * sn, y + ax * sn + ly * cs);
      }
      ctx.stroke();
      ctx.fillStyle = '#8a6a44';
      ctx.beginPath();
      for (let s = -1; s <= 1; s += 2) {
        const ly = s * (hh + 0.035);
        for (let p = -1; p <= 1; p++) {
          const lx = p * hw * 0.76;
          const px = x + lx * cs - ly * sn;
          const py = y + lx * sn + ly * cs;
          ctx.rect(px - 0.02, py - 0.055, 0.04, 0.075);
        }
      }
      ctx.fill();
    }
  }
}

/** 마을 길: 흙길(0) / 아스팔트(1) / 자갈·포석(2) */
function drawDetailRoads(ctx, roads, fine) {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // 종류별로 한 path에 모아 strokes (도시당 2~4회 스트로크): 0 흙길, 1 아스팔트, 2 자갈·포석
  for (let kind = 0; kind < 3; kind++) {
    let any = false;
    let maxW = 0;
    for (let k = 0; k < roads.length; k++) {
      if (roads[k].kind !== kind) continue;
      any = true;
      if (roads[k].w > maxW) maxW = roads[k].w;
    }
    if (!any) continue;
    for (let pass = 0; pass < 2; pass++) {
      ctx.beginPath();
      for (let k = 0; k < roads.length; k++) {
        const r = roads[k];
        if (r.kind !== kind) continue;
        const pts = r.pts;
        ctx.moveTo(pts[0], pts[1]);
        if (pts.length === 6) ctx.quadraticCurveTo(pts[2], pts[3], pts[4], pts[5]);
        else ctx.lineTo(pts[2], pts[3]);
      }
      if (kind === 1) {
        if (pass === 0) { ctx.strokeStyle = 'rgba(54,58,62,0.7)'; ctx.lineWidth = maxW + 0.035; }
        else { ctx.strokeStyle = 'rgba(110,114,118,0.86)'; ctx.lineWidth = maxW; }
      } else if (kind === 2) {
        if (pass === 0) { ctx.strokeStyle = 'rgba(82,70,54,0.58)'; ctx.lineWidth = maxW + 0.032; }
        else { ctx.strokeStyle = 'rgba(188,172,144,0.9)'; ctx.lineWidth = maxW * 0.84; }
      } else {
        if (pass === 0) { ctx.strokeStyle = 'rgba(96,76,50,0.52)'; ctx.lineWidth = maxW + 0.035; }
        else { ctx.strokeStyle = 'rgba(192,164,120,0.93)'; ctx.lineWidth = maxW * 0.84; }
      }
      ctx.stroke();
    }
  }
  // 아스팔트 중앙 점선 (근거리)
  if (fine) {
    ctx.strokeStyle = 'rgba(234,228,206,0.55)';
    ctx.lineWidth = 0.024;
    ctx.lineCap = 'butt';
    ctx.beginPath();
    for (let k = 0; k < roads.length; k++) {
      const r = roads[k];
      if (r.kind !== 1) continue;
      const pts = r.pts;
      const ax = pts[0];
      const ay = pts[1];
      const bx = pts[pts.length - 2];
      const by = pts[pts.length - 1];
      const len = Math.hypot(bx - ax, by - ay);
      if (len < 0.3) continue;
      const ux = (bx - ax) / len;
      const uy = (by - ay) / len;
      for (let s = 0.24; s < len - 0.14; s += 0.2) {
        ctx.moveTo(ax + ux * s, ay + uy * s);
        ctx.lineTo(ax + ux * Math.min(len - 0.08, s + 0.09), ay + uy * Math.min(len - 0.08, s + 0.09));
      }
    }
    ctx.stroke();
  }
}

/** 성벽/목책 링 + 총안 + 성문 양쪽 망루 (배치 시 계산한 세그먼트만 사용) */
function drawDetailWalls(ctx, walls, far) {
  const cols = walls.cols;
  const segs = walls.segs;
  const st = walls.style;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // 바깥 어두운 테두리
  ctx.strokeStyle = cols.dk;
  ctx.lineWidth = st === 0 ? 0.095 : 0.15;
  ctx.beginPath();
  for (let k = 0; k < segs.length; k += 4) { ctx.moveTo(segs[k], segs[k + 1]); ctx.lineTo(segs[k + 2], segs[k + 3]); }
  ctx.stroke();
  // 본체
  ctx.strokeStyle = cols.base;
  ctx.lineWidth = st === 0 ? 0.062 : 0.1;
  ctx.beginPath();
  for (let k = 0; k < segs.length; k += 4) { ctx.moveTo(segs[k], segs[k + 1]); ctx.lineTo(segs[k + 2], segs[k + 3]); }
  ctx.stroke();
  // 윗면 하이라이트
  ctx.strokeStyle = cols.lt;
  ctx.lineWidth = st === 0 ? 0.022 : 0.03;
  ctx.beginPath();
  for (let k = 0; k < segs.length; k += 4) { ctx.moveTo(segs[k], segs[k + 1] - 0.024); ctx.lineTo(segs[k + 2], segs[k + 3] - 0.024); }
  ctx.stroke();
  // 목책: 말뚝 사이 어두운 홈
  if (st === 0) {
    ctx.strokeStyle = cols.dk;
    ctx.lineWidth = 0.026;
    ctx.beginPath();
    for (let k = 0; k < segs.length; k += 8) {
      const mx = (segs[k] + segs[k + 2]) * 0.5;
      const my = (segs[k + 1] + segs[k + 3]) * 0.5;
      ctx.moveTo(mx, my - 0.04); ctx.lineTo(mx, my + 0.03);
    }
    ctx.stroke();
  }
  // 총안(석조/중세)
  if (walls.crenels.length) {
    ctx.fillStyle = cols.lt;
    ctx.beginPath();
    for (let k = 0; k < walls.crenels.length; k += 8) {
      ctx.moveTo(walls.crenels[k], walls.crenels[k + 1]);
      ctx.lineTo(walls.crenels[k + 2], walls.crenels[k + 3]);
      ctx.lineTo(walls.crenels[k + 4], walls.crenels[k + 5]);
      ctx.lineTo(walls.crenels[k + 6], walls.crenels[k + 7]);
      ctx.closePath();
    }
    ctx.fill();
  }
  // 성문 양쪽 망루
  if (far) {
    // 원거리 LOD: 망루를 작은 사각 실루엣으로 일괄 배치 (드로우 콜 절감)
    ctx.fillStyle = cols.postDk;
    ctx.beginPath();
    for (let k = 0; k < walls.posts.length; k += 2) ctx.rect(walls.posts[k] - 0.095, walls.posts[k + 1] - 0.21, 0.21, 0.31);
    ctx.fill();
    ctx.fillStyle = cols.roof;
    ctx.beginPath();
    for (let k = 0; k < walls.posts.length; k += 2) ctx.rect(walls.posts[k] - 0.085, walls.posts[k + 1] - 0.35, 0.18, 0.17);
    ctx.fill();
    return;
  }
  const pal = { wall: cols.post, side: cols.postDk, shade: 'rgba(10,14,18,0.2)' };
  for (let k = 0; k < walls.posts.length; k += 2) {
    ctx.save();
    ctx.translate(walls.posts[k], walls.posts[k + 1]);
    const B = drawBoxWalls(ctx, 0.15, 0.13, 0.19, 0.02, pal);
    if (st === 2) {
      ctx.fillStyle = cols.postDk;
      pathTri(ctx, -0.095, B.ay + 0.01, 0.105, B.by + 0.01, 0.02, B.ay - 0.13); ctx.fill();
      ctx.fillStyle = cols.roof;
      pathTri(ctx, 0.0, B.by + 0.006, 0.105, B.by + 0.01, 0.02, B.ay - 0.13); ctx.fill();
    } else {
      ctx.fillStyle = cols.roof;
      pathRect(ctx, -0.095, B.ay - 0.05, 0.19, 0.06); ctx.fill();
      ctx.fillStyle = cols.roofLt;
      pathRect(ctx, -0.095, B.ay - 0.056, 0.19, 0.018); ctx.fill();
    }
    ctx.restore();
  }
}

/** 중심 광장(시대별 포장 패턴). 도시 마커가 그 위에 중심 문장처럼 얹힌다. */
function drawDetailPlaza(ctx, plaza) {
  const r = plaza.r;
  const x = plaza.x;
  const y = plaza.y;
  ctx.fillStyle = plaza.fill;
  ctx.beginPath(); ctx.ellipse(x, y, r, r * 0.78, 0, 0, TAU); ctx.fill();
  ctx.strokeStyle = plaza.rim;
  ctx.lineWidth = 0.03;
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.strokeStyle = plaza.inner;
  ctx.lineWidth = 0.022;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.ellipse(x, y, r * 0.68, r * 0.52, 0, 0, TAU);
  if (plaza.style === 3) {
    // 현대: 십자 줄눈
    ctx.moveTo(x - r * 0.88, y); ctx.lineTo(x + r * 0.88, y);
    ctx.moveTo(x, y - r * 0.7); ctx.lineTo(x, y + r * 0.7);
  } else if (plaza.style === 0) {
    // 흙 광장: 조약돌 점
    ctx.moveTo(x - r * 0.3 + 0.024, y - r * 0.1);
    ctx.arc(x - r * 0.3, y - r * 0.1, 0.024, 0, TAU);
    ctx.moveTo(x + r * 0.32 + 0.02, y + r * 0.12);
    ctx.arc(x + r * 0.32, y + r * 0.12, 0.02, 0, TAU);
  } else {
    // 조약돌: 4갈래 방사선
    for (let k = 0; k < 4; k++) {
      const a = k * Math.PI * 0.5 + 0.42;
      ctx.moveTo(x, y);
      ctx.lineTo(x + Math.cos(a) * r * 0.66, y + Math.sin(a) * r * 0.5);
    }
  }
  ctx.stroke();
}

/** 항구 라이브 요소(잔물결 + 배): 스프라이트 캐시 모드에서도 배 흔들림/뱃사공/증기를 살리기 위해 분리 */
function drawDetailHarborLive(ctx, hb, layout, animT, animate, fine, showPeople) {
  const colCss = layout.colCss;
  const era = layout.era;
  // 잔물결
  ctx.strokeStyle = 'rgba(196,230,240,0.36)';
  ctx.lineWidth = 0.026;
  ctx.lineCap = 'round';
  const rp = animate ? Math.sin(animT * 1.6 + hb.boatX * 2.3) * 0.014 : 0;
  ctx.beginPath();
  ctx.ellipse(hb.boatX + 0.05, hb.boatY + 0.11 + rp, 0.34, 0.115, 0, 0.2, Math.PI - 0.2);
  ctx.stroke();
  const bob = animate ? Math.sin(animT * 1.25 + hb.boatX * 3.1) * 0.018 : 0;
  const tilt = animate ? Math.sin(animT * 1.05 + 0.7 + hb.boatY) * 0.05 : 0;
  if (fine) drawDetailBoat(ctx, hb.boatX, hb.boatY + bob, hb.boatAng, tilt, era, colCss, animT, animate, showPeople);
  else drawDetailBoatFar(ctx, hb.boatX, hb.boatY + bob, hb.boatAng, tilt, era, colCss, animT, animate);
}

/** 항구: 물결 + 부두 + 크레인 + 등대 + 배(레벨 2에서 흔들림/뱃사공/증기). _detailBake 중에는 정적 요소만 굽는다. */
function drawDetailHarbor(ctx, hb, layout, animT, animate, fine, showPeople) {
  const colCss = layout.colCss;
  const baking = _detailBake != null;
  if (!baking) {
    // 잔물결
    ctx.strokeStyle = 'rgba(196,230,240,0.36)';
    ctx.lineWidth = 0.026;
    ctx.lineCap = 'round';
    const rp = animate ? Math.sin(animT * 1.6 + hb.boatX * 2.3) * 0.014 : 0;
    ctx.beginPath();
    ctx.ellipse(hb.boatX + 0.05, hb.boatY + 0.11 + rp, 0.34, 0.115, 0, 0.2, Math.PI - 0.2);
    ctx.stroke();
  }
  // 부두 그림자 + 목재 본체
  ctx.lineCap = 'butt';
  ctx.strokeStyle = 'rgba(5,15,21,0.36)';
  ctx.lineWidth = 0.17;
  ctx.beginPath(); ctx.moveTo(hb.x0 + 0.032, hb.y0 + 0.042); ctx.lineTo(hb.x1 + 0.032, hb.y1 + 0.042); ctx.stroke();
  ctx.strokeStyle = '#6b5035';
  ctx.lineWidth = 0.14;
  ctx.beginPath(); ctx.moveTo(hb.x0, hb.y0); ctx.lineTo(hb.x1, hb.y1); ctx.stroke();
  ctx.strokeStyle = '#b28e61';
  ctx.lineWidth = 0.088;
  ctx.beginPath(); ctx.moveTo(hb.x0, hb.y0); ctx.lineTo(hb.x1, hb.y1); ctx.stroke();
  // 판자 이음선
  if (fine) {
    const dx = hb.x1 - hb.x0;
    const dy = hb.y1 - hb.y0;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    ctx.strokeStyle = 'rgba(74,54,32,0.62)';
    ctx.lineWidth = 0.018;
    ctx.beginPath();
    for (let s = 0.14; s < len - 0.04; s += 0.12) {
      const cx0 = hb.x0 + ux * s;
      const cy0 = hb.y0 + uy * s;
      ctx.moveTo(cx0 - uy * 0.056, cy0 + ux * 0.056);
      ctx.lineTo(cx0 + uy * 0.056, cy0 - ux * 0.056);
    }
    ctx.stroke();
  }
  // 작은 크레인(근세/산업 항구)
  if (hb.crane) {
    const cx0 = lerp(hb.x0, hb.x1, 0.26);
    const cy0 = lerp(hb.y0, hb.y1, 0.26);
    ctx.strokeStyle = '#5a4028';
    ctx.lineWidth = 0.042;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(cx0, cy0); ctx.lineTo(cx0, cy0 - 0.46);
    ctx.lineTo(cx0 + 0.25, cy0 - 0.34);
    ctx.stroke();
    if (fine) {
      ctx.beginPath();
      ctx.moveTo(cx0, cy0 - 0.39); ctx.lineTo(cx0 + 0.16, cy0 - 0.325);
      ctx.stroke();
      const sw = (animate && !baking) ? Math.sin(animT * 0.9 + 0.8) * 0.02 : 0;
      ctx.strokeStyle = 'rgba(40,32,24,0.88)';
      ctx.lineWidth = 0.02;
      ctx.beginPath(); ctx.moveTo(cx0 + 0.25, cy0 - 0.34); ctx.lineTo(cx0 + 0.25 + sw, cy0 - 0.145); ctx.stroke();
      ctx.fillStyle = '#7b5b39';
      pathRect(ctx, cx0 + 0.25 + sw - 0.045, cy0 - 0.145, 0.09, 0.075); ctx.fill();
      ctx.fillStyle = '#6a4d30';
      pathRect(ctx, cx0 + 0.25 + sw - 0.045, cy0 - 0.145, 0.09, 0.02); ctx.fill();
    }
  }
  // 등대(부두 끝 작은 바위섬)
  if (hb.light) drawDetailLighthouse(ctx, hb.light.x, hb.light.y, colCss, animT, animate && !baking, fine);
  // 배 (스프라이트 굽기 중에는 라이브 오버레이가 그린다)
  if (!baking) {
    const bob = animate ? Math.sin(animT * 1.25 + hb.boatX * 3.1) * 0.018 : 0;
    const tilt = animate ? Math.sin(animT * 1.05 + 0.7 + hb.boatY) * 0.05 : 0;
    const era = layout.era;
    if (fine) drawDetailBoat(ctx, hb.boatX, hb.boatY + bob, hb.boatAng, tilt, era, colCss, animT, animate, showPeople);
    else drawDetailBoatFar(ctx, hb.boatX, hb.boatY + bob, hb.boatAng, tilt, era, colCss, animT, animate);
  }
}

const SMOKE_DARK = ['rgba(62,56,52,0.46)', 'rgba(72,66,62,0.32)', 'rgba(86,80,76,0.2)', 'rgba(100,94,90,0.09)'];
const SMOKE_LIGHT = ['rgba(240,236,226,0.42)', 'rgba(238,234,224,0.28)', 'rgba(234,230,222,0.16)', 'rgba(230,226,220,0.07)'];

/** 부두 끝 등대(원뿔대 + 문명색 띠 + 등불) */
function drawDetailLighthouse(ctx, x, y, colCss, animT, animate, fine) {
  ctx.fillStyle = 'rgba(5,15,21,0.36)';
  ctx.beginPath(); ctx.ellipse(x + 0.03, y + 0.07, 0.16, 0.075, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = '#74746e';
  ctx.beginPath(); ctx.ellipse(x, y + 0.035, 0.135, 0.062, 0, 0, TAU); ctx.fill();
  const h = 0.52;
  const topY = y + 0.02 - h;
  if (!fine) {
    // 원거리 LOD: 탑신 + 띠 + 지붕 실루엣만
    ctx.fillStyle = '#ece4d2';
    pathQuad(ctx, x - 0.08, y + 0.02, x + 0.08, y + 0.02, x + 0.05, topY, x - 0.05, topY); ctx.fill();
    ctx.fillStyle = colCss.main;
    pathQuad(ctx, x - 0.07, y - 0.15, x + 0.07, y - 0.15, x + 0.062, y - 0.33, x - 0.062, y - 0.33); ctx.fill();
    ctx.fillStyle = '#ffe08f';
    pathRect(ctx, x - 0.04, topY - 0.075, 0.08, 0.07); ctx.fill();
    ctx.fillStyle = colCss.main;
    pathTri(ctx, x - 0.085, topY - 0.075, x + 0.085, topY - 0.075, x, topY - 0.2); ctx.fill();
    return;
  }
  ctx.fillStyle = '#ece4d2';
  pathQuad(ctx, x - 0.078, y + 0.02, x + 0.078, y + 0.02, x + 0.045, topY, x - 0.045, topY); ctx.fill();
  ctx.fillStyle = 'rgba(40,44,50,0.24)';
  pathQuad(ctx, x + 0.02, y + 0.02, x + 0.078, y + 0.02, x + 0.045, topY, x + 0.02, topY); ctx.fill();
  // 문명색 띠 2줄
  ctx.fillStyle = colCss.main;
  pathQuad(ctx, x - 0.066, y - 0.17, x + 0.066, y - 0.17, x + 0.06, y - 0.245, x - 0.06, y - 0.245); ctx.fill();
  pathQuad(ctx, x - 0.074, y - 0.3, x + 0.074, y - 0.3, x + 0.069, y - 0.36, x - 0.069, y - 0.36); ctx.fill();
  // 등대실 + 지붕
  ctx.fillStyle = '#2f3a42';
  pathRect(ctx, x - 0.06, topY - 0.09, 0.12, 0.095); ctx.fill();
  ctx.fillStyle = '#ffd98a';
  pathRect(ctx, x - 0.034, topY - 0.072, 0.068, 0.055); ctx.fill();
  ctx.fillStyle = '#e9dfc8';
  pathRect(ctx, x - 0.075, topY - 0.1, 0.15, 0.022); ctx.fill();
  ctx.fillStyle = colCss.main;
  pathTri(ctx, x - 0.078, topY - 0.1, x + 0.078, topY - 0.1, x, topY - 0.2); ctx.fill();
  // 불빛 잔광
  ctx.fillStyle = 'rgba(255,224,150,0.2)';
  ctx.beginPath();
  ctx.arc(x, topY - 0.045, 0.14 + (animate ? Math.sin(animT * 2.2 + x * 3) * 0.018 : 0), 0, TAU);
  ctx.fill();
}

/** 원거리 LOD 배: 선체·돛·연돌 실루엣만 (흔들림/뱃사공은 근거리에서) */
function drawDetailBoatFar(ctx, x, y, ang, tilt, era, colCss, animT, animate) {
  const s = era === 0 ? 0.8 : (era === 6 ? 0.9 : 1.0);
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(ang + tilt);
  ctx.scale(s, s);
  ctx.fillStyle = era === 6 ? '#e4e7e4' : '#6b4a2e';
  ctx.beginPath();
  ctx.moveTo(-0.28, 0);
  ctx.quadraticCurveTo(-0.12, -0.13, 0.2, -0.073);
  ctx.quadraticCurveTo(0.31, -0.02, 0.31, 0);
  ctx.quadraticCurveTo(0.31, 0.02, 0.2, 0.073);
  ctx.quadraticCurveTo(-0.12, 0.13, -0.28, 0);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = era === 6 ? '#7da7bd' : (era === 5 ? '#5a6068' : '#a88155');
  ctx.fillRect(-0.2, -0.04, 0.4, 0.08);
  ctx.restore();
  if (era >= 1 && era <= 4) {
    const mastH = (era >= 3 ? 0.62 : 0.46) * s;
    ctx.fillStyle = '#efe6d0';
    pathTri(ctx, x - 0.016 * s, y - mastH + 0.03 * s, x + 0.18 * s, y - mastH * 0.34, x - 0.016 * s, y - mastH * 0.22); ctx.fill();
    ctx.fillStyle = colCss.main;
    ctx.fillRect(x - 0.016 * s, y - mastH * 0.56, 0.13 * s, 0.07 * s);
    ctx.strokeStyle = '#3c2c1e';
    ctx.lineWidth = 0.036 * s;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(x - 0.02 * s, y - 0.02 * s); ctx.lineTo(x - 0.02 * s, y - mastH); ctx.stroke();
  } else if (era === 5) {
    ctx.fillStyle = '#3e4248';
    ctx.fillRect(x - 0.11 * s, y - 0.22 * s, 0.09 * s, 0.19 * s);
  }
  if (era === 5 && animate) {
    for (let k = 0; k < 2; k++) {
      const ph = ((animT * 0.42 + k * 0.5 + x) % 1 + 1) % 1;
      ctx.fillStyle = SMOKE_LIGHT[Math.min(3, Math.floor(ph * 4))];
      ctx.beginPath(); ctx.arc(x - 0.066 * s - ph * 0.16, y - 0.22 * s - ph * 0.32, (0.04 + ph * 0.06) * s, 0, TAU); ctx.fill();
    }
  }
}

/** 항구의 배: 시대별 선체/돛/연돌/모터보트 + 뱃사공(레벨 2) */
function drawDetailBoat(ctx, x, y, ang, tilt, era, colCss, animT, animate, showPeople) {
  const s = era === 0 ? 0.8 : (era === 6 ? 0.9 : 1.0);
  // 물결 호
  ctx.strokeStyle = 'rgba(196,230,240,0.44)';
  ctx.lineWidth = 0.026;
  ctx.lineCap = 'round';
  const rp = animate ? Math.sin(animT * 1.9 + x * 2.1) * 0.014 : 0;
  ctx.beginPath();
  ctx.ellipse(x, y + 0.075, 0.29 * s, 0.09 * s, ang, 0.2, Math.PI - 0.2);
  if (rp > 0) ctx.stroke(); else ctx.stroke();
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(ang + tilt);
  ctx.scale(s, s);
  // 선체
  ctx.fillStyle = era === 6 ? '#d9dcda' : '#6b4a2e';
  ctx.beginPath();
  ctx.moveTo(-0.28, 0);
  ctx.quadraticCurveTo(-0.12, -0.128, 0.2, -0.072);
  ctx.quadraticCurveTo(0.31, -0.02, 0.31, 0);
  ctx.quadraticCurveTo(0.31, 0.02, 0.2, 0.072);
  ctx.quadraticCurveTo(-0.12, 0.128, -0.28, 0);
  ctx.closePath();
  ctx.fill();
  // 갑판
  ctx.fillStyle = era === 6 ? '#7da7bd' : (era === 5 ? '#5a6068' : '#a88155');
  ctx.beginPath();
  ctx.moveTo(-0.2, 0);
  ctx.quadraticCurveTo(-0.08, -0.076, 0.17, -0.046);
  ctx.quadraticCurveTo(0.24, -0.012, 0.24, 0);
  ctx.quadraticCurveTo(0.24, 0.012, 0.17, 0.046);
  ctx.quadraticCurveTo(-0.08, 0.076, -0.2, 0);
  ctx.closePath();
  ctx.fill();
  if (era === 6) {
    ctx.fillStyle = '#c9d2d6';
    pathRect(ctx, -0.1, -0.042, 0.16, 0.084); ctx.fill();
    ctx.fillStyle = '#f2cf7e';
    pathRect(ctx, -0.07, -0.026, 0.1, 0.052); ctx.fill();
  } else if (era === 0) {
    // 카누: 작은 짐단
    ctx.fillStyle = '#c9b28c';
    pathRect(ctx, -0.08, -0.04, 0.08, 0.07); ctx.fill();
  }
  ctx.restore();
  // 돛/연돌은 화면 수직으로
  if (era >= 1 && era <= 4) {
    const mastH = (era >= 3 ? 0.62 : 0.46) * s;
    ctx.strokeStyle = '#3c2c1e';
    ctx.lineWidth = 0.034 * s;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x - 0.02 * s, y - 0.02 * s);
    ctx.lineTo(x - 0.02 * s, y - mastH);
    ctx.stroke();
    const bil = animate ? Math.sin(animT * 2.2 + x * 5.3) * 0.03 * s : 0.018 * s;
    // 돛
    ctx.fillStyle = '#efe6d0';
    ctx.beginPath();
    ctx.moveTo(x - 0.016 * s, y - mastH + 0.03 * s);
    ctx.quadraticCurveTo(x + 0.19 * s + bil, y - mastH * 0.74, x + 0.17 * s + bil, y - mastH * 0.34);
    ctx.quadraticCurveTo(x + 0.1 * s, y - mastH * 0.24, x - 0.016 * s, y - mastH * 0.24);
    ctx.closePath();
    ctx.fill();
    // 문명색 띠
    ctx.fillStyle = colCss.main;
    ctx.beginPath();
    ctx.moveTo(x - 0.016 * s, y - mastH * 0.56);
    ctx.quadraticCurveTo(x + 0.1 * s + bil, y - mastH * 0.54, x + 0.186 * s + bil, y - mastH * 0.5);
    ctx.lineTo(x + 0.18 * s + bil, y - mastH * 0.38);
    ctx.quadraticCurveTo(x + 0.09 * s, y - mastH * 0.34, x - 0.016 * s, y - mastH * 0.34);
    ctx.closePath();
    ctx.fill();
    // 돛대 끝 깃발
    ctx.fillStyle = colCss.bright;
    pathTri(ctx, x - 0.02 * s, y - mastH, x + 0.1 * s + bil, y - mastH + 0.026 * s, x - 0.02 * s, y - mastH + 0.07 * s); ctx.fill();
  } else if (era === 5) {
    // 증기선 연돌 + 연기
    ctx.fillStyle = '#3e4248';
    pathRect(ctx, x - 0.11 * s, y - 0.22 * s, 0.088 * s, 0.19 * s); ctx.fill();
    ctx.fillStyle = colCss.main;
    pathRect(ctx, x - 0.11 * s, y - 0.19 * s, 0.088 * s, 0.036 * s); ctx.fill();
    if (animate) {
      for (let k = 0; k < 3; k++) {
        const ph = ((animT * 0.42 + k / 3 + x) % 1 + 1) % 1;
        ctx.fillStyle = SMOKE_LIGHT[Math.min(3, Math.floor(ph * 4))];
        ctx.beginPath();
        ctx.arc(x - 0.066 * s - ph * 0.17, y - 0.22 * s - ph * 0.34, (0.035 + ph * 0.06) * s, 0, TAU);
        ctx.fill();
      }
    }
  } else if (era === 0) {
    // 노
    ctx.strokeStyle = '#5c4229';
    ctx.lineWidth = 0.032 * s;
    ctx.lineCap = 'round';
    const nv = animate ? Math.sin(animT * 1.8 + x * 4) * 0.02 : 0;
    ctx.beginPath();
    ctx.moveTo(x + 0.04 * s, y + 0.01 * s);
    ctx.lineTo(x + 0.27 * s, y + 0.14 * s + nv);
    ctx.stroke();
  }
  if (showPeople) {
    // 뱃사공: 작은 3/4 피규어
    const man = {
      h: 0.36, top: era === 6 ? '#3e4f5c' : (era >= 5 ? '#4c4a47' : '#7a5a3a'), bottom: '#3c3a3a',
      accent: colCss.bright, skin: '#e5b88f', hair: '#3b2a1d',
      hat: era >= 1 && era <= 4 ? 2 : 1, prop: era >= 1 && era <= 2 ? 2 : 0,
      dress: 0, cloak: 0, kind: 'adult', mode: 'stand', phase: x * 5, face: 1,
    };
    const sway = animate ? Math.sin(animT * 1.9 + x * 4.1) * 0.012 : 0;
    drawDetailFigure(ctx, man, x - 0.085 * s + sway, y - 0.03 * s, 1, false, 0, animT, !animate, 0.8, false);
  }
}

/** 광장 분수 */
function drawDetailFountain(ctx, f, animT, animate, far) {
  if (_detailBake) {
    _detailBake.fountain.push({ x: f.x, y: f.y, r: f.r, modern: f.modern });
    return;
  }
  ctx.translate(f.x, f.y);
  if (far) {
    ctx.fillStyle = f.modern ? '#9aa1a6' : '#c3b79f';
    ctx.beginPath(); ctx.ellipse(0, 0, f.r * 1.16, f.r * 0.84, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = f.modern ? '#6fa9c4' : '#7fb3c7';
    ctx.beginPath(); ctx.ellipse(0, -0.01, f.r * 0.84, f.r * 0.56, 0, 0, TAU); ctx.fill();
    ctx.strokeStyle = f.modern ? '#c6d9e2' : '#d8cbb2';
    ctx.lineWidth = 0.036;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(0, -0.01); ctx.lineTo(0, -f.r * 1.08); ctx.stroke();
    ctx.translate(-f.x, -f.y);
    return;
  }
  ctx.fillStyle = 'rgba(7,11,13,0.26)';
  ctx.beginPath(); ctx.ellipse(0.012, 0.04, f.r * 1.28, f.r * 0.8, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = f.modern ? '#9aa1a6' : '#c3b79f';
  ctx.beginPath(); ctx.ellipse(0, 0, f.r * 1.16, f.r * 0.84, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = f.modern ? '#6fa9c4' : '#7fb3c7';
  ctx.beginPath(); ctx.ellipse(0, -0.01, f.r * 0.86, f.r * 0.58, 0, 0, TAU); ctx.fill();
  const wv = animate ? Math.sin(animT * 3.1 + f.x * 11) * 0.014 : 0;
  ctx.fillStyle = f.modern ? '#b4dcec' : '#c0e0ea';
  ctx.beginPath(); ctx.ellipse(wv, -0.014, f.r * 0.34, f.r * 0.19, 0, 0, TAU); ctx.fill();
  // 물줄기
  ctx.strokeStyle = f.modern ? '#c6d9e2' : '#d8cbb2';
  ctx.lineWidth = 0.03;
  ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(0, -0.01); ctx.lineTo(0, -f.r * 1.08); ctx.stroke();
  ctx.strokeStyle = 'rgba(214,238,246,0.8)';
  ctx.lineWidth = 0.02;
  ctx.beginPath();
  ctx.moveTo(0, -f.r * 0.98); ctx.quadraticCurveTo(f.r * 0.5, -f.r * 0.86 + wv, f.r * 0.72, -f.r * 0.12);
  ctx.moveTo(0, -f.r * 0.98); ctx.quadraticCurveTo(-f.r * 0.5, -f.r * 0.86 - wv, -f.r * 0.72, -f.r * 0.12);
  ctx.stroke();
  ctx.fillStyle = '#d6eef6';
  ctx.beginPath(); ctx.arc(0, -f.r * 1.12, 0.026, 0, TAU); ctx.fill();
  ctx.translate(-f.x, -f.y);
}

/** 시장 천막(줄무늬 차양 + 판매대 + 상품) */
function drawDetailStall(ctx, st, far) {
  ctx.translate(st.x, st.y);
  const f = st.flip ? -1 : 1;
  if (far) {
    // 원거리 LOD: 판매대 + 차양 2색 + 상품 1덩어리
    ctx.fillStyle = '#8a663f';
    ctx.fillRect(-0.15, -0.02, 0.3, 0.1);
    ctx.fillStyle = st.col;
    pathQuad(ctx, -0.17, -0.205, 0.17, -0.205, 0.19, -0.11, -0.19, -0.11); ctx.fill();
    ctx.fillStyle = st.col2;
    pathQuad(ctx, -0.07, -0.205, 0.07, -0.205, 0.075, -0.11, -0.075, -0.11); ctx.fill();
    ctx.fillStyle = '#c9a25a';
    ctx.fillRect(-0.1 * f - 0.05, -0.05, 0.11, 0.045);
    ctx.translate(-st.x, -st.y);
    return;
  }
  ctx.fillStyle = 'rgba(7,11,13,0.28)';
  ctx.beginPath(); ctx.ellipse(0.02, 0.075, 0.17, 0.07, 0, 0, TAU); ctx.fill();
  // 기둥
  ctx.strokeStyle = '#5c4229';
  ctx.lineWidth = 0.03;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(-0.125, 0.06); ctx.lineTo(-0.125, -0.17);
  ctx.moveTo(0.125, 0.06); ctx.lineTo(0.125, -0.17);
  ctx.stroke();
  // 판매대
  ctx.fillStyle = '#8a663f';
  ctx.fillRect(-0.145, -0.02, 0.29, 0.078);
  ctx.fillStyle = '#6b4c2d';
  ctx.fillRect(-0.145, 0.035, 0.29, 0.03);
  // 상품(바구니/과일/채소) — 한 path
  ctx.fillStyle = '#c9a25a';
  ctx.beginPath();
  ctx.moveTo(-0.07 * f + 0.034, -0.022);
  ctx.arc(-0.07 * f, -0.022, 0.034, 0, TAU);
  ctx.fill();
  ctx.fillStyle = '#a8633f';
  ctx.beginPath(); ctx.arc(0.05 * f, -0.024, 0.032, 0, TAU); ctx.fill();
  ctx.fillStyle = '#7f9a58';
  ctx.beginPath(); ctx.arc(-0.005 * f, -0.04, 0.024, 0, TAU); ctx.fill();
  // 줄무늬 차양: A/B 두 색을 각각 한 path로
  const aw = 0.36;
  const x0 = -aw * 0.5;
  const yTop = -0.215;
  const yBot = -0.125;
  const qw = aw * 0.25;
  ctx.fillStyle = st.col;
  ctx.beginPath();
  ctx.moveTo(x0 * 0.86, yTop); ctx.lineTo((x0 + qw * 0.9) * 0.86, yTop); ctx.lineTo(x0 + qw * 0.9, yBot); ctx.lineTo(x0, yBot);
  ctx.moveTo((x0 + qw * 2) * 0.86, yTop); ctx.lineTo((x0 + qw * 2.9) * 0.86, yTop); ctx.lineTo(x0 + qw * 2.9, yBot); ctx.lineTo(x0 + qw * 2, yBot);
  ctx.fill();
  ctx.fillStyle = st.col2;
  ctx.beginPath();
  ctx.moveTo((x0 + qw) * 0.86, yTop); ctx.lineTo((x0 + qw * 1.9) * 0.86, yTop); ctx.lineTo(x0 + qw * 1.9, yBot); ctx.lineTo(x0 + qw, yBot);
  ctx.moveTo((x0 + qw * 3) * 0.86, yTop); ctx.lineTo((x0 + qw * 3.9) * 0.86, yTop); ctx.lineTo(x0 + qw * 3.9, yBot); ctx.lineTo(x0 + qw * 3, yBot);
  ctx.fill();
  ctx.strokeStyle = 'rgba(20,16,12,0.4)';
  ctx.lineWidth = 0.02;
  ctx.beginPath(); ctx.moveTo(x0, yBot); ctx.lineTo(x0 + aw, yBot); ctx.stroke();
  ctx.translate(-st.x, -st.y);
}

/** 현대 도시 공원: 잔디 타원 + 산책로 + 작은 나무 2그루 (정적 요소 — 스프라이트에 함께 구움) */
function drawDetailPark(ctx, p) {
  ctx.translate(p.x, p.y);
  ctx.fillStyle = 'rgba(7,11,13,0.22)';
  ctx.beginPath(); ctx.ellipse(0.02, 0.05, 0.3, 0.19, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = '#7f9d63';
  ctx.beginPath(); ctx.ellipse(0, 0.02, 0.28, 0.18, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = '#93b074';
  ctx.beginPath(); ctx.ellipse(-0.03, 0.0, 0.2, 0.12, 0, 0, TAU); ctx.fill();
  // 산책로
  ctx.strokeStyle = '#d9cfb6';
  ctx.lineWidth = 0.04;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(-0.2, 0.07);
  ctx.quadraticCurveTo(0, -0.02, 0.21, 0.06);
  ctx.stroke();
  // 나무 2그루
  const tx1 = -0.1 + p.seed * 0.05;
  const ty1 = -0.04;
  const tx2 = 0.1 - p.seed * 0.04;
  const ty2 = -0.05;
  ctx.fillStyle = '#6b4d30';
  ctx.fillRect(tx1 - 0.016, ty1, 0.032, 0.07);
  ctx.fillRect(tx2 - 0.016, ty2, 0.032, 0.07);
  ctx.fillStyle = '#4c7a4f';
  ctx.beginPath();
  ctx.moveTo(tx1 + 0.075, ty1 - 0.02);
  ctx.arc(tx1, ty1 - 0.02, 0.075, 0, TAU);
  ctx.moveTo(tx2 + 0.062, ty2 - 0.02);
  ctx.arc(tx2, ty2 - 0.02, 0.062, 0, TAU);
  ctx.fill();
  ctx.fillStyle = '#6e9c62';
  ctx.beginPath();
  ctx.moveTo(tx1 - 0.02 + 0.04, ty1 - 0.04);
  ctx.arc(tx1 - 0.02, ty1 - 0.04, 0.04, 0, TAU);
  ctx.moveTo(tx2 - 0.016 + 0.032, ty2 - 0.036);
  ctx.arc(tx2 - 0.016, ty2 - 0.036, 0.032, 0, TAU);
  ctx.fill();
  ctx.translate(-p.x, -p.y);
}

/** 여명기 모닥불(장작 + 일렁이는 불꽃) */
function drawDetailCampfire(ctx, cf, animT, animate, far) {
  if (_detailBake) {
    _detailBake.fire.push({ x: cf.x, y: cf.y });
    return;
  }
  ctx.translate(cf.x, cf.y);
  const fl = animate ? 0.82 + 0.24 * Math.sin(animT * 9 + cf.x * 13) : 1;
  const sw = animate ? Math.sin(animT * 7 + 1.3) * 0.022 : 0;
  if (far) {
    ctx.fillStyle = '#8d867a';
    ctx.beginPath(); ctx.ellipse(0, 0.02, 0.13, 0.075, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = '#e97a34';
    ctx.beginPath();
    ctx.moveTo(-0.06, 0.01);
    ctx.quadraticCurveTo(-0.064, -0.095 * fl, 0.01 + sw, -0.185 * fl);
    ctx.quadraticCurveTo(0.064, -0.085 * fl, 0.06, 0.01);
    ctx.fill();
    ctx.fillStyle = '#f7c14f';
    pathTri(ctx, -0.03, 0.006, 0.03, 0.006, 0.005 + sw * 0.6, -0.105 * fl); ctx.fill();
    ctx.translate(-cf.x, -cf.y);
    return;
  }
  ctx.fillStyle = 'rgba(7,11,13,0.26)';
  ctx.beginPath(); ctx.ellipse(0, 0.025, 0.14, 0.078, 0, 0, TAU); ctx.fill();
  // 돌 테두리 (한 path에 5개)
  ctx.fillStyle = '#8d867a';
  ctx.beginPath();
  for (let k = 0; k < 5; k++) {
    const a = k * 1.256 + 0.4;
    const sx = Math.cos(a) * 0.092;
    const sy = Math.sin(a) * 0.058 + 0.012;
    ctx.moveTo(sx + 0.025, sy);
    ctx.arc(sx, sy, 0.025, 0, TAU);
  }
  ctx.fill();
  // 장작
  ctx.strokeStyle = '#5a4128';
  ctx.lineWidth = 0.032;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(-0.075, 0.02); ctx.lineTo(0.075, -0.02);
  ctx.moveTo(-0.065, -0.026); ctx.lineTo(0.07, 0.026);
  ctx.stroke();
  // 불꽃
  ctx.fillStyle = 'rgba(240,140,60,0.22)';
  ctx.beginPath(); ctx.arc(0, -0.07, 0.14 * fl, 0, TAU); ctx.fill();
  ctx.fillStyle = '#e97a34';
  ctx.beginPath();
  ctx.moveTo(-0.058, 0.004);
  ctx.quadraticCurveTo(-0.064, -0.095 * fl, 0.01 + sw, -0.185 * fl);
  ctx.quadraticCurveTo(0.064, -0.085 * fl, 0.058, 0.004);
  ctx.fill();
  ctx.fillStyle = '#f7c14f';
  ctx.beginPath();
  ctx.moveTo(-0.032, 0.004);
  ctx.quadraticCurveTo(-0.032, -0.052 * fl, 0.005 + sw * 0.6, -0.112 * fl);
  ctx.quadraticCurveTo(0.036, -0.05 * fl, 0.032, 0.004);
  ctx.fill();
  ctx.translate(-cf.x, -cf.y);
}

/** 연기·증기 퍼프 (레벨 2): 시간 기반 상승/확산/소멸, reducedMotion이면 고정 자세 */
function drawDetailSmoke(ctx, emitters, animT, animate) {
  for (let k = 0; k < emitters.length; k++) {
    const e = emitters[k];
    const cols = e.dark ? SMOKE_DARK : SMOKE_LIGHT;
    for (let j = 0; j < 3; j++) {
      let ph;
      if (animate) ph = ((animT * e.rate + e.off + j / 3) % 1 + 1) % 1;
      else ph = 0.14 + j * 0.26;
      const sway = animate ? Math.sin(animT * 1.3 + e.off * 9 + j * 1.7) * 0.03 : 0;
      const px = e.x + ph * (e.dark ? 0.18 : 0.08) + sway * (0.3 + ph);
      const py = e.y - ph * (e.dark ? 0.64 : 0.42);
      const rr = e.size * (0.55 + ph * 1.55);
      ctx.fillStyle = cols[Math.min(3, Math.floor(ph * 4))];
      ctx.beginPath();
      ctx.arc(px, py, rr, 0, TAU);
      ctx.fill();
    }
  }
}

/* ============================================================================
 * 9.2 사람들: 작은 3/4 탑뷰 피규어 (그림자·다리·몸통·머리·모자·소품)
 *  - 키 0.30~0.42타일(레벨 2 임계값 13.4px/tile에서 약 4.4~5.6px, 최대 배율에서 11~15px)
 *  - 걷기(다리 흔들림+몸 bob+방향), 서기(호흡+고개 돌림), 작업(괭이/망치질) 모두 this.time 결정론적
 * ========================================================================== */

const _PPOS = { x: 0, y: 0, face: 1, moving: false, walk: 0 };

/** 경로 위 위치/방향 계산 (할당 없음). staticMode면 이동 위상 고정 */
function detailPersonPosition(p, t, staticMode, out) {
  out.face = p.face || 1;
  if (!p.path || !(p.total > 0)) {
    out.x = p.x;
    out.y = p.y;
    out.moving = false;
    out.walk = 0;
    return;
  }
  const total = p.total;
  let s;
  let dir = 1;
  if (p.closed) {
    s = ((t * p.speed + p.phase) % total + total) % total;
  } else {
    const u = ((t * p.speed + p.phase) % (2 * total) + 2 * total) % (2 * total);
    if (u <= total) { s = u; dir = 1; } else { s = 2 * total - u; dir = -1; }
  }
  const cum = p.cum;
  const pts = p.path;
  const n = pts.length >> 1;
  const m = p.closed ? n : n - 1;
  let seg = 0;
  for (let k = 1; k <= m; k++) {
    if (s <= cum[k]) { seg = k - 1; break; }
    seg = k - 1;
  }
  const segLen = Math.max(1e-6, cum[seg + 1] - cum[seg]);
  const f = clamp((s - cum[seg]) / segLen, 0, 1);
  const a = (seg % n) * 2;
  const b = ((seg + 1) % n) * 2;
  const x0 = pts[a];
  const y0 = pts[a + 1];
  const dx = pts[b] - x0;
  const dy = pts[b + 1] - y0;
  out.x = x0 + dx * f;
  out.y = y0 + dy * f;
  out.moving = !staticMode;
  out.walk = s * 11.5;
  if (Math.abs(dx) > 0.004) out.face = (dx * dir) > 0 ? 1 : -1;
}

/**
 * 3/4 탑뷰 피규어. px,py = 발 밑 중심. scale = 피규어 배율(뱃사공 등).
 * mode: 'stand' | 'path' | 'work' (p.mode), p.hat/p.prop/p.dress/p.cloak 로 외형 결정.
 */
function drawDetailFigure(ctx, p, px, py, face, moving, walk, animT, staticMode, scale, shadow, farMode) {
  const h = p.h * scale;
  const top = p.top;
  const bottom = p.bottom;
  const skin = p.skin;
  // 접지 그림자
  if (shadow) {
    ctx.fillStyle = 'rgba(6,10,12,0.30)';
    ctx.beginPath();
    ctx.ellipse(px + 0.012, py + 0.012, h * 0.21, h * 0.085, 0, 0, TAU);
    ctx.fill();
  }
  let bob = 0;
  let legSwing = 0;
  let lean = 0;
  let headTurn = 0;
  let workSwing = 0;
  if (p.mode === 'work') {
    workSwing = staticMode ? 0.35 : Math.sin(animT * 2.7 + p.phase);
    lean = workSwing * 0.026;
  } else if (moving && !staticMode) {
    legSwing = Math.sin(walk) * h * 0.052;
    bob = Math.abs(Math.sin(walk)) * h * 0.03;
  } else {
    bob = staticMode ? 0 : Math.sin(animT * 1.7 + p.phase) * h * 0.012;
    headTurn = staticMode ? 0 : Math.sin(animT * 0.55 + p.phase * 1.7) * h * 0.02 * face;
  }
  const by = py - bob;
  const legLen = p.dress ? h * 0.22 : h * 0.34;
  const hipY = by - legLen;
  const tx = px + lean * face;
  if (farMode) {
    // 원거리 LOD 피규어: 그림자 + 다리 한 획 + 몸통 + 머리 + 모자/머리카락 한 겹 (약 5~7 드로우)
    const shYf = hipY - h * 0.37;
    if (!p.dress) {
      ctx.strokeStyle = bottom;
      ctx.lineWidth = Math.max(0.042, h * 0.1);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(px - h * 0.055, hipY); ctx.lineTo(px - h * 0.06 + legSwing, by);
      ctx.moveTo(px + h * 0.055, hipY); ctx.lineTo(px + h * 0.06 - legSwing, by);
      ctx.stroke();
    }
    ctx.fillStyle = top;
    if (p.dress) {
      pathQuad(ctx, tx - h * 0.15, shYf, tx + h * 0.15, shYf, tx + h * 0.2, by - h * 0.03, tx - h * 0.2, by - h * 0.03);
    } else {
      pathQuad(ctx, tx - h * 0.16, shYf, tx + h * 0.16, shYf, tx + h * 0.13, hipY + h * 0.04, tx - h * 0.13, hipY + h * 0.04);
    }
    ctx.fill();
    const headR = h * 0.18;
    const hx = tx + headTurn;
    const hy = shYf - headR * 0.55;
    ctx.fillStyle = skin;
    ctx.beginPath(); ctx.arc(hx, hy, headR, 0, TAU); ctx.fill();
    const hat = p.hat || 0;
    if (hat === 0) {
      ctx.fillStyle = p.hair;
      ctx.beginPath(); ctx.arc(hx, hy - headR * 0.12, headR * 0.96, Math.PI, TAU); ctx.fill();
    } else if (hat === 2) {
      ctx.fillStyle = '#d9bf7a';
      ctx.beginPath(); ctx.ellipse(hx, hy - headR * 0.56, headR * 1.5, headR * 0.46, 0, 0, TAU); ctx.fill();
    } else if (hat === 4) {
      ctx.fillStyle = '#a9b1b7';
      ctx.beginPath(); ctx.arc(hx, hy - headR * 0.1, headR * 1.06, Math.PI, TAU); ctx.fill();
    } else if (hat === 6) {
      ctx.fillStyle = '#2e2a28';
      ctx.fillRect(hx - headR * 0.72, hy - headR * 1.5, headR * 1.44, headR * 1.0);
    } else if (hat === 7) {
      ctx.fillStyle = '#e8b240';
      ctx.beginPath(); ctx.arc(hx, hy - headR * 0.14, headR * 1.08, Math.PI, TAU); ctx.fill();
    } else {
      ctx.fillStyle = hat === 3 ? top : p.accent;
      ctx.beginPath(); ctx.arc(hx, hy - headR * 0.12, headR * 1.04, Math.PI * 0.94, Math.PI * 2.06); ctx.closePath(); ctx.fill();
    }
    if (p.prop === 3) {
      // 깃발병: 깃대 + 페넌트 실루엣 유지
      const fx0 = tx + face * h * 0.2;
      ctx.strokeStyle = 'rgba(30,22,16,0.92)';
      ctx.lineWidth = 0.052;
      ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(fx0, by); ctx.lineTo(fx0, by - h * 1.75); ctx.stroke();
      ctx.fillStyle = p.accent;
      const wx = staticMode ? 0 : Math.sin(animT * 5 + p.phase) * h * 0.1;
      pathTri(ctx, fx0, by - h * 1.75, fx0 + face * h * 0.74 + wx, by - h * 1.55, fx0, by - h * 1.42);
      ctx.fill();
    } else if (p.prop >= 10 && p.prop <= 13) {
      // 실제 코호트/군단 소품(횃불·갈퀴·붉은 깃발·방패창) 원거리 실루엣
      drawExtraProp(ctx, p.prop, tx + face * h * 0.19, by - h * 0.62, tx, by, face, h, animT, !staticMode, p.phase || 0, p.accent, true);
    }
    return;
  }
  // 다리 / 발
  if (!p.dress) {
    ctx.strokeStyle = bottom;
    ctx.lineWidth = Math.max(0.022, h * 0.09);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(px - h * 0.062, hipY);
    ctx.lineTo(px - h * 0.068 + legSwing, by - Math.max(0, legSwing) * 0.45);
    ctx.moveTo(px + h * 0.062, hipY);
    ctx.lineTo(px + h * 0.068 - legSwing, by - Math.max(0, -legSwing) * 0.45);
    ctx.stroke();
  } else {
    ctx.fillStyle = bottom;
    const fs = Math.max(0.026, h * 0.07);
    pathRect(ctx, px - h * 0.07 - legSwing * 0.4, by - h * 0.04, fs, h * 0.045); ctx.fill();
    pathRect(ctx, px + h * 0.01 + legSwing * 0.4, by - h * 0.04, fs, h * 0.045); ctx.fill();
  }
  // 망토(뒤)
  if (p.cloak) {
    ctx.fillStyle = p.accent;
    ctx.beginPath();
    ctx.moveTo(tx - h * 0.15, hipY - h * 0.3);
    ctx.lineTo(tx + h * 0.15, hipY - h * 0.3);
    ctx.lineTo(tx + h * 0.2 - face * h * 0.04, hipY + h * 0.2);
    ctx.lineTo(tx - h * 0.2 - face * h * 0.04, hipY + h * 0.2);
    ctx.closePath();
    ctx.fill();
  }
  const shY = hipY - h * 0.37;
  // 몸통(옷)
  ctx.fillStyle = top;
  if (p.dress) {
    ctx.beginPath();
    ctx.moveTo(tx - h * 0.14, shY + h * 0.02);
    ctx.lineTo(tx + h * 0.14, shY + h * 0.02);
    ctx.lineTo(tx + h * 0.1, hipY);
    ctx.lineTo(tx + h * 0.185, by - h * 0.03);
    ctx.lineTo(tx - h * 0.185, by - h * 0.03);
    ctx.lineTo(tx - h * 0.1, hipY);
    ctx.closePath();
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(tx - h * 0.15, shY + h * 0.025);
    ctx.quadraticCurveTo(tx - h * 0.165, hipY - h * 0.14, tx - h * 0.12, hipY + h * 0.035);
    ctx.lineTo(tx + h * 0.12, hipY + h * 0.035);
    ctx.quadraticCurveTo(tx + h * 0.165, hipY - h * 0.14, tx + h * 0.15, shY + h * 0.025);
    ctx.closePath();
    ctx.fill();
  }
  // 허리띠(문명색 포인트)
  ctx.strokeStyle = p.accent;
  ctx.lineWidth = Math.max(0.02, h * 0.052);
  ctx.lineCap = 'butt';
  ctx.beginPath();
  ctx.moveTo(tx - h * 0.12, hipY - h * 0.035);
  ctx.lineTo(tx + h * 0.12, hipY - h * 0.035);
  ctx.stroke();
  // 팔 + 손 + 소품 위치
  const prop = p.prop || 0;
  let handX;
  let handY;
  if (prop === 4) {
    handX = tx + face * h * (0.24 + workSwing * 0.06);
    handY = shY + h * (0.2 - workSwing * 0.08);
  } else if (prop === 2 || prop === 3) {
    handX = tx + face * h * 0.19;
    handY = shY + h * 0.17;
  } else if (prop === 9) {
    handX = tx + face * h * 0.2;
    handY = shY + h * (0.16 - (p.mode === 'work' ? workSwing * 0.08 : 0));
  } else {
    const sw = (moving && !staticMode) ? Math.sin(walk) * h * 0.055 : 0;
    handX = tx + face * h * 0.15 + sw;
    handY = shY + h * 0.21;
  }
  // 반대쪽 팔
  ctx.strokeStyle = top;
  ctx.lineWidth = Math.max(0.03, h * 0.08);
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(tx - face * h * 0.11, shY + h * 0.07);
  ctx.lineTo(tx - face * h * 0.14, shY + h * 0.22);
  ctx.stroke();
  // 앞쪽 팔
  ctx.beginPath();
  ctx.moveTo(tx + face * h * 0.085, shY + h * 0.07);
  ctx.lineTo(handX, handY);
  ctx.stroke();
  // 손
  ctx.fillStyle = skin;
  ctx.beginPath(); ctx.arc(handX, handY, Math.max(0.018, h * 0.052), 0, TAU); ctx.fill();
  // 머리
  const headR = h * 0.162;
  const hx = tx + headTurn;
  const hy = shY - headR * 0.66;
  ctx.fillStyle = skin;
  ctx.beginPath(); ctx.arc(hx, hy, headR, 0, TAU); ctx.fill();
  const hat = p.hat || 0;
  // 머리카락
  if (hat !== 3 && hat !== 4 && hat !== 7) {
    ctx.fillStyle = p.hair;
    ctx.beginPath();
    ctx.arc(hx, hy - headR * 0.14, headR * 0.98, Math.PI * 0.98, Math.PI * 2.02);
    ctx.quadraticCurveTo(hx + face * headR * 0.3, hy - headR * 0.1, hx - face * headR * 0.62, hy + headR * 0.42);
    ctx.closePath();
    ctx.fill();
  }
  // 모자: 1 비니/캡 · 2 밀짚모자 · 3 두건 · 4 투구 · 6 신사 모자 · 7 안전모
  if (hat === 1) {
    ctx.fillStyle = p.accent;
    ctx.beginPath(); ctx.arc(hx, hy - headR * 0.18, headR * 1.0, Math.PI * 1.04, Math.PI * 1.96); ctx.closePath(); ctx.fill();
    ctx.fillStyle = top;
    pathRect(ctx, hx + face * headR * 0.24, hy - headR * 0.36, headR * 0.78, headR * 0.24); ctx.fill();
  } else if (hat === 2) {
    ctx.fillStyle = '#d9bf7a';
    ctx.beginPath(); ctx.ellipse(hx, hy - headR * 0.56, headR * 1.5, headR * 0.42, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = '#c2a45c';
    ctx.beginPath(); ctx.ellipse(hx, hy - headR * 0.72, headR * 0.82, headR * 0.48, 0, Math.PI, TAU); ctx.fill();
    ctx.strokeStyle = p.accent;
    ctx.lineWidth = Math.max(0.016, h * 0.036);
    ctx.beginPath(); ctx.moveTo(hx - headR * 0.8, hy - headR * 0.66); ctx.lineTo(hx + headR * 0.8, hy - headR * 0.66); ctx.stroke();
  } else if (hat === 3) {
    ctx.fillStyle = top;
    ctx.beginPath();
    ctx.arc(hx, hy - headR * 0.06, headR * 1.15, Math.PI * 0.82, Math.PI * 2.24);
    ctx.quadraticCurveTo(hx + face * headR * 0.55, hy + headR * 0.18, hx + face * headR * 0.36, hy + headR * 0.86);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = p.accent;
    ctx.lineWidth = Math.max(0.014, h * 0.03);
    ctx.beginPath();
    ctx.arc(hx, hy, headR * 0.94, Math.PI * 1.86, Math.PI * 2.14);
    ctx.stroke();
  } else if (hat === 4) {
    ctx.fillStyle = '#a9b1b7';
    ctx.beginPath();
    ctx.arc(hx, hy - headR * 0.1, headR * 1.06, Math.PI * 0.94, Math.PI * 2.06);
    ctx.lineTo(hx + face * headR * 0.86, hy + headR * 0.1);
    ctx.lineTo(hx - face * headR * 0.86, hy + headR * 0.1);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = p.accent;
    pathRect(ctx, hx - headR * 0.1 - face * headR * 0.14, hy - headR * 1.3, headR * 0.2, headR * 0.28); ctx.fill();
    ctx.strokeStyle = '#d6dbde';
    ctx.lineWidth = Math.max(0.016, h * 0.036);
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(hx + face * headR * 0.7, hy - headR * 0.55); ctx.lineTo(hx + face * headR * 0.84, hy + headR * 0.22); ctx.stroke();
  } else if (hat === 6) {
    ctx.fillStyle = '#2e2a28';
    ctx.beginPath(); ctx.ellipse(hx, hy - headR * 0.58, headR * 1.36, headR * 0.3, 0, 0, TAU); ctx.fill();
    pathRect(ctx, hx - headR * 0.72, hy - headR * 1.62, headR * 1.44, headR * 1.08); ctx.fill();
    ctx.fillStyle = p.accent;
    pathRect(ctx, hx - headR * 0.72, hy - headR * 0.86, headR * 1.44, headR * 0.22); ctx.fill();
  } else if (hat === 7) {
    ctx.fillStyle = '#e8b240';
    ctx.beginPath(); ctx.arc(hx, hy - headR * 0.16, headR * 1.08, Math.PI, TAU); ctx.closePath(); ctx.fill();
    pathRect(ctx, hx - headR * 1.2, hy - headR * 0.24, headR * 2.4, headR * 0.2); ctx.fill();
  }
  // 소품
  if (prop === 2) {
    // 창
    ctx.strokeStyle = '#6b4d30';
    ctx.lineWidth = Math.max(0.022, h * 0.055);
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(handX, handY - h * 0.16); ctx.lineTo(handX, by + 0.01); ctx.stroke();
    ctx.fillStyle = '#cfd6da';
    pathTri(ctx, handX - h * 0.06, handY - h * 0.16, handX + h * 0.06, handY - h * 0.16, handX, handY - h * 0.42); ctx.fill();
  } else if (prop === 3) {
    // 긴 깃발
    drawFlag(ctx, handX, by + 0.006, h * 1.66, Math.max(0.042, h * 0.156), p.accent, p.accent, animT, !staticMode, p.phase);
  } else if (prop === 4) {
    // 괭이: 자루 + 날
    const hlen = h * 1.02;
    const ex = handX + face * h * 0.3;
    const ey = handY + h * 0.62;
    ctx.strokeStyle = '#6b4d30';
    ctx.lineWidth = Math.max(0.024, h * 0.06);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(handX - (ex - handX) * 0.28, handY - (ey - handY) * 0.28);
    ctx.lineTo(ex, ey);
    ctx.stroke();
    ctx.strokeStyle = '#b9c0c4';
    ctx.lineWidth = Math.max(0.036, h * 0.092);
    ctx.beginPath();
    ctx.moveTo(ex, ey);
    ctx.lineTo(ex - face * h * 0.12, ey + h * 0.2);
    ctx.stroke();
  } else if (prop === 5) {
    // 바구니 (채소/과일)
    ctx.fillStyle = '#b08a52';
    pathRect(ctx, handX - h * 0.1, handY + h * 0.02, h * 0.2, h * 0.16); ctx.fill();
    ctx.fillStyle = '#d7b16b';
    pathRect(ctx, handX - h * 0.1, handY + h * 0.02, h * 0.2, h * 0.048); ctx.fill();
    ctx.fillStyle = '#c95f4a';
    ctx.beginPath(); ctx.arc(handX - h * 0.025, handY + h * 0.015, h * 0.045, 0, TAU); ctx.fill();
    ctx.fillStyle = '#7f9a58';
    ctx.beginPath(); ctx.arc(handX + h * 0.045, handY + h * 0.02, h * 0.04, 0, TAU); ctx.fill();
  } else if (prop === 6) {
    // 나르는 상자
    ctx.fillStyle = '#a57e4e';
    pathRect(ctx, handX - h * 0.1, handY - h * 0.05, h * 0.24, h * 0.22); ctx.fill();
    ctx.fillStyle = '#7c5c36';
    pathRect(ctx, handX - h * 0.1, handY + h * 0.065, h * 0.24, h * 0.03); ctx.fill();
    ctx.strokeStyle = '#7c5c36';
    ctx.lineWidth = Math.max(0.018, h * 0.04);
    ctx.beginPath(); ctx.moveTo(handX + h * 0.02, handY - h * 0.05); ctx.lineTo(handX + h * 0.02, handY + h * 0.17); ctx.stroke();
  } else if (prop === 7) {
    // 가방 (어깨끈)
    ctx.fillStyle = '#6f5138';
    pathRect(ctx, handX - h * 0.08, handY - h * 0.01, h * 0.17, h * 0.19); ctx.fill();
    ctx.strokeStyle = p.accent;
    ctx.lineWidth = Math.max(0.018, h * 0.04);
    ctx.beginPath(); ctx.moveTo(handX, handY + h * 0.01); ctx.lineTo(tx + face * h * 0.02, shY + h * 0.03); ctx.stroke();
  } else if (prop === 8) {
    // 지팡이
    ctx.strokeStyle = '#6b4d30';
    ctx.lineWidth = Math.max(0.022, h * 0.052);
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(handX, handY - h * 0.04); ctx.lineTo(handX + face * h * 0.04, by + 0.008); ctx.stroke();
  } else if (prop === 9) {
    // 망치
    const ang = p.mode === 'work' ? workSwing * 0.65 - 0.5 : -0.85;
    const ex = handX + Math.sin(ang) * face * h * 0.3;
    const ey = handY - Math.cos(ang) * h * 0.3;
    ctx.strokeStyle = '#6b4d30';
    ctx.lineWidth = Math.max(0.022, h * 0.05);
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(handX, handY); ctx.lineTo(ex, ey); ctx.stroke();
    ctx.fillStyle = '#8d979e';
    ctx.save();
    ctx.translate(ex, ey);
    ctx.rotate(ang * face);
    pathRect(ctx, -h * 0.085, -h * 0.05, h * 0.17, h * 0.1);
    ctx.fill();
    ctx.restore();
  } else if (prop >= 10 && prop <= 13) {
    // 10 횃불 · 11 갈퀴 · 12 붉은 깃발 · 13 방패+창
    drawExtraProp(ctx, prop, handX, handY, tx, by, face, h, animT, !staticMode, p.phase || 0, p.accent, false);
  }
}


/* ============================================================================
 * 10. 실제 세계 엔티티 (Dev-R4): 건물·도로·코호트·군단·전투 공용 헬퍼
 *  - 클래스 메서드에서 방어적으로 읽은 sim 데이터를 바탕으로 화면에 그린다.
 *  - 좌표계: 건물/코호트/군단/전투 로컬 드로잉은 "타일 단위"(ctx에 translate+scale(z) 완료),
 *    라벨/마커(개요)·진행률 바·경로선은 "화면 CSS px" 공간에서 그린다.
 * ========================================================================== */

const EMPTY_SIM_LIST = [];
const ENTITY_KIND_SET = new Set(['building', 'road', 'cohort', 'army', 'battle']);
const ARMY_MIN_HIT = 14;
const COHORT_MIN_HIT = 10;
const ROAD_HIT_R = 14;
const CARGO_COLORS = {
  '곡물': '#d9b65a', '포도주': '#8b3d5e', '직물': '#5a84b8', '도자기': '#e3d4b8',
  '무기': '#9aa6b2', '자재': '#a9793f', '민병대': '#d8502f',
};

function segIntersectsView(x0, y0, x1, y1, vw, vh, pad) {
  if (Math.max(x0, x1) < -pad || Math.min(x0, x1) > vw + pad) return false;
  if (Math.max(y0, y1) < -pad || Math.min(y0, y1) > vh + pad) return false;
  return true;
}

function fmtShortCount(v) {
  const n = Math.max(0, Math.round(num(v, 0)));
  if (n >= 10000) return `${Math.round(n / 1000)}천`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}천`;
  return String(n);
}

/** 작은 진행률 바(화면 px, 중심 cx/cy). */
function drawMiniBar(ctx, cx, cy, w, h, frac, fill, stroke) {
  const x = Math.round(cx - w * 0.5);
  const y = Math.round(cy - h * 0.5);
  roundRectPath(ctx, x, y, w, h, h * 0.5);
  ctx.fillStyle = 'rgba(8,13,18,0.84)';
  ctx.fill();
  const f = clamp(frac, 0, 1);
  if (f > 0.015) {
    roundRectPath(ctx, x + 1, y + 1, Math.max(2, (w - 2) * f), h - 2, Math.max(0.5, (h - 2) * 0.5));
    ctx.fillStyle = fill;
    ctx.fill();
  }
  roundRectPath(ctx, x, y, w, h, h * 0.5);
  ctx.strokeStyle = stroke || 'rgba(245,232,206,0.75)';
  ctx.lineWidth = 1;
  ctx.stroke();
}

/* ---- 라벨 칩(화면 px): measure → paint ---- */

function measureChip(ctx, lines) {
  let w = 0;
  let h = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    ctx.font = l.font;
    const tw = ctx.measureText(l.text).width;
    if (tw > w) w = tw;
    h += l.size + 2.5;
  }
  return { w: Math.ceil(w + 14), h: Math.ceil(h + 4) };
}

function paintChip(ctx, cx, bottomY, lines, w, h, opts) {
  const x = Math.round(cx - w * 0.5);
  const y = Math.round(bottomY - h);
  roundRectPath(ctx, x, y, w, h, Math.min(7, h * 0.32));
  ctx.fillStyle = (opts && opts.fill) || 'rgba(8,13,18,0.84)';
  ctx.fill();
  ctx.strokeStyle = (opts && opts.stroke) || 'rgba(240,224,190,0.55)';
  ctx.lineWidth = (opts && opts.lineWidth) || 1;
  ctx.stroke();
  const acc = opts && opts.accent;
  if (acc) {
    roundRectPath(ctx, x + 2.5, y + 3.5, 2.6, h - 7, 1.3);
    ctx.fillStyle = acc;
    ctx.fill();
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  let ty = y + 2.2;
  const shift = acc ? 1.5 : 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const lh = l.size + 2.5;
    ctx.font = l.font;
    ctx.fillStyle = l.color || '#fff3d8';
    ctx.fillText(l.text, x + w * 0.5 + shift, ty + lh * 0.5 + 0.5);
    ty += lh;
  }
  return { x, y, w, h };
}

/* ---- drawDetailFigure 확장 소품: 10 횃불 · 11 갈퀴 · 12 붉은 깃발 · 13 방패+창 ---- */

function drawExtraProp(ctx, prop, handX, handY, tx, by, face, h, animT, animate, phase, accent, far) {
  if (prop === 10) {
    const topX = handX + face * h * 0.05;
    const topY = handY - h * 0.46;
    ctx.strokeStyle = '#4a3320';
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(0.022, h * 0.055);
    ctx.beginPath(); ctx.moveTo(handX - face * h * 0.04, handY + h * 0.12); ctx.lineTo(topX, topY); ctx.stroke();
    const fl = animate ? Math.sin(animT * 11 + phase * 3) : 0.6;
    if (!far) {
      ctx.fillStyle = 'rgba(255,150,60,0.2)';
      ctx.beginPath(); ctx.arc(topX, topY - h * 0.06, h * 0.42, 0, TAU); ctx.fill();
      ctx.fillStyle = '#ff8a3a';
      ctx.beginPath();
      ctx.moveTo(topX, topY - h * 0.3 - fl * h * 0.04);
      ctx.quadraticCurveTo(topX + h * 0.14, topY - h * 0.08, topX + h * 0.03, topY + h * 0.06);
      ctx.quadraticCurveTo(topX - h * 0.12, topY - h * 0.02, topX, topY - h * 0.3 - fl * h * 0.04);
      ctx.fill();
      ctx.fillStyle = '#ffe08a';
      ctx.beginPath(); ctx.ellipse(topX + face * h * 0.01, topY - h * 0.06, h * 0.05, h * 0.1, 0, 0, TAU); ctx.fill();
    } else {
      ctx.fillStyle = '#ff9a48';
      pathTri(ctx, topX, topY - h * 0.26, topX + h * 0.11, topY + h * 0.04, topX - h * 0.1, topY + h * 0.02);
      ctx.fill();
    }
  } else if (prop === 11) {
    const topX = handX + face * h * 0.22;
    const topY = handY - h * 0.92;
    ctx.strokeStyle = '#5d4227';
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(0.024, h * 0.058);
    ctx.beginPath(); ctx.moveTo(handX - face * h * 0.16, handY + h * 0.62); ctx.lineTo(topX, topY); ctx.stroke();
    ctx.strokeStyle = '#cfd6da';
    ctx.lineWidth = Math.max(0.018, h * 0.042);
    ctx.beginPath();
    ctx.moveTo(topX - h * 0.13 * face, topY - h * 0.02); ctx.lineTo(topX + h * 0.13 * face, topY + h * 0.05);
    ctx.moveTo(topX - h * 0.11 * face, topY - h * 0.12); ctx.lineTo(topX - h * 0.08 * face, topY + h * 0.02);
    ctx.moveTo(topX + h * 0.01 * face, topY - h * 0.12); ctx.lineTo(topX + h * 0.02 * face, topY + h * 0.03);
    ctx.moveTo(topX + h * 0.11 * face, topY - h * 0.08); ctx.lineTo(topX + h * 0.12 * face, topY + h * 0.06);
    ctx.stroke();
  } else if (prop === 12) {
    const px = handX + face * h * 0.04;
    const pTop = by - h * (far ? 1.9 : 2.25);
    ctx.strokeStyle = '#2c1b12';
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(0.03, h * 0.075);
    ctx.beginPath(); ctx.moveTo(px, by + 0.008); ctx.lineTo(px, pTop); ctx.stroke();
    const wv = animate ? Math.sin(animT * 5.2 + phase * 1.7) : 0.25;
    const fw = h * (far ? 0.78 : 0.92);
    const fh = h * (far ? 0.5 : 0.56);
    ctx.fillStyle = '#b52d20';
    ctx.beginPath();
    ctx.moveTo(px, pTop);
    ctx.quadraticCurveTo(px + face * fw * 0.45, pTop - fh * 0.16 + wv * fh * 0.22, px + face * fw, pTop + fh * 0.06 + wv * fh * 0.18);
    ctx.lineTo(px + face * fw * 0.82, pTop + fh * 0.56);
    ctx.lineTo(px + face * fw, pTop + fh + wv * fh * 0.1);
    ctx.quadraticCurveTo(px + face * fw * 0.44, pTop + fh * 0.8 + wv * fh * 0.2, px, pTop + fh * 0.92);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#e8702c';
    ctx.beginPath();
    ctx.moveTo(px, pTop + fh * 0.3);
    ctx.quadraticCurveTo(px + face * fw * 0.4, pTop + fh * 0.24 + wv * fh * 0.22, px + face * fw * 0.76, pTop + fh * 0.42);
    ctx.lineTo(px + face * fw * 0.74, pTop + fh * 0.56);
    ctx.quadraticCurveTo(px + face * fw * 0.4, pTop + fh * 0.52 + wv * fh * 0.2, px, pTop + fh * 0.62);
    ctx.closePath();
    ctx.fill();
    if (!far) {
      ctx.fillStyle = '#ffd76a';
      ctx.beginPath(); ctx.arc(px + face * fw * 0.36, pTop + fh * 0.42, fh * 0.15, 0, TAU); ctx.fill();
    }
  } else if (prop === 13) {
    const sx = tx - face * h * 0.16;
    const sy = handY - h * 0.05;
    ctx.strokeStyle = '#5b4128';
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(0.024, h * 0.056);
    ctx.beginPath(); ctx.moveTo(handX, handY + h * 0.28); ctx.lineTo(handX + face * h * 0.1, handY - h * 0.86); ctx.stroke();
    ctx.fillStyle = '#d7dde0';
    ctx.beginPath();
    ctx.moveTo(handX + face * h * 0.1, handY - h * 1.06);
    ctx.lineTo(handX + face * h * 0.1 + h * 0.075, handY - h * 0.78);
    ctx.lineTo(handX + face * h * 0.1 - h * 0.075, handY - h * 0.78);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#6f4b2f';
    ctx.beginPath(); ctx.ellipse(sx, sy, h * 0.17, h * 0.24, 0, 0, TAU); ctx.fill();
    ctx.strokeStyle = accent || '#e8c27a';
    ctx.lineWidth = Math.max(0.02, h * 0.05);
    ctx.stroke();
    ctx.fillStyle = '#c9d0d5';
    ctx.beginPath(); ctx.arc(sx, sy, h * 0.06, 0, TAU); ctx.fill();
  }
}

/* ---- 실제 도로 노면 ---- */

function drawRoadBody(ctx, ax, ay, ux, uy, len, w, kind, colCss, fine) {
  const bx = ax + ux * len;
  const by = ay + uy * len;
  const px = -uy;
  const py = ux;
  ctx.save();
  if (kind === 0) {
    // 흙길: 어두운 흙 테두리 + 황토 노면 + 밝은 중앙 + (근거리) 바퀴 자국
    ctx.strokeStyle = 'rgba(74,54,32,0.62)';
    ctx.lineWidth = w + 2.2;
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    ctx.strokeStyle = '#c9a878';
    ctx.lineWidth = w;
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    ctx.strokeStyle = 'rgba(228,200,150,0.5)';
    ctx.lineWidth = Math.max(1, w * 0.26);
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    if (fine) {
      ctx.strokeStyle = 'rgba(116,86,52,0.55)';
      ctx.lineWidth = Math.max(1, w * 0.16);
      ctx.setLineDash([4, 5]);
      const off = w * 0.24;
      ctx.beginPath();
      ctx.moveTo(ax + px * off + ux * w, ay + py * off + uy * w); ctx.lineTo(bx + px * off, by + py * off);
      ctx.moveTo(ax - px * off + ux * w, ay - py * off + uy * w); ctx.lineTo(bx - px * off, by - py * off);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  } else if (kind === 1) {
    // 포장도로: 자갈/석재 테두리 + 포석 노면 + 문명색 은은한 틴트 + 근거리 줄눈/중앙 점선
    ctx.strokeStyle = 'rgba(42,36,30,0.68)';
    ctx.lineWidth = w + 2.6;
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    ctx.strokeStyle = '#b3a487';
    ctx.lineWidth = w + 1.0;
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    ctx.strokeStyle = '#d7cab0';
    ctx.lineWidth = Math.max(1.2, w - Math.max(0.8, w * 0.22));
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    ctx.save();
    ctx.globalAlpha = 0.2;
    ctx.strokeStyle = colCss.main;
    ctx.lineWidth = Math.max(1, w * 0.42);
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    ctx.restore();
    if (fine) {
      ctx.strokeStyle = 'rgba(96,82,62,0.42)';
      ctx.lineWidth = Math.max(1, w * 0.12);
      ctx.beginPath();
      for (let d = w * 0.9; d < len - w * 0.6; d += w * 1.25) {
        const x = ax + ux * d;
        const y = ay + uy * d;
        const o = (w - Math.max(1, w * 0.3)) * 0.42;
        ctx.moveTo(x - px * o, y - py * o); ctx.lineTo(x + px * o, y + py * o);
      }
      ctx.stroke();
      ctx.strokeStyle = 'rgba(250,240,214,0.6)';
      ctx.lineWidth = Math.max(1, w * 0.12);
      ctx.setLineDash([Math.max(4, w * 1.3), Math.max(5, w * 1.5)]);
      ctx.beginPath(); ctx.moveTo(ax + ux * w, ay + uy * w); ctx.lineTo(bx - ux * w, by - uy * w); ctx.stroke();
      ctx.setLineDash([]);
    }
  } else {
    // 철도: 자갈 도상 + 침목 + 두 레일 + 문명색 은은한 틴트
    ctx.lineCap = 'butt';
    ctx.strokeStyle = 'rgba(34,30,28,0.72)';
    ctx.lineWidth = Math.max(4.2, w + 2.2);
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    ctx.strokeStyle = '#7a6e62';
    ctx.lineWidth = Math.max(3.2, w);
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    const step = fine ? Math.max(4.5, w * 1.35) : Math.max(6, w * 2.2);
    ctx.strokeStyle = '#4e3c2e';
    ctx.lineWidth = Math.max(1.4, w * 0.3);
    ctx.beginPath();
    for (let d = step * 0.5; d < len; d += step) {
      const x = ax + ux * d;
      const y = ay + uy * d;
      const o = w * 0.62;
      ctx.moveTo(x - px * o, y - py * o); ctx.lineTo(x + px * o, y + py * o);
    }
    ctx.stroke();
    const off = Math.max(1.3, w * 0.34);
    for (let pass = 0; pass < 2; pass++) {
      ctx.strokeStyle = pass === 0 ? 'rgba(24,22,20,0.85)' : '#e6dfcf';
      ctx.lineWidth = pass === 0 ? Math.max(2.2, w * 0.34) : Math.max(1.1, w * 0.16);
      ctx.beginPath();
      ctx.moveTo(ax + px * off, ay + py * off); ctx.lineTo(bx + px * off, by + py * off);
      ctx.moveTo(ax - px * off, ay - py * off); ctx.lineTo(bx - px * off, by - py * off);
      ctx.stroke();
    }
    ctx.save();
    ctx.globalAlpha = 0.3;
    ctx.strokeStyle = colCss.main;
    ctx.lineWidth = Math.max(1, w * 0.2);
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

/* ---- 연기/잿불 공용 ---- */

function drawSmokeWisp(ctx, x, y, t, phase, dark, scale, alpha) {
  const n = 3;
  for (let k = 0; k < n; k++) {
    const p = ((((t * 0.24) + phase + k / n) % 1) + 1) % 1;
    const rise = p * 0.66 * scale;
    const sway = Math.sin(t * 1.25 + phase * 9 + k * 1.7) * 0.06 * scale * (0.3 + p);
    const r = (0.05 + p * 0.09) * scale;
    const a = (dark ? 0.48 : 0.36) * (1 - p) * (alpha != null ? alpha : 1);
    ctx.fillStyle = dark ? `rgba(58,52,48,${a.toFixed(3)})` : `rgba(238,232,222,${a.toFixed(3)})`;
    ctx.beginPath();
    ctx.ellipse(x + sway, y - rise, r, r * 0.85, 0, 0, TAU);
    ctx.fill();
  }
}

function drawSmokeColumn(ctx, emitters, animT, animate, alpha) {
  const t = animate ? animT : 0.6;
  for (let i = 0; i < emitters.length; i++) {
    const e = emitters[i];
    drawSmokeWisp(ctx, e.x, e.yTop - 0.02, t, e.phase || 0, true, (e.size || 0.055) / 0.05, alpha);
  }
}

/* ---- 실제 건물: 타입·시대별 시각 스펙 ---- */

const REAL_HOUSING_KINDS = ['hut', 'mud', 'villa', 'timber', 'townhouse', 'rowhouse', 'apartment'];

function drawSpecSafe(ctx, spec, animT, animate, far) {
  if (!spec) return;
  if (far) drawDetailBuildingFar(ctx, spec, animT, animate);
  else drawDetailBuilding(ctx, spec, animT, animate, true);
}

function buildRealVisual(type, era, colId, col, key, b, renderer) {
  const colCss = { main: cssColor(col.main), bright: cssColor(col.bright), dark: cssColor(col.dark) };
  const seed = (Math.imul((b.id | 0) + 7, 374761393) ^ Math.imul((Math.floor(b.x * 16) | 0) + 3, 668265263) ^ Math.imul(type.length * 131 + era * 977, 2246822519)) | 0;
  const rnd = makeHashRng(seed);
  const mk = (kind, opts) => detailMakeBuilding(kind, col, rnd, opts || {});
  const vis = {
    key, type, era, colId, colCss, colRgb: col, mode: 'building', seed: Math.abs(seed) % 997,
    spec: null, annex: [], stalls: [], stacks: [], harbor: null, pal: null, wood: false,
    water: 'rgba(110,170,190,0.85)', wallHalf: 0.6,
    foot: { x0: -0.42, y0: -0.7, x1: 0.42, y1: 0.3 }, topExt: 0.7, smoke: [],
  };
  let spec = null;
  switch (type) {
    case 'housing': {
      const hk = REAL_HOUSING_KINDS[era];
      const wMul = era === 4 ? 1.2 : (era === 5 ? 1.36 : (era === 2 || era === 3 ? 1.06 : 1.1));
      spec = mk(hk, { era, landmark: true, wMul, hMul: era === 5 ? 0.94 : 1 });
      if (era <= 4) {
        // 주거 블록: 옆에 작은 집 1~2채
        const ak = era === 0 ? 'hut' : (era === 1 ? 'mud' : (era === 2 ? 'tiled' : (era === 3 ? 'stonehouse' : 'townhouse')));
        const n = era >= 3 ? 2 : 1;
        const wA = spec.w * 0.5;
        for (let i = 0; i < n; i++) {
          const a = mk(ak, { era, bg: true });
          a.x = (i === 0 ? -1 : 1) * (wA + 0.03 + i * 0.05);
          a.y = 0.12 + i * 0.1;
          vis.annex.push(a);
        }
        spec.y = -0.05;
      } else if (era === 6) {
        spec.y = -0.03;
      }
      break;
    }
    case 'market': {
      let kind = 'guild';
      const opts = { era, landmark: true, hMul: 0.9 };
      if (era <= 1) { kind = 'tent'; opts.wMul = 1.35; opts.hMul = 1.1; }
      else if (era === 2 || era === 3) { kind = 'guild'; opts.hMul = 0.88; }
      else if (era === 4) { kind = 'guild'; opts.style = 'timber'; opts.hMul = 0.92; }
      else if (era === 5) { kind = 'warehouse'; opts.wMul = 0.92; opts.hMul = 0.92; }
      else { kind = 'warehouse'; opts.style = 'concrete'; opts.wMul = 0.95; opts.hMul = 0.95; }
      spec = mk(kind, opts);
      spec.y = -0.08;
      const sc = ['#b9553f', '#d39a44', '#4f7f8a', '#6d8a5a', colCss.main];
      const offs = [[-0.40, 0.16, 1, 0], [0.40, 0.18, -1, 0], [0.0, -0.33, 1, 1]];
      for (let i = 0; i < 3; i++) {
        vis.stalls.push({
          x: offs[i][0], y: offs[i][1], flip: offs[i][2] > 0,
          col: i === 1 ? colCss.main : sc[(i + era) % 4], col2: '#efe4cc', back: offs[i][3] === 1,
        });
      }
      break;
    }
    case 'temple': {
      let kind = 'temple';
      const opts = { era, landmark: true };
      if (era === 0) kind = 'chief_hut';
      else if (era === 1) { kind = 'temple'; opts.hMul = 0.96; }
      else if (era === 2) { kind = 'temple'; opts.hMul = 1.04; }
      else if (era === 3 || era === 4) { kind = 'church'; opts.hMul = era === 4 ? 1.06 : 1.0; }
      else if (era === 5) { kind = 'church'; opts.style = 'brick'; opts.hMul = 1.04; }
      else { kind = 'dome'; opts.style = 'palace'; opts.hMul = 1.0; }
      spec = mk(kind, opts);
      break;
    }
    case 'walls': {
      vis.mode = 'walls';
      const wood = era <= 0;
      vis.wood = wood;
      vis.pal = detailPalette(wood ? 'thatch' : (era <= 2 ? 'sandstone' : 'stone'), col, 0.5);
      const topKind = era >= 3 ? 'castle' : 'watchtower';
      const topts = { era, landmark: true, style: wood ? 'timber' : (era <= 2 ? 'sandstone' : 'stone'), hMul: 0.86 };
      if (era >= 3) { topts.wMul = 0.84; topts.hMul = 0.8; }
      spec = mk(topKind, topts);
      spec.y = -0.03;
      vis.wallHalf = 0.60;
      vis.foot.x0 = -0.72; vis.foot.x1 = 0.72; vis.foot.y0 = -(spec.topExt + 0.06); vis.foot.y1 = 0.22;
      vis.topExt = spec.topExt;
      break;
    }
    case 'aqueduct': {
      vis.mode = 'aqueduct';
      vis.pal = detailPalette(era >= 5 ? 'concrete' : (era >= 3 ? 'stone' : 'sandstone'), col, 0.5);
      vis.water = era >= 5 ? 'rgba(120,180,200,0.9)' : 'rgba(112,172,192,0.88)';
      vis.foot.x0 = -0.70; vis.foot.x1 = 0.70; vis.foot.y0 = -0.52; vis.foot.y1 = 0.22; vis.topExt = 0.52;
      break;
    }
    case 'academy': {
      let style;
      let hMul = 1;
      if (era === 3) { style = 'stone'; hMul = 1.05; }
      else if (era === 4) { style = 'stone'; hMul = 1.1; }
      else if (era === 5) { style = 'brick'; hMul = 1.12; }
      else if (era >= 6) { style = 'glass'; hMul = 1.12; }
      spec = mk('academy', { era, landmark: true, style, hMul });
      break;
    }
    case 'harbor': {
      vis.mode = 'harbor';
      let dx = 0.92;
      let dy = 0.38;
      const base = renderer && renderer.terrainBase;
      if (base && base.land && base.land.length >= renderer.W * renderer.H) {
        const tx = Math.floor(b.x);
        const ty = Math.floor(b.y);
        let found = false;
        for (let r = 1; r <= 2 && !found; r++) {
          for (let oy = -r; oy <= r && !found; oy++) {
            for (let ox = -r; ox <= r && !found; ox++) {
              if (Math.max(Math.abs(ox), Math.abs(oy)) !== r) continue;
              const nx = tx + ox;
              const ny = ty + oy;
              if (nx < 0 || ny < 0 || nx >= renderer.W || ny >= renderer.H) continue;
              if (!base.land[ny * renderer.W + nx]) {
                const L = Math.hypot(ox, oy) || 1;
                dx = ox / L; dy = oy / L; found = true;
              }
            }
          }
        }
      }
      const L = Math.hypot(dx, dy) || 1;
      dx /= L; dy /= L;
      const hm = { era, landmark: true, scale: 0.82, hMul: 0.92 };
      if (era === 0) hm.style = 'timber';
      else if (era === 1) hm.style = 'sandstone';
      else if (era === 2) hm.style = 'timber';
      else if (era === 3) hm.style = 'brick';
      else if (era === 4) hm.style = 'timber';
      else if (era === 5) hm.style = 'brick';
      else hm.style = 'concrete';
      spec = mk('warehouse', hm);
      spec.x = -dx * 0.20;
      spec.y = -dy * 0.16 - 0.05;
      vis.harbor = { dx, dy };
      const px = -dy;
      const py = dx;
      const ex = dx * 0.66;
      const ey = dy * 0.62;
      const xs = [spec.x - spec.w * 0.55, spec.x + spec.w * 0.55, ex, ex + px * 0.34, ex - px * 0.42, -dx * 0.32];
      const ys = [spec.y - spec.topExt - 0.05, 0.12, ey, ey + py * 0.34 + 0.08, ey - py * 0.42 - 0.42, ey + 0.1];
      vis.foot.x0 = clamp(Math.min.apply(null, xs) - 0.06, -0.95, -0.3);
      vis.foot.x1 = clamp(Math.max.apply(null, xs) + 0.06, 0.3, 0.95);
      vis.foot.y0 = Math.min.apply(null, ys) - 0.04;
      vis.foot.y1 = Math.max.apply(null, ys) + 0.12;
      vis.topExt = spec.topExt;
      break;
    }
    case 'workshop': {
      if (era <= 3) {
        spec = mk(era <= 2 ? 'timber' : 'stonehouse', { era, landmark: true, wMul: 1.14, hMul: 1.04, style: era <= 2 ? 'timber' : 'brick' });
        vis.stacks.push({ x: spec.w * 0.32, yBase: -spec.h - spec.rh * 0.28, h: 0.4, w: 0.1 });
        spec.y = -0.04;
      } else if (era === 4) {
        spec = mk('factory', { era, landmark: true, wMul: 0.86, hMul: 0.88, style: 'brick' });
      } else {
        spec = mk('factory', { era, landmark: true, wMul: 0.95, hMul: 0.95, style: era >= 6 ? 'concrete' : undefined });
      }
      break;
    }
    default: {
      spec = mk(era === 0 ? 'hut' : (era === 6 ? 'midrise' : 'guild'), { era, landmark: true });
      break;
    }
  }
  if (spec) {
    if (!Number.isFinite(spec.x)) spec.x = 0;
    if (!Number.isFinite(spec.y)) spec.y = 0;
    vis.spec = spec;
  }
  // ---- 발자국(로컬 타일) + 상단 높이 ----
  const f = vis.foot;
  if (vis.mode === 'building') {
    let x0 = 1e9;
    let y0 = 1e9;
    let x1 = -1e9;
    let y1 = -1e9;
    let top = 0;
    const acc = (s) => {
      if (!s) return;
      const hw = s.w * 0.56;
      x0 = Math.min(x0, s.x - hw);
      x1 = Math.max(x1, s.x + hw + Math.max(0, s.skew || 0) * 0.4);
      y0 = Math.min(y0, s.y - s.topExt - 0.05);
      y1 = Math.max(y1, s.y + s.d * 0.5 + 0.14);
      if (s !== vis.spec) top = Math.max(top, s.topExt * 0.8);
    };
    acc(vis.spec);
    if (vis.spec) top = Math.max(top, vis.spec.topExt);
    for (let i = 0; i < vis.annex.length; i++) acc(vis.annex[i]);
    for (let i = 0; i < vis.stalls.length; i++) {
      const st = vis.stalls[i];
      x0 = Math.min(x0, st.x - 0.21); x1 = Math.max(x1, st.x + 0.21);
      y0 = Math.min(y0, st.y - 0.24); y1 = Math.max(y1, st.y + 0.14);
    }
    if (x0 > x1) { x0 = -0.4; y0 = -0.7; x1 = 0.4; y1 = 0.3; top = 0.7; }
    f.x0 = clamp(x0, -0.95, -0.2);
    f.x1 = clamp(x1, 0.2, 0.95);
    f.y0 = Math.min(y0, -0.22);
    f.y1 = Math.max(y1, 0.16);
    vis.topExt = top;
  }
  // ---- 연기 배출구(공장/작업장) ----
  if (vis.spec && vis.spec.stacks) {
    for (let i = 0; i < vis.spec.stacks.length; i++) {
      const st = vis.spec.stacks[i];
      vis.smoke.push({ x: vis.spec.x + st.x, yTop: vis.spec.y + st.yTop, phase: rnd(), size: 0.055 });
    }
  }
  for (let i = 0; i < vis.stacks.length; i++) {
    const st = vis.stacks[i];
    vis.smoke.push({ x: vis.spec.x + st.x, yTop: vis.spec.y + st.yBase - st.h * 0.92, phase: rnd(), size: 0.05 });
  }
  return vis;
}

/* ---- 실제 건물: 로컬 드로잉 ---- */

function drawRealVisualLocal(ctx, vis, b, progress, animT, animate, far, selected, hovered) {
  const status = b.status || 'active';
  const colCss = vis.colCss;
  const f = vis.foot;
  // 접지 흙바닥(실제 건물이 배경 타일 위에 자연스럽게 놓이도록)
  const gc = (f.x1 - f.x0) * 0.5;
  ctx.fillStyle = 'rgba(126,102,72,0.30)';
  ctx.beginPath();
  ctx.ellipse((f.x0 + f.x1) * 0.5, (f.y1 + 0.05) * 0.5 + 0.06, gc * 0.92, Math.max(0.16, (f.y1 - f.y0) * 0.36), 0, 0, TAU);
  ctx.fill();
  if (status === 'ruined') {
    drawRealRuined(ctx, vis, animT, animate, far);
    return;
  }
  const damaged = status === 'damaged';
  const building = status === 'building';
  const p = building ? clamp(progress, 0, 1) : 1;

  if (vis.mode === 'aqueduct') {
    if (building) {
      drawRealAqueduct(ctx, vis, p, animT, animate, far, false);
      drawConstructionOverlay(ctx, vis, p, animT, animate, far);
    } else {
      drawRealAqueduct(ctx, vis, 1, animT, animate, far, damaged);
      if (damaged) drawDamageFx(ctx, vis, animT, animate, far);
    }
    return;
  }
  if (vis.mode === 'walls') {
    if (building) {
      drawRealWallsConstruction(ctx, vis, p, animT, animate, far);
    } else {
      drawRealWalls(ctx, vis, animT, animate, far, damaged);
      if (damaged) drawDamageFx(ctx, vis, animT, animate, far);
    }
    return;
  }
  if (vis.mode === 'harbor') {
    drawRealHarbor(ctx, vis, b, animT, animate, far, damaged, building ? p : 1);
    if (building) drawConstructionOverlay(ctx, vis, p, animT, animate, far);
    else if (damaged) drawDamageFx(ctx, vis, animT, animate, far);
    return;
  }

  // ---- 일반 건물(주거/시장/사원/학당/공방) + 보조 건물/천막 ----
  const spec = vis.spec;
  for (let i = 0; i < vis.stalls.length; i++) if (vis.stalls[i].back) drawDetailStall(ctx, vis.stalls[i], far);
  for (let i = 0; i < vis.annex.length; i++) if (vis.annex[i].y < 0) drawSpecSafe(ctx, vis.annex[i], animT, animate, far);
  const drawMain = () => {
    if (spec) drawSpecSafe(ctx, spec, animT, animate, far);
    for (let i = 0; i < vis.stacks.length; i++) {
      const st = vis.stacks[i];
      drawStack(ctx, spec.x + st.x, spec.y + st.yBase, spec.y + st.yBase - st.h, st.w, spec.c, !far);
    }
  };
  if (building) {
    // 부분 완성: 진행률에 따라 아래(기초/벽체)부터 드러나게 클립
    const totalH = spec ? spec.topExt + 0.1 : 0.8;
    const rev = clamp(0.14 + p * 1.04, 0.14, 1.0);
    const cutY = 0.26 - totalH * rev;
    ctx.save();
    ctx.beginPath();
    ctx.rect(-0.98, cutY, 1.96, 0.5 - cutY + 1.3);
    ctx.clip();
    drawMain();
    ctx.restore();
    drawConstructionOverlay(ctx, vis, p, animT, animate, far);
    if (p > 0.82) {
      for (let i = 0; i < vis.annex.length; i++) if (vis.annex[i].y >= 0) drawSpecSafe(ctx, vis.annex[i], animT, animate, far);
      for (let i = 0; i < vis.stalls.length; i++) if (!vis.stalls[i].back) drawDetailStall(ctx, vis.stalls[i], far);
    }
    return;
  }
  if (damaged) {
    const tilt = ((vis.seed % 100) / 100 - 0.5) * 0.12;
    ctx.save();
    ctx.rotate(tilt);
    drawMain();
    ctx.restore();
    for (let i = 0; i < vis.annex.length; i++) if (vis.annex[i].y >= 0) drawSpecSafe(ctx, vis.annex[i], animT, animate, far);
    for (let i = 0; i < vis.stalls.length; i++) if (!vis.stalls[i].back) drawDetailStall(ctx, vis.stalls[i], far);
    drawDamageFx(ctx, vis, animT, animate, far);
    return;
  }
  drawMain();
  if (vis.smoke.length && !far) drawSmokeColumn(ctx, vis.smoke, animT, animate, 1);
  for (let i = 0; i < vis.annex.length; i++) if (vis.annex[i].y >= 0) drawSpecSafe(ctx, vis.annex[i], animT, animate, far);
  for (let i = 0; i < vis.stalls.length; i++) if (!vis.stalls[i].back) drawDetailStall(ctx, vis.stalls[i], far);
}

/* ---- 실제 건물: 아치 수로 ---- */

function drawRealAqueduct(ctx, vis, p, animT, animate, far, damaged) {
  const pal = vis.pal || detailPalette('sandstone', vis.colRgb, 0.5);
  const piers = [-0.60, -0.20, 0.20, 0.60];
  const pw = 0.10;
  const topY = -0.36;
  const beamBot = -0.25;
  const springY = -0.08;
  const baseY = 0.13;
  const limX = -0.68 + 1.36 * clamp(p, 0.15, 1);
  ctx.save();
  ctx.beginPath();
  ctx.rect(-0.75, -0.6, (limX + 0.75), 1.0);
  ctx.clip();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // 그림자
  ctx.fillStyle = 'rgba(7,11,13,0.24)';
  ctx.beginPath(); ctx.ellipse(0.02, 0.15, 0.66, 0.085, 0, 0, TAU); ctx.fill();
  // 교각
  for (let i = 0; i < piers.length; i++) {
    const x = piers[i];
    if (damaged && i === 2) continue;
    ctx.fillStyle = pal.side;
    ctx.fillRect(x - pw * 0.5, springY - 0.02, pw, baseY - springY + 0.02);
    ctx.fillStyle = pal.wall;
    ctx.fillRect(x - pw * 0.5, springY - 0.02, pw * 0.68, baseY - springY + 0.02);
    ctx.fillStyle = pal.trim;
    ctx.fillRect(x - pw * 0.6, baseY - 0.03, pw * 1.2, 0.035);
    if (!far) {
      ctx.fillStyle = 'rgba(30,24,18,0.28)';
      ctx.fillRect(x - pw * 0.5, springY + 0.06, pw, 0.022);
    }
  }
  // 아치 스팬드럴(교각 사이) + 아치 링
  for (let i = 0; i < piers.length - 1; i++) {
    const x0 = piers[i] + pw * 0.5;
    const x1 = piers[i + 1] - pw * 0.5;
    if (x1 - x0 < 0.03) continue;
    if (damaged && i === 1) continue;
    const cx = (x0 + x1) * 0.5;
    const rad = (x1 - x0) * 0.5;
    ctx.fillStyle = pal.wall;
    ctx.beginPath();
    ctx.moveTo(x0, beamBot - 0.01);
    ctx.lineTo(x1, beamBot - 0.01);
    ctx.lineTo(x1, springY);
    ctx.arc(cx, springY, rad, 0, Math.PI, true);
    ctx.lineTo(x0, springY);
    ctx.closePath();
    ctx.fill();
    if (!far) {
      ctx.strokeStyle = pal.side;
      ctx.lineWidth = 0.02;
      ctx.beginPath(); ctx.arc(cx, springY, rad - 0.012, Math.PI, TAU, true); ctx.stroke();
      ctx.strokeStyle = pal.trim;
      ctx.lineWidth = 0.018;
      ctx.beginPath(); ctx.arc(cx, springY, rad + 0.004, Math.PI, TAU, true); ctx.stroke();
    }
  }
  // 상단 수로(홈통) + 물
  ctx.fillStyle = pal.side;
  ctx.fillRect(-0.66, topY, 1.32, beamBot - topY);
  ctx.fillStyle = pal.wall;
  ctx.fillRect(-0.66, topY + 0.008, 1.32, (beamBot - topY) * 0.62);
  ctx.fillStyle = pal.trim;
  ctx.fillRect(-0.68, topY - 0.018, 1.36, 0.028);
  ctx.fillStyle = 'rgba(36,54,64,0.85)';
  ctx.fillRect(-0.6, topY - 0.036, 1.2, 0.028);
  ctx.fillStyle = vis.water;
  ctx.fillRect(-0.56, topY - 0.03, 1.12, 0.018);
  if (animate && !far) {
    const sh = Math.sin(animT * 2.2 + vis.seed) * 0.08;
    ctx.fillStyle = 'rgba(214,240,248,0.7)';
    ctx.fillRect(-0.3 + sh, topY - 0.03, 0.16, 0.012);
    ctx.fillRect(0.16 - sh, topY - 0.03, 0.12, 0.012);
  }
  // 피해: 금/누수
  if (damaged) {
    ctx.strokeStyle = 'rgba(20,14,10,0.82)';
    ctx.lineWidth = 0.022;
    ctx.beginPath();
    ctx.moveTo(-0.38, springY + 0.02); ctx.lineTo(-0.33, springY + 0.08); ctx.lineTo(-0.37, springY + 0.14);
    ctx.moveTo(0.52, springY + 0.01); ctx.lineTo(0.48, springY + 0.09); ctx.lineTo(0.53, springY + 0.16);
    ctx.stroke();
    if (!far) {
      ctx.strokeStyle = 'rgba(130,190,214,0.65)';
      ctx.lineWidth = 0.022;
      ctx.beginPath(); ctx.moveTo(0.42, springY + 0.04); ctx.lineTo(0.41, 0.08); ctx.stroke();
    }
  }
  ctx.restore();
}

/* ---- 실제 건물: 성벽/성문 타워 ---- */

function drawRealWalls(ctx, vis, animT, animate, far, damaged) {
  const pal = vis.pal || detailPalette('stone', vis.colRgb, 0.5);
  const half = vis.wallHalf || 0.6;
  const spec = vis.spec;
  const wood = vis.wood;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.fillStyle = 'rgba(7,11,13,0.26)';
  ctx.beginPath(); ctx.ellipse(0, 0.14, half + 0.09, 0.105, 0, 0, TAU); ctx.fill();
  const top = wood ? -0.15 : -0.21;
  const bot = 0.12;
  const gap = spec ? Math.min(0.2, spec.w * 0.32) : 0.14;
  for (let side = -1; side <= 1; side += 2) {
    const x0 = side < 0 ? -half : gap;
    const x1 = side < 0 ? -gap : half;
    if (wood) {
      const n = far ? 5 : 8;
      const step = (x1 - x0) / n;
      ctx.fillStyle = '#6b4d30';
      ctx.beginPath();
      for (let k = 0; k < n; k++) {
        const px = x0 + step * (k + 0.5);
        if (damaged && ((k + (side > 0 ? 1 : 0) + (vis.seed & 3)) % 4 === 0)) continue;
        ctx.moveTo(px + step * 0.34, top - 0.02);
        ctx.lineTo(px, top - 0.07);
        ctx.lineTo(px - step * 0.34, top - 0.02);
        ctx.lineTo(px - step * 0.3, bot);
        ctx.lineTo(px + step * 0.3, bot);
        ctx.closePath();
      }
      ctx.fill();
      ctx.fillStyle = 'rgba(38,26,16,0.5)';
      ctx.fillRect(x0, top + 0.05, x1 - x0, 0.045);
      ctx.save();
      ctx.globalAlpha *= 0.6;
      ctx.fillStyle = pal.roofLt;
      ctx.fillRect(x0, top + 0.015, x1 - x0, 0.03);
      ctx.restore();
    } else {
      ctx.fillStyle = pal.side;
      ctx.fillRect(x0, top, x1 - x0, bot - top);
      ctx.fillStyle = pal.wall;
      pathQuad(ctx, x0, bot, x1, bot, x1, top + (far ? 0 : 0.035), x0, top + (far ? 0 : 0.035));
      ctx.fill();
      if (!far) {
        ctx.fillStyle = pal.trim;
        ctx.fillRect(x0, top, x1 - x0, 0.036);
        ctx.fillStyle = 'rgba(16,12,10,0.35)';
        ctx.fillRect(x0, top + 0.036, x1 - x0, 0.022);
        ctx.fillStyle = pal.wall;
        const cw = 0.055;
        const ch = 0.045;
        const cn = Math.max(2, Math.floor((x1 - x0) / 0.13));
        const cs = (x1 - x0) / cn;
        for (let k = 0; k < cn; k++) {
          if (damaged && (k + (vis.seed & 1)) % 3 === 1) continue;
          ctx.fillRect(x0 + cs * (k + 0.5) - cw * 0.5, top - ch * 0.72, cw, ch);
        }
        ctx.strokeStyle = 'rgba(30,24,20,0.24)';
        ctx.lineWidth = 0.012;
        ctx.beginPath();
        for (let yy = top + 0.1; yy < bot - 0.02; yy += 0.075) { ctx.moveTo(x0 + 0.02, yy); ctx.lineTo(x1 - 0.02, yy); }
        ctx.stroke();
      } else {
        ctx.fillStyle = pal.roofLt;
        ctx.fillRect(x0, top - 0.028, x1 - x0, 0.034);
      }
    }
  }
  if (spec) drawSpecSafe(ctx, spec, animT, animate, far);
  if (damaged) {
    ctx.strokeStyle = 'rgba(20,14,10,0.82)';
    ctx.lineWidth = 0.026;
    ctx.beginPath();
    ctx.moveTo(-half * 0.78, top + 0.05); ctx.lineTo(-half * 0.66, top + 0.12); ctx.lineTo(-half * 0.74, top + 0.19);
    ctx.moveTo(half * 0.72, top + 0.03); ctx.lineTo(half * 0.6, top + 0.1); ctx.lineTo(half * 0.68, top + 0.17);
    ctx.stroke();
  } else if (spec) {
    drawFlag(ctx, spec.x + spec.w * 0.3, spec.y - spec.h - spec.rh * 0.25 - 0.04, 0.3, 0.085, vis.colCss.main, vis.colCss.bright, animT, animate, (vis.seed % 10));
  }
}

/* ---- 실제 건물: 부두·크레인·등대 (항구) ---- */

function drawRealHarbor(ctx, vis, b, animT, animate, far, damaged, prog) {
  const hb = vis.harbor || { dx: 0.92, dy: 0.38 };
  const dx = hb.dx;
  const dy = hb.dy;
  const px = -dy;
  const py = dx;
  const colCss = vis.colCss;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const ax0 = dx * 0.06;
  const ay0 = dy * 0.06;
  const ex = dx * 0.60;
  const ey = dy * 0.56;
  const ang = Math.atan2(dy, dx);
  // 물결
  ctx.strokeStyle = 'rgba(198,232,242,0.36)';
  ctx.lineWidth = 0.024;
  const rp = animate ? Math.sin(animT * 1.6 + vis.seed) * 0.018 : 0;
  ctx.beginPath();
  ctx.ellipse(ex + px * 0.28, ey + py * 0.28, 0.3, 0.1, ang, 0.2, Math.PI - 0.2);
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(ex + px * 0.1 + rp, ey + py * 0.1 + rp, 0.22, 0.075, ang, 0.3, Math.PI - 0.3);
  ctx.stroke();
  // 부두 판자
  ctx.lineCap = 'butt';
  ctx.strokeStyle = 'rgba(6,16,22,0.4)';
  ctx.lineWidth = 0.16;
  ctx.beginPath(); ctx.moveTo(ax0 + 0.02, ay0 + 0.04); ctx.lineTo(ex + 0.02, ey + 0.04); ctx.stroke();
  ctx.strokeStyle = '#6b5035';
  ctx.lineWidth = 0.13;
  ctx.beginPath(); ctx.moveTo(ax0, ay0); ctx.lineTo(ex, ey); ctx.stroke();
  ctx.strokeStyle = '#b58f61';
  ctx.lineWidth = 0.078;
  ctx.beginPath(); ctx.moveTo(ax0, ay0); ctx.lineTo(ex, ey); ctx.stroke();
  const len = Math.hypot(ex - ax0, ey - ay0);
  const ux = (ex - ax0) / len;
  const uy = (ey - ay0) / len;
  if (!far) {
    ctx.strokeStyle = 'rgba(74,54,32,0.6)';
    ctx.lineWidth = 0.016;
    ctx.beginPath();
    for (let s = 0.13; s < len - 0.03; s += 0.1) {
      const cxp = ax0 + ux * s;
      const cyp = ay0 + uy * s;
      ctx.moveTo(cxp - uy * 0.05, cyp + ux * 0.05); ctx.lineTo(cxp + uy * 0.05, cyp - ux * 0.05);
    }
    ctx.stroke();
    ctx.fillStyle = '#4d3723';
    ctx.beginPath();
    for (let s = 0.1; s < len; s += 0.2) {
      const cxp = ax0 + ux * s;
      const cyp = ay0 + uy * s;
      ctx.moveTo(cxp + px * 0.07 + 0.022, cyp + py * 0.07);
      ctx.arc(cxp + px * 0.07, cyp + py * 0.07, 0.022, 0, TAU);
      ctx.moveTo(cxp - px * 0.07 + 0.022, cyp - py * 0.07);
      ctx.arc(cxp - px * 0.07, cyp - py * 0.07, 0.022, 0, TAU);
    }
    ctx.fill();
  } else {
    ctx.fillStyle = '#4d3723';
    ctx.beginPath();
    ctx.arc(ax0 + (ex - ax0) * 0.5 + px * 0.06, ay0 + (ey - ay0) * 0.5 + py * 0.06, 0.03, 0, TAU);
    ctx.arc(ax0 + (ex - ax0) * 0.86 - px * 0.06, ay0 + (ey - ay0) * 0.86 - py * 0.06, 0.03, 0, TAU);
    ctx.fill();
  }
  // 크레인(부두 중간)
  {
    const cx0 = ax0 + (ex - ax0) * 0.5 - px * 0.03;
    const cy0 = ay0 + (ey - ay0) * 0.5 - py * 0.03;
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#4e3722';
    ctx.lineWidth = far ? 0.05 : 0.038;
    ctx.beginPath(); ctx.moveTo(cx0, cy0); ctx.lineTo(cx0, cy0 - 0.44); ctx.stroke();
    const jx = cx0 + px * 0.24 + dx * 0.04;
    const jy = cy0 - 0.36 - py * 0.24 + dy * 0.04 - 0.06;
    ctx.lineWidth = far ? 0.042 : 0.032;
    ctx.beginPath(); ctx.moveTo(cx0, cy0 - 0.42); ctx.lineTo(jx, jy); ctx.stroke();
    if (!far) {
      ctx.lineWidth = 0.02;
      ctx.beginPath(); ctx.moveTo(cx0, cy0 - 0.32); ctx.lineTo(cx0 + (jx - cx0) * 0.5, cy0 + (jy - cy0) * 0.5 - 0.02); ctx.stroke();
      const sw = animate ? Math.sin(animT * 0.9 + vis.seed) * 0.025 : 0;
      const hx = jx + sw;
      ctx.strokeStyle = 'rgba(36,28,20,0.88)';
      ctx.lineWidth = 0.018;
      ctx.beginPath(); ctx.moveTo(hx, jy); ctx.lineTo(hx, jy + 0.18); ctx.stroke();
      ctx.fillStyle = '#8a6a42';
      pathRect(ctx, hx - 0.045, jy + 0.18, 0.09, 0.075); ctx.fill();
      ctx.fillStyle = '#6a4f30';
      pathRect(ctx, hx - 0.045, jy + 0.18, 0.09, 0.022); ctx.fill();
    }
  }
  // 등대(부두 끝 옆)
  {
    const lx = ex - px * 0.26;
    const ly = ey - py * 0.26;
    if (!far) {
      ctx.fillStyle = 'rgba(5,15,21,0.35)';
      ctx.beginPath(); ctx.ellipse(lx + 0.02, ly + 0.05, 0.14, 0.06, 0, 0, TAU); ctx.fill();
      ctx.fillStyle = '#74746e';
      ctx.beginPath(); ctx.ellipse(lx, ly + 0.03, 0.12, 0.055, 0, 0, TAU); ctx.fill();
      const topY = ly + 0.02 - 0.44;
      ctx.fillStyle = '#ece4d2';
      pathQuad(ctx, lx - 0.075, ly + 0.02, lx + 0.075, ly + 0.02, lx + 0.045, topY, lx - 0.045, topY); ctx.fill();
      ctx.fillStyle = 'rgba(40,44,50,0.22)';
      pathQuad(ctx, lx + 0.02, ly + 0.02, lx + 0.075, ly + 0.02, lx + 0.045, topY, lx + 0.02, topY); ctx.fill();
      ctx.fillStyle = colCss.main;
      pathQuad(ctx, lx - 0.062, ly - 0.14, lx + 0.062, ly - 0.14, lx + 0.056, ly - 0.21, lx - 0.056, ly - 0.21); ctx.fill();
      ctx.fillStyle = '#2f3a42';
      pathRect(ctx, lx - 0.06, topY - 0.085, 0.12, 0.09); ctx.fill();
      const glow = animate ? 0.75 + 0.25 * Math.sin(animT * 2.4 + vis.seed) : 0.85;
      ctx.fillStyle = `rgba(255,217,138,${glow.toFixed(3)})`;
      pathRect(ctx, lx - 0.034, topY - 0.07, 0.068, 0.055); ctx.fill();
      ctx.fillStyle = colCss.main;
      pathTri(ctx, lx - 0.075, topY - 0.09, lx + 0.075, topY - 0.09, lx, topY - 0.185); ctx.fill();
      if (animate) {
        ctx.fillStyle = 'rgba(255,224,150,0.16)';
        ctx.beginPath(); ctx.arc(lx, topY - 0.045, 0.14, 0, TAU); ctx.fill();
      }
    } else {
      const topY = ly - 0.1 - 0.34;
      ctx.fillStyle = '#ece4d2';
      pathQuad(ctx, lx - 0.06, ly, lx + 0.06, ly, lx + 0.035, topY, lx - 0.035, topY); ctx.fill();
      ctx.fillStyle = '#ffe08f';
      pathRect(ctx, lx - 0.032, topY - 0.055, 0.064, 0.06); ctx.fill();
      ctx.fillStyle = colCss.main;
      pathTri(ctx, lx - 0.07, topY - 0.055, lx + 0.07, topY - 0.055, lx, topY - 0.16); ctx.fill();
    }
  }
  // 작은 배(부두 끝 바다 쪽)
  {
    const bx = ex + px * 0.30;
    const by = ey + py * 0.30;
    const bob = animate ? Math.sin(animT * 1.3 + vis.seed) * 0.018 : 0;
    ctx.save();
    ctx.translate(bx, by + bob);
    ctx.rotate(ang + 0.35 + (animate ? Math.sin(animT * 1.05 + vis.seed * 0.7) * 0.05 : 0));
    const s = far ? 0.72 : 0.9;
    ctx.scale(s, s);
    ctx.fillStyle = vis.era === 6 ? '#e2e6e4' : '#6b4a2e';
    ctx.beginPath();
    ctx.moveTo(-0.26, 0);
    ctx.quadraticCurveTo(-0.1, 0.13, 0.2, 0.07);
    ctx.quadraticCurveTo(0.29, 0.02, 0.29, 0);
    ctx.quadraticCurveTo(0.29, -0.02, 0.2, -0.07);
    ctx.quadraticCurveTo(-0.1, -0.13, -0.26, 0);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = vis.era >= 5 ? '#5a6068' : '#a88155';
    ctx.fillRect(-0.18, -0.04, 0.36, 0.075);
    if (vis.era >= 1 && vis.era <= 4) {
      const mastH = vis.era >= 3 ? 0.52 : 0.42;
      ctx.strokeStyle = '#3c2c1e';
      ctx.lineWidth = 0.032;
      ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(-0.02, -0.02); ctx.lineTo(-0.02, -mastH); ctx.stroke();
      ctx.fillStyle = '#efe6d0';
      pathTri(ctx, -0.016, -mastH + 0.03, 0.19, -mastH * 0.4, -0.016, -mastH * 0.26); ctx.fill();
      ctx.fillStyle = colCss.main;
      ctx.fillRect(-0.016, -mastH * 0.56, 0.13, 0.065);
    }
    ctx.restore();
  }
  // 창고/부두 건물 본체
  const spec = vis.spec;
  if (spec) {
    const totalH = spec.topExt + 0.1;
    if (prog < 1) {
      const rev = clamp(0.15 + prog * 1.03, 0.15, 1.0);
      const cutY = 0.28 - totalH * rev;
      ctx.save();
      ctx.beginPath(); ctx.rect(-0.95, cutY, 1.9, 0.6 - cutY + 1.2); ctx.clip();
      drawSpecSafe(ctx, spec, animT, animate, far);
      ctx.restore();
    } else if (damaged) {
      ctx.save();
      ctx.rotate(((vis.seed % 100) / 100 - 0.5) * 0.08);
      drawSpecSafe(ctx, spec, animT, animate, far);
      ctx.restore();
    } else {
      drawSpecSafe(ctx, spec, animT, animate, far);
      drawFlag(ctx, spec.x + spec.w * 0.34, spec.y + 0.02, 0.36, 0.09, colCss.main, colCss.bright, animT, animate, vis.seed % 9);
    }
  }
}

/* ---- 실제 건물: 건설 현장/비계/크레인/피해/폐허 ---- */

function drawScaffold(ctx, x, w, h, far, animT, animate) {
  const baseY = 0.12;
  ctx.lineCap = 'round';
  if (far) {
    ctx.strokeStyle = 'rgba(38,26,14,0.82)';
    ctx.lineWidth = 0.045;
    ctx.beginPath();
    ctx.moveTo(x - w, baseY); ctx.lineTo(x - w, baseY - h);
    ctx.moveTo(x + w, baseY); ctx.lineTo(x + w, baseY - h);
    ctx.moveTo(x - w, baseY - h * 0.55); ctx.lineTo(x + w, baseY - h * 0.55);
    ctx.stroke();
    return;
  }
  // 뒤쪽 비계(가는 선)
  ctx.strokeStyle = 'rgba(74,54,30,0.7)';
  ctx.lineWidth = 0.024;
  ctx.beginPath();
  ctx.moveTo(x - w * 0.86, baseY - 0.02); ctx.lineTo(x - w * 0.86, baseY - h * 0.94);
  ctx.moveTo(x + w * 0.86, baseY - 0.02); ctx.lineTo(x + w * 0.86, baseY - h * 0.94);
  ctx.moveTo(x - w * 0.86, baseY - h * 0.6); ctx.lineTo(x + w * 0.86, baseY - h * 0.6);
  ctx.stroke();
  // 앞쪽 기둥
  ctx.strokeStyle = '#3f2b16';
  ctx.lineWidth = 0.058;
  ctx.beginPath();
  ctx.moveTo(x - w, baseY); ctx.lineTo(x - w, baseY - h);
  ctx.moveTo(x + w, baseY); ctx.lineTo(x + w, baseY - h);
  ctx.stroke();
  ctx.strokeStyle = '#b58e5c';
  ctx.lineWidth = 0.034;
  ctx.beginPath();
  ctx.moveTo(x - w, baseY); ctx.lineTo(x - w, baseY - h);
  ctx.moveTo(x + w, baseY); ctx.lineTo(x + w, baseY - h);
  ctx.stroke();
  // 가로 판자
  const lv = h > 0.42 ? [0.3, 0.62, 0.92] : [0.45, 0.92];
  for (let pass = 0; pass < 2; pass++) {
    ctx.strokeStyle = pass === 0 ? 'rgba(48,32,16,0.88)' : '#d2a86c';
    ctx.lineWidth = pass === 0 ? 0.062 : 0.03;
    ctx.beginPath();
    for (let i = 0; i < lv.length; i++) {
      const yy = baseY - h * lv[i] - (pass === 0 ? 0 : 0.012);
      ctx.moveTo(x - w - 0.035, yy); ctx.lineTo(x + w + 0.035, yy);
    }
    ctx.stroke();
  }
  // 대각 가새
  ctx.strokeStyle = 'rgba(60,42,22,0.75)';
  ctx.lineWidth = 0.024;
  ctx.beginPath();
  ctx.moveTo(x - w, baseY - h * 0.06); ctx.lineTo(x + w, baseY - h * (lv.length > 2 ? 0.6 : 0.88));
  ctx.moveTo(x + w, baseY - h * 0.06); ctx.lineTo(x - w, baseY - h * (lv.length > 2 ? 0.6 : 0.88));
  ctx.stroke();
}

function drawConstructionOverlay(ctx, vis, p, animT, animate, far) {
  const spec = vis.spec;
  const colCss = vis.colCss;
  const cx = spec ? spec.x : 0;
  const cy = spec ? spec.y : 0;
  let w;
  let d;
  let topH;
  if (vis.mode === 'aqueduct') { w = 0.62; d = 0.15; topH = 0.42; }
  else if (vis.mode === 'walls') { w = vis.wallHalf || 0.6; d = 0.14; topH = spec ? spec.topExt * 0.8 : 0.4; }
  else { w = spec ? spec.w * 0.5 + 0.06 : 0.3; d = spec ? spec.d * 0.5 + 0.04 : 0.24; topH = spec ? spec.topExt : 0.55; }
  const fw = w * 2 + 0.14;
  const fd = d * 2 + 0.1;
  const gy = cy + d + 0.02;
  // 기초 터 파기(흙 + 기초 테두리)
  if (vis.mode !== 'walls' && vis.mode !== 'aqueduct') {
    ctx.fillStyle = 'rgba(142,112,74,0.55)';
    ctx.beginPath(); ctx.ellipse(cx, gy + 0.02, fw * 0.62, fd * 0.62, 0, 0, TAU); ctx.fill();
    ctx.strokeStyle = 'rgba(72,54,36,0.62)';
    ctx.lineWidth = far ? 0.045 : 0.028;
    ctx.strokeRect(cx - fw * 0.5, cy - d * 0.5, fw, fd);
  }
  // 기초 석렬(앞줄)
  ctx.fillStyle = '#9c8f7c';
  ctx.fillRect(cx - fw * 0.5, gy - 0.045, fw, 0.09);
  ctx.fillStyle = '#6d6255';
  ctx.fillRect(cx - fw * 0.5, gy + 0.012, fw, 0.03);
  if (!far) {
    ctx.strokeStyle = 'rgba(40,32,24,0.45)';
    ctx.lineWidth = 0.014;
    ctx.beginPath();
    for (let xx = cx - fw * 0.5 + 0.1; xx < cx + fw * 0.5; xx += 0.11) { ctx.moveTo(xx, gy - 0.045); ctx.lineTo(xx, gy + 0.04); }
    ctx.stroke();
  }
  // 비계(진행률에 따라 높아짐)
  const sh = clamp(topH * (0.34 + 0.68 * p), 0.24, topH + 0.06);
  if (vis.mode !== 'aqueduct' && vis.mode !== 'walls') {
    drawScaffold(ctx, cx, w + 0.05, sh + 0.08, far, animT, animate);
  } else {
    for (let k = 0; k < 3; k++) {
      const px = cx - w + (2 * w) * (k / 2);
      drawScaffold(ctx, px, 0.05, Math.min(sh, 0.34), far, animT, animate);
    }
  }
  // 자재 더미(왼쪽 앞): 목재·석재
  {
    const mx = cx - w - 0.15;
    const my = gy + 0.055;
    ctx.fillStyle = '#8a673f';
    ctx.fillRect(mx - 0.1, my - 0.05, 0.2, 0.055);
    ctx.fillRect(mx - 0.07, my - 0.1, 0.19, 0.05);
    if (!far) {
      ctx.fillStyle = '#b98f5c';
      ctx.fillRect(mx - 0.1, my - 0.05, 0.2, 0.02);
      ctx.fillRect(mx - 0.07, my - 0.1, 0.19, 0.018);
      ctx.fillStyle = '#a39a8c';
      ctx.fillRect(mx + 0.1, my - 0.04, 0.09, 0.06);
      ctx.fillRect(mx + 0.13, my - 0.075, 0.075, 0.05);
    }
  }
  // 목재 크레인/권양기(진행률 < 0.9)
  if (p < 0.9) {
    const rx = cx + w + 0.13;
    const ry = gy - 0.02;
    const ch = clamp(sh * 0.95 + 0.12, 0.28, 0.95);
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#3f2b16';
    ctx.lineWidth = far ? 0.06 : 0.05;
    ctx.beginPath(); ctx.moveTo(rx, ry); ctx.lineTo(rx, ry - ch); ctx.stroke();
    ctx.strokeStyle = '#b58e5c';
    ctx.lineWidth = far ? 0.034 : 0.026;
    ctx.beginPath(); ctx.moveTo(rx, ry); ctx.lineTo(rx, ry - ch); ctx.stroke();
    const tipX = rx - 0.3;
    const tipY = ry - ch - 0.04;
    ctx.strokeStyle = '#3f2b16';
    ctx.lineWidth = far ? 0.05 : 0.04;
    ctx.beginPath(); ctx.moveTo(rx, ry - ch + 0.03); ctx.lineTo(tipX, tipY); ctx.stroke();
    ctx.strokeStyle = '#b58e5c';
    ctx.lineWidth = 0.022;
    ctx.beginPath(); ctx.moveTo(rx, ry - ch + 0.03); ctx.lineTo(tipX, tipY); ctx.stroke();
    if (!far) {
      const sw = animate ? Math.sin(animT * 0.9 + (vis.seed % 7)) * 0.05 : 0.02;
      const hx = rx - 0.27 + sw;
      const hy = ry - ch - 0.02;
      ctx.strokeStyle = 'rgba(34,26,18,0.88)';
      ctx.lineWidth = 0.02;
      ctx.beginPath(); ctx.moveTo(hx, hy); ctx.lineTo(hx, hy + 0.2); ctx.stroke();
      ctx.fillStyle = '#a39a8c';
      pathRect(ctx, hx - 0.055, hy + 0.2, 0.11, 0.08); ctx.fill();
      ctx.fillStyle = '#7d7467';
      pathRect(ctx, hx - 0.055, hy + 0.25, 0.11, 0.03); ctx.fill();
    }
  }
  // 현장 깃발(진영 표시)
  drawFlag(ctx, cx - w + 0.02, cy - d * 0.5 - 0.02, 0.36, 0.085, colCss.main, colCss.bright, animT, animate, (vis.seed % 11));
}

function drawRealWallsConstruction(ctx, vis, p, animT, animate, far) {
  const half = vis.wallHalf || 0.6;
  const spec = vis.spec;
  // 기초 석렬
  ctx.fillStyle = 'rgba(154,130,96,0.88)';
  ctx.fillRect(-half, 0.03, half * 2, 0.09);
  ctx.fillStyle = 'rgba(70,56,40,0.65)';
  ctx.fillRect(-half, 0.11, half * 2, 0.03);
  // 부분 성벽(진행률에 따라 높이 증가)
  const h = 0.05 + 0.24 * clamp(p * 1.2, 0, 1);
  ctx.fillStyle = '#8f7e64';
  ctx.fillRect(-half + 0.04, -h, half * 2 - 0.08, h + 0.1);
  ctx.fillStyle = '#b9a37f';
  ctx.fillRect(-half + 0.08, -h + 0.03, half * 2 - 0.16, h);
  // 구간 비계
  for (let k = 0; k < 3; k++) {
    const px = -half + (2 * half) * (k / 2);
    drawScaffold(ctx, px, 0.05, Math.min(0.32, 0.18 + p * 0.2), far, animT, animate);
  }
  // 부분 타워(진행률에 따라 아래부터)
  if (spec) {
    const totalH = spec.topExt + 0.1;
    const cutY = 0.24 - totalH * clamp(0.22 + p * 0.82, 0.22, 1);
    ctx.save();
    ctx.beginPath();
    ctx.rect(-0.6, cutY, 1.2, 0.5 - cutY + 1.0);
    ctx.clip();
    drawSpecSafe(ctx, spec, animT, animate, far);
    ctx.restore();
  }
}

/** 피해/폐허 건물의 짙은 연기 기둥(5개 puff가 시간에 따라 상승·확산). */
function drawDamageSmoke(ctx, x, y, t, scale, phase, intensity) {
  for (let k = 0; k < 5; k++) {
    const p = (((t * 0.2 + phase + k * 0.2) % 1) + 1) % 1;
    const rise = p * 0.95 * scale;
    const sway = Math.sin(t * 1.1 + phase * 7 + k * 1.3) * 0.07 * scale * (0.3 + p);
    const r = (0.05 + p * 0.13) * scale;
    const env = 0.55 + 0.45 * Math.sin(Math.PI * Math.min(1, p * 1.6 + 0.2));
    const a = 0.52 * (1 - p) * env * (intensity != null ? intensity : 1);
    ctx.fillStyle = `rgba(50,44,40,${a.toFixed(3)})`;
    ctx.beginPath(); ctx.ellipse(x + sway, y - rise, r, r * 0.85, 0, 0, TAU); ctx.fill();
    if (k % 2 === 0) {
      ctx.fillStyle = `rgba(156,148,138,${(a * 0.55).toFixed(3)})`;
      ctx.beginPath(); ctx.ellipse(x + sway - r * 0.24, y - rise - r * 0.18, r * 0.56, r * 0.46, 0, 0, TAU); ctx.fill();
    }
  }
}

function drawDamageFx(ctx, vis, animT, animate, far) {
  const sp = vis.spec;
  const cx = vis.mode === 'aqueduct' || vis.mode === 'walls' ? 0 : (sp ? sp.x : 0);
  const cy = sp ? sp.y : 0;
  if (!far) {
    // 그을음 얼룩(지붕/벽)
    if (sp) {
      ctx.fillStyle = 'rgba(24,18,14,0.36)';
      ctx.beginPath();
      ctx.ellipse(cx + sp.w * 0.12, cy - sp.h * 0.35, sp.w * 0.34, sp.h * 0.4, -0.25, 0, TAU);
      ctx.fill();
      ctx.fillStyle = 'rgba(18,14,12,0.42)';
      ctx.beginPath();
      ctx.ellipse(cx + sp.w * 0.16, cy - sp.h - sp.rh * 0.28, sp.w * 0.24, sp.rh * 0.26, -0.2, 0, TAU);
      ctx.fill();
    }
    const h = sp ? sp.h : 0.3;
    const w = sp ? sp.w : 0.5;
    const seed = vis.seed || 1;
    ctx.lineCap = 'round';
    for (let k = 0; k < 4; k++) {
      const bx = cx + (k - 1.5) * w * 0.24 + (((seed >> k) & 1) ? 0.02 : -0.02);
      const by = cy + (sp ? sp.d * 0.44 : 0.15) - h * (0.04 + 0.1 * (k % 2) * (0.6 + ((seed * (k + 3)) % 7) / 10));
      const hh = Math.min(h * 0.9, 0.32);
      // 어두운 균열 + 밝은 파손면
      ctx.strokeStyle = 'rgba(16,10,8,0.92)';
      ctx.lineWidth = 0.042;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(bx + 0.045, by - hh * 0.32);
      ctx.lineTo(bx - 0.03, by - hh * 0.6);
      ctx.lineTo(bx + 0.04, by - hh);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(248,236,210,0.62)';
      ctx.lineWidth = 0.017;
      ctx.beginPath();
      ctx.moveTo(bx + 0.024, by);
      ctx.lineTo(bx + 0.068, by - hh * 0.32);
      ctx.lineTo(bx - 0.006, by - hh * 0.6);
      ctx.stroke();
    }
    // 무너진 파편
    ctx.fillStyle = 'rgba(44,36,30,0.92)';
    ctx.beginPath();
    ctx.moveTo(cx - w * 0.54, 0.2); ctx.lineTo(cx - w * 0.38, 0.1); ctx.lineTo(cx - w * 0.2, 0.2); ctx.closePath();
    ctx.moveTo(cx + w * 0.16, 0.21); ctx.lineTo(cx + w * 0.32, 0.11); ctx.lineTo(cx + w * 0.52, 0.21); ctx.closePath();
    ctx.fill();
    ctx.fillStyle = 'rgba(186,172,148,0.8)';
    ctx.beginPath(); ctx.arc(cx - w * 0.3, 0.14, 0.03, 0, TAU); ctx.arc(cx + w * 0.38, 0.16, 0.026, 0, TAU); ctx.fill();
  }
  // 연기 기둥(2줄기) + 잔불
  const sy0 = sp ? sp.y - sp.h * 0.62 : -0.16;
  const t = animate ? animT : 0.5;
  const ph = (vis.seed % 11) * 0.09;
  drawDamageSmoke(ctx, cx - 0.1, sy0, t, far ? 1.5 : 1.55, ph, 1);
  drawDamageSmoke(ctx, cx + 0.16, sy0 + 0.06, t, far ? 1.25 : 1.25, ph + 0.37, 0.92);
  if (!far) {
    const fl = animate ? 0.5 + 0.5 * Math.sin(animT * 7 + vis.seed) : 0.6;
    ctx.fillStyle = `rgba(255,122,52,${(0.22 + 0.12 * fl).toFixed(3)})`;
    ctx.beginPath(); ctx.ellipse(cx + 0.06, 0.08, 0.15, 0.075, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = `rgba(255,140,60,${(0.7 + 0.28 * fl).toFixed(3)})`;
    ctx.beginPath(); ctx.ellipse(cx + 0.08, 0.07, 0.042, 0.03, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = `rgba(255,214,112,${(0.6 + 0.35 * fl).toFixed(3)})`;
    ctx.beginPath(); ctx.ellipse(cx + 0.074, 0.062, 0.02, 0.016, 0, 0, TAU); ctx.fill();
    // 타오르는 불티
    for (let k = 0; k < 3; k++) {
      const p = (((animate ? animT * 0.9 : 0.4) + k * 0.33 + (vis.seed % 7) * 0.11) % 1 + 1) % 1;
      ctx.fillStyle = `rgba(255,176,86,${((1 - p) * 0.85).toFixed(3)})`;
      ctx.beginPath(); ctx.arc(cx + 0.06 + Math.sin(p * 6 + k * 2) * 0.09, 0.03 - p * 0.42, 0.018, 0, TAU); ctx.fill();
    }
  }
}

function drawRealRuined(ctx, vis, animT, animate, far) {
  const seed = vis.seed || 1;
  const col = vis.colRgb || { main: { r: 150, g: 140, b: 120 }, bright: { r: 220, g: 210, b: 190 }, dark: { r: 80, g: 72, b: 60 } };
  const era = vis.era;
  const c = detailPalette(era >= 5 ? 'concrete' : (era >= 3 ? 'stone' : (era >= 1 ? 'sandstone' : 'thatch')), col, 0.42);
  const X = vis.mode === 'aqueduct' || vis.mode === 'walls' ? 0 : (vis.spec ? vis.spec.x : 0);
  const Y = vis.spec ? vis.spec.y : 0;
  const halfW = clamp((vis.foot.x1 - vis.foot.x0) * 0.46, 0.3, 0.56);
  // 그을음 자국 + 잿더미/무너진 돌무더기
  ctx.fillStyle = 'rgba(16,12,10,0.26)';
  ctx.beginPath(); ctx.ellipse(X + 0.02, 0.12, halfW * 1.38, 0.17, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = 'rgba(7,10,12,0.3)';
  ctx.beginPath(); ctx.ellipse(X + 0.03, 0.15, halfW * 1.08, 0.115, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = '#7d7469';
  ctx.beginPath(); ctx.ellipse(X, 0.07, halfW * 1.02, 0.135, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = '#4d4640';
  ctx.beginPath(); ctx.ellipse(X - 0.05, 0.02, halfW * 0.74, 0.085, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = '#a39884';
  ctx.beginPath();
  ctx.ellipse(X + 0.13, 0.09, halfW * 0.36, 0.055, 0.2, 0, TAU);
  ctx.ellipse(X - 0.17, 0.11, halfW * 0.28, 0.045, -0.3, 0, TAU);
  ctx.fill();
  // 남은 벽 조각(아래는 원래 벽 색, 위는 그을음) — 3개
  const stub = (sx, w, h, skew) => {
    ctx.fillStyle = c.side;
    pathQuad(ctx, sx + w, 0.06, sx + w + skew, 0.06, sx + w + skew, 0.06 - h, sx + w, 0.06 - h * 0.92);
    ctx.fill();
    ctx.fillStyle = c.wall;
    ctx.beginPath();
    ctx.moveTo(sx - w, 0.08); ctx.lineTo(sx + w, 0.08);
    ctx.lineTo(sx + w, 0.06 - h * 0.68);
    ctx.lineTo(sx + w * 0.45, 0.06 - h * 0.86);
    ctx.lineTo(sx + w * 0.1, 0.06 - h * 0.62);
    ctx.lineTo(sx - w * 0.4, 0.06 - h);
    ctx.lineTo(sx - w, 0.06 - h * 0.55);
    ctx.closePath();
    ctx.fill();
    // 그을음(상단)
    ctx.fillStyle = 'rgba(28,22,18,0.78)';
    ctx.beginPath();
    ctx.moveTo(sx - w, 0.06 - h * 0.5);
    ctx.lineTo(sx - w * 0.4, 0.06 - h);
    ctx.lineTo(sx + w * 0.1, 0.06 - h * 0.62);
    ctx.lineTo(sx + w * 0.45, 0.06 - h * 0.86);
    ctx.lineTo(sx + w, 0.06 - h * 0.68);
    ctx.lineTo(sx + w, 0.06 - h * 0.28);
    ctx.lineTo(sx + w * 0.3, 0.06 - h * 0.44);
    ctx.lineTo(sx - w * 0.2, 0.06 - h * 0.26);
    ctx.closePath();
    ctx.fill();
    // 벽돌 이음선 힌트
    if (!far) {
      ctx.strokeStyle = 'rgba(20,16,12,0.4)';
      ctx.lineWidth = 0.018;
      ctx.beginPath();
      for (let yy = 0; yy < h * 0.5; yy += 0.085) { ctx.moveTo(sx - w * 0.86, 0.05 - yy); ctx.lineTo(sx + w * 0.86, 0.05 - yy); }
      ctx.stroke();
    }
  };
  stub(X - halfW * 0.62, halfW * 0.34, 0.34 + (seed % 5) * 0.025, 0.06);
  stub(X + halfW * 0.56, halfW * 0.3, 0.24 + (seed % 7) * 0.02, -0.05);
  if (!far) stub(X + halfW * 0.04, halfW * 0.2, 0.14, 0.035);
  // 탄 목재 들보
  ctx.strokeStyle = '#2b211c';
  ctx.lineCap = 'round';
  ctx.lineWidth = 0.065;
  ctx.beginPath();
  ctx.moveTo(X - halfW * 0.92, 0.1); ctx.lineTo(X + halfW * 0.4, -0.16 - (seed % 3) * 0.025);
  ctx.moveTo(X + halfW * 0.96, 0.11); ctx.lineTo(X - halfW * 0.16, -0.07);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(126,96,66,0.6)';
  ctx.lineWidth = 0.022;
  ctx.beginPath();
  ctx.moveTo(X - halfW * 0.9, 0.078); ctx.lineTo(X + halfW * 0.38, -0.18 - (seed % 3) * 0.025);
  ctx.stroke();
  // 잔불(주황 글로우 + 심지) + 연기 기둥 2줄기
  const t = animate ? animT : 0.4;
  const fl = animate ? 0.5 + 0.5 * Math.sin(animT * 6.5 + seed) : 0.6;
  const fl2 = animate ? 0.5 + 0.5 * Math.sin(animT * 8.1 + seed * 1.7) : 0.5;
  ctx.fillStyle = `rgba(255,120,50,${(0.2 + 0.12 * fl).toFixed(3)})`;
  ctx.beginPath(); ctx.ellipse(X - halfW * 0.1, 0.04, halfW * 0.38, 0.085, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = `rgba(255,132,56,${(0.65 + 0.33 * fl).toFixed(3)})`;
  ctx.beginPath(); ctx.ellipse(X - halfW * 0.12, 0.03, halfW * 0.13, 0.04, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = `rgba(255,196,96,${(0.55 + 0.4 * fl2).toFixed(3)})`;
  ctx.beginPath(); ctx.ellipse(X - halfW * 0.14, 0.02, halfW * 0.06, 0.022, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = `rgba(255,150,66,${(0.6 + 0.35 * fl2).toFixed(3)})`;
  ctx.beginPath(); ctx.ellipse(X + halfW * 0.34, 0.08, halfW * 0.07, 0.026, 0, 0, TAU); ctx.fill();
  drawDamageSmoke(ctx, X - halfW * 0.24, Y - 0.08, t, far ? 1.5 : 1.8, 0.1 + (seed % 5) * 0.13, 1.05);
  drawDamageSmoke(ctx, X + halfW * 0.3, Y - 0.02, t, far ? 1.25 : 1.45, 0.5 + (seed % 7) * 0.09, 0.9);
}

/* ---- 실제 코호트: 인부/상인 대상/반란 민병대 ---- */

function buildCohortTemplate(c, kind, figN, era, colCss) {
  const rnd = makeHashRng((((c.id | 0) + 1) * 7919 + kind.length * 131 + (c.civId | 0) * 53) | 0);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length) % arr.length];
  const P = DETAIL_PEOPLE_PALETTES;
  const base = {
    h: 0.40, top: '#7a6448', bottom: '#3c3a3a', accent: colCss.bright, skin: pick(P.skin), hair: pick(P.hair),
    hat: 0, prop: 0, dress: 0, cloak: 0, phase: 0, face: 1, mode: 'stand', kind: 'adult',
  };
  const tpl = {
    kind, colCss, figs: [], animals: [], leader: null, cargoCss: '#d9b65a', hasLeader: false,
  };
  if (kind === 'merchant') {
    const cargo = c.cargo || '곡물';
    const cargoCss = CARGO_COLORS[cargo] || '#d9b65a';
    tpl.cargoCss = cargoCss;
    const nAnimal = figN >= 4 ? 2 : 1;
    const camel = era <= 3 || (((c.id | 0) + era) % 3 === 0);
    const animalOff = [[0.10, -0.02], [-0.24, 0.05]];
    for (let i = 0; i < nAnimal; i++) {
      tpl.animals.push({
        x: animalOff[i][0], y: animalOff[i][1], kind: camel ? 'camel' : 'donkey',
        phase: rnd() * 6, cargoCss,
      });
    }
    const nMan = figN >= 5 ? 3 : 2;
    const manOff = [[-0.10, 0.12], [0.26, 0.10], [-0.30, 0.15]];
    const tops = [pick(['#6b4d6e', '#3f5d73', '#7a5a3a', '#5b6b4a']), pick(['#7a5a3a', '#4b6058', '#6e5544'])];
    for (let i = 0; i < nMan; i++) {
      const p = Object.assign({}, base, {
        h: 0.39 + rnd() * 0.03, top: i === 0 ? colCss.dark : tops[(i - 1) % tops.length],
        bottom: pick(['#3b3632', '#40382f', '#333b44']), accent: colCss.bright,
        skin: pick(P.skin), hair: pick(P.hair),
        hat: era >= 5 ? (i === 0 ? 6 : 1) : (era >= 1 && era <= 4 ? (i === 0 ? 1 : 2) : (i === 0 ? 2 : 3)),
        prop: i === 0 ? 7 : (i === 1 ? 5 : 0), phase: rnd() * 6, kind: 'adult', mode: 'stand', face: 1,
      });
      tpl.figs.push({ p, x: manOff[i][0], y: manOff[i][1], role: 'merchant' });
    }
  } else if (kind === 'rebel') {
    const bTops = ['#7a3a2c', '#8a4a2e', '#5f3428', '#6e4030', '#8a5a34', '#733026'];
    const bBott = ['#3a2f2a', '#2f2b2e', '#40332c'];
    const bProps = [10, 11, 10, 12, 11, 10];
    const offs = [[-0.31, 0.05], [0.0, -0.07], [0.24, 0.09], [-0.12, 0.16], [0.12, 0.21], [-0.35, -0.07]];
    for (let i = 0; i < figN; i++) {
      const p = Object.assign({}, base, {
        h: 0.455 + rnd() * 0.04, top: bTops[i % bTops.length], bottom: bBott[i % bBott.length],
        accent: i % 2 ? '#ffb05a' : '#ff7a3c', skin: pick(P.skin), hair: pick(P.hair),
        hat: i % 3 === 0 ? 3 : (i % 3 === 1 ? 2 : 0), prop: bProps[i % bProps.length],
        dress: rnd() < 0.2 ? 1 : 0, cloak: rnd() < 0.3 ? 1 : 0, phase: rnd() * 6, mode: 'stand', face: 1, kind: 'adult',
      });
      tpl.figs.push({ p, x: offs[i % offs.length][0], y: offs[i % offs.length][1], role: 'militia' });
    }
    // 지도자(선두): 조금 크고 붉은 망토 + 큰 붉은 깃발
    const lp = Object.assign({}, base, {
      h: 0.54, top: '#5e1c1a', bottom: '#2c2422', accent: '#ffcf6a', skin: pick(P.skin), hair: pick(P.hair),
      hat: 3, prop: 12, dress: 0, cloak: 1, phase: rnd() * 6, mode: 'stand', face: 1, kind: 'adult',
    });
    tpl.leader = { p: lp, x: 0.19, y: 0.15, role: 'leader' };
    tpl.hasLeader = true;
  } else {
    // builder(인부)
    const tops = ['#8a6f4a', '#7a6448', '#6f5a42', '#94795a', '#806a50', '#75614a'];
    const bott = ['#433c36', '#3c3f46', '#4a4038'];
    const props = [9, 4, 6, 9, 6, 4];
    const wOff = [[-0.20, 0.02], [0.06, 0.10], [-0.02, -0.10], [0.18, 0.0], [-0.14, 0.14], [0.14, 0.16]];
    const mOff = [[-0.20, 0.04], [0.04, -0.04], [-0.04, 0.10], [0.16, 0.06], [0.28, 0.02], [-0.12, -0.10]];
    for (let i = 0; i < figN; i++) {
      const p = Object.assign({}, base, {
        h: 0.40 + rnd() * 0.035, top: tops[i % tops.length], bottom: bott[i % bott.length],
        accent: i === 0 ? colCss.bright : colCss.main, skin: pick(P.skin), hair: pick(P.hair),
        hat: i === 0 ? 3 : (i % 2 ? 2 : 0), prop: props[i % props.length], dress: 0,
        cloak: 0, phase: rnd() * 6, mode: 'stand', face: 1, kind: 'adult',
      });
      tpl.figs.push({
        p, x: wOff[i % wOff.length][0], y: wOff[i % wOff.length][1],
        xm: mOff[i % mOff.length][0], ym: mOff[i % mOff.length][1], role: 'builder',
      });
    }
  }
  return tpl;
}

function cohortLabelParts(c, tpl, far, force) {
  const kind = tpl.kind;
  if (kind === 'rebel') {
    const parts = [{ text: c.label || '반란 민병대', font: `700 10px ${FONT_SANS}`, size: 10, color: '#ffe6d2' }];
    if (c.leaderName) parts.push({ text: `지도자 ${c.leaderName}`, font: `600 9.5px ${FONT_SANS}`, size: 9.5, color: '#ffd08a' });
    return parts;
  }
  if (kind === 'merchant') {
    const parts = [{ text: c.label || '상인 대상', font: `700 10px ${FONT_SANS}`, size: 10, color: '#fff3dc' }];
    if (!far || force) parts.push({ text: `짐 · ${c.cargo || '곡물'}`, font: `600 9.5px ${FONT_SANS}`, size: 9.5, color: '#e9d8b8' });
    return parts;
  }
  const parts = [{ text: c.label || '인부', font: `700 10px ${FONT_SANS}`, size: 10, color: '#fff3dc' }];
  if (!far || force) {
    const st = c.state === 'working' ? '현장 작업 중' : (c.state === 'returning' ? '복귀 중' : '이동 중');
    parts.push({ text: `${c.cargo || '자재'} · ${st}`, font: `600 9.5px ${FONT_SANS}`, size: 9.5, color: '#e9d8b8' });
  }
  return parts;
}

/** 대상(낙타/노새): 몸통 + 다리 걷기 + 짐(카고 색) + 고삐. 로컬 타일 좌표. */
function drawPackAnimal(ctx, x, y, face, kind, walk, moving, cargoCss, colCss, animT, staticMode, far, phase) {
  const camel = kind === 'camel';
  const L = camel ? 0.25 : 0.2;
  const legL = camel ? 0.2 : 0.14;
  const bodyCol = camel ? '#b98a55' : '#8a7a6a';
  const bodyDk = camel ? '#8a6238' : '#655a4e';
  const by = y - legL - (camel ? 0.055 : 0.04);
  ctx.save();
  // 그림자
  ctx.fillStyle = 'rgba(6,10,12,0.28)';
  ctx.beginPath(); ctx.ellipse(x + 0.02, y + 0.02, L * 0.95, 0.045, 0, 0, TAU); ctx.fill();
  // 다리(걷기 스윙)
  const sw = moving && !staticMode ? Math.sin(walk) * 0.05 : 0;
  const sw2 = moving && !staticMode ? Math.sin(walk + Math.PI) * 0.05 : 0;
  ctx.strokeStyle = bodyDk;
  ctx.lineWidth = camel ? 0.05 : 0.04;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x - L * 0.6, by + 0.04); ctx.lineTo(x - L * 0.6 + sw, y);
  ctx.moveTo(x - L * 0.42, by + 0.04); ctx.lineTo(x - L * 0.42 + sw2, y);
  ctx.moveTo(x + L * 0.45, by + 0.04); ctx.lineTo(x + L * 0.45 + sw2, y);
  ctx.moveTo(x + L * 0.62, by + 0.04); ctx.lineTo(x + L * 0.62 + sw, y);
  ctx.stroke();
  // 몸통
  ctx.fillStyle = bodyCol;
  ctx.beginPath(); ctx.ellipse(x, by, L, camel ? 0.095 : 0.078, 0, 0, TAU); ctx.fill();
  if (!far) {
    ctx.fillStyle = bodyDk;
    ctx.beginPath(); ctx.ellipse(x - face * 0.02, by + 0.045, L * 0.9, 0.04, 0, 0, Math.PI); ctx.fill();
  }
  if (camel) {
    ctx.fillStyle = bodyCol;
    ctx.beginPath(); ctx.ellipse(x - face * 0.02, by - 0.095, 0.095, 0.062, 0, Math.PI, TAU); ctx.fill();
  }
  // 목 + 머리
  const nx = x + face * L * 0.86;
  const nyTop = by - (camel ? 0.2 : 0.14);
  ctx.strokeStyle = bodyCol;
  ctx.lineWidth = camel ? 0.075 : 0.062;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(nx - face * 0.03, by - 0.02);
  ctx.quadraticCurveTo(nx + face * 0.03, by - (camel ? 0.12 : 0.08), nx + face * (camel ? 0.08 : 0.06), nyTop);
  ctx.stroke();
  ctx.fillStyle = bodyCol;
  ctx.beginPath();
  ctx.ellipse(nx + face * (camel ? 0.11 : 0.09), nyTop - 0.005, camel ? 0.072 : 0.062, 0.045, face * 0.2, 0, TAU);
  ctx.fill();
  if (!far) {
    ctx.strokeStyle = bodyDk;
    ctx.lineWidth = 0.02;
    ctx.beginPath(); ctx.moveTo(nx + face * 0.07, nyTop - 0.04); ctx.lineTo(nx + face * 0.05, nyTop - 0.085); ctx.stroke();
    ctx.fillStyle = '#221a14';
    ctx.beginPath(); ctx.arc(nx + face * 0.13, nyTop - 0.015, 0.013, 0, TAU); ctx.fill();
  }
  // 꼬리
  ctx.strokeStyle = bodyDk;
  ctx.lineWidth = 0.026;
  ctx.beginPath();
  ctx.moveTo(x - face * L * 0.95, by - 0.02);
  ctx.quadraticCurveTo(x - face * (L + 0.05), by + 0.02, x - face * (L + 0.03), by + 0.1);
  ctx.stroke();
  // 짐(카고 색): 안장천 + 자루 + 문명색 끈
  const px = x - face * 0.02;
  ctx.fillStyle = colCss.dark;
  ctx.beginPath(); ctx.ellipse(px, by - 0.02, L * 0.56, 0.095, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = cargoCss;
  ctx.beginPath();
  ctx.ellipse(px - face * 0.03, by - 0.065, 0.082, 0.075, 0, 0, TAU);
  ctx.ellipse(px + face * 0.11, by - 0.055, 0.062, 0.06, 0, 0, TAU);
  ctx.fill();
  if (!far) {
    ctx.strokeStyle = colCss.bright;
    ctx.lineWidth = 0.022;
    ctx.beginPath(); ctx.moveTo(px - L * 0.5, by - 0.02); ctx.lineTo(px - L * 0.5, by + 0.07); ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.28)';
    ctx.beginPath(); ctx.ellipse(px - face * 0.05, by - 0.085, 0.036, 0.024, -0.3, 0, TAU); ctx.fill();
    ctx.strokeStyle = 'rgba(60,40,24,0.75)';
    ctx.lineWidth = 0.016;
    ctx.beginPath(); ctx.moveTo(px + face * 0.16, by - 0.03); ctx.quadraticCurveTo(nx + face * 0.04, by - 0.1, nx + face * 0.12, nyTop + 0.03); ctx.stroke();
  }
  ctx.restore();
}

/** 코호트 한 무리 로컬 드로잉. 그림 피규어 수 반환. */
function drawCohortLocal(ctx, tpl, c, o) {
  const working = o.working;
  const moving = o.moving;
  const face = o.face || 1;
  const walk = o.walk || 0;
  const animT = o.animT;
  const animate = o.animate;
  const far = o.far;
  const kind = tpl.kind;
  let used = 0;
  // 작업 중 인부는 현장(건물 중심) 앞쪽으로 내려와 작업한다(건물·비계에 가리지 않게).
  const siteShift = kind === 'builder' && working;
  ctx.save();
  if (siteShift) ctx.translate(-0.12, 0.34);
  // 선택/호버 지면 링
  if (o.selected || o.hovered) {
    const rx = kind === 'merchant' ? 0.46 : 0.36;
    const pulse = animate ? 0.5 + 0.5 * Math.sin(animT * 4 + (c.id || 0)) : 0.6;
    ctx.save();
    ctx.strokeStyle = o.selected ? 'rgba(255,238,190,0.95)' : 'rgba(255,246,220,0.55)';
    ctx.lineWidth = o.selected ? 0.06 : 0.042;
    ctx.beginPath();
    ctx.ellipse(0, 0.06, rx * (o.selected ? 1 + pulse * 0.05 : 1), rx * 0.42, 0, 0, TAU);
    ctx.stroke();
    ctx.restore();
  }
  const figs = tpl.figs;
  const items = [];
  if (kind === 'merchant') {
    for (let i = 0; i < tpl.animals.length; i++) {
      const a = tpl.animals[i];
      const ax = a.x * face + face * 0.06;
      const ay = a.y + (i === 1 ? 0.04 : 0);
      items.push({
        z: ay - 0.4,
        draw: () => drawPackAnimal(ctx, ax, ay, face, a.kind, walk + a.phase, moving, a.cargoCss, tpl.colCss, animT, !animate, far, a.phase),
      });
    }
    for (let i = 0; i < figs.length; i++) {
      const f = figs[i];
      const fxp = f.x * face + face * 0.04;
      const fyp = f.y + 0.08;
      items.push({
        z: fyp,
        draw: () => {
          f.p.mode = working ? 'work' : 'stand';
          drawDetailFigure(ctx, f.p, fxp, fyp, face, moving, walk + i * 1.6, animT, !animate, 1, true, far);
        },
      });
    }
  } else {
    for (let i = 0; i < figs.length; i++) {
      const f = figs[i];
      const useMove = moving || working;
      const fx = (kind === 'builder' && useMove && f.xm != null ? f.xm : f.x) * face;
      const fy = kind === 'builder' && useMove && f.ym != null ? f.ym : f.y;
      items.push({
        z: fy,
        draw: () => {
          f.p.mode = working ? 'work' : 'stand';
          drawDetailFigure(ctx, f.p, fx, fy, face, moving, walk + i * 1.7, animT, !animate, 1, true, far);
          if (working && animate && !far && i % 2 === 0) {
            // 작업 중 작은 불티/먼지
            const tw = 0.5 + 0.5 * Math.sin(animT * 7.5 + i * 2.1 + (c.id || 0));
            ctx.fillStyle = `rgba(255,214,140,${(0.35 + 0.45 * tw).toFixed(3)})`;
            ctx.beginPath(); ctx.arc(fx + face * 0.05, fy - (kind === 'rebel' ? 0.42 : 0.24), 0.022, 0, TAU); ctx.fill();
          }
        },
      });
    }
    if (tpl.hasLeader) {
      const l = tpl.leader;
      const lx = l.x * face;
      const ly = l.y;
      items.push({
        z: ly + 0.02,
        draw: () => {
          l.p.mode = working ? 'work' : 'stand';
          drawDetailFigure(ctx, l.p, lx, ly, face, moving, walk + 3.3, animT, !animate, 1, true, far);
        },
      });
    }
  }
  // 작업 중 자재 더미(인부 현장) — 피규어 뒤
  if (kind === 'builder' && working) {
    const bx = -face * 0.34;
    ctx.fillStyle = 'rgba(6,10,12,0.25)';
    ctx.beginPath(); ctx.ellipse(bx, 0.1, 0.15, 0.06, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = '#8a673f';
    pathRect(ctx, bx - 0.1, 0.02, 0.16, 0.075); ctx.fill();
    pathRect(ctx, bx - 0.06, -0.035, 0.14, 0.06); ctx.fill();
    ctx.fillStyle = '#b98f5c';
    pathRect(ctx, bx - 0.1, 0.02, 0.16, 0.022); ctx.fill();
    ctx.fillStyle = '#a39a8c';
    pathRect(ctx, bx + 0.08, 0.035, 0.085, 0.06); ctx.fill();
  }
  // 행군 먼지(반란/상인 이동)
  if (moving && animate && !far && (kind === 'rebel' || kind === 'merchant')) {
    for (let k = 0; k < 2; k++) {
      const p = ((animT * 1.5 + k * 0.37 + (c.id || 0) * 0.11) % 1 + 1) % 1;
      const dx = -face * (0.24 + p * 0.34);
      const dy = 0.09 - p * 0.05;
      ctx.fillStyle = `rgba(214,196,160,${((1 - p) * 0.26).toFixed(3)})`;
      ctx.beginPath(); ctx.ellipse(dx, dy, 0.06 + p * 0.075, 0.035 + p * 0.04, 0, 0, TAU); ctx.fill();
    }
  }
  items.sort((a, b) => a.z - b.z);
  for (let i = 0; i < items.length; i++) {
    if (used >= o.figBudget) break;
    items[i].draw();
    used++;
  }
  ctx.restore();
  return used;
}

/* ---- 실제 군단/전투: 병사 무리·기수 지도자·공성 병기·개요 마커 ---- */

function buildArmyTemplate(a, era, figN, colCss, colId) {
  const rnd = makeHashRng((((a.id | 0) + 3) * 6151 + colId * 97 + era * 31) | 0);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length) % arr.length];
  const P = DETAIL_PEOPLE_PALETTES;
  const tpl = { kind: 'army', colCss, figs: [], leader: null, figN };
  const steelTops = ['#5c646c', '#6b5a4a', colCss.dark, '#4d5b68', '#6e6252'];
  const offs = [];
  const perRow = Math.ceil(figN / 2);
  for (let r = 0; r < 2; r++) {
    const nRow = r === 0 ? perRow : figN - perRow;
    for (let k = 0; k < nRow; k++) {
      const fx = (k - (nRow - 1) / 2) * 0.19 + (r === 0 ? 0.02 : -0.02);
      const fy = r === 0 ? -0.08 : 0.1;
      offs.push([fx, fy]);
    }
  }
  for (let i = 0; i < figN; i++) {
    const standard = i === 0;
    const p = Object.assign({}, {
      h: standard ? 0.46 : 0.425 + rnd() * 0.03,
      top: standard ? colCss.main : steelTops[i % steelTops.length],
      bottom: pick(['#38342f', '#333a42', '#40372f']),
      accent: i % 2 ? colCss.bright : colCss.main,
      skin: pick(P.skin), hair: pick(P.hair),
      hat: era <= 2 ? (i % 2 ? 3 : 2) : 4,
      prop: standard ? 3 : (i % 4 === 3 ? 2 : 13),
      dress: 0, cloak: i === 1 && era >= 1 ? 1 : 0, phase: rnd() * 6, mode: 'stand', face: 1, kind: 'adult',
    });
    tpl.figs.push({ p, x: offs[i][0], y: offs[i][1], standard });
  }
  // 기수 지도자(말 위): 문명색 갑옷/망토 + 깃발
  const lp = Object.assign({}, {
    h: 0.5, top: colCss.dark, bottom: '#2f2a26', accent: colCss.bright,
    skin: pick(P.skin), hair: pick(P.hair), hat: 4, prop: 3, dress: 0, cloak: 1,
    phase: rnd() * 6, mode: 'stand', face: 1, kind: 'adult',
  });
  tpl.leader = { p: lp, x: -0.34, y: 0.04 };
  return tpl;
}

function drawWarHorse(ctx, x, y, face, colCss, walk, moving, animT, animate, far) {
  ctx.save();
  ctx.fillStyle = 'rgba(6,10,12,0.3)';
  ctx.beginPath(); ctx.ellipse(x + 0.02, y + 0.03, 0.3, 0.075, 0, 0, TAU); ctx.fill();
  const sw = moving && animate ? Math.sin(walk * 1.1) * 0.07 : 0;
  ctx.strokeStyle = '#4a3524';
  ctx.lineWidth = far ? 0.06 : 0.052;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x - 0.19, y - 0.2); ctx.lineTo(x - 0.2 + sw, y);
  ctx.moveTo(x - 0.11, y - 0.2); ctx.lineTo(x - 0.1 - sw, y);
  ctx.moveTo(x + 0.14, y - 0.2); ctx.lineTo(x + 0.15 - sw, y);
  ctx.moveTo(x + 0.22, y - 0.2); ctx.lineTo(x + 0.23 + sw, y);
  ctx.stroke();
  ctx.fillStyle = '#6d4c32';
  ctx.beginPath(); ctx.ellipse(x, y - 0.27, 0.25, 0.115, 0, 0, TAU); ctx.fill();
  if (!far) {
    ctx.fillStyle = 'rgba(34,24,16,0.35)';
    ctx.beginPath(); ctx.ellipse(x - face * 0.02, y - 0.225, 0.22, 0.055, 0, 0, Math.PI); ctx.fill();
  }
  const nx = x + face * 0.21;
  const ny = y - 0.42;
  ctx.strokeStyle = '#6d4c32';
  ctx.lineWidth = 0.115;
  ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(nx - face * 0.03, y - 0.3); ctx.lineTo(nx + face * 0.05, ny + 0.035); ctx.stroke();
  ctx.fillStyle = '#6d4c32';
  ctx.beginPath(); ctx.ellipse(nx + face * 0.1, ny + 0.04, 0.085, 0.055, face * 0.28, 0, TAU); ctx.fill();
  if (!far) {
    ctx.strokeStyle = '#3a2a1c';
    ctx.lineWidth = 0.024;
    ctx.beginPath();
    ctx.moveTo(nx + face * 0.02, ny - 0.01); ctx.lineTo(nx - face * 0.005, ny - 0.075);
    ctx.moveTo(nx + face * 0.07, ny - 0.015); ctx.lineTo(nx + face * 0.07, ny - 0.07);
    ctx.stroke();
  }
  ctx.strokeStyle = '#3a2a1c';
  ctx.lineWidth = 0.045;
  ctx.beginPath();
  ctx.moveTo(x - face * 0.24, y - 0.33);
  ctx.quadraticCurveTo(x - face * 0.36, y - 0.26 + (animate ? Math.sin(animT * 2.2) * 0.03 : 0), x - face * 0.34, y - 0.12);
  ctx.stroke();
  // 마갑(문명색 안장천/가슴띠)
  ctx.fillStyle = colCss.main;
  ctx.beginPath(); ctx.ellipse(x - face * 0.01, y - 0.265, 0.205, 0.1, 0, 0, TAU); ctx.fill();
  if (!far) {
    ctx.fillStyle = colCss.dark;
    ctx.beginPath(); ctx.ellipse(x - face * 0.02, y - 0.235, 0.195, 0.06, 0, 0, Math.PI); ctx.fill();
    ctx.strokeStyle = colCss.bright;
    ctx.lineWidth = 0.022;
    ctx.beginPath(); ctx.moveTo(x - face * 0.18, y - 0.215); ctx.lineTo(x - face * 0.17, y - 0.1); ctx.stroke();
    ctx.fillStyle = '#e6c98a';
    ctx.beginPath(); ctx.arc(nx + face * 0.05, y - 0.34, 0.032, 0, TAU); ctx.fill();
  }
  ctx.restore();
}

function drawSiegeEngine(ctx, x, y, face, animT, animate, far, colCss) {
  ctx.save();
  ctx.fillStyle = 'rgba(6,10,12,0.28)';
  ctx.beginPath(); ctx.ellipse(x + 0.02, y + 0.02, 0.25, 0.065, 0, 0, TAU); ctx.fill();
  // 바퀴
  ctx.fillStyle = '#3a2a1c';
  ctx.beginPath(); ctx.arc(x - 0.1, y - 0.055, 0.062, 0, TAU); ctx.fill();
  ctx.beginPath(); ctx.arc(x + 0.1, y - 0.055, 0.062, 0, TAU); ctx.fill();
  if (!far) {
    ctx.fillStyle = '#9a7a4f';
    ctx.beginPath(); ctx.arc(x - 0.1, y - 0.055, 0.028, 0, TAU); ctx.fill();
    ctx.beginPath(); ctx.arc(x + 0.1, y - 0.055, 0.028, 0, TAU); ctx.fill();
  }
  // 삼각 받침
  ctx.strokeStyle = '#3d2b18';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = far ? 0.05 : 0.042;
  ctx.beginPath();
  ctx.moveTo(x - 0.17, y - 0.07); ctx.lineTo(x + 0.02, y - 0.33); ctx.lineTo(x + 0.17, y - 0.07);
  ctx.moveTo(x - 0.17, y - 0.07); ctx.lineTo(x + 0.17, y - 0.07);
  ctx.stroke();
  ctx.strokeStyle = '#b08a57';
  ctx.lineWidth = far ? 0.028 : 0.022;
  ctx.beginPath();
  ctx.moveTo(x - 0.17, y - 0.07); ctx.lineTo(x + 0.02, y - 0.33); ctx.lineTo(x + 0.17, y - 0.07);
  ctx.stroke();
  // 투척팔(스윙) + 돌 + 밧줄
  const swing = animate ? Math.sin(animT * 2.3 + x * 7) * 0.38 : -0.25;
  ctx.save();
  ctx.translate(x - 0.02 * face, y - 0.3);
  const baseA = face > 0 ? -2.35 : -0.79;
  ctx.rotate(baseA + swing * 0.6 * face);
  ctx.strokeStyle = '#3d2b18';
  ctx.lineWidth = 0.052;
  ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0.36, 0); ctx.stroke();
  ctx.strokeStyle = '#c19860';
  ctx.lineWidth = 0.028;
  ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0.36, 0); ctx.stroke();
  ctx.fillStyle = '#5a524a';
  ctx.beginPath(); ctx.arc(0.38, 0.045, 0.055, 0, TAU); ctx.fill();
  ctx.restore();
  ctx.strokeStyle = 'rgba(40,30,20,0.8)';
  ctx.lineWidth = 0.016;
  ctx.beginPath(); ctx.moveTo(x + 0.02, y - 0.31); ctx.lineTo(x + 0.1 * face, y - 0.1); ctx.stroke();
  drawFlag(ctx, x - 0.15 * face, y - 0.05, 0.26, 0.062, colCss.main, colCss.bright, animT, animate, 1.7);
  ctx.restore();
}

/** 군단 한 무리 로컬 드로잉: 기수 지도자 + 병사 무리 + 깃발 + 행군 먼지 + 공성 병기. */
function drawArmyClusterLocal(ctx, tpl, a, o) {
  const moving = o.moving;
  const face = o.face || 1;
  const walk = o.walk || 0;
  const animT = o.animT;
  const animate = o.animate;
  const far = o.far;
  const siege = o.siege;
  const working = (a.state || 'marching') === 'sieging';
  // 군단 무리 전체를 살짝 확대해 고배율에서도 위압감·가독성을 준다(라벨/히트 계산은 이 배율 반영)
  ctx.save();
  ctx.scale(1.22, 1.22);
  // 행군 먼지(뒤)
  if (moving && animate) {
    const n = far ? 2 : 3;
    for (let k = 0; k < n; k++) {
      const p = (((animT * 1.25 + k * 0.34 + (a.id || 0) * 0.17) % 1) + 1) % 1;
      const dx = -face * (0.3 + p * 0.5);
      const dy = 0.1 - p * 0.07;
      const rr = 0.075 + p * 0.11;
      ctx.fillStyle = `rgba(212,194,158,${((1 - p) * 0.24).toFixed(3)})`;
      ctx.beginPath(); ctx.ellipse(dx, dy, rr, rr * 0.6, 0, 0, TAU); ctx.fill();
    }
  }
  // 공성 병기 배치(도시 방향의 수직 측면)
  let engine = null;
  if (working && siege) {
    const ex = -siege.vy * 0.68 + siege.vx * 0.18;
    const ey = siege.vx * 0.68 + siege.vy * 0.18 + 0.08;
    engine = { x: ex, y: ey, face: siege.vx >= 0 ? 1 : -1 };
  }
  const leaderX = tpl.leader.x * face + (working ? 0.05 * face : 0);
  const leaderY = tpl.leader.y + 0.02;
  const items = [];
  if (engine) {
    items.push({ z: engine.y - 0.5, draw: () => drawSiegeEngine(ctx, engine.x, engine.y, engine.face, animT, animate, far, tpl.colCss) });
  }
  items.push({
    z: leaderY - 0.02,
    draw: () => {
      const bob = moving && animate ? Math.abs(Math.sin(walk * 0.9)) * 0.016 : 0;
      drawWarHorse(ctx, leaderX, leaderY, face, tpl.colCss, walk, moving, animT, animate, far);
      tpl.leader.p.mode = working ? 'work' : 'stand';
      drawDetailFigure(ctx, tpl.leader.p, leaderX - face * 0.02, leaderY - 0.175 - bob, face, moving, walk + 1.1, animT, !animate, 1, false, far);
    },
  });
  for (let i = 0; i < tpl.figs.length; i++) {
    const f = tpl.figs[i];
    const fx = f.x * face;
    const fy = f.y + (working ? 0.03 : 0);
    items.push({
      z: fy,
      draw: () => {
        f.p.mode = working ? 'work' : 'stand';
        drawDetailFigure(ctx, f.p, fx, fy, face, working ? false : moving, walk + i * 1.4, animT, !animate, 1, !f.standard, far);
      },
    });
  }
  items.sort((p, q) => p.z - q.z);
  for (let i = 0; i < items.length; i++) items[i].draw();
  ctx.restore();
}

/** 전투 지점 효과(로컬 타일): 그을음·연기·불길·충돌 섬광. */
function drawBattleLocal(ctx, bt, atk, def, animT, animate, far, z) {
  const t = animate ? animT : 0.7;
  const seed = ((bt.id | 0) * 13 + (bt.cityId | 0) * 7) | 0;
  ctx.save();
  ctx.fillStyle = 'rgba(24,18,14,0.30)';
  ctx.beginPath(); ctx.ellipse(0.02, 0.1, 0.42, 0.2, 0, 0, TAU); ctx.fill();
  const cols = far ? [[-0.2, 0.0, 0.1]] : [[-0.24, 0.02, 0.11], [0.26, -0.1, 0.9], [0.02, -0.32, 0.45]];
  for (let i = 0; i < cols.length; i++) {
    drawSmokeWisp(ctx, cols[i][0], cols[i][1] - 0.16, t, cols[i][2] + (seed & 7) * 0.05, true, 1.45, 0.95);
  }
  const nf = far ? 1 : 3;
  for (let i = 0; i < nf; i++) {
    const fx = i === 0 ? -0.12 : (i === 1 ? 0.2 : 0.04);
    const fy = i === 0 ? 0.06 : (i === 1 ? 0.0 : 0.12);
    const fl = 0.6 + 0.4 * Math.sin(t * 7.3 + i * 2.1 + seed);
    ctx.fillStyle = `rgba(255,138,58,${(0.45 + 0.35 * fl).toFixed(3)})`;
    ctx.beginPath(); ctx.ellipse(fx, fy, 0.11, 0.06, 0, 0, TAU); ctx.fill();
    if (!far) {
      ctx.fillStyle = `rgba(255,214,120,${(0.5 + 0.4 * fl).toFixed(3)})`;
      ctx.beginPath();
      ctx.moveTo(fx, fy - 0.09 - fl * 0.05);
      ctx.quadraticCurveTo(fx + 0.055, fy - 0.02, fx, fy + 0.02);
      ctx.quadraticCurveTo(fx - 0.055, fy - 0.02, fx, fy - 0.09 - fl * 0.05);
      ctx.fill();
    }
  }
  // 충돌 섬광(별 모양 교차)
  const nf2 = far ? 1 : 2;
  for (let i = 0; i < nf2; i++) {
    const ph = t * 3.1 + i * 1.9 + seed * 0.7;
    const k = Math.max(0, Math.sin(ph));
    if (k < 0.25) continue;
    const a = (k - 0.25) / 0.75;
    const sx = i === 0 ? 0.22 : -0.26;
    const sy = i === 0 ? -0.1 : 0.04;
    ctx.save();
    ctx.translate(sx, sy);
    ctx.globalAlpha = a * 0.9;
    ctx.strokeStyle = '#fff2c4';
    ctx.lineWidth = 0.032;
    ctx.lineCap = 'round';
    const r = 0.1 + 0.08 * a;
    ctx.beginPath();
    ctx.moveTo(-r, 0); ctx.lineTo(r, 0);
    ctx.moveTo(0, -r); ctx.lineTo(0, r);
    ctx.moveTo(-r * 0.6, -r * 0.6); ctx.lineTo(r * 0.6, r * 0.6);
    ctx.moveTo(r * 0.6, -r * 0.6); ctx.lineTo(-r * 0.6, r * 0.6);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,206,120,0.5)';
    ctx.beginPath(); ctx.arc(0, 0, r * 0.5, 0, TAU); ctx.fill();
    ctx.restore();
  }
  // 공격자/수비자 문명색 깃발 두 자루(작게)
  if (!far) {
    drawFlag(ctx, -0.34, 0.08, 0.24, 0.058, rgba(atk.main, 1), rgba(atk.bright, 1), animT, animate, 0.7);
    drawFlag(ctx, 0.36, 0.1, 0.24, 0.058, rgba(def.main, 1), rgba(def.bright, 1), animT, animate, 2.1);
  }
  ctx.restore();
}

/** 개요(저배율) 군단 마커: 문명색 방패/깃발 + 병력 수 필. 모든 줌에서 식별 가능. */
function drawArmyCompactMarker(ctx, anchor, pill, col, colCss, state, animate, animT, selected, hovered, dir) {
  const cx = Math.round(anchor.sx);
  const cy = Math.round(anchor.sy);
  const w = pill.w;
  const h = pill.h;
  const x = Math.round(cx - w * 0.5);
  const y = Math.round(cy - h * 0.5);
  const pulse = animate ? 0.5 + 0.5 * Math.sin(animT * 3.6 + cy * 0.1) : 0.6;
  // 공성 중 실제 도시 위치로 향하는 연결선/꼬리
  if (anchor.oy) {
    const tipY = anchor.ey - 4;
    if (cy + h * 0.5 < tipY - 14) {
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(10,14,18,0.8)';
      ctx.lineWidth = 3.2;
      ctx.beginPath(); ctx.moveTo(cx, cy + h * 0.5); ctx.lineTo(cx, tipY - 4); ctx.stroke();
      ctx.strokeStyle = rgba(col.bright, 0.85);
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(cx, cy + h * 0.5); ctx.lineTo(cx, tipY - 4); ctx.stroke();
      ctx.fillStyle = rgba(col.bright, 0.95);
      ctx.beginPath();
      ctx.moveTo(cx, tipY + 2); ctx.lineTo(cx - 4.2, tipY - 4.5); ctx.lineTo(cx + 4.2, tipY - 4.5);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.fillStyle = 'rgba(10,14,18,0.85)';
      ctx.strokeStyle = rgba(col.bright, 0.75);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(cx - 6, cy + h * 0.5 - 1);
      ctx.lineTo(cx + 6, cy + h * 0.5 - 1);
      ctx.lineTo(cx, anchor.ey - 1);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  }
  if (selected || hovered) {
    roundRectPath(ctx, x - 4, y - 4, w + 8, h + 8, (h + 8) * 0.5);
    ctx.fillStyle = selected ? `rgba(255,236,180,${(0.14 + 0.1 * pulse).toFixed(3)})` : 'rgba(255,244,220,0.10)';
    ctx.fill();
    ctx.strokeStyle = selected ? `rgba(255,236,180,${(0.75 + 0.25 * pulse).toFixed(3)})` : 'rgba(255,244,220,0.5)';
    ctx.lineWidth = selected ? 2 : 1.3;
    ctx.stroke();
  }
  roundRectPath(ctx, x, y, w, h, h * 0.5);
  ctx.fillStyle = state === 'sieging' ? 'rgba(36,13,10,0.92)' : 'rgba(8,13,18,0.90)';
  ctx.fill();
  ctx.strokeStyle = state === 'sieging' ? 'rgba(255,128,92,0.92)' : rgba(col.bright, selected ? 1 : 0.82);
  ctx.lineWidth = selected ? 1.8 : 1.3;
  ctx.stroke();
  // 왼쪽 방패 엠블럼(문명색 방패 + 밝은 테두리 + 작은 문장)
  const ex = x + 10.5;
  const ey = cy - 0.5;
  const sw2 = 5.8;
  const sh2 = 7.2;
  ctx.beginPath();
  ctx.moveTo(ex - sw2 + 2.2, ey - sh2);
  ctx.lineTo(ex + sw2 - 2.2, ey - sh2);
  ctx.quadraticCurveTo(ex + sw2, ey - sh2, ex + sw2, ey - sh2 + 2.2);
  ctx.lineTo(ex + sw2, ey + 0.6);
  ctx.quadraticCurveTo(ex + sw2, ey + sh2 - 1.2, ex, ey + sh2 + 0.8);
  ctx.quadraticCurveTo(ex - sw2, ey + sh2 - 1.2, ex - sw2, ey + 0.6);
  ctx.lineTo(ex - sw2, ey - sh2 + 2.2);
  ctx.quadraticCurveTo(ex - sw2, ey - sh2, ex - sw2 + 2.2, ey - sh2);
  ctx.closePath();
  ctx.fillStyle = rgba(col.main, 0.98);
  ctx.fill();
  ctx.strokeStyle = 'rgba(8,10,12,0.85)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.strokeStyle = rgba(col.bright, 0.95);
  ctx.lineWidth = 0.9;
  ctx.stroke();
  // 문장(작은 마름모)
  ctx.fillStyle = 'rgba(255,246,220,0.94)';
  ctx.beginPath();
  ctx.moveTo(ex, ey - 3.4); ctx.lineTo(ex + 2.4, ey - 0.2); ctx.lineTo(ex, ey + 3.2); ctx.lineTo(ex - 2.4, ey - 0.2);
  ctx.closePath();
  ctx.fill();
  // 병력 수
  ctx.font = pill.lines[0].font;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#fff4dc';
  ctx.fillText(pill.lines[0].text, x + 21, cy + 0.5);
  // 상태 배지(오른쪽): 공성=교차검, 귀환=되돌이 화살
  if (pill.badge) {
    const bx = x + w - 11;
    if (state === 'sieging') {
      ctx.strokeStyle = '#ffd9c2';
      ctx.lineWidth = 1.5;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(bx - 3.4, cy - 3.4); ctx.lineTo(bx + 3.4, cy + 3.4);
      ctx.moveTo(bx + 3.4, cy - 3.4); ctx.lineTo(bx - 3.4, cy + 3.4);
      ctx.stroke();
    } else {
      ctx.strokeStyle = '#d5e0ea';
      ctx.fillStyle = '#d5e0ea';
      ctx.lineWidth = 1.5;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(bx, cy, 3.6, -0.4, Math.PI * 1.35);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(bx - 4.8, cy + 1.0); ctx.lineTo(bx - 1.4, cy + 0.2); ctx.lineTo(bx - 2.6, cy + 4.0); ctx.closePath();
      ctx.fill();
    }
  }
  // 행군 진행 방향 화살표(마커 가장자리 밖)
  if (dir && state === 'marching') {
    const ax = cx + dir.ux * (w * 0.5 + 9);
    const ay = cy + dir.uy * (h * 0.5 + 9);
    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate(Math.atan2(dir.uy, dir.ux));
    ctx.fillStyle = 'rgba(10,14,18,0.92)';
    ctx.strokeStyle = rgba(col.bright, 0.95);
    ctx.lineWidth = 1.4;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(8, 0); ctx.lineTo(-3, -5.6); ctx.lineTo(-0.4, 0); ctx.lineTo(-3, 5.6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
  if (selected) {
    ctx.strokeStyle = `rgba(255,236,180,${(0.55 + 0.35 * pulse).toFixed(3)})`;
    ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.arc(cx, cy, Math.max(w, h) * 0.5 + 6 + pulse * 2, 0, TAU); ctx.stroke();
  }
}

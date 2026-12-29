/**
 * 세계의 흐름 — 「문명의 흐름」 스트림그래프 (Dev-U)
 *
 * sim.history(매 연도 스냅샷)를 문명별 인구 비중의 누적 띠로 그린다.
 * - 쌓는 순서는 문명 id 오름차순으로 고정해 띠가 요동치지 않는다.
 * - 사라진 문명은 띠가 끝나고, 새 문명은 더 높은 id 로 뒤(위)에서 시작한다.
 * - 색상은 sim.civs[id].color.main (사망 문명도 색 유지).
 * 사용: const chart = new FlowChart(canvas, { tooltipEl, emptyEl }); chart.update(sim, selectedCivId);
 */
import { CIV_PALETTE, EVENT_META } from './config.js';
import { formatNumber, escapeHtml, icon } from './ui.js';

const TENSION = 0.86;
const FONT_STACK = '"Noto Sans KR", Pretendard, "Apple SD Gothic Neo", "Malgun Gothic", system-ui, sans-serif';
const MAJOR_IMPORTANCE = 3;

/* ── color helpers ─────────────────────────────────────────────────────── */
function parseHex(hex) {
  if (typeof hex !== 'string') return null;
  let h = hex.trim();
  if (h[0] === '#') h = h.slice(1);
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (h.length !== 6 || /[^0-9a-fA-F]/.test(h)) return null;
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgba(hex, a) {
  const c = parseHex(hex) || [143, 179, 196];
  return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`;
}
function mixHex(a, b, t) {
  const ca = parseHex(a) || [143, 179, 196];
  const cb = parseHex(b) || [8, 19, 27];
  const r = Math.round(ca[0] + (cb[0] - ca[0]) * t);
  const g = Math.round(ca[1] + (cb[1] - ca[1]) * t);
  const bl = Math.round(ca[2] + (cb[2] - ca[2]) * t);
  return `rgb(${r}, ${g}, ${bl})`;
}
function luminance(hex) {
  const c = parseHex(hex);
  if (!c) return 0.5;
  const lin = c.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}
function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / pow;
  let f;
  if (n <= 1) f = 1;
  else if (n <= 2) f = 2;
  else if (n <= 2.5 && pow >= 10) f = 2.5;
  else if (n <= 5) f = 5;
  else f = 10;
  return f * pow;
}
function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

export class FlowChart {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{ tooltipEl?: HTMLElement, emptyEl?: HTMLElement, onSelectCiv?: (id:number)=>void }} [options]
   */
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.tooltipEl = options.tooltipEl || null;
    this.emptyEl = options.emptyEl || null;
    this.onSelectCiv = typeof options.onSelectCiv === 'function' ? options.onSelectCiv : null;

    this.sim = null;
    this.selectedCivId = null;
    this.destroyed = false;

    this._w = 0;
    this._h = 0;
    this._dpr = 1;
    this._cacheKey = '';
    this._geom = null;
    this._hover = null; // { year, pointerX, pointerY, inside, touchTimer }
    this._raf = 0;
    this._resizeRaf = 0;
    this._drawn = false;

    // reusable buffers (avoid per-frame garbage)
    this._cap = 0;
    this._upX = new Float32Array(0);
    this._upY = new Float32Array(0);
    this._loX = new Float32Array(0);
    this._loY = new Float32Array(0);

    this._onPointerMove = (e) => this._handlePointerMove(e);
    // 터치에서는 탭 직후 pointerleave 가 따라오므로 무시하고 자체 타이머로 숨긴다.
    this._onPointerLeave = (e) => {
      if (e && e.pointerType === 'touch') return;
      this._clearHover();
    };
    this._onPointerCancel = (e) => {
      if (e && e.pointerType === 'touch') return;
      this._clearHover();
    };
    this._onPointerDown = (e) => this._handlePointerDown(e);

    canvas.addEventListener('pointermove', this._onPointerMove);
    canvas.addEventListener('pointerleave', this._onPointerLeave);
    canvas.addEventListener('pointercancel', this._onPointerCancel);
    canvas.addEventListener('pointerdown', this._onPointerDown);

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => this._scheduleResize());
      this._resizeObserver.observe(canvas);
    } else {
      this._resizeObserver = null;
      window.addEventListener('resize', this._onWindowResize = () => this._scheduleResize());
    }

    this._measure();
    this.draw();
  }

  /* ── public API ──────────────────────────────────────────────────────── */

  /** 새 세계 로드 시 호출: 데이터/호버/캐시 초기화 */
  reset() {
    this.sim = null;
    this.selectedCivId = null;
    this._cacheKey = '';
    this._geom = null;
    this._hover = null;
    this._hideTooltip();
    if (this.emptyEl) this.emptyEl.hidden = false;
    this.canvas.setAttribute('aria-label', '문명의 흐름 스트림그래프 — 아직 기록이 없습니다.');
    this._measure();
    this.draw();
  }

  /** 매 틱마다 호출해도 가볍다: version/선택/크기 변경 시에만 다시 그린다. */
  update(sim, selectedCivId = null) {
    if (this.destroyed) return;
    this.sim = sim || null;
    this.selectedCivId = selectedCivId ?? null;
    if (!sim) {
      this.reset();
      return;
    }
    const history = Array.isArray(sim.history) ? sim.history : [];
    const key = [
      sim.version ?? 0,
      history.length,
      sim.year ?? 0,
      this.selectedCivId ?? 'n',
      (sim.events ? sim.events.length : 0),
      this._w,
      this._h,
      this._dpr,
    ].join('|');
    if (key === this._cacheKey) return;
    this._cacheKey = key;
    this._measure();
    this.draw();
  }

  /** 컨테이너 크기 변경 시 (ResizeObserver 가 자동 호출) */
  resize() {
    if (this.destroyed) return;
    const oldW = this._w;
    const oldH = this._h;
    const oldDpr = this._dpr;
    this._measure();
    if (oldW === this._w && oldH === this._h && oldDpr === this._dpr) {
      // 캔버스 버퍼가 외부 요인으로 초기화됐을 수 있으니 그래도 다시 그린다.
      this._cacheKey = '';
    } else {
      this._cacheKey = '';
      if (this._hover) this._hover = null;
      this._hideTooltip();
    }
    if (this.sim) this.update(this.sim, this.selectedCivId);
    else this.draw();
  }

  destroy() {
    this.destroyed = true;
    if (this._raf) cancelAnimationFrame(this._raf);
    if (this._resizeRaf) cancelAnimationFrame(this._resizeRaf);
    if (this._hover && this._hover.touchTimer) clearTimeout(this._hover.touchTimer);
    if (this._resizeObserver) this._resizeObserver.disconnect();
    if (this._onWindowResize) window.removeEventListener('resize', this._onWindowResize);
    this.canvas.removeEventListener('pointermove', this._onPointerMove);
    this.canvas.removeEventListener('pointerleave', this._onPointerLeave);
    this.canvas.removeEventListener('pointercancel', this._onPointerCancel);
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    this._hideTooltip();
  }

  /* ── sizing ──────────────────────────────────────────────────────────── */

  _measure() {
    const cw = this.canvas.clientWidth;
    const ch = this.canvas.clientHeight;
    const dpr = Math.min(2.5, Math.max(1, window.devicePixelRatio || 1));
    if (cw > 0 && ch > 0) {
      const bw = Math.round(cw * dpr);
      const bh = Math.round(ch * dpr);
      if (this.canvas.width !== bw || this.canvas.height !== bh) {
        this.canvas.width = bw;
        this.canvas.height = bh;
      }
    }
    this._w = cw;
    this._h = ch;
    this._dpr = dpr;
  }

  _scheduleResize() {
    if (this.destroyed || this._resizeRaf) return;
    this._resizeRaf = requestAnimationFrame(() => {
      this._resizeRaf = 0;
      this.resize();
    });
  }

  _scheduleDraw() {
    if (this.destroyed || this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this.draw();
    });
  }

  _ensureBuffers(n) {
    if (n <= this._cap) return;
    this._cap = n;
    this._upX = new Float32Array(n);
    this._upY = new Float32Array(n);
    this._loX = new Float32Array(n);
    this._loY = new Float32Array(n);
  }

  /* ── drawing ─────────────────────────────────────────────────────────── */

  draw() {
    const ctx = this.ctx;
    const W = this._w;
    const H = this._h;
    if (!ctx) return;
    ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (W < 24 || H < 18) return;

    const sim = this.sim;
    const history = sim && Array.isArray(sim.history) ? sim.history : [];
    if (!sim || history.length === 0) {
      this._geom = null;
      this._drawBackdropOnly(ctx, W, H);
      if (this.emptyEl) this.emptyEl.hidden = false;
      return;
    }
    if (this.emptyEl) this.emptyEl.hidden = true;

    const civs = Array.isArray(sim.civs) ? sim.civs : [];
    const C = civs.length;
    const N = history.length;
    const compact = H < 104;
    const pad = { left: 6, right: 8, top: compact ? 7 : 9, bottom: compact ? 15 : 18 };
    const plot = {
      x: pad.left,
      y: pad.top,
      w: Math.max(1, W - pad.left - pad.right),
      h: Math.max(1, H - pad.top - pad.bottom),
      get right() { return this.x + this.w; },
      get bottom() { return this.y + this.h; },
    };

    const firstPt = history[0];
    const lastPt = history[N - 1];
    const yearMin = Number.isFinite(firstPt.year) ? firstPt.year : 0;
    let yearMax = Number.isFinite(lastPt.year) ? lastPt.year : yearMin;
    if (Number.isFinite(sim.year) && sim.year > yearMax) yearMax = sim.year;
    const single = N === 1;
    const span = Math.max(1, yearMax - yearMin);
    const xOf = (year) => plot.x + ((year - yearMin) / span) * plot.w;

    /* background grid inside plot */
    this._drawGrid(ctx, plot, compact);

    /* stacking data: lower[c][k], thick[c][k] for every history point k */
    const lower = new Array(C);
    const thick = new Array(C);
    for (let c = 0; c < C; c += 1) {
      lower[c] = new Float32Array(N);
      thick[c] = new Float32Array(N);
    }
    const popById = new Float32Array(C);
    for (let k = 0; k < N; k += 1) {
      const pt = history[k];
      popById.fill(0);
      let total = 0;
      const list = pt.civs || [];
      for (let j = 0; j < list.length; j += 1) {
        const item = list[j];
        if (!item) continue;
        const id = item.id;
        if (id >= 0 && id < C) {
          const p = item.pop > 0 ? item.pop : 0;
          popById[id] = p;
          total += p;
        }
      }
      if (!(total > 0)) {
        // fallback: 모두 0이면 균등 분배하지 않고 0으로 둔다 (빈 차트 방지 위해 첫 문명에 1)
        total = 1;
        for (let c = 0; c < C; c += 1) { lower[c][k] = 0; thick[c][k] = 0; }
        if (C > 0) { lower[0][k] = 0; thick[0][k] = 1; }
        continue;
      }
      let acc = 0;
      for (let c = 0; c < C; c += 1) {
        const s = popById[c] / total;
        lower[c][k] = acc;
        thick[c][k] = s;
        acc += s;
      }
    }

    /* sample grid (downsample long histories to keep drawing light) */
    const maxSamples = Math.max(48, Math.floor(plot.w * 1.25));
    const stride = Math.max(1, Math.ceil(N / maxSamples));
    const idxList = [];
    for (let k = 0; k < N; k += stride) idxList.push(k);
    if (idxList[idxList.length - 1] !== N - 1) idxList.push(N - 1);
    const M = idxList.length;
    this._ensureBuffers(M);
    const sampleX = new Float32Array(M);
    for (let s = 0; s < M; s += 1) {
      const k = idxList[s];
      const y = Number.isFinite(history[k].year) ? history[k].year : yearMin;
      sampleX[s] = single ? plot.x : xOf(y);
    }
    const spacing = M > 1 ? (sampleX[M - 1] - sampleX[0]) / (M - 1) : plot.w;
    const smooth = !single && spacing > 4.5 && M > 2;

    const yOf = (fraction) => plot.y + plot.h * (1 - Math.max(0, Math.min(1, fraction)));

    /* geometry for hover */
    this._geom = {
      plot, yearMin, yearMax, span, single, N, C, compact,
      points: history,
      civs,
      xOf,
    };

    /* clip to rounded plot rect */
    ctx.save();
    roundRectPath(ctx, plot.x, plot.y, plot.w, plot.h, compact ? 5 : 7);
    ctx.clip();

    /* subtle backdrop inside plot */
    const bgGrad = ctx.createLinearGradient(0, plot.y, 0, plot.bottom);
    bgGrad.addColorStop(0, 'rgba(16, 38, 52, 0.5)');
    bgGrad.addColorStop(0.55, 'rgba(8, 24, 34, 0.25)');
    bgGrad.addColorStop(1, 'rgba(4, 14, 20, 0.55)');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(plot.x, plot.y, plot.w, plot.h);

    const selectedId = this.selectedCivId;
    const hoverCivId = this._hover && this._hover.inside ? this._hover.civId : null;

    // keep track of each band's pixel range for labels
    const bandInfo = new Array(C);
    for (let c = 0; c < C; c += 1) bandInfo[c] = null;

    /* pass 1: all bands except selected */
    for (let pass = 0; pass < 2; pass += 1) {
      for (let c = 0; c < C; c += 1) {
        const isSelected = selectedId === c;
        if (pass === 0 && isSelected) continue;
        if (pass === 1 && !isSelected) continue;
        const info = this._drawBand(ctx, c, civs[c], { lower, thick, idxList, sampleX, M, plot, yOf, smooth, single, selectedId, hoverCivId, compact });
        if (info) bandInfo[c] = info;
      }
      if (pass === 0 && selectedId == null) break; // single pass when nothing selected
    }

    /* major event markers along the top of the plot */
    const majorEvents = this._drawEventMarkers(ctx, sim, plot, xOf, yearMin, yearMax, compact);

    /* current-year line */
    this._drawNowLine(ctx, plot, compact, single);

    ctx.restore();

    /* x-axis year ticks */
    this._drawYearAxis(ctx, plot, { yearMin, yearMax, span, xOf, single, compact });

    /* band labels (outside clip so glow text isn't cut; still within plot) */
    ctx.save();
    roundRectPath(ctx, plot.x, plot.y, plot.w, plot.h, compact ? 5 : 7);
    ctx.clip();
    this._drawBandLabels(ctx, { civs, lower, thick, idxList, sampleX, M, plot, yOf, selectedId, bandInfo, compact, single, hoverCivId });
    ctx.restore();

    /* hover crosshair */
    if (this._hover && this._hover.inside) this._drawHover(ctx, plot, compact);

    /* store major events for tooltip */
    this._majorEvents = majorEvents;
    this._updateAria(sim, history, civs);
    this._drawn = true;
  }

  _drawBackdropOnly(ctx, W, H) {
    const compact = H < 104;
    const pad = { left: 6, right: 8, top: compact ? 7 : 9, bottom: compact ? 15 : 18 };
    const x = pad.left, y = pad.top, w = Math.max(1, W - pad.left - pad.right), h = Math.max(1, H - pad.top - pad.bottom);
    ctx.save();
    roundRectPath(ctx, x, y, w, h, compact ? 5 : 7);
    ctx.clip();
    const g = ctx.createLinearGradient(0, y, 0, y + h);
    g.addColorStop(0, 'rgba(16, 38, 52, 0.42)');
    g.addColorStop(1, 'rgba(4, 14, 20, 0.42)');
    ctx.fillStyle = g;
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(143, 179, 196, 0.07)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 4]);
    for (let i = 1; i <= 3; i += 1) {
      const gy = Math.round(y + (h * i) / 4) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, gy);
      ctx.lineTo(x + w, gy);
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawGrid(ctx, plot, compact) {
    ctx.save();
    ctx.lineWidth = 1;
    // horizontal guides at 25 / 50 / 75 %
    for (let i = 1; i <= 3; i += 1) {
      const gy = Math.round(plot.y + (plot.h * i) / 4) + 0.5;
      ctx.strokeStyle = i === 2 ? 'rgba(143, 179, 196, 0.11)' : 'rgba(143, 179, 196, 0.065)';
      ctx.beginPath();
      ctx.moveTo(plot.x, gy);
      ctx.lineTo(plot.right, gy);
      ctx.stroke();
    }
    // vertical guides for each quarter
    for (let i = 1; i <= 3; i += 1) {
      const gx = Math.round(plot.x + (plot.w * i) / 4) + 0.5;
      ctx.strokeStyle = 'rgba(143, 179, 196, 0.045)';
      ctx.beginPath();
      ctx.moveTo(gx, plot.y);
      ctx.lineTo(gx, plot.bottom);
      ctx.stroke();
    }
    if (!compact) {
      ctx.font = `500 9px ${FONT_STACK}`;
      ctx.fillStyle = 'rgba(143, 163, 173, 0.55)';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText('인구 비중 100%', plot.x + 5, plot.y + 4);
      ctx.textBaseline = 'bottom';
      ctx.fillText('0%', plot.x + 5, plot.bottom - 3);
    }
    ctx.restore();
  }

  /**
   * 한 문명의 띠를 그린다. 성공 시 { x0, x1, anchor: {x, yCenter, thickness, spanPx} } 반환.
   */
  _drawBand(ctx, c, civ, data) {
    const { lower, thick, idxList, sampleX, M, plot, yOf, smooth, single, selectedId, hoverCivId, compact } = data;
    const thickArr = thick[c];
    const lowerArr = lower[c];

    // active sample range
    let s0 = -1;
    let s1 = -1;
    for (let s = 0; s < M; s += 1) {
      const k = idxList[s];
      if (thickArr[k] > 0.00004) {
        if (s0 === -1) s0 = s;
        s1 = s;
      }
    }
    if (s0 === -1) return null;

    const col = (civ && civ.color) || CIV_PALETTE[((civ && civ.id) ?? c) % CIV_PALETTE.length] || CIV_PALETTE[0];
    const main = col.main || '#54b7a9';
    const bright = col.bright || mixHex(main, '#ffffff', 0.35);
    const dark = col.dark || mixHex(main, '#000000', 0.45);

    const isSelected = selectedId === c;
    const dimmed = selectedId != null && !isSelected;
    let alpha = dimmed ? 0.26 : 0.9;
    if (isSelected) alpha = 1;
    if (hoverCivId === c && !dimmed) alpha = Math.min(1, alpha + 0.08);

    const upX = this._upX, upY = this._upY, loX = this._loX, loY = this._loY;
    const count = single ? 2 : s1 - s0 + 1;

    if (single) {
      const k = idxList[s0];
      const lo = lowerArr[k];
      const hi = lo + thickArr[k];
      upX[0] = plot.x; upX[1] = plot.right;
      loX[0] = plot.x; loX[1] = plot.right;
      upY[0] = upY[1] = yOf(hi);
      loY[0] = loY[1] = yOf(lo);
    } else {
      for (let j = 0; j < count; j += 1) {
        const s = s0 + j;
        const k = idxList[s];
        const lo = lowerArr[k];
        const hi = lo + thickArr[k];
        upX[j] = sampleX[s];
        loX[j] = sampleX[s];
        upY[j] = yOf(hi);
        loY[j] = yOf(lo);
      }
    }

    // band path
    ctx.beginPath();
    this._traceEdge(ctx, upX, upY, count, false, smooth && !single);
    this._traceEdge(ctx, loX, loY, count, true, smooth && !single);
    ctx.closePath();

    // fill gradient (vertical, luminous top → deep bottom)
    const grad = ctx.createLinearGradient(0, plot.y, 0, plot.bottom);
    grad.addColorStop(0, rgba(mixHexToHex(bright, main, 0.3), Math.min(1, alpha + 0.02)));
    grad.addColorStop(0.42, rgba(main, alpha));
    grad.addColorStop(1, rgba(mixHexToHex(main, dark, 0.5), alpha));
    ctx.fillStyle = grad;
    ctx.fill();

    // thin dark separator for definition
    ctx.lineJoin = 'round';
    ctx.strokeStyle = `rgba(5, 15, 22, ${dimmed ? 0.28 : 0.55})`;
    ctx.lineWidth = 1;
    ctx.stroke();

    // top-edge sheen (trace top again)
    if (!dimmed || isSelected) {
      ctx.beginPath();
      this._traceEdge(ctx, upX, upY, count, false, smooth && !single);
      ctx.strokeStyle = rgba(bright, isSelected ? 0.95 : 0.42);
      ctx.lineWidth = isSelected ? 1.6 : 1;
      ctx.stroke();
    }

    // selected band glow outline
    if (isSelected) {
      ctx.save();
      ctx.shadowColor = rgba(bright, 0.75);
      ctx.shadowBlur = 12;
      ctx.beginPath();
      this._traceEdge(ctx, upX, upY, count, false, smooth && !single);
      this._traceEdge(ctx, loX, loY, count, true, smooth && !single);
      ctx.closePath();
      ctx.strokeStyle = rgba(bright, 0.9);
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.restore();
    }

    // anchor for label: index in the later 70% of lifetime with max thickness
    let anchorS = s0;
    let bestT = -1;
    const from = Math.floor(s0 + (s1 - s0) * 0.3);
    for (let s = from; s <= s1; s += 1) {
      const k = idxList[s];
      const t = thickArr[k];
      if (t > bestT + 1e-6) { bestT = t; anchorS = s; }
    }
    const kA = idxList[anchorS];
    const loA = lowerArr[kA];
    const hiA = loA + thickArr[kA];
    const x0 = single ? plot.x : sampleX[Math.max(0, s0)];
    const x1 = single ? plot.right : sampleX[Math.min(M - 1, s1)];
    const spanPx = Math.max(1, x1 - x0);
    return {
      x0, x1, spanPx,
      anchor: {
        x: single ? plot.x + spanPx / 2 : sampleX[anchorS],
        yTop: yOf(hiA),
        yBot: yOf(loA),
        thicknessPx: Math.max(0, thickArr[kA] * plot.h),
        share: thickArr[kA],
        lastShare: thickArr[idxList[s1]],
      },
    };
  }

  _traceEdge(ctx, xs, ys, n, reverse, smooth) {
    if (n <= 0) return;
    if (n === 1) {
      ctx.lineTo(xs[0], ys[0]);
      return;
    }
    const dir = reverse ? -1 : 1;
    const start = reverse ? n - 1 : 0;
    ctx.lineTo(xs[start], ys[start]);
    if (!smooth) {
      for (let k = 1; k < n; k += 1) {
        const i = start + dir * k;
        ctx.lineTo(xs[i], ys[i]);
      }
      return;
    }
    for (let k = 0; k < n - 1; k += 1) {
      const i = start + dir * k;
      const j = i + dir;
      const iPrev = Math.min(n - 1, Math.max(0, i - dir));
      const jNext = Math.min(n - 1, Math.max(0, j + dir));
      const x1 = xs[i], y1 = ys[i];
      const x2 = xs[j], y2 = ys[j];
      let c1x = x1 + ((x2 - xs[iPrev]) * TENSION) / 6;
      let c2x = x2 - ((xs[jNext] - x1) * TENSION) / 6;
      const lo = Math.min(x1, x2);
      const hi = Math.max(x1, x2);
      c1x = Math.min(hi, Math.max(lo, c1x));
      c2x = Math.min(hi, Math.max(lo, c2x));
      const c1y = y1 + ((y2 - ys[iPrev]) * TENSION) / 6;
      const c2y = y2 - ((ys[jNext] - y1) * TENSION) / 6;
      ctx.bezierCurveTo(c1x, c1y, c2x, c2y, x2, y2);
    }
  }

  _drawEventMarkers(ctx, sim, plot, xOf, yearMin, yearMax, compact) {
    const events = Array.isArray(sim.events) ? sim.events : [];
    const placed = [];
    const seenCol = new Set();
    const y = plot.y + (compact ? 5.5 : 7);
    const r = compact ? 2.6 : 3.1;
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (!ev || (ev.importance || 1) < MAJOR_IMPORTANCE) continue;
      const year = Number.isFinite(ev.year) ? ev.year : null;
      if (year == null || year < yearMin || year > yearMax) continue;
      const x = xOf(year);
      // 가장자리(현재 연도 라인·왼쪽 여백)는 마커를 생략
      if (x < plot.x + 3 || x > plot.right - 3) continue;
      const col = Math.round(x / 2);
      if (seenCol.has(col)) { placed.push({ x, y, year, event: ev, skipped: true }); continue; }
      seenCol.add(col);
      placed.push({ x, y, year, event: ev });
    }
    // cap marker count for very long histories
    const drawn = placed.filter((p) => !p.skipped);
    const MAX_MARKERS = 90;
    let skipEvery = 1;
    if (drawn.length > MAX_MARKERS) skipEvery = Math.ceil(drawn.length / MAX_MARKERS);

    let di = 0;
    ctx.save();
    for (let i = 0; i < placed.length; i += 1) {
      const p = placed[i];
      if (p.skipped) continue;
      const show = di % skipEvery === 0;
      di += 1;
      if (!show) continue;
      const color = (EVENT_META[p.event.type] && EVENT_META[p.event.type].color) || '#e8c37a';
      ctx.save();
      ctx.translate(p.x, y);
      ctx.rotate(Math.PI / 4);
      ctx.shadowColor = 'rgba(0, 0, 0, 0.7)';
      ctx.shadowBlur = 4;
      ctx.fillStyle = rgba(color, 0.96);
      ctx.strokeStyle = 'rgba(5, 14, 20, 0.85)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.rect(-r, -r, r * 2, r * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
    return placed.filter((p) => !p.skipped);
  }

  _drawNowLine(ctx, plot, compact, single) {
    const x = plot.right - 0.5;
    ctx.save();
    ctx.strokeStyle = 'rgba(248, 224, 171, 0.82)';
    ctx.lineWidth = 1.2;
    ctx.shadowColor = 'rgba(232, 195, 122, 0.75)';
    ctx.shadowBlur = 7;
    ctx.beginPath();
    ctx.moveTo(x, plot.y);
    ctx.lineTo(x, plot.bottom);
    ctx.stroke();
    // small notches
    ctx.fillStyle = '#f8e0ab';
    ctx.beginPath();
    ctx.moveTo(x - 4, plot.y);
    ctx.lineTo(x + 1, plot.y);
    ctx.lineTo(x + 1, plot.y + 5);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  _drawYearAxis(ctx, plot, g) {
    const { yearMin, yearMax, span, xOf, single, compact } = g;
    const H = this._h;
    const font = compact ? 9.5 : 10.5;
    ctx.save();
    ctx.font = `500 ${font}px ${FONT_STACK}`;
    ctx.textBaseline = 'top';
    const labelY = plot.bottom + 4;

    // start year
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(160, 178, 187, 0.9)';
    const startLabel = single ? `제 ${yearMin}년` : String(yearMin);
    ctx.fillText(startLabel, plot.x + 1, labelY);

    if (!single) {
      const targetTicks = Math.max(2, Math.floor(plot.w / 84));
      const step = niceStep(span / targetTicks);
      if (step > 0 && Number.isFinite(step)) {
        const first = Math.ceil((yearMin + step * 0.5) / step) * step;
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(143, 163, 173, 0.78)';
        for (let y = first; y < yearMax; y += step) {
          const x = xOf(y);
          if (x - plot.x < 26) continue;
          if (plot.right - x < 62) continue;
          ctx.fillText(String(Math.round(y)), x, labelY);
          ctx.fillStyle = 'rgba(143, 179, 196, 0.28)';
          ctx.fillRect(Math.round(x), plot.bottom, 1, 3);
          ctx.fillStyle = 'rgba(143, 163, 173, 0.78)';
        }
      }
    }

    // current year highlighted at right
    ctx.textAlign = 'right';
    ctx.font = `700 ${font}px ${FONT_STACK}`;
    ctx.fillStyle = 'rgba(248, 224, 171, 0.96)';
    const nowLabel = single ? '지금' : `제 ${yearMax}년`;
    ctx.fillText(nowLabel, plot.right, labelY);
    // tick marks at ends
    ctx.fillStyle = 'rgba(232, 195, 122, 0.55)';
    ctx.fillRect(plot.x, plot.bottom, 1, 3);
    ctx.fillRect(plot.right - 1, plot.bottom, 1, 3);
    ctx.restore();
  }

  _drawBandLabels(ctx, d) {
    const { civs, plot, selectedId, bandInfo, compact, single, hoverCivId } = d;
    const baseFont = compact ? 9.5 : 10.5;

    // 1) 후보 수집 — 띠가 충분히 두껍고 이름이 들어갈 폭이 되는 문명만
    const candidates = [];
    for (let c = 0; c < civs.length; c += 1) {
      const civ = civs[c];
      const info = bandInfo[c];
      if (!civ || !info) continue;
      const a = info.anchor;
      const isSelected = selectedId === c;
      const dimmed = selectedId != null && !isSelected;
      const isHover = hoverCivId === c;
      const minThick = compact ? 10 : 12.5;
      if (a.thicknessPx < minThick) continue;
      const name = String(civ.name || '');
      if (!name) continue;

      const pct = Math.max(1, Math.round(a.share * 100));
      const fontPx = isSelected ? baseFont + 1 : baseFont;
      ctx.font = `${isSelected || isHover ? 700 : 600} ${fontPx}px ${FONT_STACK}`;
      const textFull = `${name} ${pct}%`;
      const wFull = ctx.measureText(textFull).width;
      const wName = ctx.measureText(name).width;
      let text = textFull;
      if (wFull + 18 > info.spanPx) text = name;
      if (wName + 12 > info.spanPx) continue;
      const tw = ctx.measureText(text).width;

      let cx = a.x;
      const half = tw / 2 + 8;
      if (single) {
        cx = plot.x + info.spanPx * (0.5 + (c % 2 ? 0.14 : -0.06));
        if (c > 1) cx = plot.x + info.spanPx * (0.34 + ((c * 0.12) % 0.36));
      }
      cx = Math.min(Math.max(cx, info.x0 + half), info.x1 - half);
      const cy = (a.yTop + a.yBot) / 2;
      candidates.push({
        c, civ, text, cx, cy, tw, fontPx,
        isSelected, dimmed, isHover,
        thickness: a.thicknessPx,
        colMain: (civ.color && civ.color.main) || '#54b7a9',
        colBright: (civ.color && civ.color.bright) || '#e8f0f0',
      });
    }

    // 2) 우선순위: 선택 문명 → 두꺼운 띠 순. 겹치는 라벨은 건너뛴다.
    candidates.sort((p, q) => (Number(q.isSelected) - Number(p.isSelected))
      || (Number(q.isHover) - Number(p.isHover))
      || (q.thickness - p.thickness));
    const placed = [];
    const padX = 5;
    const halfH = compact ? 5.5 : 6.5;
    for (let i = 0; i < candidates.length; i += 1) {
      const it = candidates[i];
      const rect = { x0: it.cx - it.tw / 2 - padX, x1: it.cx + it.tw / 2 + padX, y0: it.cy - halfH, y1: it.cy + halfH };
      let overlaps = false;
      for (let j = 0; j < placed.length; j += 1) {
        const r = placed[j];
        if (!(rect.x1 < r.x0 || rect.x0 > r.x1 || rect.y1 < r.y0 || rect.y0 > r.y1)) { overlaps = true; break; }
      }
      if (overlaps) continue;
      placed.push(rect);

      const light = luminance(it.colMain) > 0.5;
      const textColor = light ? 'rgba(8, 20, 28, 0.92)' : 'rgba(255, 252, 244, 0.95)';
      ctx.save();
      ctx.font = `${it.isSelected || it.isHover ? 700 : 600} ${it.fontPx}px ${FONT_STACK}`;
      ctx.globalAlpha = it.dimmed ? 0.5 : 1;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      // soft halo for legibility over gradient bands
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = light ? 'rgba(255, 255, 255, 0.22)' : 'rgba(4, 12, 18, 0.38)';
      ctx.lineJoin = 'round';
      ctx.strokeText(it.text, it.cx, it.cy + 0.5);
      ctx.fillStyle = it.isSelected ? (light ? '#08131b' : '#ffffff') : textColor;
      ctx.fillText(it.text, it.cx, it.cy + 0.5);
      if (it.isSelected) {
        // small underline accent
        ctx.fillStyle = light ? 'rgba(8, 19, 27, 0.55)' : rgba(it.colBright, 0.9);
        ctx.fillRect(it.cx - it.tw / 2, it.cy + baseFont * 0.72, it.tw, 1.5);
      }
      ctx.restore();
    }
  }

  _drawHover(ctx, plot, compact) {
    const hover = this._hover;
    const geom = this._geom;
    if (!hover || !geom) return;
    const { idx } = hover;
    const pt = geom.points[idx];
    if (!pt) return;
    const x = Math.max(plot.x, Math.min(plot.right, geom.xOf(pt.year)));

    ctx.save();
    roundRectPath(ctx, plot.x, plot.y, plot.w, plot.h, compact ? 5 : 7);
    ctx.clip();

    // vertical crosshair
    ctx.strokeStyle = 'rgba(248, 224, 171, 0.62)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, plot.y);
    ctx.lineTo(Math.round(x) + 0.5, plot.bottom);
    ctx.stroke();
    ctx.setLineDash([]);

    // cumulative boundaries dots
    let total = 0;
    const list = pt.civs || [];
    for (let i = 0; i < list.length; i += 1) total += Math.max(0, list[i].pop || 0);
    if (total > 0) {
      let acc = 0;
      for (let c = 0; c < geom.C; c += 1) {
        let pop = 0;
        for (let j = 0; j < list.length; j += 1) if (list[j].id === c) { pop = list[j].pop || 0; break; }
        if (pop <= 0) continue;
        acc += pop / total;
        const y = plot.y + plot.h * (1 - Math.min(1, acc));
        ctx.beginPath();
        ctx.arc(x, y, 2.4, 0, Math.PI * 2);
        ctx.fillStyle = '#08131b';
        ctx.fill();
        ctx.strokeStyle = 'rgba(248, 224, 171, 0.95)';
        ctx.lineWidth = 1.3;
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  _updateAria(sim, history, civs) {
    const pt = history[history.length - 1];
    if (!pt) return;
    const list = (pt.civs || []).slice().sort((a, b) => (b.pop || 0) - (a.pop || 0));
    const total = list.reduce((s, c) => s + Math.max(0, c.pop || 0), 0) || 1;
    const top = list[0];
    const topCiv = top ? civs[top.id] : null;
    const topShare = top ? Math.round(((top.pop || 0) / total) * 100) : 0;
    const label = `문명의 흐름 스트림그래프. 제 ${pt.year}년, 생존 문명 ${list.length}개, 세계 인구 ${formatNumber(total)}.`
      + (topCiv ? ` 가장 큰 비중은 ${topCiv.name} ${topShare}%입니다.` : '')
      + ' 띠의 두께는 인구 비중이며, 띠가 끊기면 문명이 멸망한 것입니다.';
    this.canvas.setAttribute('aria-label', label);
  }

  /* ── hover & tooltip ─────────────────────────────────────────────────── */

  _nearestIndex(year) {
    const geom = this._geom;
    if (!geom) return -1;
    const pts = geom.points;
    let lo = 0;
    let hi = pts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((pts[mid].year ?? 0) < year) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs((pts[lo - 1].year ?? 0) - year) <= Math.abs((pts[lo].year ?? 0) - year)) return lo - 1;
    return lo;
  }

  _pointerPos(e) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  _handlePointerDown(e) {
    if (e.pointerType === 'touch') this._handlePointerMove(e);
  }

  _handlePointerMove(e) {
    const geom = this._geom;
    if (!geom) return;
    const pos = this._pointerPos(e);
    const { plot } = geom;
    const inside = pos.x >= plot.x - 6 && pos.x <= plot.right + 6 && pos.y >= plot.y - 8 && pos.y <= plot.bottom + 6;
    if (!inside) {
      if (this._hover) { this._hover = null; this._hideTooltip(); this._scheduleDraw(); }
      return;
    }
    const cx = Math.max(plot.x, Math.min(plot.right, pos.x));
    let frac = (cx - plot.x) / plot.w;
    const year = geom.single ? geom.yearMin : geom.yearMin + frac * geom.span;
    const idx = this._nearestIndex(year);
    if (idx < 0) return;
    const pt = geom.points[idx];

    // which band is under the cursor? (optional highlight)
    let civId = null;
    const yFrac = 1 - (pos.y - plot.y) / plot.h;
    if (yFrac >= 0 && yFrac <= 1) {
      const list = pt.civs || [];
      let total = 0;
      for (let j = 0; j < list.length; j += 1) total += Math.max(0, list[j].pop || 0);
      if (total > 0) {
        let acc = 0;
        for (let c = 0; c < geom.C; c += 1) {
          let pop = 0;
          for (let j = 0; j < list.length; j += 1) if (list[j].id === c) { pop = list[j].pop || 0; break; }
          if (pop <= 0) continue;
          acc += pop / total;
          if (yFrac <= acc + 1e-6) { civId = c; break; }
        }
      }
    }

    const wrap = this.canvas.parentElement;
    const wrapRect = wrap ? wrap.getBoundingClientRect() : { left: 0, top: 0 };
    const px = e.clientX - wrapRect.left;
    const py = e.clientY - wrapRect.top;
    const pointerType = e.pointerType || 'mouse';

    const prev = this._hover;
    const changed = !prev || !prev.inside || prev.year !== pt.year || prev.civId !== civId;
    if (prev && prev.touchTimer) clearTimeout(prev.touchTimer);
    this._hover = { year: pt.year, idx, pointerX: px, pointerY: py, inside: true, civId, touchTimer: 0 };
    if (pointerType === 'touch') {
      this._hover.touchTimer = setTimeout(() => { this._clearHover(); }, 4200);
    }
    if (changed) {
      this._renderTooltip();
      this._positionTooltip();
    } else {
      this._positionTooltip();
    }
    this._scheduleDraw();
  }

  _clearHover() {
    if (!this._hover) return;
    if (this._hover.touchTimer) clearTimeout(this._hover.touchTimer);
    this._hover = null;
    this._hideTooltip();
    this._scheduleDraw();
  }

  _hideTooltip() {
    if (this.tooltipEl) this.tooltipEl.hidden = true;
  }

  _colorOf(civ, id) {
    if (civ && civ.color && civ.color.main) return civ.color.main;
    const p = CIV_PALETTE[id % CIV_PALETTE.length];
    return p ? p.main : '#8fa3ad';
  }

  /**
   * 컨테이너 높이에 맞는 툴팁 모드.
   * - 데스크톱(차트 높이 ≥ 112px): 상위 4행(+선택 문명이 밖이면 1행 추가) + 대사건 줄
   * - 모바일/가로(낮은 차트): 헤더 + 1~2행(선택 문명 우선), 대사건 줄 생략 → 항상 #flow-wrap 내부에 머문다.
   */
  _tooltipMode() {
    const wh = Math.max(0, this._wrapInnerH());
    if (wh >= 112) return { compact: false, maxRows: 4, allowEvent: true };
    return { compact: true, maxRows: wh >= 64 ? 2 : 1, allowEvent: false };
  }

  _wrapInnerH() {
    const wrap = this.canvas.parentElement;
    if (wrap && wrap.clientHeight > 0) return wrap.clientHeight;
    return this.canvas.clientHeight || 0;
  }

  _renderTooltip() {
    const el = this.tooltipEl;
    const geom = this._geom;
    if (!el || !geom || !this._hover || !this._hover.inside) return;
    const hover = this._hover;
    const pt = geom.points[hover.idx];
    if (!pt) return;
    const civs = geom.civs;
    const mode = this._tooltipMode();

    // re-evaluate hovered band (the pointer stays put while data grows)
    const list = (pt.civs || []).slice().sort((a, b) => (b.pop || 0) - (a.pop || 0));
    const total = list.reduce((s, c) => s + Math.max(0, c.pop || 0), 0);
    const denom = total || 1;
    const rowFor = (item) => {
      const civ = civs[item.id];
      const share = ((item.pop || 0) / denom) * 100;
      return this._tooltipRow(civ, item.id, item.pop || 0, share);
    };

    const rows = [];
    if (mode.compact) {
      // 좁은 차트: 선택 문명이 있으면 맨 위에 우선 표시하고 상위 문명으로 채운다.
      let ordered = list;
      if (this.selectedCivId != null) {
        const sel = list.find((c) => c.id === this.selectedCivId);
        if (sel) ordered = [sel, ...list.filter((c) => c.id !== this.selectedCivId)];
      }
      for (let i = 0; i < ordered.length && rows.length < mode.maxRows; i += 1) rows.push(rowFor(ordered[i]));
    } else {
      for (let i = 0; i < list.length && rows.length < mode.maxRows; i += 1) rows.push(rowFor(list[i]));
      // 선택 문명이 상위 4위 밖이면 한 줄 추가 (5행)
      if (this.selectedCivId != null && !list.slice(0, mode.maxRows).some((c) => c.id === this.selectedCivId)) {
        const sel = list.find((c) => c.id === this.selectedCivId);
        if (sel) rows.push(rowFor(sel));
      }
    }

    // nearest major events around hovered year (데스크톱에서만 — 공간이 충분할 때)
    let eventHtml = '';
    const majors = Array.isArray(this._majorEvents) ? this._majorEvents : [];
    if (mode.allowEvent && majors.length) {
      const threshold = Math.max(geom.span * 0.022, geom.single ? 1 : 1.5);
      const near = [];
      for (let i = 0; i < majors.length; i += 1) {
        const d = Math.abs(majors[i].year - pt.year);
        if (!majors[i].event) continue;
        if (d <= threshold) near.push({ d, ev: majors[i].event });
      }
      near.sort((a, b) => a.d - b.d);
      if (near.length) {
        const ev = near[0].ev;
        const meta = EVENT_META[ev.type];
        const t = ev.title || (meta && meta.label) || '대사건';
        eventHtml = `<div class="ft-event">${icon('spark')}<span>대사건 · ${escapeHtml(t)}${near.length > 1 ? ` 외 ${near.length - 1}건` : ''}</span></div>`;
      }
    }

    el.classList.toggle('is-compact', mode.compact);
    el.innerHTML = `
      <div class="ft-head">
        <span class="ft-year">제 ${pt.year ?? 0}년</span>
        <span class="ft-total">총인구 <b>${formatNumber(total)}</b>${list.length > rows.length ? ` · ${list.length}문명` : ''}</span>
      </div>
      ${rows.join('')}
      ${eventHtml}
    `;
    el.hidden = false;
    this._fitTooltipContent();
  }

  /** 툴팁이 컨테이너 높이를 넘으면 대사건 줄 → 비선택 행 순으로 덜어내 항상 내부에 들어오게 한다. */
  _fitTooltipContent() {
    const el = this.tooltipEl;
    if (!el || el.hidden) return;
    const wh = this._wrapInnerH();
    if (!(wh > 0)) return;
    const limit = Math.max(24, wh - 4);
    let guard = 0;
    while (el.offsetHeight > limit && guard < 16) {
      guard += 1;
      const ev = el.querySelector('.ft-event');
      if (ev) { ev.remove(); continue; }
      const rows = [...el.querySelectorAll('.ft-row')];
      if (rows.length <= 1) break;
      // 비선택 행 중 마지막 것부터 제거, 모두 선택 행이면 마지막 행 제거
      let victim = null;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (!rows[i].classList.contains('is-selected')) { victim = rows[i]; break; }
      }
      if (!victim) victim = rows[rows.length - 1];
      victim.remove();
    }
  }

  _tooltipRow(civ, id, pop, share) {
    const name = civ ? civ.name : `문명 ${id}`;
    const color = this._colorOf(civ, id);
    const shareText = `${share >= 10 ? Math.round(share) : share.toFixed(1)}%`;
    const selected = id === this.selectedCivId;
    return `<div class="ft-row${selected ? ' is-selected' : ''}">
      <span class="ft-dot" style="--c:${escapeHtml(color)}"></span>
      <span class="ft-name">${escapeHtml(name)}</span>
      <span class="ft-pop">${formatNumber(pop)}</span>
      <span class="ft-share">${shareText}</span>
    </div>`;
  }

  _positionTooltip() {
    const el = this.tooltipEl;
    const hover = this._hover;
    if (!el || el.hidden || !hover) return;
    const wrap = this.canvas.parentElement;
    if (!wrap) return;
    const ww = wrap.clientWidth;
    const wh = wrap.clientHeight;
    const tw = el.offsetWidth;
    const th = el.offsetHeight;
    const pad = 4;
    // 가로: 커서 오른쪽 우선 → 넘치면 왼쪽 → 컨테이너 내부로 클램프
    let left = hover.pointerX + 12;
    if (left + tw > ww - pad) left = hover.pointerX - tw - 12;
    left = Math.max(pad, Math.min(left, Math.max(pad, ww - tw - pad)));
    // 세로: 커서 위 우선 → 위가 좁으면 아래 → 항상 컨테이너 내부 (밖으로 절대 나가지 않음)
    let top = hover.pointerY - th - 8;
    if (top < pad) top = hover.pointerY + 12;
    top = Math.max(pad, Math.min(top, Math.max(pad, wh - th - pad)));
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }
}

/* mix two hex colors, return hex string */
function mixHexToHex(a, b, t) {
  const ca = parseHex(a) || [143, 179, 196];
  const cb = parseHex(b) || [8, 19, 27];
  const r = Math.round(ca[0] + (cb[0] - ca[0]) * t);
  const g = Math.round(ca[1] + (cb[1] - ca[1]) * t);
  const bl = Math.round(ca[2] + (cb[2] - ca[2]) * t);
  const h = (n) => n.toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(bl)}`;
}

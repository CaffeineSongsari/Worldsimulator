/**
 * 세계의 흐름 — DOM UI layer (Dev-U)
 * 헤더 HUD, 연대기, 세계 총람/문명 카드, 섭리 도구 독, 토스트, 지도 툴팁, 도움말 모달, 모바일 탭.
 * app.js 가 시뮬레이션 이벤트를 전달하고, UI 는 콜백(handlers)으로 사용자 의도를 되돌려준다.
 */
import {
  ERAS,
  EVENT_META,
  INTERVENTIONS,
  INTERVENTION_LIST,
  MAX_PROVIDENCE,
  PROVIDENCE_REGEN,
  BASE_TICKS_PER_SECOND,
  WORLD_ARCHETYPE_BY_KEY,
} from './config.js';

/* ── constants ─────────────────────────────────────────────────────────── */

export const INITIAL_CHRONICLE = 70;
export const MAX_CHRONICLE_DOM = 140;

export const TOOL_ICON = {
  bless: 'bless',
  reveal: 'reveal',
  peace: 'peace',
  calamity: 'calamity',
  seed: 'seed',
};

export const EVENT_ICON = {
  found: 'seed',
  city: 'city',
  era: 'spark',
  golden: 'bless',
  war: 'swords',
  conquest: 'flag',
  peace: 'peace',
  collapse: 'decline',
  independence: 'split',
  disaster: 'calamity',
  intervene: 'spark',
};

export const ERA_COLORS = ['#6f8a91', '#54b7a9', '#5fa8e0', '#8b84e8', '#c37bdc', '#e89655', '#e8c37a'];

export const CHRONICLE_FILTERS = [
  { id: 'all', label: '전체', types: null },
  { id: 'war', label: '전쟁', types: ['war', 'conquest'] },
  { id: 'golden', label: '번영', types: ['golden', 'era', 'city', 'found'] },
  { id: 'disaster', label: '재앙', types: ['disaster'] },
  { id: 'decline', label: '흥망', types: ['collapse', 'independence'] },
  { id: 'peace', label: '평화', types: ['peace'] },
  { id: 'intervene', label: '섭리', types: ['intervene'] },
];

export const TARGET_LABEL = {
  civ: '대상 · 문명의 영토',
  'civ-war': '대상 · 전쟁 중인 문명의 영토',
  city: '대상 · 도시 또는 도시 주변 영토',
  'tile-empty': '대상 · 문명 없는 비옥한 땅',
};

const CAUSE_MAP = {
  conquest: '정복 전쟁',
  war: '전쟁',
  collapse: '내부 붕괴',
  disaster: '재앙',
  calamity: '재앙',
  famine: '기근',
  decline: '쇠퇴',
  independence: '분열',
  revolt: '반란',
  rebellion: '반란',
  overexpansion: '과팽창',
  corruption: '부패',
  plague: '역병',
  unknown: '원인 미상',
};

const FILTER_LABEL = Object.fromEntries(CHRONICLE_FILTERS.map((f) => [f.id, f.label]));

/* ── formatting helpers ────────────────────────────────────────────────── */

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function icon(name, cls = '') {
  return `<svg class="icon${cls ? ` ${cls}` : ''}" aria-hidden="true" focusable="false"><use href="#i-${name}"></use></svg>`;
}

export function formatYear(year) {
  const y = Number.isFinite(Number(year)) ? Math.round(Number(year)) : 0;
  return `제 ${y}년`;
}

/** 한국어 큰 수 축약: 8,420 / 1.2만 / 34.5만 / 340만 / 1.2억 */
export function formatNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs < 10000) return sign + Math.round(abs).toLocaleString('ko-KR');
  const trim = (num, digits) => {
    const fixed = num.toFixed(digits);
    return fixed.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
  };
  if (abs < 1e8) {
    const man = abs / 10000;
    return `${sign}${trim(man, man >= 100 ? 0 : 1)}만`;
  }
  const eok = abs / 1e8;
  if (eok < 10000) return `${sign}${trim(eok, eok >= 100 ? 0 : 1)}억`;
  return `${sign}${trim(eok / 10000, 1)}조`;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function formatCause(cause) {
  if (!cause) return '원인 미상';
  const s = String(cause).trim();
  if (!s) return '원인 미상';
  return CAUSE_MAP[s.toLowerCase()] || s;
}

/** 한글 이름 끝 글자의 받침 여부(조사 선택용). 숫자는 한국어 읽기를 따른다. */
function hasBatchim(value) {
  const s = String(value ?? '').trim();
  if (!s) return false;
  const code = s.charCodeAt(s.length - 1);
  if (code >= 0xAC00 && code <= 0xD7A3) return (code - 0xAC00) % 28 !== 0;
  const digit = code - 0x30;
  if (digit >= 0 && digit <= 9) return [false, true, false, true, false, false, true, true, true, false][digit];
  return false;
}

function topicParticle(word) {
  return hasBatchim(word) ? '은' : '는';
}

function formatRegen(regen) {
  const n = Number(regen);
  if (!Number.isFinite(n)) return '0';
  return String(Number(n.toFixed(2)));
}

function setText(el, text) {
  if (!el) return;
  const next = String(text);
  if (el.textContent !== next) el.textContent = next;
}

function setWidth(el, percent) {
  if (!el) return;
  const next = `${clamp(percent, 0, 100).toFixed(1)}%`;
  if (el.style.width !== next) el.style.width = next;
}

export function matchesFilter(ev, filterId) {
  if (!ev) return false;
  if (!filterId || filterId === 'all') return true;
  const f = CHRONICLE_FILTERS.find((x) => x.id === filterId);
  if (!f || !f.types) return true;
  return f.types.includes(ev.type);
}

/* ── entity inspector helpers (Dev-U, AGENT_SYSTEM 3장) ─────────────────── */

const ENTITY_KIND_META = {
  building: { label: '건물', icon: 'city' },
  road: { label: '도로', icon: 'compass' },
  cohort: { label: '사람들', icon: 'users' },
  army: { label: '군단', icon: 'flag' },
  battle: { label: '전투', icon: 'swords' },
};

const COHORT_KIND_META = {
  builder: { label: '인부', icon: 'target' },
  merchant: { label: '상인', icon: 'flow' },
  rebel: { label: '반란 민병대', icon: 'split' },
};

const ENTITY_RAW_GETTER = {
  building: 'getBuilding', road: 'getRoad', cohort: 'getCohort', army: 'getArmy', battle: 'getBattle',
};
const ENTITY_RAW_LIST = {
  building: 'buildings', road: 'roads', cohort: 'cohorts', army: 'armies', battle: 'battles',
};

const ENTITY_MISSING = {
  army: { title: '관찰 대상이 사라졌습니다', cardTitle: '군단이 귀환을 마쳤습니다', text: '군단이 귀환을 마치고 해체되었거나 더 이상 활동하지 않습니다. 다른 대상을 클릭하거나 총람으로 돌아가세요.' },
  cohort: { title: '관찰 대상이 해산되었습니다', cardTitle: '사람들이 흩어졌습니다', text: '사람들이 임무를 마치고 흩어졌거나 해산되어 더 이상 관찰할 수 없습니다. 다른 대상을 클릭하거나 총람으로 돌아가세요.' },
  battle: { title: '관찰 대상이 사라졌습니다', cardTitle: '전투가 끝났습니다', text: '전투가 끝나 더 이상 관찰할 대상이 없습니다. 다른 대상을 클릭하거나 총람으로 돌아가세요.' },
  building: { title: '관찰 대상이 사라졌습니다', cardTitle: '건물이 사라졌습니다', text: '건물이 철거되었거나 도시와 함께 사라졌습니다. 다른 대상을 클릭하거나 총람으로 돌아가세요.' },
  road: { title: '관찰 대상이 사라졌습니다', cardTitle: '도로가 사라졌습니다', text: '도로가 사라지거나 연결이 끊겨 더 이상 관찰할 수 없습니다. 다른 대상을 클릭하거나 총람으로 돌아가세요.' },
  default: { title: '관찰 대상이 사라졌습니다', cardTitle: '흔적이 사라졌습니다', text: '이 대상은 더 이상 세계에 존재하지 않습니다. 다른 대상을 클릭하거나 총람으로 돌아가세요.' },
};

/** 렌더러 info.entity / 상태의 {kind, id} 를 숫자 id 로 정규화한다. */
export function normalizeEntityRef(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (!kind) return null;
  if (raw.id == null || raw.id === '') return null;
  const num = Number(raw.id);
  if (!Number.isFinite(num)) return null;
  return { kind, id: num };
}

export function normalizeStatusKind(kind) {
  return ['ok', 'info', 'warn', 'bad'].includes(kind) ? kind : 'info';
}

/** CSS 색상으로 안전하게 쓸 수 있는 값만 허용(시뮬레이션 색상 방어). */
function safeCssColor(value) {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(v)) return v;
  if (/^rgba?\(\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?(?:\s*,\s*[\d.]+%?)?\s*\)$/.test(v)) return v;
  return '';
}

function rawEntityOf(sim, kind, id) {
  if (!sim || !kind || id == null) return null;
  const getter = ENTITY_RAW_GETTER[kind];
  if (getter && typeof sim[getter] === 'function') {
    try {
      const found = sim[getter](id);
      if (found) return found;
    } catch (err) { /* ignore */ }
  }
  const list = sim[ENTITY_RAW_LIST[kind]];
  if (Array.isArray(list)) {
    const found = list.find((e) => e && Number(e.id) === Number(id));
    if (found) return found;
  }
  return null;
}

/** kind 배지 라벨/아이콘. cohort 는 하위 종류(인부/상인/반란 민병대)로 구분한다. */
export function describeEntityKind(sim, kind, id, details) {
  const raw = rawEntityOf(sim, kind, id);
  let key = kind || 'entity';
  let label = '';
  let iconName = 'info';
  if (kind === 'cohort') {
    const ck = raw && typeof raw.kind === 'string' ? raw.kind : '';
    const cm = COHORT_KIND_META[ck];
    key = ck || 'cohort';
    if (cm) { label = cm.label; iconName = cm.icon; }
    else if (raw && raw.label) { label = String(raw.label); iconName = 'users'; }
    else { label = '사람들'; iconName = 'users'; }
  }
  if (!label) {
    const meta = ENTITY_KIND_META[kind];
    if (meta) { label = meta.label; iconName = meta.icon; }
  }
  if (!label) {
    label = (details && typeof details.kindLabel === 'string' && details.kindLabel) || String(kind || '관찰 대상');
    iconName = 'info';
  }
  return { key, label, icon: iconName };
}

/** getEntityDetails 가 아직 없는 시뮬레이션을 위한 최소 폴백(크래시 방지). */
function fallbackEntityDetails(sim, kind, id) {
  const raw = rawEntityOf(sim, kind, id);
  if (!raw) return null;
  const meta = describeEntityKind(sim, kind, id, null);
  let civ = null;
  if (raw.civId != null) {
    try {
      civ = typeof sim.getCiv === 'function' ? sim.getCiv(raw.civId) : (Array.isArray(sim.civs) ? sim.civs[raw.civId] : null);
    } catch (err) { civ = null; }
  }
  const pctVal = (v) => clamp(Number(v) || 0, 0, 1);
  let title = raw.name || raw.label || meta.label;
  let status = '관찰 중';
  let statusKind = 'info';
  let progress = null;
  const rows = [];
  if (kind === 'building') {
    const st = { building: ['공사 중', 'info'], active: ['활성', 'ok'], damaged: ['손상', 'warn'], ruined: ['폐허', 'bad'] }[raw.status] || ['관찰 중', 'info'];
    status = st[0]; statusKind = st[1];
    if (raw.status === 'building' && Number.isFinite(Number(raw.progress))) progress = { label: '공사 진행률', value: pctVal(raw.progress) };
    if (raw.hp != null && Number.isFinite(Number(raw.hp))) rows.push({ label: '내구도', value: `${Math.round(Number(raw.hp))} / ${Math.round(Number(raw.maxHp) || 100)}` });
    if (raw.builtYear != null && Number.isFinite(Number(raw.builtYear))) rows.push({ label: '완공', value: formatYear(raw.builtYear) });
  } else if (kind === 'road') {
    status = raw.status === 'active' ? '개통' : '공사 중';
    statusKind = raw.status === 'active' ? 'ok' : 'info';
    if (raw.status === 'building' && Number.isFinite(Number(raw.progress))) progress = { label: '공사 진행률', value: pctVal(raw.progress) };
    if (raw.length != null && Number.isFinite(Number(raw.length))) rows.push({ label: '구간 길이', value: `${Math.round(Number(raw.length))}타일` });
    if (raw.builtYear != null && Number.isFinite(Number(raw.builtYear))) rows.push({ label: '개통', value: formatYear(raw.builtYear) });
  } else if (kind === 'cohort') {
    const rebel = meta.key === 'rebel';
    status = raw.state === 'working' ? (rebel ? '점거 중' : '작업 중') : raw.state === 'returning' ? '복귀 중' : '이동 중';
    statusKind = rebel ? 'warn' : 'info';
    if (raw.leaderName) rows.push({ label: '지도자', value: String(raw.leaderName) });
    if (Number.isFinite(Number(raw.count))) rows.push({ label: '인원', value: `${Math.round(Number(raw.count))}명` });
    if (raw.cargo) rows.push({ label: '짐', value: String(raw.cargo) });
  } else if (kind === 'army') {
    status = raw.state === 'sieging' ? '공성 중' : raw.state === 'returning' ? '귀환 중' : '행군 중';
    statusKind = raw.state === 'returning' ? 'info' : raw.state === 'sieging' ? 'bad' : 'warn';
    if (raw.leaderName) rows.push({ label: '지휘관', value: String(raw.leaderName) });
    if (Number.isFinite(Number(raw.strength))) rows.push({ label: '병력', value: formatNumber(raw.strength) });
  } else if (kind === 'battle') {
    status = '전투 중'; statusKind = 'bad';
    if (raw.cityId != null && typeof sim.getCity === 'function') {
      try { const c = sim.getCity(raw.cityId); if (c && c.name) title = `${c.name} 전투`; } catch (err) { /* ignore */ }
    }
    if (Number.isFinite(Number(raw.progress))) progress = { label: '공성 진행률', value: pctVal(raw.progress) };
    if (Number.isFinite(Number(raw.years))) rows.push({ label: '전투 연수', value: `${Math.round(Number(raw.years))}년` });
  }
  const hasPos = raw.x != null && raw.y != null && Number.isFinite(Number(raw.x)) && Number.isFinite(Number(raw.y));
  return {
    kind, id, title,
    subtitle: [civ && civ.name, hasPos ? `타일 (${Math.round(Number(raw.x))}, ${Math.round(Number(raw.y))})` : ''].filter(Boolean).join(' · '),
    civId: raw.civId ?? null,
    x: hasPos ? Number(raw.x) : undefined,
    y: hasPos ? Number(raw.y) : undefined,
    status, statusKind, note: '', progress, rows,
    leaderName: raw.leaderName || undefined,
    color: civ && civ.color && civ.color.main ? civ.color.main : undefined,
  };
}

/**
 * sim.getEntityDetails(kind, id) 안전 조회. 계약상 존재하지 않으면 null.
 * getEntityDetails 자체가 없는 초기 시뮬레이션에서는 원시 엔티티로 최소 폴백을 만든다.
 */
export function readEntityDetails(sim, kind, id) {
  if (!sim || !kind || id == null) return null;
  if (typeof sim.getEntityDetails === 'function') {
    try {
      const d = sim.getEntityDetails(kind, id);
      return d && typeof d === 'object' ? d : null;
    } catch (err) {
      return null;
    }
  }
  return fallbackEntityDetails(sim, kind, id);
}

/** sim.getSummary() 결과를 방어적으로 정규화 */
export function readSummary(sim) {
  let raw = {};
  if (sim && typeof sim.getSummary === 'function') {
    try { raw = sim.getSummary() || {}; } catch (err) { raw = {}; }
  }
  let activeList = [];
  if (sim && typeof sim.getActiveCivs === 'function') {
    try { activeList = sim.getActiveCivs() || []; } catch (err) { activeList = []; }
  }
  if (!Array.isArray(activeList) || activeList.length === 0) {
    activeList = (sim && Array.isArray(sim.civs) ? sim.civs : []).filter((c) => c && c.alive);
  }
  let wars = [];
  if (sim && typeof sim.getWarPairs === 'function') {
    try { wars = sim.getWarPairs() || []; } catch (err) { wars = []; }
  }
  if ((!Array.isArray(wars) || wars.length === 0) && Array.isArray(raw.wars)) wars = raw.wars;
  const rawWarsCount = Array.isArray(raw.wars) ? raw.wars.length : (typeof raw.wars === 'number' ? raw.wars : wars.length);
  const warsCount = Math.max(Array.isArray(wars) ? wars.length : 0, Number.isFinite(rawWarsCount) ? rawWarsCount : 0);

  const sum = (fn) => activeList.reduce((acc, c) => acc + (Number(fn(c)) || 0), 0);
  const totalPop = Number.isFinite(raw.totalPop) ? raw.totalPop : sum((c) => c.pop);
  const totalCities = Number.isFinite(raw.totalCities)
    ? raw.totalCities
    : sum((c) => (Number.isFinite(c.cityCount) ? c.cityCount : (Array.isArray(c.cityIds) ? c.cityIds.length : 0)));
  const totalLand = Number.isFinite(raw.totalLand) ? raw.totalLand : sum((c) => c.land);

  let topEra = raw.topEra;
  if (topEra && typeof topEra === 'object') topEra = topEra.id ?? ERAS.findIndex((e) => e.name === topEra.name);
  if (typeof topEra === 'string') {
    const idx = ERAS.findIndex((e) => e.name === topEra);
    topEra = idx >= 0 ? idx : NaN;
  }
  if (!Number.isFinite(topEra)) {
    topEra = activeList.reduce((m, c) => Math.max(m, Number.isFinite(c.era) ? c.era : 0), 0);
  }
  topEra = clamp(Math.round(topEra), 0, ERAS.length - 1);

  const eraCounts = new Array(ERAS.length).fill(0);
  for (const c of activeList) {
    const e = clamp(Math.round(Number.isFinite(c.era) ? c.era : 0), 0, ERAS.length - 1);
    eraCounts[e] += 1;
  }

  return {
    year: Number.isFinite(raw.year) ? raw.year : (sim && Number.isFinite(sim.year) ? sim.year : 0),
    activeList,
    activeCount: activeList.length,
    totalPop,
    totalCities,
    totalLand,
    wars,
    warsCount,
    topEra,
    eraCounts,
  };
}

/* ── GameUI ────────────────────────────────────────────────────────────── */

export class GameUI {
  /**
   * @param {{
   *  onSelectCiv?: (civId:number, opts?:{source?:string, focus?:boolean})=>void,
   *  onFocusCiv?: (civId:number)=>void,
   *  onDeselectCiv?: ()=>void,
   *  onFocusCapital?: (civId:number)=>void,
   *  onFocusPoint?: (x:number, y:number)=>void,
   *  onChronicleClick?: (ev:object)=>void,
   *  onToolToggle?: (toolId:string)=>void,
   *  onCancelTool?: ()=>void,
   *  onMobileTab?: (tab:string)=>void,
   *  isMobile?: ()=>boolean,
   * }} [handlers]
   */
  constructor(handlers = {}) {
    this.h = handlers;
    this.state = {
      filter: 'all',
      activeEventId: null,
      selectedCivId: null,
      selectedEntity: null,
      entityKey: null,
      activeTool: null,
      view: 'overview',
      lastYear: null,
      lastEra: null,
      lastProv: null,
      lastProvMax: null,
      mobileTab: 'map',
      legendSig: '',
      eraSig: '',
      warSig: '',
      warNoteSig: '',
      canvasSummary: '',
      overviewBuilt: false,
      modalOpen: false,
      civKey: null,
      civSigs: {},
    };
    this._sim = null;
    this._eventsRef = [];
    this._eventMap = new Map();
    this._seenIds = new Set();
    this._rankEls = new Map();
    this._ov = {};
    this._archetype = null;
    this._civ = null;
    this._ent = null;
    this._modalTimer = 0;
    this._lastFocus = null;
    this._ready = false;
    this._cacheDom();
    this._renderDock();
    this._renderHelpTools();
    this._bind();
    this._ready = true;
  }

  /* ── DOM cache ───────────────────────────────────────────────────────── */

  _cacheDom() {
    const byId = (id) => document.getElementById(id);
    this.el = {
      app: byId('app'),
      // header
      yearNumber: byId('year-number'),
      eraBadge: byId('era-badge'),
      eraName: byId('era-name'),
      playStatus: byId('play-status'),
      playStatusText: byId('play-status-text'),
      providenceGauge: byId('providence-gauge'),
      providenceCurrent: byId('providence-current'),
      providenceMax: byId('providence-max'),
      providenceFill: byId('providence-fill'),
      providenceBar: byId('providence-bar'),
      providenceRegen: byId('providence-regen'),
      providenceRegenText: byId('providence-regen-text'),
      btnNewWorld: byId('btn-new-world'),
      btnHelp: byId('btn-help'),
      // chronicle
      chroniclePanel: byId('chronicle-panel'),
      chronicleCount: byId('chronicle-count'),
      chronicleShowing: byId('chronicle-showing'),
      chronicleFilters: byId('chronicle-filters'),
      chronScroll: byId('chron-scroll'),
      chronicleList: byId('chronicle-list'),
      chronicleEmpty: byId('chronicle-empty'),
      chronicleEmptyText: byId('chronicle-empty-text'),
      // map
      mapStage: byId('map-stage'),
      toolBanner: byId('tool-banner'),
      toolBannerIcon: byId('tool-banner-icon'),
      toolBannerTitle: byId('tool-banner-title'),
      toolBannerHint: byId('tool-banner-hint'),
      btnToolCancel: byId('btn-tool-cancel'),
      mapTooltip: byId('map-tooltip'),
      toastContainer: byId('toast-container'),
      dockWrap: document.querySelector('.dock-wrap'),
      dockHint: byId('dock-hint'),
      toolDock: byId('tool-dock'),
      mapLoading: byId('map-loading'),
      mapLoadingText: byId('map-loading-text'),
      fatalError: byId('fatal-error'),
      fatalMessage: byId('fatal-message'),
      // overview / civ
      overviewPanel: byId('overview-panel'),
      overviewTitle: byId('overview-title'),
      panelScroll: byId('panel-scroll'),
      overviewView: byId('overview-view'),
      civView: byId('civ-view'),
      entityView: byId('entity-view'),
      // timeline
      playBtn: byId('btn-play'),
      speedGroup: byId('speed-group'),
      transportYear: byId('transport-year'),
      transportSpeedLabel: byId('transport-speed-label'),
      flowLegend: byId('flow-legend'),
      // mobile
      mobileTabs: byId('mobile-tabs'),
      mtabChronicleCount: byId('mtab-chronicle-count'),
      mtabOverviewCount: byId('mtab-overview-count'),
      // help modal
      helpModal: byId('help-modal'),
      helpDialog: byId('help-dialog'),
      btnHelpClose: byId('btn-help-close'),
      btnHelpDone: byId('btn-help-done'),
      helpTools: byId('help-tools'),
      // misc
      canvasSummary: byId('canvas-summary'),
      announcer: byId('sr-announcer'),
    };
  }

  /* ── build static pieces ─────────────────────────────────────────────── */

  _renderDock() {
    this.el.toolDock.innerHTML = INTERVENTION_LIST.map((tool) => `
      <button class="tool-btn" type="button" data-tool="${escapeHtml(tool.id)}" aria-pressed="false" style="--tool-color:${escapeHtml(tool.color)}" title="${escapeHtml(tool.name)} — ${escapeHtml(tool.desc)} (섭리 ${tool.cost})">
        <span class="tool-ico" aria-hidden="true">${icon(TOOL_ICON[tool.id] || 'spark')}</span>
        <span class="tool-name">${escapeHtml(tool.name)}</span>
        <span class="tool-cost" aria-label="섭리 비용 ${tool.cost}">${icon('spark')}<span>${tool.cost}</span></span>
      </button>
    `).join('');
  }

  _renderHelpTools() {
    if (!this.el.helpTools) return;
    this.el.helpTools.innerHTML = INTERVENTION_LIST.map((tool) => `
      <div class="help-tool" style="--tc:${escapeHtml(tool.color)}">
        <span class="help-tool-ico" aria-hidden="true">${icon(TOOL_ICON[tool.id] || 'spark')}</span>
        <div class="help-tool-body">
          <div class="help-tool-head">
            <strong>${escapeHtml(tool.name)}</strong>
            ${tool.hanja ? `<span class="help-tool-hanja">${escapeHtml(tool.hanja)}</span>` : ''}
            <span class="help-tool-cost">${icon('spark')}${tool.cost}</span>
          </div>
          <p>${escapeHtml(tool.desc)}</p>
          <span class="help-tool-target"><b>${escapeHtml(TARGET_LABEL[tool.target] || '대상 · 지도에서 선택')}</b></span>
        </div>
      </div>
    `).join('');
  }

  /* ── event binding ───────────────────────────────────────────────────── */

  _bind() {
    // chronicle filters
    this.el.chronicleFilters.addEventListener('click', (e) => {
      const chip = e.target.closest('.chip[data-filter]');
      if (!chip) return;
      this.setFilter(chip.dataset.filter);
    });
    // chronicle items
    this.el.chronicleList.addEventListener('click', (e) => {
      const btn = e.target.closest('.chron-btn');
      if (!btn) return;
      const ev = this._findEvent(btn.dataset.eventId);
      if (!ev) return;
      this._setActiveChronItem(btn.closest('.chron-item'));
      if (this.h.onChronicleClick) this.h.onChronicleClick(ev);
    });

    // tool dock
    this.el.toolDock.addEventListener('click', (e) => {
      const btn = e.target.closest('.tool-btn');
      if (!btn) return;
      if (this.h.onToolToggle) this.h.onToolToggle(btn.dataset.tool);
    });
    this.el.btnToolCancel.addEventListener('click', () => {
      if (this.h.onCancelTool) this.h.onCancelTool();
    });

    // overview & civ panel (delegated)
    this.el.overviewView.addEventListener('click', (e) => {
      const btn = e.target.closest('.rank-btn[data-civ-id]');
      if (!btn) return;
      const id = Number(btn.dataset.civId);
      if (Number.isFinite(id) && this.h.onSelectCiv) this.h.onSelectCiv(id, { source: 'overview', focus: true });
    });
    this.el.overviewView.addEventListener('dblclick', (e) => {
      const btn = e.target.closest('.rank-btn[data-civ-id]');
      if (!btn) return;
      const id = Number(btn.dataset.civId);
      if (Number.isFinite(id) && this.h.onFocusCiv) this.h.onFocusCiv(id);
    });
    this.el.civView.addEventListener('click', (e) => {
      const actionEl = e.target.closest('[data-action]');
      if (actionEl) {
        const action = actionEl.dataset.action;
        if (action === 'deselect') {
          if (this.h.onDeselectCiv) this.h.onDeselectCiv();
        } else if (action === 'focus-capital') {
          const id = this.state.selectedCivId;
          if (id != null && this.h.onFocusCapital) this.h.onFocusCapital(id);
        }
        return;
      }
      const cityBtn = e.target.closest('[data-focus-x]');
      if (cityBtn) {
        const x = Number(cityBtn.dataset.focusX);
        const y = Number(cityBtn.dataset.focusY);
        if (Number.isFinite(x) && Number.isFinite(y) && this.h.onFocusPoint) this.h.onFocusPoint(x, y);
        return;
      }
      // 땅과 백성을 이어받은 나라(새 후계 국가 또는 흡수한 이웃 문명) 칩 — 속성명은 하위 호환 유지
      const heirBtn = e.target.closest('[data-successor-id]');
      if (heirBtn) {
        const id = Number(heirBtn.dataset.successorId);
        if (Number.isFinite(id) && this.h.onSelectCiv) {
          // 모바일에서는 카드가 그 자리에서 이어받은 나라로 바뀌도록 시트를 유지한다.
          const focus = !this._isMobileViewport();
          this.h.onSelectCiv(id, { source: 'lineage', focus });
        }
        return;
      }
      const evBtn = e.target.closest('.civ-event-btn[data-event-id]');
      if (evBtn) {
        const ev = this._findEvent(evBtn.dataset.eventId);
        if (ev && this.h.onChronicleClick) this.h.onChronicleClick(ev);
      }
    });

    // entity inspector (delegated) — '이 문명 관찰' / '총람으로' / '위치로 이동'
    if (this.el.entityView) {
      this.el.entityView.addEventListener('click', (e) => {
        const actionEl = e.target.closest('[data-e-action]');
        if (!actionEl || actionEl.disabled) return;
        const action = actionEl.dataset.eAction;
        const ent = this._ent;
        const ref = this.state.selectedEntity;
        if (action === 'overview') {
          if (this.h.onDeselectCiv) this.h.onDeselectCiv();
        } else if (action === 'civ') {
          const civId = ent && ent.lastCivId != null ? ent.lastCivId : null;
          if (civId != null && this._civById(this._sim, civId) && this.h.onSelectCiv) {
            this.h.onSelectCiv(civId, { source: 'entity', focus: false });
          }
        } else if (action === 'focus') {
          if (ent && ent.lastPos && this.h.onFocusEntity) {
            this.h.onFocusEntity({ kind: ref ? ref.kind : ent.kind, x: ent.lastPos.x, y: ent.lastPos.y });
          }
        }
      });
    }

    // flow legend
    this.el.flowLegend.addEventListener('click', (e) => {
      const chip = e.target.closest('.legend-chip[data-civ-id]');
      if (!chip) return;
      const id = Number(chip.dataset.civId);
      if (Number.isFinite(id) && this.h.onSelectCiv) this.h.onSelectCiv(id, { source: 'legend', focus: true });
    });

    // mobile tabs & panel close buttons
    this.el.mobileTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('.mtab[data-tab]');
      if (!btn) return;
      this.setMobileTab(btn.dataset.tab, { notify: true });
    });
    document.querySelectorAll('[data-close-panel]').forEach((btn) => {
      btn.addEventListener('click', () => this.setMobileTab('map', { notify: true }));
    });

    // help modal
    this.el.helpModal.addEventListener('click', (e) => {
      if (e.target === this.el.helpModal) this.closeHelp();
    });
    this.el.btnHelpClose.addEventListener('click', () => this.closeHelp());
    this.el.btnHelpDone.addEventListener('click', () => this.closeHelp());
    document.addEventListener('keydown', (e) => this._onModalKeydown(e), true);
  }

  _isMobileViewport() {
    if (typeof this.h.isMobile === 'function') {
      try { return !!this.h.isMobile(); } catch (err) { /* fall through */ }
    }
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(max-width: 900px)').matches;
  }

  _onModalKeydown(e) {
    if (!this.state.modalOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.closeHelp();
      return;
    }
    if (e.key !== 'Tab') return;
    const dialog = this.el.helpDialog;
    if (!dialog) return;
    const focusables = Array.from(dialog.querySelectorAll('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'))
      .filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (focusables.length === 0) {
      e.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (!dialog.contains(active) || active === dialog) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  /* ── help modal ──────────────────────────────────────────────────────── */

  isModalOpen() {
    return this.state.modalOpen;
  }

  openHelp() {
    if (this.state.modalOpen) return;
    if (this._modalTimer) { clearTimeout(this._modalTimer); this._modalTimer = 0; }
    this._lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.state.modalOpen = true;
    this.el.helpModal.classList.remove('is-closing');
    this.el.helpDialog.classList.remove('is-closing');
    this.el.helpModal.hidden = false;
    if (this.el.app) this.el.app.inert = true;
    // 첫 포커스는 닫기 버튼(모달 내 첫 포커스 가능 요소)으로 — Tab 트랩이 자연스럽게 이어진다.
    requestAnimationFrame(() => {
      if (this.state.modalOpen) {
        (this.el.btnHelpClose || this.el.helpDialog).focus({ preventScroll: true });
      }
    });
  }

  closeHelp() {
    if (!this.state.modalOpen) return;
    this.state.modalOpen = false;
    if (this.el.app) this.el.app.inert = false;
    const modal = this.el.helpModal;
    const dialog = this.el.helpDialog;
    modal.classList.add('is-closing');
    dialog.classList.add('is-closing');
    if (this._modalTimer) clearTimeout(this._modalTimer);
    this._modalTimer = setTimeout(() => {
      this._modalTimer = 0;
      modal.hidden = true;
      modal.classList.remove('is-closing');
      dialog.classList.remove('is-closing');
      if (this._lastFocus && typeof this._lastFocus.focus === 'function' && document.contains(this._lastFocus)) {
        this._lastFocus.focus({ preventScroll: true });
      } else {
        this.el.btnHelp.focus({ preventScroll: true });
      }
      this._lastFocus = null;
    }, 180);
  }

  /* ── loading / fatal ─────────────────────────────────────────────────── */

  setLoading(show, text) {
    const el = this.el.mapLoading;
    if (!el) return;
    if (show) {
      if (text) this.el.mapLoadingText.textContent = text;
      el.classList.remove('is-hidden');
      el.removeAttribute('aria-hidden');
    } else {
      el.classList.add('is-hidden');
      el.setAttribute('aria-hidden', 'true');
    }
  }

  showFatal(message) {
    this.setLoading(false);
    if (this.el.fatalError) {
      this.el.fatalError.hidden = false;
      if (message) this.el.fatalMessage.textContent = message;
    }
  }

  hideFatal() {
    if (this.el.fatalError) this.el.fatalError.hidden = true;
  }

  setNewWorldBusy(busy) {
    const btn = this.el.btnNewWorld;
    if (!btn) return;
    btn.classList.toggle('is-busy', !!busy);
    btn.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  /* ── world reset ─────────────────────────────────────────────────────── */

  /** 새 세계 로드 직후 모든 UI 상태를 초기화한다. */
  resetForWorld(sim, world, seed) {
    this._sim = sim;
    this._eventsRef = Array.isArray(sim.events) ? sim.events : [];
    this._eventMap.clear();
    this._seenIds.clear();
    for (const ev of this._eventsRef) {
      this._eventMap.set(ev.id, ev);
      this._seenIds.add(ev.id);
    }
    this.state.filter = 'all';
    this.state.activeEventId = null;
    this.state.selectedCivId = null;
    this.state.activeTool = null;
    this.state.lastYear = null;
    this.state.lastEra = null;
    this.state.lastProv = null;
    this.state.lastProvMax = null;
    this.state.legendSig = '';
    this.state.eraSig = '';
    this.state.warSig = '';
    this.state.warNoteSig = '';
    this.state.canvasSummary = '';
    this.state.view = 'overview';
    this.state.civKey = null;
    this.state.civSigs = {};
    this.state.selectedEntity = null;
    this.state.entityKey = null;
    this.state.entitySigs = {};
    this.state.mobileTab = 'map';
    this.state.overviewBuilt = false;
    this._activeChronEl = null;
    this._rankEls.clear();
    this._ent = null;
    if (this.el.entityView) {
      this.el.entityView.hidden = true;
      this.el.entityView.innerHTML = '';
      this.el.entityView.className = 'view entity-view';
      delete this.el.entityView.dataset.state;
      delete this.el.entityView.dataset.kind;
      delete this.el.entityView.dataset.id;
      delete this.el.entityView.dataset.entityKey;
      delete this.el.entityView.dataset.statusKind;
    }
    this._world = world || null;
    this._seed = seed;
    this._archetype = this._resolveArchetype(world);
    this._syncFilterChips();
    this._syncMobileTabs('map');
    document.body.dataset.mobileTab = 'map';
    this.showToolBanner(null);
    this._clearToasts();
    this.hideMapTooltip();
    this._buildOverview();
    this.state.overviewBuilt = true;
    this._showOverview(true);
    this.el.panelScroll.scrollTop = 0;
    this._rebuildChronicle();
    this.el.chronScroll.scrollTop = 0;
  }

  _resolveArchetype(world) {
    const rawKey = world && typeof world.archetype === 'string' ? world.archetype.trim().toLowerCase() : '';
    const key = rawKey && Object.prototype.hasOwnProperty.call(WORLD_ARCHETYPE_BY_KEY, rawKey) ? rawKey : 'classic';
    const meta = WORLD_ARCHETYPE_BY_KEY[key] || WORLD_ARCHETYPE_BY_KEY.classic || null;
    const name = (world && typeof world.archetypeName === 'string' && world.archetypeName.trim())
      || (meta && meta.name)
      || '네 대륙의 세계';
    const desc = (world && typeof world.archetypeDesc === 'string' && world.archetypeDesc.trim())
      || (meta && meta.desc)
      || '';
    return { key, name, desc };
  }

  /* ── header / HUD ────────────────────────────────────────────────────── */

  updateHeader(sim, summary) {
    const year = Number.isFinite(sim.year) ? sim.year : 0;
    if (this.state.lastYear !== year) {
      this.state.lastYear = year;
      setText(this.el.yearNumber, String(year));
      setText(this.el.transportYear, formatYear(year));
    }
    const eraIdx = summary.topEra;
    if (this.state.lastEra !== eraIdx) {
      const changed = this.state.lastEra != null && this.state.lastEra !== eraIdx;
      this.state.lastEra = eraIdx;
      const era = ERAS[eraIdx] || ERAS[0];
      setText(this.el.eraName, era.name);
      this.el.eraBadge.title = `세계의 시대 — ${era.name}: ${era.summary}`;
      if (changed) {
        this.el.eraBadge.classList.remove('is-changed');
        void this.el.eraBadge.offsetWidth;
        this.el.eraBadge.classList.add('is-changed');
      }
    }
  }

  updateProvidence(sim, force = false) {
    const provRaw = Number(sim.providence);
    const prov = Math.max(0, Math.floor(Number.isFinite(provRaw) ? provRaw : 0));
    const maxRaw = Number(sim.maxProvidence);
    const max = Math.max(1, Math.round(Number.isFinite(maxRaw) ? maxRaw : MAX_PROVIDENCE));
    if (!force && this.state.lastProv === prov && this.state.lastProvMax === max) return;
    const prev = this.state.lastProv;
    this.state.lastProv = prov;
    this.state.lastProvMax = max;
    if (prev != null && prev !== prov && prov < prev) {
      const g = this.el.providenceGauge;
      g.classList.remove('is-spend');
      void g.offsetWidth;
      g.classList.add('is-spend');
    }
    setText(this.el.providenceCurrent, String(prov));
    setText(this.el.providenceMax, String(max));
    setWidth(this.el.providenceFill, (prov / max) * 100);
    this.el.providenceBar.setAttribute('aria-valuenow', String(prov));
    this.el.providenceBar.setAttribute('aria-valuemax', String(max));
    const regenRaw = Number(sim.providenceRegen);
    const regen = Number.isFinite(regenRaw) ? regenRaw : PROVIDENCE_REGEN;
    const full = prov >= max;
    this.el.providenceRegen.classList.toggle('is-full', full);
    setText(this.el.providenceRegenText, full ? '가득 참' : `+${formatRegen(regen)}/년`);
    this.el.providenceGauge.title = full
      ? `섭리 ${prov} / ${max} — 가득 찼습니다`
      : `섭리 ${prov} / ${max} — 해가 지날수록 매년 ${formatRegen(regen)}씩 회복됩니다`;
  }

  setPlayState(playing, speed) {
    this.el.playBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
    this.el.playBtn.setAttribute('aria-label', playing ? '일시정지' : '재생');
    this.el.playBtn.title = playing ? '일시정지 (Space)' : '재생 (Space)';
    this.el.playBtn.classList.toggle('is-playing', !!playing);
    this.el.playStatus.classList.toggle('is-live', !!playing);
    this.el.playStatus.classList.toggle('is-paused', !playing);
    setText(this.el.playStatusText, playing ? '관찰 중' : '일시정지');
    this.el.speedGroup.querySelectorAll('.speed-btn').forEach((btn) => {
      btn.setAttribute('aria-pressed', Number(btn.dataset.speed) === Number(speed) ? 'true' : 'false');
    });
    setText(this.el.transportSpeedLabel, `${speed}배속 · 초당 ${BASE_TICKS_PER_SECOND * speed}년`);
  }

  /* ── tools ───────────────────────────────────────────────────────────── */

  syncTools(sim, activeTool) {
    this.state.activeTool = activeTool ?? null;
    const prov = Math.floor(Number(sim && sim.providence) || 0);
    this.el.toolDock.querySelectorAll('.tool-btn').forEach((btn) => {
      const tool = INTERVENTIONS[btn.dataset.tool];
      if (!tool) return;
      const poor = prov < tool.cost;
      const active = activeTool === tool.id;
      btn.classList.toggle('is-poor', poor);
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      // 주의: 실제 disabled 로 만들지 않는다 — 눌렀을 때 "왜 안 되는지" 토스트로 알려주는 것이 계약.
      if (poor) {
        btn.dataset.poor = 'true';
        btn.setAttribute('aria-label', `${tool.name} — 섭리 부족, 필요 ${tool.cost}, 현재 ${prov}`);
      } else {
        delete btn.dataset.poor;
        btn.removeAttribute('aria-label');
      }
      btn.title = poor
        ? `섭리 부족 — ${tool.name}에는 섭리 ${tool.cost}이(가) 필요합니다 (현재 ${prov})`
        : `${tool.name} — ${tool.desc} (섭리 ${tool.cost})`;
    });
  }

  /** 활성 도구 배너 갱신. toolId=null 이면 숨김. */
  showToolBanner(toolId) {
    const banner = this.el.toolBanner;
    const stage = this.el.mapStage;
    if (!banner || !stage) return;
    const tool = toolId ? INTERVENTIONS[toolId] : null;
    if (!tool) {
      banner.hidden = true;
      banner.classList.remove('is-leaving');
      stage.classList.remove('has-tool');
      return;
    }
    banner.style.setProperty('--tool-color', tool.color || '#e8c37a');
    this.el.toolBannerIcon.innerHTML = icon(TOOL_ICON[tool.id] || 'spark');
    setText(this.el.toolBannerTitle, tool.name);
    setText(this.el.toolBannerHint, tool.hint || tool.desc || '지도에서 대상을 선택하세요.');
    banner.hidden = false;
    stage.classList.add('has-tool');
  }

  /* ── toasts ──────────────────────────────────────────────────────────── */

  toast(message, kind = 'info', opts = {}) {
    const container = this.el.toastContainer;
    if (!container) return;
    const { title = '', duration } = opts;
    const k = ['success', 'error', 'info', 'warning'].includes(kind) ? kind : 'info';
    // cap visible toasts at 3: drop the oldest instantly
    while (container.children.length >= 3) {
      this._dismissToast(container.firstElementChild, true);
    }
    const el = document.createElement('div');
    el.className = 'toast';
    el.dataset.kind = k;
    el.setAttribute('role', k === 'error' ? 'alert' : 'status');
    const ic = k === 'success' ? 'check' : k === 'error' ? 'x-circle' : k === 'warning' ? 'alert' : 'info';
    el.innerHTML = `
      ${icon(ic)}
      <div class="toast-body">
        ${title ? `<span class="toast-title">${escapeHtml(title)}</span>` : ''}
        <p class="toast-msg">${escapeHtml(message)}</p>
      </div>
      <button class="toast-close" type="button" aria-label="알림 닫기">${icon('close')}</button>
    `;
    const ttl = duration ?? (k === 'error' ? 4800 : k === 'success' ? 3600 : 3900);
    el._timer = setTimeout(() => this._dismissToast(el), ttl);
    el.querySelector('.toast-close').addEventListener('click', () => this._dismissToast(el, true));
    container.appendChild(el);
    this.announce(title ? `${title}: ${message}` : message);
  }

  _dismissToast(el, immediate = false) {
    if (!el) return;
    clearTimeout(el._timer);
    if (el._dismissed) {
      // 이미 사라지는 중인 토스트라도 즉시 제거 요청이면 바로 DOM 에서 뺀다 (상한 유지 무한루프 방지)
      if (immediate) el.remove();
      return;
    }
    el._dismissed = true;
    if (immediate) { el.remove(); return; }
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 300);
  }

  _clearToasts() {
    if (this.el.toastContainer) this.el.toastContainer.innerHTML = '';
  }

  announce(text) {
    const el = this.el.announcer;
    if (!el) return;
    el.textContent = '';
    // 다음 프레임에 넣어 스크린리더가 변경을 감지하도록 함
    setTimeout(() => { el.textContent = String(text || ''); }, 30);
  }

  /* ── map tooltip ─────────────────────────────────────────────────────── */

  showMapTooltip(html) {
    const tip = this.el.mapTooltip;
    if (!tip) return;
    tip.innerHTML = html;
    tip.hidden = false;
  }

  positionMapTooltip(px, py) {
    const tip = this.el.mapTooltip;
    const stage = this.el.mapStage;
    if (!tip || tip.hidden || !stage) return;
    const sr = stage.getBoundingClientRect();
    const originX = sr.left + stage.clientLeft;
    const originY = sr.top + stage.clientTop;
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const pad = 8;

    // 오버레이(도크/배너)를 피해 툴팁이 놓일 수 있는 경계 — 하단 독(데스크톱·세로 모바일)과
    // 오른쪽 세로 팔레트(가로 모바일)를 모두 처리한다.
    let minL = pad;
    let maxR = sw - pad;
    let minT = pad;
    let maxB = sh - pad;
    const dockWrap = this.el.dockWrap;
    if (dockWrap) {
      const dr = dockWrap.getBoundingClientRect();
      const dl = dr.left - originX;
      const dt = dr.top - originY;
      if (dr.width > 0.5 && dr.height > 0.5) {
        const sideColumn = dl > sw * 0.6 && dr.height > dr.width;
        if (sideColumn) maxR = Math.min(maxR, dl - 8);
        else maxB = Math.min(maxB, dt - 8);
      }
    }
    let bannerBox = null;
    const banner = this.el.toolBanner;
    if (banner && !banner.hidden) {
      const br = banner.getBoundingClientRect();
      if (br.width > 0.5 && br.height > 0.5) {
        bannerBox = { l: br.left - originX, t: br.top - originY, r: br.right - originX, b: br.bottom - originY };
      }
    }

    let left = px + 16;
    if (left + tw > maxR) left = px - tw - 16;
    left = clamp(left, minL, Math.max(minL, maxR - tw));
    let top = py + 16;
    if (top + th > maxB) top = py - th - 14;
    if (top + th > maxB) top = maxB - th;
    top = clamp(top, minT, Math.max(minT, Math.min(maxB - th, sh - pad - th)));
    // 가로 모바일: 왼쪽 여백의 배너와 겹치면 배너 오른쪽으로 밀어낸다
    if (bannerBox) {
      const hit = !(left + tw <= bannerBox.l - 4 || left >= bannerBox.r + 4 || top + th <= bannerBox.t - 4 || top >= bannerBox.b + 4);
      if (hit) {
        const tryLeft = bannerBox.r + 8;
        if (tryLeft + tw <= maxR) left = tryLeft;
      }
    }
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  hideMapTooltip() {
    if (this.el.mapTooltip) this.el.mapTooltip.hidden = true;
  }

  /* ── chronicle ───────────────────────────────────────────────────────── */

  _findEvent(rawId) {
    if (rawId == null) return null;
    const num = Number(rawId);
    if (this._eventMap.has(num)) return this._eventMap.get(num);
    if (this._eventMap.has(rawId)) return this._eventMap.get(rawId);
    return null;
  }

  _civInfo(civId) {
    if (civId == null || !this._sim || !Array.isArray(this._sim.civs)) return null;
    const civ = this._sim.civs.find((c) => c && c.id === civId) || this._sim.civs[civId];
    if (!civ) return null;
    return { name: civ.name || '문명', color: (civ.color && civ.color.main) || '#8fa3ad' };
  }

  _onCivIdOfEvent(ev) {
    if (!ev) return null;
    if (ev.civId != null) return ev.civId;
    if (Array.isArray(ev.involved) && ev.involved.length) return ev.involved[0];
    return null;
  }

  _syncFilterChips() {
    this.el.chronicleFilters.querySelectorAll('.chip').forEach((chip) => {
      const active = chip.dataset.filter === this.state.filter;
      chip.classList.toggle('is-active', active);
      chip.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  setFilter(filterId) {
    if (!CHRONICLE_FILTERS.some((f) => f.id === filterId)) filterId = 'all';
    if (this.state.filter === filterId) return;
    this.state.filter = filterId;
    this._syncFilterChips();
    this._rebuildChronicle();
    this.el.chronScroll.scrollTop = 0;
  }

  _rebuildChronicle() {
    const list = this.el.chronicleList;
    const evs = this._eventsRef || [];
    const frag = document.createDocumentFragment();
    let count = 0;
    for (let i = evs.length - 1; i >= 0 && count < INITIAL_CHRONICLE; i -= 1) {
      const ev = evs[i];
      if (!matchesFilter(ev, this.state.filter)) continue;
      frag.appendChild(this._createChronicleItem(ev, false, 0));
      count += 1;
    }
    list.replaceChildren(frag);
    // 초기 로드에서도 오래된 항목이 140개를 넘지 않도록
    while (list.children.length > MAX_CHRONICLE_DOM) list.removeChild(list.lastElementChild);
    this._updateChronicleMeta();
  }

  _createChronicleItem(ev, isNew, orderIndex) {
    const meta = EVENT_META[ev.type] || { label: ev.type || '사건', color: '#8fa3ad' };
    const imp = Number(ev.importance) || 1;
    const li = document.createElement('li');
    li.className = 'chron-item'
      + (imp >= 3 ? ' is-major' : imp === 2 ? ' is-important' : '');
    li.dataset.eventId = String(ev.id);
    const active = this.state.activeEventId != null && String(this.state.activeEventId) === String(ev.id);
    if (active) li.classList.add('is-active');
    const civId = this._onCivIdOfEvent(ev);
    const civ = civId != null ? this._civInfo(civId) : null;
    const evColor = meta.color || '#8fa3ad';
    const iconName = EVENT_ICON[ev.type] || 'spark';
    const style = isNew ? ` style="--enter-delay:${Math.min(orderIndex, 6) * 45}ms"` : '';
    li.innerHTML = `
      <button class="chron-btn${isNew ? ' is-new' : ''}" type="button" data-event-id="${escapeHtml(String(ev.id))}"${style}>
        <span class="chron-mark" style="--ev:${escapeHtml(evColor)}" aria-hidden="true">${icon(iconName)}</span>
        <span class="chron-body">
          <span class="chron-meta">
            <span class="chron-year">${escapeHtml(formatYear(ev.year))}</span>
            <span class="chron-tag" style="--ev:${escapeHtml(evColor)}">${escapeHtml(meta.label || '사건')}</span>
            <span class="chron-flag">대사건</span>
            ${civ ? `<span class="chron-civ"><i style="--c:${escapeHtml(civ.color)}"></i>${escapeHtml(civ.name)}</span>` : ''}
          </span>
          <strong class="chron-title">${escapeHtml(ev.title || '이름 없는 사건')}</strong>
          <span class="chron-text">${escapeHtml(ev.text || '')}</span>
        </span>
      </button>
    `;
    return li;
  }

  _setActiveChronItem(li) {
    if (this._activeChronEl) this._activeChronEl.classList.remove('is-active');
    this._activeChronEl = li || null;
    if (li) {
      li.classList.add('is-active');
      this.state.activeEventId = li.dataset.eventId;
    } else {
      this.state.activeEventId = null;
    }
  }

  _updateChronicleMeta() {
    const total = (this._eventsRef || []).length;
    const shown = this.el.chronicleList.children.length;
    setText(this.el.chronicleCount, `총 ${total.toLocaleString('ko-KR')}건`);
    if (this.state.filter === 'all') {
      this.el.chronicleShowing.hidden = true;
    } else {
      this.el.chronicleShowing.hidden = false;
      setText(this.el.chronicleShowing, `${FILTER_LABEL[this.state.filter] || this.state.filter} · ${shown}건 표시`);
    }
    const empty = shown === 0;
    this.el.chronicleEmpty.hidden = !empty;
    if (empty) {
      setText(
        this.el.chronicleEmptyText,
        this.state.filter === 'all' || total === 0
          ? '아직 기록된 사건이 없습니다. 시간이 흐르면 이야기가 쌓입니다.'
          : `‘${FILTER_LABEL[this.state.filter] || this.state.filter}’ 분류의 기록이 아직 없습니다.`,
      );
    }
    setText(this.el.mtabChronicleCount, total > 999 ? '999+' : String(total));
  }

  /**
   * 새 사건을 연대기에 정확히 한 번씩 추가한다.
   * @param {object[]} newEvents 시간순(오래된 → 최신) 배열
   */
  addEvents(newEvents, sim) {
    if (sim) {
      this._sim = sim;
      this._eventsRef = Array.isArray(sim.events) ? sim.events : this._eventsRef;
    }
    const list = this.el.chronicleList;
    const scroller = this.el.chronScroll;
    const atTop = scroller.scrollTop <= 6;
    const prevTop = scroller.scrollTop;
    const prevH = scroller.scrollHeight;

    let added = 0;
    let order = 0;
    for (const ev of newEvents || []) {
      if (!ev) continue;
      if (this._seenIds.has(ev.id)) continue;
      this._seenIds.add(ev.id);
      this._eventMap.set(ev.id, ev);
      if (!matchesFilter(ev, this.state.filter)) continue;
      const li = this._createChronicleItem(ev, true, order);
      list.insertBefore(li, list.firstChild);
      added += 1;
      order += 1;
    }
    while (list.children.length > MAX_CHRONICLE_DOM) list.removeChild(list.lastElementChild);

    if (added > 0 && !atTop) {
      const delta = scroller.scrollHeight - prevH;
      scroller.scrollTop = prevTop + Math.max(0, delta);
    } else if (added > 0) {
      scroller.scrollTop = 0;
    }
    this._updateChronicleMeta();
  }

  /* ── overview (world summary) ────────────────────────────────────────── */

  _buildOverview() {
    const view = this.el.overviewView;
    view.innerHTML = `
      <div class="stat-grid">
        <div class="stat-tile"><span class="stat-ico">${icon('users')}</span><span class="stat-label">생존 문명</span><strong class="stat-value" data-ov="civs">–</strong></div>
        <div class="stat-tile"><span class="stat-ico">${icon('globe')}</span><span class="stat-label">세계 인구</span><strong class="stat-value" data-ov="pop">–</strong></div>
        <div class="stat-tile"><span class="stat-ico">${icon('city')}</span><span class="stat-label">도시 수</span><strong class="stat-value" data-ov="cities">–</strong></div>
        <div class="stat-tile" data-ov="warsTile"><span class="stat-ico">${icon('swords')}</span><span class="stat-label">진행 중 전쟁</span><strong class="stat-value" data-ov="wars">–</strong></div>
      </div>
      <section class="ov-section">
        <h3 class="sec-title"><span>시대 분포</span><span class="sec-note" data-ov="eraNote"></span></h3>
        <div class="era-bar" data-ov="eraBar" role="img" aria-label="시대별 문명 분포"></div>
        <div class="era-legend" data-ov="eraLegend"></div>
      </section>
      <section class="ov-section">
        <h3 class="sec-title"><span>강대국 순위</span><span class="sec-note">국력 순 · 클릭해 관찰</span></h3>
        <ol class="rank-list" data-ov="ranking"></ol>
      </section>
      <section class="ov-section">
        <h3 class="sec-title"><span>전쟁 현황</span><span class="sec-note" data-ov="warNote"></span></h3>
        <div data-ov="warsBox"></div>
      </section>
      <p class="ov-foot">${icon('info')}<span>세계 유형 <strong data-ov="worldType"></strong> · 시드 <strong data-ov="seed"></strong> · 주소를 복사하면 같은 세계를 다시 볼 수 있습니다.</span></p>
    `;
    const q = (k) => view.querySelector(`[data-ov="${k}"]`);
    this._ov = {
      civs: q('civs'), pop: q('pop'), cities: q('cities'), wars: q('wars'), warsTile: q('warsTile'),
      eraNote: q('eraNote'), eraBar: q('eraBar'), eraLegend: q('eraLegend'),
      ranking: q('ranking'), warNote: q('warNote'), warsBox: q('warsBox'), seed: q('seed'),
      worldType: q('worldType'),
    };
    if (this._ov.worldType) {
      const arch = this._archetype || null;
      this._ov.worldType.textContent = arch && arch.name ? arch.name : '—';
      this._ov.worldType.title = arch && arch.desc ? arch.desc : '';
    }
    this.state.eraSig = '';
    this.state.warSig = '';
    this.state.warNoteSig = '';
    this.state.rankEmpty = false;
  }

  _updateOverview(sim, summary) {
    const ov = this._ov;
    if (!ov || !ov.civs) return;
    const active = summary.activeList;

    setText(ov.civs, String(summary.activeCount));
    setText(ov.pop, formatNumber(summary.totalPop));
    ov.pop.title = `세계 인구 ${Math.round(summary.totalPop).toLocaleString('ko-KR')}명`;
    setText(ov.cities, String(Math.round(summary.totalCities)));
    setText(ov.wars, String(summary.warsCount));
    if (ov.warsTile) ov.warsTile.classList.toggle('is-alert', summary.warsCount > 0);
    setText(ov.seed, String(this._seed ?? (sim.world && sim.world.seed) ?? '—'));
    if (ov.worldType) {
      const arch = this._archetype || { name: '—', desc: '' };
      setText(ov.worldType, arch.name || '—');
      const desc = arch.desc || '';
      if (ov.worldType.title !== desc) ov.worldType.title = desc;
    }

    /* 시대 분포 */
    const counts = summary.eraCounts;
    const totalCivs = counts.reduce((a, b) => a + b, 0);
    const eraSig = counts.join(',');
    if (eraSig !== this.state.eraSig) {
      this.state.eraSig = eraSig;
      const segs = [];
      const legend = [];
      for (let i = 0; i < ERAS.length; i += 1) {
        if (!counts[i]) continue;
        const era = ERAS[i];
        const col = ERA_COLORS[i] || '#54b7a9';
        segs.push(`<span class="era-seg" style="flex:${counts[i]} 1 0;--ec:${col}" title="${escapeHtml(era.name)} · 문명 ${counts[i]}개"></span>`);
        legend.push(`<span class="era-legend-item" style="--ec:${col}"><i></i>${escapeHtml(era.name)} <b>${counts[i]}</b></span>`);
      }
      ov.eraBar.innerHTML = totalCivs > 0 ? segs.join('') : '';
      ov.eraLegend.innerHTML = totalCivs > 0 ? legend.join('') : '<span class="era-legend-empty">생존한 문명이 없습니다.</span>';
      const eraName = (ERAS[summary.topEra] || ERAS[0]).name;
      const parts = [];
      for (let i = ERAS.length - 1; i >= 0; i -= 1) if (counts[i]) { parts.push(`${ERAS[i].name} ${counts[i]}`); }
      ov.eraBar.setAttribute('aria-label', `시대별 문명 분포: ${parts.join(', ') || '없음'}`);
      setText(ov.eraNote, `가장 앞선 시대 · ${eraName}`);
    }

    /* 강대국 순위 (keyed diff: 버튼을 재사용해 클릭이 끊기지 않게) */
    const ranked = active.slice().sort((a, b) => {
      const dp = (Number(b.power) || 0) - (Number(a.power) || 0);
      if (Math.abs(dp) > 1e-6) return dp;
      const dpop = (Number(b.pop) || 0) - (Number(a.pop) || 0);
      if (Math.abs(dpop) > 1e-6) return dpop;
      return (a.id ?? 0) - (b.id ?? 0);
    });
    if (ranked.length === 0) {
      if (!this.state.rankEmpty) {
        this.state.rankEmpty = true;
        ov.ranking.innerHTML = `<li class="peace-note">${icon('peace')}<span>생존한 문명이 없습니다. 시간이 흐르면 어딘가에서 새로운 씨앗이 움트리기를 기다리는 중입니다.</span></li>`;
      }
    } else {
      if (this.state.rankEmpty) {
        this.state.rankEmpty = false;
        ov.ranking.innerHTML = '';
      }
      const maxPower = Math.max(1, ...ranked.map((c) => Math.max(0, Number(c.power) || 0)));
      const seen = new Set();
      ranked.forEach((civ, idx) => {
        let li = this._rankEls.get(civ.id);
        if (!li) {
          li = document.createElement('li');
          li.className = 'rank-item';
          li.innerHTML = `
            <button class="rank-btn" type="button" data-civ-id="${escapeHtml(String(civ.id))}" title="클릭해 관찰하기">
              <span class="rank-no"></span>
              <span class="rank-body">
                <span class="rank-top">
                  <i class="civ-dot"></i>
                  <strong class="rank-name"></strong>
                  <span class="rank-era"></span>
                  <span class="rank-war" hidden>${icon('swords')}</span>
                  <span class="rank-crisis" hidden>위기</span>
                  <span class="rank-pop"></span>
                </span>
                <span class="rank-bar"><span class="rank-fill"></span></span>
              </span>
            </button>`;
          li._r = {
            btn: li.querySelector('.rank-btn'),
            no: li.querySelector('.rank-no'),
            dot: li.querySelector('.civ-dot'),
            name: li.querySelector('.rank-name'),
            era: li.querySelector('.rank-era'),
            war: li.querySelector('.rank-war'),
            crisis: li.querySelector('.rank-crisis'),
            pop: li.querySelector('.rank-pop'),
            fill: li.querySelector('.rank-fill'),
          };
          this._rankEls.set(civ.id, li);
        }
        const r = li._r;
        const color = (civ.color && civ.color.main) || '#8fa3ad';
        setText(r.no, String(idx + 1));
        r.dot.style.setProperty('--c', color);
        setText(r.name, civ.name || `문명 ${civ.id}`);
        setText(r.era, (ERAS[civ.era] || ERAS[0]).name);
        const atWar = Array.isArray(civ.wars) && civ.wars.length > 0;
        const inCrisis = civ.inCrisis === true;
        r.war.hidden = !atWar;
        r.war.title = atWar ? `전쟁 중 — ${civ.wars.length}개 전선` : '';
        r.crisis.hidden = !inCrisis;
        r.crisis.title = inCrisis ? '분열 위기 — 안정도가 무너져 도시들이 반란으로 이탈할 수 있습니다' : '';
        setText(r.pop, `인구 ${formatNumber(civ.pop || 0)}`);
        setWidth(r.fill, (Math.max(0, Number(civ.power) || 0) / maxPower) * 100);
        r.fill.style.setProperty('--c', color);
        li.classList.toggle('is-selected', this.state.selectedCivId === civ.id);
        r.btn.title = `${civ.name} — ${(ERAS[civ.era] || ERAS[0]).name}${atWar ? ` · 전쟁 중(${civ.wars.length}개 전선)` : ''}${inCrisis ? ' · 분열 위기' : ''} · 국력 ${formatNumber(civ.power || 0)} · 클릭해 관찰 (두 번 클릭하면 수도로 이동)`;
        r.btn.setAttribute('aria-label', `${idx + 1}위 ${civ.name}, ${(ERAS[civ.era] || ERAS[0]).name}, 국력 ${formatNumber(civ.power || 0)}, 인구 ${formatNumber(civ.pop || 0)}${atWar ? ', 전쟁 중' : ''}${inCrisis ? ', 분열 위기' : ''}`);
        if (ov.ranking.children[idx] !== li) ov.ranking.insertBefore(li, ov.ranking.children[idx] || null);
        seen.add(civ.id);
      });
      for (const [id, li] of this._rankEls) {
        if (!seen.has(id)) { li.remove(); this._rankEls.delete(id); }
      }
    }

    /* 전쟁 현황 */
    const wars = summary.wars || [];
    const warNote = wars.length > 0 ? `${wars.length}건 진행 중` : '평화';
    if (warNote !== this.state.warNoteSig) {
      this.state.warNoteSig = warNote;
      setText(ov.warNote, warNote);
    }
    const warSig = wars.map((w) => `${w.a}-${w.b}-${Math.round(Number(w.years) || 0)}-${Math.sign(Number(w.score) || 0)}`).join('|');
    if (warSig !== this.state.warSig) {
      this.state.warSig = warSig;
      if (wars.length === 0) {
        ov.warsBox.innerHTML = `<div class="peace-note">${icon('peace')}<span>지금 벌어지는 전쟁이 없습니다. 세계는 잠시 평화롭습니다.</span></div>`;
      } else {
        const shown = wars.slice(0, 4);
        const rows = shown.map((w) => {
          const ca = sim.getCiv ? sim.getCiv(w.a) : (sim.civs || [])[w.a];
          const cb = sim.getCiv ? sim.getCiv(w.b) : (sim.civs || [])[w.b];
          const score = Number(w.score) || 0;
          let stateText = '팽팽';
          if (score > 0.5) stateText = `${ca ? ca.name : '공격측'} 우세`;
          else if (score < -0.5) stateText = `${cb ? cb.name : '수비측'} 우세`;
          return `<div class="war-row">
            ${icon('swords')}
            <span class="war-names"><b>${escapeHtml(ca ? ca.name : `문명 ${w.a}`)}</b><span class="war-lead">대</span><b>${escapeHtml(cb ? cb.name : `문명 ${w.b}`)}</b></span>
            <span class="war-state">${escapeHtml(stateText)}</span>
            <span class="war-years">${Math.round(Number(w.years) || 0)}년째</span>
          </div>`;
        });
        if (wars.length > shown.length) rows.push(`<div class="city-more">그 외 ${wars.length - shown.length}건의 전쟁이 더 있습니다.</div>`);
        ov.warsBox.innerHTML = `<div class="war-list">${rows.join('')}</div>`;
      }
    }
  }

  /* ── civ card ────────────────────────────────────────────────────────── */

  setSelectedCiv(civId, sim) {
    if (sim) this._sim = sim;
    // 문명 카드/총람으로 전환하면 엔티티 인스펙터 선택은 해제된다.
    if (this.state.selectedEntity != null || this.state.entityKey != null) {
      this.state.selectedEntity = null;
      this.state.entityKey = null;
      this.state.entitySigs = {};
    }
    const prev = this.state.selectedCivId;
    this.state.selectedCivId = civId ?? null;
    if (civId == null) {
      this._showOverview(false);
    } else {
      const civ = this._getCiv(civId);
      if (!civ) {
        this.state.selectedCivId = null;
        this._showOverview(false);
      } else {
        this._showCivView(civ, prev !== civId);
      }
    }
    // update selected highlight in ranking rows if already built
    for (const [id, li] of this._rankEls) li.classList.toggle('is-selected', id === this.state.selectedCivId);
    if (prev !== this.state.selectedCivId) {
      this._updateFlowLegendNow();
    }
  }

  _getCiv(civId) {
    return this._civById(this._sim, civId);
  }

  /** sim.civs[id] 를 우선 조회하고, 없으면 getCiv/find 로 방어적으로 찾는다. */
  _civById(sim, civId) {
    if (!sim || civId == null) return null;
    const id = Number(civId);
    if (!Number.isFinite(id)) return null;
    if (Array.isArray(sim.civs)) {
      const indexed = sim.civs[id];
      if (indexed && (indexed.id == null || Number(indexed.id) === id)) return indexed;
    }
    if (typeof sim.getCiv === 'function') {
      try {
        const c = sim.getCiv(id);
        if (c) return c;
      } catch (err) { /* ignore */ }
    }
    if (Array.isArray(sim.civs)) {
      const found = sim.civs.find((c) => c && Number(c.id) === id);
      if (found) return found;
    }
    return null;
  }

  /**
   * 땅과 백성을 실제로 이어받은 나라 id 목록(숫자 정규화·중복 제거).
   * heirIds 를 우선 사용하고, 필드가 없는 이전 시뮬레이션/스냅샷은 successorIds 로 하위 호환한다.
   * (새 후계 국가: heirIds === successorIds / 이웃 흡수: successorIds [] + heirIds [이웃 id들] / 정복·분열: [])
   */
  _heirIds(civ) {
    if (!civ) return [];
    const raw = Array.isArray(civ.heirIds) ? civ.heirIds : (Array.isArray(civ.successorIds) ? civ.successorIds : []);
    const out = [];
    for (const v of raw) {
      if (v == null || v === '') continue;
      const id = Number(v);
      if (Number.isInteger(id) && id >= 0 && !out.includes(id)) out.push(id);
    }
    return out;
  }

  /** 하위 호환 별칭. */
  _successorIds(civ) {
    return this._heirIds(civ);
  }

  _showOverview(resetScroll = true) {
    if (!this.state.overviewBuilt) {
      this._buildOverview();
      this.state.overviewBuilt = true;
    }
    const wasCiv = this.state.view === 'civ';
    const wasEntity = this.state.view === 'entity';
    this.el.civView.hidden = true;
    if (this.el.entityView) this.el.entityView.hidden = true;
    this.el.overviewView.hidden = false;
    setText(this.el.overviewTitle, '세계 총람');
    this.state.view = 'overview';
    if ((resetScroll && wasCiv) || wasEntity) this.el.panelScroll.scrollTop = 0;
  }

  _showCivView(civ, selectionChanged) {
    const wasView = this.state.view;
    this.el.overviewView.hidden = true;
    if (this.el.entityView) this.el.entityView.hidden = true;
    this.el.civView.hidden = false;
    setText(this.el.overviewTitle, '문명 관찰');
    this.state.view = 'civ';
    if (selectionChanged || wasView !== 'civ' || this.state.civKey !== civ.id) {
      this._buildCivView(civ);
      this.el.panelScroll.scrollTop = 0;
    }
  }

  _buildCivView(civ) {
    const view = this.el.civView;
    this.state.civKey = civ.id;
    this.state.civSigs = {};
    view.classList.toggle('is-dead', !civ.alive);
    view.innerHTML = `
      <section class="civ-hero">
        <div class="civ-emblem" data-f="emblem"><span data-f="emblemText">?</span></div>
        <div class="civ-hero-text">
          <div class="civ-hero-top">
            <h3 class="civ-name" data-f="name"></h3>
            <span class="civ-status-badge" data-f="status"></span>
          </div>
          <div class="civ-sub">
            <span class="civ-lineage-badge" data-f="lineageBadge" hidden></span>
            <span class="civ-trait" data-f="trait"></span>
            <span class="civ-colorname"><i data-f="colorDot"></i><span data-f="colorNameText"></span></span>
          </div>
          <p class="civ-life" data-f="life"></p>
        </div>
        <button class="civ-deselect" type="button" data-action="deselect" aria-label="문명 선택 해제" title="선택 해제 — 세계 총람으로">${icon('close')}</button>
      </section>
      <div class="civ-death" data-f="death" hidden>
        ${icon('decline')}
        <div class="civ-death-body"><strong>멸망함</strong><span data-f="deathLine"></span></div>
      </div>
      <section class="civ-legacy" data-f="legacy" aria-label="땅과 백성의 계승" hidden>
        <div class="civ-legacy-head">
          <span class="civ-legacy-ico" aria-hidden="true">${icon('seed')}</span>
          <div class="civ-legacy-body">
            <strong class="civ-legacy-title">땅과 백성은 이어졌습니다</strong>
            <span class="civ-legacy-note" data-f="legacyNote"></span>
          </div>
        </div>
        <div class="civ-legacy-chips" data-f="legacyChips" role="group" aria-label="땅과 백성을 이어받은 나라"></div>
      </section>
      <div class="civ-badges" data-f="badges"></div>
      <section class="civ-block">
        <div class="block-head"><span class="block-label">${icon('spark')}시대</span><strong class="era-strong" data-f="eraName"></strong></div>
        <p class="era-desc" data-f="eraDesc"></p>
        <div class="meter-row">
          <div class="meter-head"><span>${icon('tech')}기술</span><span><strong data-f="techValue"></strong><em data-f="techNext"></em></span></div>
          <div class="meter"><span class="meter-fill" data-f="techFill"></span></div>
        </div>
      </section>
      <div class="stat-grid civ-stats">
        <div class="stat-tile"><span class="stat-ico">${icon('users')}</span><span class="stat-label">인구</span><strong class="stat-value"><span data-f="pop"></span></strong></div>
        <div class="stat-tile"><span class="stat-ico">${icon('flag')}</span><span class="stat-label">영토</span><strong class="stat-value"><span data-f="land"></span><small>타일</small></strong></div>
        <div class="stat-tile"><span class="stat-ico">${icon('city')}</span><span class="stat-label">도시</span><strong class="stat-value"><span data-f="cityCount"></span><small>곳</small></strong></div>
        <div class="stat-tile"><span class="stat-ico">${icon('bolt')}</span><span class="stat-label">국력</span><strong class="stat-value"><span data-f="power"></span></strong></div>
      </div>
      <section class="civ-block">
        <div class="meter-row">
          <div class="meter-head"><span>${icon('culture')}문화</span><span><strong data-f="cultureValue"></strong><em data-f="cultureNote"></em></span></div>
          <div class="meter"><span class="meter-fill is-culture" data-f="cultureFill"></span></div>
        </div>
        <div class="meter-row">
          <div class="meter-head"><span>${icon('stability')}안정</span><span><strong data-f="stabilityValue"></strong><em data-f="stabilityNote"></em></span></div>
          <div class="meter"><span class="meter-fill is-stability" data-f="stabilityFill"></span></div>
        </div>
      </section>
      <section class="civ-block" data-f="warsBlock">
        <h4 class="block-title">${icon('swords')}교전 중인 전쟁<span class="block-count" data-f="warsCount"></span></h4>
        <div data-f="warsBox"></div>
      </section>
      <section class="civ-block">
        <h4 class="block-title">${icon('city')}도시<span class="block-count" data-f="citiesCount"></span></h4>
        <ul class="city-list" data-f="cityList"></ul>
      </section>
      <section class="civ-block">
        <h4 class="block-title">${icon('chronicle')}최근 관련 사건</h4>
        <ul class="civ-event-list" data-f="eventList"></ul>
      </section>
      <div class="civ-actions">
        <button class="btn btn-gold" type="button" data-action="focus-capital">${icon('target')}수도로 시선 이동</button>
        <button class="btn btn-ghost" type="button" data-action="deselect">${icon('arrow-left')}총람으로</button>
      </div>
    `;
    const f = {};
    view.querySelectorAll('[data-f]').forEach((el) => { f[el.dataset.f] = el; });
    f.view = view;
    f.actions = view.querySelector('.civ-actions');
    this._civ = { f };
  }

  _updateCivView(sim, civ) {
    if (!this._civ || this.state.civKey !== civ.id) {
      this._buildCivView(civ);
    }
    const f = this._civ.f;
    const col = civ.color || {};
    const main = col.main || '#e8b454';
    const alive = !!civ.alive;

    /* identity */
    setText(f.name, civ.name || `문명 ${civ.id}`);
    f.name.title = `${civ.name || ''} — ${(ERAS[civ.era] || ERAS[0]).name}`;
    f.emblem.style.setProperty('--c', main);
    f.emblem.style.setProperty('--c-bright', col.bright || main);
    f.emblem.style.setProperty('--c-dark', col.dark || main);
    setText(f.emblemText, String(civ.name || '?').trim().charAt(0) || '?');
    setText(f.trait, civ.traitLabel || '기질 미상');
    f.colorDot.style.setProperty('--c', main);
    setText(f.colorNameText, civ.colorName ? `${civ.colorName} 계열` : '색 미상');

    setText(f.status, alive ? '생존' : '멸망함');
    f.status.classList.toggle('is-dead', !alive);
    f.view.classList.toggle('is-dead', !alive);

    const born = Number.isFinite(civ.bornYear) ? formatYear(civ.bornYear) : '건국 연도 미상';
    if (alive) {
      setText(f.life, `${born} 건국`);
      f.death.hidden = true;
    } else {
      const died = Number.isFinite(civ.diedYear) ? formatYear(civ.diedYear) : '연도 미상';
      setText(f.life, `${born} 건국 · ${died} 멸망`);
      f.death.hidden = false;
      setText(f.deathLine, `${formatCause(civ.causeOfDeath)} · ${died}`);
    }

    /* lineage badge: 살아 있는 후계 문명이면 옛 문명 이름을 명시 */
    const predId = civ.predecessorId != null ? Number(civ.predecessorId) : NaN;
    const pred = alive && Number.isFinite(predId) ? this._civById(sim, predId) : null;
    const predName = pred ? (pred.name || `문명 ${predId}`) : '';
    const predColor = pred && pred.color && pred.color.main ? pred.color.main : '#54b7a9';
    const lineageSig = pred ? `${predId}|${predName}|${predColor}` : '';
    if (this.state.civSigs.lineage !== lineageSig) {
      this.state.civSigs.lineage = lineageSig;
      if (pred) {
        f.lineageBadge.innerHTML = `${icon('split')}<span>${escapeHtml(predName)}의 후계</span>`;
        f.lineageBadge.style.setProperty('--lc', predColor);
        f.lineageBadge.title = `옛 문명 ‘${predName}’의 땅과 백성을 이어받은 후계 문명입니다`;
        f.lineageBadge.hidden = false;
      } else {
        f.lineageBadge.innerHTML = '';
        f.lineageBadge.removeAttribute('title');
        f.lineageBadge.hidden = true;
      }
    }

    /* legacy: 멸망한 문명의 땅과 백성을 이어받은 나라 안내
     *  - 새 후계 국가(heirIds === successorIds): "후계" 표시
     *  - 상한 포화 시 국경을 맞댄 이웃 문명의 흡수(heirIds = 이웃 id들, successorIds = []): "이웃 흡수" 표시
     *  - 흡수한 이웃이 그 뒤에 멸망했어도 sim.civs 에 남아 있으므로 이름/색/클릭 이동이 그대로 동작한다. */
    const successorIds = Array.isArray(civ.successorIds) ? civ.successorIds.map((v) => Number(v)).filter((v) => Number.isInteger(v)) : [];
    const heirs = (!alive ? this._heirIds(civ) : []).map((id) => {
      const hc = this._civById(sim, id);
      // 새 후계 국가: successorIds 에 포함 / predecessorId 가 이 문명을 가리킴. 흡수한 이웃: 둘 다 아님.
      const isSuccessor = successorIds.includes(id)
        || (successorIds.length === 0 && !!(hc && hc.predecessorId != null && Number(hc.predecessorId) === Number(civ.id)));
      return {
        id,
        name: hc && hc.name ? hc.name : `문명 ${id}`,
        color: (hc && hc.color && hc.color.main) || '#8fa3ad',
        kind: hc ? (isSuccessor ? '후계' : '이웃 흡수') : '',
      };
    });
    const oldName = civ.name || `문명 ${civ.id}`;
    const legacySig = heirs.length === 0
      ? ''
      : `${oldName}|` + heirs.map((h) => `${h.id}:${h.name}:${h.color}:${h.kind}`).join('|');
    if (this.state.civSigs.legacy !== legacySig) {
      this.state.civSigs.legacy = legacySig;
      if (heirs.length === 0) {
        f.legacy.hidden = true;
        setText(f.legacyNote, '');
        f.legacyChips.innerHTML = '';
      } else {
        const heirPhrase = heirs.length > 1 ? '이어받은 나라들에서' : '이어받은 나라에서';
        setText(f.legacyNote, `국가로서의 ‘${oldName}’${topicParticle(oldName)} 멸망했지만, 도시와 백성은 ${heirPhrase} 계속 살아갑니다.`);
        f.legacyChips.innerHTML = heirs.map((h) => {
          const kindHtml = h.kind
            ? `<span class="civ-legacy-kind${h.kind === '후계' ? ' is-successor' : ' is-absorbed'}">${escapeHtml(h.kind)}</span>`
            : '';
          return `
          <button class="civ-legacy-chip" type="button" data-successor-id="${escapeHtml(String(h.id))}" style="--lc:${escapeHtml(h.color)}" aria-label="${escapeHtml(h.name)} — ${escapeHtml(h.kind || '이어받은 나라')}, 이어받은 나라 살펴보기" title="${escapeHtml(h.name)} — 땅과 백성을 이어받은 나라 (${escapeHtml(h.kind || '계승')}) 선택">
            <i class="civ-legacy-dot" aria-hidden="true"></i>
            <span class="civ-legacy-name">${escapeHtml(h.name)}</span>
            ${kindHtml}
            <span class="civ-legacy-go" aria-hidden="true">›</span>
          </button>`;
        }).join('');
        f.legacy.hidden = false;
      }
    }

    /* badges: war / crisis / golden age */
    const wars = alive && typeof sim.getWarsOf === 'function' ? (sim.getWarsOf(civ.id) || []) : (alive && Array.isArray(civ.wars) ? civ.wars.map((enemyId) => ({ enemyId })) : []);
    const goldenUntil = Number.isFinite(civ.goldenAgeUntil) ? civ.goldenAgeUntil : -1;
    const golden = alive && goldenUntil > (Number.isFinite(sim.year) ? sim.year : 0);
    const inCrisis = alive && civ.inCrisis === true;
    const crisisYearsNum = Number(civ.crisisYears);
    const crisisYears = Number.isFinite(crisisYearsNum) && crisisYearsNum >= 1 ? Math.round(crisisYearsNum) : null;
    const crisisText = crisisYears != null ? `분열 위기 · ${crisisYears}년째` : '분열 위기';
    let badges = '';
    if (alive && wars.length > 0) badges += `<span class="civ-badge is-war">${icon('swords')}전쟁 중 · ${wars.length}개 전선</span>`;
    if (inCrisis) badges += `<span class="civ-badge is-crisis" title="안정도가 무너져 도시들이 반란으로 이탈할 수 있습니다">${icon('alert')}${escapeHtml(crisisText)}</span>`;
    if (golden) badges += `<span class="civ-badge is-golden">${icon('bless')}황금기 · ${escapeHtml(formatYear(goldenUntil))}까지</span>`;
    if (this.state.civSigs.badges !== badges) {
      this.state.civSigs.badges = badges;
      f.badges.innerHTML = badges;
    }

    /* era & tech */
    const eraIdx = clamp(Math.round(Number.isFinite(civ.era) ? civ.era : 0), 0, ERAS.length - 1);
    const era = ERAS[eraIdx];
    const nextEra = ERAS[eraIdx + 1];
    setText(f.eraName, era.name);
    setText(f.eraDesc, era.summary);
    const tech = Math.max(0, Number(civ.tech) || 0);
    setText(f.techValue, formatNumber(tech));
    let techProg = 1;
    if (nextEra) {
      const span = Math.max(1, nextEra.minTech - era.minTech);
      techProg = clamp((tech - era.minTech) / span, 0, 1);
      setText(f.techNext, `다음 시대 ${nextEra.name}까지 ${Math.round(techProg * 100)}%`);
    } else {
      setText(f.techNext, '최고 시대에 이르렀습니다');
    }
    setWidth(f.techFill, techProg * 100);

    /* core stats */
    const pop = Math.max(0, Number(civ.pop) || 0);
    const peakPop = Math.max(pop, Number(civ.peakPop) || 0);
    setText(f.pop, formatNumber(pop));
    f.pop.title = `인구 ${Math.round(pop).toLocaleString('ko-KR')} · 최대 ${Math.round(peakPop).toLocaleString('ko-KR')}`;
    const land = Math.max(0, Number(civ.land) || 0);
    const peakLand = Math.max(land, Number(civ.peakLand) || 0);
    setText(f.land, formatNumber(land));
    const cityCount = Math.max(0, Number(Number.isFinite(civ.cityCount) ? civ.cityCount : (Array.isArray(civ.cityIds) ? civ.cityIds.length : 0)) || 0);
    setText(f.cityCount, String(cityCount));
    const power = Math.max(0, Number(civ.power) || 0);
    setText(f.power, formatNumber(power));
    f.power.title = `국력 ${Math.round(power).toLocaleString('ko-KR')} · 최대 ${Math.round(Math.max(power, Number(civ.peakPower) || 0)).toLocaleString('ko-KR')}`;

    /* culture & stability */
    const culture = clamp(Number(civ.culture) || 0, 0, 100);
    setText(f.cultureValue, String(Math.round(culture)));
    setText(f.cultureNote, culture >= 80 ? '찬란함' : culture >= 55 ? '융성함' : culture >= 30 ? '자라나는 중' : '싹트는 중');
    setWidth(f.cultureFill, culture);
    const stability = clamp(Number(civ.stability) || 0, 0, 100);
    setText(f.stabilityValue, String(Math.round(stability)));
    setText(f.stabilityNote, stability < 35 ? '위태로움' : stability < 65 ? '흔들림' : '굳건함');
    f.stabilityFill.classList.toggle('is-low', stability < 35);
    f.stabilityFill.classList.toggle('is-mid', stability >= 35 && stability < 65);
    setWidth(f.stabilityFill, stability);

    /* wars */
    f.warsBlock.hidden = !alive;
    if (alive) {
      const standing = (w) => {
        const s = Number(w.score);
        if (Number.isFinite(s)) return s > 0.5 ? 'win' : s < -0.5 ? 'lose' : 'even';
        if (w.winning === true) return 'win';
        if (w.losing === true) return 'lose';
        if (w.winning === civ.id) return 'win';
        if (w.losing === civ.id) return 'lose';
        return 'even';
      };
      const warSig = wars.map((w) => `${w.enemyId}:${Math.round(Number(w.years) || 0)}:${standing(w)}`).join('|');
      if (this.state.civSigs.wars !== warSig) {
        this.state.civSigs.wars = warSig;
        setText(f.warsCount, wars.length > 0 ? `${wars.length}개` : '');
        if (wars.length === 0) {
          f.warsBox.innerHTML = `<p class="civ-quiet">${icon('peace')}<span>현재 벌이는 전쟁이 없습니다.</span></p>`;
        } else {
          f.warsBox.innerHTML = `<ul class="civ-war-list">${wars.map((w) => {
            const enemy = sim.getCiv ? sim.getCiv(w.enemyId) : (sim.civs || [])[w.enemyId];
            const st = standing(w);
            const label = st === 'win' ? '우세' : st === 'lose' ? '열세' : '팽팽';
            const cls = st === 'win' ? 'is-winning' : st === 'lose' ? 'is-losing' : 'is-even';
            const eColor = (enemy && enemy.color && enemy.color.main) || '#8fa3ad';
            return `<li class="civ-war">
              <i class="civ-dot" style="--c:${escapeHtml(eColor)}"></i>
              <span class="civ-war-name">${escapeHtml(enemy ? enemy.name : `문명 ${w.enemyId}`)}</span>
              <span class="civ-war-years">${Math.round(Number(w.years) || 0)}년째</span>
              <span class="civ-war-state ${cls}">${label}</span>
            </li>`;
          }).join('')}</ul>`;
        }
      }
    }

    /* cities */
    let cities = [];
    const ownedIds = Array.isArray(civ.cityIds) ? civ.cityIds : [];
    if (typeof sim.getCity === 'function') {
      cities = ownedIds.map((id) => sim.getCity(id)).filter((c) => c && c.alive && (c.ownerId == null || c.ownerId === civ.id));
    }
    if (cities.length === 0 && Array.isArray(sim.cities)) {
      cities = sim.cities.filter((c) => c && c.alive && c.ownerId === civ.id);
    }
    const capitalCity = cities.find((c) => c.id === civ.capitalCityId) || null;
    cities.sort((a, b) => {
      const ca = a.id === civ.capitalCityId ? 0 : 1;
      const cb = b.id === civ.capitalCityId ? 0 : 1;
      if (ca !== cb) return ca - cb;
      return (Number(b.pop) || 0) - (Number(a.pop) || 0);
    });
    const citySig = `${alive}|${civ.capitalCityId}|` + cities.map((c) => `${c.id}:${Math.round(Number(c.pop) || 0)}`).join(',');
    if (this.state.civSigs.cities !== citySig) {
      this.state.civSigs.cities = citySig;
      setText(f.citiesCount, `${cities.length}곳`);
      if (cities.length === 0) {
        f.cityList.innerHTML = `<li class="civ-ev-empty">${alive ? '아직 세운 도시가 없습니다.' : '남아 있는 도시가 없습니다.'}</li>`;
      } else {
        f.cityList.innerHTML = cities.map((c) => {
          const isCap = c.id === civ.capitalCityId;
          const cx = Number.isFinite(c.x) ? c.x : 0;
          const cy = Number.isFinite(c.y) ? c.y : 0;
          return `<li>
            <button class="city-row" type="button" data-focus-x="${cx}" data-focus-y="${cy}" title="${escapeHtml(c.name)} — 클릭해 시선 이동">
              <span class="city-mark${isCap ? ' is-capital' : ''}" aria-hidden="true">${icon(isCap ? 'star-solid' : 'city')}</span>
              <span class="city-name">${escapeHtml(c.name)}${isCap ? '<em>수도</em>' : ''}</span>
              <span class="city-pop" title="인구 ${Math.round(Number(c.pop) || 0).toLocaleString('ko-KR')}">${icon('users')}${escapeHtml(formatNumber(c.pop || 0))}</span>
            </button>
          </li>`;
        }).join('');
      }
    }

    /* recent related events (newest first, up to 4) */
    const related = [];
    const allEvents = Array.isArray(sim.events) ? sim.events : [];
    for (let i = allEvents.length - 1; i >= 0 && related.length < 4; i -= 1) {
      const ev = allEvents[i];
      if (!ev) continue;
      const match = ev.civId === civ.id || (Array.isArray(ev.involved) && ev.involved.includes(civ.id));
      if (match) related.push(ev);
    }
    const evSig = related.map((e) => e.id).join(',');
    if (this.state.civSigs.events !== evSig) {
      this.state.civSigs.events = evSig;
      if (related.length === 0) {
        f.eventList.innerHTML = '<li class="civ-ev-empty">아직 기록된 관련 사건이 없습니다.</li>';
      } else {
        f.eventList.innerHTML = related.map((ev) => {
          const meta = EVENT_META[ev.type] || { label: ev.type || '사건', color: '#8fa3ad' };
          const imp = Number(ev.importance) || 1;
          return `<li>
            <button class="civ-event-btn" type="button" data-event-id="${escapeHtml(String(ev.id))}" title="클릭해 그 장소로 이동">
              <span class="civ-ev-ico" style="--ev:${escapeHtml(meta.color || '#8fa3ad')}" aria-hidden="true">${icon(EVENT_ICON[ev.type] || 'spark')}</span>
              <span class="civ-ev-body">
                <span class="civ-ev-title">${imp >= 3 ? '◆ ' : ''}${escapeHtml(ev.title || '이름 없는 사건')}</span>
                <span class="civ-ev-year">${escapeHtml(formatYear(ev.year))} · ${escapeHtml(meta.label || '사건')}</span>
              </span>
            </button>
          </li>`;
        }).join('');
      }
    }

    /* focus-capital button */
    let fx = Number.isFinite(civ.capitalX) ? civ.capitalX : (capitalCity ? capitalCity.x : NaN);
    let fy = Number.isFinite(civ.capitalY) ? civ.capitalY : (capitalCity ? capitalCity.y : NaN);
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) {
      const cap = typeof sim.getCity === 'function' ? sim.getCity(civ.capitalCityId) : null;
      if (cap && Number.isFinite(cap.x) && Number.isFinite(cap.y)) { fx = cap.x; fy = cap.y; }
    }
    const canFocus = Number.isFinite(fx) && Number.isFinite(fy);
    f.actions.querySelectorAll('[data-action="focus-capital"]').forEach((btn) => {
      btn.disabled = !canFocus;
      btn.title = canFocus
        ? (alive ? '수도로 시선을 옮깁니다' : '마지막 수도 자리로 시선을 옮깁니다')
        : '수도의 위치를 알 수 없습니다';
    });
  }

  /* ── entity inspector (관찰 대상) ─────────────────────────────────────── */

  _readEntityDetails(ref) {
    if (!ref) return null;
    return readEntityDetails(this._sim, ref.kind, ref.id);
  }

  /**
   * 엔티티 선택 표시. app.js 의 selectEntity 가 호출한다.
   * 같은 엔티티가 다시 선택되면 DOM/스크롤을 유지하고, 새 엔티티면 뷰를 새로 만든다.
   */
  setSelectedEntity(entity, sim) {
    if (sim) this._sim = sim;
    const ref = normalizeEntityRef(entity);
    if (!ref) {
      this.setSelectedCiv(null, this._sim);
      return;
    }
    const prevCiv = this.state.selectedCivId;
    const key = `${ref.kind}:${ref.id}`;
    const keyChanged = this.state.entityKey !== key;
    this.state.selectedEntity = ref;
    this.state.selectedCivId = null;
    this.state.entityKey = key;
    if (keyChanged) this.state.entitySigs = {};
    this._showEntityView(keyChanged);
    this._updateEntityView(this._sim, this._readEntityDetails(ref));
    for (const [, li] of this._rankEls) li.classList.toggle('is-selected', false);
    if (prevCiv != null) this._updateFlowLegendNow();
  }

  _showEntityView(resetScroll = false) {
    const was = this.state.view;
    this.el.overviewView.hidden = true;
    this.el.civView.hidden = true;
    if (this.el.entityView) this.el.entityView.hidden = false;
    setText(this.el.overviewTitle, '관찰 대상');
    this.state.view = 'entity';
    if (resetScroll || was !== 'entity') this.el.panelScroll.scrollTop = 0;
  }

  _buildEntityView(ref) {
    const view = this.el.entityView;
    if (!view) return;
    view.innerHTML = `
      <section class="ent-hero" data-e="hero" aria-label="관찰 대상 요약">
        <div class="ent-emblem" data-e="emblem" aria-hidden="true"></div>
        <div class="ent-hero-text">
          <div class="ent-hero-top">
            <span class="ent-kind-badge" data-e="kindBadge"><span class="ent-kind-ico" data-e="kindIcon" aria-hidden="true"></span><span data-e="kindLabel"></span></span>
            <span class="ent-status-badge" data-e="status" hidden></span>
          </div>
          <h3 class="ent-title" data-e="title"></h3>
          <p class="ent-subtitle" data-e="subtitle" hidden></p>
        </div>
        <button class="ent-deselect" type="button" data-e-action="overview" aria-label="관찰 대상 닫기" title="닫기 — 세계 총람으로">${icon('close')}</button>
      </section>
      <div class="ent-live" data-e="live">
        <section class="ent-block ent-progress-block" data-e="progressBlock" hidden>
          <div class="ent-progress-head">
            <span class="ent-progress-label" data-e="progressLabel"></span>
            <strong class="ent-progress-value" data-e="progressValue"></strong>
          </div>
          <div class="meter ent-meter" data-e="progressBar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <span class="meter-fill ent-meter-fill" data-e="progressFill"></span>
          </div>
        </section>
        <div class="ent-rows" data-e="rows" role="list" aria-label="핵심 수치"></div>
        <p class="ent-note" data-e="note" hidden></p>
      </div>
      <div class="ent-missing" data-e="missing" hidden>
        <div class="ent-missing-card">
          <span class="ent-missing-ico" aria-hidden="true">${icon('eye-off')}</span>
          <div class="ent-missing-body">
            <strong class="ent-missing-title" data-e="missingTitle">관찰할 수 없습니다</strong>
            <p class="ent-missing-text" data-e="missingText"></p>
          </div>
        </div>
      </div>
      <div class="ent-actions">
        <button class="btn btn-gold" type="button" data-e-action="focus" data-e="focusBtn">${icon('target')}<span data-e="focusLabel">위치로 이동</span></button>
        <button class="btn btn-ghost" type="button" data-e-action="civ" data-e="civBtn">${icon('flag')}<span>이 문명 관찰</span></button>
        <button class="btn btn-ghost" type="button" data-e-action="overview">${icon('arrow-left')}<span>총람으로</span></button>
      </div>
    `;
    const f = {};
    view.querySelectorAll('[data-e]').forEach((el) => { f[el.dataset.e] = el; });
    view.style.removeProperty('--c');
    view.style.removeProperty('--c-bright');
    view.style.removeProperty('--c-dark');
    this._ent = {
      key: `${ref.kind}:${ref.id}`,
      kind: ref.kind,
      id: ref.id,
      f,
      rowEls: new Map(),
      lastMeta: null,
      lastSubtitle: '',
      lastCivId: null,
      lastPos: null,
      emblemTag: '',
    };
  }

  _setEntityEmblem(iconName, missing) {
    const ent = this._ent;
    if (!ent) return;
    const tag = `${missing ? 'missing' : 'live'}:${iconName}`;
    if (ent.emblemTag === tag) return;
    ent.emblemTag = tag;
    if (ent.f.emblem) ent.f.emblem.innerHTML = icon(missing ? 'eye-off' : iconName);
    if (ent.f.kindIcon) ent.f.kindIcon.innerHTML = icon(iconName);
  }

  _updateEntityRows(rows) {
    const ent = this._ent;
    if (!ent) return;
    const wrap = ent.f.rows;
    const list = Array.isArray(rows) ? rows : [];
    const seen = new Set();
    let idx = 0;
    for (const row of list) {
      if (!row || typeof row !== 'object') continue;
      const label = row.label == null ? '' : String(row.label);
      const value = row.value == null ? '' : String(row.value);
      if (!label && !value) continue;
      let key = label || `row-${idx}`;
      if (seen.has(key)) key = `${key}#${idx}`;
      seen.add(key);
      let el = ent.rowEls.get(key);
      if (!el) {
        el = document.createElement('div');
        el.className = 'ent-row';
        el.setAttribute('role', 'listitem');
        el.innerHTML = '<span class="ent-row-label"></span><strong class="ent-row-value"></strong>';
        el._label = el.querySelector('.ent-row-label');
        el._value = el.querySelector('.ent-row-value');
        ent.rowEls.set(key, el);
      }
      setText(el._label, label);
      setText(el._value, value);
      if (el._value.title !== value) el._value.title = value;
      if (el.dataset.key !== key) el.dataset.key = key;
      if (wrap.children[idx] !== el) wrap.insertBefore(el, wrap.children[idx] || null);
      idx += 1;
    }
    for (const [key, el] of ent.rowEls) {
      if (!seen.has(key)) { el.remove(); ent.rowEls.delete(key); }
    }
    wrap.hidden = idx === 0;
  }

  _updateEntityView(sim, details) {
    const ref = this.state.selectedEntity;
    const view = this.el.entityView;
    if (!ref || !view) return;
    const key = `${ref.kind}:${ref.id}`;
    if (!this._ent || this._ent.key !== key) this._buildEntityView(ref);
    const ent = this._ent;
    const f = ent.f;
    const missing = !details;
    const d = missing ? null : details;

    const baseMeta = describeEntityKind(sim, ref.kind, ref.id, d);
    const civ = d && d.civId != null ? this._civById(sim, d.civId) : null;
    let meta = baseMeta;

    if (!missing) {
      const statusKind = normalizeStatusKind(d.statusKind);
      const col = safeCssColor(d.color) || safeCssColor(civ && civ.color && civ.color.main) || '#8fb3c4';
      view.style.setProperty('--c', col);
      view.style.setProperty('--c-bright', safeCssColor(civ && civ.color && civ.color.bright) || col);
      view.style.setProperty('--c-dark', safeCssColor(civ && civ.color && civ.color.dark) || col);

      ent.lastMeta = { label: baseMeta.label, icon: baseMeta.icon };
      ent.lastSubtitle = typeof d.subtitle === 'string' ? d.subtitle : '';
      ent.lastCivId = d.civId != null && Number.isFinite(Number(d.civId)) ? Number(d.civId) : null;
      ent.lastPos = Number.isFinite(Number(d.x)) && Number.isFinite(Number(d.y))
        ? { x: Number(d.x), y: Number(d.y) }
        : null;

      this._setEntityEmblem(baseMeta.icon, false);
      setText(f.kindLabel, baseMeta.label);
      f.status.hidden = false;
      setText(f.status, d.status ? String(d.status) : '관찰 중');
      f.status.className = `ent-status-badge is-${statusKind}`;
      f.status.dataset.statusKind = statusKind;
      setText(f.title, d.title ? String(d.title) : baseMeta.label);
      f.title.title = d.title ? String(d.title) : '';

      const sub = typeof d.subtitle === 'string' ? d.subtitle : '';
      setText(f.subtitle, sub);
      f.subtitle.hidden = !sub;

      /* 진행 바 */
      const p = d.progress && typeof d.progress === 'object' && Number.isFinite(Number(d.progress.value)) ? d.progress : null;
      f.progressBlock.hidden = !p;
      if (p) {
        const val = clamp(Number(p.value), 0, 1);
        const pct = Math.round(val * 100);
        const label = p.label ? String(p.label) : '진행률';
        setText(f.progressLabel, label);
        setText(f.progressValue, `${pct}%`);
        setWidth(f.progressFill, pct);
        f.progressBar.setAttribute('aria-valuenow', String(pct));
        f.progressBar.setAttribute('aria-label', `${label} ${pct}%`);
      }

      /* 핵심 수치 (키 기반 갱신) */
      this._updateEntityRows(d.rows);

      /* 설명 */
      const note = typeof d.note === 'string' ? d.note.trim() : '';
      setText(f.note, note);
      f.note.hidden = !note;

      f.live.hidden = false;
      f.missing.hidden = true;
      view.classList.remove('is-missing');
    } else {
      const miss = ENTITY_MISSING[ref.kind] || ENTITY_MISSING.default;
      meta = ent.lastMeta || baseMeta;
      ent.lastPos = null; // 사라진 대상은 위치 이동 비활성
      this._setEntityEmblem(meta.icon, true);
      setText(f.kindLabel, meta.label || '관찰 대상');
      f.status.hidden = true;
      f.status.textContent = '';
      delete f.status.dataset.statusKind;
      setText(f.title, miss.title);
      f.title.title = miss.title;
      setText(f.subtitle, ent.lastSubtitle || '');
      f.subtitle.hidden = !ent.lastSubtitle;
      setText(f.missingTitle, miss.cardTitle);
      setText(f.missingText, miss.text);
      f.live.hidden = true;
      f.missing.hidden = false;
      view.classList.add('is-missing');
    }

    /* 액션 버튼 */
    const canFocus = !missing && !!ent.lastPos && Number.isFinite(ent.lastPos.x) && Number.isFinite(ent.lastPos.y);
    f.focusBtn.hidden = !canFocus;
    f.focusBtn.disabled = !canFocus;
    if (canFocus) f.focusBtn.title = '지도에서 이 위치로 시선을 옮깁니다';
    else f.focusBtn.removeAttribute('title');

    const civIdForBtn = ent.lastCivId;
    const civForBtn = civIdForBtn != null ? this._civById(sim, civIdForBtn) : null;
    f.civBtn.hidden = !civForBtn;
    f.civBtn.disabled = !civForBtn;
    if (civForBtn) {
      f.civBtn.dataset.civId = String(civForBtn.id);
      f.civBtn.title = `${civForBtn.name || '문명'} 카드 열기`;
      f.civBtn.setAttribute('aria-label', `이 문명 관찰 — ${civForBtn.name || '문명'}`);
    } else {
      delete f.civBtn.dataset.civId;
      f.civBtn.removeAttribute('title');
      f.civBtn.removeAttribute('aria-label');
    }

    /* QA/디버그용 상태 속성 */
    view.dataset.state = missing ? 'missing' : 'live';
    view.dataset.kind = ref.kind;
    view.dataset.id = String(ref.id);
    view.dataset.entityKey = key;
    view.dataset.statusKind = missing ? 'missing' : normalizeStatusKind(d.statusKind);
    view.dataset.kindKey = baseMeta.key || ref.kind;
    view.dataset.kindLabel = meta.label || '';
  }

  /* ── flow legend ─────────────────────────────────────────────────────── */

  updateFlowLegend(sim, selectedCivId) {
    this._sim = sim;
    this.state.selectedCivId = selectedCivId ?? null;
    this._updateFlowLegendNow();
  }

  _updateFlowLegendNow() {
    const sim = this._sim;
    const legend = this.el.flowLegend;
    if (!sim || !legend) return;
    let active = [];
    try { active = typeof sim.getActiveCivs === 'function' ? sim.getActiveCivs() : []; } catch (err) { active = []; }
    if (!Array.isArray(active)) active = [];
    active = active.slice().sort((a, b) => (Number(b.pop) || 0) - (Number(a.pop) || 0));
    let chips = active.slice(0, 5);
    const selId = this.state.selectedCivId;
    let selectedCiv = null;
    if (selId != null) {
      selectedCiv = active.find((c) => c.id === selId) || null;
      if (selectedCiv) {
        chips = [selectedCiv, ...chips.filter((c) => c.id !== selId)].slice(0, 5);
      }
    }
    const sig = chips.map((c) => c.id).join(',') + `|${selId ?? 'n'}|${active.length > 5 ? 'more' : ''}`;
    if (sig === this.state.legendSig) return;
    this.state.legendSig = sig;
    if (chips.length === 0) {
      legend.innerHTML = '<span class="legend-empty">생존 문명 없음</span>';
      return;
    }
    const html = chips.map((civ) => {
      const color = (civ.color && civ.color.main) || '#8fa3ad';
      const selected = civ.id === selId;
      return `<button class="legend-chip${selected ? ' is-selected' : ''}" type="button" data-civ-id="${escapeHtml(String(civ.id))}" style="--lg-color:${escapeHtml(color)}" title="${escapeHtml(civ.name)} — ${selected ? '선택됨' : '클릭해 관찰'}">
        <span class="legend-dot"></span><span class="legend-name">${escapeHtml(civ.name)}</span>
      </button>`;
    });
    if (active.length > chips.length) {
      html.push(`<span class="legend-chip is-more" title="문명이 더 있습니다">+${active.length - chips.length}</span>`);
    }
    legend.innerHTML = html.join('');
  }

  /* ── canvas summary & mobile badges ──────────────────────────────────── */

  updateCanvasSummary(summary) {
    const text = `제 ${summary.year}년, 생존 문명 ${summary.activeCount}개, 세계 인구 ${formatNumber(summary.totalPop)}, 도시 ${Math.round(summary.totalCities)}곳, 진행 중인 전쟁 ${summary.warsCount}건. 지도를 클릭해 문명을 선택하거나 섭리 도구로 개입할 수 있습니다.`;
    if (text !== this.state.canvasSummary) {
      this.state.canvasSummary = text;
      setText(this.el.canvasSummary, text);
    }
    setText(this.el.mtabOverviewCount, String(summary.activeCount));
  }

  /* ── main throttled refresh ──────────────────────────────────────────── */

  /** app.js 가 스로틀(약 8~10Hz)로 호출. version 변경/선택 변경 시 우측 패널·헤더·범례 갱신. */
  refresh(sim) {
    if (!sim) return;
    this._sim = sim;
    const summary = readSummary(sim);
    this.updateHeader(sim, summary);
    this.updateProvidence(sim);
    this.syncTools(sim, this.state.activeTool);
    if (this.state.selectedEntity != null) {
      // 엔티티 인스펙터: 매 갱신마다 최신 상태를 반영하고, 문명 카드/총람 갱신과 충돌하지 않는다.
      const ref = this.state.selectedEntity;
      this._showEntityView(false);
      this._updateEntityView(sim, this._readEntityDetails(ref));
      for (const [, li] of this._rankEls) li.classList.toggle('is-selected', false);
    } else if (this.state.selectedCivId == null) {
      this._showOverview(false);
      this._updateOverview(sim, summary);
    } else {
      const civ = this._getCiv(this.state.selectedCivId);
      if (!civ) {
        this.state.selectedCivId = null;
        this._showOverview(false);
        this._updateOverview(sim, summary);
      } else {
        // 선택 문명이 관찰 중 멸망해도 카드 유지 (상태/사유/연도 표시)
        const rekey = this.state.civKey !== civ.id;
        this._showCivView(civ, rekey);
        this._updateCivView(sim, civ);
      }
    }
    this.updateFlowLegend(sim, this.state.selectedCivId);
    this.updateCanvasSummary(summary);
  }

  /* ── mobile tabs ─────────────────────────────────────────────────────── */

  _syncMobileTabs(tab) {
    this.el.mobileTabs.querySelectorAll('.mtab').forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  setMobileTab(tab, opts = {}) {
    const valid = ['map', 'chronicle', 'overview'].includes(tab) ? tab : 'map';
    const changed = this.state.mobileTab !== valid;
    this.state.mobileTab = valid;
    document.body.dataset.mobileTab = valid;
    this._syncMobileTabs(valid);
    if (changed && opts.notify && this.h.onMobileTab) this.h.onMobileTab(valid);
  }

  closeMobilePanel() {
    if (this.state.mobileTab !== 'map') this.setMobileTab('map', { notify: false });
  }

  getMobileTab() {
    return this.state.mobileTab;
  }
}

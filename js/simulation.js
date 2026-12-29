/**
 * 세계의 흐름 — civilization simulation core (Dev-S).
 *
 * Deterministic, headless-friendly simulation of rising and falling
 * civilizations on a generated world. See ARCHITECTURE.md for the contract.
 *
 * Public state (contract):
 *   world, year, version, rng, civs, cities, events, history, ruins,
 *   providence, maxProvidence, providenceRegen, tileOwner (Int16Array W*H; -1 = unowned)
 *
 * Extra (non-contract) state that the renderer/UI may find useful:
 *   cityTile (Int16Array W*H; -1 or city id that owns the tile)
 */
import {
  WORLD_WIDTH,
  WORLD_HEIGHT,
  DEFAULT_SEED,
  INITIAL_CIVS,
  MAX_ACTIVE_CIVS,
  WARM_START_YEARS,
  MAX_PROVIDENCE,
  START_PROVIDENCE,
  PROVIDENCE_REGEN,
  TERRAIN_META,
  ERAS,
  getEraForTech,
  CIV_PALETTE,
  CIV_NAMES,
  CITY_NAMES,
  INTERVENTIONS,
  EVENT_META,
} from './config.js';
import { RNG, hashSeed } from './rng.js';

/* ------------------------------------------------------------------ */
/* Balance tuning (Dev-S)                                              */
/* ------------------------------------------------------------------ */

export const TUNING = Object.freeze({
  // Cities & population
  CAP_BASE: 560, // capacity of a quality=1.0 city in era 0
  CAP_ERA: 0.26, // +26% capacity per era
  GROWTH_RATE: 0.036,
  BLESS_CAP: 1.25, // capacity multiplier while blessed
  BLESS_GROWTH: 1.3,
  CALAMITY_CAP: 0.65, // capacity multiplier while calamity-struck
  CALAMITY_RADIUS: 12,
  SEED_MIN_SUIT: 0.35,
  SEED_MIN_DIST: 5,

  // City founding
  FOUND_BASE: 0.06, // yearly base chance when under city cap
  FOUND_MIN_SUIT: 0.45,
  FOUND_MIN_SRC_POP: 150,
  CITY_SPACING: 4.6,
  COLONY_MIN_ERA: 3, // 중세부터 대양 식민지 가능
  COLONY_RANGE_MIN: 7,
  COLONY_RANGE_MAX: 16,
  COLONY_SPACING: 6,

  // Territory
  INITIAL_TILES_MIN: 16,
  INITIAL_TILES_MAX: 22,
  SITE_SPACING_STEPS: Object.freeze([21, 18.5, 16, 13.5, 11, 9, 7.5]),

  // Tech / culture
  TECH_RATE: 0.034, // applied to S^0.75 where S = Σ sqrt(city pop)
  CULTURE_RATE: 0.0038, // applied to S^0.85
  ERA_TECH_STEP: 0.045, // tech growth factor per era (1 + step*era)
  ERA_BONUS_STAB: 6,
  ERA_BONUS_CULTURE: 8,

  // Stability
  // Territory now persists through internal collapse (society survives the polity), so settled
  // land per active civ roughly doubles; admin capacity / imperial rot are scaled accordingly.
  // L-12: admin capacity raised and over-extension / size rot eased so huge successor empires
  // no longer collapse within a few decades of inheriting their land.
  ADMIN_BASE: 66,
  ADMIN_ERA: 84,
  ADMIN_INGENUITY: 25,
  ADMIN_CULTURE: 0.38,
  ADMIN_CULTURE_MAX: 120,
  ADMIN_CITY: 4.5,
  ADMIN_TECH: 0.0015,
  OVER_STRENGTH: 8, // penalty per 1.0 land beyond admin capacity
  OVER_MAX: 20,
  DECLINE_START: 95, // years without renewal before decline begins
  DECLINE_RATE: 0.03,
  DECLINE_MAX: 22,
  SIZE_ROT_START: 340, // peak land beyond which imperial rot sets in
  SIZE_ROT_RATE: 0.011,
  SIZE_ROT_MAX: 5.0,
  GOLDEN_STAB: 82,
  GOLDEN_POP: 650,
  GOLDEN_CULTURE: 28,
  GOLDEN_COOLDOWN: 58,
  GOLDEN_DURATION: 28,

  // Crisis / rise & fall
  INDEP_STAB: 47,
  INDEP_BASE_RATE: 0.0026,
  COLLAPSE_STAB: 16,
  COLLAPSE_BASE: 0.035,
  COLLAPSE_SLOPE: 0.019,
  CALAMITY_COLLAPSE_STAB: 6,
  // Cap pressure: when the world stays at MAX_ACTIVE_CIVS for a long time, the most fragile
  // civilization is squeezed until it breaks (frees a slot so rebirth/independence can continue).
  CAP_PRESSURE_START: 25,
  CAP_PRESSURE_BASE: 0.18,
  CAP_PRESSURE_RAMP: 0.016,
  CAP_FRAGILE_BASE: 55,

  // Succession reconstruction grace (L-12): a newly created successor — and a neighbour that
  // absorbed a collapsed polity — cannot collapse from internal strife for 18..25 years.
  // Conquest collapse is never blocked by this grace (it is resolved when the last city falls).
  COLLAPSE_GRACE_MIN: 18,
  COLLAPSE_GRACE_MAX: 25,

  // Cap absorption (L-02): at the active-civ cap (slotsAfter === 1) an internal/calamity collapse
  // may hand every old city to bordering neighbours instead of creating one replacement polity.
  // That frees a slot (active 12 → 11) so multi-successor splits, rebirth and the seed tool breathe.
  ABSORB_CHANCE_ONE: 0.38, // exactly one bordering neighbour
  ABSORB_CHANCE_MANY: 0.58, // two or more bordering neighbours
  ABSORB_BURDEN_CITY: 14, // tile-equivalent penalty per city already assigned to a neighbour
  ABSORB_BURDEN_POP: 0.012, // tile-equivalent penalty per person already assigned
  ABSORB_TARGET_SHARE: 0.28, // soft pop/land share used as a penalty while balancing cities
  ABSORB_MAX_POP_SHARE: 0.32, // abort absorption if a neighbour would exceed this pop share
  ABSORB_MAX_LAND_SHARE: 0.32, // ... or this land share
  // After an absorption frees a slot, rebirth/independence hold off for this many years so the
  // 11-civ window actually exists (a collapse during it splits into a natural k=2 successor pair).
  ABSORB_SLOT_HOLD_YEARS: 28,
  // Slot-refill rates near the cap (L-02): slow enough that absorbed slots do not snap back to 12.
  INDEP_NEAR_CAP_TOP: 0.35, // active === MAX_ACTIVE_CIVS - 1
  INDEP_NEAR_CAP_MID: 0.6, // active === MAX_ACTIVE_CIVS - 2
  REBIRTH_RATE_10: 0.004, // active === INITIAL_CIVS + 4
  REBIRTH_RATE_11: 0.0025, // active === INITIAL_CIVS + 5
  // Hegemony unrest (L-02 guard): a polity holding a disproportionate share of world population
  // or settled land suffers extra stability drain, keeping the top share safely under 35%.
  HEGEMONY_POP_START: 0.27,
  HEGEMONY_LAND_START: 0.29,
  HEGEMONY_PRESSURE: 18,

  // Diplomacy & war
  CONTACT_INTERVAL: 3,
  WAR_BASE: 0.0019,
  GRACE_YEARS: 9,
  WAR_SCORE_RATE: 1.3,
  CONQUEST_SCORE: 6.5,
  WAR_MIN_YEARS: 13,
  WAR_RANDOM_YEARS: 12,
  TRUCE_BASE: 24,
  TRUCE_RANDOM: 14,
  REMOTE_WAR_MIN_ERA: 2,
  REMOTE_WAR_RANGE: 46,
  REMOTE_WAR_RANGE_LATE: 62,
  REMOTE_WAR_FACTOR: 0.3,
  REMOTE_WAR_FACTOR_EARLY: 0.5,
  CONQUEST_REACH: 10,
  CONQUEST_NAVAL_REACH: 22,
  // Tension builds between neighbours during long peace and raises the chance of war.
  TENSION_BUILD: 0.0075,
  TENSION_MAX: 1.2,
  TENSION_FACTOR: 1.3,
  TENSION_REMOTE_FACTOR: 0.8,
  // If the whole world has been at peace for a long time, restlessness rises (breaks dead eras).
  RESTLESS_START: 18,
  RESTLESS_RAMP: 0.016,
  RESTLESS_MAX: 2.2,

  // Disasters & rebirth
  DISASTER_RATE: 0.05,
  REBIRTH_MIN_SUIT: 0.42,
  REBIRTH_SPACING: 6,

  // Chronicle gap filler: during quiet peacetime, small city-life / minor-disaster entries appear.
  GAP_SOFT_YEARS: 8,
  GAP_BASE_CHANCE: 0.16,
  GAP_RAMP: 0.05,

  // tick() safety cap (years per call)
  MAX_TICK_YEARS: 10000,

  // Interventions (magnitudes; costs live in config.js)
  BLESS_YEARS: 30,
  BLESS_STAB: 6,
  REVEAL_STAB: 8,
  REVEAL_CULTURE: 18,
  REVEAL_GOLDEN_YEARS: 20,
  CALAMITY_STAB: 16,
  CALAMITY_YEARS: 10,
});

const PAIR_MUL = 100000;

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// 받침 detection for natural Korean particle selection.
const DIGIT_BATCHIM = [true, true, false, true, false, false, true, true, true, false];
function hasBatchim(word) {
  const s = String(word);
  for (let i = s.length - 1; i >= 0; i -= 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xac00 && code <= 0xd7a3) return (code - 0xac00) % 28 !== 0;
    if (code >= 48 && code <= 57) return DIGIT_BATCHIM[code - 48];
    if (code === 32 || code === 41 || code === 93 || code === 125) continue; // space ) ] }
    if (code >= 0x3131 && code <= 0x318e) return false;
    if (code < 0x80) return false;
  }
  return false;
}
/** e.g. josa('아르카디아', '을', '를') → '아르카디아를' */
function josa(word, withBatchim, withoutBatchim) {
  return `${word}${hasBatchim(word) ? withBatchim : withoutBatchim}`;
}

/**
 * Canonical war-score rounding (2 decimals, sign-symmetric): rounding is applied to the
 * magnitude so that the two perspectives of the same war are always exact negatives.
 */
function roundWarScore(v) {
  const mag = Math.round(Math.abs(v) * 100) / 100;
  if (mag === 0) return 0;
  return v < 0 ? -mag : mag;
}

/* ------------------------------------------------------------------ */
/* City-name generator (used once config.CITY_NAMES is exhausted)      */
/* ------------------------------------------------------------------ */

// Morpheme blocks in the style of config.CITY_NAMES (2~4 syllables, e.g. 아르카 · 벨렌 · 하르단).
const NAME_PREFIX = [
  '아르', '벨', '카르', '소', '미르', '탈', '노르', '엘', '리', '오스', '테', '실', '코르', '아스', '루',
  '베르', '이르', '카일', '도르', '판', '세', '하르', '티르', '발', '노바', '그라', '솔', '아리', '페르',
  '네르', '크리', '탄', '보르', '사르', '메르', '히르', '라피', '큐리', '율리', '유스', '이솔', '판도',
  '로', '에', '오', '아', '미', '나', '라', '세라', '테르', '카이', '노스', '실바', '델', '셀', '벤',
  '센', '켄', '펜', '헨', '잔', '단', '반', '만', '란', '산', '칸', '갈', '살', '랄', '마', '바', '사',
  '자', '하', '가', '다', '야', '여', '요', '휘', '해', '후', '위', '예', '규', '류', '엔', '안', '온',
  '은', '진', '민', '신', '빈', '린', '필', '밀', '틸', '빌', '길', '윌', '딜', '킬', '텔', '렌', '멘',
];
// suffixes starting with a consonant (valid after any prefix)
const NAME_SUFFIX_C = [
  '카', '렌', '르단', '나', '벨', '다르', '른', '스', '스카', '라스', '바나', '도', '텔', '멘', '가', '시',
  '라', '타르', '비', '르스', '젠', '하', '산', '곤', '토르', '펜', '넬', '칸', '르넨', '단', '르멘', '첸',
  '틴', '르곤', '르하', '르사', '르비', '르타', '르나', '르카', '리온', '라사', '바른', '베른', '바르',
  '가르', '사르', '나르', '마르', '리르', '리나', '리아', '니아', '엔타', '온타', '안타', '엔나', '타',
  '테', '토', '디', '데', '바', '보', '부', '키', '케', '코', '쿠', '니', '네', '노', '누', '페', '포',
  '푸', '지', '제', '조', '주', '치', '체', '초', '추', '던', '달', '돌', '선',
  '설', '술', '살', '켄', '콘', '쿤', '번', '본', '분', '먼', '문', '난', '론', '판', '펀', '폰', '탄',
  '턴', '톤', '돈', '갈', '걸', '골', '굴', '길', '날', '널', '놀', '람', '럼', '롬', '림', '몬', '손',
  '존', '델', '멜', '셀', '펠', '겔', '센', '헨', '름', '를', '솔', '리', '루', '레', '로', '르', '마',
  '사', '파', '피', '자',
];
// suffixes starting with a vowel (only after an open-syllable prefix)
const NAME_SUFFIX_V = [
  '안', '엔', '온', '은', '일', '올', '울', '암', '엄', '임', '옴', '움',
  '아스', '에스', '오스', '우스', '이스', '온타', '안타', '엔타', '엔나', '아나', '에나', '오나', '우나',
  '이아', '리아', '니아', '리온', '아르',
];
// awkward real-word / accidental collisions to skip
const NAME_BLOCKLIST = [
  '이혼', '야유', '시유', '미인', '유두', '사정', '정자', '애인', '성인', '음란', '변태', '바보', '멍청',
  '자살', '살인', '강간', '도박', '마약', '창녀', '기생', '노예', '매춘', '섹스', '자위', '항문', '음경',
  '오줌', '똥', '좆', '씨발', '개새', '미친', '정신병', '불륜', '간통', '근친', '수간', '시체', '사체',
  '학살', '폭동', '반란', '혁명', '내란', '멸망', '붕괴', '전염', '역병', '재앙', '전쟁', '패배', '승리',
  '왕국', '제국', '공화', '연합', '동맹', '침략', '점령', '독립', '분열', '멸종', '홍수', '가뭄', '지진',
  '화재', '태풍', '폭설', '폭우', '우두', '두목', '목사', '신부', '수녀', '왕비', '왕자', '공주', '대왕',
  '황제', '대통', '총리', '대신', '장군', '병사', '군인', '경찰', '도둑', '거지', '노숙', '매국', '반역',
  '모반', '음모', '계략', '권모', '술수', '사기', '협박', '갈취', '횡령', '배임', '수뢰', '뇌물', '마담',
  '기둥', '주춧', '기와', '벽돌', '시멘', '아파', '빌라', '맨션', '양복', '바지', '속옷', '팬티', '브래',
  '화장', '립스', '향수', '마스', '비누', '샴푸', '수건', '칫솔', '치약', '가고', '야호', '신마', '사렌',
  '자쿠', '킬로', '요르', '휘엔', '엘조', '가후', '다요', '나에', '소케', '세가', '필야', '라엔', '에를',
  '하움', '오름', '엘호', '셀히', '라피피', '큐리를', '해에스', '요우스', '엔판', '엔주', '엔술', '엔골',
  '발술', '은술', '규주', '규갈', '아스움', '아스번', '아스추', '아스하', '아스첸', '아스아스', '히르르하',
  '렌르사', '미르스', '엘른', '히르올', '히르울', '노바포', '노바선', '아스본', '아스쿤', '아스체',
  '오스폰', '오스런', '아스르곤', '판도올', '판도리나', '라피럼', '라피엔타', '라피르멘', '카르임',
  '카르굴', '카르스', '이르멜', '유스바', '율리아르', '테르에나', '보르펜', '코르폰', '코르르사',
  '도르오나', '도르기', '실바체', '빈스카', '오스아나', '노스바른', '노스가르', '히르안타', '아타', '라에',
  '마아', '세엘', '에에스', '온논', '엘둘', '판히', '펜히', '산널', '은제', '소게', '로온', '여르', '위굴',
  '딜고', '발골', '엘지', '로달', '킬네', '센문', '빌루', '아멜', '엔제', '켄후', '헨부', '신둘', '단가',
  '칸칸', '바일', '미에나', '나에나', '후아나', '오셀', '반멘', '잔엔타', '다에스',
  '자치', '살조', '마안', '요분', '사옴', '테엔', '예로', '판피', '켄보', '탈체', '엘헨', '필지', '산키',
  '마쿠', '솔디', '벨쿠', '다칸', '셀치', '단자', '테난', '셀돈', '킬몬', '리갈', '칸라', '엘던', '펜선',
  '엔돈', '필던', '탄벨', '후이스', '빌칸', '큐리먼', '테르리나', '벨바른', '하르굴', '센분', '아리를',
  '오스사', '노바오스', '류니아', '여안타', '나가르', '코르일', '킬타르', '메르레', '갈를', '페르리르',
  '메르른', '티르르타', '판르사', '켄케', '탈헤', '탈여', '단요', '바호', '나에', '세가', '소케', '필야',
  '다요', '킬시', '자쿠', '사렌', '엘조', '가후', '요르', '휘엔', '신르카', '판르곤', '은르사', '탄르단',
  '안르넨', '이솔르단', '판르멘', '예아나', '탈체', '하에나', '판피', '큐리먼', '테르리나', '후이스',
];

/* ------------------------------------------------------------------ */
/* Simulation                                                            */
/* ------------------------------------------------------------------ */

export class Simulation {
  /**
   * @param {object} world — generated world (see ARCHITECTURE.md)
   * @param {{seed?: number, warmStartYears?: number}} [options]
   */
  constructor(world, options = {}) {
    if (!world || !world.terrain || !world.land) {
      throw new Error('Simulation: 유효한 world 객체가 필요합니다.');
    }
    this.world = world;
    this.W = world.width | 0 || WORLD_WIDTH;
    this.H = world.height | 0 || WORLD_HEIGHT;
    this.N = this.W * this.H;

    const baseSeed = world.seed ?? DEFAULT_SEED;
    this.seed = options.seed ?? baseSeed;
    // Distinct stream from world generation, deterministic for (seed, world.seed).
    this.rng = new RNG((hashSeed(this.seed) ^ hashSeed(`${baseSeed}:sim`) ^ 0x51ed270b) >>> 0);

    this.year = 0;
    this.version = 0;
    this.civs = [];
    this.cities = [];
    this.events = [];
    this.history = [];
    this.ruins = [];

    this.tileOwner = new Int16Array(this.N).fill(-1);
    this.cityTile = new Int16Array(this.N).fill(-1);

    this.maxProvidence = MAX_PROVIDENCE;
    this.providence = START_PROVIDENCE;
    this.providenceRegen = PROVIDENCE_REGEN;

    // World arrays (borrowed, read-only).
    this._terrain = world.terrain;
    this._suit = world.suitability;
    this._land = world.land;
    this._fresh = world.freshWater || new Uint8Array(this.N);
    this._coast = world.coast || new Uint8Array(this.N);
    this._river = world.river || new Uint8Array(this.N);

    this._nbr = this._buildNeighbors();

    this._nextEventId = 1;
    this._aliveCities = new Set(); // alive City objects (fast scans; far fewer than cities.length over long runs)
    this._usedCivNames = new Set();
    this._usedCityNames = new Set();
    this._wars = new Map(); // pairKey -> war
    this._truce = new Map(); // pairKey -> untilYear
    this._relations = new Map(); // pairKey -> -100..60
    this._contact = new Set(); // pairKeys of civs whose territory touches
    this._contactDirty = true;
    this._lastContactYear = -999;
    this._warming = false;
    this._lastEventYear = 0;
    this._tension = new Map(); // pairKey -> accumulated hostility during peace (0..TENSION_MAX)
    this._lastWarActivityYear = 0; // last year with an active or newly declared war
    this._capStreak = 0; // consecutive years at MAX_ACTIVE_CIVS
    this._capPressureTargetId = -1; // fragile civ currently squeezed by cap pressure
    this._slotHoldUntil = -1; // L-02: hold rebirth/independence after an absorption freed a slot
    this._warCounts = new Map(); // pairKey -> number of past declarations (text rotation)

    this._foundInitialCivs();

    // Year 0 snapshot, then warm start (no providence regen while warming).
    this._pushHistory();
    const warmYears = Math.max(0, Math.floor(options.warmStartYears ?? WARM_START_YEARS));
    if (warmYears > 0) {
      this._warming = true;
      for (let i = 0; i < warmYears; i += 1) this._tickYear();
      this._warming = false;
    }
    // Warm start must not change providence (starts at START_PROVIDENCE).
    this.providence = START_PROVIDENCE;
  }

  /* ================================================================ */
  /* Public contract API                                              */
  /* ================================================================ */

  /**
   * Advance the simulation by `years` years.
   * Only finite numbers are accepted (strings/booleans/NaN/Infinity are ignored) and a single
   * call is capped at TUNING.MAX_TICK_YEARS (10,000) years so a bogus huge value cannot hang.
   */
  tick(years = 1) {
    if (typeof years !== 'number' || !Number.isFinite(years)) return;
    let n = Math.floor(years);
    if (!(n > 0)) return;
    if (n > TUNING.MAX_TICK_YEARS) n = TUNING.MAX_TICK_YEARS;
    for (let i = 0; i < n; i += 1) this._tickYear();
  }

  getActiveCivs() {
    const out = [];
    for (let i = 0; i < this.civs.length; i += 1) if (this.civs[i].alive) out.push(this.civs[i]);
    return out;
  }

  getCiv(id) {
    return this.civs[id];
  }

  getCity(id) {
    return this.cities[id];
  }

  getCivAtTile(x, y) {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    if (!(xi >= 0 && yi >= 0 && xi < this.W && yi < this.H)) return null;
    const o = this.tileOwner[yi * this.W + xi];
    if (o < 0) return null;
    const civ = this.civs[o];
    return civ && civ.alive ? civ : null;
  }

  getCityAtTile(x, y, radius = 1.6) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    let best = null;
    let bestD = radius + 1e-9;
    for (const c of this._aliveCities) {
      const d = Math.hypot(c.x - x, c.y - y);
      if (d <= bestD) {
        bestD = d;
        best = c;
      }
    }
    return best;
  }

  /** Ongoing wars only: [{ a, b, years, score }] — score > 0 means a is winning. */
  getWarPairs() {
    const out = [];
    for (const war of this._wars.values()) {
      const A = this.civs[war.a];
      const B = this.civs[war.b];
      if (!A || !B || !A.alive || !B.alive) continue;
      out.push({
        a: war.a,
        b: war.b,
        years: Math.max(0, this.year - war.startYear),
        score: roundWarScore(war.score),
      });
    }
    out.sort((p, q) => p.a - q.a || p.b - q.b);
    return out;
  }

  /**
   * Wars of `civId` from its own perspective.
   * score > 0 → civId is winning (winning=true, losing=false).
   */
  getWarsOf(civId) {
    const civ = this.civs[civId];
    if (!civ || !civ.alive) return [];
    const out = [];
    for (const war of this._wars.values()) {
      if (war.a !== civId && war.b !== civId) continue;
      const enemyId = war.a === civId ? war.b : war.a;
      // Derive both perspectives from the same canonical magnitude so a.score === -b.score exactly.
      const canonical = roundWarScore(war.score);
      const r = war.a === civId ? canonical : canonical === 0 ? 0 : -canonical;
      out.push({
        enemyId,
        years: Math.max(0, this.year - war.startYear),
        score: r,
        winning: r > 0.05,
        losing: r < -0.05,
      });
    }
    out.sort((p, q) => p.enemyId - q.enemyId);
    return out;
  }

  /** Composite national power (usable by UI/chart). Accepts a civ object or id. */
  getPower(civ) {
    const c = typeof civ === 'number' ? this.civs[civ] : civ;
    if (!c || !c.alive) return 0;
    return c.power;
  }

  getSummary() {
    const active = this.getActiveCivs();
    const eraCounts = new Array(ERAS.length).fill(0);
    let totalPop = 0;
    let totalCities = 0;
    let totalLand = 0;
    let topEra = 0;
    for (const c of active) {
      if (c.era >= 0 && c.era < eraCounts.length) eraCounts[c.era] += 1;
      if (c.era > topEra) topEra = c.era;
      totalPop += Math.round(c.pop);
      totalCities += c.cityCount;
      totalLand += c.land;
    }
    return {
      year: this.year,
      activeCivs: active.length,
      totalPop,
      totalCities,
      totalLand,
      topEra,
      wars: this._wars.size,
      eraCounts,
    };
  }

  /* ================================================================ */
  /* Interventions (섭리)                                              */
  /* ================================================================ */

  getInterventionValidity(toolId, target) {
    const tool = typeof toolId === 'string' && Object.prototype.hasOwnProperty.call(INTERVENTIONS, toolId)
      ? INTERVENTIONS[toolId]
      : null;
    if (!tool) return { ok: false, reason: '알 수 없는 섭리입니다.' };
    if (!target || !Number.isFinite(target.x) || !Number.isFinite(target.y)) {
      return { ok: false, reason: '대상 타일이 올바르지 않습니다.' };
    }
    const x = Math.floor(target.x);
    const y = Math.floor(target.y);
    if (x < 0 || y < 0 || x >= this.W || y >= this.H) {
      return { ok: false, reason: '지도 밖의 타일입니다.' };
    }
    if (this.providence + 1e-9 < tool.cost) {
      return {
        ok: false,
        reason: `섭리가 부족합니다. (필요 ${tool.cost}, 보유 ${Math.floor(this.providence + 1e-9)})`,
      };
    }
    const idx = y * this.W + x;
    const owner = this.tileOwner[idx];
    const ownerCiv = owner >= 0 ? this.civs[owner] : null;

    if (toolId === 'bless' || toolId === 'reveal' || toolId === 'peace') {
      if (!ownerCiv || !ownerCiv.alive) {
        return { ok: false, reason: '문명의 영토를 선택하세요. (도시나 영토 타일)' };
      }
      if (toolId === 'peace' && ownerCiv.wars.length === 0) {
        return { ok: false, reason: `${josa(ownerCiv.name, '은', '는')} 지금 전쟁 중이 아닙니다.` };
      }
      return { ok: true, reason: '', civId: ownerCiv.id, x, y };
    }

    if (toolId === 'calamity') {
      let best = null;
      let bestD = Infinity;
      if (ownerCiv && ownerCiv.alive) {
        // Owned tile: only the tile owner's own cities within radius 12 are eligible.
        // Never silently fall back to another civilization's city (L-01).
        for (const cid of ownerCiv.cityIds) {
          const c = this.cities[cid];
          if (!c || !c.alive) continue;
          const d = Math.hypot(c.x - x, c.y - y);
          if (d <= TUNING.CALAMITY_RADIUS + 1e-9 && d < bestD) {
            bestD = d;
            best = c;
          }
        }
        if (!best) {
          return {
            ok: false,
            reason: `${josa(ownerCiv.name, '의', '의')} 영토 반경 12타일 안에 도시가 없습니다. 도시 주변의 영토를 선택하세요.`,
          };
        }
      } else {
        // Unowned land / water tile: nearest living city of any civilization within radius 12.
        for (const c of this._aliveCities) {
          const d = Math.hypot(c.x - x, c.y - y);
          if (d <= TUNING.CALAMITY_RADIUS + 1e-9 && d < bestD) {
            bestD = d;
            best = c;
          }
        }
        if (!best) {
          return { ok: false, reason: '반경 12타일 안에 도시가 없습니다. 도시나 그 주변 영토를 선택하세요.' };
        }
      }
      return { ok: true, reason: '', civId: best.ownerId, cityId: best.id, x: best.x, y: best.y };
    }

    if (toolId === 'seed') {
      if (!this._land[idx]) {
        return { ok: false, reason: '바다에는 씨앗을 심을 수 없습니다. 육지를 선택하세요.' };
      }
      if (this.tileOwner[idx] !== -1) {
        return { ok: false, reason: '이미 문명이 차지한 땅입니다. 무주지를 선택하세요.' };
      }
      // Strict contract boundary: suitability >= 0.35 is allowed, anything below is rejected (L-08).
      if (this._suit[idx] < TUNING.SEED_MIN_SUIT) {
        return {
          ok: false,
          reason: `척박한 땅입니다. 적합도 ${TUNING.SEED_MIN_SUIT.toFixed(2)} 이상의 비옥한 땅이 필요합니다.`,
        };
      }
      const active = this.getActiveCivs();
      if (active.length >= MAX_ACTIVE_CIVS) {
        return { ok: false, reason: `활성 문명이 이미 최대(${MAX_ACTIVE_CIVS}개)입니다.` };
      }
      for (const c of this._aliveCities) {
        if (Math.hypot(c.x - x, c.y - y) < TUNING.SEED_MIN_DIST - 1e-9) {
          return {
            ok: false,
            reason: `기존 도시와 너무 가깝습니다. ${TUNING.SEED_MIN_DIST}타일 이상 떨어진 곳을 선택하세요.`,
          };
        }
      }
      return { ok: true, reason: '', x, y };
    }

    return { ok: false, reason: '알 수 없는 섭리입니다.' };
  }

  intervene(toolId, target) {
    const v = this.getInterventionValidity(toolId, target);
    if (!v.ok) return { ok: false, message: v.reason };
    const tool = INTERVENTIONS[toolId];
    const tx = Math.floor(target.x);
    const ty = Math.floor(target.y);

    let message = '';
    let event = null;
    let effects = null;

    if (toolId === 'bless') {
      const civ = this.civs[v.civId];
      const wasBlessed = civ._blessUntil > this.year;
      civ.stability = clamp(civ.stability + TUNING.BLESS_STAB, 0, 100);
      // Overlap policy (L-07): every cast extends the remaining blessing by +30 years.
      civ._blessUntil = Math.max(civ._blessUntil, this.year) + TUNING.BLESS_YEARS;
      for (const cid of civ.cityIds) this._recalcCityCapacity(this.cities[cid], civ);
      this._recalcCiv(civ);
      event = this._emitEvent('intervene', {
        title: `축복 — ${civ.name}의 땅에 풍요가 내리다`,
        text: `하늘에서 따스한 빛이 내려와 ${civ.name}의 들판이 곡식으로 물들었다. 30년간 풍요와 평안이 함께할 것이다.`,
        civId: civ.id,
        x: tx,
        y: ty,
        importance: 2,
        involved: [civ.id],
      });
      effects = { type: 'bless', x: tx, y: ty, civId: civ.id, radius: 5 };
      message = wasBlessed
        ? `${civ.name}에 축복을 다시 내렸습니다. 풍요가 30년 더 연장됩니다.`
        : `${civ.name}에 축복을 내렸습니다. 30년간 풍요가 이어집니다.`;
    } else if (toolId === 'reveal') {
      const civ = this.civs[v.civId];
      const wasGolden = civ.goldenAgeUntil > this.year;
      civ.tech += 30 + civ.tech * 0.28;
      civ.culture += TUNING.REVEAL_CULTURE;
      civ.stability = clamp(civ.stability + TUNING.REVEAL_STAB, 0, 100);
      // Overlap policy (L-07): same extend-by-duration rule as bless — every cast adds +20
      // years to the remaining golden period (single cast from no golden age → year + 20).
      civ.goldenAgeUntil = Math.max(civ.goldenAgeUntil, this.year) + TUNING.REVEAL_GOLDEN_YEARS;
      civ._lastGoldenYear = this.year;
      civ._renewedYear = this.year;
      event = this._emitEvent('intervene', {
        title: `계시 — ${civ.name}의 현자들에게 빛이 내리다`,
        text: `밤하늘에 빛기둥이 솟구쳐 ${civ.name}의 학자들이 오래된 수수께끼를 풀어냈다. 기술과 문화가 크게 도약했다.`,
        civId: civ.id,
        x: tx,
        y: ty,
        importance: 2,
        involved: [civ.id],
      });
      if (!wasGolden) {
        this._emitEvent('golden', {
          title: `황금기, ${civ.name}의 시대가 열리다`,
          text: `계시의 여운 속에서 ${civ.name}의 학문과 예술이 만개한다. 20년간 황금기가 이어질 것이다.`,
          civId: civ.id,
          x: civ.capitalX,
          y: civ.capitalY,
          importance: 2,
          involved: [civ.id],
        });
      }
      for (const cid of civ.cityIds) this._recalcCityCapacity(this.cities[cid], civ);
      this._checkEra(civ);
      this._recalcCiv(civ);
      effects = { type: 'reveal', x: tx, y: ty, civId: civ.id, radius: 7 };
      message = wasGolden
        ? `${civ.name}에 계시를 다시 내렸습니다. 기술과 문화가 도약하고 황금기가 20년 더 연장됩니다.`
        : `${civ.name}에 계시를 내렸습니다. 기술과 문화가 도약하고 20년간 황금기가 이어집니다.`;
    } else if (toolId === 'peace') {
      const civ = this.civs[v.civId];
      const wars = [];
      for (const w of this._wars.values()) {
        if (w.a === civ.id || w.b === civ.id) wars.push(w);
      }
      const enemyNames = wars.map((w) => this.civs[w.a === civ.id ? w.b : w.a].name);
      event = this._emitEvent('intervene', {
        title: `중재 — ${civ.name}, 전쟁의 불길을 끄다`,
        text: `평화의 파문이 번지며 ${josa(civ.name, '이', '가')} 벌이던 전쟁이 멈췄다. ${enemyNames.join(', ')}의 무기도 함께 내려놓았다.`,
        civId: civ.id,
        x: tx,
        y: ty,
        importance: 2,
        involved: [civ.id, ...wars.map((w) => (w.a === civ.id ? w.b : w.a))],
      });
      for (const w of wars) this._makePeace(w, '중재');
      this._recalcCiv(civ);
      effects = { type: 'peace', x: tx, y: ty, civId: civ.id, radius: 6 };
      message = `${civ.name}의 전쟁 ${wars.length}건을 중재로 멈췄습니다.`;
    } else if (toolId === 'calamity') {
      const city = this.cities[v.cityId];
      const civ = this.civs[city.ownerId];
      const loss = 0.25 + this.rng.next() * 0.05;
      city.pop = Math.max(1, city.pop * (1 - loss));
      city.calUntil = this.year + TUNING.CALAMITY_YEARS;
      civ.stability = clamp(civ.stability - TUNING.CALAMITY_STAB, 0, 100);
      civ._recentCalamityYear = this.year;
      this._recalcCityCapacity(city, civ);
      this._recalcCiv(civ);
      event = this._emitEvent('intervene', {
        title: '재앙: 하늘에서 불이 떨어지다',
        text: `불덩이가 ${josa(city.name, '을', '를')} 덮쳤다. ${civ.name}의 도시는 순식간에 불바다가 되었고, ${Math.round(loss * 100)}%의 백성이 목숨을 잃었다.`,
        civId: civ.id,
        cityId: city.id,
        x: city.x,
        y: city.y,
        importance: 2,
        involved: [civ.id],
      });
      effects = { type: 'calamity', x: city.x, y: city.y, civId: civ.id, cityId: city.id, radius: 12 };
      message = `${city.name}에 재앙이 내렸습니다.`;
      // Collapse cascade: a decisive blow can topple a fragile civilization.
      if (civ.alive) {
        let doomed = false;
        if (civ.stability <= TUNING.CALAMITY_COLLAPSE_STAB) {
          doomed = true;
        } else if (civ.stability < 16) {
          civ._crisisYears += 1;
          if (this.rng.chance(0.3)) doomed = true;
        }
        if (doomed) {
          this._collapseCiv(civ, '대재앙');
          const successors = civ.successorIds
            .map((sid) => this.civs[sid])
            .filter((sc) => sc && sc.alive);
          // Absorption (L-02): no new successors, existing neighbours inherited instead.
          const heirs = successors.length
            ? successors
            : (Array.isArray(civ.heirIds) ? civ.heirIds : [])
                .map((hid) => this.civs[hid])
                .filter((hc) => hc && hc.alive);
          if (heirs.length === 0) {
            message = `${city.name}에 재앙이 내렸고, ${josa(civ.name, '이', '가')} 무너졌습니다.`;
          } else {
            const names = heirs.map((sc) => sc.name);
            let who;
            if (names.length === 1) {
              who = `${names[0]}에게`;
            } else {
              const head = names.slice(0, -1).map((n) => josa(n, '과', '와')).join(' ');
              who = `${head} ${names[names.length - 1]}에게`;
            }
            message = `${city.name}에 재앙이 내렸고, ${josa(civ.name, '이', '가')} 무너졌습니다. 땅과 백성은 ${who} 이어졌습니다.`;
          }
        }
      }
    } else if (toolId === 'seed') {
      const active = this.getActiveCivs();
      let maxTech = 2;
      for (const c of active) if (c.tech > maxTech) maxTech = c.tech;
      const region = this._regionName(tx, ty);
      const { civ, city } = this._createCiv({
        x: tx,
        y: ty,
        tech: Math.max(2, maxTech * 0.24 + 3),
        initialPop: 150,
        initialTiles: 14,
      });
      event = this._emitEvent('intervene', {
        title: `씨앗 — ${region}에 새 문명 ${josa(civ.name, '이', '가')} 싹트다`,
        text: `황야에 심긴 씨앗이 움트며 ${josa(civ.name, '이', '가')} 태어났다. 첫 도읍은 ${josa(city.name, '이', '가')} 되었다.`,
        civId: civ.id,
        cityId: city.id,
        x: city.x,
        y: city.y,
        importance: 2,
        involved: [civ.id],
      });
      this._emitFoundEvent(civ, city, 'seed');
      this._contactDirty = true;
      effects = { type: 'seed', x: city.x, y: city.y, civId: civ.id, cityId: city.id, radius: 4 };
      message = `황야에 씨앗을 심어 ${josa(civ.name, '이', '가')} 태어났습니다.`;
    }

    this.providence = Math.max(0, this.providence - tool.cost);
    this.version += 1;
    // The renderer reads `event.effects` for intervene visual effects.
    if (event) event.effects = effects;
    return { ok: true, message, event, effects };
  }

  /* ================================================================ */
  /* Initial setup                                                     */
  /* ================================================================ */

  _buildNeighbors() {
    const { W, H, N } = this;
    const nbr = new Int32Array(N * 8);
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = y * W + x;
        const b = i * 8;
        nbr[b] = x > 0 ? i - 1 : -1;
        nbr[b + 1] = x < W - 1 ? i + 1 : -1;
        nbr[b + 2] = y > 0 ? i - W : -1;
        nbr[b + 3] = y < H - 1 ? i + W : -1;
        nbr[b + 4] = x > 0 && y > 0 ? i - W - 1 : -1;
        nbr[b + 5] = x < W - 1 && y > 0 ? i - W + 1 : -1;
        nbr[b + 6] = x > 0 && y < H - 1 ? i + W - 1 : -1;
        nbr[b + 7] = x < W - 1 && y < H - 1 ? i + W + 1 : -1;
      }
    }
    return nbr;
  }

  _foundInitialCivs() {
    const count = Math.min(INITIAL_CIVS, MAX_ACTIVE_CIVS);
    const sites = this._pickInitialSites(count);
    const made = [];
    for (const s of sites) {
      const tech = 1 + this.rng.next() * 6;
      const tiles = TUNING.INITIAL_TILES_MIN + this.rng.int(0, TUNING.INITIAL_TILES_MAX - TUNING.INITIAL_TILES_MIN);
      const { civ, city } = this._createCiv({ x: s.x, y: s.y, tech, initialPop: 150, initialTiles: tiles });
      made.push({ civ, city });
    }
    for (const { civ, city } of made) this._emitFoundEvent(civ, city, 'initial');
    if (made.length) this._contactDirty = true;
    this._rebuildContact();
  }

  _pickInitialSites(count) {
    const { W, H, N } = this;
    const cands = [];
    for (let i = 0; i < N; i += 1) {
      if (!this._land[i]) continue;
      const s = this._suit[i];
      if (s < 0.5) continue;
      const meta = TERRAIN_META[this._terrain[i]];
      if (!meta || meta.settle < 0.3) continue;
      const x = i % W;
      const y = (i / W) | 0;
      const score = s + 0.16 * this._fresh[i] + 0.10 * this._coast[i] + 0.08 * (this._river[i] / 3) + this.rng.next() * 0.06;
      cands.push({ x, y, score });
    }
    cands.sort((a, b) => b.score - a.score);
    let fallback = null;
    for (const spacing of TUNING.SITE_SPACING_STEPS) {
      const chosen = [];
      for (const c of cands) {
        if (chosen.length >= count) break;
        let ok = true;
        for (const s of chosen) {
          if (Math.hypot(c.x - s.x, c.y - s.y) < spacing) {
            ok = false;
            break;
          }
        }
        if (ok) chosen.push(c);
      }
      if (!fallback || chosen.length > fallback.length) fallback = chosen;
      if (chosen.length >= count) return chosen;
    }
    return fallback || [];
  }

  /* ================================================================ */
  /* Naming & traits                                                   */
  /* ================================================================ */

  _pickColor() {
    const used = new Set();
    const counts = new Map();
    for (const c of this.civs) {
      counts.set(c.colorName, (counts.get(c.colorName) || 0) + 1);
      if (c.alive) used.add(c.colorName);
    }
    let pool = CIV_PALETTE.filter((p) => !used.has(p.name));
    if (!pool.length) {
      let min = Infinity;
      for (const p of CIV_PALETTE) {
        const n = counts.get(p.name) || 0;
        if (n < min) min = n;
      }
      pool = CIV_PALETTE.filter((p) => (counts.get(p.name) || 0) === min);
    }
    return this.rng.pick(pool);
  }

  _pickCivName() {
    const used = this._usedCivNames;
    const avail = CIV_NAMES.filter((n) => !used.has(n));
    if (avail.length) return this.rng.pick(avail);
    const base = this.rng.pick(CIV_NAMES);
    let k = 2;
    while (used.has(`${base} 제${k}기`)) k += 1;
    return `${base} 제${k}기`;
  }

  /** True if `name` collides with (or is a prefix of / has as prefix) any used city or civ name. */
  _cityNameConflicts(name) {
    const used = this._usedCityNames;
    if (used.has(name)) return true;
    for (const u of used) {
      if (u.startsWith(name) || name.startsWith(u)) return true;
    }
    for (const cn of CIV_NAMES) {
      if (cn === name || cn.startsWith(name) || name.startsWith(cn)) return true;
    }
    return false;
  }

  /** Syllable/morpheme-composed place name in the style of config.CITY_NAMES (L-06). */
  _generateCityName() {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const head = this.rng.pick(NAME_PREFIX);
      const suffix = hasBatchim(head)
        ? this.rng.pick(NAME_SUFFIX_C)
        : this.rng.chance(0.35)
          ? this.rng.pick(NAME_SUFFIX_V)
          : this.rng.pick(NAME_SUFFIX_C);
      // Avoid awkward clusters: no "르"+"르/리/레/른/름", no batchim+"르…", no identical seam syllable.
      if (head.endsWith('르') && /^[르리레른름를]/.test(suffix)) continue;
      if (hasBatchim(head) && /^[르를]/.test(suffix)) continue;
      if (suffix[0] === head[head.length - 1]) continue;
      const name = head + suffix;
      if (name.length < 2 || name.length > 4) continue;
      if (NAME_BLOCKLIST.some((w) => name.includes(w))) continue;
      if (this._cityNameConflicts(name)) continue;
      return name;
    }
    return null;
  }

  _pickCityName() {
    const used = this._usedCityNames;
    const avail = CITY_NAMES.filter((n) => !used.has(n));
    if (avail.length) return this.rng.pick(avail);
    const generated = this._generateCityName();
    if (generated) return generated;
    // Last-resort safety net (practically unreachable: the composed name space is huge).
    const base = this.rng.pick(CITY_NAMES);
    let k = 1;
    let name = `${base} 신시`;
    while (used.has(name)) {
      k += 1;
      name = `${base} 신시 ${k}`;
    }
    return name;
  }

  _makeTrait() {
    const keys = ['expansion', 'militarism', 'ingenuity', 'spirituality'];
    const primary = keys[this.rng.int(0, 3)];
    const trait = {};
    for (const k of keys) trait[k] = Math.round((0.15 + this.rng.next() * 0.55) * 100) / 100;
    trait[primary] = Math.round((0.72 + this.rng.next() * 0.26) * 100) / 100;
    return trait;
  }

  _traitLabel(trait) {
    const keys = ['expansion', 'militarism', 'ingenuity', 'spirituality'];
    let best = keys[0];
    for (const k of keys) if (trait[k] > trait[best]) best = k;
    const labels = {
      expansion: ['개척 기질', '상인 기질', '팽창 기질'],
      militarism: ['호전 기질', '정복자 기질', '무장 기질'],
      ingenuity: ['탐구 기질', '장인 기질', '학자 기질'],
      spirituality: ['신앙 기질', '현자 기질', '수도자 기질'],
    };
    const used = new Set();
    for (const c of this.civs) if (c.alive && c.traitLabel) used.add(c.traitLabel);
    const pool = labels[best];
    const fresh = pool.filter((l) => !used.has(l));
    return this.rng.pick(fresh.length ? fresh : pool);
  }

  _regionName(x, y) {
    const W = this.W;
    const H = this.H;
    const ew = x < W * 0.34 ? '서' : x > W * 0.66 ? '동' : '';
    const ns = y < H * 0.34 ? '북' : y > H * 0.66 ? '남' : '';
    const dir = ns || ew ? `${ns}${ew}쪽 ` : '중앙 ';
    const idx = y * W + x;
    const meta = TERRAIN_META[this._terrain[idx]];
    const tname = meta ? meta.name : '들판';
    const feat = this._river[idx] > 0 || this._fresh[idx] ? '강가 ' : this._coast[idx] ? '해안 ' : '';
    return `${dir}${feat}${tname}`;
  }

  /* ================================================================ */
  /* Civ / city lifecycle                                              */
  /* ================================================================ */

  _createCiv({ x, y, tech = 2, initialPop = 140, initialTiles = 14 }) {
    const id = this.civs.length;
    const name = this._pickCivName();
    this._usedCivNames.add(name);
    const col = this._pickColor();
    const trait = this._makeTrait();
    const civ = {
      id,
      name,
      color: { main: col.main, bright: col.bright, dark: col.dark },
      colorName: col.name,
      alive: true,
      bornYear: this.year,
      diedYear: null,
      causeOfDeath: null,
      predecessorId: null,
      successorIds: [],
      heirIds: [],
      capitalCityId: -1,
      capitalX: x,
      capitalY: y,
      tech: Math.max(0, tech),
      culture: 0,
      stability: 64,
      era: 0,
      goldenAgeUntil: -1,
      cityIds: [],
      cityCount: 0,
      pop: 0,
      land: 0,
      power: 0,
      trait,
      traitLabel: '',
      peakPop: 0,
      peakLand: 0,
      peakPower: 0,
      wars: [],
      // internal bookkeeping
      _frontier: [],
      _frontierFlags: new Uint8Array(this.N),
      _expAcc: 0,
      _crisisYears: 0,
      _renewedYear: this.year,
      _lastGoldenYear: -999,
      _blessUntil: -1,
      _recentCalamityYear: -999,
      _hasCoast: false,
      _goldenCount: 0,
      _graceUntil: this.year + TUNING.GRACE_YEARS,
      _collapseGraceUntil: -1,
    };
    civ.traitLabel = this._traitLabel(trait);
    civ.era = getEraForTech(civ.tech);
    this.civs.push(civ);
    const city = this._foundCity(civ, x, y, initialPop, { capital: true });
    if (initialTiles > 0) this._claimInitialTiles(civ, initialTiles);
    this._recalcCiv(civ);
    this._contactDirty = true;
    return { civ, city };
  }

  _claimInitialTiles(civ, count) {
    for (let k = 0; k < count; k += 1) {
      if (!this._claimOne(civ)) break;
    }
    this._recalcCiv(civ);
  }

  _nearestCityId(civ, idx) {
    const W = this.W;
    const x = idx % W;
    const y = (idx / W) | 0;
    let best = -1;
    let bestD = Infinity;
    for (const cid of civ.cityIds) {
      const c = this.cities[cid];
      if (!c || !c.alive) continue;
      const d = (c.x - x) * (c.x - x) + (c.y - y) * (c.y - y);
      if (d < bestD) {
        bestD = d;
        best = cid;
      }
    }
    return best;
  }

  _isCoastalTile(x, y) {
    const idx = y * this.W + x;
    const base = idx * 8;
    for (let d = 0; d < 8; d += 1) {
      const ni = this._nbr[base + d];
      if (ni >= 0 && !this._land[ni]) return true;
    }
    return false;
  }

  /** Site quality from suitability of the tile + 5x5 neighborhood and water features. 0.12..1.35 */
  _siteQuality(idx) {
    const { W, H } = this;
    const suit = this._suit;
    const x = idx % W;
    const y = (idx / W) | 0;
    let sum = 0;
    let cnt = 0;
    for (let dy = -2; dy <= 2; dy += 1) {
      const yy = y + dy;
      if (yy < 0 || yy >= H) continue;
      for (let dx = -2; dx <= 2; dx += 1) {
        const xx = x + dx;
        if (xx < 0 || xx >= W) continue;
        const j = yy * W + xx;
        if (!this._land[j]) continue;
        sum += suit[j];
        cnt += 1;
      }
    }
    const avg = cnt > 0 ? sum / cnt : suit[idx];
    let q = suit[idx] * 0.5 + avg * 0.5;
    if (this._fresh[idx]) q += 0.08;
    if (this._coast[idx]) q += 0.05;
    if (this._river[idx] > 0) q += 0.07;
    const meta = TERRAIN_META[this._terrain[idx]];
    if (meta) q += meta.food * 0.05;
    return clamp(q, 0.12, 1.35);
  }

  /** Capacity a city would have under `civ` without mutating state (used by absorption projection). */
  _capacityFor(city, civ) {
    let mult = 1 + TUNING.CAP_ERA * civ.era;
    if (civ._blessUntil > this.year) mult *= TUNING.BLESS_CAP;
    if (city.calUntil > this.year) mult *= TUNING.CALAMITY_CAP;
    return Math.max(40, Math.round(city.baseCapacity * mult));
  }

  _recalcCityCapacity(city, civ) {
    city.capacity = this._capacityFor(city, civ);
  }

  _foundCity(civ, x, y, pop, opts = {}) {
    const idx = y * this.W + x;
    const quality = this._siteQuality(idx);
    const city = {
      id: this.cities.length,
      ownerId: civ.id,
      name: this._pickCityName(),
      x,
      y,
      pop,
      foundedYear: this.year,
      alive: true,
      capacity: 0,
      quality,
      isCapital: !!opts.capital,
      lastOwnerId: civ.id,
      coastal: this._isCoastalTile(x, y),
      tiles: 0,
      baseCapacity: TUNING.CAP_BASE * quality,
      calUntil: -1,
    };
    this.cities.push(city);
    this._aliveCities.add(city);
    this._usedCityNames.add(city.name);
    civ.cityIds.push(city.id);
    this.cityTile[idx] = city.id;
    this.tileOwner[idx] = civ.id;
    city.tiles = 1;
    this._recalcCityCapacity(city, civ);
    city.pop = Math.min(city.pop, city.capacity);
    if (opts.capital) {
      city.isCapital = true;
      civ.capitalCityId = city.id;
      civ.capitalX = x;
      civ.capitalY = y;
    }
    // Expose newly adjacent unowned tiles to the frontier, flag foreign borders.
    const base = idx * 8;
    for (let d = 0; d < 8; d += 1) {
      const ni = this._nbr[base + d];
      if (ni < 0) continue;
      if (this._land[ni] && this.tileOwner[ni] === -1) {
        this._frontierAdd(civ, ni);
      } else if (this.tileOwner[ni] >= 0 && this.tileOwner[ni] !== civ.id) {
        this._contactDirty = true;
      }
    }
    return city;
  }

  _ensureCapital(civ) {
    if (!civ.alive) return;
    const cur = this.cities[civ.capitalCityId];
    if (cur && cur.alive && cur.ownerId === civ.id) return;
    let best = null;
    let bestScore = -Infinity;
    for (const cid of civ.cityIds) {
      const c = this.cities[cid];
      if (!c || !c.alive || c.ownerId !== civ.id) continue;
      const sc = c.pop + c.tiles * 2;
      if (sc > bestScore) {
        bestScore = sc;
        best = c;
      }
    }
    if (cur && cur.id !== (best ? best.id : -1)) cur.isCapital = false;
    if (best) {
      for (const cid of civ.cityIds) {
        const c = this.cities[cid];
        if (c) c.isCapital = c.id === best.id;
      }
      civ.capitalCityId = best.id;
      civ.capitalX = best.x;
      civ.capitalY = best.y;
    } else {
      civ.capitalCityId = -1;
    }
  }

  _syncWars(civ) {
    if (!civ.alive) {
      civ.wars = [];
      return;
    }
    const list = [];
    for (const war of this._wars.values()) {
      if (war.a === civ.id) list.push(war.b);
      else if (war.b === civ.id) list.push(war.a);
    }
    list.sort((a, b) => a - b);
    civ.wars = list;
  }

  _computePower(civ) {
    if (!civ.alive) return 0;
    const popTerm = Math.pow(Math.max(0, civ.pop), 0.72);
    const techTerm = 1 + civ.tech * 0.0045 + civ.era * 0.1;
    const stabTerm = 0.6 + 0.4 * (civ.stability / 100);
    const milTerm = 1 + civ.trait.militarism * 0.28;
    const golden = civ.goldenAgeUntil > this.year ? 1.08 : 1;
    const v = (popTerm * techTerm * stabTerm * milTerm * golden + civ.land * 0.55) * 10;
    return Math.round(v) / 10;
  }

  /** Recompute cached aggregates for a civ from its cities & active wars. */
  _recalcCiv(civ) {
    if (!civ.alive) {
      civ.cityIds = [];
      civ.cityCount = 0;
      civ.pop = 0;
      civ.land = 0;
      civ.power = 0;
      civ.wars = [];
      return;
    }
    const ids = civ.cityIds;
    let pop = 0;
    let land = 0;
    let hasCoast = false;
    for (let i = 0; i < ids.length; i += 1) {
      const c = this.cities[ids[i]];
      if (!c || !c.alive || c.ownerId !== civ.id) {
        ids.splice(i, 1);
        i -= 1;
        continue;
      }
      pop += c.pop;
      land += c.tiles;
      if (c.coastal) hasCoast = true;
    }
    civ.cityCount = ids.length;
    civ.pop = Math.round(pop);
    civ.land = land;
    civ._hasCoast = hasCoast;
    this._ensureCapital(civ);
    this._syncWars(civ);
    civ.power = this._computePower(civ);
    if (civ.pop > civ.peakPop) civ.peakPop = civ.pop;
    if (civ.land > civ.peakLand) civ.peakLand = civ.land;
    if (civ.power > civ.peakPower) civ.peakPower = civ.power;
  }

  /** Retire a civilization from history (shared by conquest and internal collapse). */
  _retireCiv(civ, cause, lastCapX, lastCapY) {
    for (const [key, war] of Array.from(this._wars.entries())) {
      if (war.a === civ.id || war.b === civ.id) this._wars.delete(key);
    }
    civ.alive = false;
    civ.diedYear = this.year;
    civ.causeOfDeath = cause;
    civ.cityIds = [];
    civ.cityCount = 0;
    civ.pop = 0;
    civ.land = 0;
    civ.power = 0;
    civ.wars = [];
    civ.capitalCityId = -1;
    civ.capitalX = lastCapX;
    civ.capitalY = lastCapY;
    civ.goldenAgeUntil = -1;
    civ._frontier = [];
    civ._crisisYears = 0;
    civ._expAcc = 0;
    // Lineage fields (successorIds / heirIds) are intentionally left intact as history.
    // A collapse is a change of regime, not a reason to keep squeezing the same slot:
    // restart cap-pressure accumulation so the replacement is not immediately crushed.
    if (this._capPressureTargetId === civ.id) this._capPressureTargetId = -1;
    this._capStreak = 0;
    this._contactDirty = true;
    for (const c of this.civs) if (c.alive) this._syncWars(c);
  }

  _collapseCiv(civ, cause, killer = null, fallenCity = null) {
    if (!civ.alive) return;
    const lastCapX = civ.capitalX;
    const lastCapY = civ.capitalY;
    const lastCity = fallenCity || this.cities[civ.capitalCityId] || this.cities[civ.cityIds[0]] || null;
    const lastName = lastCity ? lastCity.name : null;

    // --- Conquest: the last city has already passed to the conqueror; no successor inherits.
    if (cause === '정복') {
      const doomed = new Set(civ.cityIds);
      for (const cid of civ.cityIds) {
        const c = this.cities[cid];
        if (!c || !c.alive) continue;
        this.ruins.push({ x: c.x, y: c.y, name: c.name, year: this.year, ownerName: civ.name });
        c.alive = false;
        c.pop = 0;
        c.isCapital = false;
        c.tiles = 0;
        this._aliveCities.delete(c);
        // ownerId is kept as the historical last owner
      }
      if (this.ruins.length > 60) this.ruins.splice(0, this.ruins.length - 60);

      // Free every tile owned by the fallen cities and let neighbours move in.
      const { N } = this;
      for (let i = 0; i < N; i += 1) {
        const cid = this.cityTile[i];
        if (cid < 0 || !doomed.has(cid)) continue;
        this.tileOwner[i] = -1;
        this.cityTile[i] = -1;
        const base = i * 8;
        for (let d = 0; d < 8; d += 1) {
          const ni = this._nbr[base + d];
          if (ni < 0) continue;
          const o = this.tileOwner[ni];
          if (o >= 0 && o !== civ.id) {
            const nc = this.civs[o];
            if (nc && nc.alive) this._frontierAdd(nc, i);
          }
        }
      }

      this._retireCiv(civ, cause, lastCapX, lastCapY);
      let title;
      let text;
      if (killer) {
        title = `멸망 — ${civ.name}, ${killer.name}의 손에 스러지다`;
        text = lastName
          ? `${killer.name}의 군대가 마지막 도읍 ${josa(lastName, '을', '를')} 함락시켰다. ${civ.name}의 이름은 이제 연대기 속에만 남는다.`
          : `${killer.name}의 군대가 ${civ.name}의 마지막 도읍을 함락시켰다. ${civ.name}의 이름은 이제 연대기 속에만 남는다.`;
      } else {
        title = `멸망 — ${civ.name}, 전란 속에 스러지다`;
        text = `${civ.name}의 마지막 도읍이 함락되었다. ${civ.name}의 이름은 이제 연대기 속에만 남는다.`;
      }
      this._emitEvent('collapse', {
        title,
        text,
        civId: civ.id,
        x: lastCapX,
        y: lastCapY,
        importance: 3,
        involved: killer ? [civ.id, killer.id] : [civ.id],
        heirIds: [],
      });
      return;
    }

    // --- Internal collapse / calamity: separate the end of the polity from the survival of society.
    const livingCities = [];
    const seen = new Set();
    for (const cid of civ.cityIds) {
      const c = this.cities[cid];
      if (!c || !c.alive || c.ownerId !== civ.id || seen.has(cid)) continue;
      seen.add(cid);
      livingCities.push(c);
    }

    if (livingCities.length === 0) {
      // Defensive fallback: should not occur for non-conquest collapse.
      this._retireCiv(civ, cause, lastCapX, lastCapY);
      const title = cause === '대재앙'
        ? `멸망 — ${civ.name}, 하늘의 분노에 스러지다`
        : `멸망 — ${civ.name}, 혼란과 쇠퇴 끝에 스러지다`;
      const text = cause === '대재앙'
        ? `거듭된 재앙 앞에 ${civ.name}의 도읍은 불에 타 무너졌다. 살아남은 이들은 뿔뿔이 흩어지고, 그 자리에는 폐허만 남았다.`
        : `오랜 내란과 흉년, 권력의 부패로 ${civ.name}의 도읍들은 하나둘 불길에 휩싸였다. 마지막 불꽃이 꺼지고 황야가 도읍을 삼켰다.`;
      this._emitEvent('collapse', {
        title,
        text,
        civId: civ.id,
        x: lastCapX,
        y: lastCapY,
        importance: 3,
        involved: [civ.id],
        successorIds: [],
        heirIds: [],
      });
      return;
    }

    // Old capital (or largest city) anchors the first successor.
    let oldCapital = null;
    for (const c of livingCities) {
      if (c.id === civ.capitalCityId) {
        oldCapital = c;
        break;
      }
    }
    if (!oldCapital) {
      oldCapital = livingCities.reduce((best, c) => {
        if (!best) return c;
        if (c.pop > best.pop) return c;
        if (c.pop === best.pop && c.id < best.id) return c;
        return best;
      }, null);
    }

    const activeCount = this.getActiveCivs().length;
    const slotsAfter = Math.max(1, MAX_ACTIVE_CIVS - (activeCount - 1));

    // L-02: at the cap (slotsAfter === 1) bordering neighbours may absorb the old cities instead
    // of a single successor taking everything. No new civ is created, so the active count drops
    // (12 → 11) and the freed slot lets multi-successor splits / rebirth / the seed tool breathe.
    if (slotsAfter === 1) {
      const borderIds = this._findBorderNeighbors(civ);
      if (borderIds.length > 0) {
        const absorbChance =
          borderIds.length === 1 ? TUNING.ABSORB_CHANCE_ONE : TUNING.ABSORB_CHANCE_MANY;
        if (
          this.rng.chance(absorbChance) &&
          this._tryAbsorbCiv(civ, livingCities, cause, borderIds, lastCapX, lastCapY)
        ) {
          return;
        }
      }
    }

    const n = livingCities.length;
    let k;
    if (n <= 2 || slotsAfter === 1) {
      k = 1;
    } else {
      k = 2;
      if (n >= 4 && slotsAfter >= 3 && this.rng.chance(0.5)) k = 3;
    }
    k = Math.min(k, slotsAfter, n, 3);

    // Closest cities stay with the main successor; farthest cities become separate successors.
    const rest = livingCities.filter((c) => c.id !== oldCapital.id);
    rest.sort((a, b) => {
      const da = Math.hypot(a.x - oldCapital.x, a.y - oldCapital.y);
      const db = Math.hypot(b.x - oldCapital.x, b.y - oldCapital.y);
      if (da !== db) return da - db;
      if (a.pop !== b.pop) return b.pop - a.pop;
      return a.id - b.id;
    });
    const mainCount = n - (k - 1);
    const groups = [[oldCapital, ...rest.slice(0, mainCount - 1)]];
    const remote = rest.slice(mainCount - 1).reverse();
    for (const c of remote) groups.push([c]);

    const created = [];
    for (let gi = 0; gi < groups.length; gi += 1) {
      const opts = {
        legacy: true,
        popFactor: 0.86 + this.rng.next() * 0.06,
        techRatio: 0.74 + this.rng.next() * 0.10,
        cultureRatio: 0.48 + this.rng.next() * 0.12,
        stabilityMin: 58,
        stabilityMax: 68,
        graceYears: 15 + this.rng.int(0, 5),
        collapseGraceYears:
          TUNING.COLLAPSE_GRACE_MIN +
          this.rng.int(0, TUNING.COLLAPSE_GRACE_MAX - TUNING.COLLAPSE_GRACE_MIN),
      };
      if (gi === 0) {
        // Color continuity: the main successor keeps the old banner.
        opts.color = {
          main: civ.color.main,
          bright: civ.color.bright,
          dark: civ.color.dark,
          name: civ.colorName,
        };
      }
      created.push(this._createSuccessorCiv(civ, groups[gi], opts));
    }

    // Defensive: every tile of the old polity must now belong to a successor.
    const { N } = this;
    let leftover = 0;
    for (let i = 0; i < N; i += 1) {
      if (this.tileOwner[i] !== civ.id) continue;
      leftover += 1;
      const cid = this.cityTile[i];
      const c = cid >= 0 ? this.cities[cid] : null;
      if (c && c.alive && c.ownerId !== civ.id) {
        this.tileOwner[i] = c.ownerId;
        c.tiles += 1;
      } else {
        let best = null;
        let bestD = Infinity;
        const x = i % this.W;
        const y = (i / this.W) | 0;
        for (const sc of created) {
          for (const scid of sc.cityIds) {
            const cc = this.cities[scid];
            if (!cc || !cc.alive) continue;
            const d = (cc.x - x) * (cc.x - x) + (cc.y - y) * (cc.y - y);
            if (d < bestD) {
              bestD = d;
              best = cc;
            }
          }
        }
        if (!best) {
          throw new Error(`Simulation: collapsed civilization ${civ.id} owns tile ${i} with no successor`);
        }
        this.tileOwner[i] = best.ownerId;
        this.cityTile[i] = best.id;
        best.tiles += 1;
      }
    }
    if (leftover > 0) for (const sc of created) this._recalcCiv(sc);
    for (let i = 0; i < N; i += 1) {
      if (this.tileOwner[i] === civ.id) {
        throw new Error(`Simulation: collapsed civilization ${civ.id} still owns tile ${i}`);
      }
    }

    this._retireCiv(civ, cause, lastCapX, lastCapY);

    const successorIds = created.map((c) => c.id);
    civ.heirIds = successorIds.slice();
    const mainSucc = created[0];
    const oldCapName = oldCapital.name;
    const remoteBits = [];
    for (let j = 1; j < created.length; j += 1) {
      const sc = created[j];
      const cap = sc.capitalCityId >= 0 ? this.cities[sc.capitalCityId] : null;
      remoteBits.push(`${cap ? cap.name : oldCapName} 등지에는 ${josa(sc.name, '이', '가')}`);
    }

    let title;
    let text;
    if (cause === '대재앙') {
      title = `멸망 — ${civ.name}, 하늘의 분노에 스러지다`;
      if (created.length === 1) {
        text = `거듭된 재앙으로 ${civ.name}의 도읍 ${josa(oldCapName, '이', '가')} 불에 탔다. 그러나 살아남은 백성은 땅을 떠나지 않았다. 옛 도읍 ${josa(oldCapName, '을', '를')} 중심으로 ${josa(mainSucc.name, '이', '가')} 새 깃발을 올리고 땅과 사람들을 이어받았다.`;
      } else {
        text = `거듭된 재앙으로 ${civ.name}의 도읍이 불에 탔지만, 살아남은 이들은 땅을 떠나지 않았다. 옛 영토는 여러 후계 국가로 나뉘어 옛 도읍 ${oldCapName}의 ${josa(mainSucc.name, '이', '가')} 백성과 땅을 이어받았고, ${remoteBits.join(', ')} 새 깃발을 올렸다.`;
      }
    } else {
      title = `멸망 — ${civ.name}, 혼란과 쇠퇴 끝에 스러지다`;
      if (created.length === 1) {
        text = `오랜 내란과 흉년 끝에 ${civ.name}의 중앙 권력이 무너졌다. 그러나 도시와 백성은 사라지지 않았다. 옛 도읍 ${josa(oldCapName, '을', '를')} 중심으로 ${josa(mainSucc.name, '이', '가')} 새 깃발을 올리고 땅과 사람들을 이어받았다.`;
      } else {
        text = `${civ.name}의 중앙 권력이 무너지자 옛 영토는 여러 후계 국가로 나뉘었다. 옛 도읍 ${oldCapName}의 ${josa(mainSucc.name, '이', '가')} 백성과 땅을 이어받았고, ${remoteBits.join(', ')} 새 깃발을 올렸다.`;
      }
    }
    this._emitEvent('collapse', {
      title,
      text,
      civId: civ.id,
      x: lastCapX,
      y: lastCapY,
      importance: 3,
      involved: [civ.id, ...successorIds],
      successorIds,
      heirIds: successorIds,
    });
  }

  /** Alive civilizations sharing a tile border (8-neighbourhood) with `civ`. Sorted by id. */
  _findBorderNeighbors(civ) {
    const found = new Set();
    const { N } = this;
    for (let i = 0; i < N; i += 1) {
      if (this.tileOwner[i] !== civ.id) continue;
      const base = i * 8;
      for (let d = 0; d < 8; d += 1) {
        const ni = this._nbr[base + d];
        if (ni < 0) continue;
        const o = this.tileOwner[ni];
        if (o < 0 || o === civ.id) continue;
        const other = this.civs[o];
        if (other && other.alive && other.id !== civ.id && other.cityCount > 0) found.add(o);
      }
    }
    return Array.from(found).sort((a, b) => a - b);
  }

  /**
   * L-02 cap absorption: hand every city of `civ` to its bordering `neighborIds` (split as evenly
   * and geographically as possible). Returns true when absorbed; returns false without touching
   * state if the projected shares would create a monopoly (caller then falls back to a successor).
   */
  _tryAbsorbCiv(civ, livingCities, cause, neighborIds, lastCapX, lastCapY) {
    const neighbors = neighborIds
      .map((id) => this.civs[id])
      .filter((n) => n && n.alive && n.cityCount > 0 && n.id !== civ.id);
    if (!neighbors.length) return false;
    const cities = livingCities.slice();
    if (!cities.length) return false;
    const nCount = neighbors.length;
    const { W, N } = this;

    // Nearest owned tile distance from every old city to every neighbour's realm.
    const distSq = new Map();
    for (const c of cities) {
      const row = new Map();
      for (const n of neighbors) row.set(n.id, Infinity);
      distSq.set(c.id, row);
    }
    const neighborSet = new Set(neighbors.map((n) => n.id));
    for (let i = 0; i < N; i += 1) {
      const o = this.tileOwner[i];
      if (!neighborSet.has(o)) continue;
      const x = i % W;
      const y = (i / W) | 0;
      for (const c of cities) {
        const dx = c.x - x;
        const dy = c.y - y;
        const d2 = dx * dx + dy * dy;
        const row = distSq.get(c.id);
        if (d2 < row.get(o)) row.set(o, d2);
      }
    }
    const dist = (c, n) => {
      const d2 = distSq.get(c.id).get(n.id);
      return Number.isFinite(d2) ? Math.sqrt(d2) : 1e6;
    };

    // Population factor per city (same 0.86..0.92 range as legacy successors).
    const popFactor = new Map();
    for (const c of cities) popFactor.set(c.id, 0.86 + this.rng.next() * 0.06);

    // Projected totals after absorption (old polity disappears, its cities go to neighbours).
    let basePop = 0;
    let baseLand = 0;
    for (const c of this.civs) {
      if (!c.alive || c.id === civ.id) continue;
      basePop += c.pop;
      baseLand += c.land;
    }
    let estPop = basePop;
    for (const c of cities) estPop += c.pop * 0.89;
    const totalLandAfter = baseLand + civ.land;

    const assignment = new Map(); // neighborId -> City[]
    const assignedCount = new Map();
    const assignedPop = new Map();
    const assignedLand = new Map();
    for (const n of neighbors) {
      assignment.set(n.id, []);
      assignedCount.set(n.id, 0);
      assignedPop.set(n.id, 0);
      assignedLand.set(n.id, 0);
    }
    const projectedPopOf = (c, n) => {
      // Keep the full 0.86..0.92 inheritance ratio: an absorbed city may temporarily sit above
      // a lower-era neighbour's capacity and then shrink naturally via logistic growth.
      return Math.max(1, c.pop * popFactor.get(c.id));
    };
    const place = (c, n) => {
      assignment.get(n.id).push(c);
      assignedCount.set(n.id, assignedCount.get(n.id) + 1);
      assignedPop.set(n.id, assignedPop.get(n.id) + projectedPopOf(c, n));
      assignedLand.set(n.id, assignedLand.get(n.id) + c.tiles);
    };
    const chooseNeighborFor = (c) => {
      let best = null;
      let bestScore = Infinity;
      for (const n of neighbors) {
        const projPop = n.pop + assignedPop.get(n.id) + projectedPopOf(c, n);
        const projLand = n.land + assignedLand.get(n.id) + c.tiles;
        let score =
          dist(c, n) +
          assignedCount.get(n.id) * TUNING.ABSORB_BURDEN_CITY +
          assignedPop.get(n.id) * TUNING.ABSORB_BURDEN_POP;
        if (estPop > 0 && projPop / estPop > TUNING.ABSORB_TARGET_SHARE) score += 5000;
        if (totalLandAfter > 0 && projLand / totalLandAfter > TUNING.ABSORB_TARGET_SHARE) score += 5000;
        if (score < bestScore) {
          bestScore = score;
          best = n;
        }
      }
      return best;
    };

    if (nCount > 1 && cities.length >= nCount) {
      // Guarantee every neighbour at least one city: greedy minimum-distance matching.
      const pairs = [];
      for (const c of cities) {
        for (const n of neighbors) pairs.push({ c, n, d: dist(c, n) });
      }
      pairs.sort((a, b) => a.d - b.d || a.n.id - b.n.id || a.c.id - b.c.id);
      const takenCities = new Set();
      const assignedNeighbors = new Set();
      for (const p of pairs) {
        if (assignedNeighbors.has(p.n.id) || takenCities.has(p.c.id)) continue;
        assignedNeighbors.add(p.n.id);
        takenCities.add(p.c.id);
        place(p.c, p.n);
      }
      const rest = cities.filter((c) => !takenCities.has(c.id));
      rest.sort((a, b) => b.pop - a.pop || a.id - b.id);
      for (const c of rest) place(c, chooseNeighborFor(c));
    } else {
      const ordered = cities.slice().sort((a, b) => b.pop - a.pop || a.id - b.id);
      for (const c of ordered) place(c, chooseNeighborFor(c));
    }

    // Firm monopoly guard on the projected outcome.
    let totalPopAfter = basePop;
    for (const n of neighbors) totalPopAfter += assignedPop.get(n.id);
    for (const n of neighbors) {
      const projPop = n.pop + assignedPop.get(n.id);
      const projLand = n.land + assignedLand.get(n.id);
      if (totalPopAfter > 0 && projPop / totalPopAfter > TUNING.ABSORB_MAX_POP_SHARE + 1e-9) return false;
      if (totalLandAfter > 0 && projLand / totalLandAfter > TUNING.ABSORB_MAX_LAND_SHARE + 1e-9) return false;
    }

    const absorbedIds = neighbors.filter((n) => assignment.get(n.id).length > 0).map((n) => n.id);
    if (!absorbedIds.length) return false;

    // --- Commit: transfer cities (population, capacity, owners) and every old tile.
    for (const n of neighbors) {
      for (const c of assignment.get(n.id)) {
        const oi = civ.cityIds.indexOf(c.id);
        if (oi >= 0) civ.cityIds.splice(oi, 1);
        if (!n.cityIds.includes(c.id)) n.cityIds.push(c.id);
        c.ownerId = n.id;
        c.lastOwnerId = civ.id;
        c.isCapital = false;
        c.pop = Math.max(1, c.pop * popFactor.get(c.id));
        this._recalcCityCapacity(c, n);
      }
    }
    const movedCities = new Set(cities.map((c) => c.id));
    for (let i = 0; i < N; i += 1) {
      const cid = this.cityTile[i];
      if (cid < 0 || !movedCities.has(cid)) continue;
      const c = this.cities[cid];
      const n = this.civs[c.ownerId];
      this.tileOwner[i] = n.id;
      const base = i * 8;
      for (let d = 0; d < 8; d += 1) {
        const ni = this._nbr[base + d];
        if (ni < 0) continue;
        if (this.tileOwner[ni] === -1) {
          if (this._land[ni]) this._frontierAdd(n, ni);
        } else if (this.tileOwner[ni] !== n.id) {
          this._contactDirty = true;
        }
      }
    }
    // Defensive: no tile of the old polity may stay unowned/owned by the dead civ.
    for (let i = 0; i < N; i += 1) {
      if (this.tileOwner[i] !== civ.id) continue;
      const x = i % W;
      const y = (i / W) | 0;
      let bestCity = null;
      let bestD = Infinity;
      for (const n of neighbors) {
        for (const ncid of n.cityIds) {
          const nc = this.cities[ncid];
          if (!nc || !nc.alive || nc.ownerId !== n.id) continue;
          const dd = (nc.x - x) * (nc.x - x) + (nc.y - y) * (nc.y - y);
          if (dd < bestD) {
            bestD = dd;
            bestCity = nc;
          }
        }
      }
      if (!bestCity) {
        throw new Error(`Simulation: collapsed civilization ${civ.id} owns tile ${i} with no neighbour heir`);
      }
      this.tileOwner[i] = bestCity.ownerId;
      this.cityTile[i] = bestCity.id;
      bestCity.tiles += 1;
    }

    const grace =
      TUNING.COLLAPSE_GRACE_MIN +
      this.rng.int(0, TUNING.COLLAPSE_GRACE_MAX - TUNING.COLLAPSE_GRACE_MIN);
    for (const nid of absorbedIds) {
      const n = this.civs[nid];
      this._recalcCiv(n);
      n._collapseGraceUntil = Math.max(n._collapseGraceUntil || -1, this.year + grace);
    }
    for (let i = 0; i < N; i += 1) {
      if (this.tileOwner[i] === civ.id) {
        throw new Error(`Simulation: absorbed civilization ${civ.id} still owns tile ${i}`);
      }
    }

    this._contactDirty = true;
    this._slotHoldUntil = Math.max(this._slotHoldUntil || -1, this.year + TUNING.ABSORB_SLOT_HOLD_YEARS);
    this._retireCiv(civ, cause, lastCapX, lastCapY);
    civ.heirIds = absorbedIds.slice();

    const { title, text } = this._buildAbsorbEventText(civ, absorbedIds, assignment, cause);
    this._emitEvent('collapse', {
      title,
      text,
      civId: civ.id,
      x: lastCapX,
      y: lastCapY,
      importance: 3,
      involved: [civ.id, ...absorbedIds],
      successorIds: [],
      heirIds: absorbedIds,
    });
    return true;
  }

  /** Natural Korean chronicle text for a cap absorption collapse (title ≤ 80, text ≤ 200). */
  _buildAbsorbEventText(civ, absorbedIds, assignment, cause) {
    const base =
      cause === '대재앙'
        ? '거듭된 재앙으로 중앙 권력이 무너지자 이웃 나라들이 혼란을 틈타 도시들을 나누어 흡수했다. 그러나 도시와 백성은 사라지지 않았다. '
        : '중앙 권력이 무너지자 이웃 나라들이 혼란을 틈타 도시들을 나누어 흡수했다. 그러나 도시와 백성은 사라지지 않았다. ';
    const shortBase =
      cause === '대재앙'
        ? '거듭된 재앙으로 권력이 무너지자 이웃들이 도시를 나누어 흡수했다. 그러나 도시와 백성은 사라지지 않았다. '
        : '중앙 권력이 무너지자 이웃들이 도시를 나누어 흡수했다. 그러나 도시와 백성은 사라지지 않았다. ';
    const title =
      cause === '대재앙'
        ? `멸망 — ${civ.name}, 재앙 뒤 이웃 나라들에 흡수되다`
        : `멸망 — ${civ.name}, 이웃 나라들에 흡수되다`;
    const build = (baseText, listCities) => {
      const parts = [];
      for (const nid of absorbedIds) {
        const n = this.civs[nid];
        const cs = assignment.get(nid);
        let label;
        if (!listCities || listCities === 'all') {
          label = cs.map((c) => c.name).join('·');
        } else if (listCities === 'two') {
          label =
            cs.length <= 2
              ? cs.map((c) => c.name).join('·')
              : `${cs.slice(0, 2).map((c) => c.name).join('·')} 등 ${cs.length}개 도시`;
        } else {
          label = `${cs.length}개 도시`;
        }
        parts.push(`${josa(n.name, '이', '가')} ${josa(label, '을', '를')}`);
      }
      return `${baseText}${parts.join(', ')} 이어받았다.`;
    };
    const candidates = [
      build(base, 'all'),
      build(base, 'two'),
      build(shortBase, 'two'),
      build(shortBase, 'count'),
    ];
    for (const t of candidates) if (t.length <= 200) return { title, text: t };
    // Extremely many neighbours: names only (still names every heir and stays grammatical).
    const names = absorbedIds.map((nid) => josa(this.civs[nid].name, '이', '가')).join(', ');
    const fallback = `${shortBase}${names} 땅과 백성을 나누어 이어받았다.`;
    return { title, text: fallback.length <= 200 ? fallback : `${shortBase}${names} 이어받았다.`.slice(0, 200) };
  }

  /**
   * Spawn a successor/breakaway civilization from `cities` of `parent`.
   * Defaults preserve the independence-split behavior; `opts` overrides color, inheritance
   * ratios, stability range, grace period, population factor, and predecessor linkage.
   */
  _createSuccessorCiv(parent, cities, opts = {}) {
    const id = this.civs.length;
    const name = this._pickCivName();
    this._usedCivNames.add(name);
    let col;
    if (opts.color) {
      const oc = opts.color;
      col = {
        main: oc.main,
        bright: oc.bright,
        dark: oc.dark,
        name:
          oc.name !== undefined
            ? oc.name
            : oc.colorName !== undefined
              ? oc.colorName
              : opts.colorName !== undefined
                ? opts.colorName
                : parent.colorName,
      };
    } else {
      col = this._pickColor();
    }
    const trait = this._makeTrait();
    const drawRatio = (v, defMin, defMax) => {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (Array.isArray(v) && v.length >= 2) return v[0] + this.rng.next() * (v[1] - v[0]);
      if (v && typeof v === 'object' && Number.isFinite(v.min) && Number.isFinite(v.max)) {
        return v.min + this.rng.next() * (v.max - v.min);
      }
      return defMin + this.rng.next() * (defMax - defMin);
    };
    const techRatio = drawRatio(opts.techRatio, 0.58, 0.68);
    let cultureRatio;
    if (typeof opts.cultureRatio === 'number' && Number.isFinite(opts.cultureRatio)) {
      cultureRatio = opts.cultureRatio;
    } else if (Array.isArray(opts.cultureRatio) && opts.cultureRatio.length >= 2) {
      cultureRatio = opts.cultureRatio[0] + this.rng.next() * (opts.cultureRatio[1] - opts.cultureRatio[0]);
    } else if (
      opts.cultureRatio &&
      typeof opts.cultureRatio === 'object' &&
      Number.isFinite(opts.cultureRatio.min) &&
      Number.isFinite(opts.cultureRatio.max)
    ) {
      cultureRatio = opts.cultureRatio.min + this.rng.next() * (opts.cultureRatio.max - opts.cultureRatio.min);
    } else {
      cultureRatio = 0.35;
    }
    let popFactor;
    if (typeof opts.popFactor === 'number' && Number.isFinite(opts.popFactor)) {
      popFactor = opts.popFactor;
    } else if (Array.isArray(opts.popFactor) && opts.popFactor.length >= 2) {
      popFactor = opts.popFactor[0] + this.rng.next() * (opts.popFactor[1] - opts.popFactor[0]);
    } else if (
      opts.popFactor &&
      typeof opts.popFactor === 'object' &&
      Number.isFinite(opts.popFactor.min) &&
      Number.isFinite(opts.popFactor.max)
    ) {
      popFactor = opts.popFactor.min + this.rng.next() * (opts.popFactor.max - opts.popFactor.min);
    } else {
      popFactor = 1;
    }
    let sMin = opts.stabilityMin;
    let sMax = opts.stabilityMax;
    if (sMin === undefined && typeof opts.stabilityBase === 'number') {
      sMin = opts.stabilityBase;
      sMax = opts.stabilityBase + 10;
    }
    if (sMin === undefined) sMin = 55;
    if (sMax === undefined) sMax = 65;
    if (sMax < sMin) {
      const tmp = sMin;
      sMin = sMax;
      sMax = tmp;
    }
    const stability = clamp(sMin + this.rng.next() * (sMax - sMin), 0, 100);
    let graceYears = TUNING.GRACE_YEARS;
    if (typeof opts.graceYears === 'number' && Number.isFinite(opts.graceYears)) {
      graceYears = opts.graceYears;
    } else if (Array.isArray(opts.graceYears) && opts.graceYears.length >= 2) {
      graceYears = opts.graceYears[0] + this.rng.next() * (opts.graceYears[1] - opts.graceYears[0]);
    }
    let collapseGraceYears = 0;
    if (typeof opts.collapseGraceYears === 'number' && Number.isFinite(opts.collapseGraceYears)) {
      collapseGraceYears = Math.max(0, opts.collapseGraceYears);
    } else if (Array.isArray(opts.collapseGraceYears) && opts.collapseGraceYears.length >= 2) {
      collapseGraceYears = Math.max(0, opts.collapseGraceYears[0] + this.rng.next() * (opts.collapseGraceYears[1] - opts.collapseGraceYears[0]));
    }
    const tech = Math.max(1, parent.tech * techRatio);
    const civ = {
      id,
      name,
      color: { main: col.main, bright: col.bright, dark: col.dark },
      colorName: col.name,
      alive: true,
      bornYear: this.year,
      diedYear: null,
      causeOfDeath: null,
      predecessorId: null,
      successorIds: [],
      heirIds: [],
      capitalCityId: -1,
      capitalX: cities[0].x,
      capitalY: cities[0].y,
      tech,
      culture: parent.culture * cultureRatio,
      stability,
      era: 0,
      goldenAgeUntil: -1,
      cityIds: [],
      cityCount: 0,
      pop: 0,
      land: 0,
      power: 0,
      trait,
      traitLabel: '',
      peakPop: 0,
      peakLand: 0,
      peakPower: 0,
      wars: [],
      _frontier: [],
      _frontierFlags: new Uint8Array(this.N),
      _expAcc: 0,
      _crisisYears: 0,
      _renewedYear: this.year,
      _lastGoldenYear: -999,
      _blessUntil: -1,
      _recentCalamityYear: -999,
      _hasCoast: false,
      _goldenCount: 0,
      _graceUntil: this.year + graceYears,
      _collapseGraceUntil: collapseGraceYears > 0 ? this.year + collapseGraceYears : -1,
    };
    civ.traitLabel = this._traitLabel(trait);
    civ.era = getEraForTech(tech);
    this.civs.push(civ);
    if (opts.legacy) {
      civ.predecessorId = parent.id;
      if (!Array.isArray(parent.successorIds)) parent.successorIds = [];
      parent.successorIds.push(civ.id);
    }

    const transfer = new Set();
    let capital = null;
    for (const c of cities) {
      const pi = parent.cityIds.indexOf(c.id);
      if (pi >= 0) parent.cityIds.splice(pi, 1);
      c.ownerId = id;
      c.lastOwnerId = parent.id;
      c.isCapital = false;
      c.pop = Math.max(1, c.pop * popFactor);
      civ.cityIds.push(c.id);
      transfer.add(c.id);
      this._recalcCityCapacity(c, civ);
      if (c.pop > c.capacity) c.pop = c.capacity;
      if (!capital || c.pop > capital.pop) capital = c;
    }
    const { N } = this;
    for (let i = 0; i < N; i += 1) {
      const cid = this.cityTile[i];
      if (cid < 0 || !transfer.has(cid)) continue;
      this.tileOwner[i] = id;
      const base = i * 8;
      for (let d = 0; d < 8; d += 1) {
        const ni = this._nbr[base + d];
        if (ni >= 0 && this.tileOwner[ni] === -1 && this._land[ni]) this._frontierAdd(civ, ni);
      }
    }
    if (capital) {
      capital.isCapital = true;
      civ.capitalCityId = capital.id;
      civ.capitalX = capital.x;
      civ.capitalY = capital.y;
    }
    this._recalcCiv(civ);
    return civ;
  }

  /* ================================================================ */
  /* Territory                                                         */
  /* ================================================================ */

  _frontierAdd(civ, idx) {
    if (idx < 0) return;
    if (!this._land[idx]) return;
    if (this.tileOwner[idx] !== -1) return;
    const flags = civ._frontierFlags;
    if (flags[idx]) return;
    flags[idx] = 1;
    civ._frontier.push(idx);
  }

  _tileScore(idx) {
    const s = this._suit[idx];
    const meta = TERRAIN_META[this._terrain[idx]];
    let sc = s + (this._fresh[idx] ? 0.24 : 0) + (this._coast[idx] ? 0.14 : 0) + 0.1 * (this._river[idx] / 3);
    if (meta) sc += 0.05 * meta.food;
    return sc;
  }

  /**
   * Claim the best of a few sampled frontier tiles for `civ`.
   * `preferCityId` forces the new tile to belong to a specific (newly founded) city.
   */
  _claimOne(civ, preferCityId = -1) {
    const fr = civ._frontier;
    const flags = civ._frontierFlags;
    let bestIdx = -1;
    let bestPos = -1;
    let bestScore = -Infinity;
    for (let k = 0; k < 8 && fr.length > 0; k += 1) {
      const pos = this.rng.int(0, fr.length - 1);
      const idx = fr[pos];
      if (!this._land[idx] || this.tileOwner[idx] !== -1) {
        // stale entry → drop
        flags[idx] = 0;
        const last = fr.pop();
        if (pos < fr.length) fr[pos] = last;
        continue;
      }
      // When a preferred city is given, prefer tiles adjacent to that city.
      let bonus = 0;
      if (preferCityId >= 0) {
        const pb = idx * 8;
        for (let d = 0; d < 8; d += 1) {
          const ni = this._nbr[pb + d];
          if (ni >= 0 && this.cityTile[ni] === preferCityId) {
            bonus = 0.5;
            break;
          }
        }
      }
      const sc = this._tileScore(idx) + bonus + this.rng.next() * 0.14;
      if (sc > bestScore) {
        bestScore = sc;
        bestIdx = idx;
        bestPos = pos;
      }
    }
    if (bestIdx < 0) return false;
    flags[bestIdx] = 0;
    const last = fr.pop();
    if (bestPos < fr.length) fr[bestPos] = last;
    return this._assignTile(civ, bestIdx, preferCityId);
  }

  _assignTile(civ, idx, preferCityId = -1) {
    const nbr = this._nbr;
    const base = idx * 8;
    let cid = -1;
    if (preferCityId >= 0) {
      const pc = this.cities[preferCityId];
      if (pc && pc.alive && pc.ownerId === civ.id) cid = preferCityId;
    }
    if (cid < 0) {
      for (let d = 0; d < 8; d += 1) {
        const ni = nbr[base + d];
        if (ni < 0) continue;
        if (this.tileOwner[ni] === civ.id) {
          const c = this.cityTile[ni];
          if (c >= 0) {
            cid = c;
            break;
          }
        }
      }
    }
    if (cid < 0) cid = this._nearestCityId(civ, idx);
    if (cid < 0) return false;
    const city = this.cities[cid];
    if (!city || !city.alive || city.ownerId !== civ.id) return false;
    this.tileOwner[idx] = civ.id;
    this.cityTile[idx] = cid;
    city.tiles += 1;
    civ.land += 1;
    for (let d = 0; d < 8; d += 1) {
      const ni = nbr[base + d];
      if (ni < 0) continue;
      if (this.tileOwner[ni] === -1) {
        if (this._land[ni]) this._frontierAdd(civ, ni);
      } else if (this.tileOwner[ni] !== civ.id) {
        this._contactDirty = true;
      }
    }
    return true;
  }

  _adminCapacity(civ) {
    return (
      TUNING.ADMIN_BASE +
      civ.era * TUNING.ADMIN_ERA +
      civ.trait.ingenuity * TUNING.ADMIN_INGENUITY +
      Math.min(TUNING.ADMIN_CULTURE_MAX, civ.culture * TUNING.ADMIN_CULTURE) +
      civ.cityCount * TUNING.ADMIN_CITY +
      civ.tech * TUNING.ADMIN_TECH
    );
  }

  _cityCap(civ) {
    const golden = civ.goldenAgeUntil > this.year ? 1 : 0;
    return Math.min(
      12,
      Math.floor(3 + civ.era * 1.3 + civ.trait.expansion * 2.3 + civ.trait.ingenuity * 1.0 + golden),
    );
  }

  _expandCiv(civ) {
    const overRatio = civ.land / this._adminCapacity(civ);
    let quota = (0.85 + 0.12 * civ.cityCount) * (0.5 + civ.trait.expansion * 0.85);
    quota *= 0.5 + 0.5 * clamp(civ.stability, 0, 100) / 100;
    quota *= 1 + 0.09 * civ.era;
    if (civ.goldenAgeUntil > this.year) quota *= 1.25;
    if (civ.wars.length > 0) quota *= 0.72;
    quota *= clamp(1.3 - overRatio * 0.55, 0.15, 1.15);
    civ._expAcc += quota;
    const maxClaims = 2 + civ.cityCount;
    let claims = 0;
    while (civ._expAcc >= 1 && claims < maxClaims) {
      if (!this._claimOne(civ)) {
        civ._expAcc = Math.min(civ._expAcc, 0.99);
        break;
      }
      civ._expAcc -= 1;
      claims += 1;
    }
    if (civ._expAcc > 2.5) civ._expAcc = 2.5;
    // Compact frontier when it gets bloated.
    if (civ._frontier.length > 1800 + civ.land * 6) {
      const kept = [];
      const flags = civ._frontierFlags;
      for (const idx of civ._frontier) {
        flags[idx] = 0;
        if (this._land[idx] && this.tileOwner[idx] === -1) {
          flags[idx] = 1;
          kept.push(idx);
        }
      }
      civ._frontier = kept;
    }
  }

  /* ================================================================ */
  /* City founding                                                     */
  /* ================================================================ */

  _tooCloseToCity(x, y, minDist) {
    for (const c of this._aliveCities) {
      if (Math.hypot(c.x - x, c.y - y) < minDist) return true;
    }
    return false;
  }

  _findLandSite(civ) {
    const fr = civ._frontier;
    if (!fr.length) return -1;
    const W = this.W;
    let best = -1;
    let bestScore = -Infinity;
    const samples = Math.min(48, fr.length * 2);
    for (let k = 0; k < samples; k += 1) {
      const idx = fr[this.rng.int(0, fr.length - 1)];
      if (this.tileOwner[idx] !== -1 || !this._land[idx]) continue;
      const s = this._suit[idx];
      if (s < TUNING.FOUND_MIN_SUIT) continue;
      const meta = TERRAIN_META[this._terrain[idx]];
      if (!meta || meta.settle < 0.25) continue;
      const x = idx % W;
      const y = (idx / W) | 0;
      if (this._tooCloseToCity(x, y, TUNING.CITY_SPACING)) continue;
      const sc =
        s +
        (this._fresh[idx] ? 0.18 : 0) +
        (this._coast[idx] ? 0.12 : 0) +
        0.1 * (this._river[idx] / 3) +
        this.rng.next() * 0.08;
      if (sc > bestScore) {
        bestScore = sc;
        best = idx;
      }
    }
    return best;
  }

  _tryFoundCity(civ) {
    const cap = this._cityCap(civ);
    if (civ.cityCount >= cap) return false;
    if (civ.stability < 32) return false;
    let p =
      TUNING.FOUND_BASE *
      (0.5 + civ.trait.expansion * 0.95) *
      (0.55 + 0.45 * civ.stability / 100) *
      Math.max(0.12, 1 - 0.62 * civ.cityCount / cap);
    if (civ.wars.length > 0) p *= 0.5;
    if (civ.goldenAgeUntil > this.year) p *= 1.25;
    if (civ.era === 0) p *= 0.85;
    if (this.rng.next() >= p) return false;

    const siteIdx = this._findLandSite(civ);
    if (siteIdx < 0) return false;
    const W = this.W;
    const x = siteIdx % W;
    const y = (siteIdx / W) | 0;
    let src = null;
    let bestD = Infinity;
    for (const cid of civ.cityIds) {
      const c = this.cities[cid];
      if (!c || !c.alive || c.pop < TUNING.FOUND_MIN_SRC_POP) continue;
      const d = Math.hypot(c.x - x, c.y - y);
      if (d < bestD) {
        bestD = d;
        src = c;
      }
    }
    if (!src) return false;
    const settler = Math.min(70 + 6 * civ.era, Math.max(25, src.pop * 0.28));
    if (src.pop - settler < 60) return false;
    src.pop -= settler;
    const city = this._foundCity(civ, x, y, settler, { capital: false });
    const nTiles = 4 + (this.rng.chance(0.5) ? 1 : 0);
    for (let k = 0; k < nTiles; k += 1) this._claimOne(civ, city.id);
    this._recalcCiv(civ);
    this._emitEvent('city', {
      title: `${civ.name}, ${josa(city.name, '을', '를')} 세우다`,
      text: `${civ.name}의 개척자들이 ${this._regionName(x, y)}에 새 터전 ${josa(city.name, '을', '를')} 마련했다.`,
      civId: civ.id,
      cityId: city.id,
      x,
      y,
      importance: 1,
      involved: [civ.id],
    });
    return true;
  }

  _trySeaColony(civ) {
    if (civ.era < TUNING.COLONY_MIN_ERA) return false;
    if (!civ._hasCoast) return false;
    if (civ.cityCount >= this._cityCap(civ) + 1) return false;
    if (civ.stability < 48) return false;
    const overRatio = civ.land / this._adminCapacity(civ);
    if (overRatio > 1.25) return false;
    let p =
      (civ.era >= TUNING.COLONY_MIN_ERA + 1 ? 0.05 : 0.02) *
      (0.6 + civ.trait.expansion * 0.8) *
      (0.5 + 0.5 * civ.stability / 100);
    if (civ.wars.length > 0) p *= 0.4;
    if (this.rng.next() >= p) return false;

    const coastal = [];
    for (const cid of civ.cityIds) {
      const c = this.cities[cid];
      if (c && c.alive && c.coastal) coastal.push(c);
    }
    if (!coastal.length) return false;
    this.rng.shuffle(coastal);
    const { W, H } = this;
    const R = TUNING.COLONY_RANGE_MAX;
    let bestIdx = -1;
    let bestSrc = null;
    let bestScore = -Infinity;
    for (const src of coastal) {
      const x0 = Math.max(0, src.x - R);
      const x1 = Math.min(W - 1, src.x + R);
      const y0 = Math.max(0, src.y - R);
      const y1 = Math.min(H - 1, src.y + R);
      for (let y = y0; y <= y1; y += 1) {
        for (let x = x0; x <= x1; x += 1) {
          const d = Math.hypot(x - src.x, y - src.y);
          if (d < TUNING.COLONY_RANGE_MIN || d > R) continue;
          const idx = y * W + x;
          if (!this._land[idx] || this.tileOwner[idx] !== -1) continue;
          const s = this._suit[idx];
          if (s < 0.52) continue;
          const meta = TERRAIN_META[this._terrain[idx]];
          if (!meta || meta.settle < 0.3) continue;
          const base = idx * 8;
          let adjOwn = false;
          let waterNear = 0;
          for (let k = 0; k < 8; k += 1) {
            const ni = this._nbr[base + k];
            if (ni < 0) continue;
            if (this.tileOwner[ni] === civ.id) {
              adjOwn = true;
              break;
            }
            if (!this._land[ni]) waterNear += 1;
          }
          if (adjOwn) continue;
          if (this._tooCloseToCity(x, y, TUNING.COLONY_SPACING)) continue;
          const sc = s + 0.16 * (waterNear / 8) + 0.12 * this._coast[idx] + this.rng.next() * 0.1 - d * 0.004;
          if (sc > bestScore) {
            bestScore = sc;
            bestIdx = idx;
            bestSrc = src;
          }
        }
      }
    }
    if (bestIdx < 0 || !bestSrc) return false;
    const x = bestIdx % W;
    const y = (bestIdx / W) | 0;
    // Prefer the nearest owned city with enough people to spare.
    let src = null;
    let bestD = Infinity;
    for (const cid of civ.cityIds) {
      const c = this.cities[cid];
      if (!c || !c.alive || c.pop < TUNING.FOUND_MIN_SRC_POP) continue;
      const d = Math.hypot(c.x - x, c.y - y);
      if (d < bestD) {
        bestD = d;
        src = c;
      }
    }
    if (!src) return false;
    const settler = Math.min(80 + 6 * civ.era, Math.max(30, src.pop * 0.26));
    if (src.pop - settler < 60) return false;
    src.pop -= settler;
    const city = this._foundCity(civ, x, y, settler, { capital: false });
    for (let k = 0; k < 5; k += 1) this._claimOne(civ, city.id);
    this._recalcCiv(civ);
    this._emitEvent('city', {
      title: `${civ.name}, 바다 건너 ${josa(city.name, '을', '를')} 세우다`,
      text: `${civ.name}의 배들이 대양을 건너 ${this._regionName(x, y)}에 닿았다. 항해자들은 그곳에 식민 도시 ${josa(city.name, '을', '를')} 세웠다.`,
      civId: civ.id,
      cityId: city.id,
      x,
      y,
      importance: 2,
      involved: [civ.id],
    });
    return true;
  }

  /* ================================================================ */
  /* Yearly tick                                                       */
  /* ================================================================ */

  _tickYear() {
    this.year += 1;

    // Border contact / frontier refresh is periodic (not every year): keeps ticks cheap.
    if (this.year - this._lastContactYear >= TUNING.CONTACT_INTERVAL) {
      this._rebuildContact();
    }

    // 1. Economy: population, tech/culture, era, founding, expansion.
    let alive = this.getActiveCivs();
    for (const civ of alive) this._tickCivEconomy(civ);

    // 2. Natural disasters.
    alive = this.getActiveCivs();
    this._tickDisasters(alive);

    // 3. Diplomacy: new declarations of war.
    this._tickDiplomacy();

    // 4. Ongoing wars: score, conquests, peace.
    this._tickWars();
    if (this._wars.size > 0) this._lastWarActivityYear = this.year;

    // 5. Society: stability, golden ages, independence, collapse.
    //    When the world has been full (MAX_ACTIVE_CIVS) for a long time, the most fragile
    //    civilization is squeezed by cap pressure until it breaks (frees a slot for new blood).
    alive = this.getActiveCivs();
    if (alive.length >= MAX_ACTIVE_CIVS) this._capStreak += 1;
    else this._capStreak = 0;
    if (this._capStreak < TUNING.CAP_PRESSURE_START) {
      this._capPressureTargetId = -1;
    } else if (!this._warming) {
      const cur = this._capPressureTargetId >= 0 ? this.civs[this._capPressureTargetId] : null;
      if (!cur || !cur.alive) this._capPressureTargetId = this._pickCapPressureTarget(alive);
    }
    for (const civ of alive) this._tickCivSociety(civ);

    // 6. Rebirth of civilization on empty fertile land.
    this._tickRebirth();

    // 6b. Quiet-peacetime chronicle filler (keeps event gaps short without spamming).
    this._tickChronicleGap();

    // 7. Final cache refresh.
    for (const civ of this.civs) this._recalcCiv(civ);

    // 8. Providence regen (not while warming up).
    if (!this._warming) {
      this.providence = Math.min(this.maxProvidence, this.providence + this.providenceRegen);
    }

    // 9. History snapshot & version.
    this._pushHistory();
    this.version += 1;
  }

  _tickCivEconomy(civ) {
    const golden = civ.goldenAgeUntil > this.year;
    const blessed = civ._blessUntil > this.year;
    // --- cities: capacity + logistic growth + research output base
    const growthBase =
      TUNING.GROWTH_RATE *
      (0.5 + 0.5 * civ.stability / 100) *
      (golden ? 1.28 : 1) *
      (blessed ? TUNING.BLESS_GROWTH : 1) *
      (1 + 0.045 * civ.era) *
      (1 + civ.trait.ingenuity * 0.08);
    let S = 0;
    for (const cid of civ.cityIds) {
      const c = this.cities[cid];
      if (!c || !c.alive) continue;
      this._recalcCityCapacity(c, civ);
      const r = growthBase * (c.calUntil > this.year ? 0.55 : 1);
      let pop = c.pop + r * c.pop * (1 - c.pop / c.capacity);
      if (pop < 5) pop = 5;
      const maxPop = c.capacity * 1.05;
      if (pop > maxPop) pop = maxPop;
      c.pop = pop;
      S += Math.sqrt(pop);
    }

    // --- tech & culture
    const goldenMult = golden ? 1.32 : 1;
    const blessMult = blessed ? 1.12 : 1;
    const stabT = 0.55 + 0.45 * civ.stability / 100;
    const techGain =
      TUNING.TECH_RATE *
      Math.pow(S, 0.75) *
      (1 + civ.trait.ingenuity * 0.55) *
      (1 + TUNING.ERA_TECH_STEP * civ.era) *
      stabT *
      goldenMult *
      blessMult;
    civ.tech += Math.max(0.03, techGain);
    const cultGain =
      TUNING.CULTURE_RATE *
      Math.pow(S, 0.85) *
      (0.65 + civ.trait.spirituality * 0.6) *
      (0.5 + 0.5 * stabT) *
      goldenMult;
    civ.culture += Math.max(0.015, cultGain);

    this._checkEra(civ);
    this._recalcCiv(civ);

    this._tryFoundCity(civ);
    this._expandCiv(civ);
    this._trySeaColony(civ);
    this._recalcCiv(civ);
  }

  _checkEra(civ) {
    const ne = getEraForTech(civ.tech);
    if (ne <= civ.era) return false;
    civ.era = ne;
    civ.stability = clamp(civ.stability + TUNING.ERA_BONUS_STAB, 0, 100);
    civ.culture += TUNING.ERA_BONUS_CULTURE;
    civ._renewedYear = Math.max(civ._renewedYear, this.year - 30);
    for (const cid of civ.cityIds) this._recalcCityCapacity(this.cities[cid], civ);
    const era = ERAS[ne];
    this._emitEvent('era', {
      title: `${civ.name}, ${era.name}에 들어서다`,
      text: `${era.summary}. ${civ.name}의 도읍과 학문이 한 단계 도약했다.`,
      civId: civ.id,
      x: civ.capitalX,
      y: civ.capitalY,
      importance: ne >= 3 ? 3 : 2,
      involved: [civ.id],
    });
    return true;
  }

  /* ================================================================ */
  /* Disasters                                                         */
  /* ---------------------------------------------------------------- */
  _tickDisasters(alive) {
    if (!alive.length) return;
    if (this.rng.next() >= TUNING.DISASTER_RATE) return;
    let total = 0;
    for (const c of alive) total += c.pop;
    if (total <= 0) return;
    let r = this.rng.next() * total;
    let civ = alive[alive.length - 1];
    for (const c of alive) {
      r -= c.pop;
      if (r <= 0) {
        civ = c;
        break;
      }
    }
    if (!civ.cityIds.length) return;
    let ctotal = 0;
    for (const cid of civ.cityIds) ctotal += this.cities[cid].pop;
    if (ctotal <= 0) return;
    let rr = this.rng.next() * ctotal;
    let city = this.cities[civ.cityIds[civ.cityIds.length - 1]];
    for (const cid of civ.cityIds) {
      const c = this.cities[cid];
      rr -= c.pop;
      if (rr <= 0) {
        city = c;
        break;
      }
    }
    const kind = this.rng.int(0, 4);
    let loss;
    let title;
    let text;
    const cn = city.name;
    if (kind === 0) {
      loss = 0.08 + this.rng.next() * 0.05;
      title = `재앙: ${cn}에 큰불이 번지다`;
      text = `${cn}의 시장에서 시작된 불길이 순식간에 도시를 삼켰다. ${civ.name}의 백성들이 거리로 뛰쳐나왔다.`;
    } else if (kind === 1) {
      loss = 0.15 + this.rng.next() * 0.06;
      title = `재앙: 역병이 ${josa(cn, '을', '를')} 휩쓸다`;
      text = `정체불명의 열병이 ${cn}에 돌았다. 거리를 오가던 이들이 하나둘 쓰러지고, ${civ.name}의 활기가 사그라들었다.`;
    } else if (kind === 2) {
      loss = 0.06 + this.rng.next() * 0.05;
      title = `재앙: 오랜 가뭄이 ${josa(cn, '을', '를')} 덮치다`;
      text = `하늘이 몇 해째 비를 뿌리지 않았다. ${cn}의 우물이 말라 붙고 들판의 곡식이 타들어 갔다.`;
    } else if (kind === 3) {
      loss = 0.09 + this.rng.next() * 0.05;
      title = `재앙: 큰 물이 ${josa(cn, '을', '를')} 삼키다`;
      text = `강이 범람해 ${cn}의 거리가 흙탕물에 잠겼다. ${civ.name}의 백성들은 지붕 위로 피신했다.`;
    } else {
      loss = 0.11 + this.rng.next() * 0.06;
      title = `재앙: 대지가 흔들리며 ${josa(cn, '이', '가')} 무너지다`;
      text = `땅이 크게 흔들리며 ${cn}의 집들이 차례로 주저앉았다. ${civ.name}의 백성들은 공포에 질려 광장으로 몰려나왔다.`;
    }
    city.pop = Math.max(20, city.pop * (1 - loss));
    civ.stability = clamp(civ.stability - (3 + loss * 45), 0, 100);
    this._recalcCiv(civ);
    this._emitEvent('disaster', {
      title,
      text,
      civId: civ.id,
      cityId: city.id,
      x: city.x,
      y: city.y,
      importance: loss >= 0.13 || city.id === civ.capitalCityId ? 2 : 1,
      involved: [civ.id],
    });
  }

  /* ================================================================ */
  /* Contact, relations, diplomacy                                     */
  /* ================================================================ */

  _pkey(a, b) {
    return a < b ? a * PAIR_MUL + b : b * PAIR_MUL + a;
  }

  _getRelation(a, b) {
    const v = this._relations.get(this._pkey(a, b));
    return v === undefined ? 0 : v;
  }

  _setRelation(a, b, v) {
    this._relations.set(this._pkey(a, b), clamp(v, -100, 60));
  }

  _rebuildContact() {
    const { W, H } = this;
    const contact = this._contact;
    contact.clear();
    const owner = this.tileOwner;
    for (let y = 0; y < H; y += 1) {
      const row = y * W;
      for (let x = 0; x < W; x += 1) {
        const i = row + x;
        const o = owner[i];
        if (o < 0) continue;
        // Border contact: forward neighbours only, so each pair is examined once.
        if (x + 1 < W) {
          const n = owner[i + 1];
          if (n >= 0 && n !== o) contact.add(this._pkey(o, n));
        }
        if (y + 1 < H) {
          const dn = i + W;
          if (x > 0) {
            const n = owner[dn - 1];
            if (n >= 0 && n !== o) contact.add(this._pkey(o, n));
          }
          {
            const n = owner[dn];
            if (n >= 0 && n !== o) contact.add(this._pkey(o, n));
          }
          if (x + 1 < W) {
            const n = owner[dn + 1];
            if (n >= 0 && n !== o) contact.add(this._pkey(o, n));
          }
        }
        // Replenish this civ's frontier with every adjacent unowned land tile.
        const civ = this.civs[o];
        if (!civ || !civ.alive) continue;
        const base = i * 8;
        for (let d = 0; d < 8; d += 1) {
          const ni = this._nbr[base + d];
          if (ni >= 0 && owner[ni] === -1 && this._land[ni]) this._frontierAdd(civ, ni);
        }
      }
    }
    // Relations: neighbours slowly warm up toward neutral (or get used to each other).
    for (const key of contact) {
      const a = Math.floor(key / PAIR_MUL);
      const b = key % PAIR_MUL;
      const A = this.civs[a];
      const B = this.civs[b];
      if (!A || !B || !A.alive || !B.alive) continue;
      if (this._wars.has(key)) continue;
      const rel = this._relations.get(key);
      const cur = rel === undefined ? 0 : rel;
      this._relations.set(key, cur + (4 - cur) * 0.12);
    }
    this._contactDirty = false;
    this._lastContactYear = this.year;
  }

  _warStrength(civ, war) {
    const momentum = 1 + Math.min(0.15, (war.conquests || 0) * 0.05);
    return (
      Math.pow(Math.max(1, civ.pop), 0.62) *
      (1 + civ.tech * 0.0042 + civ.era * 0.09) *
      (0.4 + 0.6 * civ.stability / 100) *
      (1 + civ.trait.militarism * 0.5) *
      (civ.goldenAgeUntil > this.year ? 1.06 : 1) *
      momentum
    );
  }

  _rollDeclare(att, def, remote, relFactor, remoteFactor, tenseFactor = 1, restlessFactor = 1) {
    if (this.year < att._graceUntil || this.year < def._graceUntil) return false;
    if (att.pop < 120 || att.cityCount < 1) return false;
    const aggr = 0.38 + att.trait.militarism * 0.75 + att.trait.expansion * 0.28;
    const ratio = att.power / (att.power + def.power + 1e-6);
    let factor = 0.3 + ratio * 1.05;
    if (att.wars.length >= 2) factor *= 0.22;
    else if (att.wars.length === 1) factor *= 0.55;
    if (att.stability < 38) factor *= 0.45;
    if (def.wars.length > 0) factor *= 1.4; // opportunism
    if (def.stability < 35) factor *= 1.3;
    if (att.era === 0) factor *= 0.8;
    if (att.trait.militarism > 0.7 && att.cityCount >= 3) factor *= 1.2;
    const p = Math.min(
      0.06,
      TUNING.WAR_BASE * aggr * factor * relFactor * remoteFactor * tenseFactor * restlessFactor,
    );
    return this.rng.next() < p;
  }

  _declareWar(attacker, defender, remote, rank, n) {
    const key = this._pkey(attacker.id, defender.id);
    if (this._wars.has(key)) return;
    const a = Math.min(attacker.id, defender.id);
    const b = Math.max(attacker.id, defender.id);
    const sign = attacker.id === a ? 1 : -1;
    const startScore = (0.4 + this.rng.next() * 0.5) * sign;
    const war = {
      a,
      b,
      startYear: this.year,
      years: 0,
      score: startScore,
      endBy: this.year + TUNING.WAR_MIN_YEARS + this.rng.int(0, TUNING.WAR_RANDOM_YEARS),
      naval: !!remote,
      conquests: 0,
    };
    this._wars.set(key, war);
    this._tension.set(key, 0);
    this._lastWarActivityYear = this.year;
    const warCount = this._warCounts.get(key) || 0;
    this._warCounts.set(key, warCount + 1);
    this._setRelation(a, b, Math.min(this._getRelation(a, b), -40));
    this._syncWars(attacker);
    this._syncWars(defender);

    const ra = rank.get(attacker.id);
    const rb = rank.get(defender.id);
    const major = (ra <= 1 && rb <= 1) || (n >= 9 && ra <= 2 && rb <= 2);
    const prefix = major ? '대전쟁 — ' : '';
    let title;
    let text;
    if (remote) {
      if (warCount % 2 === 0) {
        title = `${prefix}${attacker.name}, ${defender.name}에 원정 함대를 보내다`;
        text = `${attacker.name}의 함대가 대양을 건너 ${defender.name}의 해안에 상륙했다. 먼 땅끼리 벌어진 첫 충돌이 시작되었다.`;
      } else {
        title = `${prefix}${attacker.name}, 바다 건너 ${josa(defender.name, '을', '를')} 노리다`;
        text = `${attacker.name}의 돛배들이 먼 바다를 건너 ${defender.name}의 항구 앞에 나타났다. 양국은 이제 바다를 사이에 두고 맞섰다.`;
      }
    } else {
      const variant = warCount % 3;
      if (variant === 0) {
        title = `${prefix}${attacker.name}, ${defender.name}에 선전포고`;
        text = `국경에서의 오랜 긴장이 마침내 터졌다. ${attacker.name}의 군대가 ${defender.name}의 국경을 넘었다.`;
      } else if (variant === 1) {
        title = `${prefix}${attacker.name}, ${defender.name}의 국경을 넘다`;
        text = `국경 마을의 작은 다툼이 걷잡을 수 없이 번졌다. ${attacker.name}의 기병대가 ${defender.name}의 변경을 짓밟았다.`;
      } else {
        title = `${prefix}${attacker.name}, ${defender.name}에 칼을 빼 들다`;
        text = `국력을 키운 ${josa(attacker.name, '은', '는')} 마침내 칼을 빼 들었다. ${attacker.name}의 대군이 ${defender.name}의 접경으로 밀려들었다.`;
      }
    }
    const mx = Math.round((attacker.capitalX + defender.capitalX) / 2);
    const my = Math.round((attacker.capitalY + defender.capitalY) / 2);
    this._emitEvent('war', {
      title,
      text,
      civId: attacker.id,
      x: mx,
      y: my,
      importance: major ? 3 : 2,
      involved: [attacker.id, defender.id],
    });
  }

  _tickDiplomacy() {
    const alive = this.getActiveCivs();
    const n = alive.length;
    if (n < 2) return;
    const byPower = alive.slice().sort((x, y) => y.power - x.power || x.id - y.id);
    const rank = new Map();
    for (let i = 0; i < byPower.length; i += 1) rank.set(byPower[i].id, i);
    // Global restlessness: a world with no war anywhere for a long time grows restless.
    const idleYears = this.year - this._lastWarActivityYear;
    const restless =
      this._wars.size === 0 && idleYears > TUNING.RESTLESS_START
        ? 1 + Math.min(TUNING.RESTLESS_MAX - 1, (idleYears - TUNING.RESTLESS_START) * TUNING.RESTLESS_RAMP)
        : 1;
    for (let i = 0; i < n; i += 1) {
      const A = alive[i];
      for (let j = i + 1; j < n; j += 1) {
        const B = alive[j];
        const key = this._pkey(A.id, B.id);
        if (this._wars.has(key)) {
          this._tension.set(key, 0);
          continue;
        }
        const border = this._contact.has(key);
        const truceUntil = this._truce.get(key);
        const inTruce = truceUntil !== undefined && this.year < truceUntil;
        // Sea-reachable rivals: both coastal and capitals within sailing range. Rivalry builds
        // even before the age of sail, but war can only be declared from REMOTE_WAR_MIN_ERA.
        let seaReachable = false;
        let remote = false;
        if (!border && A._hasCoast && B._hasCoast) {
          const d = Math.hypot(A.capitalX - B.capitalX, A.capitalY - B.capitalY);
          const maxD = A.era >= 5 && B.era >= 5 ? TUNING.REMOTE_WAR_RANGE_LATE : TUNING.REMOTE_WAR_RANGE;
          if (d <= maxD) {
            seaReachable = true;
            if (A.era >= TUNING.REMOTE_WAR_MIN_ERA && B.era >= TUNING.REMOTE_WAR_MIN_ERA) remote = true;
          }
        }
        // Tension slowly builds between neighbours (and slower between sea-reachable rivals) in peacetime.
        let tension = this._tension.get(key) || 0;
        if (!inTruce && (border || seaReachable)) {
          const build =
            TUNING.TENSION_BUILD *
            (border ? 1 : TUNING.TENSION_REMOTE_FACTOR) *
            (0.6 + 0.3 * (A.trait.militarism + B.trait.militarism) + 0.15 * (A.trait.expansion + B.trait.expansion)) *
            (1.15 - 0.15 * (A.trait.spirituality + B.trait.spirituality));
          tension = Math.min(TUNING.TENSION_MAX, tension + build);
          this._tension.set(key, tension);
        } else if (tension > 0) {
          tension *= 0.97;
          if (tension < 0.01) tension = 0;
          this._tension.set(key, tension);
        }
        if (inTruce || (!border && !remote)) continue;
        if (this.year < A._graceUntil || this.year < B._graceUntil) continue;
        const relFactor = clamp(1 - this._getRelation(A.id, B.id) / 110, 0.5, 1.75);
        let remoteFactor = 1;
        if (remote) {
          remoteFactor = Math.min(A.era, B.era) <= 2 ? TUNING.REMOTE_WAR_FACTOR_EARLY : TUNING.REMOTE_WAR_FACTOR;
        }
        const tenseFactor = 1 + tension * TUNING.TENSION_FACTOR;
        if (this._rollDeclare(A, B, remote, relFactor, remoteFactor, tenseFactor, restless)) {
          this._declareWar(A, B, remote, rank, n);
          continue;
        }
        if (this._rollDeclare(B, A, remote, relFactor, remoteFactor, tenseFactor, restless)) {
          this._declareWar(B, A, remote, rank, n);
        }
      }
    }
  }

  _pickConquestTarget(winner, loser, war) {
    let best = null;
    let bestD = Infinity;
    for (const cid of loser.cityIds) {
      const c = this.cities[cid];
      if (!c || !c.alive) continue;
      let dmin = Infinity;
      for (const wid of winner.cityIds) {
        const wc = this.cities[wid];
        if (!wc || !wc.alive) continue;
        const d = Math.hypot(c.x - wc.x, c.y - wc.y);
        if (d < dmin) dmin = d;
      }
      let reach = dmin <= TUNING.CONQUEST_REACH;
      if (!reach && winner.era >= 3 && loser.era >= 3 && dmin <= TUNING.CONQUEST_NAVAL_REACH && c.coastal) {
        reach = true;
      }
      if (reach && dmin < bestD) {
        bestD = dmin;
        best = c;
      }
    }
    return best;
  }

  _conquerCity(attacker, defender, city, war) {
    const wasCapital = city.isCapital || defender.capitalCityId === city.id;
    const prevOwner = defender.id;
    city.ownerId = attacker.id;
    city.lastOwnerId = prevOwner;
    city.isCapital = false;
    city.pop = Math.max(20, city.pop * (0.74 + this.rng.next() * 0.08));
    const di = defender.cityIds.indexOf(city.id);
    if (di >= 0) defender.cityIds.splice(di, 1);
    if (!attacker.cityIds.includes(city.id)) attacker.cityIds.push(city.id);
    this._recalcCityCapacity(city, attacker);
    city.pop = Math.min(city.pop, city.capacity);

    const { N } = this;
    for (let i = 0; i < N; i += 1) {
      if (this.cityTile[i] !== city.id) continue;
      this.tileOwner[i] = attacker.id;
      const base = i * 8;
      for (let d = 0; d < 8; d += 1) {
        const ni = this._nbr[base + d];
        if (ni >= 0 && this.tileOwner[ni] === -1 && this._land[ni]) this._frontierAdd(attacker, ni);
      }
    }
    attacker.stability = clamp(attacker.stability + 3, 0, 100);
    defender.stability = clamp(defender.stability - 12, 0, 100);
    defender._crisisYears += 1;
    war.conquests = (war.conquests || 0) + 1;
    war.endBy = Math.max(war.endBy, this.year + 5);
    this._contactDirty = true;

    const title = wasCapital ? `수도 ${city.name} 함락` : `${city.name} 함락`;
    const text = wasCapital
      ? `${attacker.name}의 군대가 ${defender.name}의 수도 ${josa(city.name, '을', '를')} 함락시켰다. ${defender.name}의 조정은 새 수도를 찾아 떠돌게 되었다.`
      : `${attacker.name}의 군대가 ${defender.name}의 도시 ${josa(city.name, '을', '를')} 함락시켰다. 도시에는 ${attacker.name}의 깃발이 내걸렸다.`;
    this._emitEvent('conquest', {
      title,
      text,
      civId: attacker.id,
      cityId: city.id,
      x: city.x,
      y: city.y,
      importance: wasCapital ? 3 : 2,
      involved: [attacker.id, defender.id],
    });

    this._recalcCiv(defender);
    if (defender.cityIds.length === 0) {
      this._collapseCiv(defender, '정복', attacker, city);
    } else if (wasCapital || defender.capitalCityId < 0) {
      this._ensureCapital(defender);
    }
    this._recalcCiv(attacker);
    this._syncWars(attacker);
    this._syncWars(defender);
  }

  _makePeace(war, mode) {
    const key = this._pkey(war.a, war.b);
    if (!this._wars.has(key)) return;
    this._wars.delete(key);
    const A = this.civs[war.a];
    const B = this.civs[war.b];
    if (!A || !B) return;
    const years = Math.max(0, this.year - war.startYear);
    const truceYears =
      mode === '중재'
        ? 30 + this.rng.int(0, 12)
        : TUNING.TRUCE_BASE + this.rng.int(0, TUNING.TRUCE_RANDOM);
    this._truce.set(key, this.year + truceYears);
    this._tension.set(key, 0);
    this._setRelation(A.id, B.id, Math.min(this._getRelation(A.id, B.id), -28));
    if (A.alive) {
      A.stability = clamp(A.stability + 3, 0, 100);
      this._syncWars(A);
    }
    if (B.alive) {
      B.stability = clamp(B.stability + 3, 0, 100);
      this._syncWars(B);
    }
    const imp = mode === '중재' || years >= 14 || (war.conquests || 0) >= 2 ? 2 : 1;
    const title = `평화 — ${josa(A.name, '과', '와')} ${B.name}, 전쟁을 끝내다`;
    let text;
    if (years <= 0) {
      // War declared and stopped in the same year (e.g. immediate arbitration): never say "0년간".
      text =
        mode === '중재'
          ? '막 시작된 두 나라의 전쟁이 중재자의 손길로 멈췄다. 칼을 뽑기도 전에 국경에 평화가 찾아왔다.'
          : '막 시작된 전쟁이 성급히 막을 내렸다. 양국은 국경을 다시 그었다.';
    } else if (mode === '중재') {
      text = `${years}년간 이어진 두 나라의 전쟁이 중재자의 손길로 막을 내렸다. 무너진 국경에 다시 평화가 찾아왔다.`;
      if (!A.alive || !B.alive) text = `${years}년간 이어진 전쟁이 막을 내렸다.`;
    } else if ((war.conquests || 0) > 0) {
      text = `${years}년간 이어진 전쟁이 끝났다. ${war.conquests}곳의 도시가 주인이 바뀌었고, 양국은 지친 몸으로 국경을 다시 그었다.`;
    } else {
      text = `${years}년간 이어진 전쟁이 끝났다. 뚜렷한 승자 없이 양국은 국경을 다시 그었다.`;
    }
    this._emitEvent('peace', {
      title,
      text,
      x: Math.round((A.capitalX + B.capitalX) / 2),
      y: Math.round((A.capitalY + B.capitalY) / 2),
      importance: imp,
      involved: [A.id, B.id],
    });
  }

  _removeWar(war) {
    const key = this._pkey(war.a, war.b);
    if (!this._wars.has(key)) return;
    this._wars.delete(key);
    const A = this.civs[war.a];
    const B = this.civs[war.b];
    if (A && A.alive) this._syncWars(A);
    if (B && B.alive) this._syncWars(B);
  }

  _tickWars() {
    if (this._wars.size === 0) return;
    const wars = Array.from(this._wars.values());
    for (const war of wars) {
      if (!this._wars.has(this._pkey(war.a, war.b))) continue;
      const A = this.civs[war.a];
      const B = this.civs[war.b];
      if (!A || !B || !A.alive || !B.alive) {
        this._removeWar(war);
        continue;
      }
      if (this.year <= war.startYear) continue; // declaration year: no fighting yet
      war.years = this.year - war.startYear;
      const strA = this._warStrength(A, war);
      const strB = this._warStrength(B, war);
      const ratio = strA / (strA + strB);
      let delta = (ratio - 0.5) * 2;
      delta += (this.rng.next() - 0.5) * 0.5;
      war.score = clamp(
        war.score + delta * TUNING.WAR_SCORE_RATE,
        -TUNING.CONQUEST_SCORE * 1.5,
        TUNING.CONQUEST_SCORE * 1.5,
      );
      if (war.score >= TUNING.CONQUEST_SCORE) {
        if (this._tryConquest(A, B, war)) war.score -= TUNING.CONQUEST_SCORE;
        else war.score = TUNING.CONQUEST_SCORE * 0.85;
      } else if (war.score <= -TUNING.CONQUEST_SCORE) {
        if (this._tryConquest(B, A, war)) war.score += TUNING.CONQUEST_SCORE;
        else war.score = -TUNING.CONQUEST_SCORE * 0.85;
      }
      if (!A.alive || !B.alive) {
        this._removeWar(war);
        continue;
      }
      let peace = false;
      if (this.year >= war.endBy) peace = true;
      else if (war.years >= 10 && Math.abs(war.score) < 1.0 && this.rng.next() < 0.18) peace = true;
      else if (war.years >= 5 && (A.stability < 18 || B.stability < 18) && this.rng.next() < 0.4) peace = true;
      else if (war.years >= 12 && this.rng.next() < 0.05) peace = true;
      if (peace) this._makePeace(war, '협상');
    }
  }

  _tryConquest(winner, loser, war) {
    const target = this._pickConquestTarget(winner, loser, war);
    if (!target) return false;
    this._conquerCity(winner, loser, target, war);
    return true;
  }

  /* ================================================================ */
  /* Society: stability, golden ages, independence, collapse           */
  /* ================================================================ */

  _startGoldenAge(civ) {
    const wasGolden = civ.goldenAgeUntil > this.year;
    civ.goldenAgeUntil = Math.max(civ.goldenAgeUntil, this.year + TUNING.GOLDEN_DURATION);
    civ._lastGoldenYear = this.year;
    civ._renewedYear = this.year;
    civ.stability = clamp(civ.stability + 5, 0, 100);
    if (wasGolden) return;
    // Rotate through 3 texts (era + per-civ counter) so the same civilization does not repeat
    // the identical golden-age entry every time (L-05).
    const seq = civ._goldenCount || 0;
    civ._goldenCount = seq + 1;
    const dur = TUNING.GOLDEN_DURATION;
    const cap = this.cities[civ.capitalCityId];
    const capName = cap && cap.alive ? cap.name : '수도';
    const eraName = (ERAS[civ.era] || ERAS[0]).name;
    const variant = seq % 3; // consecutive golden ages of one civ always use different texts
    let title;
    let text;
    if (variant === 0) {
      title = `황금기, ${civ.name}의 시대가 열리다`;
      text = `${civ.name}의 도시마다 학문과 예술이 꽃피고, 시장에는 온갖 물화가 넘쳐난다. ${dur}년간 황금기가 이어질 것이다.`;
    } else if (variant === 1) {
      title = `황금기 — ${capName}, 번영의 절정에 오르다`;
      text = `수도 ${capName}의 시장과 항구에 사방에서 사람과 물화가 모여든다. ${civ.name}의 ${eraName} 시대가 절정을 맞이했다.`;
    } else {
      title = `황금기, ${civ.name}의 이름이 세상에 울리다`;
      text = `${civ.name}의 학자와 장인, 상인들이 앞다투어 새것을 빚어냈다. 사람들은 이때를 ${civ.name}의 가장 빛나던 시절로 기억할 것이다.`;
    }
    this._emitEvent('golden', {
      title,
      text,
      civId: civ.id,
      x: civ.capitalX,
      y: civ.capitalY,
      importance: 2,
      involved: [civ.id],
    });
  }

  _tickCivSociety(civ) {
    this._recalcCiv(civ);
    if (!civ.alive) return;
    const golden = civ.goldenAgeUntil > this.year;
    const admin = this._adminCapacity(civ);
    const overRatio = civ.land / admin;
    const overPenalty = Math.min(TUNING.OVER_MAX, Math.max(0, overRatio - 1) * TUNING.OVER_STRENGTH);
    const age = this.year - civ._renewedYear;
    const decline =
      Math.min(TUNING.DECLINE_MAX, Math.max(0, (age - TUNING.DECLINE_START) * TUNING.DECLINE_RATE)) +
      Math.min(TUNING.SIZE_ROT_MAX, Math.max(0, (civ.peakLand - TUNING.SIZE_ROT_START) * TUNING.SIZE_ROT_RATE));

    // --- stability dynamics
    const target =
      62 +
      Math.min(12, civ.culture * 0.045) +
      (civ.trait.spirituality - 0.5) * 12 +
      (golden ? 6 : 0);
    let delta = (target - civ.stability) * 0.06;
    if (civ.wars.length === 0) {
      delta += 1.0 + (golden ? 0.8 : 0);
    } else {
      for (const enemyId of civ.wars) {
        const w = this._getWar(civ.id, enemyId);
        const wy = w ? Math.max(0, this.year - w.startYear) : 0;
        delta -= (0.9 + Math.min(1.0, wy * 0.04)) * (1 - civ.trait.militarism * 0.25);
      }
    }
    delta -= overPenalty * 0.2;
    delta -= decline * 0.155;
    // Hegemony unrest (L-02 guard): prevents one empire from monopolising population or land.
    let activePop = 0;
    let activeLand = 0;
    for (let i = 0; i < this.civs.length; i += 1) {
      const oc = this.civs[i];
      if (!oc.alive) continue;
      activePop += oc.pop;
      activeLand += oc.land;
    }
    const popShare = activePop > 0 ? civ.pop / activePop : 0;
    const landShare = activeLand > 0 ? civ.land / activeLand : 0;
    const hegemony =
      Math.max(0, popShare - TUNING.HEGEMONY_POP_START) +
      Math.max(0, landShare - TUNING.HEGEMONY_LAND_START);
    if (hegemony > 0) delta -= hegemony * TUNING.HEGEMONY_PRESSURE;
    if (civ._blessUntil > this.year) delta += 0.5;
    // Cap pressure (L-02): a world stuck at MAX_ACTIVE_CIVS squeezes its most fragile member.
    if (this._capPressureTargetId === civ.id && this._capStreak >= TUNING.CAP_PRESSURE_START) {
      delta -= TUNING.CAP_PRESSURE_BASE + (this._capStreak - TUNING.CAP_PRESSURE_START) * TUNING.CAP_PRESSURE_RAMP;
    }
    delta += (this.rng.next() - 0.5) * 1.0;
    civ.stability = clamp(civ.stability + delta, 0, 100);

    // --- golden age trigger
    if (
      !golden &&
      civ.stability >= TUNING.GOLDEN_STAB &&
      civ.pop >= TUNING.GOLDEN_POP &&
      civ.cityCount >= 2 &&
      civ.culture >= TUNING.GOLDEN_CULTURE &&
      this.year - civ._lastGoldenYear >= TUNING.GOLDEN_COOLDOWN
    ) {
      this._startGoldenAge(civ);
    }

    // --- independence & collapse (no collapse during warm start: keep 5~8 founders alive)
    this._checkIndependence(civ, overRatio, decline);
    if (civ.alive && !this._warming) this._checkCollapse(civ);
  }

  _getWar(a, b) {
    return this._wars.get(this._pkey(a, b));
  }

  /** Most fragile civilization when the world is stuck at the active-civ cap (L-02). */
  _pickCapPressureTarget(alive) {
    let best = null;
    let bestScore = -Infinity;
    for (const c of alive) {
      if (c.cityCount < 1) continue;
      const age = this.year - c.bornYear;
      const over = Math.max(0, c.land / this._adminCapacity(c) - 1);
      const score =
        TUNING.CAP_FRAGILE_BASE -
        c.stability +
        Math.min(10, age * 0.02) +
        Math.min(8, over * 5) +
        (c.wars.length > 0 ? 3 : 0) -
        (c._blessUntil > this.year ? 8 : 0) -
        (this.year < (c._collapseGraceUntil || -1) ? 60 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    return best ? best.id : -1;
  }

  _checkIndependence(civ, overRatio, decline) {
    if (civ.cityCount < 2) return false;
    const stab = civ.stability;
    if (stab >= TUNING.INDEP_STAB) return false;
    const active = this.getActiveCivs().length;
    if (active >= MAX_ACTIVE_CIVS) return false;
    if (this.year < this._slotHoldUntil) return false;
    let risk = (TUNING.INDEP_STAB - stab) * TUNING.INDEP_BASE_RATE;
    if (overRatio > 1.2) risk += Math.min(0.045, (overRatio - 1.2) * 0.022);
    if (decline > 7) risk += (decline - 7) * 0.004;
    if (civ.wars.length > 0) risk += 0.008;
    risk *= 0.8 + civ.trait.expansion * 0.45;
    // Because internal collapse now replaces a polity in place, a freed slot near the cap is
    // the main chance for a breakaway state to be born; slow that refill near the cap (L-02)
    // so absorbed slots stay open long enough for a collapse to split into k=2 successors.
    if (active >= MAX_ACTIVE_CIVS - 1) risk *= TUNING.INDEP_NEAR_CAP_TOP;
    else if (active >= MAX_ACTIVE_CIVS - 2) risk *= TUNING.INDEP_NEAR_CAP_MID;
    else if (active >= MAX_ACTIVE_CIVS - 3) risk *= 0.9;
    else if (active >= INITIAL_CIVS + 2) risk *= 0.95;
    if (this.rng.next() >= risk) return false;
    return this._spawnIndependence(civ, stab < 20 && civ.cityCount >= 4);
  }

  _spawnIndependence(civ, deep) {
    const activeCount = this.getActiveCivs().length;
    const freeSlots = MAX_ACTIVE_CIVS - activeCount;
    if (freeSlots < 1) return false;
    const capId = civ.capitalCityId;
    const others = [];
    for (const id of civ.cityIds) {
      if (id === capId) continue;
      const c = this.cities[id];
      if (c && c.alive && c.ownerId === civ.id) others.push(c);
    }
    if (!others.length) return false;
    const cx = civ.capitalX;
    const cy = civ.capitalY;
    others.sort((a, b) => {
      const da = Math.hypot(a.x - cx, a.y - cy) + (this.year - a.foundedYear) * 0.05 - a.pop * 0.001;
      const db = Math.hypot(b.x - cx, b.y - cy) + (this.year - b.foundedYear) * 0.05 - b.pop * 0.001;
      return db - da;
    });
    let k = deep ? Math.max(2, Math.floor((civ.cityCount - 1) * 0.5)) : 1;
    if (!deep && civ.cityCount >= 5 && this.rng.chance(0.3)) k = 2;
    k = Math.min(k, civ.cityCount - 1, others.length);
    if (k < 1) return false;
    const numNew = deep && k >= 3 && freeSlots >= 2 ? 2 : 1;
    const selected = others.slice(0, k);
    const groups = [];
    if (numNew === 1) {
      groups.push(selected);
    } else {
      const g1 = [];
      const g2 = [];
      for (let i = 0; i < selected.length; i += 1) (i % 2 === 0 ? g1 : g2).push(selected[i]);
      if (g1.length) groups.push(g1);
      if (g2.length) groups.push(g2);
    }
    const created = [];
    for (const group of groups) created.push(this._createSuccessorCiv(civ, group));

    civ.stability = clamp(civ.stability + (deep ? 6 : 8), 0, 100);
    civ._crisisYears = Math.max(0, civ._crisisYears - 1);
    if (deep) civ._renewedYear = this.year;
    for (const nc of created) {
      const key = this._pkey(civ.id, nc.id);
      this._truce.set(key, this.year + 25 + this.rng.int(0, 10));
      this._setRelation(civ.id, nc.id, -18);
    }
    this._recalcCiv(civ);
    this._contactDirty = true;

    const cityNames = selected.map((c) => c.name);
    const newNames = created.map((c) => c.name);
    let title;
    let text;
    if (created.length === 1) {
      title = `대분열 — ${josa(civ.name, '이', '가')} 둘로 갈라서다`;
      text = `오랜 불안과 혼란 끝에 ${cityNames.join('·')} 등지가 ${civ.name}에게서 등을 돌렸다. 새 나라 ${josa(newNames[0], '이', '가')} 깃발을 올리고 홀로서기에 나섰다.`;
    } else {
      title = `대분열 — ${civ.name}, 여러 갈래로 찢기다`;
      const newList =
        newNames.length > 1
          ? `${newNames.slice(0, -1).join(', ')}, ${josa(newNames[newNames.length - 1], '이', '가')}`
          : josa(newNames[0], '이', '가');
      text = `제국의 질서가 무너지자 ${cityNames.join('·')} 등지가 저마다 새 나라를 세웠다. ${newList} 저마다의 깃발을 올렸다.`;
    }
    const firstCap = created[0].capitalCityId >= 0 ? this.cities[created[0].capitalCityId] : null;
    this._emitEvent('independence', {
      title,
      text,
      civId: civ.id,
      cityId: firstCap ? firstCap.id : undefined,
      x: firstCap ? firstCap.x : civ.capitalX,
      y: firstCap ? firstCap.y : civ.capitalY,
      importance: deep || created.length > 1 ? 3 : 2,
      involved: [civ.id, ...created.map((c) => c.id)],
    });
    return true;
  }

  _checkCollapse(civ) {
    // L-12: reconstruction grace for fresh successors and neighbours that absorbed a collapsed
    // polity — internal collapse is impossible while the grace lasts (conquest is unaffected).
    if (this.year < (civ._collapseGraceUntil || -1)) {
      civ._crisisYears = 0;
      return false;
    }
    const s = civ.stability;
    if (s < 20) civ._crisisYears += 1;
    else civ._crisisYears = Math.max(0, civ._crisisYears - 1);
    if (s >= TUNING.COLLAPSE_STAB) return false;
    let p =
      TUNING.COLLAPSE_BASE +
      (TUNING.COLLAPSE_STAB - s) * TUNING.COLLAPSE_SLOPE +
      Math.max(0, civ._crisisYears - 1) * 0.035;
    if (civ.pop < 400) p += 0.02;
    if (civ.wars.length > 0) p += 0.02;
    if (this.rng.next() >= p) return false;
    const cause = this.year - civ._recentCalamityYear <= 5 ? '대재앙' : '내란과 쇠퇴';
    this._collapseCiv(civ, cause);
    return true;
  }

  /* ================================================================ */
  /* Rebirth on abandoned land                                         */
  /* ================================================================ */

  _findRebirthSite() {
    const { W, H, N } = this;
    const cands = [];
    for (let i = 0; i < N; i += 1) {
      if (!this._land[i] || this.tileOwner[i] !== -1) continue;
      const s = this._suit[i];
      if (s < TUNING.REBIRTH_MIN_SUIT) continue;
      const meta = TERRAIN_META[this._terrain[i]];
      if (!meta || meta.settle < 0.3) continue;
      const x = i % W;
      const y = (i / W) | 0;
      const sc =
        s +
        (this._fresh[i] ? 0.2 : 0) +
        (this._coast[i] ? 0.12 : 0) +
        0.1 * (this._river[i] / 3) +
        this.rng.next() * 0.12;
      cands.push({ x, y, sc });
    }
    if (!cands.length) return null;
    cands.sort((a, b) => b.sc - a.sc);
    const valid = [];
    for (const c of cands) {
      if (this._tooCloseToCity(c.x, c.y, TUNING.REBIRTH_SPACING)) continue;
      valid.push(c);
      if (valid.length >= 6) break;
    }
    if (!valid.length) return null;
    return valid[this.rng.int(0, valid.length - 1)];
  }

  _tickRebirth() {
    if (this._warming) return; // warm start keeps the founder count stable (5~8)
    const active = this.getActiveCivs();
    const n = active.length;
    if (n >= MAX_ACTIVE_CIVS) return;
    if (this.year < this._slotHoldUntil) return;
    let p;
    if (n <= 3) p = 0.12;
    else if (n < INITIAL_CIVS) p = 0.06;
    else if (n === INITIAL_CIVS) p = 0.026;
    else if (n === INITIAL_CIVS + 1) p = 0.015;
    else if (n === INITIAL_CIVS + 2) p = 0.01;
    else if (n === INITIAL_CIVS + 3) p = 0.008;
    else if (n === INITIAL_CIVS + 4) p = TUNING.REBIRTH_RATE_10;
    else p = TUNING.REBIRTH_RATE_11;
    if (this.rng.next() >= p) return;
    const site = this._findRebirthSite();
    if (!site) return;
    let maxTech = 2;
    for (const c of active) if (c.tech > maxTech) maxTech = c.tech;
    const { civ, city } = this._createCiv({
      x: site.x,
      y: site.y,
      tech: Math.max(2, maxTech * 0.22 + 2),
      initialPop: 140,
      initialTiles: 12 + this.rng.int(0, 6),
    });
    this._emitFoundEvent(civ, city, 'rebirth');
    this._contactDirty = true;
  }

  /* ================================================================ */
  /* Events & history                                                  */
  /* ================================================================ */

  _emitEvent(type, fields) {
    if (!EVENT_META[type]) throw new Error(`Simulation: unknown event type "${type}"`);
    const ev = {
      id: this._nextEventId,
      year: this.year,
      type,
      title: fields.title,
      text: fields.text,
    };
    this._nextEventId += 1;
    if (fields.civId !== undefined && fields.civId !== null) ev.civId = fields.civId;
    if (fields.cityId !== undefined && fields.cityId !== null) ev.cityId = fields.cityId;
    if (fields.x !== undefined && fields.x !== null) ev.x = fields.x;
    if (fields.y !== undefined && fields.y !== null) ev.y = fields.y;
    ev.importance = fields.importance || 1;
    if (fields.involved) ev.involved = fields.involved.slice();
    if (Array.isArray(fields.successorIds)) ev.successorIds = fields.successorIds.slice();
    if (Array.isArray(fields.heirIds)) ev.heirIds = fields.heirIds.slice();
    this.events.push(ev);
    this._lastEventYear = this.year;
    return ev;
  }

  /**
   * Quiet-peacetime chronicle filler (L-03): when no war is being fought and no event has been
   * recorded for GAP_SOFT_YEARS, small city-life entries (type 'city') or minor calamities
   * (type 'disaster') appear with rising probability. Uses only existing EVENT_META types.
   */
  _tickChronicleGap() {
    const gap = this.year - this._lastEventYear;
    if (gap < TUNING.GAP_SOFT_YEARS) return;
    if (this._wars.size > 0) return; // wars produce their own events
    const p = Math.min(0.6, TUNING.GAP_BASE_CHANCE + (gap - TUNING.GAP_SOFT_YEARS) * TUNING.GAP_RAMP);
    if (this.rng.next() >= p) return;
    const alive = this.getActiveCivs();
    if (!alive.length) return;
    let total = 0;
    for (const c of alive) total += c.pop;
    if (total <= 0) return;
    let r = this.rng.next() * total;
    let civ = alive[alive.length - 1];
    for (const c of alive) {
      r -= c.pop;
      if (r <= 0) {
        civ = c;
        break;
      }
    }
    if (!civ.cityIds.length) return;
    const city = this.cities[civ.cityIds[this.rng.int(0, civ.cityIds.length - 1)]];
    if (!city || !city.alive) return;
    const cn = city.name;
    const cv = civ.name;
    let kind = this.rng.int(0, 10);
    if (kind === 3 && !city.coastal) kind = 0;
    let title;
    let text;
    if (kind === 0) {
      title = `${cv}, ${cn}에 장대한 성벽을 쌓다`;
      text = `${cv}의 백성들이 ${cn} 둘레에 돌성벽을 올렸다. 낮에는 먼지가, 밤에는 횃불이 성벽 위를 따라 흘렀다.`;
    } else if (kind === 1) {
      title = `${cv}, ${cn}에 큰 시장을 열다`;
      text = `${cn}의 광장에 사방에서 상인들이 모여들었다. 향신료와 천, 곡식이 실린 수레가 줄을 이었다.`;
    } else if (kind === 2) {
      title = `${cv}, ${cn}에 학당을 세우다`;
      text = `${cv}의 학자들이 ${cn}에 학당을 열고 아이들에게 글과 셈을 가르치기 시작했다.`;
    } else if (kind === 3) {
      title = `${cv}, ${cn}에 새 항구를 짓다`;
      text = `${cn}의 해안에 방파제와 부두가 들어섰다. 먼 바다에서 낯선 돛배들이 모습을 드러냈다.`;
    } else if (kind === 4) {
      title = `${cv}, ${cn}에 대운하를 내다`;
      text = `${cv}의 인부들이 ${cn} 곁을 굽이치는 물길을 냈다. 들판으로 물이 흘러들자 황무지가 논밭으로 바뀌었다.`;
    } else if (kind === 5) {
      title = `${cv}, ${cn}에 큰 사원을 짓다`;
      text = `${cn} 언덕 위에 첨탑이 솟았다. ${cv}의 백성들이 모여 새 사원의 완공을 축하했다.`;
    } else if (kind === 6) {
      title = `${cv}, ${cn}에 왕도를 잇는 큰 길을 내다`;
      text = `${cv}의 인부들이 ${cn}에서 수도로 이어지는 큰 길을 닦았다. 길가에 여관과 우물이 하나둘 들어섰다.`;
    } else if (kind === 7) {
      title = `${cv}, ${cn}에 큰 도서관을 세우다`;
      text = `${cv}의 학자들이 ${cn}에 두루마리와 서판을 모아 둘 큰 도서관을 세웠다.`;
    } else if (kind === 8) {
      title = `흉작 — ${cn}의 들판이 메마르다`;
      text = `오랜 가뭄 끝에 ${cn}의 곡창이 흉작을 맞았다. ${cv}의 백성들은 허리띠를 졸라맸다.`;
    } else if (kind === 9) {
      title = `메뚜기 떼가 ${josa(cn, '을', '를')} 덮치다`;
      text = `하늘을 가린 메뚜기 떼가 ${cn}의 들판을 휩쓸고 지나갔다. ${cv}의 곳간이 조금씩 비어 갔다.`;
    } else {
      title = `서리 — ${cn}에 이른 추위가 들다`;
      text = `이른 서리가 ${cn}의 밭을 덮쳐 어린 싹이 얼어붙었다. ${josa(cv, '은', '는')} 다음 수확을 걱정해야 했다.`;
    }
    if (kind >= 8) {
      // minor calamity: a small, non-lethal dent only
      city.pop = Math.max(5, city.pop * (1 - (0.015 + this.rng.next() * 0.015)));
      civ.stability = clamp(civ.stability - 1.5, 0, 100);
      this._recalcCiv(civ);
      this._emitEvent('disaster', {
        title,
        text,
        civId: civ.id,
        cityId: city.id,
        x: city.x,
        y: city.y,
        importance: 1,
        involved: [civ.id],
      });
    } else {
      this._emitEvent('city', {
        title,
        text,
        civId: civ.id,
        cityId: city.id,
        x: city.x,
        y: city.y,
        importance: 1,
        involved: [civ.id],
      });
    }
  }

  _emitFoundEvent(civ, city, kind) {
    const region = this._regionName(city.x, city.y);
    if (kind === 'initial') {
      return this._emitEvent('found', {
        title: `${civ.name}, 세상에 첫 도읍을 세우다`,
        text: `${region}에 정착한 이들은 불을 피우고 씨앗을 심으며 ${josa(city.name, '을', '를')} 세웠다. 훗날 ${josa(civ.name, '이', '가')} 불릴 이들의 첫걸음이다.`,
        civId: civ.id,
        cityId: city.id,
        x: city.x,
        y: city.y,
        importance: 2,
        involved: [civ.id],
      });
    }
    if (kind === 'rebirth') {
      return this._emitEvent('found', {
        title: `새 문명의 탄생 — ${civ.name}`,
        text: `오랜 세월 잊혀 있던 ${region}에 다시 불빛이 켜졌다. ${josa(civ.name, '이', '가')} ${josa(city.name, '을', '를')} 첫 도읍으로 삼았다.`,
        civId: civ.id,
        cityId: city.id,
        x: city.x,
        y: city.y,
        importance: 2,
        involved: [civ.id],
      });
    }
    return this._emitEvent('found', {
      title: `새 문명의 탄생 — ${civ.name}`,
      text: `${region}의 황야에 뿌려진 씨앗이 움트며 ${josa(civ.name, '이', '가')} ${josa(city.name, '을', '를')} 첫 도읍으로 삼았다.`,
      civId: civ.id,
      cityId: city.id,
      x: city.x,
      y: city.y,
      importance: 2,
      involved: [civ.id],
    });
  }

  _pushHistory() {
    const active = this.getActiveCivs();
    let totalPop = 0;
    const civs = [];
    for (const c of active) {
      const pop = Math.round(c.pop);
      totalPop += pop;
      civs.push({
        id: c.id,
        pop,
        land: c.land,
        cities: c.cityCount,
        power: Math.round(c.power * 10) / 10,
      });
    }
    this.history.push({ year: this.year, totalPop, civs });
  }
}

export default Simulation;

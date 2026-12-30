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
  TERRAIN,
  TERRAIN_META,
  ERAS,
  getEraForTech,
  CIV_PALETTE,
  CIV_NAMES,
  CITY_NAMES,
  INTERVENTIONS,
  EVENT_META,
  BUILDING_TYPES,
  BUILDING_BY_KEY,
  LEADER_NAMES,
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

  // Territory — connected, city-centred territory (Dev-S5)
  INITIAL_TILES_MIN: 16,
  INITIAL_TILES_MAX: 22,
  SITE_SPACING_STEPS: Object.freeze([21, 18.5, 16, 13.5, 11, 9, 7.5]),
  // Influence target for a city: clamp(round(base + sqrt(pop)*pop + era*era + activeBuildings*building
  //   + capital + clamp((stability-50)*stab, -stabMax, stabMax)), min, max)
  INFLUENCE_BASE: 8,
  INFLUENCE_POP_SQRT: 0.65,
  INFLUENCE_ERA: 5,
  INFLUENCE_BUILDING: 2,
  INFLUENCE_CAPITAL: 6,
  INFLUENCE_STAB: 0.08,
  INFLUENCE_STAB_MAX: 4,
  INFLUENCE_MIN: 10,
  INFLUENCE_MAX: 150,
  // Over-target contraction: slow, outer-first, never drops the city center.
  INFLUENCE_SHRINK_RATE: 0.05, // annual cap = max(MIN, ceil(tiles * RATE))
  INFLUENCE_SHRINK_MIN: 1,
  // Siege contraction: annual cap = clamp(ceil(tiles * RATE), 1, MAX).
  SIEGE_SHRINK_RATE: 0.08,
  SIEGE_SHRINK_MAX: 8,
  // Per-city connected expansion budget (tiles per year before modifiers).
  EXPAND_CITY_BASE: 0.16,
  EXPAND_CITY_MAX_PER_YEAR: 2,
  EXPAND_POP_FLOOR: 0.45,
  EXPAND_POP_GAIN: 0.9,
  EXPAND_ERA: 0.1,
  EXPAND_TRAIT_BASE: 0.65,
  EXPAND_TRAIT_GAIN: 0.7,
  EXPAND_ROAD_BONUS: 0.15,
  EXPAND_BLESS_BONUS: 0.2,
  EXPAND_GOLDEN_BONUS: 0.25,
  EXPAND_WAR_PENALTY: 0.7,
  EXPAND_OVER_BASE: 1.25,
  EXPAND_OVER_SLOPE: 0.45,
  EXPAND_OVER_MIN: 0.25,
  EXPAND_OVER_MAX: 1.1,
  EXPAND_DIST_PENALTY: 0.05, // prefer tiles closer to the owning city center
  EXPAND_ADJ_BONUS: 0.22, // prefer filling holes (multiple own-city neighbours)
  EXPAND_JITTER: 0.08,
  EXPAND_MAX_RADIUS_BASE: 2, // expansion candidate radius cap = BASE + sqrt(city.tiles) * FACTOR
  EXPAND_MAX_RADIUS_FACTOR: 1.4, // keeps each city compact and prevents thin tendrils
  CITY_FOUND_TILES_MIN: 12, // extra tiles claimed around a newly founded city center
  CITY_FOUND_TILES_MAX: 16,
  COLONY_INITIAL_TILES: 11,
  FRONTIER_COMPACT_BASE: 900,
  FRONTIER_COMPACT_PER_LAND: 3,
  TERRITORY_FULL_NORMALIZE_INTERVAL: 20, // full BFS/repair pass every N years; incremental every year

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
  DECLINE_PRESSURE: 0.30, // stability drain per point of decline (was 0.155)
  SIZE_ROT_START: 340, // peak land beyond which imperial rot sets in
  SIZE_ROT_RATE: 0.011,
  SIZE_ROT_MAX: 5.0,
  GOLDEN_STAB: 82,
  GOLDEN_POP: 650,
  GOLDEN_CULTURE: 28,
  GOLDEN_COOLDOWN: 80,
  GOLDEN_DURATION: 28,

  // Crisis / rise & fall (Dev-S7: gradual crisis -> city-by-city breakaway -> recovery / revolution)
  INDEP_STAB: 47,
  INDEP_BASE_RATE: 0.0026,
  COLLAPSE_STAB: 24, // below this stability a polity enters crisis (decline is now gradual)
  RECOVERY_STAB: 36, // crisis ends after holding stability >= this for RECOVERY_STREAK years
  RECOVERY_STREAK: 2,
  RECOVERY_STAB_BONUS: 4,
  RECOVERY_UNREST_RELIEF: 6,
  CRISIS_PEACE_RECOVERY_BONUS: 0.4, // extra yearly stability recovery for a crisis polity at peace
  CRISIS_DECLINE_RELIEF: 0.35, // peace-time crisis eases old decline pressure so reform can succeed
  REBEL_RENEWAL_RELIEF: 60, // shedding a breakaway city rolls the decline clock back to at most 60y
  // Legacy probabilistic internal-collapse constants stay exported for compatibility, but natural
  // ticks never call _collapseCiv for non-conquest causes (see _checkCollapse).
  COLLAPSE_BASE: 0.035,
  COLLAPSE_SLOPE: 0.019,
  CALAMITY_COLLAPSE_STAB: 6,
  CALAMITY_UNREST_SPIKE: 25,
  CALAMITY_CRISIS_BOOST: 2,
  // Cap pressure is disabled in the gradual model: reaching MAX_ACTIVE_CIVS simply blocks new
  // multi-city breakaways/seed/rebirth until conquest or a last-city revolution frees a slot.
  CAP_PRESSURE_START: 25,
  CAP_PRESSURE_BASE: 0.18,
  CAP_PRESSURE_RAMP: 0.016,
  CAP_FRAGILE_BASE: 55,

  // Succession reconstruction grace (L-12): a newly created successor — and a neighbour that
  // absorbed a collapsed polity — cannot enter crisis or collapse from internal strife for
  // 18..25 years. Conquest collapse is never blocked by this grace.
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
  WAR_SCORE_RATE: 1.4,
  CONQUEST_SCORE: 5.2,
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

  // Buildings / roads / cohorts (living world, AGENT_SYSTEM.md §1)
  BUILDING_RATE: 0.34, // base construction progress per year (~3 years)
  BUILDING_WORKSHOP_BONUS: 0.25,
  BUILDING_ROAD_BONUS: 0.10,
  BUILDING_BLESS_BONUS: 0.15,
  BUILDING_GOLDEN_BONUS: 0.15,
  BUILDING_WAR_PENALTY: 0.20,
  BUILDER_WORK_BONUS: 0.35,
  BUILDING_HOUSING_CAP: 0.06,
  BUILDING_AQUEDUCT_CAP: 0.04,
  BUILDING_HARBOR_CAP: 0.04,
  BUILDING_AQUEDUCT_CAL_BONUS: 0.12,
  BUILDING_TEMPLE_CULTURE: 0.08,
  BUILDING_TEMPLE_STAB: 2,
  BUILDING_TEMPLE_STAB_CAP: 3,
  BUILDING_TEMPLE_UNREST: 8,
  BUILDING_MARKET_BONUS: 0.04,
  BUILDING_MARKET_UNREST: 4,
  BUILDING_ACADEMY_TECH: 0.09,
  BUILDING_ACADEMY_UNREST: 3,
  BUILDING_HARBOR_BONUS: 0.03,
  BUILDING_WALLS_DEF: 0.35,
  BUILDING_WORKSHOP_TECH: 0.04,
  ROAD_RATE: 0.4,
  ROAD_MAX_LENGTH: 12,
  ROAD_TECH_BONUS: 0.06,
  ROAD_CULTURE_BONUS: 0.06,
  ROAD_GROWTH_BONUS: 0.04,
  BUILDER_SPEED: 2.6,
  MERCHANT_SPAWN_CHANCE: 0.10,
  MERCHANT_MAX: 48,
  MERCHANT_SPEED: 2.4,
  MERCHANT_TRADE_MIN: 1,
  MERCHANT_TRADE_MAX: 2,

  // Armies & sieges
  ARMY_SPEED_BASE: 2.2,
  ARMY_SPEED_ERA: 0.1,
  ARMY_ROAD_MULT: 1.7, // near own active road (+70%)
  ARMY_MAX_ACTIVE_PER_CIV: 2,
  ARMY_LEVY_RATIO: 0.16,
  ARMY_LEVY_ERA: 15,
  ARMY_LEVY_BASE: 25,
  ARMY_LEVY_MIN: 30,
  ARMY_LEVY_MAX: 350,
  ARMY_LEVY_COST: 0.85,
  ARMY_RETURN_FRACTION: 0.5,
  ARMY_MORALE_MIN: 0.5,
  SIEGE_WALL_DEF: 0.35,
  SIEGE_BASE_DEF: 28,
  SIEGE_POP_DEF: 1.7,
  SIEGE_ERA_DEF: 18,
  SIEGE_STAB_DEF: 0.3,
  SIEGE_ATK_LOSS_MIN: 0.07,
  SIEGE_ATK_LOSS_MAX: 0.11,
  SIEGE_PROGRESS_MIN: 0.34,
  SIEGE_PROGRESS_MAX: 0.44,
  SIEGE_MAX_YEARS: 6,
  SIEGE_RETREAT_LOSS: 2.5,

  // Unrest & rebellions
  UNREST_BASE: 8,
  UNREST_THRESHOLD: 45,
  UNREST_LOW_STAB: 45,
  UNREST_LOW_STAB_MULT: 1.0,
  UNREST_CRISIS: 12, // additional city unrest pressure while the polity is in crisis
  UNREST_WAR_BASE: 5,
  UNREST_WAR_RATE: 0.4,
  UNREST_WAR_RATE_CAP: 12,
  UNREST_WAR_CAP: 28,
  UNREST_CAPTURED: 25,
  UNREST_CAPTURED_DECAY: 40,
  UNREST_CAPTURE_BONUS: 25,
  UNREST_SIEGE: 14,
  UNREST_CALAMITY: 10,
  UNREST_TEMPLE: 8,
  UNREST_MARKET: 4,
  UNREST_ACADEMY: 3,
  UNREST_GOLDEN: 8,
  UNREST_BLESS: 5,
  UNREST_CAPITAL: 5,
  UNREST_HIGH_STAB: 70,
  UNREST_HIGH_STAB_RELIEF: 5,
  UNREST_OVEREXTEND: 11,
  UNREST_OVEREXTEND_CAP: 20,
  UNREST_OVER_CROWD: 50,
  UNREST_OVER_CROWD_CAP: 8,
  UNREST_DISCONNECT: 14,
  // Exclave cities (not 8-connected to their capital's territory): harder to control.
  UNREST_EXCLAVE: 15,
  UNREST_EXCLAVE_HARBOR: 9, // active harbor partially offsets sea-control difficulty
  REBEL_EXCLAVE_BONUS: 8, // candidate score bonus when picking a rebel target city
  STAB_EXCLAVE_PENALTY: 0.075, // yearly stability drag per exclave city (capped)
  STAB_EXCLAVE_CAP: 0.75,
  REBEL_COOLDOWN_MIN: 25,
  REBEL_COOLDOWN_MAX: 35,
  REBEL_CRISIS_COOLDOWN_MIN: 7,
  REBEL_CRISIS_COOLDOWN_MAX: 13,
  REBEL_SPEED_MIN: 1.5,
  REBEL_SPEED_RANGE: 0.3,
  REBEL_COUNT_MIN: 100,
  REBEL_COUNT_MAX: 300,
  REBEL_SPAWN_RADIUS_MIN: 2,
  REBEL_SPAWN_RADIUS_MAX: 4,
  REBEL_NEAR_CITY_DIST: 6,
  REBEL_NEAR_UNREST: 50,
  REBEL_STAB_HIT: 7, // legacy constant; breakaways no longer apply a stability hit
  REBEL_RELIEF_STAB: 2, // burden relief for the rump state after a city breaks away
  REBEL_RELIEF_UNREST: 4, // small unrest relief for remaining cities after a breakaway
  REBEL_DISSOLVE_STAB: 2,
  REBEL_TRUCE_MIN: 25,
  REBEL_TRUCE_RANGE: 10,
  REBEL_RELATION: -18,
  REBEL_TECH_MIN: 0.68,
  REBEL_TECH_MAX: 0.80,
  REBEL_CULTURE_MIN: 0.35,
  REBEL_CULTURE_MAX: 0.45,
  REBEL_STAB_MIN: 54,
  REBEL_STAB_MAX: 64,
  REBEL_POP_MIN: 0.94,
  REBEL_POP_MAX: 0.98,
  REBEL_GRACE_MIN: 15,
  REBEL_GRACE_MAX: 22,
  REBEL_UNREST_AFTER: 25,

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

function fmtInt(v) {
  return Math.round(Number.isFinite(v) ? v : 0).toLocaleString('en-US');
}

const MERCHANT_CARGOS = ['곡물', '포도주', '직물', '도자기', '무기', '자재'];

// Reused scratch buffers for yearly per-city unrest evaluation (single-threaded, non-reentrant).
const UNREST_SCRATCH_LABELS = new Array(24);
const UNREST_SCRATCH_VALS = new Float64Array(24);

const BUILDING_DONE_PHRASES = {
  housing: '사람이 모여 살 집들이 줄지어 들어섰다.',
  market: '상인들의 천막과 수레가 광장을 채우기 시작했다.',
  temple: '기도와 축제의 소리가 골목마다 울려 퍼졌다.',
  walls: '높은 성벽이 도시를 빙 둘러 도시의 안위를 지켰다.',
  aqueduct: '먼 물줄기가 아치를 타고 도시 곳곳으로 흘러들었다.',
  academy: '학자들이 모여 글과 셈, 하늘의 이치를 논하기 시작했다.',
  harbor: '부두에 배들이 드나들며 먼 바다의 소식이 도시에 닿았다.',
  workshop: '망치 소리와 풀무 불길이 골목을 붉게 물들였다.',
};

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
    // Territory scratch buffers (single-threaded, non-reentrant; reused every year to keep ticks cheap).
    this._tileMark = new Int32Array(this.N);
    this._visitMark = new Int32Array(this.N);
    this._terrDist = new Int32Array(this.N);
    this._bfsQueue = new Int32Array(this.N);
    this._connectedFlag = new Uint8Array(this.N);
    // Exclave city-graph scratch (reused yearly; sized for any city list, grown if needed).
    this._exclaveCities = [];
    this._exclaveMinX = new Int16Array(64);
    this._exclaveMaxX = new Int16Array(64);
    this._exclaveMinY = new Int16Array(64);
    this._exclaveMaxY = new Int16Array(64);
    this._exclaveVisited = new Int32Array(64);
    this._exclaveGen = 0;
    this._markGen = 0;
    this._candScratch = [];
    this._fragScratch = [];
    this._dirtyCityIds = new Set(); // cities whose territory changed since the last incremental normalize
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

    // --- Living world: real buildings, roads, cohorts, armies, battles (AGENT_SYSTEM.md §1)
    this.buildings = [];
    this.roads = [];
    this.cohorts = [];
    this.armies = [];
    this.battles = [];
    this.agentStats = {
      buildingsCompleted: 0,
      buildingsDamaged: 0,
      buildingsRepaired: 0,
      roadsCompleted: 0,
      caravanTrips: 0,
      campaigns: 0,
      campaignsWon: 0,
      campaignsLost: 0,
      citiesStormed: 0,
      rebellions: 0,
      revolutions: 0,
    };
    this._buildingById = new Map();
    this._roadById = new Map();
    this._cohortById = new Map();
    this._armyById = new Map();
    this._battleById = new Map();
    this._cityBuildings = new Map(); // cityId -> Building[]
    this._cityModsCache = new Map(); // cityId -> { housing, aqueduct, ... } (invalidated on status changes)
    this._buildingTileSet = new Set(); // ty * W + tx of every standing/planned building
    this._cityCenterTiles = new Set(); // tile indices ever used as a city center
    this._nextBuildingId = 1;
    this._nextRoadId = 1;
    this._nextCohortId = 1;
    this._nextArmyId = 1;
    this._nextBattleId = 1;
    this._roadDirty = true;
    this._roadConnected = new Set(); // cities touching an active road
    this._capitalConnected = new Map(); // civId -> Set of cities linked to capital by active roads
    this._roadSaturated = new Map(); // civId -> cityCount:roadCount signature with no road candidate
    this._rebellionCooldownUntil = new Map(); // civId -> year
    this._campaignTally = 0;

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

  /* ---- Living-world entity lookups (renderer / UI contract) ---- */
  getBuilding(id) {
    return this._buildingById.get(id) || null;
  }

  getRoad(id) {
    return this._roadById.get(id) || null;
  }

  getCohort(id) {
    return this._cohortById.get(id) || null;
  }

  getArmy(id) {
    return this._armyById.get(id) || null;
  }

  getBattle(id) {
    return this._battleById.get(id) || null;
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
      this._recalcAllCityInfluences(civ);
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
      this._recalcAllCityInfluences(civ);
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
      // Fire from the sky damages one active building (50% chance ruined); repairs are automatic.
      const activeB = this._activeBuildingsOf(city.id);
      if (activeB.length > 0) {
        const hit = this.rng.pick(activeB);
        this._damageBuilding(hit, this.rng.chance(0.5));
      }
      this._recalcCityCapacity(city, civ);
      // A calamity no longer ends a polity in one year. It spikes unrest in the stricken city
      // and pushes an already fragile polity into (or deeper into) a gradual crisis.
      city.unrest = clamp((city.unrest || 0) + TUNING.CALAMITY_UNREST_SPIKE, 0, 100);
      if (Array.isArray(city.unrestReasons)) {
        city.unrestReasons = [
          `재앙 직격의 충격 +${TUNING.CALAMITY_UNREST_SPIKE}`,
          ...city.unrestReasons,
        ].slice(0, 4);
      } else {
        city.unrestReasons = [`재앙 직격의 충격 +${TUNING.CALAMITY_UNREST_SPIKE}`];
      }
      const inGrace = this.year < (civ._collapseGraceUntil || -1);
      const vulnerable = civ.alive && !inGrace && (civ.inCrisis || civ.stability < TUNING.COLLAPSE_STAB);
      if (vulnerable) {
        this._markCrisis(civ, civ.inCrisis ? TUNING.CALAMITY_CRISIS_BOOST : 1);
        // Make the next rebel cohort eligible promptly (the next tick may spawn it).
        let hasRebel = false;
        for (const co of this.cohorts) {
          if (co.kind === 'rebel' && co.civId === civ.id) {
            hasRebel = true;
            break;
          }
        }
        if (!hasRebel) {
          const cd = this._rebellionCooldownUntil.get(civ.id);
          if (cd === undefined || cd > this.year) this._rebellionCooldownUntil.set(civ.id, this.year);
        }
      }
      this._recalcCiv(civ);
      this._recalcAllCityInfluences(civ);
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
      message = vulnerable
        ? `${city.name}에 재앙이 내렸고, ${civ.name}의 정국이 크게 흔들리고 있습니다.`
        : `${city.name}에 재앙이 내렸습니다.`;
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
    this._normalizeTerritories();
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
      trade: 0,
      founderLeader: null,
      // Public crisis state (additive contract for UI/QA; natural ticks never instantly collapse)
      inCrisis: false,
      crisisYears: 0,
      recoveryCount: 0,
      // internal bookkeeping
      _armyCount: 0,
      _frontier: [],
      _frontierFlags: new Uint8Array(this.N),
      _expAcc: 0,
      _crisisYears: 0, // legacy alias kept equal to crisisYears
      _crisisRecoveryStreak: 0,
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

  /**
   * Claim up to `count` extra tiles as a connected patch around `city` (default: capital).
   * Never exceeds the city's influenceTarget and never takes an already-owned tile; if land
   * runs out the city keeps whatever connected patch it could secure (at least its center).
   */
  _claimInitialTiles(civ, count, city = null) {
    if (!civ || !civ.alive) return 0;
    let targetCity = city;
    if (!targetCity) {
      const cap = this.cities[civ.capitalCityId];
      if (cap && cap.alive && cap.ownerId === civ.id) targetCity = cap;
      else {
        for (const cid of civ.cityIds) {
          const c = this.cities[cid];
          if (c && c.alive && c.ownerId === civ.id) {
            targetCity = c;
            break;
          }
        }
      }
    }
    if (!targetCity || !targetCity.alive || targetCity.ownerId !== civ.id) return 0;
    if (!Number.isInteger(targetCity.influenceTarget) || targetCity.influenceTarget <= 0) {
      this._recalcCityInfluence(targetCity);
    }
    let claimed = 0;
    for (let k = 0; k < count; k += 1) {
      if (targetCity.tiles >= targetCity.influenceTarget) break;
      if (!this._expandCityOne(civ, targetCity, { initial: true })) break;
      claimed += 1;
    }
    this._recalcCiv(civ);
    return claimed;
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
    const mods = this._cityBuildingMods(city.id);
    if (city.calUntil > this.year) {
      mult *= TUNING.CALAMITY_CAP + TUNING.BUILDING_AQUEDUCT_CAL_BONUS * mods.aqueduct;
    }
    mult *=
      1 +
      TUNING.BUILDING_HOUSING_CAP * mods.housing +
      TUNING.BUILDING_AQUEDUCT_CAP * mods.aqueduct +
      TUNING.BUILDING_HARBOR_CAP * mods.harbor;
    return Math.max(40, Math.round(city.baseCapacity * mult));
  }

  _recalcCityCapacity(city, civ) {
    city.capacity = this._capacityFor(city, civ);
  }

  _foundCity(civ, x, y, pop, opts = {}) {
    const idx = y * this.W + x;
    // A new city center must never sit on an existing building: move any such building aside first.
    this._cityCenterTiles.add(idx);
    this._relocateBuildingFromTile(idx);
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
      isExclave: false,
      lastOwnerId: civ.id,
      coastal: this._isCoastalTile(x, y),
      tiles: 1,
      influenceTarget: 0,
      _expAcc: 0,
      _tileList: [idx],
      _bbInit: true,
      _bbMinX: x,
      _bbMaxX: x,
      _bbMinY: y,
      _bbMaxY: y,
      baseCapacity: TUNING.CAP_BASE * quality,
      calUntil: -1,
      unrest: 0,
      unrestReasons: [],
      underSiege: null,
      capturedYear: null,
    };
    this.cities.push(city);
    this._aliveCities.add(city);
    this._usedCityNames.add(city.name);
    civ.cityIds.push(city.id);
    this.cityTile[idx] = city.id;
    this.tileOwner[idx] = civ.id;
    city.tiles = 1;
    civ.land += 1;
    if (this._dirtyCityIds) this._dirtyCityIds.add(city.id);
    this._recalcCityCapacity(city, civ);
    city.pop = Math.min(city.pop, city.capacity);
    if (opts.capital) {
      city.isCapital = true;
      civ.capitalCityId = city.id;
      civ.capitalX = x;
      civ.capitalY = y;
    }
    // Starter buildings: every city gets a housing block; capitals also get one
    // era-appropriate landmark (dawn: temple, ancient+: market).
    this._ensureStarterBuildings(city, civ);
    this._recalcCityCapacity(city, civ);
    city.pop = Math.min(city.pop, city.capacity);
    this._recalcCityInfluence(city);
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
    const prevCapId = civ.capitalCityId;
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
    if (cur && cur.ownerId === civ.id && (!best || cur.id !== best.id)) cur.isCapital = false;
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
    if (civ.capitalCityId !== prevCapId && this._exclaveCities) this._recalcExclaves();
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
    civ.crisisYears = 0;
    civ.inCrisis = false;
    civ._crisisRecoveryStreak = 0;
    civ._expAcc = 0;
    // Lineage fields (successorIds / heirIds) and recoveryCount are intentionally left intact
    // as history. Reset cap bookkeeping for the next polity in the freed/same slot.
    if (this._capPressureTargetId === civ.id) this._capPressureTargetId = -1;
    this._capStreak = 0;
    this._contactDirty = true;
    for (const c of this.civs) if (c.alive) this._syncWars(c);
    // Living-world cleanup: remove this polity's armies/cohorts, send foreign
    // armies home, lift sieges, and re-sync buildings/roads to their cities.
    this._cleanupAfterCivRemoved(civ.id);
    this._syncWorldOwnership();
  }

  /**
   * Legacy polity-ending helper. Natural ticks only call this for `cause === '정복'` (last city
   * captured by an army). The non-conquest branch is retained for direct legacy tests/tools, but
   * natural internal decline now unfolds through crisis, city-by-city breakaways and recovery
   * (see _checkCollapse / _tryRebelRevolt) and never invokes this path.
   */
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
        c.isExclave = false;
        c._bbInit = false;
        c.tiles = 0;
        c.influenceTarget = 0;
        if (c._tileList) c._tileList.length = 0;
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

      this._normalizeTerritories();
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

    this._normalizeTerritories();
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
        text = `${civ.name}의 중앙 권력이 무너지자 옛 영토는 여러 후계 국가로 나뉘었다. 그러나 도시와 백성은 사라지지 않았다. 옛 도읍 ${oldCapName}의 ${josa(mainSucc.name, '이', '가')} 백성과 땅을 이어받았고, ${remoteBits.join(', ')} 새 깃발을 올렸다.`;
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
        c._territoryHoldYear = this.year;
        c.pop = Math.max(1, c.pop * popFactor.get(c.id));
        this._recalcCityCapacity(c, n);
      }
    }
    const movedCities = new Set(cities.map((c) => c.id));
    for (const c of cities) {
      const n = this.civs[c.ownerId];
      if (!n || !n.alive) continue;
      const list = c._tileList || [];
      for (let k = 0; k < list.length; k += 1) {
        const i = list[k];
        if (this.cityTile[i] !== c.id) continue;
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
      if (bestCity._tileList) bestCity._tileList.push(i);
    }

    this._normalizeTerritories();
    const grace =
      TUNING.COLLAPSE_GRACE_MIN +
      this.rng.int(0, TUNING.COLLAPSE_GRACE_MAX - TUNING.COLLAPSE_GRACE_MIN);
    for (const nid of absorbedIds) {
      const n = this.civs[nid];
      this._recalcCiv(n);
      this._recalcAllCityInfluences(n);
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
      trade: 0,
      founderLeader: opts.founderLeader || null,
      // Public crisis state (every civ creation path initializes these)
      inCrisis: false,
      crisisYears: 0,
      recoveryCount: 0,
      _armyCount: 0,
      _frontier: [],
      _frontierFlags: new Uint8Array(this.N),
      _expAcc: 0,
      _crisisYears: 0, // legacy alias kept equal to crisisYears
      _crisisRecoveryStreak: 0,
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

    let capital = null;
    for (const c of cities) {
      const pi = parent.cityIds.indexOf(c.id);
      if (pi >= 0) parent.cityIds.splice(pi, 1);
      c.ownerId = id;
      c.lastOwnerId = parent.id;
      c.isCapital = false;
      c._territoryHoldYear = this.year;
      c.pop = Math.max(1, c.pop * popFactor);
      civ.cityIds.push(c.id);
      this._recalcCityCapacity(c, civ);
      if (c.pop > c.capacity) c.pop = c.capacity;
      if (!capital || c.pop > capital.pop) capital = c;
    }
    for (const c of cities) {
      const list = c._tileList || [];
      for (let k = 0; k < list.length; k += 1) {
        const i = list[k];
        if (this.cityTile[i] !== c.id) continue;
        this.tileOwner[i] = id;
        const base = i * 8;
        for (let d = 0; d < 8; d += 1) {
          const ni = this._nbr[base + d];
          if (ni >= 0 && this.tileOwner[ni] === -1 && this._land[ni]) this._frontierAdd(civ, ni);
        }
      }
    }
    if (capital) {
      capital.isCapital = true;
      civ.capitalCityId = capital.id;
      civ.capitalX = capital.x;
      civ.capitalY = capital.y;
    }
    for (const c of cities) this._dirtyCityIds.add(c.id);
    // Transferred cities keep their own connected tile lists; incremental repair + exclave refresh
    // is enough and falls back to full normalization if anything unexpected is found.
    this._normalizeTerritories(true);
    this._recalcExclaves();
    this._recalcCiv(civ);
    this._recalcAllCityInfluences(civ);
    // Buildings follow their city; roads/cohorts tied to the old border are cleaned or re-owned.
    this._syncWorldOwnership();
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

  _frontierRemove(civ, idx) {
    if (!civ || !civ.alive) return;
    const flags = civ._frontierFlags;
    if (flags) flags[idx] = 0;
    const fr = civ._frontier;
    if (!fr || !fr.length) return;
    const pos = fr.indexOf(idx);
    if (pos >= 0) {
      fr[pos] = fr[fr.length - 1];
      fr.pop();
    }
  }

  _nextMark() {
    this._markGen = (this._markGen + 1) | 0;
    if (this._markGen <= 0) {
      this._tileMark.fill(0);
      this._visitMark.fill(0);
      this._markGen = 1;
    }
    return this._markGen;
  }

  /* ---- City influence target ------------------------------------- */

  /**
   * Territory influence cap for a city (tiles):
   * clamp(round(INFLUENCE_BASE + sqrt(pop)*INFLUENCE_POP_SQRT + era*INFLUENCE_ERA
   *   + activeBuildings*INFLUENCE_BUILDING + (capital ? INFLUENCE_CAPITAL : 0)
   *   + clamp((stability-50)*INFLUENCE_STAB, -INFLUENCE_STAB_MAX, INFLUENCE_STAB_MAX)),
   *   INFLUENCE_MIN, INFLUENCE_MAX)
   */
  _influenceTargetFor(city, civ) {
    if (!city || !civ) return 0;
    let active = 0;
    const list = this._cityBuildings.get(city.id);
    if (list) {
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].status === 'active') active += 1;
      }
    }
    const stabAdj = clamp(
      (civ.stability - 50) * TUNING.INFLUENCE_STAB,
      -TUNING.INFLUENCE_STAB_MAX,
      TUNING.INFLUENCE_STAB_MAX,
    );
    const raw =
      TUNING.INFLUENCE_BASE +
      Math.sqrt(Math.max(0, city.pop)) * TUNING.INFLUENCE_POP_SQRT +
      civ.era * TUNING.INFLUENCE_ERA +
      active * TUNING.INFLUENCE_BUILDING +
      (city.isCapital ? TUNING.INFLUENCE_CAPITAL : 0) +
      stabAdj;
    return clamp(Math.round(raw), TUNING.INFLUENCE_MIN, TUNING.INFLUENCE_MAX);
  }

  _recalcCityInfluence(city) {
    if (!city || !city.alive) {
      if (city) city.influenceTarget = 0;
      return 0;
    }
    const civ = this.civs[city.ownerId];
    if (!civ || !civ.alive) {
      city.influenceTarget = 0;
      return 0;
    }
    const t = this._influenceTargetFor(city, civ);
    city.influenceTarget = t;
    return t;
  }

  _recalcAllCityInfluences(civ) {
    if (!civ || !civ.alive) return;
    for (let i = 0; i < civ.cityIds.length; i += 1) {
      const c = this.cities[civ.cityIds[i]];
      if (c && c.alive && c.ownerId === civ.id) c.influenceTarget = this._influenceTargetFor(c, civ);
    }
  }

  /* ---- Tile <-> city bookkeeping --------------------------------- */

  _detachCityTile(city, idx) {
    const list = city._tileList;
    if (list) {
      const pos = list.indexOf(idx);
      if (pos >= 0) {
        const last = list.pop();
        if (pos < list.length) list[pos] = last;
      }
    }
    if (city._bbInit) {
      const W = this.W;
      const x = idx % W;
      const y = (idx / W) | 0;
      if (x <= city._bbMinX || x >= city._bbMaxX || y <= city._bbMinY || y >= city._bbMaxY) {
        city._bbInit = false;
      }
    }
    if (city.tiles > 0) city.tiles -= 1;
    const civ = this.civs[city.ownerId];
    if (civ && civ.alive && civ.land > 0) civ.land -= 1;
  }

  _addCityTile(city, idx) {
    if (!city._tileList) city._tileList = [];
    city._tileList.push(idx);
    if (city._bbInit) {
      const W = this.W;
      const x = idx % W;
      const y = (idx / W) | 0;
      if (x < city._bbMinX) city._bbMinX = x;
      else if (x > city._bbMaxX) city._bbMaxX = x;
      if (y < city._bbMinY) city._bbMinY = y;
      else if (y > city._bbMaxY) city._bbMaxY = y;
    }
    city.tiles += 1;
    const civ = this.civs[city.ownerId];
    if (civ && civ.alive) civ.land += 1;
  }

  _cityMaxRadius(city, slack = 0) {
    return (
      TUNING.EXPAND_MAX_RADIUS_BASE +
      Math.sqrt(Math.max(1, city.tiles)) * TUNING.EXPAND_MAX_RADIUS_FACTOR +
      slack
    );
  }

  _withinGrowthRadius(city, idx, slack = 0) {
    const W = this.W;
    const dx = (idx % W) - city.x;
    const dy = ((idx / W) | 0) - city.y;
    const maxR = this._cityMaxRadius(city, slack);
    return dx * dx + dy * dy <= maxR * maxR + 1e-9;
  }

  /** Add unowned land `idx` to `city` (must be 8-adjacent to existing city territory). */
  _claimTileForCity(city, idx) {
    if (!city || !city.alive) return false;
    const civ = this.civs[city.ownerId];
    if (!civ || !civ.alive) return false;
    if (idx < 0 || !this._land[idx] || this.tileOwner[idx] !== -1 || this.cityTile[idx] !== -1) return false;
    if (!this._withinGrowthRadius(city, idx, 0)) return false;
    const base = idx * 8;
    let adjacent = false;
    for (let d = 0; d < 8; d += 1) {
      const ni = this._nbr[base + d];
      if (ni >= 0 && this.cityTile[ni] === city.id && this.tileOwner[ni] === civ.id) {
        adjacent = true;
        break;
      }
    }
    if (!adjacent) return false;
    this.tileOwner[idx] = civ.id;
    this.cityTile[idx] = city.id;
    this._addCityTile(city, idx);
    if (this._dirtyCityIds) this._dirtyCityIds.add(city.id);
    this._frontierRemove(civ, idx);
    for (let d = 0; d < 8; d += 1) {
      const ni = this._nbr[base + d];
      if (ni < 0) continue;
      const o = this.tileOwner[ni];
      if (o === -1) {
        if (this._land[ni]) this._frontierAdd(civ, ni);
      } else if (o !== civ.id) {
        this._contactDirty = true;
      }
    }
    return true;
  }

  /** Move `idx` from `fromCity` to `toCity` (same owner for contraction, or captured in siege). */
  _transferTileToCity(fromCity, toCity, idx) {
    if (!fromCity || !toCity || fromCity.id === toCity.id) return false;
    if (idx < 0 || this.cityTile[idx] !== fromCity.id) return false;
    const oldCiv = this.civs[fromCity.ownerId];
    const newCiv = this.civs[toCity.ownerId];
    if (!oldCiv || !oldCiv.alive || !newCiv || !newCiv.alive) return false;
    if (toCity.ownerId !== newCiv.id) return false;
    this._detachCityTile(fromCity, idx);
    this.cityTile[idx] = toCity.id;
    this.tileOwner[idx] = newCiv.id;
    this._addCityTile(toCity, idx);
    if (this._dirtyCityIds) {
      this._dirtyCityIds.add(fromCity.id);
      this._dirtyCityIds.add(toCity.id);
    }
    if (oldCiv.id !== newCiv.id) this._contactDirty = true;
    const base = idx * 8;
    for (let d = 0; d < 8; d += 1) {
      const ni = this._nbr[base + d];
      if (ni < 0) continue;
      const o = this.tileOwner[ni];
      if (o === -1) {
        if (this._land[ni]) this._frontierAdd(newCiv, ni);
      } else if (o !== newCiv.id) {
        this._contactDirty = true;
      }
    }
    return true;
  }

  /** Release `idx` from `city` to unowned land, keeping frontier of adjacent civilizations fresh. */
  _releaseTileFromCity(city, idx) {
    if (!city || this.cityTile[idx] !== city.id) return false;
    const civ = this.civs[city.ownerId];
    this._detachCityTile(city, idx);
    this.cityTile[idx] = -1;
    this.tileOwner[idx] = -1;
    if (this._dirtyCityIds) this._dirtyCityIds.add(city.id);
    if (civ && civ.alive && this._land[idx]) this._frontierAdd(civ, idx);
    const base = idx * 8;
    for (let d = 0; d < 8; d += 1) {
      const ni = this._nbr[base + d];
      if (ni < 0) continue;
      const o = this.tileOwner[ni];
      if (o >= 0) {
        const oc = this.civs[o];
        if (oc && oc.alive) this._frontierAdd(oc, idx);
      }
    }
    this._contactDirty = true;
    return true;
  }

  /* ---- Connected expansion --------------------------------------- */

  _collectCityCandidates(city, out) {
    out.length = 0;
    const gen = this._nextMark();
    const mark = this._tileMark;
    const list = city._tileList || [];
    const nbr = this._nbr;
    for (let k = 0; k < list.length; k += 1) {
      const idx = list[k];
      if (this.cityTile[idx] !== city.id) continue;
      const base = idx * 8;
      for (let d = 0; d < 8; d += 1) {
        const ni = nbr[base + d];
        if (ni < 0) continue;
        if (this.tileOwner[ni] !== -1 || !this._land[ni]) continue;
        if (mark[ni] === gen) continue;
        mark[ni] = gen;
        out.push(ni);
      }
    }
  }

  /** Score an unowned land tile adjacent to `city`'s territory: terrain + closeness + hole filling. */
  _expandScore(city, idx) {
    const W = this.W;
    const x = idx % W;
    const y = (idx / W) | 0;
    const dx = x - city.x;
    const dy = y - city.y;
    const dist = Math.sqrt(dx * dx + dy * dy);
    const maxR =
      TUNING.EXPAND_MAX_RADIUS_BASE +
      Math.sqrt(Math.max(1, city.tiles)) * TUNING.EXPAND_MAX_RADIUS_FACTOR;
    if (dist > maxR + 1e-9) return -Infinity;
    const base = idx * 8;
    let adj = 0;
    for (let d = 0; d < 8; d += 1) {
      const ni = this._nbr[base + d];
      if (ni >= 0 && this.cityTile[ni] === city.id) adj += 1;
    }
    return (
      this._tileScore(idx) -
      dist * TUNING.EXPAND_DIST_PENALTY +
      adj * TUNING.EXPAND_ADJ_BONUS +
      this.rng.next() * TUNING.EXPAND_JITTER
    );
  }

  /** Claim one connected tile for `city` (best adjacent unowned land, within influenceTarget). */
  _expandCityOne(civ, city, opts = {}) {
    if (!civ || !civ.alive || !city || !city.alive || city.ownerId !== civ.id) return false;
    if (!opts.ignoreLimit && city.tiles >= city.influenceTarget) return false;
    if (!opts.initial && city.underSiege) return false;
    this._collectCityCandidates(city, this._candScratch);
    const cands = this._candScratch;
    if (!cands.length) return false;
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < cands.length; i += 1) {
      const idx = cands[i];
      const sc = this._expandScore(city, idx);
      if (sc > bestScore) {
        bestScore = sc;
        bestIdx = idx;
      }
    }
    if (bestIdx < 0) return false;
    return this._claimTileForCity(city, bestIdx);
  }

  /**
   * Claim one connected tile for `civ` (white-box compatible helper).
   * `preferCityId` forces the new tile to belong to that city.
   */
  _claimOne(civ, preferCityId = -1) {
    if (!civ || !civ.alive) return false;
    let city = null;
    if (preferCityId >= 0) {
      const c = this.cities[preferCityId];
      if (!c || !c.alive || c.ownerId !== civ.id) return false;
      city = c;
    } else {
      let bestScore = -Infinity;
      for (const cid of civ.cityIds) {
        const c = this.cities[cid];
        if (!c || !c.alive || c.ownerId !== civ.id) continue;
        if (c.tiles >= c.influenceTarget) continue;
        const sc = (c.influenceTarget - c.tiles) + c.pop * 0.01;
        if (sc > bestScore) {
          bestScore = sc;
          city = c;
        }
      }
      if (!city) return false;
    }
    if (city.tiles >= city.influenceTarget) return false;
    return this._expandCityOne(civ, city, { ignoreLimit: false, initial: false });
  }

  _assignTile(civ, idx, preferCityId = -1) {
    if (!civ || !civ.alive) return false;
    if (idx < 0 || !this._land[idx] || this.tileOwner[idx] !== -1 || this.cityTile[idx] !== -1) return false;
    let city = null;
    if (preferCityId >= 0) {
      const pc = this.cities[preferCityId];
      if (pc && pc.alive && pc.ownerId === civ.id) city = pc;
    }
    if (!city) {
      const base = idx * 8;
      for (let d = 0; d < 8; d += 1) {
        const ni = this._nbr[base + d];
        if (ni < 0) continue;
        const cid = this.cityTile[ni];
        if (cid < 0) continue;
        const c = this.cities[cid];
        if (c && c.alive && c.ownerId === civ.id) {
          city = c;
          break;
        }
      }
    }
    if (!city) return false;
    if (city.tiles >= city.influenceTarget) return false;
    return this._claimTileForCity(city, idx);
  }

  /* ---- Connected contraction (over-target & siege) ---------------- */

  _cityBfs(city) {
    const gen = this._nextMark();
    const visit = this._visitMark;
    const dist = this._terrDist;
    const q = this._bfsQueue;
    const W = this.W;
    const start = city.y * W + city.x;
    if (start < 0 || start >= this.N || this.cityTile[start] !== city.id) return { gen, reached: 0 };
    let head = 0;
    let tail = 1;
    visit[start] = gen;
    dist[start] = 0;
    q[0] = start;
    let reached = 1;
    while (head < tail) {
      const cur = q[head];
      head += 1;
      const nd = dist[cur] + 1;
      const base = cur * 8;
      for (let d = 0; d < 8; d += 1) {
        const ni = this._nbr[base + d];
        if (ni < 0 || visit[ni] === gen) continue;
        if (this.cityTile[ni] !== city.id) continue;
        visit[ni] = gen;
        dist[ni] = nd;
        q[tail] = ni;
        tail += 1;
        reached += 1;
      }
    }
    return { gen, reached };
  }

  /** Farthest connected non-center tile (safe: a max-BFS-distance vertex is never an articulation point). */
  _pickOuterTile(city) {
    const { gen, reached } = this._cityBfs(city);
    if (reached <= 1) return -1;
    const W = this.W;
    const center = city.y * W + city.x;
    const visit = this._visitMark;
    const dist = this._terrDist;
    const list = city._tileList || [];
    let best = -1;
    let bestD = -1;
    let bestE = -1;
    let bestSuit = Infinity;
    for (let k = 0; k < list.length; k += 1) {
      const idx = list[k];
      if (idx === center) continue;
      if (this.cityTile[idx] !== city.id) continue;
      if (visit[idx] !== gen) continue;
      const d = dist[idx];
      const ex = city.x - (idx % W);
      const ey = city.y - ((idx / W) | 0);
      const e2 = ex * ex + ey * ey;
      const suit = this._suit[idx];
      if (
        d > bestD ||
        (d === bestD &&
          (e2 > bestE ||
            (e2 === bestE && (suit < bestSuit || (suit === bestSuit && idx < best)))))
      ) {
        best = idx;
        bestD = d;
        bestE = e2;
        bestSuit = suit;
      }
    }
    return best;
  }

  /**
   * Handle a detached outer tile: (siege) hand it to an adjacent attacker city within its
   * influence target, else (normal) to an adjacent same-civ city with room, else release unowned.
   */
  _handleDetachedTile(city, idx, opts = {}) {
    if (!city || !city.alive) return false;
    if (this.cityTile[idx] !== city.id) return false;
    const base = idx * 8;
    if (
      opts.attackerCivId !== undefined &&
      opts.attackerCivId >= 0 &&
      opts.attackerCivId !== city.ownerId
    ) {
      const att = this.civs[opts.attackerCivId];
      if (att && att.alive) {
        let target = null;
        let bestSlack = -Infinity;
        for (let d = 0; d < 8; d += 1) {
          const ni = this._nbr[base + d];
          if (ni < 0) continue;
          const ncid = this.cityTile[ni];
          if (ncid < 0) continue;
          const nc = this.cities[ncid];
          if (!nc || !nc.alive || nc.ownerId !== att.id) continue;
          if (nc.tiles >= nc.influenceTarget) continue;
          if (!this._withinGrowthRadius(nc, idx, 1.5)) continue;
          const slack = nc.influenceTarget - nc.tiles;
          if (slack > bestSlack || (slack === bestSlack && (target === null || nc.id < target.id))) {
            bestSlack = slack;
            target = nc;
          }
        }
        if (target && this._transferTileToCity(city, target, idx)) return true;
      }
    }
    if (!opts.siege) {
      const same = this.civs[city.ownerId];
      if (same && same.alive) {
        let target = null;
        let bestSlack = -Infinity;
        for (let d = 0; d < 8; d += 1) {
          const ni = this._nbr[base + d];
          if (ni < 0) continue;
          const ncid = this.cityTile[ni];
          if (ncid < 0 || ncid === city.id) continue;
          const nc = this.cities[ncid];
          if (!nc || !nc.alive || nc.ownerId !== same.id) continue;
          if (nc.tiles >= nc.influenceTarget) continue;
          if (!this._withinGrowthRadius(nc, idx, 1.5)) continue;
          const slack = nc.influenceTarget - nc.tiles;
          if (slack > bestSlack || (slack === bestSlack && (target === null || nc.id < target.id))) {
            bestSlack = slack;
            target = nc;
          }
        }
        if (target && this._transferTileToCity(city, target, idx)) return true;
      }
    }
    this._releaseTileFromCity(city, idx);
    return false;
  }

  _shrinkCity(city, maxRemove, opts = {}) {
    if (!city || !city.alive) return 0;
    const civ = this.civs[city.ownerId];
    if (!civ || !civ.alive) return 0;
    let removed = 0;
    for (let k = 0; k < maxRemove && city.tiles > 1; k += 1) {
      const idx = this._pickOuterTile(city);
      if (idx < 0) break;
      this._handleDetachedTile(city, idx, opts);
      removed += 1;
    }
    return removed;
  }

  /* ---- Territory normalization / invariants ---------------------- */

  /**
   * Normalization entry point. Default (no args) is the full authoritative repair pass used by
   * ownership-changing operations and callers/tests. `incremental = true` is the cheap yearly
   * tick check: centers are protected each year and only cities whose territory changed are
   * BFS-verified (every incremental mutation already preserves connectivity); if an unexpected
   * structural mismatch is found it falls back to the full pass.
   */
  _normalizeTerritories(incremental = false) {
    if (!incremental) return this._normalizeTerritoriesFull();
    return this._normalizeTerritoriesIncremental();
  }

  _normalizeTerritoriesIncremental() {
    const { W } = this;
    const owner = this.tileOwner;
    const ct = this.cityTile;
    let changed = false;
    for (const city of this._aliveCities) {
      if (!city || !city.alive) continue;
      const civ = this.civs[city.ownerId];
      if (!civ || !civ.alive) continue;
      const ci = city.y * W + city.x;
      if (ci < 0 || ci >= this.N || !this._land[ci]) continue;
      if (owner[ci] !== city.ownerId || ct[ci] !== city.id) {
        owner[ci] = city.ownerId;
        ct[ci] = city.id;
        if (this._dirtyCityIds) this._dirtyCityIds.add(city.id);
        changed = true;
      }
    }
    const dirty = this._dirtyCityIds;
    if (dirty && dirty.size) {
      const ids = Array.from(dirty);
      dirty.clear();
      for (const id of ids) {
        const city = this.cities[id];
        if (!city || !city.alive) continue;
        const civ = this.civs[city.ownerId];
        if (!civ || !civ.alive) return this._normalizeTerritoriesFull();
        const list = city._tileList || [];
        for (let k = 0; k < list.length; k += 1) {
          const idx = list[k];
          if (ct[idx] !== city.id || owner[idx] !== city.ownerId) return this._normalizeTerritoriesFull();
        }
        if (city.tiles !== list.length) {
          city.tiles = list.length;
          changed = true;
        }
        const { reached } = this._cityBfs(city);
        if (reached !== list.length) return this._normalizeTerritoriesFull();
      }
    }
    // Keep center and aggregate counters exact even on untouched years.
    for (const city of this._aliveCities) {
      if (!city || !city.alive) continue;
      const n = city._tileList ? city._tileList.length : 0;
      if (city.tiles !== n) {
        city.tiles = n;
        changed = true;
      }
      if (!Number.isInteger(city.influenceTarget) || city.influenceTarget < TUNING.INFLUENCE_MIN) {
        city.influenceTarget = this._recalcCityInfluence(city);
      }
    }
    for (let i = 0; i < this.civs.length; i += 1) {
      const civ = this.civs[i];
      if (!civ || !civ.alive) continue;
      let land = 0;
      for (let k = 0; k < civ.cityIds.length; k += 1) {
        const c = this.cities[civ.cityIds[k]];
        if (c && c.alive && c.ownerId === civ.id) land += c.tiles;
      }
      if (civ.land !== land) {
        civ.land = land;
        changed = true;
      }
    }
    if (changed) this._contactDirty = true;
    return changed;
  }

  /**
   * Exclave classification (Dev-S6): an alive city is an exclave when its territory's own center
   * is not 8-connected to the capital through its civilization's territory tiles. Capitals are
   * never exclaves and single-city civilizations have none. Because each city's territory is
   * itself 8-connected, this builds city-to-city adjacency (bbox filter + boundary tile check)
   * and BFS's from the capital city — much cheaper than flooding every owned tile each year.
   */
  _recalcExclaves() {
    const owner = this.tileOwner;
    const ct = this.cityTile;
    const W = this.W;
    const nbr = this._nbr;
    const cities = this._exclaveCities;
    for (let ci = 0; ci < this.civs.length; ci += 1) {
      const civ = this.civs[ci];
      if (!civ || !civ.alive) continue;
      const ids = civ.cityIds;
      const idCount = ids.length;
      if (idCount < 2) {
        for (let k = 0; k < idCount; k += 1) {
          const c = this.cities[ids[k]];
          if (c && c.alive) c.isExclave = false;
        }
        continue;
      }
      cities.length = 0;
      let capSlot = -1;
      for (let k = 0; k < idCount; k += 1) {
        const c = this.cities[ids[k]];
        if (!c || !c.alive || c.ownerId !== civ.id) continue;
        if (c.id === civ.capitalCityId) capSlot = cities.length;
        cities.push(c);
      }
      const n = cities.length;
      if (n < 2 || capSlot < 0) {
        for (let k = 0; k < n; k += 1) cities[k].isExclave = false;
        continue;
      }
      if (this._exclaveMinX.length < n) {
        let size = this._exclaveMinX.length;
        while (size < n) size *= 2;
        this._exclaveMinX = new Int16Array(size);
        this._exclaveMaxX = new Int16Array(size);
        this._exclaveMinY = new Int16Array(size);
        this._exclaveMaxY = new Int16Array(size);
        this._exclaveVisited = new Int32Array(size);
      }
      const minX = this._exclaveMinX;
      const maxX = this._exclaveMaxX;
      const minY = this._exclaveMinY;
      const maxY = this._exclaveMaxY;
      const visited = this._exclaveVisited;
      if (++this._exclaveGen >= 0x7fffffff) {
        visited.fill(0);
        this._exclaveGen = 1;
      }
      const gen = this._exclaveGen;
      for (let k = 0; k < n; k += 1) {
        const c = cities[k];
        if (!c._bbInit) {
          const list = c._tileList;
          let x0 = c.x;
          let x1 = c.x;
          let y0 = c.y;
          let y1 = c.y;
          if (list && list.length) {
            for (let t = 0; t < list.length; t += 1) {
              const ti = list[t];
              const tx = ti % W;
              const ty = (ti / W) | 0;
              if (tx < x0) x0 = tx;
              else if (tx > x1) x1 = tx;
              if (ty < y0) y0 = ty;
              else if (ty > y1) y1 = ty;
            }
          }
          c._bbMinX = x0;
          c._bbMaxX = x1;
          c._bbMinY = y0;
          c._bbMaxY = y1;
          c._bbInit = true;
        }
        minX[k] = c._bbMinX;
        maxX[k] = c._bbMaxX;
        minY[k] = c._bbMinY;
        maxY[k] = c._bbMaxY;
      }
      const q = this._bfsQueue;
      let head = 0;
      let tail = 0;
      visited[capSlot] = gen;
      q[tail] = capSlot;
      tail += 1;
      while (head < tail) {
        const a = q[head];
        head += 1;
        const ax0 = minX[a] - 1;
        const ax1 = maxX[a] + 1;
        const ay0 = minY[a] - 1;
        const ay1 = maxY[a] + 1;
        for (let b = 0; b < n; b += 1) {
          if (visited[b] === gen) continue;
          if (minX[b] > ax1 || maxX[b] < ax0 || minY[b] > ay1 || maxY[b] < ay0) continue;
          const ca = cities[a];
          const cb = cities[b];
          const la = ca._tileList || [];
          const lb = cb._tileList || [];
          const scan = la.length <= lb.length ? la : lb;
          const other = la.length <= lb.length ? cb : ca;
          let touch = false;
          for (let t = 0; t < scan.length && !touch; t += 1) {
            const base = scan[t] * 8;
            for (let d = 0; d < 8; d += 1) {
              const ni = nbr[base + d];
              if (ni >= 0 && ct[ni] === other.id && owner[ni] === civ.id) {
                touch = true;
                break;
              }
            }
          }
          if (touch) {
            visited[b] = gen;
            q[tail] = b;
            tail += 1;
          }
        }
      }
      for (let k = 0; k < n; k += 1) {
        cities[k].isExclave = k !== capSlot && visited[k] !== gen;
      }
    }
  }

  /**
   * Full normalization: repair ownership/city inconsistencies and detach fragments so every
   * owned tile belongs to a living city, each city's territory is 8-connected and contains its
   * center, and city.tiles / civ.land match the arrays exactly. Fragments are merged into an
   * adjacent same-civ city when it has room, otherwise released to unowned land (never handed
   * to another civilization without conquest).
   */
  _normalizeTerritoriesFull() {
    const { W, N } = this;
    const owner = this.tileOwner;
    const ct = this.cityTile;
    let changed = false;
    this._dirtyCityIds.clear();

    // 0. Protect every living city's center tile.
    for (const city of this._aliveCities) {
      if (!city || !city.alive) continue;
      const civ = this.civs[city.ownerId];
      if (!civ || !civ.alive) continue;
      const ci = city.y * W + city.x;
      if (ci < 0 || ci >= N || !this._land[ci]) continue;
      if (owner[ci] !== city.ownerId || ct[ci] !== city.id) {
        owner[ci] = city.ownerId;
        ct[ci] = city.id;
        changed = true;
      }
    }

    // 1. Clear per-city tile lists (rebuilt from authoritative arrays below).
    for (let i = 0; i < this.cities.length; i += 1) {
      const c = this.cities[i];
      if (!c) continue;
      if (!c._tileList) c._tileList = [];
      else c._tileList.length = 0;
      c._bbInit = false;
      if (!c.alive) {
        if (c.tiles !== 0) c.tiles = 0;
        c.influenceTarget = 0;
        c.isExclave = false;
      }
    }

    // 2. Validate every tile; repair or release invalid tiles; build lists.
    for (let i = 0; i < N; i += 1) {
      const o = owner[i];
      if (o < 0) {
        if (o !== -1) {
          owner[i] = -1;
          changed = true;
        }
        if (ct[i] !== -1) {
          ct[i] = -1;
          changed = true;
        }
        continue;
      }
      const civ = this.civs[o];
      if (!civ || !civ.alive) {
        owner[i] = -1;
        ct[i] = -1;
        changed = true;
        const base = i * 8;
        for (let d = 0; d < 8; d += 1) {
          const ni = this._nbr[base + d];
          if (ni < 0) continue;
          const no = owner[ni];
          if (no >= 0) {
            const nc = this.civs[no];
            if (nc && nc.alive) this._frontierAdd(nc, i);
          }
        }
        continue;
      }
      if (!this._land[i]) {
        owner[i] = -1;
        ct[i] = -1;
        changed = true;
        continue;
      }
      const cid = ct[i];
      let city = cid >= 0 && cid < this.cities.length ? this.cities[cid] : null;
      if (!city || !city.alive || city.ownerId !== o) {
        let fix = null;
        const base = i * 8;
        for (let d = 0; d < 8; d += 1) {
          const ni = this._nbr[base + d];
          if (ni < 0 || owner[ni] !== o) continue;
          const ncid = ct[ni];
          const nc = ncid >= 0 && ncid < this.cities.length ? this.cities[ncid] : null;
          if (nc && nc.alive && nc.ownerId === o) {
            fix = nc;
            break;
          }
        }
        if (fix) {
          ct[i] = fix.id;
          city = fix;
          changed = true;
        } else {
          owner[i] = -1;
          ct[i] = -1;
          changed = true;
          const fbase = i * 8;
          for (let d = 0; d < 8; d += 1) {
            const fni = this._nbr[fbase + d];
            if (fni < 0) continue;
            const fno = owner[fni];
            if (fno >= 0) {
              const fnc = this.civs[fno];
              if (fnc && fnc.alive) this._frontierAdd(fnc, i);
            }
          }
          continue;
        }
      }
      city._tileList.push(i);
    }

    for (const city of this._aliveCities) {
      if (!city || !city.alive) continue;
      if (city.tiles !== city._tileList.length) {
        city.tiles = city._tileList.length;
        changed = true;
      }
    }

    // 3. Connectivity check for every living city.
    const connectedFlag = this._connectedFlag;
    connectedFlag.fill(0);
    for (const city of this._aliveCities) {
      if (!city || !city.alive) continue;
      const center = city.y * W + city.x;
      if (ct[center] !== city.id || owner[center] !== city.ownerId) continue;
      const { gen } = this._cityBfs(city);
      const visit = this._visitMark;
      const list = city._tileList;
      for (let k = 0; k < list.length; k += 1) {
        if (visit[list[k]] === gen) connectedFlag[list[k]] = 1;
      }
    }

    // 4. Detached fragments: merge into an adjacent same-civ city with room, else release.
    const frag = this._fragScratch;
    frag.length = 0;
    for (const city of this._aliveCities) {
      if (!city || !city.alive) continue;
      const list = city._tileList;
      for (let k = 0; k < list.length; k += 1) {
        if (!connectedFlag[list[k]]) frag.push(list[k]);
      }
    }
    if (frag.length) {
      const fmark = this._tileMark;
      const fgen = this._nextMark();
      const q = this._bfsQueue;
      for (let fi = 0; fi < frag.length; fi += 1) {
        const start = frag[fi];
        if (owner[start] < 0 || ct[start] < 0) continue;
        if (fmark[start] === fgen) continue;
        const cityId0 = ct[start];
        let head = 0;
        let tail = 0;
        fmark[start] = fgen;
        q[tail] = start;
        tail += 1;
        const comp = [];
        while (head < tail) {
          const cur = q[head];
          head += 1;
          comp.push(cur);
          const base = cur * 8;
          for (let d = 0; d < 8; d += 1) {
            const ni = this._nbr[base + d];
            if (ni < 0 || fmark[ni] === fgen) continue;
            if (owner[ni] < 0 || ct[ni] !== cityId0 || connectedFlag[ni]) continue;
            fmark[ni] = fgen;
            q[tail] = ni;
            tail += 1;
          }
        }
        const cityA = this.cities[cityId0];
        const ownerId = owner[start];
        const civ = this.civs[ownerId];
        let target = null;
        let bestSlack = -Infinity;
        if (cityA && cityA.alive && civ && civ.alive) {
          for (let ci = 0; ci < comp.length; ci += 1) {
            const t = comp[ci];
            const base = t * 8;
            for (let d = 0; d < 8; d += 1) {
              const ni = this._nbr[base + d];
              if (ni < 0 || !connectedFlag[ni]) continue;
              if (owner[ni] !== ownerId) continue;
              const ncid = ct[ni];
              if (ncid < 0 || ncid === cityId0) continue;
              const nc = this.cities[ncid];
              if (!nc || !nc.alive || nc.ownerId !== ownerId) continue;
              if (nc.tiles + comp.length > nc.influenceTarget) continue;
              if (!this._withinGrowthRadius(nc, t, 1.5)) continue;
              const slack = nc.influenceTarget - nc.tiles;
              if (slack > bestSlack || (slack === bestSlack && (target === null || nc.id < target.id))) {
                bestSlack = slack;
                target = nc;
              }
            }
          }
        }
        if (target && cityA && cityA.alive) {
          const listA = cityA._tileList;
          for (let ci = 0; ci < comp.length; ci += 1) {
            const t = comp[ci];
            const pos = listA.indexOf(t);
            if (pos >= 0) {
              const last = listA.pop();
              if (pos < listA.length) listA[pos] = last;
            }
            if (cityA.tiles > 0) cityA.tiles -= 1;
            ct[t] = target.id;
            target._tileList.push(t);
            target.tiles += 1;
            connectedFlag[t] = 1;
            changed = true;
          }
        } else {
          for (let ci = 0; ci < comp.length; ci += 1) {
            const t = comp[ci];
            if (cityA) {
              const pos = cityA._tileList.indexOf(t);
              if (pos >= 0) {
                const last = cityA._tileList.pop();
                if (pos < cityA._tileList.length) cityA._tileList[pos] = last;
              }
              if (cityA.tiles > 0) cityA.tiles -= 1;
            }
            owner[t] = -1;
            ct[t] = -1;
            changed = true;
            const base = t * 8;
            for (let d = 0; d < 8; d += 1) {
              const ni = this._nbr[base + d];
              if (ni < 0) continue;
              const no = owner[ni];
              if (no >= 0) {
                const nc = this.civs[no];
                if (nc && nc.alive) this._frontierAdd(nc, t);
              }
            }
          }
        }
      }
    }

    // 5. Final exact counters: city.tiles from lists, civ.land = sum(city.tiles).
    for (const city of this._aliveCities) {
      if (!city || !city.alive) continue;
      const n = city._tileList.length;
      if (city.tiles !== n) {
        city.tiles = n;
        changed = true;
      }
      if (!Number.isInteger(city.influenceTarget) || city.influenceTarget < TUNING.INFLUENCE_MIN) {
        city.influenceTarget = this._recalcCityInfluence(city);
      }
    }
    for (let i = 0; i < this.civs.length; i += 1) {
      const civ = this.civs[i];
      if (!civ || !civ.alive) continue;
      let land = 0;
      for (let k = 0; k < civ.cityIds.length; k += 1) {
        const c = this.cities[civ.cityIds[k]];
        if (c && c.alive && c.ownerId === civ.id) land += c.tiles;
      }
      if (civ.land !== land) {
        civ.land = land;
        changed = true;
      }
    }
    this._recalcExclaves();
    if (changed) this._contactDirty = true;
    return changed;
  }

  /**
   * Yearly territory upkeep: refresh influence targets, shrink besieged / over-target cities
   * outer-first while preserving connectivity, then normalize every invariant.
   */
  _tickTerritory() {
    const alive = this.getActiveCivs();
    // Pass 1: refresh every city's influence target first, so siege/attacker caps use
    // this year's population, buildings and stability.
    for (const civ of alive) {
      if (!civ.alive) continue;
      for (let i = 0; i < civ.cityIds.length; i += 1) {
        const city = this.cities[civ.cityIds[i]];
        if (!city || !city.alive || city.ownerId !== civ.id) continue;
        city.influenceTarget = this._influenceTargetFor(city, civ);
      }
    }
    // Pass 2: outer-first contraction while preserving connectivity and the center tile.
    let shrunk = false;
    for (const civ of alive) {
      if (!civ.alive) continue;
      for (let i = 0; i < civ.cityIds.length; i += 1) {
        const city = this.cities[civ.cityIds[i]];
        if (!city || !city.alive || city.ownerId !== civ.id) continue;
        if (city.tiles <= 1) continue;
        if (city._territoryHoldYear === this.year) continue;
        if (city.underSiege) {
          let want = Math.ceil(city.tiles * TUNING.SIEGE_SHRINK_RATE);
          if (want < 1) want = 1;
          if (want > TUNING.SIEGE_SHRINK_MAX) want = TUNING.SIEGE_SHRINK_MAX;
          if (this._shrinkCity(city, want, {
            attackerCivId: city.underSiege.attackerCivId,
            siege: true,
          }) > 0) shrunk = true;
        } else if (city.tiles > city.influenceTarget) {
          const excess = city.tiles - city.influenceTarget;
          let maxRemove = Math.ceil(city.tiles * TUNING.INFLUENCE_SHRINK_RATE);
          if (maxRemove < TUNING.INFLUENCE_SHRINK_MIN) maxRemove = TUNING.INFLUENCE_SHRINK_MIN;
          const want = Math.min(excess, maxRemove);
          if (this._shrinkCity(city, want) > 0) shrunk = true;
        }
      }
    }
    const interval = TUNING.TERRITORY_FULL_NORMALIZE_INTERVAL || 20;
    const fullPass = interval > 0 && this.year % interval === 0;
    if (fullPass) {
      // Full normalization repairs everything and refreshes exclaves internally.
      this._normalizeTerritories(false);
    } else {
      const hadDirty = this._dirtyCityIds.size > 0;
      const changed = this._normalizeTerritories(true);
      // Exclave flags only need recomputation when territory actually changed this tick.
      if (hadDirty || changed || shrunk) this._recalcExclaves();
    }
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

  /**
   * City-centred expansion: each living city accumulates its own yearly budget from population,
   * era, stability, roads, blessing, golden age and war status, then claims its best adjacent
   * unowned land tile while under city.influenceTarget. Never crosses water or takes owned land.
   */
  _expandCiv(civ) {
    if (!civ || !civ.alive) return;
    const overRatio = civ.land / Math.max(1, this._adminCapacity(civ));
    const overFactor = clamp(
      TUNING.EXPAND_OVER_BASE - overRatio * TUNING.EXPAND_OVER_SLOPE,
      TUNING.EXPAND_OVER_MIN,
      TUNING.EXPAND_OVER_MAX,
    );
    const stabFactor = 0.5 + 0.5 * clamp(civ.stability, 0, 100) / 100;
    const golden = civ.goldenAgeUntil > this.year;
    const blessed = civ._blessUntil > this.year;
    const war = civ.wars.length > 0;
    const traitFactor = TUNING.EXPAND_TRAIT_BASE + TUNING.EXPAND_TRAIT_GAIN * civ.trait.expansion;
    const eraFactor = 1 + TUNING.EXPAND_ERA * civ.era;
    for (let i = 0; i < civ.cityIds.length; i += 1) {
      const city = this.cities[civ.cityIds[i]];
      if (!city || !city.alive || city.ownerId !== civ.id) continue;
      if (typeof city._expAcc !== 'number') city._expAcc = 0;
      if (city.underSiege) {
        if (city._expAcc > 0.99) city._expAcc = 0.99;
        continue;
      }
      if (city.tiles >= city.influenceTarget) {
        if (city._expAcc > 0.99) city._expAcc = 0.99;
        continue;
      }
      const popRatio = clamp(city.capacity > 0 ? city.pop / city.capacity : 0.5, 0.1, 1.2);
      const growthFactor = TUNING.EXPAND_POP_FLOOR + TUNING.EXPAND_POP_GAIN * popRatio;
      let rate = TUNING.EXPAND_CITY_BASE * growthFactor * traitFactor * stabFactor * eraFactor * overFactor;
      if (golden) rate *= 1 + TUNING.EXPAND_GOLDEN_BONUS;
      if (blessed) rate *= 1 + TUNING.EXPAND_BLESS_BONUS;
      if (war) rate *= TUNING.EXPAND_WAR_PENALTY;
      if (this._roadConnected.has(city.id)) rate *= 1 + TUNING.EXPAND_ROAD_BONUS;
      city._expAcc = Math.min(2, city._expAcc + rate);
      let claims = 0;
      while (
        city._expAcc >= 1 &&
        claims < TUNING.EXPAND_CITY_MAX_PER_YEAR &&
        city.tiles < city.influenceTarget
      ) {
        if (!this._expandCityOne(civ, city)) {
          city._expAcc = Math.min(city._expAcc, 0.99);
          break;
        }
        city._expAcc -= 1;
        claims += 1;
      }
      if (city._expAcc > 2) city._expAcc = 2;
    }
    // Compact frontier when stale owned entries accumulate.
    const fr = civ._frontier;
    if (fr.length > TUNING.FRONTIER_COMPACT_BASE + civ.land * TUNING.FRONTIER_COMPACT_PER_LAND) {
      const kept = [];
      const flags = civ._frontierFlags;
      for (const idx of fr) {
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
      if (this._buildingTileSet.has(idx)) continue; // keep real buildings off new city centers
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
    const nTiles =
      TUNING.CITY_FOUND_TILES_MIN +
      this.rng.int(0, TUNING.CITY_FOUND_TILES_MAX - TUNING.CITY_FOUND_TILES_MIN);
    this._claimInitialTiles(civ, nTiles, city);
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
          if (this._buildingTileSet.has(idx)) continue; // never plant a colony on a real building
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
    this._claimInitialTiles(civ, TUNING.COLONY_INITIAL_TILES + this.rng.int(0, 3), city);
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

    // 2. Natural disasters (may damage a building).
    alive = this.getActiveCivs();
    this._tickDisasters(alive);

    // 3. Construction (buildings, repairs, roads) + 4. Cohorts (builders, merchants, rebels).
    this._tickConstruction();
    this._tickCohorts();

    // 5. Diplomacy: new declarations of war.
    this._tickDiplomacy();

    // 6. Ongoing wars: score, campaign launches, peace (deferred while a campaign is active).
    this._tickWars();
    if (this._wars.size > 0) this._lastWarActivityYear = this.year;

    // 7. Armies: march, siege/battle, actual capture, retreat, return.
    this._tickArmies();

    // 8. Society: stability, crisis/recovery, golden ages.
    //    Internal decline is gradual: crisis at low stability -> rebel cohorts peel off one city
    //    at a time (step 9) -> recovery if stability holds, or last-city revolution if reduced to one.
    alive = this.getActiveCivs();
    if (alive.length >= MAX_ACTIVE_CIVS) this._capStreak += 1;
    else {
      this._capStreak = 0;
      this._capPressureTargetId = -1;
    }
    for (const civ of alive) this._tickCivSociety(civ);

    // 9. City unrest & rebellions (rebel cohort arrival founds a one-city breakaway or, for a
    //    one-city polity in crisis, replaces the regime in place via citizen revolution).
    alive = this.getActiveCivs();
    for (const civ of alive) this._tickUnrest(civ);
    this._tickRebellions();

    // 10. Rebirth of civilization on empty fertile land.
    this._tickRebirth();

    // 10b. Quiet-peacetime chronicle filler (keeps event gaps short without spamming).
    this._tickChronicleGap();

    // 10c. City-centred territory upkeep: influence targets, siege/over-target contraction,
    //      and full normalization of ownership/city/connectivity counters.
    this._tickTerritory();

    // 11. Final ownership/entity sync and cache refresh.
    this._syncWorldOwnership();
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
    this._refreshRoadNetworks();
    // --- cities: capacity + logistic growth + weighted research/culture building & road effects
    const growthBase =
      TUNING.GROWTH_RATE *
      (0.5 + 0.5 * civ.stability / 100) *
      (golden ? 1.28 : 1) *
      (blessed ? TUNING.BLESS_GROWTH : 1) *
      (1 + 0.045 * civ.era) *
      (1 + civ.trait.ingenuity * 0.08);
    let S = 0;
    let techWeighted = 0;
    let cultureWeighted = 0;
    let tradeGain = 0;
    for (const cid of civ.cityIds) {
      const c = this.cities[cid];
      if (!c || !c.alive || c.ownerId !== civ.id) continue;
      this._recalcCityCapacity(c, civ);
      const mods = this._cityBuildingMods(c.id);
      const roadConnected = this._roadConnected.has(c.id);
      let r = growthBase;
      if (roadConnected) r *= 1 + TUNING.ROAD_GROWTH_BONUS;
      if (c.calUntil > this.year) r *= 0.55;
      let pop = c.pop + r * c.pop * (1 - c.pop / c.capacity);
      if (pop < 5) pop = 5;
      const maxPop = c.capacity * 1.05;
      if (pop > maxPop) pop = maxPop;
      c.pop = pop;
      const w = Math.sqrt(pop);
      S += w;
      const techBonus =
        TUNING.BUILDING_MARKET_BONUS * mods.market +
        TUNING.BUILDING_ACADEMY_TECH * mods.academy +
        TUNING.BUILDING_WORKSHOP_TECH * mods.workshop +
        TUNING.BUILDING_HARBOR_BONUS * mods.harbor +
        (roadConnected ? TUNING.ROAD_TECH_BONUS : 0);
      const cultureBonus =
        TUNING.BUILDING_TEMPLE_CULTURE * mods.temple +
        TUNING.BUILDING_MARKET_BONUS * mods.market +
        TUNING.BUILDING_HARBOR_BONUS * mods.harbor +
        (roadConnected ? TUNING.ROAD_CULTURE_BONUS : 0);
      techWeighted += w * techBonus;
      cultureWeighted += w * cultureBonus;
      // Trade also accrues slowly from active markets, harbors, workshops and roads.
      tradeGain +=
        0.22 * mods.market +
        0.28 * mods.harbor +
        0.10 * mods.workshop +
        (roadConnected ? 0.15 : 0);
    }
    const techMult = 1 + (S > 0 ? techWeighted / S : 0);
    const cultureMult = 1 + (S > 0 ? cultureWeighted / S : 0);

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
      blessMult *
      techMult;
    civ.tech += Math.max(0.03, techGain);
    const cultGain =
      TUNING.CULTURE_RATE *
      Math.pow(S, 0.85) *
      (0.65 + civ.trait.spirituality * 0.6) *
      (0.5 + 0.5 * stabT) *
      goldenMult *
      cultureMult;
    civ.culture += Math.max(0.015, cultGain);
    if (tradeGain > 0) civ.trade = (civ.trade || 0) + tradeGain;

    this._checkEra(civ);
    this._recalcCiv(civ);
    this._recalcAllCityInfluences(civ);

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
    this._recalcAllCityInfluences(civ);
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
    // Natural disasters can also hurt a standing building (repair projects handle recovery).
    const activeB = this._activeBuildingsOf(city.id);
    if (activeB.length > 0 && this.rng.chance(0.65)) {
      const hit = this.rng.pick(activeB);
      this._damageBuilding(hit, this.rng.chance(kind === 0 ? 0.35 : 0.15));
      this._recalcCityCapacity(city, civ);
    }
    this._recalcCiv(civ);
    this._recalcAllCityInfluences(civ);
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

  _conquerCity(attacker, defender, city, war, army = null) {
    const wasCapital = city.isCapital || defender.capitalCityId === city.id;
    const prevOwner = defender.id;
    city.ownerId = attacker.id;
    city.lastOwnerId = prevOwner;
    city.isCapital = false;
    city.capturedYear = this.year;
    city._territoryHoldYear = this.year;
    city.underSiege = null;
    city.unrest = clamp((city.unrest || 0) + TUNING.UNREST_CAPTURE_BONUS, 0, 100);
    city.pop = Math.max(20, city.pop * (0.74 + this.rng.next() * 0.08));
    const di = defender.cityIds.indexOf(city.id);
    if (di >= 0) defender.cityIds.splice(di, 1);
    if (!attacker.cityIds.includes(city.id)) attacker.cityIds.push(city.id);

    // Buildings follow the city; active ones are looted/damaged (at least one if possible),
    // and half-built projects may collapse into repair work under the new owner.
    const cityBuildings = this._cityBuildings.get(city.id) || [];
    for (const b of cityBuildings) b.civId = attacker.id;
    const activeBuildings = cityBuildings.filter((b) => b.status === 'active');
    if (activeBuildings.length > 0) {
      const chosen = activeBuildings.filter(() => this.rng.chance(0.35));
      if (chosen.length === 0) chosen.push(this.rng.pick(activeBuildings));
      for (const b of chosen) this._damageBuilding(b, this.rng.chance(0.35));
    }
    for (const b of cityBuildings) {
      if (b.status === 'building' && this.rng.chance(0.5)) {
        this._damageBuilding(b, this.rng.chance(0.4));
      }
    }
    // Any still-open builder/merchant cohorts tied to the old owner are cleaned below.
    this._endBattlesForCity(city.id);

    this._recalcCityCapacity(city, attacker);
    city.pop = Math.min(city.pop, city.capacity);
    this._recalcCityInfluence(city);

    // All remaining city territory moves with the city and stays 8-connected to its center.
    const cityTiles = city._tileList || [];
    for (let k = 0; k < cityTiles.length; k += 1) {
      const i = cityTiles[k];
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
    this._recalcAllCityInfluences(attacker);
    this._recalcAllCityInfluences(defender);
    if (war) {
      war.conquests = (war.conquests || 0) + 1;
      war.endBy = Math.max(war.endBy || 0, this.year + 5);
      if (Number.isFinite(war.score) && (war.a === attacker.id || war.b === attacker.id)) {
        const sign = war.a === attacker.id ? 1 : -1;
        war.score = roundWarScore(
          clamp(war.score - sign * TUNING.CONQUEST_SCORE, -TUNING.CONQUEST_SCORE * 1.5, TUNING.CONQUEST_SCORE * 1.5),
        );
      }
    }
    this._contactDirty = true;

    let title;
    let text;
    if (army) {
      const label = wasCapital ? `수도 ${city.name}` : city.name;
      title = `장군 ${army.leaderName}의 ${army.name}, ${label} 함락`;
      const obj = wasCapital ? `수도 ${josa(city.name, '을', '를')}` : josa(city.name, '을', '를');
      const tail = wasCapital
        ? `${defender.name}의 조정은 새 수도를 찾아 떠돌게 되었다.`
        : `도시에는 ${attacker.name}의 깃발이 내걸렸다.`;
      text = `${attacker.name}의 장군 ${josa(army.leaderName, '이', '가')} 이끄는 ${josa(army.name, '이', '가')} ${defender.name}의 ${obj} 함락시켰다. ${tail}`;
    } else {
      title = wasCapital ? `수도 ${city.name} 함락` : `${city.name} 함락`;
      text = wasCapital
        ? `${attacker.name}의 군대가 ${defender.name}의 수도 ${josa(city.name, '을', '를')} 함락시켰다. ${defender.name}의 조정은 새 수도를 찾아 떠돌게 되었다.`
        : `${attacker.name}의 군대가 ${defender.name}의 도시 ${josa(city.name, '을', '를')} 함락시켰다. 도시에는 ${attacker.name}의 깃발이 내걸렸다.`;
    }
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

    // Roads/cohorts tied to the shifted border must be removed or re-owned immediately.
    this._syncWorldOwnership();

    this._recalcCiv(defender);
    let collapsed = false;
    if (defender.cityIds.length === 0) {
      this._collapseCiv(defender, '정복', attacker, city);
      collapsed = true;
    } else if (wasCapital || defender.capitalCityId < 0) {
      this._ensureCapital(defender);
    }
    this._recalcCiv(attacker);
    if (!collapsed) {
      // The captured city keeps its own connected tile list; incremental repair + exclave refresh
      // is sufficient (and falls back to a full pass if any structural mismatch is detected).
      this._dirtyCityIds.add(city.id);
      this._normalizeTerritories(true);
      this._recalcExclaves();
    }
    this._syncWars(attacker);
    this._syncWars(defender);
  }

  /** Lift every siege/battle on `cityId` and turn the affected armies home. */
  _endBattlesForCity(cityId) {
    for (const b of [...this.battles]) {
      if (b.cityId !== cityId) continue;
      const army = this.getArmy(b.armyId);
      this._removeBattle(b);
      if (army && this._armiesHas(army)) {
        this._sendArmyHome(army);
      }
    }
    const city = this.cities[cityId];
    if (city) city.underSiege = null;
  }

  _armiesHas(army) {
    return this.armies.indexOf(army) >= 0;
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
    // Peace lifts every siege and turns the war's armies back toward home.
    for (const army of [...this.armies]) {
      if (army.warKey !== key) continue;
      if (army.state !== 'returning') this._sendArmyHome(army);
    }
    if (A.alive) {
      A.stability = clamp(A.stability + 3, 0, 100);
      this._recalcAllCityInfluences(A);
      this._syncWars(A);
    }
    if (B.alive) {
      B.stability = clamp(B.stability + 3, 0, 100);
      this._recalcAllCityInfluences(B);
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
    const T = TUNING.CONQUEST_SCORE;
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
      war.score = clamp(war.score + delta * TUNING.WAR_SCORE_RATE, -T * 1.5, T * 1.5);

      // Score >= threshold now launches a real campaign; the actual capture happens only
      // when that army reaches the city and wins the siege (and subtracts T then).
      if (war.score >= T) {
        const activeSelf = this._warHasActiveCampaign(war, A.id);
        if (activeSelf) {
          war.score = Math.min(war.score, T); // cap while marching/sieging; peace is deferred
        } else if (this._warming) {
          war.score = T * 0.85; // no campaign spawns during warm start
        } else if (this._activeCampaignCount(A.id) >= TUNING.ARMY_MAX_ACTIVE_PER_CIV) {
          war.score = T; // waiting near threshold for a free army slot
        } else if (this._launchCampaign(A, B, war)) {
          war.score = Math.min(war.score, T);
        } else {
          war.score = T * 0.85;
        }
      } else if (war.score <= -T) {
        const activeSelf = this._warHasActiveCampaign(war, B.id);
        if (activeSelf) {
          war.score = Math.max(war.score, -T);
        } else if (this._warming) {
          war.score = -T * 0.85;
        } else if (this._activeCampaignCount(B.id) >= TUNING.ARMY_MAX_ACTIVE_PER_CIV) {
          war.score = -T;
        } else if (this._launchCampaign(B, A, war)) {
          war.score = Math.max(war.score, -T);
        } else {
          war.score = -T * 0.85;
        }
      }
      if (!A.alive || !B.alive) {
        this._removeWar(war);
        continue;
      }
      // An ongoing campaign freezes peace negotiations until it resolves (capture/retreat/peace by other means).
      if (this._warHasActiveCampaign(war, A.id) || this._warHasActiveCampaign(war, B.id)) continue;
      let peace = false;
      if (this.year >= war.endBy) peace = true;
      else if (war.years >= 10 && Math.abs(war.score) < 1.0 && this.rng.next() < 0.18) peace = true;
      else if (war.years >= 5 && (A.stability < 18 || B.stability < 18) && this.rng.next() < 0.4) peace = true;
      else if (war.years >= 12 && this.rng.next() < 0.05) peace = true;
      if (peace) this._makePeace(war, '협상');
    }
  }

  _warHasActiveCampaign(war, civId) {
    const key = this._pkey(war.a, war.b);
    for (const a of this.armies) {
      if (a.warKey === key && a.civId === civId && a.state !== 'returning') return true;
    }
    return false;
  }

  _activeCampaignCount(civId) {
    let n = 0;
    for (const a of this.armies) {
      if (a.civId === civId && a.state !== 'returning') n += 1;
    }
    return n;
  }

  /** Legacy name kept for compatibility; now launches a real campaign instead of instant conquest. */
  _tryConquest(winner, loser, war) {
    return this._launchCampaign(winner, loser, war);
  }

  /* ================================================================ */
  /* Armies & campaigns (Phase 2)                                     */
  /* ================================================================ */

  _pickLeaderName() {
    const pool = LEADER_NAMES && LEADER_NAMES.length ? LEADER_NAMES : ['아르텐'];
    const active = new Set();
    for (const a of this.armies) if (a.leaderName) active.add(a.leaderName);
    for (const c of this.cohorts) if (c.leaderName) active.add(c.leaderName);
    const fresh = pool.filter((n) => !active.has(n));
    return this.rng.pick(fresh.length ? fresh : pool);
  }

  _armyTileCost(idx) {
    const t = this._terrain[idx];
    if (t === TERRAIN.DEEP_OCEAN || t === TERRAIN.OCEAN || t === TERRAIN.COAST) return 2.2;
    if (t === TERRAIN.FOREST || t === TERRAIN.JUNGLE || t === TERRAIN.HILLS) return 1.3;
    if (t === TERRAIN.MOUNTAIN) return 1.7;
    return 1.0;
  }

  _armyTerrainSpeedMod(idx) {
    const t = this._terrain[idx];
    if (t === TERRAIN.DEEP_OCEAN || t === TERRAIN.OCEAN || t === TERRAIN.COAST) return 0.55;
    if (t === TERRAIN.MOUNTAIN) return 0.62;
    if (t === TERRAIN.FOREST || t === TERRAIN.JUNGLE || t === TERRAIN.HILLS) return 0.8;
    return 1.0;
  }

  /** 8-direction A* over tile centers (land 1, forest/hills 1.3, mountain 1.7, sea 2.2). */
  _findArmyPath(sx, sy, tx, ty) {
    const W = this.W;
    const H = this.H;
    const N = this.N;
    const sxi = clamp(Math.floor(sx), 0, W - 1);
    const syi = clamp(Math.floor(sy), 0, H - 1);
    const txi = clamp(Math.floor(tx), 0, W - 1);
    const tyi = clamp(Math.floor(ty), 0, H - 1);
    const start = syi * W + sxi;
    const goal = tyi * W + txi;
    if (start === goal) return [{ x: sxi + 0.5, y: syi + 0.5 }];
    const gScore = new Float32Array(N);
    gScore.fill(Infinity);
    const fScore = new Float32Array(N);
    fScore.fill(Infinity);
    const cameFrom = new Int32Array(N);
    cameFrom.fill(-1);
    const closed = new Uint8Array(N);
    const heap = [];
    const pushHeap = (idx) => {
      heap.push(idx);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (fScore[heap[p]] <= fScore[heap[i]]) break;
        const tmp = heap[p];
        heap[p] = heap[i];
        heap[i] = tmp;
        i = p;
      }
    };
    const popHeap = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length > 0) {
        heap[0] = last;
        let i = 0;
        const len = heap.length;
        for (;;) {
          const l = i * 2 + 1;
          const r = l + 1;
          let m = i;
          if (l < len && fScore[heap[l]] < fScore[heap[m]]) m = l;
          if (r < len && fScore[heap[r]] < fScore[heap[m]]) m = r;
          if (m === i) break;
          const tmp = heap[i];
          heap[i] = heap[m];
          heap[m] = tmp;
          i = m;
        }
      }
      return top;
    };
    const heuristic = (idx) => {
      const x = idx % W;
      const y = (idx / W) | 0;
      const dx = Math.abs(x - txi);
      const dy = Math.abs(y - tyi);
      return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
    };
    gScore[start] = 0;
    fScore[start] = heuristic(start);
    pushHeap(start);
    let found = false;
    while (heap.length > 0) {
      const cur = popHeap();
      if (closed[cur]) continue;
      closed[cur] = 1;
      if (cur === goal) {
        found = true;
        break;
      }
      const base = cur * 8;
      const cx = cur % W;
      const cy = (cur / W) | 0;
      for (let d = 0; d < 8; d += 1) {
        const ni = this._nbr[base + d];
        if (ni < 0 || closed[ni]) continue;
        const nx = ni % W;
        const ny = (ni / W) | 0;
        if (d >= 4 && Math.abs(nx - cx) + Math.abs(ny - cy) !== 2) continue;
        const moveCost = this._armyTileCost(ni) * (d >= 4 ? Math.SQRT2 : 1);
        const tentative = gScore[cur] + moveCost;
        if (tentative + 1e-9 < gScore[ni]) {
          gScore[ni] = tentative;
          cameFrom[ni] = cur;
          fScore[ni] = tentative + heuristic(ni);
          pushHeap(ni);
        }
      }
    }
    if (!found) return null;
    const tiles = [];
    let cur = goal;
    let guard = 0;
    while (cur >= 0 && guard < N + 5) {
      tiles.push(cur);
      if (cur === start) break;
      cur = cameFrom[cur];
      guard += 1;
    }
    tiles.reverse();
    return tiles.map((idx) => ({ x: (idx % W) + 0.5, y: ((idx / W) | 0) + 0.5 }));
  }

  _pointSegmentDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    if (l2 <= 1e-9) return Math.hypot(px - ax, py - ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / l2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
  }

  _armyNearRoad(x, y, civId) {
    for (const r of this.roads) {
      if (r.status !== 'active' || r.civId !== civId) continue;
      if (this._pointSegmentDist(x, y, r.ax, r.ay, r.bx, r.by) <= 2.0) return true;
    }
    return false;
  }

  _launchCampaign(winner, loser, war) {
    if (this._warming) return false;
    if (!winner || !loser || !winner.alive || !loser.alive || !war) return false;
    const key = this._pkey(winner.id, loser.id);
    if (!this._wars.has(key)) return false;
    if (this._warHasActiveCampaign(war, winner.id)) return false;
    if (this._activeCampaignCount(winner.id) >= TUNING.ARMY_MAX_ACTIVE_PER_CIV) return false;
    const target = this._pickConquestTarget(winner, loser, war);
    if (!target || !target.alive || target.ownerId !== loser.id) return false;

    // Closest living winner city to the target is the staging city.
    let src = null;
    let bestD = Infinity;
    for (const cid of winner.cityIds) {
      const c = this.cities[cid];
      if (!c || !c.alive || c.ownerId !== winner.id) continue;
      const d = Math.hypot(c.x - target.x, c.y - target.y);
      if (d < bestD || (d === bestD && src && c.id < src.id)) {
        bestD = d;
        src = c;
      }
    }
    if (!src) return false;

    const levy = clamp(
      Math.round(src.pop * TUNING.ARMY_LEVY_RATIO + winner.era * TUNING.ARMY_LEVY_ERA + TUNING.ARMY_LEVY_BASE),
      TUNING.ARMY_LEVY_MIN,
      TUNING.ARMY_LEVY_MAX,
    );
    src.pop = Math.max(30, src.pop - levy * TUNING.ARMY_LEVY_COST);
    this._recalcCiv(winner);

    const tilePath = this._findArmyPath(src.x, src.y, target.x, target.y);
    if (!tilePath || tilePath.length === 0) return false;
    const leaderName = this._pickLeaderName();
    winner._armyCount = (winner._armyCount || 0) + 1;
    const army = {
      id: this._nextArmyId++,
      civId: winner.id,
      name: `제${winner._armyCount}군단`,
      leaderName,
      targetCivId: loser.id,
      targetCityId: target.id,
      homeCityId: src.id,
      warKey: key,
      strength: levy,
      initialStrength: levy,
      morale: clamp(0.72 + this.rng.next() * 0.16 + winner.trait.militarism * 0.05, 0.5, 1.0),
      x: tilePath[0].x,
      y: tilePath[0].y,
      path: tilePath,
      pathIndex: tilePath.length > 1 ? 1 : tilePath.length,
      state: 'marching',
      battleId: null,
      createdYear: this.year,
      figures: clamp(Math.round(levy / 35), 4, 8),
      speed: TUNING.ARMY_SPEED_BASE + TUNING.ARMY_SPEED_ERA * winner.era,
    };
    this.armies.push(army);
    this._armyById.set(army.id, army);
    if (war.endBy === undefined || war.endBy < this.year + 10) war.endBy = this.year + 10;
    this.agentStats.campaigns += 1;

    this._emitEvent('war', {
      title: `장군 ${leaderName}, ${army.name} 이끌고 ${josa(target.name, '을', '를')} 향해 행군하다`,
      text: `${winner.name}의 장군 ${josa(leaderName, '이', '가')} ${src.name}에서 ${levy}명의 군단을 이끌고 일어섰다. ${josa(army.name, '은', '는')} ${josa(target.name, '을', '를')} 향해 진군을 시작했다.`,
      civId: winner.id,
      cityId: target.id,
      x: target.x,
      y: target.y,
      importance: 2,
      involved: [winner.id, loser.id],
    });
    return true;
  }

  _armyAdvance(army, civ) {
    let budget = 1.0;
    const path = army.path;
    while (budget > 1e-9 && army.pathIndex < path.length) {
      const wp = path[army.pathIndex];
      const dx = wp.x - army.x;
      const dy = wp.y - army.y;
      const dist = Math.hypot(dx, dy);
      if (dist <= 1e-7) {
        army.x = wp.x;
        army.y = wp.y;
        army.pathIndex += 1;
        continue;
      }
      const tx = clamp(Math.floor(wp.x), 0, this.W - 1);
      const ty = clamp(Math.floor(wp.y), 0, this.H - 1);
      const base = TUNING.ARMY_SPEED_BASE + TUNING.ARMY_SPEED_ERA * civ.era;
      let speed = base * this._armyTerrainSpeedMod(ty * this.W + tx);
      if (this._armyNearRoad(army.x, army.y, civ.id)) speed *= TUNING.ARMY_ROAD_MULT;
      const timeNeeded = dist / speed;
      if (timeNeeded <= budget) {
        army.x = wp.x;
        army.y = wp.y;
        army.pathIndex += 1;
        budget -= timeNeeded;
      } else {
        const step = speed * budget;
        army.x += (dx / dist) * step;
        army.y += (dy / dist) * step;
        budget = 0;
      }
    }
    return army.pathIndex >= path.length;
  }

  _armyHomeCity(army) {
    let home = this.cities[army.homeCityId];
    if (home && home.alive && home.ownerId === army.civId) return home;
    let best = null;
    let bestD = Infinity;
    for (const cid of this.civs[army.civId]?.cityIds || []) {
      const c = this.cities[cid];
      if (!c || !c.alive || c.ownerId !== army.civId) continue;
      const d = (c.x + 0.5 - army.x) ** 2 + (c.y + 0.5 - army.y) ** 2;
      if (d < bestD || (d === bestD && best && c.id < best.id)) {
        bestD = d;
        best = c;
      }
    }
    if (best) army.homeCityId = best.id;
    return best;
  }

  _sendArmyHome(army) {
    if (!this._armiesHas(army)) return false;
    if (army.battleId !== null && army.battleId !== undefined) {
      const b = this.getBattle(army.battleId);
      if (b) this._removeBattle(b);
      army.battleId = null;
    }
    const civ = this.civs[army.civId];
    if (!civ || !civ.alive) {
      this._removeArmy(army);
      return false;
    }
    const home = this._armyHomeCity(army);
    if (!home) {
      this._removeArmy(army);
      return false;
    }
    army.x = clamp(army.x, 0.5, this.W - 0.5);
    army.y = clamp(army.y, 0.5, this.H - 0.5);
    army.state = 'returning';
    army.battleId = null;
    army.path = [{ x: army.x, y: army.y }, { x: home.x + 0.5, y: home.y + 0.5 }];
    army.pathIndex = 1;
    return true;
  }

  _beginSiege(army, city) {
    if (!city || !city.alive) return false;
    const defender = this.civs[city.ownerId];
    const attacker = this.civs[army.civId];
    if (!defender || !defender.alive || !attacker || !attacker.alive) return false;
    if (city.underSiege && city.underSiege.armyId !== army.id) return false;
    const battle = {
      id: this._nextBattleId++,
      armyId: army.id,
      attackerCivId: army.civId,
      defenderCivId: city.ownerId,
      cityId: city.id,
      x: city.x + 0.5,
      y: city.y + 0.5,
      progress: 0,
      years: 0,
      atkStart: army.strength,
      defStart: Math.round(this._cityDefensePower(city, defender)),
    };
    this.battles.push(battle);
    this._battleById.set(battle.id, battle);
    army.state = 'sieging';
    army.battleId = battle.id;
    army.x = battle.x;
    army.y = battle.y;
    army.pathIndex = army.path.length;
    city.underSiege = {
      attackerCivId: army.civId,
      armyId: army.id,
      leaderName: army.leaderName,
      progress: 0,
    };
    return true;
  }

  _cityDefensePower(city, defender) {
    const walls = this._cityBuildingMods(city.id).walls;
    let raw =
      TUNING.SIEGE_BASE_DEF +
      Math.sqrt(Math.max(0, city.pop)) * TUNING.SIEGE_POP_DEF +
      (defender ? defender.era : 0) * TUNING.SIEGE_ERA_DEF +
      ((defender ? defender.stability : 50) - 50) * TUNING.SIEGE_STAB_DEF;
    if (raw < 10) raw = 10;
    return raw * (1 + TUNING.SIEGE_WALL_DEF * walls);
  }

  _retargetOrReturn(army, avoidCityId = -1) {
    const loser = this.civs[army.targetCivId];
    const war = this._wars.get(army.warKey);
    if (!loser || !loser.alive || !war) {
      this._sendArmyHome(army);
      return false;
    }
    let best = null;
    let bestD = Infinity;
    for (const cid of loser.cityIds) {
      const c = this.cities[cid];
      if (!c || !c.alive || c.ownerId !== loser.id) continue;
      if (avoidCityId >= 0 && c.id === avoidCityId) continue;
      if (c.underSiege && c.underSiege.armyId !== army.id) continue;
      const d = (c.x + 0.5 - army.x) ** 2 + (c.y + 0.5 - army.y) ** 2;
      if (d < bestD || (d === bestD && best && c.id < best.id)) {
        bestD = d;
        best = c;
      }
    }
    if (!best) {
      this._sendArmyHome(army);
      return false;
    }
    // Drop any old battle before switching targets (defensive; callers normally removed it already).
    if (army.battleId !== null && army.battleId !== undefined) {
      const oldBattle = this.getBattle(army.battleId);
      if (oldBattle) this._removeBattle(oldBattle);
      army.battleId = null;
    }
    const tilePath = this._findArmyPath(army.x, army.y, best.x, best.y);
    if (!tilePath) {
      this._sendArmyHome(army);
      return false;
    }
    army.targetCityId = best.id;
    army.state = 'marching';
    army.battleId = null;
    army.path = [{ x: army.x, y: army.y }, ...tilePath.slice(1)];
    army.pathIndex = 1;
    return true;
  }

  _removeBattle(battle) {
    const idx = this.battles.indexOf(battle);
    if (idx < 0) return;
    this.battles.splice(idx, 1);
    this._battleById.delete(battle.id);
    const city = this.cities[battle.cityId];
    if (city && city.underSiege && city.underSiege.armyId === battle.armyId) city.underSiege = null;
    const army = this.getArmy(battle.armyId);
    if (army && army.battleId === battle.id) army.battleId = null;
  }

  _removeArmy(army) {
    const idx = this.armies.indexOf(army);
    if (idx < 0) return;
    if (army.battleId !== null && army.battleId !== undefined) {
      const b = this.getBattle(army.battleId);
      if (b) this._removeBattle(b);
    }
    this.armies.splice(idx, 1);
    this._armyById.delete(army.id);
  }

  _retreatFromBattle(army, battle, reason) {
    const attacker = this.civs[army.civId];
    const defender = this.civs[battle.defenderCivId];
    const city = this.cities[battle.cityId];
    const war = this._wars.get(army.warKey);
    this._removeBattle(battle);
    if (war && Number.isFinite(war.score)) {
      let sign = 0;
      if (war.a === attacker.id) sign = 1;
      else if (war.b === attacker.id) sign = -1;
      if (sign !== 0) {
        war.score = roundWarScore(
          clamp(
            war.score - sign * TUNING.SIEGE_RETREAT_LOSS,
            -TUNING.CONQUEST_SCORE * 1.5,
            TUNING.CONQUEST_SCORE * 1.5,
          ),
        );
      }
    }
    this._sendArmyHome(army);
    this.agentStats.campaignsLost += 1;
    if (!attacker || !defender || !city) return;
    const strengthOut = reason === 'strength';
    const title = `원정 실패 — 장군 ${army.leaderName}의 ${army.name}, ${city.name}에서 물러나다`;
    const text = strengthOut
      ? `${attacker.name}의 장군 ${josa(army.leaderName, '이', '가')} 이끄는 ${josa(army.name, '이', '가')} ${defender.name}의 ${city.name} 공략에 실패했다. 병력이 크게 줄어 본국으로 물러났다.`
      : `${attacker.name}의 장군 ${josa(army.leaderName, '이', '가')} 이끄는 ${josa(army.name, '이', '가')} ${defender.name}의 ${city.name} 앞에서 오래 버티지 못하고 물러났다. 성벽을 뚫지 못한 채 본국으로 향한다.`;
    this._emitEvent('war', {
      title,
      text,
      civId: attacker.id,
      cityId: city.id,
      x: city.x,
      y: city.y,
      importance: 2,
      involved: [attacker.id, defender.id],
    });
  }

  _battleRound(army) {
    const battle = this.getBattle(army.battleId);
    const attacker = this.civs[army.civId];
    if (!battle || !attacker || !attacker.alive) {
      this._sendArmyHome(army);
      return;
    }
    const city = this.cities[battle.cityId];
    const defender = this.civs[battle.defenderCivId];
    if (!city || !city.alive || city.ownerId !== battle.defenderCivId || !defender || !defender.alive) {
      this._removeBattle(battle);
      this._retargetOrReturn(army, city ? city.id : -1);
      return;
    }
    const def = this._cityDefensePower(city, defender);
    const atk = army.strength * (0.6 + 0.4 * army.morale);
    const loss = Math.max(2, def * this.rng.range(TUNING.SIEGE_ATK_LOSS_MIN, TUNING.SIEGE_ATK_LOSS_MAX));
    army.strength = Math.max(0, Math.round(army.strength - loss));
    const popDmg = this.rng.range(3, 6) + atk * 0.02;
    const floorPop = city.pop >= 30 ? 30 : 1;
    city.pop = Math.max(floorPop, city.pop - popDmg);
    const ratio = atk / (atk + def);
    battle.progress = Math.min(1, battle.progress + ratio * this.rng.range(TUNING.SIEGE_PROGRESS_MIN, TUNING.SIEGE_PROGRESS_MAX));
    battle.years += 1;
    army.morale = clamp(
      army.morale + (ratio - 0.5) * 0.12 + (this.rng.next() - 0.5) * 0.04,
      TUNING.ARMY_MORALE_MIN,
      1.0,
    );
    if (city.underSiege && city.underSiege.armyId === army.id) {
      city.underSiege.progress = Math.min(1, battle.progress);
    }
    this._recalcCiv(defender);
    this._recalcCityInfluence(city);

    const garrisonBroken = city.pop <= 12 || def <= 18;
    if (battle.progress >= 1 || garrisonBroken) {
      this._removeBattle(battle);
      const war = this._wars.get(army.warKey) || null;
      this._conquerCity(attacker, defender, city, war, army);
      this.agentStats.citiesStormed += 1;
      this.agentStats.campaignsWon += 1;
      // If the defender survived, the attacking army stays on the map and marches home.
      // If the defender collapsed, _retireCiv's cleanup already sent it home.
      if (this._armiesHas(army)) this._sendArmyHome(army);
      return;
    }
    const weakened = army.strength <= Math.max(12, army.initialStrength * 0.2) || army.strength <= 0;
    const stalled = battle.years >= TUNING.SIEGE_MAX_YEARS && battle.progress < 0.5;
    if (weakened || stalled) {
      this._retreatFromBattle(army, battle, weakened ? 'strength' : 'stalemate');
    }
  }

  _tickArmies() {
    if (this.armies.length === 0) return;
    for (const army of [...this.armies]) {
      if (!this._armiesHas(army)) continue;
      const civ = this.civs[army.civId];
      if (!civ || !civ.alive) {
        this._removeArmy(army);
        continue;
      }
      if (army.state === 'returning') {
        const home = this._armyHomeCity(army);
        if (!home) {
          this._removeArmy(army);
          continue;
        }
        // Keep the return path pointed at the current home city.
        const last = army.path[army.path.length - 1];
        if (!last || Math.abs(last.x - (home.x + 0.5)) > 0.01 || Math.abs(last.y - (home.y + 0.5)) > 0.01) {
          army.path = [{ x: army.x, y: army.y }, { x: home.x + 0.5, y: home.y + 0.5 }];
          army.pathIndex = 1;
        }
        if (this._armyAdvance(army, civ)) {
          const back = Math.floor(army.strength * TUNING.ARMY_RETURN_FRACTION);
          this._recalcCityCapacity(home, civ);
          if (back > 0) {
            const cap = home.capacity * 1.05;
            home.pop = home.pop + back <= cap ? home.pop + back : Math.max(home.pop, cap);
          }
          this._recalcCiv(civ);
          this._removeArmy(army);
        }
        continue;
      }

      // Active army: validate its war and target first.
      const war = this._wars.get(army.warKey);
      if (!war) {
        this._sendArmyHome(army);
        continue;
      }
      let targetCity = this.cities[army.targetCityId];
      const targetValid = targetCity && targetCity.alive && targetCity.ownerId === army.targetCivId;
      if (!targetValid) {
        if (!this._retargetOrReturn(army)) continue;
        targetCity = this.cities[army.targetCityId];
      }
      if (army.state === 'marching') {
        if (this._armyAdvance(army, civ)) {
          if (targetCity.underSiege && targetCity.underSiege.armyId !== army.id) {
            this._retargetOrReturn(army, targetCity.id);
            continue;
          }
          this._beginSiege(army, targetCity);
        }
      } else if (army.state === 'sieging') {
        if (!this.getBattle(army.battleId)) {
          if (!this._beginSiege(army, targetCity)) this._retargetOrReturn(army, targetCity.id);
        } else {
          this._battleRound(army);
        }
      }
    }
  }

  _cleanupAfterCivRemoved(deadId) {
    for (const army of [...this.armies]) {
      if (army.civId === deadId) this._removeArmy(army);
    }
    for (const b of [...this.battles]) {
      if (b.attackerCivId === deadId || b.defenderCivId === deadId) {
        const army = this.getArmy(b.armyId);
        this._removeBattle(b);
        if (army && this._armiesHas(army)) this._sendArmyHome(army);
      }
    }
    for (const army of [...this.armies]) {
      if (!this._armiesHas(army) || army.state === 'returning') continue;
      const war = this._wars.get(army.warKey);
      const target = this.cities[army.targetCityId];
      const targetOk = target && target.alive && target.ownerId === army.targetCivId && this.civs[army.targetCivId]?.alive;
      if (army.targetCivId === deadId || !war || !targetOk) this._sendArmyHome(army);
    }
  }

  /* ================================================================ */
  /* Living world: buildings, roads, cohorts (Phase 1)                */
  /* ================================================================ */

  _hash32(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  _bldFactor(b) {
    if (b.status === 'active') return 1;
    if (b.status === 'damaged') return 0.5;
    return 0;
  }

  _cityBuildingMods(cityId) {
    const city = this.cities[cityId];
    let mods = city && city._bldMods ? city._bldMods : this._cityModsCache.get(cityId);
    if (mods) return mods;
    mods = { housing: 0, aqueduct: 0, harbor: 0, market: 0, temple: 0, academy: 0, walls: 0, workshop: 0 };
    const list = this._cityBuildings.get(cityId);
    if (list) {
      for (let i = 0; i < list.length; i += 1) {
        const f = this._bldFactor(list[i]);
        if (f > 0 && mods[list[i].type] !== undefined) mods[list[i].type] += f;
      }
    }
    if (city) city._bldMods = mods;
    else this._cityModsCache.set(cityId, mods);
    return mods;
  }

  _invalidateCityMods(cityId) {
    this._cityModsCache.delete(cityId);
    const city = this.cities[cityId];
    if (city) city._bldMods = null;
  }

  _activeBuildingsOf(cityId) {
    const list = this._cityBuildings.get(cityId);
    if (!list) return [];
    const out = [];
    for (let i = 0; i < list.length; i += 1) if (list[i].status === 'active') out.push(list[i]);
    return out;
  }

  _buildingCap(civ, city) {
    return Math.min(8, 3 + Math.floor(civ.era / 2) + (city.isCapital ? 1 : 0));
  }

  /** If a building occupies tile `idx`, move it to another valid site near its own city. */
  _relocateBuildingFromTile(idx) {
    for (const b of [...this.buildings]) {
      if (b.ty * this.W + b.tx !== idx) continue;
      const city = this.cities[b.cityId];
      const civ = city && city.alive ? this.civs[city.ownerId] : null;
      if (!city || !city.alive || !civ) continue;
      this._buildingTileSet.delete(idx);
      const site = this._pickBuildingSite(city, civ, b.type);
      if (site) {
        b.tx = site.tx;
        b.ty = site.ty;
        b.x = site.x;
        b.y = site.y;
        this._buildingTileSet.add(site.ty * this.W + site.tx);
        // Any builder heading to the old site goes home; the project keeps its progress.
        for (const c of this.cohorts) {
          if (c.kind === 'builder' && c.targetBuildingId === b.id && c.state !== 'returning') {
            this._sendBuilderHome(c);
          }
        }
      } else {
        this._buildingTileSet.add(idx);
      }
    }
  }

  _addBuilding(b) {
    this.buildings.push(b);
    this._buildingById.set(b.id, b);
    let list = this._cityBuildings.get(b.cityId);
    if (!list) {
      list = [];
      this._cityBuildings.set(b.cityId, list);
    }
    list.push(b);
    this._buildingTileSet.add(b.ty * this.W + b.tx);
    this._invalidateCityMods(b.cityId);
  }

  _removeBuilding(b) {
    const idx = this.buildings.indexOf(b);
    if (idx < 0) return;
    this.buildings.splice(idx, 1);
    this._buildingById.delete(b.id);
    this._buildingTileSet.delete(b.ty * this.W + b.tx);
    this._invalidateCityMods(b.cityId);
    const list = this._cityBuildings.get(b.cityId);
    if (list) {
      const i = list.indexOf(b);
      if (i >= 0) list.splice(i, 1);
    }
  }

  /**
   * Deterministic unique building tile: own city territory first (land, avoiding water,
   * mountains, snow and any city center), then adjacent unowned/own land, then a safe land
   * fallback near the city. Never returns a sea tile.
   */
  _pickBuildingSite(city, civ, typeKey) {
    const W = this.W;
    const H = this.H;
    const isHarbor = typeKey === 'harbor';
    const scan = (maxR, tier) => {
      let best = null;
      let bestScore = -Infinity;
      for (let dy = -maxR; dy <= maxR; dy += 1) {
        const ty = city.y + dy;
        if (ty < 0 || ty >= H) continue;
        for (let dx = -maxR; dx <= maxR; dx += 1) {
          const tx = city.x + dx;
          if (tx < 0 || tx >= W) continue;
          const idx = ty * W + tx;
          if (!this._land[idx]) continue; // never build on water
          const d = Math.hypot(dx, dy);
          if (d === 0) continue; // city center tile
          if (this._cityCenterTiles.has(idx)) continue;
          if (this._buildingTileSet.has(idx)) continue;
          const t = this._terrain[idx];
          const rough = t === TERRAIN.MOUNTAIN || t === TERRAIN.SNOW;
          if (tier < 2 && rough) continue;
          if (tier === 0) {
            if (this.cityTile[idx] !== city.id || this.tileOwner[idx] !== civ.id) continue;
          } else if (tier === 1) {
            if (this.tileOwner[idx] !== -1 && this.tileOwner[idx] !== civ.id) continue;
          }
          let sc = this._suit[idx] * 1.5 - Math.abs(d - 2.1) * 0.8;
          if (isHarbor && this._coast[idx]) sc += 0.9;
          if (this._isCoastalTile(tx, ty)) sc += 0.15;
          if (rough) sc -= 1.5;
          const h = (Math.imul(tx, 374761393) ^ Math.imul(ty, 668265263) ^ Math.imul(city.id + 17, 2246822519)) >>> 0;
          sc += ((h % 1000) / 1000) * 0.35;
          if (sc > bestScore) {
            bestScore = sc;
            best = { tx, ty, x: tx + 0.5, y: ty + 0.5 };
          }
        }
      }
      return best;
    };
    let site = scan(7, 0);
    if (!site) site = scan(8, 1);
    if (!site) site = scan(10, 2);
    if (!site) {
      // Absolute land-only fallback (still unique and never a city center or sea tile).
      let bestD = Infinity;
      for (let ty = 0; ty < H; ty += 1) {
        for (let tx = 0; tx < W; tx += 1) {
          const idx = ty * W + tx;
          if (!this._land[idx] || this._buildingTileSet.has(idx) || this._cityCenterTiles.has(idx)) continue;
          const dd = (tx - city.x) ** 2 + (ty - city.y) ** 2;
          if (dd < bestD) {
            bestD = dd;
            site = { tx, ty, x: tx + 0.5, y: ty + 0.5 };
          }
        }
      }
    }
    return site;
  }

  _ensureStarterBuildings(city, civ) {
    const list = this._cityBuildings.get(city.id) || [];
    const add = (typeKey) => {
      const def = BUILDING_BY_KEY[typeKey];
      if (!def) return null;
      const site = this._pickBuildingSite(city, civ, typeKey);
      if (!site) return null;
      const b = {
        id: this._nextBuildingId++,
        cityId: city.id,
        civId: civ.id,
        type: typeKey,
        name: def.name,
        x: site.x,
        y: site.y,
        tx: site.tx,
        ty: site.ty,
        status: 'active',
        progress: 1,
        yearsTotal: Math.max(1, Math.ceil(1 / TUNING.BUILDING_RATE)),
        builtYear: city.foundedYear,
        hp: 100,
        maxHp: 100,
        eraStyle: civ.era,
        _isRepair: false,
        _wasRuined: false,
      };
      this._addBuilding(b);
      return b;
    };
    if (!list.some((b) => b.type === 'housing')) add('housing');
    if (city.isCapital) {
      const second = civ.era === 0 ? 'temple' : 'market';
      if (!list.some((b) => b.type === second)) add(second);
    }
  }

  _damageBuilding(b, ruin = false) {
    if (!b) return false;
    if (b.status === 'ruined') return false;
    if (b.status === 'damaged') {
      if (!ruin) return false;
      b.status = 'ruined';
      b.hp = Math.min(b.hp, 15);
      this._invalidateCityMods(b.cityId);
      this.agentStats.buildingsDamaged += 1;
      const c1 = this.cities[b.cityId];
      if (c1 && c1.alive) this._recalcCityInfluence(c1);
      return true;
    }
    const wasProject = b.status === 'building';
    b.status = ruin ? 'ruined' : 'damaged';
    b.hp = ruin ? 15 : wasProject ? 25 : Math.max(30, Math.round((b.hp || 100) * 0.55));
    b.progress = 0;
    if (wasProject) {
      b._isRepair = false;
      b._wasRuined = false;
    }
    this._invalidateCityMods(b.cityId);
    this.agentStats.buildingsDamaged += 1;
    const city = this.cities[b.cityId];
    if (city && city.alive) this._recalcCityInfluence(city);
    this._sendBuildersHomeForBuilding(b.id);
    return true;
  }

  _addRoad(road) {
    this.roads.push(road);
    this._roadById.set(road.id, road);
    this._roadDirty = true;
  }

  _removeCohort(c) {
    const idx = this.cohorts.indexOf(c);
    if (idx < 0) return;
    this.cohorts.splice(idx, 1);
    this._cohortById.delete(c.id);
  }

  _removeRoad(road) {
    const idx = this.roads.indexOf(road);
    if (idx < 0) return;
    this.roads.splice(idx, 1);
    this._roadById.delete(road.id);
    this._roadDirty = true;
    // A road that disappears (border change / dead city) cleans up its builders & merchants.
    for (const c of [...this.cohorts]) {
      if (c.kind === 'builder' && c.targetRoadId === road.id) this._removeCohort(c);
      else if (c.kind === 'merchant' && c.targetRoadId === road.id) this._removeCohort(c);
    }
  }

  _addCohort(c) {
    this.cohorts.push(c);
    this._cohortById.set(c.id, c);
  }

  _sendBuilderHome(c) {
    if (!c || c.state === 'returning') return;
    const home = this.cities[c.homeCityId];
    if (!home || !home.alive || home.ownerId !== c.civId) {
      this._removeCohort(c);
      return;
    }
    c.state = 'returning';
    c.yearsLeft = 0;
    c.path = [{ x: home.x + 0.5, y: home.y + 0.5 }];
  }

  _sendBuildersHomeForBuilding(buildingId) {
    for (const c of this.cohorts) {
      if (c.kind === 'builder' && c.targetBuildingId === buildingId && c.state !== 'returning') {
        this._sendBuilderHome(c);
      }
    }
  }

  _sendBuildersHomeForRoad(roadId) {
    for (const c of this.cohorts) {
      if (c.kind === 'builder' && c.targetRoadId === roadId && c.state !== 'returning') {
        this._sendBuilderHome(c);
      }
    }
  }

  _spawnBuilder(civ, city, opts) {
    if (!city || !city.alive || city.ownerId !== civ.id) return null;
    const cohort = {
      id: this._nextCohortId++,
      kind: 'builder',
      civId: civ.id,
      homeCityId: city.id,
      targetCityId: opts.targetCityId !== undefined ? opts.targetCityId : city.id,
      targetBuildingId: opts.targetBuildingId !== undefined ? opts.targetBuildingId : null,
      targetRoadId: opts.targetRoadId !== undefined ? opts.targetRoadId : null,
      leaderName: null,
      label: '인부',
      cargo: '자재',
      count: this.rng.int(20, 80),
      figures: this.rng.int(2, 4),
      x: city.x + 0.5,
      y: city.y + 0.5,
      path: [{ x: opts.destX, y: opts.destY }],
      speed: TUNING.BUILDER_SPEED,
      state: 'travel',
      yearsLeft: 0,
      phase: this.rng.next(),
      missionDone: false,
    };
    this._addCohort(cohort);
    return cohort;
  }

  _hasWorkingBuilder(buildingId, roadId) {
    for (let i = 0; i < this.cohorts.length; i += 1) {
      const c = this.cohorts[i];
      if (c.kind !== 'builder' || c.state !== 'working') continue;
      if (buildingId !== null && c.targetBuildingId === buildingId) return true;
      if (roadId !== null && c.targetRoadId === roadId) return true;
    }
    return false;
  }

  _constructionSpeed(civ, city, kind, buildingId, roadId) {
    const base = kind === 'building' ? TUNING.BUILDING_RATE : TUNING.ROAD_RATE;
    let mult = 1;
    if (kind === 'building' && city) {
      const mods = this._cityBuildingMods(city.id);
      mult += TUNING.BUILDING_WORKSHOP_BONUS * mods.workshop;
      if (this._roadConnected.has(city.id)) mult += TUNING.BUILDING_ROAD_BONUS;
    }
    if (civ._blessUntil > this.year) mult += TUNING.BUILDING_BLESS_BONUS;
    if (civ.goldenAgeUntil > this.year) mult += TUNING.BUILDING_GOLDEN_BONUS;
    if (civ.wars.length > 0) mult *= 1 - TUNING.BUILDING_WAR_PENALTY;
    if (this._hasWorkingBuilder(buildingId, roadId)) mult *= 1 + TUNING.BUILDER_WORK_BONUS;
    return base * mult;
  }

  _chooseBuildingType(civ, city, existingTypes) {
    const ratio = city.capacity > 0 ? city.pop / city.capacity : 0;
    const unrest = city.unrest || 0;
    const war = civ.wars.length > 0;
    const capId = civ.capitalCityId;
    let best = null;
    let bestScore = -Infinity;
    for (const def of BUILDING_TYPES) {
      if (def.minEra > civ.era) continue;
      if (def.coastalOnly && !city.coastal) continue;
      if (existingTypes.has(def.key)) continue;
      let score;
      switch (def.key) {
        case 'housing':
          score = 50 + (ratio > 0.7 ? 30 : 0) + (ratio > 0.9 ? 14 : 0);
          break;
        case 'market':
          score = 47 + city.tiles * 1.2 + (civ.goldenAgeUntil > this.year ? 5 : 0) - (war ? 4 : 0);
          break;
        case 'temple':
          score = 42 + unrest * 0.8 + (civ.stability < 55 ? 18 : 0) + civ.trait.spirituality * 10;
          break;
        case 'walls':
          score = 38 + (war ? 26 : 0) + (city.capturedYear !== null ? 15 : 0) + (city.isCapital ? 6 : 0);
          break;
        case 'aqueduct':
          score = 36 + (ratio > 0.85 ? 18 : 0) + (city.calUntil > this.year ? 22 : 0);
          break;
        case 'academy':
          score = 43 + civ.trait.ingenuity * 14 + (civ.goldenAgeUntil > this.year ? 5 : 0);
          break;
        case 'harbor':
          score = 45 + (city.isCapital ? 4 : 0) + (city.coastal ? 3 : 0);
          break;
        case 'workshop':
          score = 44 + city.tiles * 0.7 + civ.trait.ingenuity * 8;
          break;
        default:
          score = 30;
      }
      score += (this._hash32(`${city.id}:${def.key}:${this.year}:${civ.id}`) % 700) / 100; // deterministic 0..7 jitter
      if (score > bestScore) {
        bestScore = score;
        best = def;
      }
    }
    return best;
  }

  _startNextBuildingProject(civ, city) {
    const list = this._cityBuildings.get(city.id) || [];
    if (list.some((b) => b.status === 'building')) return null;
    // 1) Repair priority: damaged / ruined buildings first (lowest hp, then oldest id).
    let repair = null;
    for (const b of list) {
      if (b.status !== 'damaged' && b.status !== 'ruined') continue;
      if (
        !repair ||
        (b.status === 'ruined' && repair.status !== 'ruined') ||
        (b.status === repair.status && b.hp < repair.hp) ||
        (b.status === repair.status && b.hp === repair.hp && b.id < repair.id)
      ) {
        repair = b;
      }
    }
    if (repair) {
      repair._isRepair = true;
      repair._wasRuined = repair.status === 'ruined';
      repair.status = 'building';
      repair.progress = 0;
      repair.yearsTotal = Math.max(2, Math.ceil((repair._wasRuined ? 1 : 0.75) / TUNING.BUILDING_RATE));
      this._invalidateCityMods(city.id);
      this._recalcCityCapacity(city, civ);
      this._spawnBuilder(civ, city, {
        targetBuildingId: repair.id,
        destX: repair.x,
        destY: repair.y,
      });
      return repair;
    }
    // 2) New building if under the city's cap and an eligible type remains.
    if (list.length >= this._buildingCap(civ, city)) return null;
    const existing = new Set(list.map((b) => b.type));
    const def = this._chooseBuildingType(civ, city, existing);
    if (!def) return null;
    const site = this._pickBuildingSite(city, civ, def.key);
    if (!site) return null;
    const b = {
      id: this._nextBuildingId++,
      cityId: city.id,
      civId: civ.id,
      type: def.key,
      name: def.name,
      x: site.x,
      y: site.y,
      tx: site.tx,
      ty: site.ty,
      status: 'building',
      progress: 0,
      yearsTotal: Math.max(1, Math.ceil(1 / TUNING.BUILDING_RATE)),
      builtYear: null,
      hp: 0,
      maxHp: 100,
      eraStyle: civ.era,
      _isRepair: false,
      _wasRuined: false,
    };
    this._addBuilding(b);
    this._spawnBuilder(civ, city, {
      targetBuildingId: b.id,
      destX: b.x,
      destY: b.y,
    });
    return b;
  }

  _completeBuildingProject(civ, city, b) {
    const wasRepair = !!b._isRepair;
    const wasRuined = !!b._wasRuined;
    b.status = 'active';
    b.progress = 1;
    b.hp = b.maxHp || 100;
    if (b.builtYear === null || b.builtYear === undefined) b.builtYear = this.year;
    b.eraStyle = civ.era;
    b._isRepair = false;
    b._wasRuined = false;
    this._invalidateCityMods(city.id);
    if (wasRepair) this.agentStats.buildingsRepaired += 1;
    else this.agentStats.buildingsCompleted += 1;
    this._sendBuildersHomeForBuilding(b.id);
    this._recalcCityCapacity(city, civ);
    this._recalcCityInfluence(city);
    // Chronicle: first active building of a type for this civilization, or a rebuilt ruin.
    let activeSameType = 0;
    for (const ob of this.buildings) {
      if (ob.type === b.type && ob.civId === civ.id && ob.status === 'active') activeSameType += 1;
    }
    const phrase = BUILDING_DONE_PHRASES[b.type] || '';
    if (wasRuined) {
      this._emitEvent('city', {
        title: `${city.name}에 ${b.name} 재건`,
        text: `${civ.name}의 ${city.name}에서 ${josa(b.name, '이', '가')} 다시 모습을 드러냈다. ${phrase}`,
        civId: civ.id,
        cityId: city.id,
        x: city.x,
        y: city.y,
        importance: 1,
        involved: [civ.id],
      });
    } else if (!wasRepair && activeSameType === 1) {
      this._emitEvent('city', {
        title: `${city.name}에 ${b.name} 완공`,
        text: `${civ.name}의 ${city.name}에 ${josa(b.name, '이', '가')} 들어섰다. ${phrase}`,
        civId: civ.id,
        cityId: city.id,
        x: city.x,
        y: city.y,
        importance: 1,
        involved: [civ.id],
      });
    }
  }

  _findRoadCandidate(civ) {
    const cities = [];
    for (const cid of civ.cityIds) {
      const c = this.cities[cid];
      if (c && c.alive && c.ownerId === civ.id) cities.push(c);
    }
    if (cities.length < 2) return null;
    const degree = new Map();
    const existing = new Set();
    for (const c of cities) degree.set(c.id, 0);
    for (const r of this.roads) {
      if (degree.has(r.fromCityId)) degree.set(r.fromCityId, degree.get(r.fromCityId) + 1);
      if (degree.has(r.toCityId)) degree.set(r.toCityId, degree.get(r.toCityId) + 1);
      const a = Math.min(r.fromCityId, r.toCityId);
      const b = Math.max(r.fromCityId, r.toCityId);
      existing.add(a * 100000 + b);
    }
    let isolated = 0;
    for (const c of cities) if (degree.get(c.id) === 0) isolated += 1;
    if (isolated === 0) return null; // every city already touches a road: network is complete
    const capId = civ.capitalCityId;
    let bestTier0 = null;
    let bestTier1 = null;
    const W = this.W;
    for (let i = 0; i < cities.length; i += 1) {
      const a = cities[i];
      for (let j = i + 1; j < cities.length; j += 1) {
        const b = cities[j];
        const lo = Math.min(a.id, b.id);
        const hi = Math.max(a.id, b.id);
        if (existing.has(lo * 100000 + hi)) continue;
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (d > TUNING.ROAD_MAX_LENGTH + 1e-9 || d < 1e-6) continue;
        // Straight line samples at 25/50/75% must all be land (no sea-crossing roads).
        let sea = false;
        for (const t of [0.25, 0.5, 0.75]) {
          const sx = Math.floor(a.x + 0.5 + (b.x - a.x) * t);
          const sy = Math.floor(a.y + 0.5 + (b.y - a.y) * t);
          if (sx < 0 || sy < 0 || sx >= W || sy >= this.H || !this._land[sy * W + sx]) {
            sea = true;
            break;
          }
        }
        if (sea) continue;
        const netA = degree.get(a.id) > 0 || a.id === capId;
        const netB = degree.get(b.id) > 0 || b.id === capId;
        const degA = degree.get(a.id);
        const degB = degree.get(b.id);
        const cand = { a, b, dist: d };
        if ((netA && degB === 0) || (netB && degA === 0)) {
          if (
            !bestTier0 ||
            d < bestTier0.dist - 1e-9 ||
            (Math.abs(d - bestTier0.dist) <= 1e-9 && (a.id + b.id) < (bestTier0.a.id + bestTier0.b.id))
          ) {
            bestTier0 = cand;
          }
        } else if (degA === 0 && degB === 0) {
          if (
            !bestTier1 ||
            d < bestTier1.dist - 1e-9 ||
            (Math.abs(d - bestTier1.dist) <= 1e-9 && (a.id + b.id) < (bestTier1.a.id + bestTier1.b.id))
          ) {
            bestTier1 = cand;
          }
        }
      }
    }
    return bestTier0 || bestTier1;
  }

  _startNextRoad(civ) {
    for (let i = 0; i < this.roads.length; i += 1) {
      const r = this.roads[i];
      if (r.status === 'building' && r.civId === civ.id) return null;
    }
    const sig = `${civ.cityCount}:${this.roads.length}`;
    if (this._roadSaturated.get(civ.id) === sig) return null;
    const cand = this._findRoadCandidate(civ);
    if (!cand) {
      // Signature invalidates when city count or road array length changes (build/remove/transfer).
      this._roadSaturated.set(civ.id, sig);
      return null;
    }
    this._roadSaturated.delete(civ.id);
    const a = cand.a;
    const b = cand.b;
    const road = {
      id: this._nextRoadId++,
      civId: civ.id,
      fromCityId: a.id,
      toCityId: b.id,
      ax: a.x + 0.5,
      ay: a.y + 0.5,
      bx: b.x + 0.5,
      by: b.y + 0.5,
      length: cand.dist,
      status: 'building',
      progress: 0,
      yearsTotal: Math.max(1, Math.ceil(1 / TUNING.ROAD_RATE)),
      builtYear: null,
    };
    this._addRoad(road);
    this._spawnBuilder(civ, a, {
      targetCityId: b.id,
      targetRoadId: road.id,
      destX: (road.ax + road.bx) / 2,
      destY: (road.ay + road.by) / 2,
    });
    return road;
  }

  _advanceBuildingProject(civ, city, b) {
    const speed = this._constructionSpeed(civ, city, 'building', b.id, null);
    b.progress = clamp(b.progress + speed, 0, 1);
    if (b.progress >= 1 - 1e-9) this._completeBuildingProject(civ, city, b);
  }

  _advanceRoad(civ, road, fromCity) {
    const speed = this._constructionSpeed(civ, fromCity, 'road', null, road.id);
    road.progress = clamp(road.progress + speed, 0, 1);
    if (road.progress >= 1 - 1e-9) {
      road.progress = 1;
      road.status = 'active';
      road.builtYear = this.year;
      this.agentStats.roadsCompleted += 1;
      this._roadDirty = true;
      this._sendBuildersHomeForRoad(road.id);
      const a = this.cities[road.fromCityId];
      const b = this.cities[road.toCityId];
      if (a && b) {
        this._emitEvent('city', {
          title: `${josa(a.name, '과', '와')} ${josa(b.name, '을', '를')} 잇는 도로 개통`,
          text: `${civ.name}의 인부들이 ${josa(a.name, '과', '와')} ${josa(b.name, '을', '를')} 잇는 길을 냈다. ${a.name}에서 ${b.name}까지 수레와 군단이 오갈 길이 열렸다.`,
          civId: civ.id,
          cityId: a.id,
          x: (a.x + b.x) / 2,
          y: (a.y + b.y) / 2,
          importance: 1,
          involved: [civ.id],
        });
      }
    }
  }

  _tickConstruction() {
    this._syncWorldOwnership();
    this._refreshRoadNetworks();
    const alive = this.getActiveCivs();
    for (const civ of alive) {
      if (!civ.alive) continue;
      // Buildings & repairs: at most one active project per city.
      for (let ci = 0; ci < civ.cityIds.length; ci += 1) {
        const cid = civ.cityIds[ci];
        const city = this.cities[cid];
        if (!city || !city.alive || city.ownerId !== civ.id) continue;
        let project = null;
        const list = this._cityBuildings.get(city.id);
        if (list) {
          for (const b of list) {
            if (b.status === 'building') {
              project = b;
              break;
            }
          }
        }
        if (!project) project = this._startNextBuildingProject(civ, city);
        if (project && project.status === 'building') this._advanceBuildingProject(civ, city, project);
      }
      // Roads: at most one building road per civ per year.
      let road = null;
      for (const r of this.roads) {
        if (r.status === 'building' && r.civId === civ.id) {
          road = r;
          break;
        }
      }
      if (!road) road = this._startNextRoad(civ);
      if (road && road.status === 'building') {
        this._advanceRoad(civ, road, this.cities[road.fromCityId]);
      }
    }
    this._roadDirty = true;
  }

  /* ---- Road networks & cohort movement ---- */

  _refreshRoadNetworks() {
    if (!this._roadDirty) return;
    this._roadDirty = false;
    const connected = new Set();
    const adj = new Map();
    for (const r of this.roads) {
      if (r.status !== 'active') continue;
      const a = this.cities[r.fromCityId];
      const b = this.cities[r.toCityId];
      if (!a || !b || !a.alive || !b.alive || a.ownerId !== b.ownerId || a.ownerId !== r.civId) continue;
      connected.add(a.id);
      connected.add(b.id);
      let la = adj.get(a.id);
      if (!la) { la = []; adj.set(a.id, la); }
      la.push({ other: b.id, civId: r.civId });
      let lb = adj.get(b.id);
      if (!lb) { lb = []; adj.set(b.id, lb); }
      lb.push({ other: a.id, civId: r.civId });
    }
    this._roadConnected = connected;
    const capMap = new Map();
    for (const civ of this.civs) {
      if (!civ.alive) continue;
      const set = new Set();
      const cap = this.cities[civ.capitalCityId];
      if (cap && cap.alive && cap.ownerId === civ.id) {
        const queue = [cap.id];
        set.add(cap.id);
        let qi = 0;
        while (qi < queue.length) {
          const cur = queue[qi];
          qi += 1;
          const links = adj.get(cur);
          if (!links) continue;
          for (const l of links) {
            if (l.civId !== civ.id || set.has(l.other)) continue;
            const oc = this.cities[l.other];
            if (!oc || !oc.alive || oc.ownerId !== civ.id) continue;
            set.add(l.other);
            queue.push(l.other);
          }
        }
      }
      capMap.set(civ.id, set);
    }
    this._capitalConnected = capMap;
  }

  _syncBuildingOwners() {
    let changed = false;
    for (const b of [...this.buildings]) {
      const city = this.cities[b.cityId];
      if (!city || !city.alive) {
        this._removeBuilding(b);
        changed = true;
        continue;
      }
      if (b.civId !== city.ownerId) {
        b.civId = city.ownerId;
        changed = true;
      }
    }
    return changed;
  }

  _syncRoads() {
    let changed = false;
    // L-19: after a border change (e.g. absorption) several building roads can end up owned by
    // the same civ. Keep at most one building road per civ; cancel later duplicates cleanly.
    const buildingRoadOwner = new Set();
    for (const road of [...this.roads]) {
      const from = this.cities[road.fromCityId];
      const to = this.cities[road.toCityId];
      let remove = false;
      if (!from || !to || !from.alive || !to.alive) remove = true;
      else {
        const owner = from.ownerId;
        const oc = this.civs[owner];
        if (owner !== to.ownerId || !oc || !oc.alive) remove = true;
        else if (road.civId !== owner) {
          road.civId = owner;
          this._roadDirty = true;
          changed = true;
        }
        if (!remove && road.status === 'building') {
          if (buildingRoadOwner.has(owner)) {
            remove = true;
          } else {
            buildingRoadOwner.add(owner);
          }
        }
      }
      if (remove) {
        this._removeRoad(road);
        changed = true;
      }
    }
    return changed;
  }

  _roadConnects(road, cityA, cityB) {
    return (
      (road.fromCityId === cityA && road.toCityId === cityB) ||
      (road.fromCityId === cityB && road.toCityId === cityA)
    );
  }

  _syncCohorts() {
    for (const c of [...this.cohorts]) {
      if (!this._cohortById.has(c.id)) continue;
      const civ = this.civs[c.civId];
      if (!civ || !civ.alive) {
        this._removeCohort(c);
        continue;
      }
      if (c.kind === 'builder') {
        const home = this.cities[c.homeCityId];
        if (!home || !home.alive || home.ownerId !== c.civId) {
          this._removeCohort(c);
          continue;
        }
        if (c.targetBuildingId !== null && c.targetBuildingId !== undefined) {
          const b = this.getBuilding(c.targetBuildingId);
          if (!b || b.civId !== c.civId) {
            this._removeCohort(c);
          } else if (b.status !== 'building' && c.state !== 'returning') {
            this._sendBuilderHome(c);
          }
        } else if (c.targetRoadId !== null && c.targetRoadId !== undefined) {
          const r = this.getRoad(c.targetRoadId);
          if (!r || r.civId !== c.civId) {
            this._removeCohort(c);
          } else if (r.status !== 'building' && c.state !== 'returning') {
            this._sendBuilderHome(c);
          }
        } else {
          this._removeCohort(c);
        }
      } else if (c.kind === 'merchant') {
        const home = this.cities[c.homeCityId];
        const target = this.cities[c.targetCityId];
        const road = this.getRoad(c.targetRoadId);
        if (
          !home || !target || !home.alive || !target.alive ||
          home.ownerId !== c.civId || target.ownerId !== c.civId ||
          !road || road.status !== 'active' || road.civId !== c.civId ||
          !this._roadConnects(road, c.homeCityId, c.targetCityId)
        ) {
          this._removeCohort(c);
        }
      } else if (c.kind === 'rebel') {
        const target = this.cities[c.targetCityId];
        if (!target || !target.alive || target.ownerId !== c.civId) {
          this._removeCohort(c);
          if (civ.alive) civ.stability = clamp(civ.stability - TUNING.REBEL_DISSOLVE_STAB, 0, 100);
        }
      } else {
        this._removeCohort(c);
      }
    }
  }

  _syncWorldOwnership() {
    this._syncBuildingOwners();
    this._syncRoads();
    this._syncCohorts();
    this._reconcileBattles();
    this._reconcileArmyTargets();
  }

  /** End sieges whose city changed owner; re-aim or return the affected armies. */
  _reconcileBattles() {
    if (this.battles.length === 0) return;
    for (const b of [...this.battles]) {
      const city = this.cities[b.cityId];
      const valid = city && city.alive && city.ownerId === b.defenderCivId && this.civs[b.defenderCivId]?.alive;
      if (valid) continue;
      const army = this.getArmy(b.armyId);
      const oldCityId = b.cityId;
      this._removeBattle(b);
      if (!army || !this._armiesHas(army)) continue;
      army.state = 'marching';
      const war = this._wars.get(army.warKey);
      const targetCiv = this.civs[army.targetCivId];
      if (war && targetCiv && targetCiv.alive) {
        this._retargetOrReturn(army, oldCityId);
      } else {
        this._sendArmyHome(army);
      }
    }
  }

  /** Re-aim marching armies whose target city no longer belongs to the original enemy. */
  _reconcileArmyTargets() {
    if (this.armies.length === 0) return;
    for (const army of [...this.armies]) {
      if (!this._armiesHas(army) || army.state === 'returning') continue;
      const target = this.cities[army.targetCityId];
      if (target && target.alive && target.ownerId === army.targetCivId) continue;
      if (army.state === 'sieging') {
        // Any surviving siege should already be handled by _reconcileBattles.
        this._sendArmyHome(army);
        continue;
      }
      const war = this._wars.get(army.warKey);
      const targetCiv = this.civs[army.targetCivId];
      if (war && targetCiv && targetCiv.alive) {
        this._retargetOrReturn(army, target ? target.id : -1);
      } else {
        this._sendArmyHome(army);
      }
    }
  }

  _moveCohort(c, stepSpeed) {
    let budget = stepSpeed;
    let moved = 0;
    while (budget > 1e-9 && c.path.length > 0) {
      const wp = c.path[0];
      const dx = wp.x - c.x;
      const dy = wp.y - c.y;
      const dist = Math.hypot(dx, dy);
      if (dist <= 1e-7) {
        c.x = wp.x;
        c.y = wp.y;
        c.path.shift();
        continue;
      }
      if (dist <= budget) {
        c.x = wp.x;
        c.y = wp.y;
        budget -= dist;
        moved += dist;
        c.path.shift();
      } else {
        c.x += (dx / dist) * budget;
        c.y += (dy / dist) * budget;
        moved += budget;
        budget = 0;
      }
    }
    if (moved > 0) c.phase = (c.phase + moved * 0.18) % 1;
    return c.path.length === 0;
  }

  _builderTargetValid(c) {
    if (c.targetBuildingId !== null && c.targetBuildingId !== undefined) {
      const b = this.getBuilding(c.targetBuildingId);
      return !!b && b.civId === c.civId && b.status === 'building';
    }
    if (c.targetRoadId !== null && c.targetRoadId !== undefined) {
      const r = this.getRoad(c.targetRoadId);
      return !!r && r.civId === c.civId && r.status === 'building';
    }
    return false;
  }

  _completeMerchantTrip(c) {
    const civ = this.civs[c.civId];
    const dest = this.cities[c.targetCityId];
    const road = this.getRoad(c.targetRoadId);
    if (
      !civ || !civ.alive || !dest || !dest.alive || dest.ownerId !== civ.id ||
      !road || road.status !== 'active' || road.civId !== civ.id
    ) {
      this._removeCohort(c);
      return;
    }
    const trade = TUNING.MERCHANT_TRADE_MIN + this.rng.next() * (TUNING.MERCHANT_TRADE_MAX - TUNING.MERCHANT_TRADE_MIN);
    civ.trade = (civ.trade || 0) + trade;
    civ.tech += 0.10 + civ.era * 0.025 + this.rng.next() * 0.04;
    civ.culture += 0.04 + civ.era * 0.012 + this.rng.next() * 0.02;
    this._recalcCityCapacity(dest, civ);
    const gainPop = 0.8 + civ.era * 0.2;
    dest.pop = Math.min(dest.capacity * 1.05, dest.pop + gainPop);
    this.agentStats.caravanTrips += 1;
    c.trips = (c.trips || 0) + 1;
    this._checkEra(civ);
    this._recalcCiv(civ);
    // Turn around: home/target swap places and cargo rotates.
    const oldHome = c.homeCityId;
    c.homeCityId = c.targetCityId;
    c.targetCityId = oldHome;
    c._cargoIndex = ((c._cargoIndex || 0) + 1) % MERCHANT_CARGOS.length;
    c.cargo = MERCHANT_CARGOS[c._cargoIndex];
    const next = this.cities[c.targetCityId];
    c.path = [{ x: next.x + 0.5, y: next.y + 0.5 }];
    c.state = 'travel';
    c.yearsLeft = 0;
    c.missionDone = false;
  }

  _cityHasActiveTradeBuilding(cityId) {
    const list = this._cityBuildings.get(cityId);
    if (!list) return false;
    for (const b of list) {
      if (b.status === 'active' && (b.type === 'market' || b.type === 'harbor')) return true;
    }
    return false;
  }

  _spawnMerchants() {
    const covered = new Set();
    let count = 0;
    for (const c of this.cohorts) {
      if (c.kind !== 'merchant') continue;
      count += 1;
      covered.add(c.homeCityId);
      covered.add(c.targetCityId);
    }
    if (count >= TUNING.MERCHANT_MAX) return;
    const adj = new Map();
    for (const r of this.roads) {
      if (r.status !== 'active') continue;
      const a = this.cities[r.fromCityId];
      const b = this.cities[r.toCityId];
      if (!a || !b || !a.alive || !b.alive || a.ownerId !== b.ownerId || a.ownerId !== r.civId) continue;
      let la = adj.get(a.id);
      if (!la) { la = []; adj.set(a.id, la); }
      la.push({ other: b.id, road: r });
      let lb = adj.get(b.id);
      if (!lb) { lb = []; adj.set(b.id, lb); }
      lb.push({ other: a.id, road: r });
    }
    if (adj.size === 0) return;
    for (const civ of this.getActiveCivs()) {
      if (count >= TUNING.MERCHANT_MAX) return;
      for (const cid of civ.cityIds.slice()) {
        if (count >= TUNING.MERCHANT_MAX) return;
        const city = this.cities[cid];
        if (!city || !city.alive || city.ownerId !== civ.id) continue;
        if (covered.has(city.id)) continue;
        if (!this._cityHasActiveTradeBuilding(city.id)) continue;
        const links = adj.get(city.id);
        if (!links || links.length === 0) continue;
        const options = [];
        for (const l of links) {
          if (covered.has(l.other)) continue;
          const oc = this.cities[l.other];
          if (!oc || !oc.alive || oc.ownerId !== civ.id) continue;
          options.push(l);
        }
        if (options.length === 0) continue;
        if (this.rng.next() >= TUNING.MERCHANT_SPAWN_CHANCE) continue;
        const pick = this.rng.pick(options);
        const other = this.cities[pick.other];
        const cargoIdx = this.rng.int(0, MERCHANT_CARGOS.length - 1);
        const cohort = {
          id: this._nextCohortId++,
          kind: 'merchant',
          civId: civ.id,
          homeCityId: city.id,
          targetCityId: other.id,
          targetBuildingId: null,
          targetRoadId: pick.road.id,
          leaderName: null,
          label: '상인 대상',
          cargo: MERCHANT_CARGOS[cargoIdx],
          count: this.rng.int(8, 18),
          figures: this.rng.int(2, 3),
          x: city.x + 0.5,
          y: city.y + 0.5,
          path: [{ x: other.x + 0.5, y: other.y + 0.5 }],
          speed: TUNING.MERCHANT_SPEED,
          state: 'travel',
          yearsLeft: 0,
          phase: this.rng.next(),
          missionDone: false,
          trips: 0,
          _cargoIndex: cargoIdx,
        };
        this._addCohort(cohort);
        covered.add(city.id);
        covered.add(other.id);
        count += 1;
      }
    }
  }

  _tickCohorts() {
    this._syncCohorts();
    const list = [...this.cohorts];
    for (const c of list) {
      if (!this._cohortById.has(c.id)) continue;
      if (c.kind === 'builder') {
        if (c.state === 'travel') {
          const arrived = this._moveCohort(c, c.speed);
          if (arrived) {
            if (this._builderTargetValid(c)) {
              c.state = 'working';
              c.path = [];
            } else {
              this._sendBuilderHome(c);
            }
          }
        } else if (c.state === 'working') {
          if (!this._builderTargetValid(c)) {
            this._sendBuilderHome(c);
          } else {
            let proj = null;
            if (c.targetBuildingId !== null && c.targetBuildingId !== undefined) proj = this.getBuilding(c.targetBuildingId);
            else if (c.targetRoadId !== null && c.targetRoadId !== undefined) proj = this.getRoad(c.targetRoadId);
            if (proj) {
              const speed = c.targetBuildingId !== null && c.targetBuildingId !== undefined ? TUNING.BUILDING_RATE : TUNING.ROAD_RATE;
              c.yearsLeft = Math.max(0, Math.ceil((1 - proj.progress) / Math.max(0.05, speed)));
            }
          }
        } else if (c.state === 'returning') {
          if (this._moveCohort(c, c.speed)) this._removeCohort(c);
        }
      } else if (c.kind === 'merchant') {
        if (this._moveCohort(c, c.speed)) this._completeMerchantTrip(c);
      } else if (c.kind === 'rebel') {
        if (c.state === 'travel') {
          if (this._moveCohort(c, c.speed)) {
            c.state = 'working';
            c.path = [];
          }
        }
      }
    }
    this._spawnMerchants();
  }

  /* ================================================================ */
  /* City unrest & rebel uprisings (Phase 3)                          */
  /* ================================================================ */

  _tickUnrest(civ) {
    if (!civ.alive) return;
    this._refreshRoadNetworks();
    const capCity = this.cities[civ.capitalCityId];
    const connectedToCap = this._capitalConnected.get(civ.id);
    let warFatigue = 0;
    for (let i = 0; i < civ.wars.length; i += 1) {
      const w = this._wars.get(this._pkey(civ.id, civ.wars[i]));
      const wy = w ? Math.max(0, this.year - w.startYear) : 0;
      warFatigue += TUNING.UNREST_WAR_BASE + Math.min(TUNING.UNREST_WAR_RATE_CAP, wy * TUNING.UNREST_WAR_RATE);
    }
    if (warFatigue > TUNING.UNREST_WAR_CAP) warFatigue = TUNING.UNREST_WAR_CAP;
    const overRatio = civ.land / Math.max(1, this._adminCapacity(civ));
    const overPenalty =
      overRatio > 1
        ? Math.min(TUNING.UNREST_OVEREXTEND_CAP, (overRatio - 1) * TUNING.UNREST_OVEREXTEND)
        : 0;
    const golden = civ.goldenAgeUntil > this.year;
    const blessed = civ._blessUntil > this.year;
    const lowStab =
      civ.stability < TUNING.UNREST_LOW_STAB
        ? (TUNING.UNREST_LOW_STAB - civ.stability) * TUNING.UNREST_LOW_STAB_MULT
        : 0;
    const crisisPressure = civ.inCrisis ? TUNING.UNREST_CRISIS : 0;
    const highStab =
      civ.stability > TUNING.UNREST_HIGH_STAB
        ? -Math.min(TUNING.UNREST_HIGH_STAB_RELIEF, (civ.stability - TUNING.UNREST_HIGH_STAB) * 0.2)
        : 0;
    const labels = UNREST_SCRATCH_LABELS;
    const vals = UNREST_SCRATCH_VALS;
    let total = 0;
    let count = 0;
    const add = (label, val) => {
      if (val > 0.05 || val < -0.05) {
        labels[count] = label;
        vals[count] = val;
        count += 1;
        total += val;
      }
    };

    for (let ci = 0; ci < civ.cityIds.length; ci += 1) {
      const city = this.cities[civ.cityIds[ci]];
      if (!city || !city.alive || city.ownerId !== civ.id) continue;
      count = 0;
      total = 0;
      add('기본 불만', TUNING.UNREST_BASE);
      const mods = this._cityBuildingMods(city.id);
      let exclaveIdx = -1;
      if (city.isExclave) {
        const harbor = mods.harbor >= 1;
        const label = harbor ? '월경지(항구) — 통제 어려움' : '월경지 — 통제 어려움';
        const val = harbor ? TUNING.UNREST_EXCLAVE_HARBOR : TUNING.UNREST_EXCLAVE;
        exclaveIdx = count;
        add(label, val);
      }
      if (lowStab > 0) add('낮은 안정', lowStab);
      if (crisisPressure > 0) add('국가 위기의 혼란', crisisPressure);
      if (warFatigue >= 1) add('전쟁 피로', warFatigue);
      if (!city.isCapital && capCity) {
        const dist = Math.hypot(city.x - capCity.x, city.y - capCity.y);
        const connected = connectedToCap ? connectedToCap.has(city.id) : false;
        if (!connected && dist > 4) {
          const disc = 5 + dist * 0.35;
          add('수도와 단절', disc > TUNING.UNREST_DISCONNECT ? TUNING.UNREST_DISCONNECT : disc);
        }
        const far = Math.min(8, Math.max(0, dist - 5) * 0.4);
        if (far >= 1) add('수도에서 멂', far);
      }
      if (
        city.capturedYear !== null && city.capturedYear !== undefined &&
        city.lastOwnerId !== city.ownerId
      ) {
        const age = this.year - city.capturedYear;
        const val = TUNING.UNREST_CAPTURED * (1 - (age > 0 ? age : 0) / TUNING.UNREST_CAPTURED_DECAY);
        if (val >= 0.5) add('정복지의 불만', val);
      }
      if (overPenalty >= 0.5) add('과팽창', overPenalty);
      const ratio = city.capacity > 0 ? city.pop / city.capacity : 0;
      if (ratio > 0.95) {
        const crowd = (ratio - 0.95) * TUNING.UNREST_OVER_CROWD;
        add('인구 과밀', crowd > TUNING.UNREST_OVER_CROWD_CAP ? TUNING.UNREST_OVER_CROWD_CAP : crowd);
      }
      if (city.calUntil > this.year) add('재앙의 상흔', TUNING.UNREST_CALAMITY);
      if (city.underSiege) add('포위 공격', TUNING.UNREST_SIEGE);
      if (mods.temple > 0) add('사원의 위안', -TUNING.UNREST_TEMPLE * mods.temple);
      if (mods.market > 0) add('시장의 활기', -TUNING.UNREST_MARKET * mods.market);
      if (mods.academy > 0) add('학당의 가르침', -TUNING.UNREST_ACADEMY * mods.academy);
      if (golden) add('황금기의 활기', -TUNING.UNREST_GOLDEN);
      if (blessed) add('축복의 평온', -TUNING.UNREST_BLESS);
      if (highStab < 0) add('높은 안정', highStab);
      if (city.isCapital) add('수도의 자긍심', -TUNING.UNREST_CAPITAL);
      city.unrest = Math.round(clamp(total, 0, 100));
      const n = count;
      let mask = 0;
      const reasons = [];
      // Exclave difficulty is always surfaced first; remaining slots keep the top absolute causes.
      if (exclaveIdx >= 0) {
        const v = Math.round(vals[exclaveIdx]);
        mask |= 1 << exclaveIdx;
        if (v > 0) reasons.push(`${labels[exclaveIdx]} +${v}`);
      }
      for (let k = 0; k < 10 && reasons.length < 4 && k < n; k += 1) {
        let best = -1;
        let bestAbs = -1;
        for (let i = 0; i < n; i += 1) {
          if ((mask & (1 << i)) !== 0) continue;
          const a = vals[i] < 0 ? -vals[i] : vals[i];
          if (a > bestAbs) {
            bestAbs = a;
            best = i;
          }
        }
        if (best < 0) break;
        mask |= 1 << best;
        const v = Math.round(vals[best]);
        if (v === 0) continue;
        reasons.push(`${labels[best]} ${v > 0 ? '+' : '-'}${v > 0 ? v : -v}`);
      }
      if (reasons.length === 0) reasons.push('기본 불만 +8');
      city.unrestReasons = reasons;
    }
  }

  _dissolveRebel(c, applyPenalty = true) {
    const civ = this.civs[c.civId];
    this._removeCohort(c);
    if (applyPenalty && civ && civ.alive) {
      civ.stability = clamp(civ.stability - TUNING.REBEL_DISSOLVE_STAB, 0, 100);
      this._recalcAllCityInfluences(civ);
    }
  }

  _findRebelSpawnPoint(city, civ) {
    const W = this.W;
    const H = this.H;
    const cx = city.x + 0.5;
    const cy = city.y + 0.5;
    let fallback = null;
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const radius =
        TUNING.REBEL_SPAWN_RADIUS_MIN +
        this.rng.next() * (TUNING.REBEL_SPAWN_RADIUS_MAX - TUNING.REBEL_SPAWN_RADIUS_MIN);
      const angle = this.rng.next() * Math.PI * 2;
      const x = cx + Math.cos(angle) * radius;
      const y = cy + Math.sin(angle) * radius;
      const tx = Math.floor(x);
      const ty = Math.floor(y);
      if (tx < 0 || ty < 0 || tx >= W || ty >= H) continue;
      const idx = ty * W + tx;
      if (!this._land[idx]) continue;
      const owner = this.tileOwner[idx];
      if (owner === civ.id) return { x, y };
      if (!fallback && (owner === -1 || attempt >= 32)) fallback = { x, y };
    }
    if (fallback) return fallback;
    // Deterministic land-only fallback near the city (prefer same owner, radius 2..4).
    let best = null;
    let bestScore = -Infinity;
    for (let dy = -5; dy <= 5; dy += 1) {
      const ty = city.y + dy;
      if (ty < 0 || ty >= H) continue;
      for (let dx = -5; dx <= 5; dx += 1) {
        const tx = city.x + dx;
        if (tx < 0 || tx >= W) continue;
        const idx = ty * W + tx;
        if (!this._land[idx]) continue;
        const d = Math.hypot(tx - city.x, ty - city.y);
        if (d < 1.5 || d > 4.8) continue;
        let sc = -Math.abs(d - 3);
        if (this.tileOwner[idx] === civ.id) sc += 2;
        if (sc > bestScore) {
          bestScore = sc;
          best = { x: tx + 0.5, y: ty + 0.5 };
        }
      }
    }
    if (best) return best;
    for (let i = 0; i < this.N; i += 1) {
      if (this._land[i]) return { x: (i % W) + 0.5, y: ((i / W) | 0) + 0.5 };
    }
    return { x: cx, y: cy };
  }

  _spawnRebel(civ, city) {
    const leaderName = this._pickLeaderName();
    const pt = this._findRebelSpawnPoint(city, civ);
    const cohort = {
      id: this._nextCohortId++,
      kind: 'rebel',
      civId: civ.id,
      homeCityId: city.id,
      targetCityId: city.id,
      targetBuildingId: null,
      targetRoadId: null,
      leaderName,
      label: '반란 민병대',
      cargo: '민병대',
      count: this.rng.int(TUNING.REBEL_COUNT_MIN, TUNING.REBEL_COUNT_MAX),
      figures: this.rng.int(4, 6),
      x: pt.x,
      y: pt.y,
      path: [{ x: city.x + 0.5, y: city.y + 0.5 }],
      speed: TUNING.REBEL_SPEED_MIN + this.rng.next() * TUNING.REBEL_SPEED_RANGE,
      state: 'travel',
      yearsLeft: 0,
      phase: this.rng.next(),
      missionDone: false,
    };
    this._addCohort(cohort);
    return cohort;
  }

  _tryRebelRevolt(c) {
    const parent = this.civs[c.civId];
    const target = this.cities[c.targetCityId];
    if (!parent || !parent.alive || !target || !target.alive || target.ownerId !== parent.id) {
      this._dissolveRebel(c, true);
      return false;
    }
    const activeCount = this.getActiveCivs().length;
    const lastCityRevolt = parent.cityCount === 1;
    if (!lastCityRevolt) {
      if (parent.cityCount < 2 || activeCount >= MAX_ACTIVE_CIVS) {
        this._dissolveRebel(c, true);
        return false;
      }
    } else if (!parent.inCrisis && target.unrest < TUNING.UNREST_THRESHOLD) {
      // One-city polity: citizen revolution requires deep crisis/extreme unrest, and swaps the
      // regime in place (active count -1 +1), so it stays legal even at MAX_ACTIVE_CIVS.
      this._dissolveRebel(c, true);
      return false;
    }
    const leaderName = c.leaderName;
    // Remove the arriving cohort first so the ownership sync inside _createSuccessorCiv
    // cannot misread its lost target as a failed uprising and apply the dissolve penalty.
    this._removeCohort(c);
    if (lastCityRevolt) return this._citizenRevolution(parent, target, leaderName);
    const wasCapital = target.isCapital || parent.capitalCityId === target.id;
    // Gradual breakup: exactly one city leaves per uprising (no multi-city near-city grouping).
    const nc = this._createSuccessorCiv(parent, [target], {
      legacy: false,
      techRatio: [TUNING.REBEL_TECH_MIN, TUNING.REBEL_TECH_MAX],
      cultureRatio: [TUNING.REBEL_CULTURE_MIN, TUNING.REBEL_CULTURE_MAX],
      stabilityMin: TUNING.REBEL_STAB_MIN,
      stabilityMax: TUNING.REBEL_STAB_MAX,
      popFactor: [TUNING.REBEL_POP_MIN, TUNING.REBEL_POP_MAX],
      graceYears: [TUNING.REBEL_GRACE_MIN, TUNING.REBEL_GRACE_MAX],
      collapseGraceYears: [TUNING.COLLAPSE_GRACE_MIN, TUNING.COLLAPSE_GRACE_MAX],
      founderLeader: leaderName,
    });
    nc.founderLeader = leaderName;
    target.unrest = Math.round(TUNING.REBEL_UNREST_AFTER);
    target.unrestReasons = ['새 나라의 출범'];
    target.capturedYear = null;
    // Relief instead of punishment: losing the unruly city eases over-extension/exclave burden,
    // nudges the rump state's stability slightly up, and cools remaining cities a little.
    parent.stability = clamp(parent.stability + TUNING.REBEL_RELIEF_STAB, 0, 100);
    // Post-breakaway reconstruction: the rump state is no longer frozen in old decline.
    parent._renewedYear = Math.max(parent._renewedYear, this.year - TUNING.REBEL_RENEWAL_RELIEF);
    for (const cid of parent.cityIds) {
      const rc = this.cities[cid];
      if (!rc || !rc.alive || rc.ownerId !== parent.id) continue;
      if (rc.unrest > 0) rc.unrest = Math.max(0, rc.unrest - TUNING.REBEL_RELIEF_UNREST);
    }
    this._ensureCapital(parent);
    const key = this._pkey(parent.id, nc.id);
    this._truce.set(
      key,
      this.year + TUNING.REBEL_TRUCE_MIN + this.rng.int(0, TUNING.REBEL_TRUCE_RANGE),
    );
    this._setRelation(parent.id, nc.id, TUNING.REBEL_RELATION);
    this._recalcCiv(parent);
    this._recalcCiv(nc);
    this._recalcAllCityInfluences(parent);
    this.agentStats.rebellions += 1;
    const title = `봉기 — ${leaderName}의 시민군, ${target.name}에 새 나라 ${josa(nc.name, '을', '를')} 세우다`;
    const text = `${josa(leaderName, '이', '가')} 이끄는 시민군이 ${josa(target.name, '을', '를')} 점령하고 새 나라 ${josa(nc.name, '을', '를')} 세웠다. ${josa(parent.name, '은', '는')} 한 도시를 잃고 흔들렸다.`;
    this._emitEvent('independence', {
      title,
      text,
      civId: parent.id,
      cityId: target.id,
      x: target.x,
      y: target.y,
      importance: wasCapital ? 3 : 2,
      involved: [parent.id, nc.id],
    });
    this._contactDirty = true;
    this._roadDirty = true;
    return true;
  }

  /** Last-city citizen revolution: old regime falls, rebel leader's polity inherits city + land. */
  _citizenRevolution(parent, target, leaderName) {
    const oldCapX = parent.capitalX;
    const oldCapY = parent.capitalY;
    const oldName = parent.name;
    const oldColor = { ...parent.color };
    const oldColorName = parent.colorName;
    const nc = this._createSuccessorCiv(parent, [target], {
      legacy: true,
      color: { main: oldColor.main, bright: oldColor.bright, dark: oldColor.dark, name: oldColorName },
      techRatio: [TUNING.REBEL_TECH_MIN, TUNING.REBEL_TECH_MAX],
      cultureRatio: [TUNING.REBEL_CULTURE_MIN, TUNING.REBEL_CULTURE_MAX],
      stabilityMin: TUNING.REBEL_STAB_MIN,
      stabilityMax: TUNING.REBEL_STAB_MAX,
      popFactor: [TUNING.REBEL_POP_MIN, TUNING.REBEL_POP_MAX],
      graceYears: [TUNING.REBEL_GRACE_MIN, TUNING.REBEL_GRACE_MAX],
      collapseGraceYears: [TUNING.COLLAPSE_GRACE_MIN, TUNING.COLLAPSE_GRACE_MAX],
      founderLeader: leaderName,
    });
    nc.founderLeader = leaderName;
    target.unrest = Math.round(TUNING.REBEL_UNREST_AFTER);
    target.unrestReasons = ['새 정권의 출범'];
    target.capturedYear = null;
    // Exact lineage contract for a regime change in place.
    parent.successorIds = [nc.id];
    parent.heirIds = [nc.id];
    this._retireCiv(parent, '시민 혁명', oldCapX, oldCapY);
    parent.successorIds = [nc.id];
    parent.heirIds = [nc.id];
    this._recalcCiv(nc);
    this._recalcAllCityInfluences(nc);
    this.agentStats.revolutions += 1;
    const title = `멸망 — ${oldName}, 시민 혁명으로 스러지다`;
    const text = `${target.name}에서 봉기한 시민군이 옛 정권을 무너뜨렸다. 도시와 백성은 사라지지 않았고, ${josa(leaderName, '이', '가')} 이끄는 새 정권 ${josa(nc.name, '이', '가')} 땅과 건물을 그대로 이어받았다.`;
    this._emitEvent('collapse', {
      title,
      text,
      civId: parent.id,
      cityId: target.id,
      x: oldCapX,
      y: oldCapY,
      importance: 3,
      involved: [parent.id, nc.id],
      successorIds: [nc.id],
      heirIds: [nc.id],
    });
    this._contactDirty = true;
    this._roadDirty = true;
    return true;
  }

  _tickRebellions() {
    // 1) Resolve existing rebel cohorts (arrived cohorts may found a one-city breakaway or a
    //    one-city citizen revolution; multi-city breakaways dissolve at the active-civ cap).
    for (const c of [...this.cohorts]) {
      if (!this._cohortById.has(c.id) || c.kind !== 'rebel') continue;
      const parent = this.civs[c.civId];
      const target = this.cities[c.targetCityId];
      if (!parent || !parent.alive || !target || !target.alive || target.ownerId !== parent.id) {
        this._dissolveRebel(c, true);
        continue;
      }
      const lastCityRevolt = parent.cityCount === 1;
      if (c.state === 'working') {
        if (!lastCityRevolt && this.getActiveCivs().length >= MAX_ACTIVE_CIVS) {
          this._dissolveRebel(c, true);
        } else {
          this._tryRebelRevolt(c);
        }
      } else if (c.state === 'travel' && !lastCityRevolt && this.getActiveCivs().length >= MAX_ACTIVE_CIVS) {
        this._dissolveRebel(c, true);
      }
    }
    if (this._warming) return; // founders stay intact during warm start
    if (this.year < this._slotHoldUntil) return;
    const activeCount = this.getActiveCivs().length;
    const atCap = activeCount >= MAX_ACTIVE_CIVS;
    // 2) Spawn new rebel cohorts (one per civilization; candidate score = unrest + exclave 8;
    //    threshold 45). Crisis shortens cooldown to 7~13y vs normal 25~35y. At the cap only
    //    one-city polities in crisis may spawn (regime swap keeps the active count unchanged).
    for (const civ of this.getActiveCivs()) {
      if (!civ || !civ.alive) continue;
      const singleCity = civ.cityCount === 1;
      if (singleCity) {
        if (!civ.inCrisis) continue;
      } else {
        if (atCap) continue;
        if (civ.cityCount < 2) continue;
      }
      const cooldown = this._rebellionCooldownUntil.get(civ.id);
      if (cooldown !== undefined && cooldown > this.year) continue;
      let hasRebel = false;
      for (const c of this.cohorts) {
        if (c.kind === 'rebel' && c.civId === civ.id) {
          hasRebel = true;
          break;
        }
      }
      if (hasRebel) continue;
      let target = null;
      let targetScore = -Infinity;
      for (const cid of civ.cityIds) {
        const city = this.cities[cid];
        if (!city || !city.alive || city.ownerId !== civ.id) continue;
        if (city.unrest < TUNING.UNREST_THRESHOLD) continue;
        // Exclave cities are harder to police and are prioritized as uprising flashpoints.
        const score = city.unrest + (city.isExclave ? TUNING.REBEL_EXCLAVE_BONUS : 0);
        if (
          !target ||
          score > targetScore ||
          (score === targetScore &&
            (city.pop > target.pop || (city.pop === target.pop && city.id < target.id)))
        ) {
          target = city;
          targetScore = score;
        }
      }
      if (!target) continue;
      this._spawnRebel(civ, target);
      const cdMin = civ.inCrisis ? TUNING.REBEL_CRISIS_COOLDOWN_MIN : TUNING.REBEL_COOLDOWN_MIN;
      const cdMax = civ.inCrisis ? TUNING.REBEL_CRISIS_COOLDOWN_MAX : TUNING.REBEL_COOLDOWN_MAX;
      this._rebellionCooldownUntil.set(civ.id, this.year + this.rng.int(cdMin, cdMax));
    }
  }

  /* ================================================================ */
  /* Inspector-facing entity details (renderer / UI §1.3)             */
  /* ================================================================ */

  getEntityDetails(kind, id) {
    const key = String(kind || '');
    if (key === 'building') {
      const b = this.getBuilding(id);
      return b ? this._buildingDetails(b) : null;
    }
    if (key === 'road') {
      const r = this.getRoad(id);
      return r ? this._roadDetails(r) : null;
    }
    if (key === 'cohort') {
      const c = this.getCohort(id);
      return c ? this._cohortDetails(c) : null;
    }
    if (key === 'army') {
      const a = this.getArmy(id);
      return a ? this._armyDetails(a) : null;
    }
    if (key === 'battle') {
      let b = this.getBattle(id);
      if (!b) {
        for (const x of this.battles) {
          if (x.armyId === id) {
            b = x;
            break;
          }
        }
      }
      return b ? this._battleDetails(b) : null;
    }
    return null;
  }

  _buildingDetails(b) {
    const city = this.cities[b.cityId] || null;
    const civ = this.civs[b.civId] || (city ? this.civs[city.ownerId] : null) || null;
    const def = BUILDING_BY_KEY[b.type] || { name: b.name, desc: '', effectShort: '' };
    const f = this._bldFactor(b);
    let statusText;
    let statusKind;
    let note;
    let progress = null;
    if (b.status === 'building') {
      const repairing = !!b._isRepair;
      statusText = repairing ? '복구 공사 중' : '공사 중';
      statusKind = 'info';
      note = repairing
        ? `${city ? city.name + '의 ' : ''}${josa(b.name, '을', '를')} 다시 짓고 있습니다. 인부들이 현장에서 일하면 공사가 더 빨라집니다.`
        : `${city ? city.name + '에 ' : ''}${josa(b.name, '을', '를')} 짓고 있습니다. 인부들이 현장에서 일하면 공사가 더 빨라집니다.`;
      progress = { label: repairing ? '복구 진행률' : '공사 진행률', value: Math.round(clamp(b.progress, 0, 1) * 100) / 100 };
    } else if (b.status === 'damaged') {
      statusText = '손상';
      statusKind = 'warn';
      note = '피해를 입어 효과가 절반으로 줄었습니다. 복구 공사가 우선 진행됩니다.';
      progress = { label: '내구도', value: Math.round(clamp(b.hp / (b.maxHp || 100), 0, 1) * 100) / 100 };
    } else if (b.status === 'ruined') {
      statusText = '폐허';
      statusKind = 'bad';
      note = '폐허가 되어 효과를 내지 못합니다. 복구 공사가 우선 진행됩니다.';
      progress = { label: '복구 대기', value: 0 };
    } else {
      statusText = '활성';
      statusKind = 'ok';
      note = `${def.desc} ${city ? city.name + '에서 제 역할을 하고 있습니다.' : ''}`.trim();
    }
    const currentEffect =
      f >= 1 ? def.effectShort : f > 0 ? `${def.effectShort} × 50%` : '효과 없음';
    const era = ERAS[b.eraStyle ?? (civ ? civ.era : 0)] || ERAS[0];
    const rows = [
      { label: '종류', value: def.name },
      { label: '현재 효과', value: currentEffect },
      { label: '위치', value: `(${b.tx}, ${b.ty})` },
      { label: '내구도', value: `${Math.round(b.hp)} / ${b.maxHp || 100}` },
      { label: '완공 연도', value: b.builtYear !== null && b.builtYear !== undefined ? `${b.builtYear}년` : '미완공' },
      { label: '공사 연수', value: `${b.yearsTotal}년` },
      { label: '시대 양식', value: era.name },
    ];
    const out = {
      kind: 'building',
      id: b.id,
      title: `${city ? city.name + '의 ' : ''}${b.name}`,
      subtitle: `${civ ? civ.name + ' · ' : ''}${city ? city.name : ''}`.trim(),
      civId: b.civId,
      x: b.x,
      y: b.y,
      status: statusText,
      statusKind,
      note,
      progress,
      rows,
    };
    if (civ) out.color = civ.color.main;
    return out;
  }

  _roadDetails(r) {
    const a = this.cities[r.fromCityId];
    const b = this.cities[r.toCityId];
    const civ = this.civs[r.civId];
    if (!a || !b) return null;
    const building = r.status === 'building';
    const statusText = building ? '공사 중' : '활성';
    const statusKind = building ? 'info' : 'ok';
    const note = building
      ? `${josa(a.name, '과', '와')} ${josa(b.name, '을', '를')} 잇는 길을 내고 있습니다. 인부들이 터를 다지고 있습니다.`
      : `${josa(a.name, '과', '와')} ${josa(b.name, '을', '를')} 잇는 길이 열려 상인과 군단이 오갑니다. 성장·연구·교역을 북돋습니다.`;
    const rows = [
      { label: '구간', value: `${a.name} ↔ ${b.name}` },
      { label: '길이', value: `${r.length.toFixed(1)}타일` },
      { label: '상태', value: statusText },
      { label: '공사 연수', value: `${r.yearsTotal}년` },
      { label: '개통 연도', value: r.builtYear !== null && r.builtYear !== undefined ? `${r.builtYear}년` : '미개통' },
      { label: '효과', value: '성장 +4% · 연구/문화 +6% · 교역 · 행군 +70%' },
    ];
    const out = {
      kind: 'road',
      id: r.id,
      title: `${a.name}–${b.name} 도로`,
      subtitle: civ ? `${civ.name} · ${a.name} ↔ ${b.name}` : `${a.name} ↔ ${b.name}`,
      civId: r.civId,
      x: (r.ax + r.bx) / 2,
      y: (r.ay + r.by) / 2,
      status: statusText,
      statusKind,
      note,
      progress: building ? { label: '공사 진행률', value: Math.round(clamp(r.progress, 0, 1) * 100) / 100 } : null,
      rows,
    };
    if (civ) out.color = civ.color.main;
    return out;
  }

  _cohortDetails(c) {
    const civ = this.civs[c.civId] || null;
    const home = this.cities[c.homeCityId] || null;
    const target = this.cities[c.targetCityId] || null;
    let title;
    let subtitle;
    let statusText;
    let statusKind;
    let note;
    let progress = null;
    let rows;
    if (c.kind === 'builder') {
      let targetLabel = '공사 현장';
      if (c.targetBuildingId !== null && c.targetBuildingId !== undefined) {
        const b = this.getBuilding(c.targetBuildingId);
        if (b) targetLabel = `${b.name} 현장`;
      } else if (c.targetRoadId !== null && c.targetRoadId !== undefined) {
        const r = this.getRoad(c.targetRoadId);
        if (r) {
          const a = this.cities[r.fromCityId];
          const bb = this.cities[r.toCityId];
          targetLabel = a && bb ? `${a.name}–${bb.name} 도로 공사장` : '도로 공사장';
        }
      }
      title = `인부 — ${targetLabel}`;
      subtitle = `${civ ? civ.name + ' · ' : ''}${home ? home.name : ''}`.trim();
      if (c.state === 'working') {
        statusText = '작업 중';
        statusKind = 'ok';
        note = '현장에서 망치와 곡괭이를 들고 일하고 있습니다. 현장 공사가 35% 빨라집니다.';
      } else if (c.state === 'returning') {
        statusText = '귀환 중';
        statusKind = 'info';
        note = home ? `일을 마치고 ${home.name} 복귀 중입니다.` : '일을 마치고 돌아가는 길입니다.';
      } else {
        statusText = '이동 중';
        statusKind = 'info';
        note = '자재를 짊어지고 현장으로 향하고 있습니다. 도착하면 공사가 빨라집니다.';
      }
      if (c.state === 'working') {
        let proj = null;
        if (c.targetBuildingId !== null && c.targetBuildingId !== undefined) proj = this.getBuilding(c.targetBuildingId);
        else if (c.targetRoadId !== null && c.targetRoadId !== undefined) proj = this.getRoad(c.targetRoadId);
        if (proj) progress = { label: '현장 공정', value: Math.round(clamp(proj.progress, 0, 1) * 100) / 100 };
      }
      rows = [
        { label: '역할', value: '인부' },
        { label: '인원', value: `${fmtInt(c.count)}명` },
        { label: '상태', value: statusText },
        { label: '현장', value: targetLabel },
        { label: '속도', value: `${c.speed.toFixed(1)}타일/년` },
        { label: '실은 것', value: c.cargo || '자재' },
      ];
    } else if (c.kind === 'merchant') {
      title = `상인 대상 — ${c.cargo}`;
      subtitle = `${civ ? civ.name + ' · ' : ''}${home && target ? `${home.name} ↔ ${target.name}` : ''}`.trim();
      statusText = '이동 중';
      statusKind = 'info';
      note = home && target
        ? `${josa(home.name, '과', '와')} ${target.name} 사이를 오가며 ${josa(c.cargo || '물화', '을', '를')} 실어 나릅니다. 도착할 때마다 교역과 기술·문화가 조금씩 늘어납니다.`
        : '도로 위를 오가며 물화를 실어 나릅니다.';
      rows = [
        { label: '실은 짐', value: c.cargo || '물화' },
        { label: '인원', value: `${fmtInt(c.count)}명` },
        { label: '출발 도시', value: home ? home.name : '—' },
        { label: '목적지', value: target ? target.name : '—' },
        { label: '왕복 횟수', value: `${fmtInt(c.trips || 0)}회` },
        { label: '속도', value: `${c.speed.toFixed(1)}타일/년` },
      ];
    } else {
      title = `반란 민병대 — ${c.leaderName}`;
      subtitle = `${civ ? civ.name + ' · ' : ''}${target ? target.name : ''}`.trim();
      if (c.state === 'working') {
        statusText = '점거 중';
        statusKind = 'bad';
        note = target
          ? `지도자 ${c.leaderName}의 시민군이 ${target.name} 광장을 점거하고 새 나라를 선포할 때를 기다립니다.`
          : '도시를 점거하고 새 나라를 선포할 때를 기다립니다.';
      } else {
        statusText = '행군 중';
        statusKind = 'warn';
        note = target
          ? `지도자 ${c.leaderName}의 시민군이 ${josa(target.name, '을', '를')} 향해 행군하고 있습니다. 도착하면 새 나라를 세웁니다.`
          : '도시를 향해 행군하고 있습니다.';
      }
      const dist = target ? Math.hypot(target.x + 0.5 - c.x, target.y + 0.5 - c.y) : 0;
      rows = [
        { label: '지도자', value: c.leaderName || '—' },
        { label: '병력', value: `${fmtInt(c.count)}명` },
        { label: '목표 도시', value: target ? target.name : '—' },
        { label: '상태', value: statusText },
        { label: '남은 거리', value: `${dist.toFixed(1)}타일` },
        { label: '구호', value: '새 나라를 세워라' },
      ];
    }
    const out = {
      kind: 'cohort',
      id: c.id,
      title,
      subtitle,
      civId: c.civId,
      x: c.x,
      y: c.y,
      status: statusText,
      statusKind,
      note,
      progress,
      rows,
    };
    if (c.kind === 'rebel' && c.leaderName) out.leaderName = c.leaderName;
    if (civ) out.color = civ.color.main;
    return out;
  }

  _armyDetails(a) {
    const civ = this.civs[a.civId] || null;
    const home = this.cities[a.homeCityId] || null;
    const target = this.cities[a.targetCityId] || null;
    const battle = a.battleId !== null && a.battleId !== undefined ? this.getBattle(a.battleId) : null;
    let statusText;
    let statusKind;
    if (a.state === 'sieging') {
      statusText = '공성 중';
      statusKind = 'warn';
    } else if (a.state === 'returning') {
      statusText = '귀환 중';
      statusKind = 'info';
    } else {
      statusText = '행군 중';
      statusKind = 'info';
    }
    let note;
    if (a.state === 'sieging') {
      if (target) {
        note = `장군 ${josa(a.leaderName, '이', '가')} 이끄는 ${josa(a.name, '이', '가')} ${josa(target.name, '을', '를')} 포위하고 공성전을 벌이고 있습니다.`;
      } else {
        note = '적 도시를 포위하고 공성전을 벌이고 있습니다.';
      }
    } else if (a.state === 'returning') {
      note = '원정을 마치고 본국으로 돌아가는 길입니다. 도착하면 남은 병력의 절반이 도시 인구로 돌아옵니다.';
    } else if (target) {
      note = `장군 ${josa(a.leaderName, '이', '가')} 이끄는 ${josa(a.name, '이', '가')} ${josa(target.name, '을', '를')} 향해 행군하고 있습니다. 도로를 따라가면 더 빠릅니다.`;
    } else {
      note = '군단이 행군하고 있습니다.';
    }
    const rows = [
      { label: '지휘관', value: a.leaderName || '—' },
      { label: '병력', value: `${fmtInt(a.strength)}명 (초기 ${fmtInt(a.initialStrength)}명)` },
      { label: '사기', value: `${Math.round(a.morale * 100)}%` },
      { label: '속도', value: `${a.speed.toFixed(1)}타일/년` },
      { label: '출발 도시', value: home ? home.name : '—' },
      a.state === 'returning'
        ? { label: '귀환지', value: home ? home.name : '본국' }
        : { label: '목표 도시', value: target ? target.name : '—' },
      { label: '창설 연도', value: `${a.createdYear}년` },
    ];
    const out = {
      kind: 'army',
      id: a.id,
      title: `장군 ${a.leaderName}의 ${a.name}`,
      subtitle: `${civ ? civ.name + ' · ' : ''}${statusText}`,
      civId: a.civId,
      x: a.x,
      y: a.y,
      status: statusText,
      statusKind,
      note,
      progress: battle ? { label: '공성 진행률', value: Math.round(clamp(battle.progress, 0, 1) * 100) / 100 } : null,
      rows,
      leaderName: a.leaderName,
    };
    if (civ) out.color = civ.color.main;
    return out;
  }

  _battleDetails(b) {
    const city = this.cities[b.cityId];
    const attacker = this.civs[b.attackerCivId];
    const defender = this.civs[b.defenderCivId];
    if (!city || !attacker || !defender) return null;
    const army = this.getArmy(b.armyId);
    const def = this._cityDefensePower(city, defender);
    const atk = army ? army.strength * (0.6 + 0.4 * army.morale) : b.atkStart;
    const mods = this._cityBuildingMods(city.id);
    const wallText = mods.walls >= 1 ? '성벽 활성' : mods.walls > 0 ? '성벽 손상' : '성벽 없음';
    const note = army
      ? `${attacker.name}의 장군 ${josa(army.leaderName, '이', '가')} 이끄는 ${josa(army.name, '이', '가')} ${josa(city.name, '을', '를')} 포위하고 있습니다. 공성 진행률이 100%에 이르면 도시가 함락됩니다.`
      : `${attacker.name}의 군대가 ${josa(city.name, '을', '를')} 포위하고 있습니다.`;
    const rows = [
      { label: '공격 측', value: `${attacker.name} · ${army ? fmtInt(army.strength) : fmtInt(b.atkStart)}명` },
      { label: '수비 측', value: `${defender.name} · ${fmtInt(city.pop)}명` },
      { label: '공격력', value: fmtInt(atk) },
      { label: '수비력', value: fmtInt(def) },
      { label: '전투 연수', value: `${b.years}년` },
      { label: '성벽', value: wallText },
    ];
    return {
      kind: 'battle',
      id: b.id,
      title: `${city.name} 공성전`,
      subtitle: `${attacker.name} 대 ${defender.name}`,
      civId: attacker.id,
      x: b.x,
      y: b.y,
      status: '공성 중',
      statusKind: 'bad',
      note,
      progress: { label: '공성 진행률', value: Math.round(clamp(b.progress, 0, 1) * 100) / 100 },
      rows,
      leaderName: army ? army.leaderName : undefined,
      color: attacker.color.main,
    };
  }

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
    const crisisAtPeace = civ.inCrisis && civ.wars.length === 0;
    const declinePressure = crisisAtPeace ? decline * TUNING.CRISIS_DECLINE_RELIEF : decline;

    // --- stability dynamics
    let templeSum = 0;
    for (const cid of civ.cityIds) {
      const tc = this.cities[cid];
      if (tc && tc.alive) templeSum += this._cityBuildingMods(cid).temple;
    }
    const templeStab = Math.min(TUNING.BUILDING_TEMPLE_STAB_CAP, TUNING.BUILDING_TEMPLE_STAB * templeSum);
    const target =
      62 +
      Math.min(12, civ.culture * 0.045) +
      (civ.trait.spirituality - 0.5) * 12 +
      (golden ? 6 : 0) +
      templeStab;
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
    delta -= declinePressure * TUNING.DECLINE_PRESSURE;
    let exclaveCities = 0;
    for (let ci = 0; ci < civ.cityIds.length; ci += 1) {
      const c = this.cities[civ.cityIds[ci]];
      if (c && c.alive && c.ownerId === civ.id && c.isExclave) exclaveCities += 1;
    }
    if (exclaveCities > 0) {
      delta -= Math.min(TUNING.STAB_EXCLAVE_CAP, exclaveCities * TUNING.STAB_EXCLAVE_PENALTY);
    }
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
    // Gradual-model recovery aid: a crisis polity at peace slowly regains its footing. War,
    // over-extension, exclaves, decline and calamities still drag it down (and can keep peeling
    // cities away), but good stewardship (peace/blessing/revelation/shedding burden) can recover.
    if (civ.inCrisis && civ.wars.length === 0) delta += TUNING.CRISIS_PEACE_RECOVERY_BONUS;
    // Cap pressure (L-02) is intentionally disabled: reaching MAX_ACTIVE_CIVS blocks new
    // multi-city breakaways instead of squeezing a polity to instant collapse.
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

    // --- crisis management / gradual recovery (no crisis during warm start).
    // Never collapses a polity outright; low stability enters/worsens a crisis that feeds city
    // unrest and rebel cohorts while recovery requires sustained stability.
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
    civ.crisisYears = Math.max(0, (civ.crisisYears || 0) - 1);
    civ._crisisYears = civ.crisisYears;
    if (deep) civ._renewedYear = this.year;
    for (const nc of created) {
      const key = this._pkey(civ.id, nc.id);
      this._truce.set(key, this.year + 25 + this.rng.int(0, 10));
      this._setRelation(civ.id, nc.id, -18);
    }
    this._recalcCiv(civ);
    this._recalcAllCityInfluences(civ);
    this._contactDirty = true;
    this.agentStats.rebellions += 1; // legacy direct-independence path keeps the counter consistent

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

  /** Enter or worsen crisis state (used by natural _checkCollapse and calamity hits). */
  _markCrisis(civ, yearsToAdd = 1) {
    if (!civ || !civ.alive) return false;
    // L-12 reconstruction grace: fresh successors/absorbed neighbours stay out of crisis.
    if (this.year < (civ._collapseGraceUntil || -1)) {
      civ.inCrisis = false;
      civ.crisisYears = 0;
      civ._crisisYears = 0;
      civ._crisisRecoveryStreak = 0;
      return false;
    }
    const bump = Math.max(1, Number.isFinite(yearsToAdd) ? Math.round(yearsToAdd) : 1);
    if (!civ.inCrisis) {
      civ.inCrisis = true;
      civ.crisisYears = bump;
    } else {
      civ.crisisYears = Math.max(1, civ.crisisYears || 1) + bump;
    }
    civ._crisisYears = civ.crisisYears;
    civ._crisisRecoveryStreak = 0;
    return true;
  }

  /** End a crisis through sustained recovery; grants a small rebound and a golden chronicle entry. */
  _recoverCivFromCrisis(civ) {
    civ.inCrisis = false;
    civ.crisisYears = 0;
    civ._crisisYears = 0;
    civ._crisisRecoveryStreak = 0;
    civ.recoveryCount = (civ.recoveryCount || 0) + 1;
    // Reform renews the polity's mandate: the decline clock restarts so recovery is durable.
    civ._renewedYear = this.year;
    civ.stability = clamp(civ.stability + TUNING.RECOVERY_STAB_BONUS, 0, 100);
    for (const cid of civ.cityIds) {
      const c = this.cities[cid];
      if (!c || !c.alive || c.ownerId !== civ.id) continue;
      c.unrest = Math.max(0, (c.unrest || 0) - TUNING.RECOVERY_UNREST_RELIEF);
    }
    // Normal peacetime rebellion cooldown (25~35y) resumes after recovery.
    const normalUntil = this.year + this.rng.int(TUNING.REBEL_COOLDOWN_MIN, TUNING.REBEL_COOLDOWN_MAX);
    const cur = this._rebellionCooldownUntil.get(civ.id);
    if (cur === undefined || cur < normalUntil) this._rebellionCooldownUntil.set(civ.id, normalUntil);
    this._recalcAllCityInfluences(civ);
    const variant = ((civ.recoveryCount || 1) - 1) % 3;
    const endings = [
      `${josa(civ.name, '은', '는')} 분열의 위기를 딛고 다시 일어섰다.`,
      `${josa(civ.name, '은', '는')} 등을 돌린 도시들을 되돌리지 않고도 개혁으로 다시 뭉쳤다.`,
      `${josa(civ.name, '은', '는')} 상처를 딛고 새로운 기틀을 세웠다.`,
    ];
    const text = `도시들이 등을 돌린 뒤에도 남은 백성과 정권은 개혁으로 다시 뭉쳤다. ${endings[variant]}`;
    this._emitEvent('golden', {
      title: `재기 — ${civ.name}, 분열의 위기를 딛고 다시 일어서다`,
      text,
      civId: civ.id,
      x: civ.capitalX,
      y: civ.capitalY,
      importance: 2,
      involved: [civ.id],
    });
  }

  /**
   * Crisis management (replaces the old one-roll nationwide collapse).
   * - Below COLLAPSE_STAB (24): enter/worsen crisis (inCrisis=true, crisisYears++).
   * - While in crisis: stability >= RECOVERY_STAB (36) sustained for RECOVERY_STREAK years
   *   triggers recovery (inCrisis=false, recoveryCount++, golden "재기" event).
   * - Never splits or annexes a polity here; breakaways are driven by city unrest/rebel cohorts.
   * - L-12 _collapseGraceUntil keeps inCrisis=false and counters at 0.
   * Returns true when the crisis state changed (entered or recovered).
   */
  _checkCollapse(civ) {
    if (!civ || !civ.alive) return false;
    if (this.year < (civ._collapseGraceUntil || -1)) {
      civ.inCrisis = false;
      civ.crisisYears = 0;
      civ._crisisYears = 0;
      civ._crisisRecoveryStreak = 0;
      return false;
    }
    const s = civ.stability;
    if (!civ.inCrisis) {
      civ._crisisRecoveryStreak = 0;
      if (s < TUNING.COLLAPSE_STAB) {
        this._markCrisis(civ, 1);
        return true;
      }
      civ.crisisYears = 0;
      civ._crisisYears = 0;
      return false;
    }
    // Already in crisis.
    if (s < TUNING.COLLAPSE_STAB) {
      civ.crisisYears = Math.max(1, civ.crisisYears || 1) + 1;
      civ._crisisYears = civ.crisisYears;
      civ._crisisRecoveryStreak = 0;
      return false;
    }
    civ.crisisYears = Math.max(1, (civ.crisisYears || 1) - 1);
    civ._crisisYears = civ.crisisYears;
    if (s >= TUNING.RECOVERY_STAB) {
      civ._crisisRecoveryStreak = (civ._crisisRecoveryStreak || 0) + 1;
      if (civ._crisisRecoveryStreak >= TUNING.RECOVERY_STREAK) {
        this._recoverCivFromCrisis(civ);
        return true;
      }
    } else {
      civ._crisisRecoveryStreak = 0;
    }
    return false;
  }

  /* ================================================================ */
  /* Rebirth on abandoned land                                         */
  /* ================================================================ */

  _findRebirthSite() {
    const { W, H, N } = this;
    const cands = [];
    for (let i = 0; i < N; i += 1) {
      if (!this._land[i] || this.tileOwner[i] !== -1) continue;
      if (this._buildingTileSet.has(i)) continue; // reborn settlers avoid existing buildings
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

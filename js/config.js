/**
 * 세계의 흐름 — shared constants & content data.
 * Lead-owned contract file. See ARCHITECTURE.md.
 */

export const WORLD_WIDTH = 168;
export const WORLD_HEIGHT = 104;
export const DEFAULT_SEED = 70417;

/** Simulation cadence: 1 tick = 1 year. At 1x, 2 years pass per second. */
export const TICK_YEARS = 1;
export const BASE_TICKS_PER_SECOND = 2;
export const SPEED_OPTIONS = [1, 2, 4, 8];

export const INITIAL_CIVS = 6;
// Gradual city-by-city breakaways need room for many small successor polities;
// the 24-color palette below covers this soft ceiling one-to-one.
export const MAX_ACTIVE_CIVS = 24;
export const WARM_START_YEARS = 100;

/** Observer providence ("섭리") resource. */
export const MAX_PROVIDENCE = 100;
export const START_PROVIDENCE = 88;
export const PROVIDENCE_REGEN = 1.15; // per simulation year

/* ------------------------------------------------------------------ */
/* Terrain                                                             */
/* ------------------------------------------------------------------ */

export const TERRAIN = Object.freeze({
  DEEP_OCEAN: 0,
  OCEAN: 1,
  COAST: 2,
  BEACH: 3,
  DESERT: 4,
  STEPPE: 5,
  GRASSLAND: 6,
  SAVANNA: 7,
  FOREST: 8,
  JUNGLE: 9,
  HILLS: 10,
  MOUNTAIN: 11,
  TUNDRA: 12,
  SNOW: 13,
});

/**
 * Every terrain type carries display metadata (renderer/UI) and gameplay
 * coefficients (worldgen/simulation).
 * settle: how attractive the tile is for founding cities (0..1)
 * food:   food potential multiplier (0..1)
 * defense: defensive bonus multiplier (0..1)
 */
export const TERRAIN_META = Object.freeze({
  [TERRAIN.DEEP_OCEAN]: {
    key: 'deep_ocean', name: '심해', color: '#081f2c', shade: '#061823',
    land: false, settle: 0, food: 0, defense: 0,
  },
  [TERRAIN.OCEAN]: {
    key: 'ocean', name: '대양', color: '#0d2c3b', shade: '#0a2431',
    land: false, settle: 0, food: 0, defense: 0,
  },
  [TERRAIN.COAST]: {
    key: 'coast', name: '연안', color: '#194756', shade: '#143b49',
    land: false, settle: 0, food: 0, defense: 0,
  },
  [TERRAIN.BEACH]: {
    key: 'beach', name: '모래벌', color: '#d5c18d', shade: '#b8a273',
    land: true, settle: 0.52, food: 0.45, defense: 0.12,
  },
  [TERRAIN.DESERT]: {
    key: 'desert', name: '사막', color: '#d2af71', shade: '#b48f57',
    land: true, settle: 0.16, food: 0.12, defense: 0.2,
  },
  [TERRAIN.STEPPE]: {
    key: 'steppe', name: '건조 초원', color: '#b3a069', shade: '#948358',
    land: true, settle: 0.55, food: 0.5, defense: 0.22,
  },
  [TERRAIN.GRASSLAND]: {
    key: 'grassland', name: '초원', color: '#899f66', shade: '#708555',
    land: true, settle: 0.86, food: 0.86, defense: 0.25,
  },
  [TERRAIN.SAVANNA]: {
    key: 'savanna', name: '사바나', color: '#b4a65c', shade: '#95894d',
    land: true, settle: 0.6, food: 0.58, defense: 0.22,
  },
  [TERRAIN.FOREST]: {
    key: 'forest', name: '숲', color: '#527a5a', shade: '#406349',
    land: true, settle: 0.68, food: 0.72, defense: 0.48,
  },
  [TERRAIN.JUNGLE]: {
    key: 'jungle', name: '밀림', color: '#3f7452', shade: '#315c42',
    land: true, settle: 0.5, food: 0.6, defense: 0.55,
  },
  [TERRAIN.HILLS]: {
    key: 'hills', name: '구릉', color: '#98916d', shade: '#7c7658',
    land: true, settle: 0.52, food: 0.48, defense: 0.56,
  },
  [TERRAIN.MOUNTAIN]: {
    key: 'mountain', name: '산맥', color: '#99958f', shade: '#77736f',
    land: true, settle: 0.06, food: 0.08, defense: 0.85,
  },
  [TERRAIN.TUNDRA]: {
    key: 'tundra', name: '동토', color: '#9ba8a1', shade: '#808d87',
    land: true, settle: 0.26, food: 0.24, defense: 0.32,
  },
  [TERRAIN.SNOW]: {
    key: 'snow', name: '설원', color: '#dfe5e3', shade: '#bcc7c5',
    land: true, settle: 0.04, food: 0.04, defense: 0.4,
  },
});

/* ------------------------------------------------------------------ */
/* Eras                                                                */
/* ------------------------------------------------------------------ */

export const ERAS = [
  { id: 0, name: '여명기', minTech: 0, summary: '불과 씨앗을 처음 다스리던 때' },
  { id: 1, name: '고대', minTech: 42, summary: '도시와 문자, 첫 제국이 깨어나다' },
  { id: 2, name: '고전', minTech: 150, summary: '철학과 법, 제국이 황금기를 맞다' },
  { id: 3, name: '중세', minTech: 400, summary: '성채와 교역로, 왕국이 흥망하다' },
  { id: 4, name: '근세', minTech: 900, summary: '대양을 건너는 배, 새로운 세계를 열다' },
  { id: 5, name: '산업', minTech: 1800, summary: '증기와 기계, 제국이 세계를 삼키다' },
  { id: 6, name: '현대', minTech: 3300, summary: '전파와 정보, 문명의 경계가 사라지다' },
];

export function getEraForTech(tech) {
  let era = 0;
  for (let i = 0; i < ERAS.length; i += 1) {
    if (tech >= ERAS[i].minTech) era = ERAS[i].id;
  }
  return era;
}

/* ------------------------------------------------------------------ */
/* Civilizations                                                       */
/* ------------------------------------------------------------------ */

export const CIV_PALETTE = [
  { main: '#e8b454', bright: '#ffe19a', dark: '#8a621f', name: '황금' },
  { main: '#e46b5c', bright: '#ffb0a6', dark: '#83342c', name: '주홍' },
  { main: '#54b7a9', bright: '#9be8dc', dark: '#26685f', name: '청록' },
  { main: '#8b84e8', bright: '#c3beff', dark: '#464086', name: '남보라' },
  { main: '#e68cb1', bright: '#ffc1d8', dark: '#854566', name: '연분홍' },
  { main: '#67a9e8', bright: '#aed3ff', dark: '#315b8a', name: '하늘' },
  { main: '#b6cc63', bright: '#e1f0a0', dark: '#64742a', name: '연두' },
  { main: '#e89655', bright: '#ffc590', dark: '#874f26', name: '주황' },
  { main: '#57c5d8', bright: '#a3edf7', dark: '#286b78', name: '옥색' },
  { main: '#c37bdc', bright: '#eab9f8', dark: '#6b3c7d', name: '자주' },
  { main: '#d9d070', bright: '#f5efaa', dark: '#7a732e', name: '레몬' },
  { main: '#e1687f', bright: '#ffaabb', dark: '#833345', name: '장미' },
  { main: '#7bcf8b', bright: '#b8f0c2', dark: '#3c7546', name: '풀잎' },
  { main: '#de9f6e', bright: '#ffcda6', dark: '#835a3b', name: '모래' },
  { main: '#6fa6c9', bright: '#b3d7f0', dark: '#3a5f78', name: '쪽빛' },
  { main: '#cc7d8d', bright: '#f2b3c0', dark: '#7a4150', name: '동백' },
  { main: '#65b8d8', bright: '#b2e3f4', dark: '#35667d', name: '물빛' },
  { main: '#d7a65c', bright: '#f4d6a4', dark: '#7e6034', name: '호박' },
  { main: '#b18be0', bright: '#dcc3f4', dark: '#624a80', name: '연보라' },
  { main: '#86c27a', bright: '#c2e6ba', dark: '#4a7044', name: '이끼' },
  { main: '#e37e62', bright: '#f8b6a4', dark: '#864435', name: '산호' },
  { main: '#6d9fd6', bright: '#b3d2f2', dark: '#3b5b7d', name: '푸른강' },
  { main: '#d19a9a', bright: '#efcaca', dark: '#7a5656', name: '분홍회' },
  { main: '#c2c56a', bright: '#e7e9a4', dark: '#6f7137', name: '올리브' },
];

export const CIV_NAMES = [
  '아르카디아', '노르하임', '카르타엔', '솔바리아', '미르젠', '타라세나',
  '벨루니아', '오렌티스', '세라피아', '드라코니스', '엘바렌', '루미나르',
  '아스텔리아', '코르반', '실바니아', '테오란', '바하르', '아틀라나',
  '페르미온', '크로노스', '이그니르', '오로라', '베르단', '칼리반',
  '제피로스', '아케론', '티탄디아', '미라벨', '소르젠', '하르몬',
  '엘리시움', '로한', '아라벤', '티아라', '벨페곤', '오스티아',
  '네레이아', '카이로스', '실베른', '그라니아',
];

export const CITY_NAMES = [
  '아르카', '벨렌', '카르단', '소렌', '미르나', '탈라사', '노르벨', '엘다르',
  '리베른', '오스카', '테라스', '실바나', '코르도', '아스텔', '루멘', '베르가',
  '이르시', '카일라', '도르멘', '판타르', '오르타', '세레나', '하르비', '티르스',
  '발렌', '노바라', '미르타', '그라스', '에르다', '솔렌', '아리온', '카르가',
  '벨루스', '로렌', '타니아', '이스칸', '오베론', '페르가', '실론', '아젠',
  '네르하', '크리산', '탄다르', '보르가', '텔라스', '사르나', '율리안', '메르사',
  '코르텐', '아르곤', '노스렌', '피르가', '세라스', '발토르', '오르펜', '루세나',
  '티리온', '벨카르', '소르마', '아레나', '히르스', '카르사', '오르넬', '세리온',
  '라피르', '미르겐', '노바스', '텔라르', '큐리온', '실베스', '발디르', '에르곤',
  '이솔렌', '판도라', '아르넬', '베르난', '코르니', '탈리온', '세레스', '미르카',
  '하르단', '오르빈', '에리카', '노벨라', '라티온', '솔비아', '카르멘', '테르사',
  '아스칸', '벨로나', '엘리온', '미라스', '로델', '세이렌', '타르퀸', '오르카',
  '베르첸', '실라스', '카이렌', '노르단', '아르비', '텔루스', '하르멘', '유스틴',
];

/* ------------------------------------------------------------------ */
/* Observer interventions                                              */
/* ------------------------------------------------------------------ */

export const INTERVENTIONS = Object.freeze({
  bless: {
    id: 'bless', name: '축복', hanja: '祝福', cost: 18, target: 'civ', color: '#f2cf7b',
    desc: '30년간 풍요와 안정을 내립니다. 거듭 시전하면 기간이 연장됩니다.',
    hint: '축복을 내릴 문명의 영토를 지도에서 선택하세요.',
  },
  reveal: {
    id: 'reveal', name: '계시', hanja: '啓示', cost: 30, target: 'civ', color: '#f4b45f',
    desc: '기술과 문화가 도약하고 20년간 황금기를 누립니다. 거듭 시전하면 황금기가 연장됩니다.',
    hint: '계시를 내릴 문명의 영토를 지도에서 선택하세요.',
  },
  peace: {
    id: 'peace', name: '중재', hanja: '仲裁', cost: 16, target: 'civ-war', color: '#a9dbe8',
    desc: '선택한 문명이 벌이는 모든 전쟁을 멈춥니다.',
    hint: '전쟁 중인 문명의 영토를 지도에서 선택하세요.',
  },
  calamity: {
    id: 'calamity', name: '재앙', hanja: '災殃', cost: 26, target: 'city', color: '#f07d60',
    desc: '하늘에서 불이 떨어져 도시를 무너뜨립니다.',
    hint: '재앙을 내릴 도시나 그 주변 영토를 지도에서 선택하세요.',
  },
  seed: {
    id: 'seed', name: '씨앗', hanja: '種子', cost: 40, target: 'tile-empty', color: '#9bd18b',
    desc: '황야에 새로운 문명의 씨앗을 심습니다.',
    hint: '문명이 없는 비옥한 땅을 지도에서 선택하세요.',
  },
});

export const INTERVENTION_LIST = [
  INTERVENTIONS.bless,
  INTERVENTIONS.reveal,
  INTERVENTIONS.peace,
  INTERVENTIONS.calamity,
  INTERVENTIONS.seed,
];

/* ------------------------------------------------------------------ */
/* Chronicle events                                                    */
/* ------------------------------------------------------------------ */

export const EVENT_META = Object.freeze({
  found: { label: '탄생', color: '#9ed08a' },
  city: { label: '도시', color: '#9cc7cb' },
  era: { label: '발견', color: '#eccb82' },
  golden: { label: '번영', color: '#f6d57c' },
  war: { label: '전쟁', color: '#f0856d' },
  conquest: { label: '정복', color: '#ff9f7d' },
  peace: { label: '평화', color: '#a9dbe8' },
  collapse: { label: '몰락', color: '#c695db' },
  independence: { label: '분열', color: '#d3a4e2' },
  disaster: { label: '재앙', color: '#ff8c70' },
  intervene: { label: '섭리', color: '#efe6d2' },
});

export const EVENT_TYPES = Object.keys(EVENT_META);

/* ------------------------------------------------------------------ */
/* Living world: buildings, infrastructure, agents                     */
/* ------------------------------------------------------------------ */

/**
 * Real simulation buildings (one of each type per city at most).
 * Visual rendering and simulation effects both read from this list.
 */
export const BUILDING_TYPES = [
  {
    key: 'housing', name: '주거지', minEra: 0, coastalOnly: false,
    desc: '사람이 모여 사는 집들. 도시 수용력 +6%.',
    effectShort: '수용력 +6%',
  },
  {
    key: 'market', name: '시장', minEra: 0, coastalOnly: false,
    desc: '상인들이 오가는 시장. 기술·문화 성장 +4%, 교역 수입과 상인 대상을 늘립니다.',
    effectShort: '기술·문화 +4% · 교역',
  },
  {
    key: 'temple', name: '사원', minEra: 0, coastalOnly: false,
    desc: '기도와 축제의 중심. 문화 성장 +8%, 안정 +2, 도시 불만 -8.',
    effectShort: '문화 +8% · 안정 · 불만 -8',
  },
  {
    key: 'walls', name: '성벽', minEra: 1, coastalOnly: false,
    desc: '도시를 둘러싼 방어 시설. 공성 방어력 +35%.',
    effectShort: '공성 방어 +35%',
  },
  {
    key: 'aqueduct', name: '수도교', minEra: 1, coastalOnly: false,
    desc: '깨끗한 물을 끌어오는 수로. 수용력 +4%, 가뭄·재앙 저하 완화.',
    effectShort: '수용력 +4% · 재앙 완화',
  },
  {
    key: 'academy', name: '학당', minEra: 1, coastalOnly: false,
    desc: '학자들이 모이는 곳. 기술 성장 +9%, 도시 불만 -3.',
    effectShort: '기술 +9% · 불만 -3',
  },
  {
    key: 'harbor', name: '항구', minEra: 1, coastalOnly: true,
    desc: '바다로 통하는 관문. 수용력 +4%, 기술·문화 +3%, 교역 수입 증가.',
    effectShort: '수용력 +4% · 교역',
  },
  {
    key: 'workshop', name: '작업장', minEra: 2, coastalOnly: false,
    desc: '시대에 따라 공방에서 공장으로 발전. 건설 속도 +25%, 기술 +4%, 교역 수입 증가.',
    effectShort: '건설 +25% · 기술 +4%',
  },
];

export const BUILDING_BY_KEY = Object.fromEntries(BUILDING_TYPES.map((b) => [b.key, b]));

/**
 * World layout archetypes. `classic` is the legacy four-continent layout used
 * when generateWorld(seed) is called without options. Other archetypes are
 * selected explicitly ({ archetype }) or at random for new worlds.
 */
export const WORLD_ARCHETYPES = [
  {
    key: 'classic', name: '네 대륙의 세계',
    desc: '중앙의 큰 대륙과 서쪽·북동·남동의 대륙이 바다로 나뉜 고전적인 세계.',
  },
  {
    key: 'pangaea', name: '초대륙의 세계',
    desc: '거대한 초대륙이 세계를 지배하고, 먼 바다 건너 작은 대륙들이 떠 있는 세계.',
  },
  {
    key: 'archipelago', name: '군도의 세계',
    desc: '크고 작은 섬들이 바다를 가로질러 흩어져 항해와 해상 교역이 중요한 세계.',
  },
  {
    key: 'twin', name: '쌍둥이 대륙의 세계',
    desc: '두 개의 거대한 대륙이 중앙 바다를 사이에 두고 마주 보는 세계.',
  },
  {
    key: 'fractured', name: '분열된 세계',
    desc: '네 갈래 대륙이 중앙의 내해를 둘러싸고 조각조각 맞물린 세계.',
  },
];

export const WORLD_ARCHETYPE_BY_KEY = Object.fromEntries(WORLD_ARCHETYPES.map((w) => [w.key, w]));

/** Fictional leader names used for generals and rebel organizers. */
export const LEADER_NAMES = [
  '아르텐', '벨리사', '카이론', '도리안', '엘라라', '파르한', '그리셀', '하르칸',
  '이베린', '조렌', '키아라', '루카스', '마렌', '니코르', '오스틴', '페넬로',
  '라이사', '세리안', '타리크', '울리크', '비올라', '웬델', '유리안', '자파르',
  '체리나', '테오도르', '이졸데', '카스피안', '리오넬', '미레아', '노아', '셀린',
];

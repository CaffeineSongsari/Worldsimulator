# 세계의 흐름 — 개발 계약서 (Lead-owned)

정적 웹 관찰 게임. 빌드 도구 없이 GitHub Pages에서 바로 동작해야 한다. 모든 UI 문구는 한국어.
외부 런타임 의존성 없음(폰트 CDN은 선택적, 실패해도 레이아웃 유지).

## 팀 경계 (파일 소유권)

| 담당 | 파일 | 비고 |
|---|---|---|
| Lead | `ARCHITECTURE.md`, `js/config.js`, `README.md`, `.nojekyll`, `assets/*` | 계약/공통 상수/배포 |
| Dev-W (세계생성) | `js/rng.js`, `js/world.js` | 결정론적 지형/강/적합도 |
| Dev-S (시뮬레이션) | `js/simulation.js` | 문명 흥망, 전쟁, 외교, 사건, 섭리, 역사 |
| Dev-R (렌더링) | `js/renderer.js` | Canvas 지도, 카메라, 입력, 시각효과 |
| Dev-U (UI/UX) | `index.html`, `css/style.css`, `js/chart.js`, `js/ui.js`, `js/app.js` | 레이아웃, HUD, 흐름 차트, 컨트롤 |
| QA (별도 팀) | `qa/**` | 프로덕션 파일 수정 금지, 리포트/테스트만 |

다른 담당 파일을 수정하지 말 것. 계약 변경이 필요하면 해당 담당에게 세션으로 요청하거나 Lead에게 보고.
`js/config.js`는 Lead 소유. Dev-S만 밸런스 수치(ERAS.minTech, INTERVENTIONS.cost, PROVIDENCE_*)를 조정할 수 있으며, 변경 사실을 최종 보고에 적는다.

## 디자인 방향

- 제품명: **세계의 흐름** / 부제: *문명 관찰 연대기*
- 컨셉: 고지도(antarctic atlas)와 현대적 데이터 시각화의 결합. 깊은 먹빛 청록 배경, 따뜻한 금빛 액센트, 세리프 제목 + 산세리프 본문.
- 1순위는 "살아있는 세계 지도". 탑뷰, 대륙/바다/강/산맥, 문명별 반투명 영토와 또렷한 국경선, 수도 별표, 도시 라벨.
- 2순위는 "문명의 흐름" 스트림그래프(하단): 시간에 따라 문명별 인구/세력 비중이 흐르고, 문명이 사라지면 띠가 끝나며 새 문명이 시작된다.
- 3순위는 "연대기"와 "문명 카드". 사건 클릭 시 지도 포커스.
- 플레이어는 신이 아니라 관찰자: 제한된 "섭리" 자원으로 가끔 개입한다.
- 로딩 직후 설명 모달로 막지 말고, 이미 문명이 살아 움직이는 세계를 바로 보여준다. 도움말은 `?` 버튼으로 연다.
- 데스크톱(1440×900, 1280×720) 우선, 1024px 및 모바일(390px)에서도 깨지지 않고 기능 사용 가능해야 함.

## 파일/모듈 계약

### `js/config.js` (Lead 제공, import해서 사용)

Export:
- `WORLD_WIDTH` (168), `WORLD_HEIGHT` (104), `TICK_YEARS` (1), `BASE_TICKS_PER_SECOND` (2), `SPEED_OPTIONS` ([1,2,4,8])
- `MAX_ACTIVE_CIVS`, `INITIAL_CIVS`, `WARM_START_YEARS`
- `MAX_PROVIDENCE`, `START_PROVIDENCE`, `PROVIDENCE_REGEN`
- `TERRAIN` (enum), `TERRAIN_META` (id → `{key,name,color,shade,land,settle,food,defense}`)
- `ERAS` (`[{id,name,minTech,summary}]`), `getEraForTech(tech)` → era index
- `CIV_PALETTE` (`[{main,bright,dark,name}]`), `CIV_NAMES`, `CITY_NAMES`
- `INTERVENTIONS` (id → `{id,name,cost,target,color,desc,hint}`), `INTERVENTION_LIST` (표시 순서)
- `EVENT_META` (type → `{label,color}`), `EVENT_TYPES`
- `DEFAULT_SEED` (number)

### `js/rng.js` (Dev-W)

- `export class RNG { constructor(seed); next(); range(min,max); int(min,max); pick(arr); chance(p); shuffle(arr); fork(); }`
- `export function hashSeed(value)` — string/number → uint32
- `export function makeSeed()` — 브라우저/Node 모두에서 동작하는 새 시드 숫자

### `js/world.js` (Dev-W)

- `export function generateWorld(seed = DEFAULT_SEED)` → world 객체. 동일 seed → 동일 결과.
- `export function tileIndex(x, y)` → `y * WORLD_WIDTH + x`
- `export function isInside(x, y)` → boolean

`world` 형태:
```js
{
  seed, width, height, seaLevel,
  terrain: Uint8Array(W*H),        // TERRAIN 값
  elevation: Float32Array(W*H),    // 0..1
  moisture: Float32Array(W*H),     // 0..1
  temperature: Float32Array(W*H),  // 0..1
  suitability: Float32Array(W*H),  // 0..1, 바다는 0
  river: Uint8Array(W*H),          // 0=없음, 1..3=강 강도
  freshWater: Uint8Array(W*H),     // 1=강 또는 강 인접
  land: Uint8Array(W*H),           // 1=육지
  coast: Uint8Array(W*H),          // 1=육지이면서 바다 인접
  rivers: Array<{ points: [{x,y}], width: number }>, // 타일 좌표계의 강 폴리라인(렌더링용)
  landRatio: number                // 0.38~0.46 목표
}
```
품질 요건: 결정론적, 100~400ms 내 생성. 육지 비율 38~46%, 여러 대륙/내해, 산맥·사막·툰드라·숲·초원 다양, 강 8개 이상, 문명이 시작할 만한 비옥한 후보지(강/해안 인접) 다수. 가장자리가 전부 바다는 아니되 과도한 타일링 아티팩트 없어야 함.

### `js/simulation.js` (Dev-S)

```js
export class Simulation {
  constructor(world, options = {}) // { seed?: number, warmStartYears?: number } — 기본 world.seed 사용, warmStartYears 기본 WARM_START_YEARS
  world
  year                 // 현재 연도 (정수, 0부터 시작해 warm start 후 예: 90)
  version              // 지도/상태가 바뀔 때마다 증가하는 정수
  rng
  civs                 // Civ[] — id === 배열 인덱스. 사망 문명도 보존
  cities               // City[] — id === 배열 인덱스. 생존 도시가 원칙이며, 과거 폐허 도시는 호환용으로만 보존 가능
  events               // Event[] — 시간순(과거→최신), id 오름차순
  history              // HistoryPoint[] — 매 연도 스냅샷, year 오름차순
  ruins                // [{x,y,name,year,ownerName}] 레거시 폐허 목록(최대 60). 현 멸망 정책에서는 생성되지 않음
  providence
  maxProvidence
  providenceRegen

  tick(years = 1)                  // 1년 진행. version 증가. 사건은 events에 추가
  getActiveCivs()                  // 생존 문명 배열 (id 순)
  getCiv(id)                       // Civ | undefined
  getCity(id)                      // City | undefined
  getCivAtTile(x, y)               // 그 타일 소유 문명 또는 null (바다/무주지 null)
  getCityAtTile(x, y, radius = 1.6) // 클릭 좌표 근처 도시(생존) 또는 null
  getWarPairs()                    // [{ a, b, years, score }] — score>0이면 a가 우세, 진행 중 전쟁만
  getWarsOf(civId)                 // [{ enemyId, years, score, winning, losing }]
  getPower(civ)                    // 숫자 (UI/차트용 종합 국력)
  getInterventionValidity(toolId, target) // { ok, reason }
  intervene(toolId, target)        // { ok, message, event?, effects? } ; target = { x, y } (타일 좌표)
  getSummary()                     // { year, activeCivs, totalPop, totalCities, totalLand, topEra, wars, eraCounts }
}
```

`Civ`:
```js
{
  id, name, color: { main, bright, dark }, colorName,
  alive, bornYear, diedYear /* null */, causeOfDeath /* null */,
  capitalCityId, capitalX, capitalY,
  tech, culture, stability /* 0..100 */, era /* index */,
  inCrisis /* false | true — 분열 위기(안정도 < COLLAPSE_STAB) */,
  crisisYears /* 위기 지속 연수(비위기 0) */, recoveryCount /* 위기에서 재기한 횟수 */,
  goldenAgeUntil /* 연도, 없으면 -1 */,
  cityIds /* 생존 도시 id 배열 */, cityCount, pop, land, power,
  trait: { expansion, militarism, ingenuity, spirituality }, traitLabel /* 예: '상인 기질' */,
  peakPop, peakLand, peakPower,
  wars /* 현재 교전 중인 상대 id 배열 (파생 캐시) */,
  predecessorId /* null | 옛 civ id — 마지막 도시 시민 혁명으로 태어난 새 정권만 */,
  successorIds /* [] | 시민 혁명으로 태어난 새 정권 id 목록(단일) */,
  heirIds /* [] | 땅과 백성을 실제로 이어받은 문명 id 목록(시민 혁명의 새 정권). 생존 civ는 항상 [] */
}
```

`City`:
```js
{ id, ownerId, name, x, y, pop, foundedYear, alive, capacity, quality, isCapital? (파생 가능), lastOwnerId? }
```
도시 점령 시 `ownerId`가 바뀌고 `cityIds`·타일 소유권이 함께 이전. 문명 id는 재사용 금지.

**멸망/계승 정책 (정치체의 종말 ≠ 사회의 소멸 — v2.3 점진적 분열)**:
- 자연 실행에서 비정복 `_collapseCiv`/`_tryAbsorbCiv`(내란·대재앙 즉시 붕괴, 이웃 흡수, k=2~3 다중 후계)는 호출되지 않는다. 해당 분기는 레거시/직접 호출 호환용으로만 남아 있으며 자연 틱 호출 0을 테스트·QA가 검증한다.
- **분열 위기**: `stability < COLLAPSE_STAB`(24)이면 `inCrisis=true`, `crisisYears++`(안정 회복 시 감소). `_collapseGraceUntil` 동안은 위기 아님·카운터 0 유지. 위기 중 도시 불만 압력 +`UNREST_CRISIS`(12), 반란 쿨다운 7~13년(정상 25~35년).
- **봉기·도시 이탈**(`independence`): 활성 < `MAX_ACTIVE_CIVS`(24)일 때 불만 45 이상 도시 1개가 rebel 코호트 도착으로 새 문명(`legacy:false`, `predecessorId=null`, `founderLeader`, `popFactor 0.94~0.98`)으로 떨어져 나간다. 한 번에 정확히 1도시만 이탈하며 부모는 잔존한다. 부모는 안정 +`REBEL_RELIEF_STAB`(2), 남은 도시 불만 -`REBEL_RELIEF_UNREST`(4), 쇠퇴 시계 완화(`_renewedYear`)를 받는다. 상한 24에서 다도시 문명의 반란 코호트는 해산하며 즉시 붕괴로 대체하지 않는다.
- **재기**: 위기 중 `stability >= RECOVERY_STAB`(36)을 `RECOVERY_STREAK`(2년) 연속 유지하면 `inCrisis=false, crisisYears=0, recoveryCount++`, 안정 +4, 도시 불만 -6, 반란 쿨다운 정상화, `golden` 이벤트("재기 — …", importance 2)를 발생시킨다.
- **마지막 도시 시민 혁명**(`collapse`): 활성 수와 무관하게(상한 24 포함) 1도시 위기 문명의 rebel 코호트가 도착하면 옛 문명은 `alive=false, causeOfDeath='시민 혁명'`으로 멸망하고, 새 정권이 마지막 도시·영토·건물·인구(0.94~0.98)·문명 색을 계승한다(`predecessorId=옛 civ.id`, `successorIds=heirIds=[새 civ.id]`, `founderLeader`). 활성 수 -1+1로 동일하며 `collapse` importance 3만 발생한다(independence 중복 없음). 다도시 문명에는 적용되지 않는다.
- **정복 멸망**: 마지막 도시가 이미 정복자에게 넘어간 상태이므로 새 후계 없음. `alive=false, diedYear, causeOfDeath='정복'`, `successorIds=[]`, `heirIds=[]`.
- 활성 문명은 `MAX_ACTIVE_CIVS=24`(24색 팔레트와 1:1)를 넘지 않는다. 모든 경우 폐허 0, 죽은 도시 0, 무주지 증가 0, 옛 문명 소유 타일 0을 유지한다.

`Event`:
```js
{ id, year, type, title, text, civId?, cityId?, x?, y?, importance? /* 1..3, 기본 1 */, involved?: number[] /* 관련 civ id */,
  successorIds?: number[], heirIds?: number[] /* collapse 이벤트: 시민 혁명의 단일 새 정권. 정복 멸망은 없음/빈 배열 */ }
```
`type`은 `EVENT_META` 키 중 하나. `importance` 3은 세계적 사건(제국 멸망, 대전쟁, 새 시대 등)으로 연대기 강조/차트 마커에 사용.

`HistoryPoint`:
```js
{ year, totalPop, civs: [{ id, pop, land, cities, power }] } // 그 해 생존 문명만. history[0].year === 0
```
`sim.version`은 매 tick 및 intervene 성공 시 반드시 증가.

시뮬레이션 요구(밸런스):
- warm start 후 5~8개 문명이 각자 1개 수도, 뚜렷한 영토를 가지고 살아 있어야 하며, 이미 사건 연대기와 역사가 쌓여 있어야 함.
- 800~1500년 headless 실행 시: 도시/영토 확장, 시대 발전, 전쟁과 정복, 평화, 재앙/위기, 문명 분열·멸망, 새 문명 탄생이 반복되어 "흥망성쇄"가 뚜렷할 것. 특정 문명이 1000년 넘게 독점하지 않도록 과팽창/부패/위기 메커니즘 필요.
- 매년 전수 스캔으로 무거워지지 말 것(틱당 수 ms 이하 목표). 12,000틱 headless가 수 초 내 완료.
- 도시 점령/멸망/분열 시 타일 소유권(`sim.tileOwner`: Int16Array(W*H), -1=무주지, 그 외 civId)과 `cityIds`·`capitalCityId`·`civ.land/pop/cityCount`가 항상 일관됨. 렌더러는 `sim.tileOwner`를 읽는다.
- 섭리: `intervene` 성공 시에만 비용 차감. 실패 시 차감 없음. 매년 `providenceRegen`만큼 회복(최대치 클램프). warm start 중에는 충전하지 않거나 시작값 유지.
- 도구 효과(초기값, 밸런스 조정 가능):
  - `bless` (축복, cost 18): 대상 문명 30년 풍요(성장/수용력 보너스) + 안정 +6. 연대기/`intervene` 사건 기록, 효과음 대신 시각효과용 `effects` 힌트 제공 가능.
  - `reveal` (계시, cost 30): 기술 대폭 상승 + 문화 +18 + 안정 +8 + 20년 황금기. 시대로 도약하면 `era` 사건도 기록.
  - `peace` (중재, cost 16): 전쟁 중인 대상 문명의 모든 전쟁 종료. 전쟁 중이 아니면 invalid.
  - `calamity` (재앙, cost 26): 대상 영토에서 가장 가까운 도시(반경 12타일 내)에 재앙. 인구 25~30% 감소, 안정 -16, 10년간 수용력 저하, 대상 도시 불만 +`CALAMITY_UNREST_SPIKE`(25), 취약 문명은 분열 위기 진입/악화 및 반란 쿨다운 해제. 즉시 문명 붕괴/후계 없음. 사건 기록 및 "정국이 크게 흔들리고 있습니다" 메시지.
  - `seed` (씨앗, cost 40): 무주지·육지·적합도 0.35 이상·기존 도시와 거리 5타일 이상인 곳에 새 문명/도시 탄생.
- `intervene` 반환 `message`는 UI 토스트용 짧은 한국어 문장. 실패 사유도 한국어.
- `effects`는 `{ type: toolId, x, y, civId?, cityId?, radius? }` 형태를 권장(렌더러가 시각효과에 사용).

### `js/renderer.js` (Dev-R)

```js
export class MapRenderer {
  constructor(canvas, world, sim, options = {})
  // 공개 콜백(앱이 할당): onTileClick(tile, info), onTileHover(tile | null, info), onCameraChange({zoom, detailLevel})
  setSimulation(sim, world)   // 새 세계로 교체, 카메라 리셋, 레이어·상세 캐시 초기화
  setSelectedCiv(civId | null)
  setActiveTool(toolId | null) // 선택된 섭리 도구; 유효 타일 하이라이트/커서
  setShowLabels(show)
  setFitInsets({ top, right, bottom, left }) // 캔버스 CSS px 기준 fit 여백(오버레이 회피). fit 상태면 즉시 재배치
  focusOn(x, y, zoom = 1.1)   // 부드러운 카메라 이동(fit 기준 상대 배율)
  zoomBy(factor)              // 버튼용 (+/-)
  resetView()                 // 전체 지도 fit(inset 반영)
  handleEvents(events)        // 새 사건 배열을 받아 시각효과(운석/축복/계시/평화/전쟁 충돌/점령 등) 생성
  getDetailInfo()             // { level: 0|1|2, pxPerTile, buildings, people, buildingThreshold, peopleThreshold }
  detailLevel                 // 0=개요, 1=건물·밭·도로, 2=+사람 (cam.zoom px/tile 기준 9.2 / 13.4, 큰 화면은 fit 레벨 0 보정)
  resize()
  render(dt)                  // 매 프레임
  destroy()
}
```
- 고배율 상세 레이어: `cam.zoom`(px/tile)이 임계값을 넘으면 도시별 결정론적 건물 클러스터(시대별 30종 건축, 밭·도로·성벽·광장·부두·배·연기)와 주민/농부/경비병/상인/아이/뱃사공 피규어(화면 상한 300명)를 그린다. fit(개요)에서는 아무것도 그리지 않으며 레이블 계획도 동일하다. `prefers-reduced-motion`에서는 걷기·회전·연기 이동을 정지한다.
- 도시 pointerdown 시 캔버스로 포커스(`preventScroll`)해 지도 클릭 후 `Space` 단축키가 이전 버튼을 실행하지 않게 한다.
- 라벨은 도시/문명/오버레이/고배율 클러스터 영역을 통합 회피하며, 배치 계획은 카메라/버전/선택/크기 변경 시에만 재계산한다.
- 캔버스는 CSS 크기 100% 컨테이너에 맞추고 DPR 처리. `ResizeObserver`로 자동 대응.
- 마우스 드래그 팬, 휠 줌(커서 중심), 더블클릭/버튼 리셋은 선택, 터치 팬/핀치 지원 권장. 클릭(드래그 아님) 시 타일 좌표와 도시 hit 정보 전달.
- 지도 렌더링: 오프스크린에 지형 레이어(부드러운 업스케일 + 명암/산맥 셰이딩 + 해안 광택), 영토 오버레이(문명 색 반투명 + 점령지 경계), 국경선(문명 색, 바깥쪽 어두운 테두리), 강, 폐허, 전쟁 중 국경 충돌 표시, 도시 아이콘(수도는 별/왕관, 일반 도시는 점), 도시/문명 라벨(겹침 완화). 선택 문명은 국경 강조.
- 시각효과: 재앙(운석 낙하+충격파+화염), 축복(금빛 입자), 계시(확산되는 빛무리), 중재(평화의 파문), 씨앗(초록빛 발아), 전쟁(적색 교전 섬광), 정복(도시 함락 링). `handleEvents`에서 사건의 `type`/`effects`/`importance` 활용. 새 세계 로드 후 이전 효과 초기화.
- 활성 도구일 때: 대상 도시/영토 위에 미묘한 하이라이트, 유효하지 않은 타일 클릭도 앱에 전달되어 앱이 사유 토스트를 띄울 수 있어야 함.
- 성능: 60fps 목표, 매 프레임 전체 타일 재계산 금지. `sim.version` 변경 시에만 동적 레이어 재생성.
- 캔버스 텍스트도 한국어 가능(라벨). 색상은 `config.js`/문명 색과 조화. 지도 배경: 심해 `#081c28` 계열.

### `js/chart.js` + `js/ui.js` + `js/app.js` + `index.html` + `css/style.css` (Dev-U)

- `index.html`: `<script type="module" src="./js/app.js">`, 상대경로만 사용(GitHub Pages 프로젝트 페이지 `/repo/` 하위 경로에서 동작). 인라인 SVG 아이콘 적극 활용. 폰트 CDN은 선택.
- `js/app.js`: 부트스트랩, 메인 루프(rAF), 속도/일시정지, 새 세계(새 시드), 시뮬레이션↔렌더러↔UI 연결, 새 사건을 renderer.handleEvents로 전달, 토스트, 도움말 모달, 키보드 단축키(Space 일시정지, 1/2/3/4 속도, Esc 도구 해제, +/- 줌, F 전체지도).
- `js/chart.js`: `FlowChart` — 하단 "문명의 흐름" 스트림그래프(문명별 인구 비중 누적 영역, smooth, 색상은 civ.color, 사라진 문명은 자연 종료, 새 문명은 등장). 가로축 연도 눈금, 현재 연도 강조, 특별 사건(importance 3) 마커, 호버 시 해당 연도/문명 비중 tooltip, 선택 문명 강조. `update(sim, selectedCivId)` / `resize()` / `destroy()`.
- 레이아웃(권장): 상단 헤더(로고·부제 / 중앙 연도·시대·진행 표시 / 우측 섭리 자원·새 세계·도움말), 3열 워크스페이스(좌: 연대기 약 292px, 중앙: 지도 + 오버레이 + 하단 도구 독, 우: 문명 순위/선택 문명 카드 약 328px), 하단 전체 폭 타임라인(운송 컨트롤 + 스트림그래프 약 168~190px). 1280 이하에서 열 폭 축소, 980 이하에서는 패널을 토글/드로어/스택 등으로 접근 가능하게. 390px 모바일에서도 지도·재생·도구·연대기·문명카드 접근 가능.
- 지도 위 오버레이: 좌상단 지도 모드/범례 토글, 우상단 줌 +/-/전체보기, 활성 도구 힌트 배너(취소 버튼), 호버 툴팁(도시/문명/지형), 토스트. 도구 독: 5개 버튼(축복/계시/중재/재앙/씨앗) + 비용 + 섭리 부족/비활성 상태 명확. 도구 클릭 → 지도 클릭 유도, 유효하지 않으면 사유 토스트.
- 연대기: 최신순, 아이콘/색상 점, 연도, 제목+설명(간결), 중요 사건 강조, 필터 칩(전체/전쟁/번영/재앙/흥망 등), 클릭 시 해당 위치로 지도 포커스 + 관련 문명 선택. 새 사건 시 부드럽게 등장.
- 우측: 기본 "세계 총람"(생존 문명 순위, 인구/영토/국력, 시대 분포, 전쟁 현황) + 문명 선택 시 상세 카드(이름, 기질, 시대, 수도, 인구, 도시, 영토, 기술/문화/안정 바, 전쟁 상대, 도시 목록, 최근 사건, 선택 해제). 카드에서 해당 문명 수도로 포커스.
- 연도 표기: `제 N년` (year 0 = 태초). 연대기/툴팁도 동일. 큰 수 한국어 축약(예: 1.2만, 340만).
- 접근성: 버튼 `aria-label`/`title`, 키보드 포커스 스타일, 명암 충분. 애니메이션 과다 금지(prefers-reduced-motion 존중).
- 도움말 모달: 게임 목적, 조작법, 5가지 섭리 도구, 단축키 안내. 처음부터 모달로 가리지 않음.

## 이벤트/상태 연결 흐름

`app.js`가 소유:
1. `world = generateWorld(seed)`, `sim = new Simulation(world, { warmStartYears })`, `renderer = new MapRenderer(canvas, world, sim)`.
2. 매 프레임: 누적 시간만큼 `sim.tick()` (속도 배율), 새 사건은 `eventCursor`로 추적해 `renderer.handleEvents(newEvents)`, UI 연대기/토스트 갱신. `renderer.render(dt)`.
3. 지도 클릭: renderer `onTileClick(tile)` → 활성 도구 있으면 `sim.intervene(toolId, tile)` (또는 `getInterventionValidity`로 사전 안내), 없으면 타일 소유 문명 선택/해제. 결과 토스트.
4. UI 갱신은 매 프레임 전체 DOM 재생성 금지. 연대기는 새 사건만 prepend, 우측/헤더/차트는 필요 시(틱/선택 변경) 갱신.
5. `sim.version`은 tick/성공적 intervene 때 증가. 렌더러/UI 캐시 갱신 트리거로 사용 가능.

## QA 팀

- 프로덕션 파일을 수정하지 않는다. `qa/` 아래 테스트 스크립트, 리포트, 스크린샷만 생성.
- Logic QA: Node headless로 여러 시드 800~1500년 실행, 불변식/밸런스/성능/섭리 검증 → `qa/logic-report.md`.
- Browser QA: 로컬 정적 서버 + 실제 Chrome/Playwright로 데스크톱/모바일 스크린샷, 콘솔 오류, 핵심 상호작용(재생/속도/도구 5종/새 세계/연대기 클릭/문명 선택/차트 호버/도움말) 검증 → `qa/browser-report.md` + `qa/screenshots/`.
- 발견 이슈는 심각도/재현 절차/기대-실제로 정리. 수정은 해당 Dev가 수행하고 QA가 재검증.

## 6. 실제 행위자 계층 (v2.0 — 상세 계약은 `AGENT_SYSTEM.md`)

기존 거시 시뮬레이션(도시·인구·기술·시대·외교·안정도·후계/흡수) 위에 **실제 상태를 가진 건설·인프라·코호트·군단·반란 계층**이 추가되었다. 상세 스키마·규칙·튜닝은 `AGENT_SYSTEM.md`를 단일 계약으로 한다.

- **Simulation 추가 상태**: `sim.buildings`(8종 실제 건물, `building/active/damaged/ruined`, 공사·복구 진행률, 실제 위치), `sim.roads`(도시 간 도로, `building/active`, 소유 동기화), `sim.cohorts`(builder·merchant·rebel), `sim.armies`(실제 원정 군단: 행군→공성/전투→점령/퇴각→귀환), `sim.battles`, `sim.agentStats`(rebellions·revolutions 등). 도시: `unrest/unrestReasons/underSiege/capturedYear`. 문명: `trade/founderLeader/inCrisis/crisisYears/recoveryCount`. 조회: `getBuilding/getRoad/getCohort/getArmy/getBattle/getEntityDetails(kind,id)`.
- **Phase 1 — 건설·도로·생활**: 건물 8종(`BUILDING_TYPES`: housing·market·temple·walls·aqueduct·academy·harbor·workshop)이 실제 수용력·성장·연구·문화·안정·불만·방어·공사속도·교역에 영향을 준다. 건물·도로 공사에는 builder 코호트가 현장으로 이동해 작업을 가속하고, 시장/항구 도시에서는 merchant 대상이 도로를 왕복하며 실제 교역 효과를 만든다. 재앙·점령·재난은 건물을 손상/폐허로 만들고 자동 복구된다.
- **Phase 2 — 실제 군단 전쟁**: 기존의 즉시 정복을 제거했다. `war.score`가 임계치에 도달하면 `_launchCampaign`이 인구를 차출해 실제 군단을 창설하고 A* 경로로 행군시킨다. 도착하면 Battle을 만들고 매년 공성/전투 라운드(성벽·인구·시대·안정도 방어, 도시 피해)를 진행하며, progress가 차면 `_conquerCity(..., army)`로 실제 점령한다. 약화/교착 시 퇴각, 평화/멸망 시 귀환·정리. 점령 이벤트에는 장군/군단 이름이 들어간다.
- **Phase 3 — 불만·반란·복구**: 무작위 `_checkIndependence` 자연 호출을 제거하고, 도시별 `unrest`(전쟁·수도 단절·정복지·과밀·재앙·안정도·국가 위기, 사원·시장·학당 등으로 경감)를 계산한다. 불만이 높은 도시로 rebel 코호트(지도자 포함)가 행군해 도착하면 그 도시 하나가 새 문명으로 떨어져 나간다(`independence` "봉기 — …", `founderLeader`). 자연 실행의 내란·대재앙 즉시 붕괴/이웃 흡수는 제거되고 점진적 이탈·재기·마지막 도시 시민 혁명으로 대체된다(§8).
- **Renderer 추가**: 실제 `sim.buildings`(타입·시대·상태별 랜드마크/비계/손상/폐허), `sim.roads`(흙길/포장/철도/공사), `sim.cohorts`(인부·상인·반란 민병대), `sim.armies`/`sim.battles`(개요에서도 보이는 군단 마커·경로, 고배율 병사/공성 연출), `underSiege`/`unrest` 표식. `info.entity={kind,id}`, `setSelectedEntity`, `getVisibleEntities`, 스무스 위치 보간. 기존 fit/라벨/이펙트/인셋/상세 레이어 위에 통합.
- **UI 추가**: 지도에서 건물·도로·코호트·군단·전투를 클릭하면 우측 `#entity-view` "관찰 대상" 인스펙터에 `sim.getEntityDetails`의 실제 상태(제목·상태·진행률·수치·설명)를 표시하고 "위치로 이동"/"이 문명 관찰"/"총람으로" 동작. 도구 활성 중에는 기존 도구 개입이 우선. 호버 툴팁도 엔티티 요약을 표시.
- **배포**: 기본 브랜치 `master` 푸시 시 `.github/workflows/static.yml`이 런타임 파일만 `_site`로 모아 GitHub Pages에 배포한다(`.github/workflows/pages.yml`은 `main`/수동용 대체 워크플로). QA 산출물은 배포물에 포함되지 않는다.
- **QA (v2.0)**: 로직 QA 154 체크(3,200시드 스윕, 34,400틱 불변식, 자연 감사·성능·밸런스, `--strict` exit 0), 브라우저 QA 73 테스트(실제 건물/도로/상인/군단/공성/점령/반란/인스펙터/모바일 포함, exit 0). 결과는 `qa/logic-report.md`, `qa/browser-report.md`.

## 7. 세계 유형·도시 중심 영토·월경지 (v2.1)

### 7.1 세계 유형(archetype)
- `generateWorld(seed = DEFAULT_SEED, options = {})`: `options.archetype` = `'classic' | 'pangaea' | 'archipelago' | 'twin' | 'fractured' | 'random'`. 미지정/무효는 `classic`. **`generateWorld(seed)`/classic은 기존 출력과 비트 단위 동일**(기존 시드·시뮬·QA 재현성 보존). `'random'`은 `hashSeed("world-archetype:"+seed) % 5`로 결정론적 선택.
- 반환 world에 `archetype`, `archetypeName`, `archetypeDesc` 추가. 유형 메타는 `js/config.js`의 `WORLD_ARCHETYPES`/`WORLD_ARCHETYPE_BY_KEY`.
- 5종 형태: classic(중앙+서/북동/남동 4대륙), pangaea(초대륙+동쪽 2대륙), archipelago(큰 섬 5~6+중소 섬 다수, landRatio 0.389~0.401), twin(동서 거대 2대륙+중앙 바다+극지 중대륙), fractured(중앙 내해를 둘러싼 4방향 대륙). 모든 유형이 동일 게이트(landRatio 0.38~0.46, 큰 육지 ≥350 3개 이상, 강 ≥8, 지형 14종, 후보지, 결정론)를 통과하며 유형별 재시도·안전 폴백은 형태를 유지한다.
- 앱 부팅/URL: `?seed=<값>&world=<key>`(별칭 `archetype`, `world`로 정규화). seed만 → classic, world만 → 랜덤 seed+지정 유형, **둘 다 없음 → 랜덤 seed+랜덤 유형**. `새 세계`는 새 시드+직전과 다른 유형. URL을 복사하면 같은 세계·유형이 재현된다. 총람 `.ov-foot`에 `[data-ov="worldType"]`·`[data-ov="seed"]` 표시.

### 7.2 도시 중심 연결 영토 (`js/simulation.js`)
- 불변식: `tileOwner[i] >= 0`인 모든 타일은 살아있는 도시 c의 소유(`cityTile[i]===c.id`, `tileOwner[i]===c.ownerId`, 육지)이고, 도시 c의 영토는 중심 타일을 포함한 8방향 연결 집합이다. `city.tiles`/`civ.land` 정확, 고립·월경지 타일 0, 살아있는 도시 중심 타일은 어떤 경우에도 보존.
- `city.influenceTarget = clamp(round(8 + sqrt(pop)*0.65 + era*5 + activeBuildings*2 + (isCapital?6:0) + clamp((stability-50)*0.08,-4,4)), 10, 150)`. 매년/변경 시 갱신.
- 확장: 도시별 `_expAcc` 예산, 자기 영토에 8방향 인접한 미소유 육지만, 지형/거리/구멍메우기 점수, 성장 반경 `2+sqrt(tiles)*1.4`, `tiles>=influenceTarget`이면 중단, 연 최대 2타일. 문명 프런티어 전역 무작위 확장 폐기.
- 축소: 한도 초과 시 BFS 최대거리 잎부터 연 최대 `max(1, ceil(tiles*0.05))` 제거(연결 유지·중심 보존). 이탈 타일은 인접 같은 문명 도시가 한도·반경 내이면 합류, 아니면 무주지. 포위(`underSiege`) 중에는 연 최대 `min(8,max(1,ceil(tiles*0.08)))` 축소하며 인접 공격자 도시가 한도·반경 내이면 합류, 아니면 무주지. 함락 연도에는 축소 보류.
- `_normalizeTerritories()`(전체 정리: 중심 보호, 잘못된 소유/도시/물 타일 수정, 도시별 연결 조각 병합/방출, 카운터·월경지 재계산)을 소유 변경 직후·20년마다 수행하고 매년 증분 정리. `_conquerCity`는 남은 영토 전체를 승자에게 이전. 분열 이탈·시민 혁명·정복도 도시별 연결 영토를 그대로 이전한다. `_syncRoads`는 영토 병합 후 문명당 `building` 도로가 최대 1개가 되도록 초과분을 제거한다.

### 7.3 월경지 (`city.isExclave`)
- 각 문명의 자기 영토 8방향 연결 컴포넌트 중 수도가 속한 본토 밖의 도시는 `isExclave=true`(수도·단일 도시 문명은 false). 영토 정리/확장/축소/점령/수도 변경 시 재계산되며 재연결 시 해제.
- 불만 가중: `_tickUnrest`에서 월경지 도시 +15(활성 항구 보유 시 +9, 손상·폐허 항구는 미경감). `unrestReasons` 첫 줄에 `'월경지 — 통제 어려움 +15'`/`'월경지(항구) — 통제 어려움 +9'` 노출. 반란 후보 점수 `unrest + (isExclave ? 8 : 0)`(임계값 `UNREST_THRESHOLD` 45). 문명 안정도 드리프트 월경지당 0.075/년(최대 0.75/년).

### 7.4 QA (v2.3 최종)
- 로직 QA v2.3: **164/164 하드 체크 통과 (`--strict`, exit 0)**, Critical/High/Medium 0, Low 5·Info 2. classic 불변(312시드 mismatch 0), 유형 5종×60시드 게이트 0 실패, 34,400틱 연결 영토/월경지 독립 BFS 감사(도시 검사 4,448,564회) 위반 0, `_syncRoads` 도로 상한 유지, 점진적 분열·재기·시민 혁명 통제 시나리오 (a)~(h), 자연 실행 붕괴 1,725=정복 1,647+시민 혁명 78(흡수·k2/3·비정복 legacy 0), 도시 이탈 1,837건 전부 단일 도시, 위기 855/재기 757, `qa/logic-report.md`.
- 브라우저 QA v2.3: **80/80 통과(exit 0)**, High/Medium 0, 신규 정책 결함 0. `CRISIS-01`(위기 배지/순위 칩, 670년 1도시 이탈→682년 재기, 827년 시민 혁명 카이로스→아케론, 상한 24), `CARRY-01`(이탈·재기·혁명 후 영토/인스펙터/차트/모바일 회귀), 기존 세계 유형 5종·무작위 첫 방문·연결 영토·월경지·건설·군단·반란·인스펙터 검증, `qa/browser-report.md`.
- 알려진 잔여: 24 상한 체류 27.6%(5,000년 31~60%)·정착 포화·씨앗 제한, 5,000년 최대 `crisisYears` 104년(상한 위기 정체), 1타일 도시 약 2.1%, 사건 밀도, 성능 꼬리(p99 4.6ms), 공사 현장 외 밀집 가림(B7-02/05) 등은 비차단.

## 8. 점진적 분열·재기·시민 혁명 (v2.3)

- **동기**: 기존 `_checkCollapse`가 확률 한 번으로 문명 전체를 1~3개 후계 국가로 분열시키거나 이웃에게 흡수시키던 즉시 붕괴를 제거했다. 사용자 피드백("불만이 심한 도시부터 조금씩 반란으로 떨어져 나가며 나라가 작아져야 하고, 수급을 잘하면 재기할 수 있어야 한다")을 반영한 모델이다.
- **핵심 필드/상수**: `civ.inCrisis`, `civ.crisisYears`, `civ.recoveryCount`, `agentStats.revolutions`. `COLLAPSE_STAB=24`, `RECOVERY_STAB=36`, `RECOVERY_STREAK=2`, `RECOVERY_STAB_BONUS=4`, `RECOVERY_UNREST_RELIEF=6`, `CRISIS_PEACE_RECOVERY_BONUS=0.4`, `CRISIS_DECLINE_RELIEF=0.35`, `UNREST_CRISIS=12`, `REBEL_CRISIS_COOLDOWN_MIN/MAX=7/13`(정상 25/35), `REBEL_RELIEF_STAB=2`, `REBEL_RELIEF_UNREST=4`, `REBEL_RENEWAL_RELIEF=60`, `CALAMITY_UNREST_SPIKE=25`, `CALAMITY_CRISIS_BOOST=2`, `MAX_ACTIVE_CIVS=24`, `CIV_PALETTE` 24색. 레거시 `REBEL_STAB_HIT=7`·`CAP_PRESSURE_*`·`CALAMITY_COLLAPSE_STAB`는 미사용/호환용.
- **틱 순서**: 8) `_tickCivSociety`에서 안정도·쇠퇴·황금기·위기/재기 판정(`_checkCollapse`는 위기 관리만 수행), 9) `_tickUnrest`+`_tickRebellions`에서 불만·반란 코호트 스폰/도착(1도시 이탈 또는 1도시 시민 혁명). 정복은 `_tickArmies`의 함락 시 `_collapseCiv(civ, '정복')`만 호출한다.
- **이벤트**: `independence`("봉기 — …", importance 2/3) = 단일 도시 이탈. `collapse` importance 3 = 시민 혁명("멸망 — … 시민 혁명으로 …", `successorIds=heirIds=[newId]`) 또는 정복 멸망(계승 없음). `golden` importance 2 = 재기("재기 — …"). 새 이벤트 타입은 없다.
- **UI**: 문명 카드 `.civ-badge.is-crisis`("분열 위기"/"분열 위기 · N년째", 전쟁→위기→황금기 순), 총람 순위 `.rank-crisis`("위기" 칩, title/aria-label). `inCrisis !== true`면 미표시.
- **불변식/검증**: `tests/simulation.test.mjs` 78개(점진적 위기→1도시 이탈→재기 통제 시나리오, 1도시 시민 혁명, 상한 24 시민 혁명·다도시 비적용, 12시드×1,200년 자연 회귀), `tests/world.test.mjs` 226 체크 유지. QA-L v2.3 164/164(`--strict` exit 0), QA-B v2.3 80/80(exit 0).

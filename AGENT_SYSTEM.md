# 살아있는 세계 — 건설·인프라·코호트·군단·반란 계약서 (Lead-owned)

사용자 요청: "확대하면 보이는 건물·사람이 장식이 아니라 실제로 건설·이용·전쟁·점령·반란을 수행해야 한다."
기존 거시 시뮬레이션(문명·도시·인구·기술·시대·외교·안정도·멸망/계승)은 유지하고, 그 위에 **실제 상태를 가진 미시 행위자 계층**을 추가한다. 모든 시각 요소는 시뮬레이션 상태에서 파생된다.

| 담당 | 파일 | 비고 |
|---|---|---|
| Lead | `AGENT_SYSTEM.md`, `js/config.js`, `README.md`, `ARCHITECTURE.md` | 계약/공통 상수/문서 |
| Dev-S (시뮬레이션) | `js/simulation.js`, `tests/simulation.test.mjs` | 1·2·3단계 핵심 규칙 |
| Dev-R (렌더러) | `js/renderer.js` | 실제 건물·도로·코호트·군단·전투·반란 시각화 + 엔티티 히트테스트 |
| Dev-U (UI) | `js/app.js`, `js/ui.js`, `js/chart.js`(필요 시), `index.html`, `css/style.css` | 관찰 대상 인스펙터, 클릭/호버 연결, 도움말 |
| QA-L / QA-B | `qa/**` | 개발과 분리된 독립 검증 (프로덕션 수정 금지) |

기존 계약(`ARCHITECTURE.md`)은 유지된다. 아래는 **추가(additive)** 필드/메서드/규칙이다. 기존 `tick(years)`는 연 1회 거시 처리 + 그 안에서 행위자 시뮬레이션을 수행한다(연중 마이크로 스텝을 내부에서 시뮬레이션해도 되며, 연도/`history`/`events`/`version` 계약은 그대로).

---

## 1. 시뮬레이션 계약 (Dev-S)

### 1.1 새 상태 (Simulation 인스턴스 필드)

```js
sim.buildings = []     // Building[] — 실제 건물/공사 현장
sim.roads = []         // Road[] — 실제 도로 구간
sim.cohorts = []       // Cohort[] — 실제 이동/작업 행위자 (인부·상인·반란 민병대)
sim.armies = []        // Army[] — 실제 원정 군단
sim.battles = []       // Battle[] — 진행 중 공성/전투
sim.agentStats = {
  buildingsCompleted: 0, buildingsDamaged: 0, buildingsRepaired: 0,
  roadsCompleted: 0, caravanTrips: 0,
  campaigns: 0, campaignsWon: 0, campaignsLost: 0, citiesStormed: 0,
  rebellions: 0,
}
```
City 추가 필드:
```js
city.unrest = 0..100          // 도시 불만 (매년 갱신)
city.unrestReasons = []       // [{ label, delta }] 또는 문자열 배열(최대 4, 인스펙터 표시용; 문자열 권장)
city.underSiege = null | { attackerCivId, armyId, leaderName, progress }
city.capturedYear = null | number
```
모든 civ 생성 경로에 추가(선택): `civ.trade = 0` (누적 교역 실적; 시장/항구/도로/대상 도착으로 증가).

#### Building
```js
{
  id, cityId, civId, type,            // type ∈ BUILDING_TYPES key (config.js)
  name,                               // config의 한글 이름 (시대별 별칭 가능)
  x, y,                               // 타일 좌표계 실수(중심 = 정수 + 0.5). 서로 겹치지 않는 고유 위치
  tx, ty,                             // 정수 타일 인덱스(x=floor(x), y=floor(y))
  status: 'building' | 'active' | 'damaged' | 'ruined',
  progress: 0..1,                     // building일 때 공사 진행률
  yearsTotal,                         // 계획 공사 연수(표시용)
  builtYear: null | number,           // 최초 완공 연도
  hp: 0..100, maxHp: 100,
  eraStyle?                           // 완공 당시 시대(없으면 civ.era 사용)
}
```
- 도시당 건물 type은 최대 1개. 시작 도시는 `housing` active 1개 + 시대에 맞는 1개(여명기 temple, 고대 이후 market 등)를 보유. 새 도시 설립 시 `housing` active를 지급(또는 건설 시작).
- 건물 수 상한: `min(8, 3 + floor(civ.era / 2) + (수도 ? 1 : 0))` 정도. 도시마다 동시에 진행 중인 `building`은 최대 1개.
- 자동 건설: 매년 각 도시에 대해 진행 중 프로젝트가 없으면 (1) `damaged`/`ruined` 건물이 있으면 그것을 복구 프로젝트(`status='building'`, progress=0)로 전환, (2) 아니면 상한 내에서 필요도 높은 type을 선택해 새 `building` 생성. 위치는 도시 타일 근처의 **자기 도시 영토**(`cityTile===city.id`)의 육지 타일 중 물/산맥/설원/다른 도시 중심을 피해 결정(결정론적 해시/RNG). 도시 영토가 좁으면 인접 육지(무주지/자기 문명) 허용, 그래도 없으면 도시 중심 주변 오프셋(단, 바다 타일 금지).
- 공사 진행: 기본 `~0.32/년`(약 3년), 시대·작업장(active) +25%, 도로 연결 +10%, 축복/황금기 +15%, 전시 -20% 정도. 해당 프로젝트에 배정된 `builder` 코호트가 현장에 도착해 `working` 상태이면 추가 가속(+35%). 완료 시 `active`, hp=100, builtYear=year, `agentStats.buildingsCompleted++`, 연대기 `city` 이벤트(importance 1, "도시에 시장 완공" 등; 과도한 도배 금지—중요 건물/도시당 첫 완공 위주로 조절 가능).
- `damaged`: 효과 50%, `ruined`: 효과 0%, `building`: 효과 0%. 효과는 `_capacityFor`/`_tickCivEconomy`/`_tickCivSociety`/방어 계산에 실제 반영. 예:
  - housing: 수용력 ×(1+0.06×f)
  - aqueduct: 수용력 ×(1+0.04×f), 재앙 수용력 저하 완화(calUntil 중 capacity 배율 0.65→0.65+0.12×f 등)
  - harbor(해안 도시만): 수용력 ×(1+0.04×f), 기술·문화 gain +3%×f, 교역
  - market: 기술·문화 gain +4%×f(도시별 또는 문명 합산 상한), `civ.trade` 및 상인 코호트
  - temple: 문화 gain +8%×f, 안정도 target +2×f(최대 1개 도시 기준; 여러 도시면 합산 상한), 도시 unrest -8×f
  - academy: 기술 gain +9%×f, 도시 unrest -3×f
  - walls: 도시 방어력 +35%×f (아래 1.4)
  - workshop: 그 도시 공사 속도 +25%×f, 기술 gain +4%×f, 교역
  (f = active 1, damaged 0.5, building/ruined 0; 수치는 Dev-S가 밸런스 테스트로 조정 가능하되 실제 효과가 인스펙터/테스트에서 확인되어야 함.)

#### Road
```js
{
  id, civId, fromCityId, toCityId,
  ax, ay, bx, by,           // 양 끝 도시의 타일 중심 좌표 (from.x+0.5 등)
  length,                   // 타일 거리
  status: 'building' | 'active',
  progress: 0..1, yearsTotal, builtYear: null | number
}
```
- 같은 생존 문명의 살아있는 두 도시를 연결. 거리 `≤ 12`타일, 기존 도로(같은 쌍) 없음. 직선 경로의 샘플(25/50/75%)이 바다면 제외(바다 건너 도로 금지; 해상 교역은 항구가 담당). 도시당 도로 수 제한은 두지 않되 문명당 동시 `building` 도로 최대 1개, 전체 도로는 도시 수 규모로 자연 제한.
- 매년 도로 건설 후보가 없으면 가장 가까운 (연결 도시/수도 ↔ 미연결 도시) 쌍을 골라 착공. 공사 속도 ~0.4/년(2~3년), `builder` 코호트(도로 중간 지점 또는 from 도시 출발)가 working이면 +35%. 완료 시 `active`, `agentStats.roadsCompleted++`, `city` 이벤트(importance 1, "두 도시를 잇는 도로 개통").
- 도로 효과(실제): 양 끝 도시(또는 도로에 연결된 도시)는 기술·문화 성장 +6%, 성장 +4%, 교역. `civ.trade` 증가. 상인 대상의 이동 경로가 되고, 행군 속도 보너스.
- 소유권 동기화: 매년(또는 도시 이전 시) 양 끝 도시의 생존·소유자가 다르면 도로 제거(또는 양 끝이 같은 새 소유자가 되면 `civId` 갱신). 도로가 사라지면 관련 builder/merchant 코호트도 정리.

#### Cohort (실제 행위자)
```js
{
  id, kind: 'builder' | 'merchant' | 'rebel',
  civId, homeCityId,
  targetCityId?, targetBuildingId?, targetRoadId?,
  leaderName?,                  // rebel: 반란 지도자 이름
  label,                        // 예: '인부', '상인 대상', '반란 민병대'
  cargo,                        // '자재' | '곡물' | '포도주' | '직물' | '도자기' | '무기' | null
  count,                        // 대표 인원(표시/효과용)
  figures,                      // 2..6 (렌더링 피규어 수)
  x, y,                         // 현재 타일 좌표계 실수(중심 = +0.5)
  path: [{x,y}, ...],           // 이동 경로(도시 중심/현장). 마지막 점이 목적지
  speed,                        // 타일/년
  state: 'travel' | 'working' | 'returning',
  yearsLeft,                    // working 잔여 연수(인부) 또는 0
  phase,                        // 0..1 결정론적 위상(걷기 위상용)
  missionDone?: false
}
```
- 이동 헬퍼: 매년(또는 마이크로 스텝) `speed`만큼 path를 따라 이동. 목적지 도달 시 kind별 처리.
- **builder**: 건물/도로 프로젝트 착공 시 해당 도시에서 1개 스폰(figures 2~4, count 20~80, cargo '자재'). 현장(`building.x,y` 또는 도로 중간점)으로 이동 → 도착 시 `state='working'`(현장 공사 가속 +35%, working 코호트가 해당 프로젝트에 살아있는 동안) → 프로젝트 완료/취소 시 `state='returning'`, path를 도시 중심으로 되돌아 도착하면 제거. 인부가 없어도 공사는 진행되며, 인부는 가속·시각적 실체.
- **merchant**: 시장/항구(active) 보유 도시 중 active 도로로 연결된 도시에서 확률적으로 스폰(도시당 1개, 전체 상한 40~60). 출발 도시 ↔ 도착 도시를 도로 직선 경로로 왕복(`state='travel'`, 도착 시 반대편으로 반환점, `homeCityId/targetCityId` 교체, `cargo` 순환). 목적지 도착 시 실제 교역 효과: `civ.trade += 1~2`, `civ.tech += 소량`, `civ.culture += 소량`, 도착 도시 인구 소폭 증가(수용력 내), `sim.agentStats.caravanTrips++`. 도로/도시 소유 변경으로 경로 상실 시 제거. 렌더러가 대상/낙타·수레를 그림.
- **rebel**: 아래 1.5 참조. `leaderName`, `figures` 4~6, `cargo='민병대'`, `label='반란 민병대'`, state travel/working(점거). 도시 외곽(반경 2~4타일의 같은 문명 영토 또는 인근)에서 스폰해 대상 도시 중심으로 행군.
- 코호트는 문명 멸망/흡수 시 정리(소속 도시가 사라지면 builder/merchant 제거, rebel은 유지하되 대상 도시 소유가 바뀌면 해산). 매년 유효성 검사.

#### Army / Battle (실제 전쟁)
```js
// Army
{
  id, civId, name,                 // 예: '제1군단'
  leaderName,                      // LEADER_NAMES에서 선택
  targetCivId, targetCityId, homeCityId,
  warKey,                          // war pairKey
  strength,                        // 현재 병력(정수, 실제 인구에서 차출)
  initialStrength,
  morale: 0..1,                    // 0.5~1.0
  x, y,                            // 현재 타일 좌표계 실수
  path: [{x,y}, ...],              // 남은 경로 또는 전체 경로
  pathIndex,                       // 현재 향하는 waypoint 인덱스
  state: 'marching' | 'sieging' | 'returning',
  battleId: null | number,
  createdYear, figures,            // 4..8
}
// Battle
{
  id, armyId, attackerCivId, defenderCivId, cityId,
  x, y, progress: 0..1, years: 0,
  atkStart: number, defStart: number
}
```
- **추상 즉시 정복 제거**: `_tickWars`에서 `_tryConquest`/직접 `_conquerCity` 호출을 없애고, `war.score`가 `TUNING.CONQUEST_SCORE`에 도달하면 `_launchCampaign(winner, loser, war)`로 **실제 원정군**을 창설한다. 전쟁 점수는 기존처럼 전략적 우세를 나타내며, 실제 도시 함락은 군단이 도시에 도달해 공성/전투에서 이겨야만 일어난다.
- `_launchCampaign`:
  - 대상은 `_pickConquestTarget(winner, loser, war)`로 선정. 없으면 false.
  - 이미 해당 전쟁 방향으로 활동 중인 군단(`warKey`, `civId===winner.id`)이 있거나, 해당 문명의 현역 군단이 2개 이상이면 false(점수가 임계치 근처에서 대기). 전쟁 `endBy`를 충분히 연장(`max(endBy, year+10)`)하고, 활성 원정이 있는 동안 `_tickWars`의 평화 판정은 보류(점수가 임계치 위로 더 오르지 않게 캡).
  - 출발 도시 = target과 가장 가까운 winner의 도시. 인구 차출: `levy = clamp(round(src.pop * 0.16 + civ.era*15 + 25), 30, 350)`, `src.pop = max(30, src.pop - levy*0.85)`; `army.strength = levy`(또는 +α), `figures = clamp(round(strength/35), 4, 8)`.
  - 경로: 8방향 타일 A*(또는 동등 최단 경로). 모든 타일 통과 가능(육지 비용 1, 숲/구릉 1.3, 산맥 1.7, 바다 2.2). 경로는 타일 중심 좌표 배열. 도로 근접 시 이동 속도 보너스(+70%).
  - `army.speed`: 육지 기본 2.2타일/년, 시대 보정 +0.1×era, 산맥/바다 1.2~1.4, 도로 근처 +0.8. 도시 간 거리 5~15타일이면 2~6년 행군.
  - 이벤트 `war` (importance 2): "장군 {leaderName}, {strength}명의 군단을 이끌고 {targetCity.name}(으)로 행군하다" 계열. 과도한 중복 금지(원정당 1회).
  - `sim.agentStats.campaigns++`.
- **행군**: 매년 `_tickArmies`에서 경로를 따라 이동. 목표 도시가 사라졌거나 소유가 바뀌면 같은 적 문명의 다른 도시로 재조준(없으면 귀환). 아군/중립 도시는 통과.
- **공성/전투**: 목표 도시에 도달하면 `Battle` 생성, `army.state='sieging'`, `city.underSiege = { attackerCivId, armyId, leaderName, progress }`.
  - 매년 전투 라운드: 공격력 `atk = army.strength * (0.6+0.4*morale)`; 수비력 `def = 28 + sqrt(city.pop)*1.7 + era*18 + (walls active ? (30 + 45*0.35... 실제 도시 방어 배율) : 0) + 안정도 보정`. walls active는 수비력 ×1.35(또는 +35%)로 반영.
  - `army.strength -= max(2, def * (0.07~0.11) * rand)`; 도시 피해: `city.pop = max(30, city.pop - (3~6 + atk*0.02))` (민간 피해/포위); `battle.progress += (atk/(atk+def)) * (0.34~0.44)`; `battle.years++`; morale 소폭 변동.
  - `progress >= 1` 또는 수비대 붕괴 시: `_conquerCity(attackerCiv, defenderCiv, city, war, army)` 호출로 실제 점령(타일·도시 이전, 기존 멸망/흡수 로직 연계). `war.score`에서 승자 방향으로 `CONQUEST_SCORE` 차감(기존과 동일). `army.state='returning'`(귀환 경로), `city.underSiege=null`, 배틀 제거, `agentStats.citiesStormed++, campaignsWon++`.
  - 군단이 약화(`strength <= max(12, initialStrength*0.2)`)되거나 `battle.years >= 6`에도 progress<0.5이면 퇴각: battle 제거, `underSiege=null`, `army.state='returning'`, `war.score`를 패자 방향으로 2~3 이동, `agentStats.campaignsLost++`, 이벤트 `war` (importance 2, "원정 실패 — …").
  - 귀환: homeCity(없으면 가장 가까운 자국 도시)로 행군, 도착 시 생존 병력의 일부(50%)를 도시 인구로 복귀시키고 군단 제거. 귀환 중에도 지도에 표시.
- **평화/멸망**: `_makePeace` 시 해당 전쟁의 군단은 귀환 상태로 전환하고 배틀/포위 해제. 문명 멸망/흡수 시 그 문명의 군단 제거 및 상대 군단 재조준/귀환. `war.score`가 임계치에 도달해도 campaign을 만들 수 없으면(대상 없음 등) 기존처럼 0.85×임계치로 되돌림.
- **`_conquerCity(attacker, defender, city, war, army = null)`**: 기존 기능 유지 + 아래 추가:
  - `city.capturedYear = year`, `city.underSiege = null`, `city.unrest` 상승(정복지 불만, 예: +25).
  - 건물 피해: 도시의 active 건물 중 일부(확률적, 최소 1개)를 `damaged`/`ruined`로 전환(hp 조정, `agentStats.buildingsDamaged++`). building 상태 건물은 공사 중단·복구 대기(`damaged`/`ruined` 처리 또는 progress 유지).
  - 도로/코호트/군단 정리: 소유가 바뀐 도시에 연결된 도로는 다음 동기화에서 제거/재소유. `city` 소유 변경 시 건물 `civId` 갱신.
  - `army`가 전달되면 `conquest` 이벤트 제목/본문에 장군·군단 이름을 포함(예: "장군 {leaderName}의 군단, {city.name} 함락"). 없으면 기존 문구.
- **분열/시민 혁명/정복**: 자연 실행에서 내란·대재앙 즉시 붕괴와 이웃 흡수는 제거되었다(레거시 `_collapseCiv` 비정복 분기·`_tryAbsorbCiv`는 직접 호출용으로만 잔존, 자연 호출 0). 도시 1개씩 이탈은 `_createSuccessorCiv(legacy:false, founderLeader)`로, 마지막 도시 시민 혁명은 `_citizenRevolution`으로 처리하며 정복 멸망만 `_collapseCiv(civ,'정복')`을 쓴다. 시설·도로·코호트·군단·전투는 소유 변경/멸망 시 일관되게 정리(건물은 도시를 따라 소유 변경, 도로는 양 끝 도시 소유자 기준, 군단/배틀은 제거/귀환, rebel cohort는 해산 또는 대상 재설정).

#### 도시 불만·반란 (Phase 3 — 기존 무작위 독립 대체)
- 매년 `_tickUnrest(civ)`로 도시별 `unrest`와 `unrestReasons` 갱신. 실제 원인에서 도출:
  - 기반 불만(예 8) + 낮은 문명 안정도(<45) + 전쟁 피로(참전 수·기간) + 수도와의 거리 및 도로 미연결 + 정복지 불만(`lastOwnerId != ownerId`, `capturedYear` 이후 감쇠) + 과팽창 + 인구 과밀(pop/capacity>0.95) + 재앙(`calUntil>year`) + 포위/약탈 + 국가 위기(`inCrisis`: +12).
  - 경감: 사원(-8×f), 시장(-4×f), 학당(-3×f), 황금기, 축복, 높은 안정도(>70), 수도(-).
  - `unrestReasons`: 인스펙터용 짧은 한국어 문자열 배열(최대 4개, 예: '전쟁 피로 +12', '수도와 단절 +10', '정복지의 불만 +12', '국가 위기의 혼란 +12', '사원의 위안 -8').
- **기존 `_checkIndependence` 무작위 분열은 비활성화**(함수는 남겨도 호출하지 않음; `_spawnIndependence`는 미사용/레거시). 대신 `_tickRebellions()`:
  - 활성 문명 < MAX_ACTIVE_CIVS(24)이고 쿨다운 지난 다도시 문명에서 `unrest >= UNREST_THRESHOLD`(45; 월경지 도시는 후보 점수 +8 가중)인 도시가 있으면, 그 도시를 향하는 **rebel 코호트**를 스폰(지도자 이름 `LEADER_NAMES`에서 선택, 도시 외곽 2~4타일에서 출발, figures 4~6, count 100~300, `label='반란 민병대'`, `cargo='민병대'`, speed 1.5~1.8). 문명당 쿨다운 정상 25~35년·분열 위기 중 7~13년(`REBEL_CRISIS_COOLDOWN_MIN/MAX`), 동시 rebel 1개(문명당). 활성 24 상한에서는 다도시 문명의 반란 코호트 스폰/도착을 해산하며 즉시 붕괴로 대체하지 않는다.
  - 코호트가 도시에 도착하면: 도시가 여전히 같은 소유이고 활성 슬롯이 있으면 **대상 도시 1개만** `_createSuccessorCiv(parent, [target], { legacy:false, techRatio:0.68~0.80, cultureRatio:0.35~0.45, stabilityMin:54, stabilityMax:64, popFactor:0.94~0.98, graceYears:15~22, founderLeader })`로 새 문명을 세운다. 주변 도시 묶음은 없다. 새 문명 `founderLeader = leaderName`, 도시 unrest 25로 완화. 부모는 잔존하며 안정 +`REBEL_RELIEF_STAB`(2), 남은 도시 불만 -`REBEL_RELIEF_UNREST`(4), `_renewedYear` 완화(쇠퇴 시계), truce/relation 25~35년/-18. 이벤트 `independence` (importance 2~3, "봉기 — {leaderName}의 시민군, {city.name}에 새 나라 {newCiv.name}을 세우다"). `agentStats.rebellions++`. rebel 코호트 제거.
  - 슬롯이 없거나 도시를 잃으면 rebel 해산(문명 안정도 -2 등 소폭). **단 1도시 문명이 위기(`inCrisis`)이고 반란 코호트가 도착하면 활성 24 상한에서도 시민 혁명 허용** — 옛 문명은 `causeOfDeath='시민 혁명'`으로 멸망하고 새 정권이 그 도시·영토·건물·색·인구(0.94~0.98배)를 계승(`successorIds=heirIds=[newId]`, `predecessorId=old`, `founderLeader`), 활성 수 -1+1 불변, `collapse` importance 3("멸망 — …, 시민 혁명으로 …"), `agentStats.revolutions++`. 다도시 문명에는 적용되지 않는다.
  - 반란은 `_warming` 중에는 스폰하지 않음(warm start의 6개 창건 문명 유지). 단 기존 warm start 중 전쟁/사건은 유지.
  - 목표: 12시드×1,200년에서 반란(독립)은 전부 한 도시씩 일어나고, 점진적 이탈→재기/시민 혁명·정복/시대 도약 등 흥망 순환이 유지되어야 한다. 내란·대재앙 즉시 붕괴·이웃 흡수·다중 후계는 자연 실행 0건. 필요 시 불만 임계값/쿨다운/상승 계수를 튜닝.
- **분열 위기·재기 (v2.3)**: `stability < COLLAPSE_STAB`(24) → `inCrisis=true`, `crisisYears++`(유예 `_collapseGraceUntil` 중에는 해제·카운터 0). 위기 도시 불만 +`UNREST_CRISIS`(12), 반란 쿨다운 7~13년. `stability >= RECOVERY_STAB`(36)을 `RECOVERY_STREAK`(2년) 연속 유지 → `inCrisis=false, crisisYears=0, recoveryCount++`, 안정 +4·도시 불만 -6, `golden` "재기 — …"(importance 2). `_checkCollapse`는 위기 관리만 하며 비정복 `_collapseCiv`를 호출하지 않는다. `MAX_ACTIVE_CIVS=24`(팔레트 24색과 1:1).
- **재앙/전쟁 건물 피해**: `intervene('calamity')` 시 도시에 active 건물이 있으면 1개를 `damaged`(또는 50% 확률 `ruined`)로 만들고 인스펙터에 반영. 대상 도시 불만 +`CALAMITY_UNREST_SPIKE`(25), 취약 문명은 분열 위기 진입/악화(`CALAMITY_CRISIS_BOOST=2`) 및 반란 쿨다운 해제. 즉시 문명 붕괴/후계는 없고 메시지는 "…정국이 크게 흔들리고 있습니다." 복구는 자동 건설 우선순위로 진행. `bless`/`reveal`은 건설 속도 보너스(축복 +15%, 황금기 +15%)로 실제 영향.
- **도시 중심 연결 영토 (v2.1 추가)**: 모든 영토 타일은 살아있는 도시 하나에 속하고 그 도시 영토는 중심을 포함한 8방향 연결 영역이다. `city.influenceTarget`(인구·시대·활성 건물·수도·안정도 공식, 10..150)이 한도이며, 확장은 자기 영토 인접 미소유 육지만·성장 반경 `2+sqrt(tiles)*1.4` 안·연 최대 2타일. 한도가 줄면 외곽 잎부터 연차 축소(이탈 타일은 인접 같은 편 도시 흡수 또는 무주지), 포위 중에는 외곽이 축소되어 인접 공격자 도시에 합류하거나 무주지로 방출된다. 도시 함락 시 남은 영토 전체 이전. `_normalizeTerritories()`가 고립 조각·잘못된 소유를 정리해 고립 영토 타일을 남기지 않는다.
- **월경지 (v2.1 추가)**: `city.isExclave`는 자기 문명 영토 연결 요소 중 수도 본토와 떨어진 도시. 불만 +15(활성 항구 보유 시 +9), `unrestReasons` 첫 줄에 `'월경지 — 통제 어려움 +15'`/`'월경지(항구) — 통제 어려움 +9'`, 반란 후보 점수 +8, 문명 안정도 드리프트 월경지당 0.075/년(최대 0.75/년). 영토 재연결/수도 변경 시 재계산.

### 1.2 시간/틱 통합 순서 (권장)
`_tickYear()` 안에서 대략:
1. `year += 1`, contact refresh
2. economy (건물/도로 효과 반영된 성장·연구·확장·도시 설립)
3. disasters (건물 피해 가능)
4. `_tickConstruction()` (자동 프로젝트 선택·진행·완료·복구, 도로 건설)
5. `_tickCohorts()` (인부/상인/반란 이동·도착·효과)
6. diplomacy (선전포고)
7. `_tickWars()` (점수, 원정 발령, 평화 판정—활성 원정 중 평화 보류)
8. `_tickArmies()` (행군·공성/전투·점령·귀환·패배)
9. society (안정도·황금기·분열 위기/재기; `_checkCollapse`는 위기 관리만 수행하고 비정복 `_collapseCiv` 호출 없음, 캡 압박 제거; 무작위 독립 호출 제거)
10. `_tickUnrest()` + `_tickRebellions()` (도시 불만 + 위기 혼란, 반란 코호트 스폰/도착 → 1도시 이탈 또는 마지막 도시 시민 혁명)
11. rebirth / chronicle gap / recalc / providence / history / version +++
(세부 순서는 조정 가능. 새로 추가되는 시스템이 매년 O(도시+도로+코호트+군단) 정도로 가볍게 유지될 것. warm start 중에도 건설·도로·코호트·상인은 돌 수 있으며 rebel/원정은 가능하면 warm 중 최소화.)

### 1.3 인스펙터용 공개 메서드
```js
sim.getEntityDetails(kind, id) -> null | {
  kind, id, title, subtitle, civId|null, x, y,
  status: string,            // 짧은 상태 라벨 (예: '공사 중', '활성', '손상', '행군 중', '공성 중', '귀환 중', '작업 중')
  statusKind: 'ok'|'info'|'warn'|'bad',
  note: string,              // 설명 한두 문장
  progress: null | { label: string, value: 0..1 },
  rows: [{ label: string, value: string }],   // 3~8개 핵심 수치
  leaderName?: string,
  color?: civ.color.main
}
```
대상 kind: `'building' | 'road' | 'cohort' | 'army' | 'battle'` (battle은 armyId 등으로 조회). 존재하지 않거나 제거되면 null. 값은 한국어 포맷(인구/병력/연도 등)으로 읽기 좋게.

### 1.4 엔티티 조회 헬퍼 (렌더러/UI용, 필수)
```js
sim.getBuilding(id) -> Building|null
sim.getRoad(id) -> Road|null
sim.getCohort(id) -> Cohort|null
sim.getArmy(id) -> Army|null
sim.getBattle(id) -> Battle|null
```
(배열 인덱스와 id가 같도록 유지하면 조회가 빠르지만, 삭제가 생기면 `find` 또는 Map 인덱스 사용. 반드시 id로 조회 가능해야 함.)

### 1.5 밸런스/성능/테스트
- 기존 계약(도시·타일 소유/인구/안정도/시민 혁명 계승/불변식/결정론/이벤트 텍스트/조사) 유지.
- `tests/simulation.test.mjs`를 새 시스템에 맞게 갱신·추가(78 테스트): 건물 건설→효과(수용력/기술/문화/방어), 도로 건설→효과/코호트, 상인 왕복→trade/교환, 건물 손상/복구, 군단 발령→행군→공성→점령/퇴각→귀환, 평화 시 귀환, 반란 코호트→1도시 이탈, 점진적 위기→재기 통제 시나리오, 마지막 도시 시민 혁명(상한 24 포함), 전투/점령 시 도시 생존·인구 연속성, 불변식 전수. 기존 테스트 중 새 메커니즘과 충돌하는 기대값은 새 정책에 맞게 갱신(약화 금지).
- 12시드×1,200년 + 5,000년 1~2시드 밸런스 재측정: 반란/도시 이탈, 위기/재기/시민 혁명, 도로·건물 수, 원정/점령 수, 활성 문명/상한 24, 독점, 사건 공백, 초기 문명 생존, 성능(클린 틱 평균/p99; QA-L v2.3 실측 1,200년 평균 1.21ms/p99 3.70ms, 5,000년 평균 1.72ms/p99 4.60ms). 밸런스가 무너지면 `TUNING` 조정.
- 성능: 도로/건물/코호트/군단 수 상한과 연 1회 처리로 오버헤드 최소화. `sim.agentStats`/배열은 모두 결정론적.

---

## 2. 렌더러 계약 (Dev-R)

기존 `MapRenderer` API/동작 유지 + 다음 추가.

### 2.1 실제 상태 렌더링
- **건물**: 고배율 상세 레벨(기존 `detailLevel>=1`, `cam.zoom>=9.2px/tile`)에서 `sim.buildings`를 **실제 위치·상태**대로 그린다. 기존 절차적 마을 생성 건물과 중복되지 않게, 실제 건물이 있는 도시는 실제 건물을 중심 랜드마크로 그리고 주변 주택/밭은 배경으로 축소·조정한다.
  - type별 랜드마크(시대 양식 유지): housing(주거 블록/아파트), market(차양·천막·시장 광장), temple(신전/성당/사원), walls(도시 성벽/성문 타워), aqueduct(아치 수로), academy(학당/돔 학교), harbor(부두·크레인·등대, 해안), workshop(공방/공장/굴뚝).
  - `status='building'`: 기초/골조/비계/천막, 공사 진행률에 따라 부분 완성, 깃발/목재 더미. `damaged`: 금 간 벽/기울어진 지붕/연기. `ruined`: 잿더미·무너진 벽·연기. `active`: 완성.
  - 실제 건물 위치는 `tx,ty`/`x,y` 타일 중심. 기존 도시 마커/라벨과 조화. 도시 영토 타일과 어긋나지 않게.
- **도로**: `sim.roads`를 상세 레벨에서 그린다. `active`: 시대에 맞는 흙길/포장도로/철도(석재 테두리+노면; 문명색은 은은하게), `building`: 점선/말뚝/토공 + 진행률(인부 코호트와 함께). 곡선은 기존 도로 그래픽 활용, 히트테스트는 중간점 반경. 도로가 상인/군단 이동의 실제 경로임을 시각적으로 연결.
- **코호트**: `sim.cohorts`를 실제 위치에 그린다. 기존 사람 스프라이트 드로잉 재사용/확장:
  - builder: 망치/곡괭이/자재 꾸러미, 현장에서 작업 모션; 이동 시 걷기.
  - merchant: 대상(낙타/노새) 또는 수레 + 상인 2~3명, 짐(cargo) 색 구분, 도로 위 왕복. 상세 레벨 1에서도 이동 실루엣, 레벨 2에서 캐릭터 디테일.
  - rebel: 횃불/갈퀴/깃발 든 민병대 4~6명 + 선두 지도자(leaderName), 붉은/주황 깃발, 행군 dust; 도착 후 도시 광장 점거.
  - **위치 보간**: 틱마다 위치가 갱신되므로 렌더러가 `lastPos→현재 sim 위치`를 부드럽게 보간(정지 중엔 정지, 새 틱에서 이동). 순간이동(먼 거리)은 스냅. 걷기 위상은 `phase + time`/이동량 기반.
- **군단/전투**: 
  - `sim.armies`는 **모든 줌 레벨**에서 보이도록(개요에서도 식별 가능): 문명색 깃발/방패 마커 + 병력 수(짧게) + 원정 중이면 점선 경로/화살표. 고배율(레벨 1+)에서는 병사 무리(창·방패·깃발, 기수 지도자 포함), 행군 dust, 공성 시 투석기/사다리/화살/연기/불씨, 점령 후 깃발 교체. `sim.battles`/`city.underSiege`면 도시 주변 충돌 이펙트·포위 링·전투 표시.
  - 귀환 군단은 행군과 구분되는 상태 표시(작은 아이콘/점선).
  - 선택된 엔티티는 강조 링/외곽선.
- **불만/반란**: `city.unrest >= 60`이면 고배율/도시 라벨 근처에 불만 표식(붉은 깃발/불씨/작은 아이콘)과 반란 코호트; `underSiege` 도시는 경고 표시. 과밀하지 않게.
- **레이어 순서**: 지형→영토→디테일 심볼→국경→전쟁 프론트→도로(건설/활성)→폐허→정착지(실제 건물+배경)→도구 하이라이트→코호트/군단/전투→도시 마커/라벨→이펙트→프레임. (자연스러운 순서로 조정 가능; 건물·유닛이 라벨/오버레이와 심하게 겹치지 않게.)
- **성능**: 실제 건물 ~수백, 도로 ~수십, 코호트 ~수십~100, 군단 ~수십 → 화면 컬링, 레이아웃 캐시, 스프라이트 캐시 재사용. 레벨 0(fit)에서는 도로/건물/코호트/군단 상세를 그리지 않되 **군단/전투 마커는 개요에서도 표시**. 기존 `getDetailInfo`에 `armies`, `cohorts`, `roads` 등 카운트를 추가해도 좋음. 기존 fit/라벨/이펙트/툴 동작 회귀 금지.

### 2.2 엔티티 히트테스트/입력
- 렌더러는 매 프레임(또는 상태 변경 시) 화면 좌표 기준으로 클릭 가능한 엔티티를 판정한다:
  - 우선순위: 군단(개요/고배율 모두) → 반란/코호트(고배율/적절한 크기) → 건물(레벨1+) → 도로(레벨1+, 중간점) → 도시/문명(기존).
  - 히트 반경: 군단 최소 12~16px(개요에서는 병력 라벨 포함), 코호트 최소 10px, 건물은 드로잉 박스+4px, 도로 중간점 14px.
- 기존 `onTileClick(tile, info)`의 `info`에 `entity: { kind, id } | null` 추가(도로/건물/코호트/군단/배틀). `onTileHover(tile, info)`에도 동일. 엔티티가 없으면 기존처럼 `entity: null`.
- 새 공개 메서드:
  - `renderer.setSelectedEntity({ kind, id } | null)` — 선택 강조/링/경로 강조.
  - `renderer.getEntityScreenRect(kind, id)` (선택; QA/툴팁용) 또는 `getVisibleEntities()` → [{kind,id,x,y,screenX,screenY,radius}] — QA가 실제 클릭 좌표를 찾기 쉽게.
  - `onCameraChange`/`handleEvents`/`focusOn`/`setSimulation` 등 기존 유지. `setSimulation` 시 엔티티 캐시/보간 상태 초기화.
- 클릭이 엔티티에 맞으면 도시/문명 선택보다 엔티티가 우선. 도구 활성 중에도 `info.entity`는 전달하되 UI/앱이 도구 개입을 우선 처리.

---

## 3. UI/App 계약 (Dev-U)

기존 UI/테스트를 깨지 않으면서 관찰 인스펙터를 추가한다.

### 3.1 상태/흐름
- `app.js` state에 `selectedEntity = null | { kind, id }` 추가.
- 지도 클릭(`onTileClick(tile, info)`):
  - 활성 도구 있으면 기존 도구 개입 로직 최우선(변경 없음).
  - 도구 없고 `info.entity`가 있으면: 해당 엔티티를 인스펙터에 표시(`selectedEntity` 설정, `selectedCivId`는 null 또는 유지하지 않음—우측 패널이 인스펙터로 전환). `renderer.setSelectedEntity(entity)` 호출. 우측 패널 타이틀은 "관찰 대상" 등으로 변경.
  - 엔티티가 없으면 기존 문명 선택/해제 로직(그대로).
  - 총람 순위/연대기/문명 카드 선택 시 `selectedEntity=null`로 인스펙터 해제, 기존 동작.
- 지도 호버(`onTileHover`): `info.entity`가 있으면 기존 지도 툴팁에 엔티티 요약(제목·상태·핵심 1~2줄)을 표시. 없으면 기존 도시/문명/지형 툴팁 유지.
- 인스펙터는 매 UI 갱신 시 `sim.getEntityDetails(selectedEntity.kind, selectedEntity.id)`를 호출해 최신 상태를 반영. 엔티티가 사라지면(군단 귀환 완료, 건물 제거 등) "사라졌습니다/해산되었습니다" 안내 카드 또는 자동으로 총람 복귀(부드럽게). 선택 문명 카드처럼 관찰 중 상태가 변해도 갱신.
- 새 세계 로드 시 `selectedEntity=null`, 인스펙터 숨김, 총람 표시.

### 3.2 인스펙터 UI (`#entity-view` 등)
- `#panel-scroll` 안에 기존 `#overview-view`, `#civ-view`와 나란히 `#entity-view` 추가(hidden 기본).
- 구성: kind 배지(건물/도로/인부/상인/반란/군단/전투), 제목, 부제(소속 문명·위치/도시), 상태 배지(statusKind 색상), 진행 바(progress), 핵심 수치 rows(2열 그리드), note 설명, 버튼:
  - "이 문명 관찰" — civId가 있으면 해당 문명 카드로 이동 (`onSelectCiv`).
  - "총람으로" — 인스펙터 닫고 총람.
  - 선택에 따라 "수도로 시선 이동"/"위치로 이동": 엔티티의 x,y로 `renderer.focusOn(x,y, 적절한 zoom; 건물/도로/코호트는 상세 레벨로 확대)`.
- 반응형: 1440/1280/390/844×390에서 패널 내 스크롤, 넘침/가림 없음. 기존 `.civ-actions` 고정 바 같은 패턴 재사용 가능.
- 지도 좌상단 모드/힌트: 기존 확대 안내 유지. 필요하면 도움말/총람에 새 시스템 한 줄(예: "지도를 확대하면 실제로 지어지는 건물과 도로, 인부와 상인, 원정 군단과 반란 민병대를 관찰할 수 있습니다"). HELP-01/HELP-VIS-01(첫 화면 도구 5개 완전 가시, 스크롤 후 도구+단축키, scrollTop>100) 반드시 유지.
- 기존 `onTileClick` 도구 처리/이벤트 커서/토스트/연대기/문명 카드/차트/모바일 탭 동작 회귀 금지. 열린 도구 상태에서 엔티티 클릭 시 도구 개입이 우선되어야 함.

### 3.3 기존 UI 연계
- 연대기 이벤트 type은 기존 `EVENT_META`만 사용(새 type 추가 없음): 건설/도로 완공·원정 발령/실패는 `city`/`war` 재사용, 반란은 `independence`, 점령은 `conquest`.
- `sim.chart`/history 계약은 변경 없음.
- 기존 QA 셀렉터(`#overview-view`, `#civ-view`, `.civ-*` 등) 유지.

---

## 4. QA 팀

- **QA-L**: 새 시스템 불변식/연속성/밸런스/성능/텍스트 독립 검증.
  - 기존 118 체크 중 정책 변경(무작위 독립 제거→반란 코호트, 즉시 정복 제거→군단 원정)과 충돌하는 기대값은 새 정책에 맞게 정확히 갱신(약화 금지).
  - 필수: 건물 건설→효과/복구, 도로 건설→효과, 코호트 이동·도착·효과, 군단 발령→행군→공성→점령/퇴각→귀환, 평화/멸망 시 정리, 반란→새 문명, 도시·타일·인구·후계 연속성, 상한/독점/불변식, 장기 실행, 성능. 실제 화면 클릭/인스펙터는 QA-B.
- **QA-B**: 실제 Chrome E2E + 시각 검증. 고배율에서 실제 건물(공사/완공/손상)·도로·인부·상인·군단 행군/공성/점령·반란 민병대가 보이고 클릭→인스펙터가 실제 상태를 표시하는지, 기존 기능 회귀, 반응형/접근성/성능. `qa/screenshots`에 신규 기능 증거 저장.

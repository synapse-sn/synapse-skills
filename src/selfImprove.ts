/**
 * Synapse Skill Controller 자기개선(Self-Improvement) 엔진
 * - transcript.jsonl 직전 턴 자동 관측: 주입 후 실제 read_file 채택(+Reward) / 무시(-Punish) / 미주입 직접 열람(+Miss)
 * - 하드 네거티브(.skill_hard_negatives.json) 자가 축적 (Adaptive Immunity)
 * - 뉴런별 내재적 가소성(Homeostatic Intrinsic Plasticity): 오탐/미탐 시계열 기반 개별 임계치 안전 조절
 * - Fail-Closed 회귀 게이트: 모든 수정은 섀도우 모델 검증(95%+ 회귀 + 잡담 0% 오탐) 통과 시에만 반영
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { SKILL_CONTROLLER_LIMITS, type SkillControllerPaths } from "./config";
import { encodeQueryDetailed, routeWithSnn, saveSnnWeights } from "./snnSelector";
import { analyzeTimeseriesDrift, loadRecentTelemetry } from "./timeseries";
import type {
  HardNegativeEntry,
  ImplicitFeedbackEvent,
  SelfImproveResult,
  SkillEntry,
  SnnWeightsStore,
} from "./types";

const GUARD_ZERO_QUERIES = [
  "오늘 점심 뭐 먹지?",
  "진행해주고 대량 분석 시켜서 문제점 분석",
  "응 알겠어 다음으로 넘어가자",
  "주식과 채권의 기본 차이 설명해줘",
  "고마워 수고했어",
];

/** _managed/<skillId>/SKILL.md 경로 참조 추출 정규식 (JSON 이스케이프 \\ 포함) */
const MANAGED_SKILL_REF_RE = /_managed(?:\\+|\/)([a-z0-9-]+)(?:\\+|\/)SKILL\.md/gi;

/**
 * transcript.jsonl의 직전 턴 구간에서 에이전트가 실제로 읽은 _managed 스킬을 0토큰으로 추출
 */
export function extractImplicitFeedbackFromTranscript(
  transcriptPath: string | undefined,
  prevQuery: string,
  prevInjectedSkills: string[]
): ImplicitFeedbackEvent | null {
  if (!transcriptPath || !existsSync(transcriptPath) || !prevQuery) return null;
  try {
    const raw = readFileSync(transcriptPath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) return null;

    // 마지막 2개의 USER_INPUT 위치를 찾아 그 사이 구간(직전 턴의 에이전트 행동)만 스캔
    const userTurnIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('"USER_INPUT"') || lines[i].includes('"USER_EXPLICIT"')) {
        userTurnIndices.push(i);
      }
    }
    if (userTurnIndices.length < 2) return null;

    const prevTurnStart = userTurnIndices[userTurnIndices.length - 2];
    const currTurnStart = userTurnIndices[userTurnIndices.length - 1];
    const readSet = new Set<string>();

    for (let i = prevTurnStart + 1; i < currTurnStart; i++) {
      const line = lines[i];
      // PreInvocation 훅 자신이 주입한 시스템 메시지는 제외하고 실제 도구 호출/읽기만 추출
      if (line.includes("[Synapse SNN Router")) continue;
      if (!line.includes("_managed")) continue;
      if (!/(read_file|fast_read_slices|SKILL\.md)/i.test(line)) continue;

      MANAGED_SKILL_REF_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = MANAGED_SKILL_REF_RE.exec(line)) !== null) {
        if (m[1]) readSet.add(m[1].toLowerCase());
      }
    }

    const actuallyReadSkills = Array.from(readSet);
    const injectedSet = new Set(prevInjectedSkills);
    const adoptedSkills = prevInjectedSkills.filter((id) => readSet.has(id));
    const ignoredSkills = prevInjectedSkills.filter((id) => !readSet.has(id));
    const missedSkills = actuallyReadSkills.filter((id) => !injectedSet.has(id));

    if (adoptedSkills.length === 0 && ignoredSkills.length === 0 && missedSkills.length === 0) {
      return null;
    }

    return {
      query: prevQuery,
      injectedSkills: prevInjectedSkills,
      actuallyReadSkills,
      adoptedSkills,
      ignoredSkills,
      missedSkills,
    };
  } catch {
    return null;
  }
}

export function loadHardNegatives(filePath: string): HardNegativeEntry[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as HardNegativeEntry[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveHardNegatives(filePath: string, entries: HardNegativeEntry[]): void {
  const trimmed = entries
    .sort((a, b) => b.count - a.count || b.lastSeenAt.localeCompare(a.lastSeenAt))
    .slice(0, SKILL_CONTROLLER_LIMITS.SELF_IMPROVE_MAX_HARD_NEGATIVES);
  writeFileSync(filePath, JSON.stringify(trimmed, null, 2), "utf8");
}

export function recordHardNegative(filePath: string, query: string, skillId: string): boolean {
  const cleanQuery = query.trim().slice(0, 180);
  if (cleanQuery.length < 3) return false;

  const list = loadHardNegatives(filePath);
  const now = new Date().toISOString();
  const existing = list.find((e) => e.skillId === skillId && e.query === cleanQuery);
  if (existing) {
    existing.count += 1;
    existing.lastSeenAt = now;
    saveHardNegatives(filePath, list);
    return false;
  }

  list.push({ query: cleanQuery, skillId, count: 1, lastSeenAt: now });
  saveHardNegatives(filePath, list);
  return true;
}

function clampDelta(v: number): number {
  const lim = SKILL_CONTROLLER_LIMITS.SELF_IMPROVE_MAX_ABS_DELTA;
  return Math.max(-lim, Math.min(lim, Math.round(v)));
}

/** 섀도우 SNN 저장소에 대해 전체 스킬 회귀 + 잡담 오탐 0% 게이트 검증 */
function runRegressionGate(shadow: SnnWeightsStore, activeSkills: SkillEntry[]): boolean {
  let totalPos = 0;
  let passedPos = 0;

  for (const s of activeSkills) {
    if (s.zone === "archived" || s.id === "synapse-router") continue;
    for (const ex of s.meta.shouldTrigger || []) {
      totalPos++;
      const res = routeWithSnn(shadow, ex, { topK: 2 });
      if (res.matches.some((m) => m.skillId === s.id)) {
        passedPos++;
      }
    }
    for (const neg of s.meta.shouldNotTrigger || []) {
      const res = routeWithSnn(shadow, neg, { topK: 2 });
      if (res.matches.some((m) => m.skillId === s.id)) {
        return false;
      }
    }
  }

  if (totalPos > 0 && passedPos / totalPos < 0.95) {
    return false;
  }

  // 전역 잡담·후속 지시어 가드셋 오탐 0건 필수
  for (const q of GUARD_ZERO_QUERIES) {
    const res = routeWithSnn(shadow, q, { topK: 2 });
    if (res.matches.length > 0) {
      return false;
    }
  }

  return true;
}

/**
 * 암묵적 피드백 + 시계열 드리프트 기반 안전한 자기개선(Online R-STDP + 내재적 가소성 + 회귀 게이트)
 */
export function applySelfImprovementWithGate(
  liveStore: SnnWeightsStore,
  activeSkills: SkillEntry[],
  feedbackEvents: ImplicitFeedbackEvent[],
  paths: SkillControllerPaths,
  options: { blockedSkillIds?: Set<string>; persist?: boolean } = {}
): SelfImproveResult {
  const blocked = options.blockedSkillIds || new Set<string>();
  const shadow: SnnWeightsStore = JSON.parse(JSON.stringify(liveStore)) as SnnWeightsStore;
  const neuronMap = new Map(shadow.neurons.map((n) => [n.skillId, n]));

  let rewardEvents = 0;
  let punishEvents = 0;
  let missEvents = 0;
  let hardNegativesAdded = 0;
  const pendingHardNegs: Array<{ query: string; skillId: string }> = [];

  for (const ev of feedbackEvents) {
    const { spikes } = encodeQueryDetailed(ev.query, shadow.featureDim);
    const strongSpikes = spikes.filter((sp) => sp.weight >= 1.0);
    if (strongSpikes.length === 0) continue;

    // 1) 채택(+Reward STDP)
    for (const id of ev.adoptedSkills) {
      if (blocked.has(id)) continue;
      const n = neuronMap.get(id);
      if (!n) continue;
      n.deltaWeights = n.deltaWeights || {};
      for (const sp of strongSpikes) {
        const k = String(sp.idx);
        n.deltaWeights[k] = clampDelta((n.deltaWeights[k] || 0) + SKILL_CONTROLLER_LIMITS.SELF_IMPROVE_REWARD_DELTA);
      }
      rewardEvents++;
    }

    // 2) 무시(-Punish STDP + 하드 네거티브 후보 축적)
    for (const id of ev.ignoredSkills) {
      const n = neuronMap.get(id);
      if (!n) continue;
      n.deltaWeights = n.deltaWeights || {};
      for (const sp of strongSpikes) {
        const k = String(sp.idx);
        n.deltaWeights[k] = clampDelta((n.deltaWeights[k] || 0) + SKILL_CONTROLLER_LIMITS.SELF_IMPROVE_PUNISH_DELTA);
      }
      pendingHardNegs.push({ query: ev.query, skillId: id });
      punishEvents++;
    }

    // 3) 미주입 직접 열람(+Miss 보강 학습)
    for (const id of ev.missedSkills) {
      if (blocked.has(id)) continue;
      const n = neuronMap.get(id);
      if (!n) continue;
      n.deltaWeights = n.deltaWeights || {};
      for (const sp of strongSpikes) {
        const k = String(sp.idx);
        n.deltaWeights[k] = clampDelta(
          (n.deltaWeights[k] || 0) + SKILL_CONTROLLER_LIMITS.SELF_IMPROVE_REWARD_DELTA * 2
        );
      }
      missEvents++;
    }
  }

  // 4) 시계열 드리프트 기반 내재적 가소성 (뉴런별 개별 임계치 안전 조절)
  const recentTelemetry = loadRecentTelemetry(paths.routeTimeseriesPath);
  const drifts = analyzeTimeseriesDrift(recentTelemetry);
  const thresholdAdjustments: Array<{ skillId: string; before: number; after: number }> = [];

  for (const d of drifts) {
    if (blocked.has(d.skillId)) continue;
    const n = neuronMap.get(d.skillId);
    if (!n) continue;
    const base = n.baseThreshold || SKILL_CONTROLLER_LIMITS.SNN_DEFAULT_THRESHOLD;
    const minT = Math.round(base * SKILL_CONTROLLER_LIMITS.SELF_IMPROVE_MIN_THRESHOLD_MULT);
    const maxT = Math.round(base * SKILL_CONTROLLER_LIMITS.SELF_IMPROVE_MAX_THRESHOLD_MULT);
    let nextT = n.threshold;

    if (d.driftAlert && d.ignoreRate >= SKILL_CONTROLLER_LIMITS.TIMESERIES_DRIFT_IGNORE_ALERT) {
      nextT = Math.min(maxT, n.threshold + 4);
    } else if (d.missedCount >= 2 && d.ignoreRate < 0.2) {
      nextT = Math.max(minT, n.threshold - 3);
    }

    if (nextT !== n.threshold) {
      thresholdAdjustments.push({ skillId: d.skillId, before: n.threshold, after: nextT });
      n.threshold = nextT;
    }
  }

  if (rewardEvents === 0 && punishEvents === 0 && missEvents === 0 && thresholdAdjustments.length === 0) {
    return {
      applied: false,
      rewardEvents: 0,
      punishEvents: 0,
      missEvents: 0,
      hardNegativesAdded: 0,
      thresholdAdjustments: [],
      regressionPassed: true,
      message: "반영할 신규 피드백 또는 드리프트 보정 항목이 없습니다.",
    };
  }

  // 5) Fail-Closed 회귀 게이트: 섀도우 모델이 기존 회귀 95%+ 및 잡담 0% 오탐을 통과해야만 실반영
  const regressionPassed = runRegressionGate(shadow, activeSkills);
  if (!regressionPassed) {
    return {
      applied: false,
      rewardEvents,
      punishEvents,
      missEvents,
      hardNegativesAdded: 0,
      thresholdAdjustments: [],
      regressionPassed: false,
      message: "자기개선 회귀 게이트 실패(치명적 망각 또는 오탐 증가 감지) — 변경을 안전 폐기하고 기존 가중치를 유지했습니다.",
    };
  }

  if (options.persist !== false) {
    shadow.trainedAt = new Date().toISOString();
    saveSnnWeights(paths.snnWeightsPath, shadow);
    for (const hn of pendingHardNegs) {
      if (recordHardNegative(paths.hardNegativesPath, hn.query, hn.skillId)) {
        hardNegativesAdded++;
      }
    }
  } else {
    hardNegativesAdded = pendingHardNegs.length;
  }

  return {
    applied: true,
    rewardEvents,
    punishEvents,
    missEvents,
    hardNegativesAdded,
    thresholdAdjustments,
    regressionPassed: true,
    message: `자기개선 적용 완료 (강화 ${rewardEvents} / 억제 ${punishEvents} / 미탐보강 ${missEvents} / 임계치조정 ${thresholdAdjustments.length})`,
  };
}

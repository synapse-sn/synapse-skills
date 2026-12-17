/**
 * Synapse Skill Controller 시계열(Time-Series) 엔진
 * - 턴 간 LIF 막전위 잔류 및 Markov next_skill 전이 컨텍스트 생성
 * - 라우팅 텔레메트리(.skill_route_timeseries.jsonl) 기록 및 오탐 자석 드리프트 탐지
 * - 스킬 평가 이력(.skill_eval_history.jsonl) 기반 품질 추세(↑/→/↓) 산출
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { SKILL_CONTROLLER_LIMITS } from "./config";
import type {
  RouteTelemetryRecord,
  SkillDriftSummary,
  SnnRouteMatch,
  TurnTimeseriesContext,
} from "./types";

export function hashQueryPreview(query: string): string {
  return createHash("sha256").update(query.trim()).digest("hex").slice(0, 12);
}

/** 턴 종료 후 다음 턴으로 넘길 시계열 LIF + next_skill 컨텍스트 구성 */
export function buildNextTurnContext(
  rawPotentials: Record<string, number> | undefined,
  matches: SnnRouteMatch[]
): TurnTimeseriesContext {
  const prevPotentials: Record<string, number> = {};
  if (rawPotentials) {
    const topEntries = Object.entries(rawPotentials)
      .filter(([, v]) => v >= 20)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);
    for (const [k, v] of topEntries) {
      prevPotentials[k] = Math.min(180, Math.round(v));
    }
  }

  const lastActiveSkillIds = matches.map((m) => m.skillId);
  const lastNextSkills = matches
    .map((m) => m.nextSkill)
    .filter((x): x is string => Boolean(x));

  return {
    prevPotentials,
    lastActiveSkillIds,
    lastNextSkills,
  };
}

/** 시계열 라우팅 텔레메트리 1행 추가 (Fail-Open) */
export function appendRouteTelemetry(filePath: string, record: RouteTelemetryRecord): void {
  try {
    appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // 텔레메트리 기록 실패가 라우팅/대화를 막지 않도록 Fail-Open 유지
  }
}

/** 최근 N건의 라우팅 시계열 텔레메트리 로드 */
export function loadRecentTelemetry(
  filePath: string,
  limit: number = SKILL_CONTROLLER_LIMITS.TIMESERIES_DRIFT_WINDOW
): RouteTelemetryRecord[] {
  if (!existsSync(filePath)) return [];
  try {
    const lines = readFileSync(filePath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const slice = lines.slice(Math.max(0, lines.length - limit));
    const out: RouteTelemetryRecord[] = [];
    for (const line of slice) {
      try {
        out.push(JSON.parse(line) as RouteTelemetryRecord);
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 최근 시계열 이동창에서 스킬별 채택률·무시율(오탐 자석)·미탐 드리프트 분석
 */
export function analyzeTimeseriesDrift(records: RouteTelemetryRecord[]): SkillDriftSummary[] {
  const map = new Map<
    string,
    { fire: number; adopted: number; ignored: number; missed: number }
  >();

  const ensure = (id: string) => {
    let cur = map.get(id);
    if (!cur) {
      cur = { fire: 0, adopted: 0, ignored: 0, missed: 0 };
      map.set(id, cur);
    }
    return cur;
  };

  for (const r of records) {
    for (const id of r.matchedSkills || []) ensure(id).fire++;
    for (const id of r.adoptedSkills || []) ensure(id).adopted++;
    for (const id of r.ignoredSkills || []) ensure(id).ignored++;
    for (const id of r.missedSkills || []) ensure(id).missed++;
  }

  const summaries: SkillDriftSummary[] = [];
  map.forEach((stat, skillId) => {
    const judged = stat.adopted + stat.ignored;
    const ignoreRate = judged > 0 ? Number((stat.ignored / judged).toFixed(3)) : 0;

    let driftAlert = false;
    let reason: string | undefined;

    if (judged >= 3 && ignoreRate >= SKILL_CONTROLLER_LIMITS.TIMESERIES_DRIFT_IGNORE_ALERT) {
      driftAlert = true;
      reason = `최근 무시율 ${Math.round(ignoreRate * 100)}% (${stat.ignored}/${judged}) — 오탐 자석 드리프트 의심`;
    } else if (stat.missed >= 3) {
      driftAlert = true;
      reason = `최근 미주입 직접 열람 ${stat.missed}회 — 반복 미탐 감지`;
    }

    summaries.push({
      skillId,
      fireCount: stat.fire,
      adoptedCount: stat.adopted,
      ignoredCount: stat.ignored,
      missedCount: stat.missed,
      ignoreRate,
      driftAlert,
      reason,
    });
  });

  return summaries.sort((a, b) => Number(b.driftAlert) - Number(a.driftAlert) || b.fireCount - a.fireCount);
}

export interface EvalScoreTrend {
  samples: number;
  latestAvg: number;
  direction: "상승" | "안정" | "하락";
  deltaFromWindowStart: number;
}

/** .skill_eval_history.jsonl 시계열 기반 전체 평균 점수 추세 분석 */
export function computeEvalScoreTrend(evalHistoryPath: string, windowSize = 10): EvalScoreTrend | null {
  if (!existsSync(evalHistoryPath)) return null;
  try {
    const lines = readFileSync(evalHistoryPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) return null;

    const recent = lines.slice(Math.max(0, lines.length - windowSize));
    const avgs: number[] = [];
    for (const line of recent) {
      try {
        const obj = JSON.parse(line) as { scores?: Record<string, number> };
        const vals = Object.values(obj.scores || {});
        if (vals.length > 0) {
          avgs.push(vals.reduce((a, b) => a + b, 0) / vals.length);
        }
      } catch {}
    }
    if (avgs.length === 0) return null;

    const first = avgs[0];
    const latest = avgs[avgs.length - 1];
    const diff = Number((latest - first).toFixed(1));
    const direction: EvalScoreTrend["direction"] =
      diff >= 1.0 ? "상승" : diff <= -1.0 ? "하락" : "안정";

    return {
      samples: avgs.length,
      latestAvg: Number(latest.toFixed(1)),
      direction,
      deltaFromWindowStart: diff,
    };
  } catch {
    return null;
  }
}

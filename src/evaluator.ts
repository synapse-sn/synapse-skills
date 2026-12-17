/**
 * 스킬 수정 감지 자동 재평가 엔진 (SHA-256 증분 감지 + 100점 5축 + SNN 트리거 회귀 + 보안 게이트 + 스냅샷)
 * - Obsidian에서 스킬을 수정하면 변경 해시를 감지해 즉시 재평가
 * - 수정 전 직전 통과 버전을 .skill_snapshots/에 자동 백업 (원클릭 롤백 지원)
 * - Obsidian 친화적 마크다운 리포트(SKILL_EVAL_REPORT.md) 및 시계열 JSONL 자동 기록
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SKILL_CONTROLLER_LIMITS, type SkillControllerPaths } from "./config";
import { runSkillSecurityGate } from "./securityGate";
import { loadSnnWeights, routeWithSnn, saveSnnWeights, trainSnnSelector } from "./snnSelector";
import { loadHardNegatives } from "./selfImprove";
import { evaluateSkillConsolidation } from "./skillSynthesis";
import { analyzeTimeseriesDrift, computeEvalScoreTrend, loadRecentTelemetry } from "./timeseries";
import type {
  SkillEntry,
  SkillEvalBreakdown,
  SkillEvalResult,
  SkillEvalStateCache,
  SnnWeightsStore,
  TriggerEvalSummary,
} from "./types";

const DEPRECATED_DAEMON_RE = /\b(?:biophys_daemon|ai_seed\.json|sos_signal\.json)\b/i;
const FORBIDDEN_PRACTICE_RE = /\b(?:npm\s+install|npx\s+shadcn|console\.log\s*\()/i;
const DEFENSIVE_LINE_RE = /(금지|사용하지\s*않|대신|ban|never|do\s+not|avoid)/i;

export function loadEvalStateCache(path: string): SkillEvalStateCache {
  if (!existsSync(path)) {
    return { version: 1, updatedAt: new Date(0).toISOString(), skills: {} };
  }
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SkillEvalStateCache;
  } catch {
    return { version: 1, updatedAt: new Date(0).toISOString(), skills: {} };
  }
}

export function saveEvalStateCache(path: string, state: SkillEvalStateCache): void {
  writeFileSync(path, JSON.stringify(state, null, 2), "utf8");
}

function saveAutoSnapshot(paths: SkillControllerPaths, skill: SkillEntry): void {
  const dir = join(paths.snapshotsDir, skill.id);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const snapFile = join(dir, `${stamp}_${skill.sha256.slice(0, 8)}.md`);
  writeFileSync(snapFile, skill.rawContent, "utf8");

  // 오래된 스냅샷 자동 정리
  const files = readdirSync(dir).sort();
  while (files.length > SKILL_CONTROLLER_LIMITS.MAX_SNAPSHOTS_PER_SKILL) {
    const oldest = files.shift();
    if (oldest) rmSync(join(dir, oldest), { force: true });
  }
}

function scoreToGrade(score: number, blocked: boolean): SkillEvalResult["grade"] {
  if (blocked) return "BLOCKED";
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}

function evaluateTriggerAccuracy(skill: SkillEntry, snnStore: SnnWeightsStore): TriggerEvalSummary | undefined {
  const pos = skill.meta.shouldTrigger || [];
  const neg = skill.meta.shouldNotTrigger || [];
  if (pos.length === 0 && neg.length === 0) return undefined;

  let tp = 0;
  let fn = 0;
  let fp = 0;
  let tn = 0;
  const failedCases: string[] = [];

  for (const q of pos) {
    const res = routeWithSnn(snnStore, q, { topK: 3 });
    if (res.matches.some((m) => m.skillId === skill.id)) {
      tp++;
    } else {
      fn++;
      failedCases.push(`[미발화] "${q}"`);
    }
  }

  for (const q of neg) {
    const res = routeWithSnn(snnStore, q, { topK: 2 });
    if (res.matches.some((m) => m.skillId === skill.id)) {
      fp++;
      failedCases.push(`[오발화] "${q}"`);
    } else {
      tn++;
    }
  }

  const totalCases = pos.length + neg.length;
  const passedCases = tp + tn;
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);

  return {
    totalCases,
    passedCases,
    precision: Number(precision.toFixed(3)),
    recall: Number(recall.toFixed(3)),
    failedCases,
  };
}

export interface EvaluateAllOptions {
  runNativeSecurityScan?: boolean;
  forceAll?: boolean;
  writeReport?: boolean;
}

export interface EvaluateAllOutput {
  results: SkillEvalResult[];
  snnStore: SnnWeightsStore;
  changedSkillIds: string[];
  blockedSkillIds: string[];
  topLevelTokenTotal: number;
  globalBudgetExceeded: boolean;
}

/**
 * 전체 활성/관리 스킬에 대해 보안 게이트 + SNN 재학습 + 100점 5축 평가 + 스냅샷 + Obsidian 리포트 생성
 */
export function evaluateAllSkills(
  skills: SkillEntry[],
  paths: SkillControllerPaths,
  options: EvaluateAllOptions = {}
): EvaluateAllOutput {
  const activeSkills = skills.filter((s) => s.zone !== "archived");
  const prevState = loadEvalStateCache(paths.evalStatePath);
  const now = new Date().toISOString();

  // 1단계: 모든 스킬에 Fail-Closed 보안 게이트 선행 실행
  const securityMap = new Map<string, ReturnType<typeof runSkillSecurityGate>>();
  const blockedSkillIds: string[] = [];
  for (const s of activeSkills) {
    const sec = runSkillSecurityGate(s, {
      runNativeScanner: options.runNativeSecurityScan ?? true,
      synapseSecurityBin: paths.synapseSecurityBin,
    });
    securityMap.set(s.id, sec);
    if (sec.blocked) blockedSkillIds.push(s.id);
  }

  // 2단계: 보안 통과 스킬들로 초경량 Int8 SNN v3 자동 재학습 (축적된 하드 네거티브 + 기존 자기개선 계승)
  const blockedSet = new Set(blockedSkillIds);
  const hardNegatives = loadHardNegatives(paths.hardNegativesPath);
  const previousStore = loadSnnWeights(paths.snnWeightsPath);
  const snnStore = trainSnnSelector(activeSkills, blockedSet, SKILL_CONTROLLER_LIMITS.SNN_FEATURE_DIM, {
    hardNegatives,
    previousStore,
  });
  if (options.writeReport !== false) {
    saveSnnWeights(paths.snnWeightsPath, snnStore);
  }

  // 중복 이름 및 1단계 상시 노출 conflicts_with 충돌 맵 사전 계산
  const nameCounts = new Map<string, number>();
  const topLevelIds = new Set(activeSkills.filter((x) => x.zone === "toplevel").map((x) => x.id));
  for (const s of activeSkills) {
    const key = (s.name || s.id).toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  }

  const changedSkillIds: string[] = [];
  const results: SkillEvalResult[] = [];

  for (const s of activeSkills) {
    const prev = prevState.skills[s.id];
    const changed = !prev || prev.sha256 !== s.sha256;
    if (changed) {
      changedSkillIds.push(s.id);
      if (options.writeReport !== false) {
        saveAutoSnapshot(paths, s);
      }
    }

    const sec = securityMap.get(s.id)!;
    const feedback: string[] = [];

    // 축 1: 규격 적합성 (20점)
    let specCompliance = 20;
    if (!s.name) {
      specCompliance -= 8;
      feedback.push("Frontmatter에 `name` 필드가 누락되었습니다.");
    } else if (s.name.toLowerCase() !== s.id.toLowerCase()) {
      specCompliance -= 4;
      feedback.push(`폴더명('${s.id}')과 Frontmatter name('${s.name}')을 일치시키세요.`);
    }
    if (!s.description) {
      specCompliance -= 8;
      feedback.push("Frontmatter에 `description` 필드가 누락되었습니다.");
    }
    if (s.zone === "toplevel" && s.depth > 1) {
      specCompliance -= 6;
      feedback.push("1단계 깊이(`skills/<name>/SKILL.md`) 위반: 자동 로드되지 않습니다.");
    }
    specCompliance = Math.max(0, specCompliance);

    // 축 2: 토큰 효율성 (20점)
    let tokenEfficiency = 20;
    if (s.description.length < SKILL_CONTROLLER_LIMITS.MIN_DESC_CHARS) {
      tokenEfficiency -= 5;
      feedback.push("description이 너무 짧아 용도 판별이 어렵습니다.");
    } else if (s.description.length > SKILL_CONTROLLER_LIMITS.MAX_DESC_CHARS) {
      tokenEfficiency -= 6;
      feedback.push(`description이 ${s.description.length}자로 과도합니다(${SKILL_CONTROLLER_LIMITS.MAX_DESC_CHARS}자 이하 권장).`);
    }
    if (s.id !== "synapse-router") {
      if (s.lineCount < SKILL_CONTROLLER_LIMITS.MIN_RECOMMENDED_LINES) {
        tokenEfficiency -= 6;
        feedback.push(`본문이 ${s.lineCount}줄로 스텁 수준입니다(구체적 절차·체크리스트 보강 권장).`);
      } else if (s.lineCount > SKILL_CONTROLLER_LIMITS.MAX_RECOMMENDED_LINES) {
        tokenEfficiency -= 5;
        feedback.push(`본문이 ${s.lineCount}줄로 비대합니다(${SKILL_CONTROLLER_LIMITS.MAX_RECOMMENDED_LINES}줄 이하로 압축 권장).`);
      }
    }
    tokenEfficiency = Math.max(0, tokenEfficiency);

    // 축 3: 실행 명확성 + SNN 트리거 정밀도 (20점)
    let actionability = 20;
    const hasHeadings = /^##\s+/m.test(s.bodyContent);
    const hasStepsOrList = /^(?:\d+\.|-|\*)\s+/m.test(s.bodyContent);
    const hasCodeOrCommand = /```|`[^`]+`/.test(s.bodyContent);
    if (!hasHeadings) {
      actionability -= 5;
      feedback.push("구조화된 섹션(`## ...`)을 추가하세요.");
    }
    if (!hasStepsOrList) {
      actionability -= 6;
      feedback.push("단계별 실행 절차나 체크리스트 목록이 필요합니다.");
    }
    if (!hasCodeOrCommand) {
      actionability -= 4;
      feedback.push("구체적 실행 명령 또는 코드 패턴 예시를 포함하세요.");
    }

    const triggerEval = s.id === "synapse-router" ? undefined : evaluateTriggerAccuracy(s, snnStore);
    if (triggerEval && triggerEval.failedCases.length > 0) {
      const penalty = Math.min(8, triggerEval.failedCases.length * 3);
      actionability -= penalty;
      feedback.push(`SNN 트리거 회귀 실패 ${triggerEval.failedCases.length}건: ${triggerEval.failedCases.slice(0, 2).join(", ")}`);
    }
    actionability = Math.max(0, actionability);

    // 축 4: 규칙 일관성 & 무충돌 (20점)
    let consistencyNoConflict = 20;
    const key = (s.name || s.id).toLowerCase();
    if ((nameCounts.get(key) || 0) > 1) {
      consistencyNoConflict -= 10;
      feedback.push(`중복 스킬명('${s.name || s.id}')이 감지되었습니다.`);
    }
    for (const conflictId of s.meta.conflictsWith || []) {
      if (s.zone === "toplevel" && topLevelIds.has(conflictId)) {
        consistencyNoConflict -= 6;
        feedback.push(`1단계 상시 노출 상호배타 스킬('${conflictId}')과 동시 활성화 상태입니다.`);
      }
    }
    const rawLines = s.rawContent.split(/\r?\n/);
    let ruleViolationCount = 0;
    for (const l of rawLines) {
      if (FORBIDDEN_PRACTICE_RE.test(l) && !DEFENSIVE_LINE_RE.test(l)) {
        ruleViolationCount++;
      }
    }
    if (ruleViolationCount > 0) {
      consistencyNoConflict -= Math.min(8, ruleViolationCount * 4);
      feedback.push(`전역 규칙과 충돌하는 명령(npm/console.log 등) ${ruleViolationCount}건이 감지되었습니다.`);
    }
    consistencyNoConflict = Math.max(0, consistencyNoConflict);

    // 축 5: 보안 & 최신성 (20점)
    let securityFreshness = 20;
    if (sec.blocked) {
      securityFreshness = 0;
      for (const f of sec.findings.filter((x) => x.severity === "CRITICAL")) {
        feedback.push(`[보안 차단 ${f.ruleId}:${f.line}] ${f.message}`);
      }
    } else {
      securityFreshness -= sec.highCount * 7 + sec.mediumCount * 3;
      for (const f of sec.findings) {
        feedback.push(`[보안 경고 ${f.ruleId}:${f.line}] ${f.message}`);
      }
    }
    if (DEPRECATED_DAEMON_RE.test(s.rawContent)) {
      securityFreshness -= 8;
      feedback.push("폐기된 구 데몬(biophys_daemon/ai_seed.json) 참조가 남아 있습니다.");
    }
    securityFreshness = Math.max(0, securityFreshness);

    const breakdown: SkillEvalBreakdown = {
      specCompliance,
      tokenEfficiency,
      actionability,
      consistencyNoConflict,
      securityFreshness,
    };

    const rawScore =
      breakdown.specCompliance +
      breakdown.tokenEfficiency +
      breakdown.actionability +
      breakdown.consistencyNoConflict +
      breakdown.securityFreshness;
    const score = sec.blocked ? 0 : rawScore;
    const previousScore = prev ? prev.score : null;
    const deltaScore = previousScore !== null ? score - previousScore : null;
    const grade = scoreToGrade(score, sec.blocked);

    results.push({
      skillId: s.id,
      zone: s.zone,
      sha256: s.sha256,
      changedSinceLastEval: changed,
      score,
      previousScore,
      deltaScore,
      grade,
      breakdown,
      security: sec,
      triggerEval,
      feedback,
      evaluatedAt: now,
    });
  }

  const topLevelTokenTotal = activeSkills
    .filter((s) => s.zone === "toplevel")
    .reduce((sum, s) => sum + s.descriptionTokens, 0);
  const globalBudgetExceeded =
    topLevelTokenTotal > SKILL_CONTROLLER_LIMITS.GLOBAL_TOPLEVEL_TOKEN_BUDGET;

  if (options.writeReport !== false) {
    // 상태 캐시 업데이트
    const nextState: SkillEvalStateCache = {
      version: 1,
      updatedAt: now,
      skills: {},
    };
    for (const r of results) {
      nextState.skills[r.skillId] = {
        sha256: r.sha256,
        score: r.score,
        grade: r.grade,
        blocked: r.security.blocked,
        evaluatedAt: r.evaluatedAt,
      };
    }
    saveEvalStateCache(paths.evalStatePath, nextState);

    // 변경된 스킬이 있거나 강제 평가 시 시계열 JSONL 기록
    if (changedSkillIds.length > 0 || options.forceAll) {
      const avgScore =
        results.length > 0
          ? Number((results.reduce((sum, r) => sum + r.score, 0) / results.length).toFixed(1))
          : 0;
      const entry = {
        ts: now,
        totalSkills: results.length,
        avgScore,
        changed: changedSkillIds,
        blocked: blockedSkillIds,
        topLevelTokens: topLevelTokenTotal,
      };
      appendFileSync(paths.evalHistoryPath, `${JSON.stringify(entry)}\n`, "utf8");
    }

    // Obsidian 열람용 마크다운 리포트 자동 작성 (시계열 추세 & 드리프트 & 통합 평가 포함)
    const consolidations = evaluateSkillConsolidation(activeSkills, snnStore);
    writeMarkdownEvalReport(paths, results, topLevelTokenTotal, globalBudgetExceeded, now, consolidations);
  }

  return {
    results,
    snnStore,
    changedSkillIds,
    blockedSkillIds,
    topLevelTokenTotal,
    globalBudgetExceeded,
  };
}

function writeMarkdownEvalReport(
  paths: SkillControllerPaths,
  results: SkillEvalResult[],
  topLevelTokenTotal: number,
  globalBudgetExceeded: boolean,
  evaluatedAt: string,
  consolidations: ReturnType<typeof evaluateSkillConsolidation> = []
): void {
  const reportPath = paths.evalReportPath;
  const avg =
    results.length > 0
      ? (results.reduce((sum, r) => sum + r.score, 0) / results.length).toFixed(1)
      : "0.0";
  const blockedCount = results.filter((r) => r.security.blocked).length;
  const changedCount = results.filter((r) => r.changedSinceLastEval).length;

  const lines: string[] = [
    "# Synapse Skill Evaluation & Security Report",
    "",
    `> **평가 일시**: ${evaluatedAt}  `,
    `> **총 활성·관리 스킬**: ${results.length}개 | **평균 점수**: **${avg} / 100** | **이번 수정 감지**: ${changedCount}개 | **보안 차단(BLOCKED)**: ${blockedCount}개  `,
    `> **1단계 상시 주입 토큰**: **~${topLevelTokenTotal} 토큰** (상한 ${SKILL_CONTROLLER_LIMITS.GLOBAL_TOPLEVEL_TOKEN_BUDGET} 토큰${globalBudgetExceeded ? " — ⚠️ 초과" : " — ✅ 정상"})`,
    "",
    "## 전체 스킬 평가 및 보안 검증 현황",
    "",
    "| 스킬 ID | 영역 | 등급 | 점수 | 변화(Delta) | 보안 | SNN 트리거 | 변경 |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
  ];

  for (const r of results) {
    const deltaStr =
      r.deltaScore === null
        ? "신규"
        : r.deltaScore === 0
          ? "0"
          : r.deltaScore > 0
            ? `+${r.deltaScore}`
            : `${r.deltaScore}`;
    const secStr = r.security.blocked
      ? `🚫 BLOCKED (${r.security.criticalCount}C)`
      : r.security.highCount + r.security.mediumCount > 0
        ? `⚠️ ${r.security.highCount}H/${r.security.mediumCount}M`
        : "✅ PASS";
    const trigStr = r.triggerEval
      ? `${r.triggerEval.passedCases}/${r.triggerEval.totalCases} (${Math.round(r.triggerEval.recall * 100)}%)`
      : "—";
    const changedStr = r.changedSinceLastEval ? "🔄 수정됨" : "동일";
    lines.push(
      `| \`${r.skillId}\` | ${r.zone} | **${r.grade}** | ${r.score} | ${deltaStr} | ${secStr} | ${trigStr} | ${changedStr} |`
    );
  }

  const withFeedback = results.filter((r) => r.feedback.length > 0);
  if (withFeedback.length > 0) {
    lines.push("", "## 개선·보안 피드백");
    for (const r of withFeedback) {
      lines.push(``, `### \`${r.skillId}\` (${r.grade} · ${r.score}점)`);
      for (const fb of r.feedback) {
        lines.push(`- ${fb}`);
      }
    }
  } else {
    lines.push("", "## 개선·보안 피드백", "", "- 모든 스킬이 보안 게이트 및 품질 기준을 통과했습니다.");
  }

  // 시계열 품질 추세 & 드리프트 텔레메트리 섹션
  const trend = computeEvalScoreTrend(paths.evalHistoryPath);
  const telemetry = loadRecentTelemetry(paths.routeTimeseriesPath);
  const drifts = analyzeTimeseriesDrift(telemetry);
  const hardNegCount = loadHardNegatives(paths.hardNegativesPath).length;
  lines.push("", "## 시계열 추세 & 자기개선 텔레메트리");
  if (trend) {
    const sign = trend.deltaFromWindowStart >= 0 ? `+${trend.deltaFromWindowStart}` : `${trend.deltaFromWindowStart}`;
    lines.push(
      `- **평가 점수 추세 (최근 ${trend.samples}회)**: ${trend.direction} (평균 ${trend.latestAvg}점, 구간 변화 ${sign}점)`
    );
  }
  lines.push(`- **누적 라우팅 텔레메트리**: 최근 ${telemetry.length}건 | **하드 네거티브 면역 샘플**: ${hardNegCount}건`);
  const alerts = drifts.filter((d) => d.driftAlert);
  if (alerts.length > 0) {
    for (const a of alerts) {
      lines.push(`- ⚠️ **드리프트 경보 (\`${a.skillId}\`)**: ${a.reason}`);
    }
  } else {
    lines.push("- ✅ 오탐 자석/반복 미탐 드리프트 경보 없음");
  }

  lines.push("", "## 기존 스킬 통합 평가 (Consolidation)");
  if (consolidations.length === 0) {
    lines.push("- ✅ 모든 관리 스킬의 SNN 시냅스·어휘 경계가 명확히 분리되어 있습니다(통합·중첩 경보 0건).");
  } else {
    for (const c of consolidations.slice(0, 8)) {
      const icon = c.verdict === "MERGE_CANDIDATE" ? "🔀" : "⚠️";
      lines.push(
        `- ${icon} **\`${c.skillA}\` ↔ \`${c.skillB}\`** (종합 ${Math.round(c.mergeScore * 100)}% · SNN ${Math.round(c.snnCosineSim * 100)}% · 어휘 ${Math.round(c.lexicalJaccard * 100)}% · 합산 ${c.combinedLines}줄): ${c.recommendation}`
      );
    }
  }

  writeFileSync(reportPath, `${lines.join("\n")}\n`, "utf8");
}

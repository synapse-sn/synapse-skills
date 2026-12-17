/**
 * Synapse Skills 자동 스킬 생성(Auto Skill Synthesis) 및 기존 스킬 통합(Consolidation) 평가 엔진
 * - 1) 시계열 미발화 도메인 쿼리 클러스터링 -> 반복 미커버 패턴 자동 포착
 * - 2) 기존 스킬 쌍 전수 비교(SNN 희소 시냅스 코사인 유사도 + 어휘 자카드 + 상호배타 + 합산 줄 수) -> 통합 가능성 정량 평가
 * - 3) 3방향 자동 분기: CREATE_DRAFT(격리 초안 생성) / ENRICH_EXISTING(기존 스킬 보강) / MERGE_INTO_NEW(통합 재편)
 * - 4) Fail-Closed 보안 게이트(SK-SEC-001~006) + 기존 스킬 회귀 충돌 검사 통과 초안만 _archive_skills/에 생성
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SKILL_CONTROLLER_LIMITS, type SkillControllerPaths } from "./config";
import { loadSkillFile } from "./registry";
import { runSkillSecurityGate } from "./securityGate";
import { encodeQueryDetailed, routeWithSnn, trainSnnSelector } from "./snnSelector";
import { loadRecentTelemetry } from "./timeseries";
import type {
  ConsolidationCandidate,
  RouteTelemetryRecord,
  SkillDraftProposal,
  SkillEntry,
  SnnNeuronWeights,
  SnnWeightsStore,
  SynthesisAndConsolidationReport,
} from "./types";

const TOKEN_SPLIT_RE = /[^a-z0-9가-힣_-]+/g;
const GENERIC_CLUSTER_STOP = new Set([
  "the", "and", "for", "with", "this", "that", "from", "please", "make", "create",
  "해줘", "만들어줘", "고쳐줘", "알려줘", "정리해줘", "진행", "수정", "분석", "확인", "작업", "코드", "파일", "문제", "어떻게",
]);

function extractTerms(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(TOKEN_SPLIT_RE, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !GENERIC_CLUSTER_STOP.has(w));
  return new Set(words);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  a.forEach((x) => {
    if (b.has(x)) inter++;
  });
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

/** 두 뉴런의 양수 희소 시냅스 벡터 간 코사인 유사도 계산 (0..1) */
function positiveSynapseCosine(a: SnnNeuronWeights, b: SnnNeuronWeights): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (const [k, wa] of Object.entries(a.weights)) {
    const effA = wa + (a.deltaWeights?.[k] || 0);
    if (effA <= 0) continue;
    normA += effA * effA;
    const wb = (b.weights[k] || 0) + (b.deltaWeights?.[k] || 0);
    if (wb > 0) dot += effA * wb;
  }
  for (const [k, wb] of Object.entries(b.weights)) {
    const effB = wb + (b.deltaWeights?.[k] || 0);
    if (effB > 0) normB += effB * effB;
  }

  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** 쿼리 집합 스파이크 벡터와 뉴런 양수 시냅스 간 코사인 유사도 */
function queryClusterNeuronSimilarity(
  queries: string[],
  neuron: SnnNeuronWeights,
  dim: number
): number {
  const qVec = new Map<string, number>();
  for (const q of queries) {
    const { spikes } = encodeQueryDetailed(q, dim);
    for (const sp of spikes) {
      const k = String(sp.idx);
      qVec.set(k, (qVec.get(k) || 0) + sp.weight);
    }
  }
  let dot = 0;
  let normQ = 0;
  let normN = 0;
  qVec.forEach((qv, k) => {
    normQ += qv * qv;
    const nw = (neuron.weights[k] || 0) + (neuron.deltaWeights?.[k] || 0);
    if (nw > 0) dot += qv * nw;
  });
  for (const [k, nw] of Object.entries(neuron.weights)) {
    const eff = nw + (neuron.deltaWeights?.[k] || 0);
    if (eff > 0) normN += eff * eff;
  }
  if (normQ === 0 || normN === 0) return 0;
  return dot / (Math.sqrt(normQ) * Math.sqrt(normN));
}

/**
 * 기존 활성/관리 스킬 쌍 전수 평가: SNN 시냅스 코사인 + 어휘 자카드 + 상호배타 + 합산 줄 수
 */
export function evaluateSkillConsolidation(
  activeSkills: SkillEntry[],
  store: SnnWeightsStore
): ConsolidationCandidate[] {
  const managed = activeSkills.filter((s) => s.zone !== "archived" && s.id !== "synapse-router");
  const neuronMap = new Map(store.neurons.map((n) => [n.skillId, n]));
  const lexMap = new Map<string, Set<string>>();

  for (const s of managed) {
    const bag = [
      s.id.replace(/-/g, " "),
      s.description,
      ...(s.meta.aliases || []),
      ...(s.meta.tags || []),
    ].join(" ");
    lexMap.set(s.id, extractTerms(bag));
  }

  const candidates: ConsolidationCandidate[] = [];

  for (let i = 0; i < managed.length; i++) {
    for (let j = i + 1; j < managed.length; j++) {
      const a = managed[i];
      const b = managed[j];
      const na = neuronMap.get(a.id);
      const nb = neuronMap.get(b.id);
      if (!na || !nb) continue;

      const snnCosineSim = Number(positiveSynapseCosine(na, nb).toFixed(3));
      const lexicalJaccard = Number(jaccardSimilarity(lexMap.get(a.id)!, lexMap.get(b.id)!).toFixed(3));
      const mergeScore = Number((snnCosineSim * 0.65 + lexicalJaccard * 0.35).toFixed(3));
      const combinedLines = a.lineCount + b.lineCount;

      const mutuallyExclusive =
        (a.meta.conflictsWith || []).includes(b.id) || (b.meta.conflictsWith || []).includes(a.id);

      if (mergeScore < SKILL_CONTROLLER_LIMITS.CONSOLIDATION_OVERLAP_WARN_MIN) {
        continue;
      }

      const canMerge =
        !mutuallyExclusive &&
        mergeScore >= SKILL_CONTROLLER_LIMITS.CONSOLIDATION_MERGE_SCORE_MIN &&
        combinedLines <= SKILL_CONTROLLER_LIMITS.CONSOLIDATION_MAX_COMBINED_LINES;

      const verdict: ConsolidationCandidate["verdict"] = canMerge ? "MERGE_CANDIDATE" : "OVERLAP_WARN";
      const recommendation = canMerge
        ? `'${a.id}' + '${b.id}' 통합 권장 (종합 유사도 ${Math.round(mergeScore * 100)}%, 합산 ${combinedLines}줄 ≤ ${SKILL_CONTROLLER_LIMITS.CONSOLIDATION_MAX_COMBINED_LINES}줄)`
        : mutuallyExclusive
          ? `'${a.id}' ↔ '${b.id}' 유사도 ${Math.round(mergeScore * 100)}%이나 상호배타(conflicts_with) 스택이므로 통합 대신 키워드 경계 분리 유지`
          : combinedLines > SKILL_CONTROLLER_LIMITS.CONSOLIDATION_MAX_COMBINED_LINES
            ? `'${a.id}' ↔ '${b.id}' 유사도 ${Math.round(mergeScore * 100)}%이나 합산 ${combinedLines}줄로 비대해져 통합 대신 역할 분리 권장`
            : `'${a.id}' ↔ '${b.id}' 중첩 주의(${Math.round(mergeScore * 100)}%) — 공통 태그 정리 또는 점진 통합 검토`;

      candidates.push({
        skillA: a.id,
        skillB: b.id,
        snnCosineSim,
        lexicalJaccard,
        mergeScore,
        combinedLines,
        mutuallyExclusive,
        verdict,
        recommendation,
      });
    }
  }

  return candidates.sort((x, y) => y.mergeScore - x.mergeScore);
}

/** 미발화 쿼리 클러스터링 (유사한 도메인 요청끼리 묶어 반복 패턴 탐지) */
function clusterUnmatchedQueries(queries: string[]): Array<{ queries: string[]; keywords: string[] }> {
  const clusters: Array<{ queries: string[]; termBag: Set<string>; termCounts: Map<string, number> }> = [];

  for (const raw of queries) {
    const q = raw.trim();
    const terms = extractTerms(q);
    if (terms.size < 2) continue;

    let bestIdx = -1;
    let bestSim = 0;
    for (let i = 0; i < clusters.length; i++) {
      const sim = jaccardSimilarity(terms, clusters[i].termBag);
      if (sim > bestSim) {
        bestSim = sim;
        bestIdx = i;
      }
    }

    if (bestIdx !== -1 && bestSim >= SKILL_CONTROLLER_LIMITS.SYNTHESIS_CLUSTER_JACCARD_MIN) {
      const target = clusters[bestIdx];
      target.queries.push(q);
      terms.forEach((t) => {
        target.termBag.add(t);
        target.termCounts.set(t, (target.termCounts.get(t) || 0) + 1);
      });
    } else {
      const termCounts = new Map<string, number>();
      terms.forEach((t) => termCounts.set(t, 1));
      clusters.push({ queries: [q], termBag: new Set(terms), termCounts });
    }
  }

  return clusters
    .filter((c) => c.queries.length >= SKILL_CONTROLLER_LIMITS.SYNTHESIS_MIN_CLUSTER_COUNT)
    .map((c) => {
      const keywords = Array.from(c.termCounts.entries())
        .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
        .slice(0, 6)
        .map(([k]) => k);
      return { queries: Array.from(new Set(c.queries)), keywords };
    })
    .sort((a, b) => b.queries.length - a.queries.length);
}

function makeDraftSlug(keywords: string[], fallbackIndex: number): string {
  const asciiParts = keywords
    .map((k) => k.toLowerCase().replace(/[^a-z0-9]+/g, ""))
    .filter((k) => k.length >= 2)
    .slice(0, 2);
  if (asciiParts.length > 0) {
    return `draft-${asciiParts.join("-")}`;
  }
  return `draft-domain-${fallbackIndex + 1}`;
}

function buildDraftSkillMarkdown(
  draftId: string,
  keywords: string[],
  sampleQueries: string[],
  mergeHint?: string
): string {
  const kwList = keywords.slice(0, 6).join(", ");
  const triggerLines = sampleQueries
    .slice(0, 4)
    .map((q) => `  - "${q.replace(/"/g, "'")}"`)
    .join("\n");
  const mergeNote = mergeHint
    ? `\n> **통합 검토 메모**: ${mergeHint}\n`
    : "";

  return `---
name: ${draftId}
description: 반복 감지된 '${kwList}' 도메인 요청을 일관된 절차와 검증 기준으로 처리하는 자동 생성 초안 스킬.
tier: domain
visibility: private
aliases: [${draftId}${keywords.filter((k) => k.length >= 3).slice(0, 3).map((k) => `, ${k}`).join("")}]
tags: [${kwList}]
workspace_signals: []
conflicts_with: []
should_trigger:
${triggerLines}
should_not_trigger:
  - "오늘 점심 뭐 먹지?"
  - "오늘 날씨 어때?"
---

# ${draftId} (자동 생성 초안 — 검토 후 enable)
${mergeNote}
## 적용 기준
- 시계열 라우팅 로그에서 반복 감지된 핵심 키워드(${kwList}) 관련 작업을 수행할 때 사용합니다.

## 핵심 원칙
1. 변경 전 대상 파일과 영향 범위를 먼저 확인합니다.
2. 모든 상수·경로·환경 설정은 하드코딩하지 않고 설정 모듈/환경 변수로 관리합니다.
3. 예외 처리와 보안 경계를 누락 없이 점검합니다.

## 실행 절차
1. 대상 도메인(${kwList})의 기존 파일과 테스트를 먼저 읽습니다.
2. 단일 책임 원칙(SRP)에 맞춰 최소 범위로 구현·수정합니다.
3. 완료 전 실제 빌드·테스트·정적 검사를 실행해 결과를 검증합니다.

## 금지 사항
- 검증 증거 없이 완료 선언 금지 및 디버그 출력 잔존 금지.

## 검증 기준
- 관련 단위 테스트 통과, 빌드 오류 0건, 보안 게이트 위반 0건 확인.
`;
}

/**
 * 초안 스킬을 기존 활성 스킬과 함께 섀도우 학습했을 때 기존 스킬들의 회귀를 깨뜨리지 않는지 검증
 */
function verifyDraftRegressionSafety(
  draftEntry: SkillEntry,
  activeSkills: SkillEntry[],
  dim: number
): boolean {
  const shadowSkills = [...activeSkills, { ...draftEntry, zone: "managed" as const }];
  const shadowStore = trainSnnSelector(shadowSkills, new Set(), dim);

  let total = 0;
  let passed = 0;
  for (const s of activeSkills) {
    if (s.zone === "archived" || s.id === "synapse-router") continue;
    for (const ex of s.meta.shouldTrigger || []) {
      total++;
      const res = routeWithSnn(shadowStore, ex, { topK: 2 });
      if (res.matches.some((m) => m.skillId === s.id)) passed++;
    }
  }
  return total === 0 || passed / total >= 0.95;
}

/**
 * 자동 스킬 생성 제안 + 기존 스킬 통합 가능성 전수 평가 (+ createDrafts: true 시 격리 초안 안전 생성)
 */
export function synthesizeAndEvaluateSkills(
  activeSkills: SkillEntry[],
  store: SnnWeightsStore,
  paths: SkillControllerPaths,
  options: {
    createDrafts?: boolean;
    extraUnmatchedQueries?: string[];
    telemetryRecords?: RouteTelemetryRecord[];
  } = {}
): SynthesisAndConsolidationReport {
  // 1) 기존 스킬 간 통합 가능성 전수 평가
  const consolidations = evaluateSkillConsolidation(activeSkills, store);

  // 2) 시계열 미발화 도메인 쿼리 수집 및 클러스터링
  const records = options.telemetryRecords || loadRecentTelemetry(paths.routeTimeseriesPath, 120);
  const unmatchedQueries: string[] = [
    ...records
      .filter((r) => (r.matchedSkills || []).length === 0 && r.queryPreview.trim().length >= 6)
      .map((r) => r.queryPreview),
    ...(options.extraUnmatchedQueries || []),
  ];

  const clusters = clusterUnmatchedQueries(unmatchedQueries);
  const proposals: SkillDraftProposal[] = [];
  const createdDrafts: string[] = [];

  for (let i = 0; i < clusters.length; i++) {
    const cl = clusters[i];
    let closestSkillId: string | null = null;
    let closestSimilarity = 0;

    for (const neuron of store.neurons) {
      const sim = queryClusterNeuronSimilarity(cl.queries, neuron, store.featureDim);
      if (sim > closestSimilarity) {
        closestSimilarity = sim;
        closestSkillId = neuron.skillId;
      }
    }
    closestSimilarity = Number(closestSimilarity.toFixed(3));

    const proposedId = makeDraftSlug(cl.keywords, i);
    let decision: SkillDraftProposal["decision"];
    let rationale: string;

    if (closestSkillId && closestSimilarity >= SKILL_CONTROLLER_LIMITS.SYNTHESIS_ENRICH_SIM_THRESHOLD) {
      decision = "ENRICH_EXISTING";
      rationale = `기존 스킬 '${closestSkillId}'와 유사도 ${Math.round(closestSimilarity * 100)}% — 새 스킬 생성 대신 '${closestSkillId}'에 키워드(${cl.keywords.slice(0, 4).join(", ")})·should_trigger 보강 권장`;
    } else if (closestSkillId && closestSimilarity >= SKILL_CONTROLLER_LIMITS.SYNTHESIS_MERGE_SIM_THRESHOLD) {
      decision = "MERGE_INTO_NEW";
      rationale = `기존 스킬 '${closestSkillId}'와 중간 유사도(${Math.round(closestSimilarity * 100)}%) — 신규 분리 전 '${closestSkillId}'와 통합 재편 가능성 검토 권장`;
    } else {
      decision = "CREATE_DRAFT";
      rationale = `기존 스킬과 겹침이 낮은 신규 반복 도메인(${cl.queries.length}회, 최대 유사도 ${Math.round(closestSimilarity * 100)}%) — 격리 초안 생성 대상`;
    }

    const proposal: SkillDraftProposal = {
      proposedId,
      clusterQueries: cl.queries,
      keywords: cl.keywords,
      closestSkillId,
      closestSimilarity,
      decision,
      rationale,
    };

    // --create 옵션 && 신규/통합 초안 대상일 때만 _archive_skills/에 안전 격리 초안 생성
    if (options.createDrafts && (decision === "CREATE_DRAFT" || decision === "MERGE_INTO_NEW")) {
      const draftDir = join(paths.archiveSkillsDir, proposedId);
      const draftPath = join(draftDir, "SKILL.md");
      mkdirSync(draftDir, { recursive: true });
      const md = buildDraftSkillMarkdown(
        proposedId,
        cl.keywords,
        cl.queries,
        decision === "MERGE_INTO_NEW" && closestSkillId
          ? `기존 '${closestSkillId}'와 유사도 ${Math.round(closestSimilarity * 100)}% — 통합 또는 보강 후 활성화 권장`
          : undefined
      );
      writeFileSync(draftPath, md, "utf8");

      const parsed = loadSkillFile(draftPath, paths.archiveSkillsDir, "archived");
      if (parsed) {
        const sec = runSkillSecurityGate(parsed, {
          runNativeScanner: false,
          synapseSecurityBin: paths.synapseSecurityBin,
        });
        const regSafe = verifyDraftRegressionSafety(parsed, activeSkills, store.featureDim);
        proposal.securityBlocked = sec.blocked;
        proposal.regressionSafe = regSafe;

        if (sec.blocked || !regSafe) {
          // Fail-Closed: 보안 위반 또는 기존 스킬 회귀 훼손 초안은 자동 제거
          rmSync(draftDir, { recursive: true, force: true });
          proposal.rationale += ` [Fail-Closed 자동 폐기: 보안차단=${sec.blocked}, 회귀안전=${regSafe}]`;
        } else {
          proposal.draftFilePath = draftPath;
          createdDrafts.push(proposedId);
        }
      } else if (existsSync(draftDir)) {
        rmSync(draftDir, { recursive: true, force: true });
      }
    }

    proposals.push(proposal);
  }

  return {
    unmatchedAnalyzed: unmatchedQueries.length,
    proposals,
    consolidations,
    createdDrafts,
  };
}

/**
 * Synapse Skill Controller 중앙 환경 설정 (하드코딩 분산 방지)
 * - Obsidian 원본을 유일한 저작·편집 SSOT로 사용
 * - 환경 변수로 모든 경로·예산·보안 임계치 오버라이드 가능
 */
import { join } from "node:path";
import { homedir } from "node:os";

export interface SkillControllerPaths {
  /** Obsidian AI Agent 루트 (편집 원본 SSOT) */
  readonly obsidianRoot: string;
  /** 1단계 활성 스킬 폴더 (Junction 대상: ~/.gemini/config/skills, ~/.codex/skills) */
  readonly activeSkillsDir: string;
  /** SNN 라우터가 온디맨드로 로드하는 정예 관리 스킬 폴더 (매 턴 0토큰 유지) */
  readonly managedSkillsDir: string;
  /** 비활성·아카이브 스킬 보관 폴더 (삭제 없이 보존) */
  readonly archiveSkillsDir: string;
  /** 스킬 수정 전 자동 롤백 스냅샷 폴더 */
  readonly snapshotsDir: string;
  /** 스킬 메타 레지스트리(skills.json) */
  readonly registryJsonPath: string;
  /** 스킬 평가 상태 캐시(SHA-256) */
  readonly evalStatePath: string;
  /** 스킬 평가 시계열 이력(JSONL) */
  readonly evalHistoryPath: string;
  /** Obsidian 열람용 마크다운 평가·보안 리포트 */
  readonly evalReportPath: string;
  /** 학습된 초경량 Int8 SNN 가중치 파일 */
  readonly snnWeightsPath: string;
  /** SNN 라우팅 시계열 텔레메트리 로그 (JSONL) */
  readonly routeTimeseriesPath: string;
  /** 자기개선으로 축적된 하드 네거티브 오탐 샘플 저장소 */
  readonly hardNegativesPath: string;
  /** Synapse 모노레포 워크스페이스 스킬 미러 폴더 */
  readonly synapseWorkspaceSkillsDir: string;
  /** 외부 보안 스캐너 바이너리 (동반 스크립트 크로스 검증용) */
  readonly synapseSecurityBin: string;
}

export const SKILL_CONTROLLER_LIMITS = {
  /** 1단계 상시 노출 스킬 Description 전역 토큰 상한 */
  GLOBAL_TOPLEVEL_TOKEN_BUDGET: 200,
  /** 1단계 상시 노출 스킬 개수 소프트 상한 */
  MAX_TOPLEVEL_SKILLS: 3,
  /** 관리 스킬 권장 최소/최대 줄 수 */
  MIN_RECOMMENDED_LINES: 20,
  MAX_RECOMMENDED_LINES: 300,
  /** Description 권장 길이 (자) */
  MIN_DESC_CHARS: 25,
  MAX_DESC_CHARS: 360,
  /** 품질 합격 최소 점수 */
  MIN_PASS_SCORE: 60,
  /** 대규모 추상 변경 상위/대안 모델 검토 에스컬레이션 기준 파일 수 */
  PLAN_SCOPE_ESCALATION_FILES: 10,
  /** SNN v3 선택기 설정 (20-bit 무충돌 희소 해시 공간 + 시계열 + 자기개선) */
  SNN_FEATURE_DIM: 1048576,
  SNN_DEFAULT_THRESHOLD: 72,
  SNN_LATERAL_INHIBITION: 24,
  SNN_DIVISIVE_RATIO: 0.45,
  SNN_DIVISIVE_CAP_MULT: 1.45,
  SNN_LONG_QUERY_MIN_TERMS: 16,
  SNN_LONG_QUERY_MIN_DENSITY: 0.1,
  SNN_TOP_K: 2,
  SNN_TRAIN_EPOCHS: 10,
  /** 시계열 LIF 및 드리프트 설정 */
  TIMESERIES_DECAY_LAMBDA: 0.45,
  TIMESERIES_NEXT_SKILL_PRIOR: 14,
  TIMESERIES_MIN_INPUT_FOR_CARRY: 18,
  TIMESERIES_DRIFT_WINDOW: 40,
  TIMESERIES_DRIFT_IGNORE_ALERT: 0.55,
  /** 자기개선 온라인 R-STDP 및 내재적 가소성 가드레일 */
  SELF_IMPROVE_REWARD_DELTA: 2,
  SELF_IMPROVE_PUNISH_DELTA: -3,
  SELF_IMPROVE_MAX_ABS_DELTA: 24,
  SELF_IMPROVE_MIN_THRESHOLD_MULT: 0.85,
  SELF_IMPROVE_MAX_THRESHOLD_MULT: 1.35,
  SELF_IMPROVE_MAX_HARD_NEGATIVES: 200,
  /** 훅 슬라이딩 중복 방지 TTL(턴) 및 자동 자기개선 누적 트리거 */
  HOOK_INJECT_TTL_TURNS: 8,
  HOOK_AUTO_EVOLVE_FEEDBACK_THRESHOLD: 5,
  /** 자동 스킬 생성 및 기존 스킬 통합(Consolidation) 평가 임계치 */
  SYNTHESIS_MIN_CLUSTER_COUNT: 3,
  SYNTHESIS_CLUSTER_JACCARD_MIN: 0.22,
  SYNTHESIS_ENRICH_SIM_THRESHOLD: 0.42,
  SYNTHESIS_MERGE_SIM_THRESHOLD: 0.24,
  CONSOLIDATION_MERGE_SCORE_MIN: 0.34,
  CONSOLIDATION_OVERLAP_WARN_MIN: 0.22,
  CONSOLIDATION_MAX_COMBINED_LINES: 260,
  /** 스냅샷 최대 보존 개수 (스킬당) */
  MAX_SNAPSHOTS_PER_SKILL: 10,
} as const;

/** 컨트롤러가 절대 수정·삭제·이동하지 않는 보호 폴더 목록 */
export const PROTECTED_SKILL_DIRS = new Set<string>([
  ".system",
  "_managed",
  "_archive_skills",
  ".skill_snapshots",
]);

export function resolveSkillPaths(overrides: Partial<SkillControllerPaths> = {}): SkillControllerPaths {
  const home = homedir();
  const obsidianRoot =
    overrides.obsidianRoot ||
    process.env.SYNAPSE_OBSIDIAN_AGENT_ROOT ||
    join(home, "Documents", "Min", "Min", "ai agent");

  const activeSkillsDir = overrides.activeSkillsDir || join(obsidianRoot, "skills");
  const synapseRoot = process.env.SYNAPSE_ROOT_DIR || "D:\\synapse";

  return {
    obsidianRoot,
    activeSkillsDir,
    managedSkillsDir: overrides.managedSkillsDir || join(activeSkillsDir, "_managed"),
    archiveSkillsDir: overrides.archiveSkillsDir || join(obsidianRoot, "_archive_skills"),
    snapshotsDir: overrides.snapshotsDir || join(obsidianRoot, ".skill_snapshots"),
    registryJsonPath: overrides.registryJsonPath || join(obsidianRoot, "skills.json"),
    evalStatePath: overrides.evalStatePath || join(obsidianRoot, ".skill_eval_state.json"),
    evalHistoryPath: overrides.evalHistoryPath || join(obsidianRoot, ".skill_eval_history.jsonl"),
    evalReportPath: overrides.evalReportPath || join(obsidianRoot, "SKILL_EVAL_REPORT.md"),
    snnWeightsPath: overrides.snnWeightsPath || join(obsidianRoot, ".skill_snn_weights.json"),
    routeTimeseriesPath:
      overrides.routeTimeseriesPath || join(obsidianRoot, ".skill_route_timeseries.jsonl"),
    hardNegativesPath:
      overrides.hardNegativesPath || join(obsidianRoot, ".skill_hard_negatives.json"),
    synapseWorkspaceSkillsDir:
      overrides.synapseWorkspaceSkillsDir || join(synapseRoot, ".agents", "skills"),
    synapseSecurityBin:
      overrides.synapseSecurityBin || join(synapseRoot, "target", "release", "synapse-security.exe"),
  };
}

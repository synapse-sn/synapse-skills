/**
 * Synapse Skill Controller 데이터 계약 타입 정의
 */

export type SkillTier = "router" | "core" | "design" | "domain" | "archived" | "external";

export type SkillVisibility = "public" | "private";

export type SecuritySeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "INFO";

export interface SkillFrontmatter {
  name: string;
  description: string;
  tier?: SkillTier;
  visibility?: SkillVisibility;
  aliases?: string[];
  tags?: string[];
  workspaceSignals?: string[];
  conflictsWith?: string[];
  nextSkill?: string;
  shouldTrigger?: string[];
  shouldNotTrigger?: string[];
}

export interface SkillEntry {
  /** 폴더명 기준 식별자 */
  id: string;
  /** Frontmatter name (누락 시 빈 문자열) */
  name: string;
  /** Frontmatter description */
  description: string;
  /** SKILL.md 절대 경로 */
  filePath: string;
  /** 스킬 폴더 절대 경로 */
  dirPath: string;
  /** 현재 배치 영역 */
  zone: "toplevel" | "managed" | "archived";
  /** 스킬 디렉터리 깊이 (1이면 1단계 자동 로드, 2 이상이면 중첩) */
  depth: number;
  /** 원문 텍스트 */
  rawContent: string;
  /** 본문 텍스트 (Frontmatter 제외) */
  bodyContent: string;
  /** 총 줄 수 */
  lineCount: number;
  /** Description 추정 토큰 수 */
  descriptionTokens: number;
  /** 전체 추정 토큰 수 */
  totalTokens: number;
  /** SHA-256 해시 (변경 감지용) */
  sha256: string;
  /** 파싱된 Frontmatter 메타 */
  meta: SkillFrontmatter;
  /** 동반 코드 파일 목록 (.ts/.js/.py/.rs/.ps1/.sh) */
  companionScripts: string[];
}

export interface SecurityFinding {
  ruleId: "SK-SEC-001" | "SK-SEC-002" | "SK-SEC-003" | "SK-SEC-004" | "SK-SEC-005" | "SK-SEC-006";
  severity: SecuritySeverity;
  line: number;
  message: string;
  snippet?: string;
}

export interface SkillSecurityReport {
  skillId: string;
  blocked: boolean;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  findings: SecurityFinding[];
}

export interface SkillEvalBreakdown {
  specCompliance: number;      // 0..20
  tokenEfficiency: number;     // 0..20
  actionability: number;       // 0..20
  consistencyNoConflict: number; // 0..20
  securityFreshness: number;   // 0..20
}

export interface TriggerEvalSummary {
  totalCases: number;
  passedCases: number;
  precision: number; // 0..1
  recall: number;    // 0..1
  failedCases: string[];
}

export interface SkillEvalResult {
  skillId: string;
  zone: SkillEntry["zone"];
  sha256: string;
  changedSinceLastEval: boolean;
  score: number;
  previousScore: number | null;
  deltaScore: number | null;
  grade: "A" | "B" | "C" | "D" | "F" | "BLOCKED";
  breakdown: SkillEvalBreakdown;
  security: SkillSecurityReport;
  triggerEval?: TriggerEvalSummary;
  feedback: string[];
  evaluatedAt: string;
}

export interface SnnNeuronWeights {
  skillId: string;
  /** Int8 양자화 희소 가중치 (featureIndex -> weight [-127..127]) */
  weights: Record<string, number>;
  /** 자기개선 온라인 R-STDP 누적 레이어 (원본 가중치와 분리 보존) */
  deltaWeights?: Record<string, number>;
  /** 내재적 가소성으로 미세 조정될 수 있는 활성 임계치 */
  threshold: number;
  /** 내재적 가소성 기준 임계치 */
  baseThreshold?: number;
  aliases: string[];
  workspaceSignals: string[];
  conflictsWith: string[];
  nextSkill?: string;
  filePath: string;
}

export interface SnnWeightsStore {
  version: number;
  featureDim: number;
  trainedAt: string;
  neurons: SnnNeuronWeights[];
}

export interface TurnTimeseriesContext {
  /** 직전 턴 뉴런별 막전위 스냅샷 (LIF 감쇠 잔류용) */
  prevPotentials?: Record<string, number>;
  /** 직전 턴에 발화한 스킬 ID */
  lastActiveSkillIds?: string[];
  /** 직전 턴 발화 스킬의 next_skill 체인 후보 */
  lastNextSkills?: string[];
}

export interface SnnRouteMatch {
  skillId: string;
  filePath: string;
  membranePotential: number;
  reason: "explicit_alias" | "snn_spike" | "workspace_boost" | "timeseries_carry";
  nextSkill?: string;
}

export interface SnnRouteResult {
  matches: SnnRouteMatch[];
  inhibited: string[];
  latencyMs: number;
  escalationWarning?: string;
  workspaceSignalsDetected: string[];
  /** 다음 턴 시계열 LIF 감쇠에 넘길 뉴런별 막전위 스냅샷 */
  rawPotentials?: Record<string, number>;
}

export interface RouteTelemetryRecord {
  ts: string;
  conversationId: string;
  queryHash: string;
  queryPreview: string;
  matchedSkills: string[];
  topPotential: number;
  latencyMs: number;
  /** 암묵적 피드백으로 추후 판명된 채택/무시/미탐 스킬 */
  adoptedSkills?: string[];
  ignoredSkills?: string[];
  missedSkills?: string[];
}

export interface SkillDriftSummary {
  skillId: string;
  fireCount: number;
  adoptedCount: number;
  ignoredCount: number;
  missedCount: number;
  ignoreRate: number;
  driftAlert: boolean;
  reason?: string;
}

export interface HardNegativeEntry {
  query: string;
  skillId: string;
  count: number;
  lastSeenAt: string;
}

export interface ImplicitFeedbackEvent {
  query: string;
  injectedSkills: string[];
  actuallyReadSkills: string[];
  adoptedSkills: string[];
  ignoredSkills: string[];
  missedSkills: string[];
}

export interface SelfImproveResult {
  applied: boolean;
  rewardEvents: number;
  punishEvents: number;
  missEvents: number;
  hardNegativesAdded: number;
  thresholdAdjustments: Array<{ skillId: string; before: number; after: number }>;
  regressionPassed: boolean;
  message: string;
}

export interface ConsolidationCandidate {
  skillA: string;
  skillB: string;
  /** SNN 20-bit 희소 양수 시냅스 코사인 유사도 (0..1) */
  snnCosineSim: number;
  /** 태그·별칭·설명 자카드 중복도 (0..1) */
  lexicalJaccard: number;
  /** 통합 종합 점수 (0..1) */
  mergeScore: number;
  /** 합산 본문 줄 수 */
  combinedLines: number;
  /** conflicts_with 상호배타 여부 */
  mutuallyExclusive: boolean;
  /** 판정: 통합 권장 / 경계 분리 권장 */
  verdict: "MERGE_CANDIDATE" | "OVERLAP_WARN";
  recommendation: string;
}

export interface SkillDraftProposal {
  proposedId: string;
  clusterQueries: string[];
  keywords: string[];
  /** 기존 스킬 대비 최대 유사도 및 대상 */
  closestSkillId: string | null;
  closestSimilarity: number;
  /** 3방향 판정: 신규 초안 생성 / 기존 스킬 보강 / 기존 스킬 통합 재편 */
  decision: "CREATE_DRAFT" | "ENRICH_EXISTING" | "MERGE_INTO_NEW";
  /** --create 실행 시 생성된 격리 초안 경로(_archive_skills/draft-*) */
  draftFilePath?: string;
  /** 생성 초안 보안 게이트 통과 여부 */
  securityBlocked?: boolean;
  /** 기존 스킬 회귀 훼손 여부 (true면 충돌 없음) */
  regressionSafe?: boolean;
  rationale: string;
}

export interface SynthesisAndConsolidationReport {
  unmatchedAnalyzed: number;
  proposals: SkillDraftProposal[];
  consolidations: ConsolidationCandidate[];
  createdDrafts: string[];
}

export interface SkillEvalStateCache {
  version: number;
  updatedAt: string;
  skills: Record<
    string,
    {
      sha256: string;
      score: number;
      grade: SkillEvalResult["grade"];
      blocked: boolean;
      evaluatedAt: string;
    }
  >;
}

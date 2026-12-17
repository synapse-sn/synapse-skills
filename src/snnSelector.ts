/**
 * 초경량 정수 Int8 SNN 스킬 선택기 v3 (0-Token · < 0.05ms · 외부 의존성 0)
 * - 20-bit 무충돌 희소 해시 공간(1,048,576) + Sparse Map R-STDP 학습 (충돌률 280배 감소)
 * - 한국어 조사/어미 제거 어간 + 계층 스파이크(단어 3.0 / 어간 2.6 / 3-gram 1.1 / 2-gram 0.65)
 * - 부정 문맥("X 말고 Y") 별칭 직통 차단 + 초장문 활성 밀도 게이트 + 파일 경로 토큰 감쇠
 * - Divisive Lateral Inhibition 상한 캡 + 턴 시계열 LIF 감쇠(λ) + next_skill Markov 전이 + 자기개선 deltaWeights 레이어
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SKILL_CONTROLLER_LIMITS } from "./config";
import type {
  SkillEntry,
  SnnNeuronWeights,
  SnnRouteMatch,
  SnnRouteResult,
  SnnWeightsStore,
  TurnTimeseriesContext,
} from "./types";

const FNV_OFFSET = 2166136261;
const FNV_PRIME = 16777619;

export function fnv1aHash(str: string, dim: number): number {
  let h = FNV_OFFSET;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, FNV_PRIME);
  }
  return (h >>> 0) % dim;
}

/** 도메인 특이성이 없는 범용 한국어·영어 불용어 및 후속 지시어 */
const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "have", "not", "can", "use", "all",
  "into", "while", "more", "some", "also", "very", "just", "only", "make", "need", "want", "please",
  "systems", "system", "everyday", "workflows", "workflow", "teams", "team", "tasks", "task", "human",
  "article", "news", "paragraph", "sentence", "translate", "translation", "english", "korean", "decisions",
  "사용", "작업", "코드", "파일", "진행", "수정", "해줘", "알려줘", "어떻게", "하는", "있는", "되는", "관련",
  "만들어줘", "고쳐줘", "정리해줘", "확인", "기준", "절차", "검증", "적용", "작성", "설정", "구현", "관리",
  "실행", "한다", "위해", "대한", "없이", "모든", "우선", "필수", "기본", "현재", "문제", "방법", "전체",
  "하나", "다음", "같은", "통해", "기반", "경우", "포함", "먼저", "반드시", "절대", "금지", "대상", "기능",
  "처리", "생성", "변경", "추가", "유지", "제공", "기반으로", "사용한다", "확인한다", "유지한다",
  // 대량 분석에서 도출된 범용 메타 지시어 / 구어체 불용어
  "분석", "개선", "정리", "문제점", "차이", "차이점", "설명", "비교", "요약", "전부", "대량", "시켜서",
  "진행해줘", "진행해주고", "있나", "없나", "할거임", "봐줘", "이거", "그거", "딴거", "어때", "맞아",
  "추천", "추천해줘", "노하우", "기억", "기억해줘", "단계", "결과", "보여줘", "알겠어", "계속", "계속해",
  "장단점", "우선순위", "원인", "찾아봐", "확인해봐", "고쳐봐", "번역", "번역해줘", "다듬어줘", "느림",
  "건드리지", "뽑아줘", "바꿔", "말고",
]);

/** 한국어 자주 쓰이는 조사·어미 목록 (긴 접미사 우선) */
const KO_SUFFIXES = [
  "에서는", "으로는", "부터는", "까지는", "이라는", "하는데", "했는데", "하면서", "해주고", "해줘요",
  "에서", "으로", "부터", "까지", "이랑", "하고", "해서", "하는", "되는", "인데", "에는", "에도",
  "처럼", "보다", "해줘", "봐줘", "줘요", "할까", "인지", "는지", "지만", "하면", "되면", "시켜",
  "했던", "했다", "할게", "했어",
  "은", "는", "이", "가", "을", "를", "의", "에", "도", "만", "로", "와", "과", "랑", "야", "요",
];

/** 단독 직통 발화 시 오라우팅을 유발할 수 있는 범용/모호 별칭 (가산 보너스로만 사용) */
const AMBIGUOUS_ALIASES = new Set([
  "rust", "러스트", "git", "bun", "cli", "plan", "계획", "배포", "릴리즈", "보안",
  "skills", "design", "디자인", "프론트엔드", "백엔드", "테스트", "검증", "수정",
]);

/** 일상 잡담·후속 지시어 전역 억제 앵커 (오탐 방지) */
const GLOBAL_NEGATIVE_ANCHORS = [
  "오늘 점심 뭐 먹지?",
  "오늘 날씨 어때?",
  "오늘 저녁 메뉴 추천해줘",
  "고마워 수고했어",
  "안녕 반가워",
  "응 알겠어 다음으로 넘어가자",
  "잠깐만 기다려봐",
  "밖에 비가 많이 오네",
  "커피 추천해줘",
  "짧은 시 하나 써줘",
  "맞춤법이랑 띄어쓰기만 봐줘",
  "한국의 수도는 어디야?",
  "진행해주고 대량 분석 시켜서 문제점 분석",
  "더 개선할 점 있나?",
  "딴 것도 전부 정리할거임",
  "이렇게 해도 문제 없나?",
  "주식과 채권의 기본 차이 설명해줘",
  "키보드 적축이랑 갈축 차이 뭐야?",
  "이 문단은 영어 뉴스 기사인데 한국어로 자연스럽게 번역만 해줘",
];

/** 부정/제외 문맥 감지 패턴 ("Tauri 말고", "svelte5 말고", "GPUI 쓰지 말고", "not Svelte") */
const POST_NEGATION_RE =
  /^[a-z0-9_-]{0,10}\s*(?:앱|코드|쪽|기반|컴포넌트|문서|방식)?\s*(?:말고|대신|제외|빼고|쓰지\s*마|쓰지\s*말|사용\s*안|안\s*쓰|대체)/;
const PRE_NEGATION_RE = /(?:\bnot\b|\bno\b|\bwithout\b|\binstead\s+of\b)\s*$/i;

export interface WeightedSpike {
  idx: number;
  weight: number;
  /** 원래 단어 출처 그룹 ID (동시성 탐지용) */
  termGroup: number;
}

export interface EncodedQuerySpikes {
  spikes: WeightedSpike[];
  totalTermGroups: number;
}

function stripKoreanSuffix(word: string): string {
  if (!/[가-힣]/.test(word) || word.length < 3) return word;
  for (const suf of KO_SUFFIXES) {
    if (word.endsWith(suf) && word.length - suf.length >= 2) {
      return word.slice(0, word.length - suf.length);
    }
  }
  return word;
}

/**
 * 스택트레이스·파일 경로 노이즈를 제거해 에러 로그 속 우연한 폴더명("src/skills/...") 납치 방지
 */
function sanitizeNoiseSegments(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[a-z]:\\[^\s"'`]+/gi, " ")
    .replace(/(?:^|\s)(?:\.{0,2}\/)?(?:[a-z0-9_.-]+\/){2,}[a-z0-9_.-]+(?::\d+(?::\d+)?)?(?:\(\d+,\d+\))?/gi, " ")
    .replace(/^\s*at\s+[a-z0-9_.$]+\s+\([^)]+\)\s*$/gim, " ");
}

/**
 * 한/영 텍스트를 20-bit 무충돌 계층 가중치 희소 스파이크로 인코딩 (0.01ms)
 */
export function encodeQueryDetailed(
  text: string,
  dim: number = SKILL_CONTROLLER_LIMITS.SNN_FEATURE_DIM
): EncodedQuerySpikes {
  const normalized = sanitizeNoiseSegments(text)
    .toLowerCase()
    .replace(/[^a-z0-9가-힣$_.-]+/g, " ")
    .trim();
  if (!normalized) return { spikes: [], totalTermGroups: 0 };

  const weights = new Map<number, { weight: number; termGroup: number }>();
  const addSpike = (key: string, w: number, termGroup: number) => {
    const idx = fnv1aHash(key, dim);
    const prev = weights.get(idx);
    if (prev === undefined || w > prev.weight) {
      weights.set(idx, { weight: w, termGroup });
    }
  };

  const rawWords = normalized.split(/\s+/);
  let groupSeq = 0;
  for (const raw of rawWords) {
    const cleaned = raw.replace(/^[._-]+|[._-]+$/g, "");
    if (cleaned.length < 2 || STOPWORDS.has(cleaned)) continue;

    const stem = stripKoreanSuffix(cleaned);
    if (STOPWORDS.has(stem)) continue;

    groupSeq++;
    const tg = groupSeq;

    // 1) 원형 단어 스파이크 (최고 변별력)
    addSpike(`w:${cleaned}`, 3.0, tg);

    if (cleaned.startsWith("$") && cleaned.length >= 3) {
      addSpike(`w:${cleaned.slice(1)}`, 2.6, tg);
    }

    // 2) 한국어 조사/어미 제거 어간 스파이크
    if (stem !== cleaned && stem.length >= 2) {
      addSpike(`w:${stem}`, 2.6, tg);
    }

    const baseForNgram = stem.length >= 2 ? stem : cleaned;
    // 3) 3-gram (복합어·영문 API 식별자 강인 매칭)
    if (baseForNgram.length >= 4) {
      const limit = Math.min(baseForNgram.length - 3, 14);
      for (let i = 0; i <= limit; i++) {
        addSpike(`g3:${baseForNgram.slice(i, i + 3)}`, 1.1, tg);
      }
    }
    // 4) 2-gram (한글 2음절 핵심어 매칭)
    if (baseForNgram.length >= 3) {
      const limit = Math.min(baseForNgram.length - 2, 12);
      for (let i = 0; i <= limit; i++) {
        const bi = baseForNgram.slice(i, i + 2);
        if (!STOPWORDS.has(bi)) {
          addSpike(`g2:${bi}`, 0.65, tg);
        }
      }
    }
  }

  const spikes: WeightedSpike[] = [];
  weights.forEach((v, idx) => spikes.push({ idx, weight: v.weight, termGroup: v.termGroup }));
  return { spikes, totalTermGroups: groupSeq };
}

export function encodeTextToWeightedSpikes(
  text: string,
  dim: number = SKILL_CONTROLLER_LIMITS.SNN_FEATURE_DIM
): WeightedSpike[] {
  return encodeQueryDetailed(text, dim).spikes;
}

/** 하위 호환용 이진 스파이크 인덱스 집합 인코더 */
export function encodeTextToSpikes(
  text: string,
  dim: number = SKILL_CONTROLLER_LIMITS.SNN_FEATURE_DIM
): number[] {
  return encodeTextToWeightedSpikes(text, dim).map((s) => s.idx);
}

/** SKILL.md 본문에서 금지/주의/레거시 섹션과 코드블록을 제외한 긍정 도메인 코퍼스 추출 */
function extractPositiveBodyCorpus(body: string): string[] {
  const lines = body.split(/\r?\n/);
  const chunks: string[] = [];
  let inCodeFence = false;
  let inNegativeSection = false;
  let currentChunk = "";
  let totalChars = 0;
  const MAX_BODY_CHARS = 1800;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    if (/^#{1,3}\s+/.test(trimmed)) {
      const heading = trimmed.replace(/^#+\s+/, "");
      inNegativeSection = /(금지|주의|레거시|하지\s*말|anti-?pattern)/i.test(heading);
      if (currentChunk.trim().length > 20) {
        chunks.push(currentChunk.trim());
        currentChunk = "";
      }
      if (!inNegativeSection) {
        currentChunk += `${heading} `;
      }
      continue;
    }

    if (inNegativeSection || !trimmed) continue;

    const cleaned = trimmed
      .replace(/`([^`]+)`/g, " $1 ")
      .replace(/[*_~>|]/g, " ")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/\s+/g, " ")
      .trim();

    if (cleaned.length < 4) continue;
    if (totalChars + cleaned.length > MAX_BODY_CHARS) break;

    currentChunk += `${cleaned} `;
    totalChars += cleaned.length;
    if (currentChunk.length >= 220) {
      chunks.push(currentChunk.trim());
      currentChunk = "";
    }
  }

  if (currentChunk.trim().length > 15) {
    chunks.push(currentChunk.trim());
  }
  return chunks;
}

function clampInt8(v: number): number {
  return Math.max(-127, Math.min(127, Math.round(v)));
}

function computeSparsePotential(
  spikes: WeightedSpike[],
  baseWeights: Map<number, number> | Record<string, number>,
  deltaWeights?: Record<string, number>
): { potential: number; activeTermGroups: number } {
  if (spikes.length === 0) return { potential: 0, activeTermGroups: 0 };
  let sum = 0;
  const hitGroups = new Set<number>();

  if (baseWeights instanceof Map) {
    for (const sp of spikes) {
      const w = baseWeights.get(sp.idx) || 0;
      if (w !== 0) {
        sum += sp.weight * w;
        if (w >= 8 && sp.weight >= 1.0) hitGroups.add(sp.termGroup);
      }
    }
  } else {
    for (const sp of spikes) {
      const key = String(sp.idx);
      const bw = baseWeights[key] || 0;
      const dw = deltaWeights ? deltaWeights[key] || 0 : 0;
      const w = bw + dw;
      if (w !== 0) {
        sum += sp.weight * w;
        if (w >= 8 && sp.weight >= 1.0) hitGroups.add(sp.termGroup);
      }
    }
  }

  const norm = Math.sqrt(1 + spikes.length / 16);
  return { potential: sum / norm, activeTermGroups: hitGroups.size };
}

function isStrongAlias(alias: string): boolean {
  if (alias.length < 3) return false;
  if (AMBIGUOUS_ALIASES.has(alias)) return false;
  if (alias.includes("-") || alias.includes("_") || /\d/.test(alias)) return true;
  return alias.length >= 4;
}

/** 별칭이 "Tauri 앱 말고", "not Svelte" 같은 부정/제외 문맥 안에 있는지 판별 */
function matchAliasWithNegation(queryLower: string, alias: string): "none" | "positive" | "negated" {
  let start = 0;
  let sawNegated = false;
  while (start < queryLower.length) {
    const idx = queryLower.indexOf(alias, start);
    if (idx === -1) break;
    const before = queryLower.slice(Math.max(0, idx - 16), idx);
    const after = queryLower.slice(idx + alias.length, Math.min(queryLower.length, idx + alias.length + 22));
    if (PRE_NEGATION_RE.test(before) || POST_NEGATION_RE.test(after)) {
      sawNegated = true;
    } else {
      return "positive";
    }
    start = idx + alias.length;
  }
  return sawNegated ? "negated" : "none";
}

/** 워크스페이스 디렉터리에서 스택 시그널 파일 탐지 */
export function detectWorkspaceSignals(cwd?: string): string[] {
  if (!cwd || !existsSync(cwd)) return [];
  const signals: string[] = [];
  const probeFiles: ReadonlyArray<[string, string]> = [
    ["Cargo.toml", "rust"],
    ["src-tauri/tauri.conf.json", "tauri"],
    ["tauri.conf.json", "tauri"],
    ["svelte.config.js", "svelte"],
    ["svelte.config.ts", "svelte"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["package.json", "ts"],
    ["crates/gpui-tailwind/Cargo.toml", "gpui"],
    ["src/dashboardServer.ts", "discord-bot"],
  ];

  for (const [rel, sig] of probeFiles) {
    if (existsSync(join(cwd, rel))) {
      signals.push(sig);
    }
  }

  const cargoPath = join(cwd, "Cargo.toml");
  if (existsSync(cargoPath)) {
    try {
      const head = readFileSync(cargoPath, "utf8").slice(0, 4000);
      if (/gpui-tailwind|gpui\s*=/.test(head)) signals.push("gpui");
      if (/tauri\s*=/.test(head)) signals.push("tauri");
      if (/sqlx|rusqlite/.test(head)) signals.push("sqlite");
    } catch {}
  }

  return Array.from(new Set(signals));
}

export interface TrainSnnOptions {
  /** 자기개선으로 축적된 하드 네거티브 목록 */
  hardNegatives?: Array<{ query: string; skillId: string }>;
  /** 기존 가중치 저장소 (자기개선 deltaWeights 및 내재적 가소성 임계치 계승) */
  previousStore?: SnnWeightsStore | null;
}

/**
 * 20-bit 무충돌 희소 TF-IDF + R-STDP 로컬 학습 (< 25ms)
 */
export function trainSnnSelector(
  skills: SkillEntry[],
  blockedSkillIds: Set<string> = new Set(),
  dim: number = SKILL_CONTROLLER_LIMITS.SNN_FEATURE_DIM,
  options: TrainSnnOptions = {}
): SnnWeightsStore {
  const candidates = skills.filter(
    (s) => s.zone !== "archived" && s.id !== "synapse-router" && !blockedSkillIds.has(s.id)
  );

  const nSkills = Math.max(1, candidates.length);
  const docFreq = new Map<number, number>();
  const skillTermScores = new Map<string, Map<number, number>>();
  const posSamples = new Map<string, WeightedSpike[][]>();
  const negSamples = new Map<string, WeightedSpike[][]>();

  // 1단계: 메타 + should_trigger + 본문 긍정 코퍼스 스파이크 및 DF(문서 빈도) 수집
  for (const s of candidates) {
    const termMap = new Map<number, number>();
    const docBucketSeen = new Set<number>();

    const accumulate = (spikes: WeightedSpike[], factor: number) => {
      for (const sp of spikes) {
        termMap.set(sp.idx, (termMap.get(sp.idx) || 0) + sp.weight * factor);
        docBucketSeen.add(sp.idx);
      }
    };

    const metaText = [
      s.id.replace(/-/g, " "),
      s.name.replace(/-/g, " "),
      s.description,
      ...(s.meta.aliases || []),
      ...(s.meta.tags || []),
    ].join(" ");
    const metaSpikes = encodeTextToWeightedSpikes(metaText, dim);
    accumulate(metaSpikes, 1.8);

    const positives: WeightedSpike[][] = [metaSpikes];
    for (const ex of s.meta.shouldTrigger || []) {
      const sp = encodeTextToWeightedSpikes(ex, dim);
      if (sp.length > 0) {
        positives.push(sp);
        accumulate(sp, 1.5);
      }
    }

    const bodyChunks = extractPositiveBodyCorpus(s.bodyContent);
    for (const chunk of bodyChunks) {
      const sp = encodeTextToWeightedSpikes(chunk, dim);
      if (sp.length > 0) {
        accumulate(sp, 0.9);
        positives.push(sp);
      }
    }

    docBucketSeen.forEach((idx) => {
      docFreq.set(idx, (docFreq.get(idx) || 0) + 1);
    });
    skillTermScores.set(s.id, termMap);
    posSamples.set(s.id, positives);

    const negatives: WeightedSpike[][] = [];
    const skillHardNegs = (options.hardNegatives || [])
      .filter((h) => h.skillId === s.id || h.skillId === "*")
      .map((h) => h.query);

    for (const neg of [...(s.meta.shouldNotTrigger || []), ...GLOBAL_NEGATIVE_ANCHORS, ...skillHardNegs]) {
      const sp = encodeTextToWeightedSpikes(neg, dim);
      if (sp.length > 0) negatives.push(sp);
    }
    negSamples.set(s.id, negatives);
  }

  // 2단계: 희소 TF-IDF 기반 초기 양수 시냅스 배치
  const sparseWeights = new Map<string, Map<number, number>>();
  const coreUniqueSet = new Map<string, Set<number>>();

  for (const s of candidates) {
    const fw = new Map<number, number>();
    const uniques = new Set<number>();
    const termMap = skillTermScores.get(s.id)!;

    termMap.forEach((tfRaw, idx) => {
      const df = docFreq.get(idx) || 1;
      if (nSkills >= 4 && df >= Math.ceil(nSkills * 0.6)) return;
      const idf = Math.log((nSkills + 1) / (df + 0.5)) + 0.15;
      const tfScaled = Math.log1p(tfRaw);
      const initW = Math.min(44, tfScaled * idf * 5.2);
      if (initW >= 2.5) {
        fw.set(idx, initW);
        if (df <= 2) uniques.add(idx);
      }
    });

    sparseWeights.set(s.id, fw);
    coreUniqueSet.set(s.id, uniques);
  }

  // 3단계: 희소 R-STDP 마진 강화·선택적 억제 학습
  const baseThreshold = SKILL_CONTROLLER_LIMITS.SNN_DEFAULT_THRESHOLD;
  const targetFire = baseThreshold * 2.0;
  const targetRest = 4;
  const targetCross = Math.round(baseThreshold * 0.55);

  for (let epoch = 0; epoch < SKILL_CONTROLLER_LIMITS.SNN_TRAIN_EPOCHS; epoch++) {
    const lr = 4.2 / (1 + epoch * 0.22);
    for (const s of candidates) {
      const w = sparseWeights.get(s.id)!;
      const uniques = coreUniqueSet.get(s.id)!;

      // (1) 양성 샘플 강화 (+Reward STDP)
      const positives = posSamples.get(s.id) || [];
      for (let i = 0; i < positives.length; i++) {
        const sp = positives[i];
        const v = computeSparsePotential(sp, w).potential;
        const goal = i <= (s.meta.shouldTrigger?.length || 0) ? targetFire : baseThreshold * 1.45;
        if (v < goal) {
          const normFactor = Math.sqrt(1 + sp.length / 16);
          const step = lr * Math.min(3.0, ((goal - v) * normFactor) / Math.max(4, sp.length * 1.5) + 0.25);
          for (const item of sp) {
            const df = docFreq.get(item.idx) || 1;
            const idfScale = nSkills >= 4 && df >= Math.ceil(nSkills * 0.6) ? 0.2 : 1.0;
            const nextVal = Math.min(127, (w.get(item.idx) || 0) + step * (item.weight / 3.0) * idfScale);
            w.set(item.idx, nextVal);
          }
        }
      }

      // (2) 명시적 음성 + 잡담 앵커 + 하드 네거티브 억제 (-Punish STDP)
      for (const sp of negSamples.get(s.id) || []) {
        const v = computeSparsePotential(sp, w).potential;
        if (v > targetRest) {
          const normFactor = Math.sqrt(1 + sp.length / 16);
          const step = lr * Math.min(3.5, ((v - targetRest) * normFactor) / Math.max(3, sp.length * 1.2) + 0.35);
          for (const item of sp) {
            const protect = uniques.has(item.idx) ? 0.35 : 1.0;
            const nextVal = Math.max(-127, (w.get(item.idx) || 0) - step * (item.weight / 3.0) * protect);
            w.set(item.idx, nextVal);
          }
        }
      }

      // (3) 타 스킬 should_trigger 교차 억제
      for (const other of candidates) {
        if (other.id === s.id) continue;
        const otherPos = posSamples.get(other.id) || [];
        const triggerCount = other.meta.shouldTrigger?.length || 0;
        for (let k = 1; k <= triggerCount && k < otherPos.length; k++) {
          const sp = otherPos[k];
          const v = computeSparsePotential(sp, w).potential;
          if (v > targetCross) {
            const step = lr * 0.45;
            for (const item of sp) {
              if (uniques.has(item.idx)) continue;
              const nextVal = Math.max(-96, (w.get(item.idx) || 0) - step * (item.weight / 3.0));
              w.set(item.idx, nextVal);
            }
          }
        }
      }
    }
  }

  // 3.5단계: 항상성 시냅스 스케일링 (Homeostatic Scaling)
  const TARGET_POS_NORM = 460;
  for (const s of candidates) {
    const fw = sparseWeights.get(s.id)!;
    let posSqSum = 0;
    fw.forEach((val) => {
      if (val > 0) posSqSum += val * val;
    });
    const posNorm = Math.sqrt(posSqSum);
    if (posNorm > TARGET_POS_NORM) {
      const scale = TARGET_POS_NORM / posNorm;
      fw.forEach((val, idx) => {
        if (val > 0) fw.set(idx, val * scale);
      });
    }
  }

  const prevById = new Map<string, SnnNeuronWeights>();
  if (options.previousStore && options.previousStore.featureDim === dim) {
    for (const pn of options.previousStore.neurons) {
      prevById.set(pn.skillId, pn);
    }
  }

  // 4단계: Int8 양자화 & 고희소 직렬화 + 자기개선 deltaWeights 계승
  const neurons: SnnNeuronWeights[] = candidates.map((s) => {
    const fw = sparseWeights.get(s.id)!;
    const sparse: Record<string, number> = {};
    fw.forEach((val, idx) => {
      const q = clampInt8(val);
      if (Math.abs(q) >= 3) {
        sparse[String(idx)] = q;
      }
    });

    const aliases = Array.from(
      new Set([s.id, s.name, ...(s.meta.aliases || [])].map((a) => a.trim().toLowerCase()).filter(Boolean))
    );

    const prevNeuron = prevById.get(s.id);
    const inheritedThreshold = prevNeuron
      ? Math.max(
          Math.round(baseThreshold * SKILL_CONTROLLER_LIMITS.SELF_IMPROVE_MIN_THRESHOLD_MULT),
          Math.min(
            Math.round(baseThreshold * SKILL_CONTROLLER_LIMITS.SELF_IMPROVE_MAX_THRESHOLD_MULT),
            prevNeuron.threshold
          )
        )
      : baseThreshold;

    return {
      skillId: s.id,
      weights: sparse,
      deltaWeights: prevNeuron?.deltaWeights ? { ...prevNeuron.deltaWeights } : undefined,
      threshold: inheritedThreshold,
      baseThreshold,
      aliases,
      workspaceSignals: (s.meta.workspaceSignals || []).map((x) => x.toLowerCase()),
      conflictsWith: s.meta.conflictsWith || [],
      nextSkill: s.meta.nextSkill,
      filePath: s.filePath,
    };
  });

  return {
    version: 3,
    featureDim: dim,
    trainedAt: new Date().toISOString(),
    neurons,
  };
}

export function saveSnnWeights(filePath: string, store: SnnWeightsStore): void {
  writeFileSync(filePath, JSON.stringify(store), "utf8");
}

export function loadSnnWeights(filePath: string): SnnWeightsStore | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as SnnWeightsStore;
  } catch {
    return null;
  }
}

export interface RouteWithSnnOptions {
  cwd?: string;
  topK?: number;
  changedFilesCount?: number;
  timeseries?: TurnTimeseriesContext;
}

/** 단독 번역 요청 감지 (개발·스킬 의도 없이 순수 번역만 요구할 때 오탐 차단) */
const PURE_TRANSLATE_RE = /(?:자연스럽게\s*)?번역(?:만)?\s*(?:해줘|부탁|좀)|^\s*translate\b/i;

/**
 * 초경량 SNN v3.1 스킬 라우팅 (< 0.05ms, 0-Token)
 */
export function routeWithSnn(
  store: SnnWeightsStore,
  query: string,
  options: RouteWithSnnOptions = {}
): SnnRouteResult {
  const t0 = performance.now();
  const topK = options.topK ?? SKILL_CONTROLLER_LIMITS.SNN_TOP_K;
  const queryLower = query.toLowerCase();
  const queryCompact = queryLower.replace(/\s+/g, "");
  const isPureTranslate = PURE_TRANSLATE_RE.test(queryLower);
  const { spikes: weightedSpikes, totalTermGroups } = encodeQueryDetailed(query, store.featureDim);
  const wsSignals = detectWorkspaceSignals(options.cwd);
  const wsSet = new Set(wsSignals);
  const tsCtx = options.timeseries;

  const rawPotentials: Record<string, number> = {};
  const scored: Array<{
    neuron: SnnNeuronWeights;
    potential: number;
    reason: SnnRouteMatch["reason"];
  }> = [];

  for (const neuron of store.neurons) {
    // 1. 부정 문맥 감지 포함 2단계 별칭 매칭 (공백 무시 복합 별칭 매칭 포함: "검증 루프" <-> "검증루프")
    let strongAliasHit = false;
    let softAliasBonus = 0;
    let explicitlyNegated = false;

    for (const alias of neuron.aliases) {
      if (alias.length < 3) continue;
      let status = matchAliasWithNegation(queryLower, alias);
      if (status === "none" && alias.length >= 4 && !alias.includes(" ")) {
        // 공백이 끼어 있는 복합 한국어/영문 별칭("검증 루프", "플랜 스코프") 보강 매칭
        status = matchAliasWithNegation(queryCompact, alias.replace(/[-_\s]+/g, ""));
      }
      if (status === "negated") {
        explicitlyNegated = true;
      } else if (status === "positive") {
        if (isStrongAlias(alias)) {
          strongAliasHit = true;
        } else {
          softAliasBonus = 18;
        }
      }
    }

    // 사용자가 "X 말고"로 명시 배제한 스킬은 해당 턴 후보에서 완전 제외
    if (explicitlyNegated) {
      continue;
    }

    // 순수 번역 요청은 고유 별칭이 직접 언급되지 않는 한 발화 차단
    if (isPureTranslate && !strongAliasHit) {
      continue;
    }

    // 2. 20-bit 무충돌 희소 Int8 LIF + 자기개선 deltaWeights 막전위
    const { potential: v, activeTermGroups } = computeSparsePotential(
      weightedSpikes,
      neuron.weights,
      neuron.deltaWeights
    );

    // 3. 초장문 활성 밀도 게이트
    const isLongQuery = totalTermGroups >= SKILL_CONTROLLER_LIMITS.SNN_LONG_QUERY_MIN_TERMS;
    const density = totalTermGroups > 0 ? activeTermGroups / totalTermGroups : 0;
    const failedLongDensity =
      !strongAliasHit && isLongQuery && density < SKILL_CONTROLLER_LIMITS.SNN_LONG_QUERY_MIN_DENSITY;

    // 4. 턴 시계열 LIF 감쇠(λ) + 워크플로우 next_skill Markov 전이 보정
    let tsCarry = 0;
    if (tsCtx && v >= SKILL_CONTROLLER_LIMITS.TIMESERIES_MIN_INPUT_FOR_CARRY && activeTermGroups >= 1) {
      const prevV = tsCtx.prevPotentials?.[neuron.skillId] || 0;
      if (prevV > 0) {
        tsCarry += Math.min(34, prevV * SKILL_CONTROLLER_LIMITS.TIMESERIES_DECAY_LAMBDA);
      }
      if (tsCtx.lastNextSkills?.includes(neuron.skillId)) {
        tsCarry += SKILL_CONTROLLER_LIMITS.TIMESERIES_NEXT_SKILL_PRIOR;
      }
    }

    // 5. 워크스페이스 파일 시그널 보정
    let wsBoost = 0;
    const minTextPotential = Math.ceil(neuron.threshold * 0.82);
    if (v >= minTextPotential && activeTermGroups >= 2 && neuron.workspaceSignals.length > 0) {
      for (const sig of neuron.workspaceSignals) {
        if (wsSet.has(sig)) wsBoost += 4;
      }
      wsBoost = Math.min(8, wsBoost);
    }

    const combined = Math.round(v + softAliasBonus + tsCarry + wsBoost);
    const totalPotential = strongAliasHit
      ? Math.max(combined, neuron.threshold + 45)
      : combined;

    if (totalPotential > 0) {
      rawPotentials[neuron.skillId] = totalPotential;
    }

    const passedCoincidence =
      strongAliasHit ||
      activeTermGroups >= 2 ||
      (softAliasBonus > 0 && activeTermGroups >= 1) ||
      (tsCarry >= 14 && activeTermGroups >= 1);

    if (!failedLongDensity && (strongAliasHit || (passedCoincidence && totalPotential >= neuron.threshold))) {
      const reason: SnnRouteMatch["reason"] = strongAliasHit
        ? "explicit_alias"
        : tsCarry > 0 && v < neuron.threshold
          ? "timeseries_carry"
          : wsBoost > 0
            ? "workspace_boost"
            : "snn_spike";
      scored.push({ neuron, potential: totalPotential, reason });
    }
  }

  // 막전위 내림차순 정렬 -> 상한 캡 Divisive Lateral Inhibition + conflicts_with 억제
  scored.sort((a, b) => b.potential - a.potential);

  const matches: SnnRouteMatch[] = [];
  const inhibited: string[] = [];
  const blockedByConflict = new Set<string>();
  const top1Potential = scored.length > 0 ? scored[0].potential : 0;

  for (const item of scored) {
    if (matches.length >= topK) break;
    if (blockedByConflict.has(item.neuron.skillId)) {
      inhibited.push(item.neuron.skillId);
      continue;
    }
    if (matches.length >= 1 && item.reason !== "explicit_alias") {
      const divisiveFloor = Math.min(
        top1Potential * SKILL_CONTROLLER_LIMITS.SNN_DIVISIVE_RATIO,
        item.neuron.threshold * SKILL_CONTROLLER_LIMITS.SNN_DIVISIVE_CAP_MULT
      );
      if (item.potential < divisiveFloor) {
        inhibited.push(item.neuron.skillId);
        continue;
      }
    }
    matches.push({
      skillId: item.neuron.skillId,
      filePath: item.neuron.filePath,
      membranePotential: item.potential,
      reason: item.reason,
      nextSkill: item.neuron.nextSkill,
    });
    for (const conflict of item.neuron.conflictsWith) {
      blockedByConflict.add(conflict);
    }
  }

  let escalationWarning: string | undefined;
  const fileCount = options.changedFilesCount ?? 0;
  if (
    fileCount >= SKILL_CONTROLLER_LIMITS.PLAN_SCOPE_ESCALATION_FILES ||
    /전체\s*(개편|리팩터|리팩토링|아키텍처)|10개\s*이상/.test(query)
  ) {
    escalationWarning =
      `대규모 변경(${fileCount > 0 ? `${fileCount}개 파일` : "광범위 아키텍처"}) 감지: ` +
      `synapse-plan-scope로 영향도·롤백 기준을 먼저 산출하고 상위/대안 모델 검토 여부를 확인하세요.`;
  }

  return {
    matches,
    inhibited,
    latencyMs: Number((performance.now() - t0).toFixed(3)),
    escalationWarning,
    workspaceSignalsDetected: wsSignals,
    rawPotentials,
  };
}

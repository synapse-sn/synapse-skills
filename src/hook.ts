/**
 * Antigravity PreInvocation 초경량 SNN v3 스킬 라우터 훅 (0-Turn · 0-Token · 시계열 LIF · 암묵적 피드백 · Fail-Open)
 * - invocationNum !== 0 이면 파일 I/O 없이 즉시 {} 반환 (~0ms)
 * - invocationNum === 0 일 때:
 *   1) 직전 턴 암묵적 피드백(실제 read_file 채택/무시/미탐) 0토큰 관측 -> 텔레메트리 및 하드 네거티브 기록
 *   2) 턴 간 시계열 LIF 감쇠(λ) + next_skill Markov 전이 컨텍스트를 반영해 SNN v3 라우팅
 *   3) 발화한 Top-1~2 신규 스킬 경로만 ~25토큰 systemMessage로 동적 주입
 *   4) 다음 턴 시계열 컨텍스트(.synapse_skill_hook_state.json) 저장
 * - 어떤 예외가 발생해도 {} 반환(Fail-Open) -> 대화가 절대 중단되지 않음
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { resolveSkillPaths, SKILL_CONTROLLER_LIMITS } from "./config";
import { loadSnnWeights, routeWithSnn } from "./snnSelector";
import {
  appendRouteTelemetry,
  buildNextTurnContext,
  hashQueryPreview,
} from "./timeseries";
import {
  extractImplicitFeedbackFromTranscript,
  recordHardNegative,
} from "./selfImprove";
import type { TurnTimeseriesContext } from "./types";

export interface PreInvocationInput {
  invocationNum?: number;
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
}

export interface PreInvocationOutput {
  injectSteps?: Array<{
    systemMessage: {
      systemMessage: string;
    };
  }>;
  terminationBehavior?: string;
}

/** transcript.jsonl에서 마지막 명시적 사용자 요청(<USER_REQUEST>)만 추출 */
export function extractLatestUserRequest(transcriptPath?: string): string {
  if (!transcriptPath || !existsSync(transcriptPath)) return "";
  try {
    const raw = readFileSync(transcriptPath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line) as { type?: string; source?: string; content?: string };
        if (obj.type === "USER_INPUT" || obj.source === "USER_EXPLICIT") {
          const content = String(obj.content || "");
          const match = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
          return (match ? match[1] : content).trim();
        }
      } catch {}
    }
  } catch {}
  return "";
}

/** transcript.jsonl 내 /compact(<CONTEXT_SUMMARY>) 발생 횟수 계수 */
function countContextCompactions(transcriptPath?: string): number {
  if (!transcriptPath || !existsSync(transcriptPath)) return 0;
  try {
    const raw = readFileSync(transcriptPath, "utf8");
    const m = raw.match(/<CONTEXT_SUMMARY>/g);
    return m ? m.length : 0;
  } catch {
    return 0;
  }
}

/** 비차단 백그라운드 회귀 게이트 자기개선(evolve) 트리거 */
function spawnBackgroundAutoEvolve(): void {
  try {
    const cliPath = join(process.env.SYNAPSE_ROOT_DIR || "D:\\synapse", "skills", "dist", "cli.js");
    if (!existsSync(cliPath)) return;
    const child = spawn(process.execPath, [cliPath, "evolve"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } catch {
    // Fail-Open: 백그라운드 자기개선 트리거 실패가 대화를 막지 않음
  }
}

interface HookState {
  injectedSkills: string[];
  injectedTurns?: Record<string, number>;
  turnSeq?: number;
  lastCompactCount?: number;
  pendingFeedbackCount?: number;
  lastStepPromptHash: string;
  lastQuery?: string;
  lastTurnInjected?: string[];
  turnContext?: TurnTimeseriesContext;
}

function loadHookState(statePath: string): HookState {
  if (!existsSync(statePath)) return { injectedSkills: [], lastStepPromptHash: "" };
  try {
    return JSON.parse(readFileSync(statePath, "utf8")) as HookState;
  } catch {
    return { injectedSkills: [], lastStepPromptHash: "" };
  }
}

function saveHookState(statePath: string, state: HookState): void {
  try {
    mkdirSync(join(statePath, ".."), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state), "utf8");
  } catch {}
}

/**
 * PreInvocation 훅 핵심 핸들러 (테스트 및 CLI 공용)
 */
export function handlePreInvocationHook(
  input: PreInvocationInput,
  snnWeightsPath?: string
): PreInvocationOutput {
  try {
    // 턴 시작(invocationNum === 0)에서만 실행해 불필요한 반복 주입 방지
    if (typeof input.invocationNum === "number" && input.invocationNum !== 0) {
      return {};
    }

    const prompt = extractLatestUserRequest(input.transcriptPath);
    if (!prompt || prompt.length < 2) {
      return {};
    }

    const defaultPaths = resolveSkillPaths();
    const weightsFile = snnWeightsPath || defaultPaths.snnWeightsPath;
    const baseDir = snnWeightsPath ? dirname(snnWeightsPath) : defaultPaths.obsidianRoot;
    const telemetryPath = snnWeightsPath
      ? join(baseDir, ".skill_route_timeseries.jsonl")
      : defaultPaths.routeTimeseriesPath;
    const hardNegPath = snnWeightsPath
      ? join(baseDir, ".skill_hard_negatives.json")
      : defaultPaths.hardNegativesPath;

    const store = loadSnnWeights(weightsFile);
    if (!store || store.neurons.length === 0) {
      return {};
    }

    // 대화별 시계열 상태 및 슬라이딩 TTL 중복 방지 상태 로드
    const statePath = input.artifactDirectoryPath
      ? join(input.artifactDirectoryPath, "scratch", ".synapse_skill_hook_state.json")
      : "";
    const state: HookState = statePath
      ? loadHookState(statePath)
      : { injectedSkills: [], injectedTurns: {}, turnSeq: 0, lastCompactCount: 0, pendingFeedbackCount: 0, lastStepPromptHash: "" };

    // /compact 컨텍스트 압축이 새로 발생했으면 주입 이력 자동 리셋 (재주입 허용)
    const compactCount = countContextCompactions(input.transcriptPath);
    if (compactCount > (state.lastCompactCount || 0)) {
      state.injectedSkills = [];
      state.injectedTurns = {};
      state.lastCompactCount = compactCount;
    }
    state.turnSeq = (state.turnSeq || 0) + 1;
    state.injectedTurns = state.injectedTurns || {};

    // 1단계: 직전 턴 암묵적 피드백(실제 read_file 채택/무시/미탐) 0-토큰 관측
    if (state.lastQuery && input.transcriptPath) {
      const fb = extractImplicitFeedbackFromTranscript(
        input.transcriptPath,
        state.lastQuery,
        state.lastTurnInjected || []
      );
      if (fb) {
        appendRouteTelemetry(telemetryPath, {
          ts: new Date().toISOString(),
          conversationId: input.conversationId || "unknown",
          queryHash: hashQueryPreview(fb.query),
          queryPreview: fb.query.slice(0, 80),
          matchedSkills: fb.injectedSkills,
          topPotential: 0,
          latencyMs: 0,
          adoptedSkills: fb.adoptedSkills,
          ignoredSkills: fb.ignoredSkills,
          missedSkills: fb.missedSkills,
        });
        for (const ignoredId of fb.ignoredSkills) {
          recordHardNegative(hardNegPath, fb.query, ignoredId);
        }
        state.pendingFeedbackCount = (state.pendingFeedbackCount || 0) + 1;
        // 피드백 N건 누적 시 비차단 백그라운드 회귀 게이트 자기개선 자동 트리거 (실운영 경로에서만)
        if (
          !snnWeightsPath &&
          state.pendingFeedbackCount >= SKILL_CONTROLLER_LIMITS.HOOK_AUTO_EVOLVE_FEEDBACK_THRESHOLD
        ) {
          state.pendingFeedbackCount = 0;
          spawnBackgroundAutoEvolve();
        }
      }
    }

    // 2단계: 시계열 LIF 감쇠 + Markov next_skill 전이 반영 SNN v3.1 라우팅
    const primaryWorkspace = Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : undefined;
    const routed = routeWithSnn(store, prompt, {
      cwd: primaryWorkspace,
      topK: 2,
      timeseries: state.turnContext,
    });

    // 라우팅 텔레메트리 기록 (발화 시 또는 미발화 복합 도메인 문장일 때 경량 기록 -> 자동 스킬 생성 입력)
    const tokenCount = prompt.trim().split(/\s+/).filter((w) => w.length >= 2).length;
    if (routed.matches.length > 0 || (tokenCount >= 3 && prompt.length >= 12)) {
      appendRouteTelemetry(telemetryPath, {
        ts: new Date().toISOString(),
        conversationId: input.conversationId || "unknown",
        queryHash: hashQueryPreview(prompt),
        queryPreview: prompt.slice(0, 80),
        matchedSkills: routed.matches.map((m) => m.skillId),
        topPotential: routed.matches[0]?.membranePotential || 0,
        latencyMs: routed.latencyMs,
      });
    }

    // 슬라이딩 TTL(8턴) 중복 방지: 8턴 이내 동일 스킬 재주입은 스킵, 만료 또는 컴팩션 후에는 재주입 허용
    const currentTurn = state.turnSeq;
    const freshMatches = routed.matches.filter((m) => {
      const lastTurn = state.injectedTurns?.[m.skillId];
      if (lastTurn === undefined) return true;
      return currentTurn - lastTurn >= SKILL_CONTROLLER_LIMITS.HOOK_INJECT_TTL_TURNS;
    });

    // 다음 턴 시계열 LIF 컨텍스트 갱신
    if (statePath) {
      state.lastStepPromptHash = hashQueryPreview(prompt);
      state.lastQuery = prompt;
      state.lastTurnInjected = freshMatches.map((m) => m.skillId);
      state.turnContext = buildNextTurnContext(routed.rawPotentials, routed.matches);
      for (const m of freshMatches) {
        if (!state.injectedSkills.includes(m.skillId)) {
          state.injectedSkills.push(m.skillId);
        }
        state.injectedTurns[m.skillId] = currentTurn;
      }
      saveHookState(statePath, state);
    }

    if (freshMatches.length === 0 && !routed.escalationWarning) {
      return {};
    }

    const lines: string[] = [];
    if (freshMatches.length > 0) {
      const items = freshMatches.map((m) => `${m.skillId}(${m.filePath})`).join(", ");
      lines.push(`[Synapse SNN Router · ${routed.latencyMs}ms] 관련 스킬: ${items} — 필요한 스킬만 read_file로 읽어 적용하세요.`);
    }
    if (routed.escalationWarning) {
      lines.push(`[Synapse Plan-Scope 게이트] ${routed.escalationWarning}`);
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: lines.join("\n"),
          },
        },
      ],
      terminationBehavior: "",
    };
  } catch {
    // Fail-Open: 훅 오류가 대화를 절대 막지 않음
    return {};
  }
}

/** stdin -> stdout 훅 CLI 실행기 */
export async function runPreInvocationHookCli(): Promise<void> {
  try {
    const raw = await Bun.stdin.text();
    const input = raw.trim() ? (JSON.parse(raw) as PreInvocationInput) : {};
    const out = handlePreInvocationHook(input);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}

if (import.meta.main) {
  await runPreInvocationHookCli();
}

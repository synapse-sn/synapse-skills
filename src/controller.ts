/**
 * Synapse Skill Controller 핵심 제어 모듈
 * - Obsidian 원본(SSOT)을 대상으로 enable/disable/rollback/new/sync/watch/handoff 제어
 * - 보안 BLOCKED 스킬의 활성화·동기화 자동 차단 (Fail-Closed)
 * - D:\synapse\.agents\skills\에 시냅스 코어 미러링 및 skills.json 자동 갱신
 */
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { resolveSkillPaths, SKILL_CONTROLLER_LIMITS, type SkillControllerPaths } from "./config";
import { evaluateAllSkills, type EvaluateAllOutput } from "./evaluator";
import { scanObsidianSkills } from "./registry";
import { runSkillSecurityGate } from "./securityGate";
import { loadSnnWeights, routeWithSnn, type RouteWithSnnOptions } from "./snnSelector";
import { applySelfImprovementWithGate, loadHardNegatives } from "./selfImprove";
import { synthesizeAndEvaluateSkills } from "./skillSynthesis";
import {
  analyzeTimeseriesDrift,
  computeEvalScoreTrend,
  loadRecentTelemetry,
} from "./timeseries";
import type {
  ImplicitFeedbackEvent,
  SelfImproveResult,
  SnnRouteResult,
  SynthesisAndConsolidationReport,
} from "./types";

export interface SyncSkillsResult {
  evalOutput: EvaluateAllOutput;
  registryCount: number;
  mirroredToWorkspace: string[];
  strictBlocked: boolean;
}

export class SynapseSkillController {
  public readonly paths: SkillControllerPaths;

  constructor(pathOverrides: Partial<SkillControllerPaths> = {}) {
    this.paths = resolveSkillPaths(pathOverrides);
  }

  /** 전체 스캔 (아카이브 포함 선택) */
  public list(includeArchived = false) {
    return scanObsidianSkills(this.paths, { includeArchived });
  }

  /** 변경 감지 자동 재평가 + 보안 검증 + SNN 재학습 + Obsidian 리포트 갱신 */
  public evaluate(
    options: { forceAll?: boolean; runNativeSecurityScan?: boolean; writeReport?: boolean } = {}
  ): EvaluateAllOutput {
    const skills = this.list(false);
    return evaluateAllSkills(skills, this.paths, {
      forceAll: options.forceAll,
      runNativeSecurityScan: options.runNativeSecurityScan ?? true,
      writeReport: options.writeReport ?? true,
    });
  }

  /** SNN v3 0-Token 초경량 라우팅 (시계열 LIF 컨텍스트 지원, 가중치 없으면 즉시 학습 후 캐시) */
  public route(query: string, options: RouteWithSnnOptions = {}): SnnRouteResult {
    let store = loadSnnWeights(this.paths.snnWeightsPath);
    if (!store) {
      const out = this.evaluate({ writeReport: true, runNativeSecurityScan: false });
      store = out.snnStore;
    }
    return routeWithSnn(store, query, options);
  }

  /** 시계열 텔레메트리·드리프트·하드네거티브·점수 추세 조회 */
  public telemetry(limit: number = SKILL_CONTROLLER_LIMITS.TIMESERIES_DRIFT_WINDOW) {
    const records = loadRecentTelemetry(this.paths.routeTimeseriesPath, limit);
    const drifts = analyzeTimeseriesDrift(records);
    const hardNegatives = loadHardNegatives(this.paths.hardNegativesPath);
    const scoreTrend = computeEvalScoreTrend(this.paths.evalHistoryPath);
    return { records, drifts, hardNegatives, scoreTrend };
  }

  /** 회귀 게이트가 적용된 안전한 온라인 자기개선 (R-STDP + 내재적 가소성) */
  public evolve(explicitEvents?: ImplicitFeedbackEvent[]): SelfImproveResult {
    const activeSkills = this.list(false);
    let store = loadSnnWeights(this.paths.snnWeightsPath);
    if (!store) {
      const out = this.evaluate({ writeReport: true, runNativeSecurityScan: false });
      store = out.snnStore;
    }

    const events: ImplicitFeedbackEvent[] =
      explicitEvents ||
      loadRecentTelemetry(this.paths.routeTimeseriesPath)
        .filter(
          (r) =>
            (r.adoptedSkills && r.adoptedSkills.length > 0) ||
            (r.ignoredSkills && r.ignoredSkills.length > 0) ||
            (r.missedSkills && r.missedSkills.length > 0)
        )
        .map((r) => ({
          query: r.queryPreview,
          injectedSkills: r.matchedSkills,
          actuallyReadSkills: [...(r.adoptedSkills || []), ...(r.missedSkills || [])],
          adoptedSkills: r.adoptedSkills || [],
          ignoredSkills: r.ignoredSkills || [],
          missedSkills: r.missedSkills || [],
        }));

    return applySelfImprovementWithGate(store, activeSkills, events, this.paths, { persist: true });
  }

  /** 시계열 미발화 클러스터 기반 자동 스킬 생성 제안 + 기존 스킬 통합(Consolidation) 전수 평가 */
  public propose(
    options: { createDrafts?: boolean; extraUnmatchedQueries?: string[] } = {}
  ): SynthesisAndConsolidationReport {
    const activeSkills = this.list(false);
    let store = loadSnnWeights(this.paths.snnWeightsPath);
    if (!store) {
      const out = this.evaluate({ writeReport: true, runNativeSecurityScan: false });
      store = out.snnStore;
    }
    return synthesizeAndEvaluateSkills(activeSkills, store, this.paths, options);
  }

  /** 아카이브(_archive_skills) -> 관리 영역(skills/_managed) 활성화 (보안 게이트 필수 통과) */
  public enable(skillId: string): { ok: boolean; message: string } {
    const src = join(this.paths.archiveSkillsDir, skillId);
    const dst = join(this.paths.managedSkillsDir, skillId);
    if (!existsSync(join(src, "SKILL.md"))) {
      return { ok: false, message: `아카이브에서 스킬 '${skillId}'을 찾을 수 없습니다.` };
    }
    if (existsSync(dst)) {
      return { ok: false, message: `스킬 '${skillId}'은 이미 활성화되어 있습니다.` };
    }

    const archivedEntries = scanObsidianSkills(this.paths, { includeArchived: true });
    const target = archivedEntries.find((s) => s.id === skillId && s.zone === "archived");
    if (target) {
      const sec = runSkillSecurityGate(target, {
        runNativeScanner: true,
        synapseSecurityBin: this.paths.synapseSecurityBin,
      });
      if (sec.blocked) {
        const reasons = sec.findings.map((f) => `[${f.ruleId}:${f.line}] ${f.message}`).join("; ");
        return {
          ok: false,
          message: `보안 게이트 차단(BLOCKED): '${skillId}' 활성화가 거부되었습니다. (${reasons})`,
        };
      }
    }

    mkdirSync(this.paths.managedSkillsDir, { recursive: true });
    renameSync(src, dst);
    this.evaluate({ writeReport: true });
    return { ok: true, message: `스킬 '${skillId}'을 보안 검증 후 활성화하고 SNN 선택기를 재학습했습니다.` };
  }

  /** 관리 영역(skills/_managed) -> 아카이브(_archive_skills) 안전 비활성화 (삭제 0%) */
  public disable(skillId: string): { ok: boolean; message: string } {
    if (skillId === "synapse-router") {
      return { ok: false, message: "'synapse-router' 폴백 진입점은 비활성화할 수 없습니다." };
    }
    const srcManaged = join(this.paths.managedSkillsDir, skillId);
    const srcTop = join(this.paths.activeSkillsDir, skillId);
    const src = existsSync(join(srcManaged, "SKILL.md"))
      ? srcManaged
      : existsSync(join(srcTop, "SKILL.md"))
        ? srcTop
        : null;

    if (!src) {
      return { ok: false, message: `활성 스킬 '${skillId}'을 찾을 수 없습니다.` };
    }

    mkdirSync(this.paths.archiveSkillsDir, { recursive: true });
    const dst = join(this.paths.archiveSkillsDir, skillId);
    if (existsSync(dst)) {
      rmSync(dst, { recursive: true, force: true });
    }
    renameSync(src, dst);
    this.evaluate({ writeReport: true });
    return { ok: true, message: `스킬 '${skillId}'을 _archive_skills로 안전 격리하고 SNN 선택기를 갱신했습니다.` };
  }

  /** 직전 정상 평가 스냅샷으로 원클릭 롤백 */
  public rollback(skillId: string): { ok: boolean; message: string } {
    const snapDir = join(this.paths.snapshotsDir, skillId);
    if (!existsSync(snapDir)) {
      return { ok: false, message: `'${skillId}'의 백업 스냅샷이 존재하지 않습니다.` };
    }
    const snaps = readdirSync(snapDir).filter((f) => f.endsWith(".md")).sort();
    if (snaps.length < 2) {
      return { ok: false, message: `'${skillId}'의 이전 버전 스냅샷이 충분하지 않습니다(최소 2개 필요).` };
    }

    const prevSnap = snaps[snaps.length - 2];
    const targetManaged = join(this.paths.managedSkillsDir, skillId, "SKILL.md");
    const targetTop = join(this.paths.activeSkillsDir, skillId, "SKILL.md");
    const targetPath = existsSync(targetManaged) ? targetManaged : existsSync(targetTop) ? targetTop : null;
    if (!targetPath) {
      return { ok: false, message: `복원 대상 스킬 파일('${skillId}')을 찾을 수 없습니다.` };
    }

    copyFileSync(join(snapDir, prevSnap), targetPath);
    this.evaluate({ writeReport: true });
    return { ok: true, message: `'${skillId}'을 직전 스냅샷(${prevSnap})으로 복원하고 재평가를 완료했습니다.` };
  }

  /** Obsidian에 표준 규격 신규 스킬 스캐폴딩 생성 */
  public createSkillTemplate(skillId: string, description: string): { ok: boolean; filePath?: string; message: string } {
    const safeId = skillId.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-");
    if (!safeId || safeId.length < 3) {
      return { ok: false, message: "스킬 이름은 영문 소문자·숫자·하이픈 3자 이상이어야 합니다." };
    }
    const dir = join(this.paths.managedSkillsDir, safeId);
    const filePath = join(dir, "SKILL.md");
    if (existsSync(filePath)) {
      return { ok: false, message: `이미 존재하는 스킬입니다: ${filePath}` };
    }

    mkdirSync(dir, { recursive: true });
    const template = `---
name: ${safeId}
description: ${description || `${safeId} 도메인 전용 실행 절차 및 품질 검증 스킬`}
tier: domain
visibility: private
aliases: [${safeId}]
tags: [${safeId}]
workspace_signals: []
conflicts_with: []
should_trigger:
  - "${safeId} 작업 진행해줘"
should_not_trigger:
  - "오늘 날씨 어때?"
---

# ${safeId}

## 언제 사용하나
- ${description || "해당 도메인 작업이 필요할 때 SNN 라우터가 자동 선택합니다."}

## 핵심 절차
1. 변경 전 영향 범위와 기존 규칙을 먼저 확인합니다.
2. 지정된 범위만 최소 diff로 수정합니다.
3. 완료 전 실제 빌드·테스트·정적 검사를 실행합니다.

## 검증 명령
\`\`\`powershell
bun test
\`\`\`
`;
    writeFileSync(filePath, template, "utf8");
    this.evaluate({ writeReport: true });
    return { ok: true, filePath, message: `Obsidian 원본에 새 스킬 '${safeId}'을 생성하고 초기 평가를 완료했습니다.` };
  }

  /**
   * 전체 동기화: 보안 검증 -> 자동 재평가 -> SNN 재학습 -> Obsidian skills.json 갱신 (단일 원본 SSOT)
   * (워크스페이스 미러링은 기본 비활성화; --mirror 명시 시에만 수행)
   */
  public sync(options: { strict?: boolean; mirrorWorkspace?: boolean } = {}): SyncSkillsResult {
    const evalOutput = this.evaluate({ forceAll: true, runNativeSecurityScan: true });
    const strictBlocked =
      Boolean(options.strict) &&
      (evalOutput.blockedSkillIds.length > 0 ||
        evalOutput.results.some((r) => r.score < SKILL_CONTROLLER_LIMITS.MIN_PASS_SCORE));

    if (strictBlocked) {
      return {
        evalOutput,
        registryCount: evalOutput.results.length,
        mirroredToWorkspace: [],
        strictBlocked: true,
      };
    }

    const activeSkills = this.list(false);
    const blockedSet = new Set(evalOutput.blockedSkillIds);

    // 1) Obsidian skills.json 인덱스 자동 갱신
    const registryPayload = {
      version: 2,
      managedBy: "Synapse Skill Controller",
      updatedAt: new Date().toISOString(),
      sourceOfTruth: this.paths.obsidianRoot,
      topLevelTokenTotal: evalOutput.topLevelTokenTotal,
      skills: activeSkills.map((s) => {
        const er = evalOutput.results.find((r) => r.skillId === s.id);
        return {
          id: s.id,
          name: s.name || s.id,
          zone: s.zone,
          tier: s.meta.tier || "domain",
          visibility: s.meta.visibility || "private",
          path: s.filePath,
          aliases: s.meta.aliases || [],
          nextSkill: s.meta.nextSkill || null,
          score: er?.score ?? 0,
          grade: er?.grade ?? "F",
          blocked: blockedSet.has(s.id),
        };
      }),
    };
    writeFileSync(this.paths.registryJsonPath, JSON.stringify(registryPayload, null, 2), "utf8");

    // 2) 기본값은 Obsidian 단일 원본만 유지 (mirrorWorkspace: true 명시 시에만 미러링)
    const mirroredToWorkspace: string[] = [];
    if (options.mirrorWorkspace === true) {
      mkdirSync(this.paths.synapseWorkspaceSkillsDir, { recursive: true });
      for (const s of activeSkills) {
        if (blockedSet.has(s.id)) continue;
        if (s.id === "synapse-router" || s.id.startsWith("synapse-")) {
          const dstDir = join(this.paths.synapseWorkspaceSkillsDir, s.id);
          rmSync(dstDir, { recursive: true, force: true });
          cpSync(s.dirPath, dstDir, { recursive: true });
          mirroredToWorkspace.push(s.id);
        }
      }
    }

    return {
      evalOutput,
      registryCount: activeSkills.length,
      mirroredToWorkspace,
      strictBlocked: false,
    };
  }

  /**
   * Obsidian 원본 실시간 감시 (스킬 생성·수정 시 디바운스 후 즉시 보안 검증 + 재평가 + SNN 재학습)
   */
  public watchObsidian(onUpdate?: (out: EvaluateAllOutput) => void): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const trigger = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          const out = this.evaluate({ runNativeSecurityScan: true });
          onUpdate?.(out);
        } catch (err: any) {
          process.stderr.write(`[synapse-skills watch 오류] ${err?.message || err}\n`);
        }
      }, 300);
    };

    const watchers = [this.paths.activeSkillsDir, this.paths.managedSkillsDir]
      .filter((d) => existsSync(d))
      .map((dir) => watch(dir, { recursive: true }, (_event, filename) => {
        if (filename && filename.toString().toLowerCase().endsWith("skill.md")) {
          trigger();
        }
      }));

    return () => {
      if (timer) clearTimeout(timer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {}
      }
    };
  }
}

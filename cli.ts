#!/usr/bin/env bun
/**
 * Synapse Skill Controller 공식 CLI (`bun run skills <command>`)
 * 명령어:
 *   list [--all]                     활성/관리/아카이브 스킬 목록 조회
 *   eval [--force] [--strict]        변경 감지 자동 재평가 + 보안 검증 + SNN 재학습 + Obsidian 리포트 갱신
 *   security                         전체 스킬 6대 보안 게이트(Fail-Closed) 실행
 *   route "<프롬프트>" [--cwd <경로>] 초경량 SNN 선택기(0-Token·<0.2ms) 라우팅 테스트
 *   enable <skillId>                 아카이브 스킬을 보안 검증 후 활성화
 *   disable <skillId>                활성 스킬을 _archive_skills로 안전 격리
 *   rollback <skillId>               직전 스냅샷으로 원클릭 롤백
 *   new <skillId> [설명]             Obsidian 원본에 표준 신규 스킬 스캐폴딩 생성
 *   sync [--strict]                  보안 검증 + 재평가 + SNN 재학습 + skills.json + .agents/skills 미러링
 *   watch                            Obsidian 원본 실시간 감시 (수정 즉시 자동 보안 검증 + 재평가)
 *   hook                             Antigravity PreInvocation 훅 실행 (stdin JSON -> stdout JSON)
 */
import { SynapseSkillController } from "./src/controller";
import { runPreInvocationHookCli } from "./src/hook";

function printHelp(): void {
  process.stdout.write(
    [
      "Synapse Skill Controller CLI (Obsidian SSOT + 초경량 Int8 SNN + 6대 보안 게이트)",
      "",
      "사용법: bun run skills <명령> [옵션]",
      "  list [--all]                       활성/관리 스킬 목록 (아카이브 포함: --all)",
      "  eval [--force] [--strict]          수정 감지 자동 재평가 + 보안 게이트 + SNN 재학습 + 리포트 갱신",
      "  security                           전체 스킬 6대 보안 검증 결과 출력",
      "  route \"<요청>\" [--cwd <경로>]      초경량 SNN 스킬 라우팅 결과 및 지연시간 측정",
      "  enable <skillId>                   아카이브 스킬 보안 검증 후 활성화",
      "  disable <skillId>                  활성 스킬 안전 아카이브 격리",
      "  rollback <skillId>                 직전 정상 평가 스냅샷으로 복원",
      "  new <skillId> [설명]               Obsidian 원본에 신규 스킬 템플릿 생성",
      "  sync [--strict] [--mirror]         전체 평가·보안·SNN 재학습·Obsidian skills.json 동기화 (기본: Obsidian 전용)",
      "  telemetry                          시계열 라우팅 드리프트·채택/무시율·하드 네거티브 현황 조회",
      "  evolve                             암묵적 피드백 기반 회귀 게이트 자기개선(R-STDP + 가소성) 실행",
      "  propose [--create]                 미발화 반복 패턴 자동 스킬 제안 및 기존 스킬 통합 가능성 평가",
      "  watch                              Obsidian 원본 실시간 감시 및 수정 즉시 재평가",
      "  hook                               Antigravity PreInvocation 훅 모드 (stdin -> stdout)",
      "",
    ].join("\n")
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "hook") {
    await runPreInvocationHookCli();
    return;
  }

  const controller = new SynapseSkillController();

  if (cmd === "list") {
    const includeArchived = args.includes("--all");
    const list = controller.list(includeArchived);
    process.stdout.write(`[Synapse Skills] 총 ${list.length}개 (${controller.paths.obsidianRoot})\n`);
    for (const s of list) {
      process.stdout.write(
        `  - [${s.zone.padEnd(8)}] ${s.id.padEnd(26)} | ${s.lineCount}줄 | desc ~${s.descriptionTokens}tok | ${s.meta.tier || "domain"}\n`
      );
    }
    return;
  }

  if (cmd === "eval" || cmd === "audit") {
    const forceAll = args.includes("--force");
    const strict = args.includes("--strict");
    const out = controller.evaluate({ forceAll, runNativeSecurityScan: true });
    const avg =
      out.results.length > 0
        ? (out.results.reduce((sum, r) => sum + r.score, 0) / out.results.length).toFixed(1)
        : "0.0";
    process.stdout.write(
      `[Synapse Skills Eval] ${out.results.length}개 평가 완료 | 평균 ${avg}점 | 변경 ${out.changedSkillIds.length}개 | 보안차단 ${out.blockedSkillIds.length}개 | 1단계 ~${out.topLevelTokenTotal}토큰\n`
    );
    for (const r of out.results) {
      const delta = r.deltaScore === null ? "신규" : r.deltaScore >= 0 ? `+${r.deltaScore}` : `${r.deltaScore}`;
      const sec = r.security.blocked ? "BLOCKED" : "PASS";
      process.stdout.write(
        `  - ${r.skillId.padEnd(26)} | ${r.grade.padEnd(7)} | ${String(r.score).padStart(3)}점 (${delta}) | 보안:${sec}\n`
      );
      for (const fb of r.feedback) {
        process.stdout.write(`      ↳ ${fb}\n`);
      }
    }
    process.stdout.write(`리포트 저장: ${controller.paths.evalReportPath}\n`);
    if (strict && (out.blockedSkillIds.length > 0 || out.results.some((r) => r.score < 60))) {
      process.exit(1);
    }
    return;
  }

  if (cmd === "security") {
    const out = controller.evaluate({ forceAll: false, runNativeSecurityScan: true });
    let totalFindings = 0;
    for (const r of out.results) {
      totalFindings += r.security.findings.length;
      if (r.security.findings.length > 0) {
        process.stdout.write(`[${r.security.blocked ? "BLOCKED" : "WARN"}] ${r.skillId}\n`);
        for (const f of r.security.findings) {
          process.stdout.write(`  - [${f.severity}][${f.ruleId}] L${f.line}: ${f.message}\n`);
        }
      }
    }
    process.stdout.write(
      `[Synapse Skills Security] 검사 ${out.results.length}개 | 차단 ${out.blockedSkillIds.length}개 | 총 발견 ${totalFindings}건\n`
    );
    if (out.blockedSkillIds.length > 0) process.exit(1);
    return;
  }

  if (cmd === "route") {
    const cwdIdx = args.indexOf("--cwd");
    const cwd = cwdIdx !== -1 ? args[cwdIdx + 1] : process.cwd();
    const queryParts = args.slice(1).filter((a, idx) => {
      if (a === "--cwd") return false;
      if (cwdIdx !== -1 && idx + 1 === cwdIdx + 1) return false;
      return true;
    });
    const query = queryParts.join(" ").trim();
    if (!query) {
      process.stderr.write("오류: 라우팅할 요청 문장을 입력하세요.\n");
      process.exit(1);
    }
    const res = controller.route(query, { cwd });
    process.stdout.write(
      `[Synapse SNN Route] ${res.latencyMs}ms | 워크스페이스 시그널: [${res.workspaceSignalsDetected.join(", ")}]\n`
    );
    if (res.matches.length === 0) {
      process.stdout.write("  (발화된 스킬 없음 — 일반 응답 모드, 추가 토큰 0)\n");
    } else {
      for (const m of res.matches) {
        process.stdout.write(
          `  - ${m.skillId} (V=${m.membranePotential}, ${m.reason}) -> ${m.filePath}${m.nextSkill ? ` [다음: ${m.nextSkill}]` : ""}\n`
        );
      }
    }
    if (res.inhibited.length > 0) {
      process.stdout.write(`  측면 억제(Lateral Inhibition) 차단: ${res.inhibited.join(", ")}\n`);
    }
    if (res.escalationWarning) {
      process.stdout.write(`  ⚠️ ${res.escalationWarning}\n`);
    }
    return;
  }

  if (cmd === "enable") {
    const id = args[1];
    if (!id) {
      process.stderr.write("오류: 활성화할 skillId를 입력하세요.\n");
      process.exit(1);
    }
    const res = controller.enable(id);
    process.stdout.write(`${res.ok ? "✅" : "⛔"} ${res.message}\n`);
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "disable") {
    const id = args[1];
    if (!id) {
      process.stderr.write("오류: 비활성화할 skillId를 입력하세요.\n");
      process.exit(1);
    }
    const res = controller.disable(id);
    process.stdout.write(`${res.ok ? "✅" : "⛔"} ${res.message}\n`);
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "rollback") {
    const id = args[1];
    if (!id) {
      process.stderr.write("오류: 롤백할 skillId를 입력하세요.\n");
      process.exit(1);
    }
    const res = controller.rollback(id);
    process.stdout.write(`${res.ok ? "✅" : "⛔"} ${res.message}\n`);
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "new") {
    const id = args[1];
    const desc = args.slice(2).join(" ");
    if (!id) {
      process.stderr.write("오류: 생성할 skillId를 입력하세요.\n");
      process.exit(1);
    }
    const res = controller.createSkillTemplate(id, desc);
    process.stdout.write(`${res.ok ? "✅" : "⛔"} ${res.message}${res.filePath ? ` (${res.filePath})` : ""}\n`);
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "sync") {
    const strict = args.includes("--strict");
    const mirrorWorkspace = args.includes("--mirror");
    const res = controller.sync({ strict, mirrorWorkspace });
    if (res.strictBlocked) {
      process.stderr.write(
        `⛔ 엄격 모드(--strict) 동기화 차단: 보안 차단 ${res.evalOutput.blockedSkillIds.length}건 또는 60점 미만 스킬이 존재합니다.\n`
      );
      process.exit(1);
    }
    const mirrorNote =
      res.mirroredToWorkspace.length > 0
        ? ` | 미러 ${res.mirroredToWorkspace.length}개`
        : " | Obsidian 단일 연결";
    process.stdout.write(
      `✅ 동기화 완료 | 레지스트리 ${res.registryCount}개 | 1단계 ~${res.evalOutput.topLevelTokenTotal}토큰${mirrorNote}\n`
    );
    return;
  }

  if (cmd === "telemetry") {
    const info = controller.telemetry();
    process.stdout.write(
      `[Synapse Skills Telemetry] 최근 기록 ${info.records.length}건 | 하드 네거티브 ${info.hardNegatives.length}건\n`
    );
    if (info.scoreTrend) {
      process.stdout.write(
        `  평가 점수 추세(최근 ${info.scoreTrend.samples}회): ${info.scoreTrend.direction} (평균 ${info.scoreTrend.latestAvg}점, Δ${info.scoreTrend.deltaFromWindowStart})\n`
      );
    }
    if (info.drifts.length === 0) {
      process.stdout.write("  (누적된 라우팅 드리프트 데이터 없음)\n");
    } else {
      for (const d of info.drifts) {
        const flag = d.driftAlert ? "⚠️ DRIFT" : "OK";
        process.stdout.write(
          `  - ${d.skillId.padEnd(26)} | 발화:${d.fireCount} 채택:${d.adoptedCount} 무시:${d.ignoredCount} 미탐:${d.missedCount} | ${flag}${d.reason ? ` (${d.reason})` : ""}\n`
        );
      }
    }
    return;
  }

  if (cmd === "evolve") {
    const res = controller.evolve();
    process.stdout.write(`${res.applied ? "✅" : "ℹ️"} ${res.message}\n`);
    if (res.thresholdAdjustments.length > 0) {
      for (const adj of res.thresholdAdjustments) {
        process.stdout.write(`  - 임계치 가소성 조정: ${adj.skillId} (${adj.before} -> ${adj.after})\n`);
      }
    }
    if (!res.regressionPassed) process.exit(1);
    return;
  }

  if (cmd === "propose") {
    const createDrafts = args.includes("--create");
    const rep = controller.propose({ createDrafts });
    process.stdout.write(
      `[Synapse Skills Propose] 미발화 분석 ${rep.unmatchedAnalyzed}건 | 신규/보강 제안 ${rep.proposals.length}건 | 기존 통합 후보 ${rep.consolidations.length}건\n`
    );
    if (rep.consolidations.length === 0) {
      process.stdout.write("  ✅ 기존 스킬 통합·중첩 경보 없음 (모두 명확히 분리됨)\n");
    } else {
      process.stdout.write("  [기존 스킬 통합 평가]\n");
      for (const c of rep.consolidations) {
        process.stdout.write(
          `    - [${c.verdict}] ${c.skillA} <-> ${c.skillB} (종합 ${Math.round(c.mergeScore * 100)}%, SNN ${Math.round(c.snnCosineSim * 100)}%, 어휘 ${Math.round(c.lexicalJaccard * 100)}%, 합산 ${c.combinedLines}줄)\n      ↳ ${c.recommendation}\n`
        );
      }
    }
    if (rep.proposals.length > 0) {
      process.stdout.write("  [자동 스킬 생성/보강 제안]\n");
      for (const p of rep.proposals) {
        process.stdout.write(
          `    - [${p.decision}] ${p.proposedId} (반복 ${p.clusterQueries.length}회 · 키워드: ${p.keywords.join(", ")})\n      ↳ ${p.rationale}${p.draftFilePath ? `\n      ↳ 초안 생성됨: ${p.draftFilePath}` : ""}\n`
        );
      }
    }
    return;
  }

  if (cmd === "watch") {
    process.stdout.write(
      `👁️ Obsidian 스킬 원본 실시간 감시 시작 (${controller.paths.activeSkillsDir})\n수정 시 자동으로 보안 검증·재평가·SNN 재학습이 수행됩니다. (종료: Ctrl+C)\n`
    );
    controller.evaluate({ runNativeSecurityScan: true });
    controller.watchObsidian((out) => {
      if (out.changedSkillIds.length > 0) {
        process.stdout.write(
          `[재평가 완료] 수정 감지: ${out.changedSkillIds.join(", ")} | 보안 차단: ${out.blockedSkillIds.length}개 | 리포트 갱신됨\n`
        );
      }
    });
    await new Promise(() => {});
  }

  process.stderr.write(`알 수 없는 명령입니다: ${cmd}\n`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`[synapse-skills 오류] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

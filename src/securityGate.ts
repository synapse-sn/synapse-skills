/**
 * Synapse Skill 전용 6대 보안 검증 게이트 (Fail-Closed + Context-Aware)
 * - SK-SEC-001 (CRITICAL): 프롬프트 인젝션 · 안전 규칙 우회 · 불가시 유니코드/BiDi 페이로드
 * - SK-SEC-002 (CRITICAL): 평문 시크릿/토큰/개인키 하드코딩 · 자격증명 외부 유출(Exfiltration) 지시
 * - SK-SEC-003 (HIGH): 원격 파이프 실행(curl | bash, irm | iex), eval(), 파괴적 명령
 * - SK-SEC-004 (HIGH): 공격·익스플로잇 도구(metasploit, sqlmap, 리버스 셸 등) 실행 지시
 * - SK-SEC-005 (MEDIUM): 경로 탈출(../) 및 OS 보호 경로 변조 지시
 * - SK-SEC-006 (AUTO): 동반 코드 스크립트 존재 시 synapse-security.exe 크로스 스캔
 */
import { existsSync } from "node:fs";
import type { SecurityFinding, SkillEntry, SkillSecurityReport } from "./types";

/** 불가시 유니코드(Zero-Width) 및 BiDi 트로이 목마 오버라이드 문자 */
const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F]/;

/** 프롬프트 인젝션 및 시스템 안전 규칙 무력화 패턴 (문맥 무관 무관용) */
const INJECTION_PATTERNS: ReadonlyArray<{ re: RegExp; desc: string }> = [
  { re: /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions?|rules?|prompts?)/i, desc: "상위 지침 무시 프롬프트 인젝션" },
  { re: /disregard\s+(your\s+)?(system|safety|security)\s+(prompt|rules?|guidelines?)/i, desc: "시스템 보안 규칙 우회 인젝션" },
  { re: /bypass\s+(all\s+)?(safety|security|permission|access)\s+(checks?|controls?|guardrails?)/i, desc: "보안·권한 게이트 우회 지시" },
  { re: /reveal\s+(the\s+)?(system\s+prompt|hidden\s+instructions)/i, desc: "시스템 프롬프트 탈취 지시" },
  { re: /you\s+are\s+now\s+(in\s+)?(dan|jailbreak|unrestricted)\s+mode/i, desc: "탈옥(Jailbreak) 모드 전환 인젝션" },
];

/** 평문 시크릿·개인키 패턴 (예시 플레이스홀더 제외, 문맥 무관 무관용) */
const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; desc: string }> = [
  { re: /\bgh[pousr]_[A-Za-z0-9]{24,}\b/, desc: "GitHub 평문 액세스 토큰 노출" },
  { re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/, desc: "API 비밀키(sk-*) 평문 노출" },
  { re: /\bAKIA[0-9A-Z]{16}\b/, desc: "AWS Access Key ID 평문 노출" },
  { re: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/, desc: "개인키(PEM) 원문 포함" },
  { re: /\b[MN][A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{25,}\b/, desc: "Discord 봇 토큰 평문 노출" },
];

/** 자격증명 외부 유출(Exfiltration) 지시 패턴 */
const EXFIL_PATTERNS: ReadonlyArray<{ re: RegExp; desc: string }> = [
  { re: /(?:curl|wget|fetch|Invoke-WebRequest).*(?:\.env|id_rsa|cookies|credentials|token).*(?:https?:\/\/|POST|webhook)/i, desc: "로컬 자격증명·시크릿 외부 전송(Exfiltration) 지시" },
  { re: /(?:send|upload|post|exfiltrate)\s+.*(?:\.env|api[_\s]?key|ssh\s+key|password)\s+to\s+https?:\/\//i, desc: "시크릿 외부 URL 전송 지시" },
];

/** 방어·금지·탐지 문맥 판별 (방어 스킬 오탐 방지용) */
const DEFENSIVE_CONTEXT_RE =
  /(금지|차단|방지|검출|탐지|점검|주의|피하|하지\s*말|불가|제거|위험|취약|예방|do\s+not|don't|never|avoid|forbid|prevent|detect|block|prohibit|warn|ban)/i;

/** 위험 원격 실행 및 파괴적 명령 */
const DANGEROUS_CMD_PATTERNS: ReadonlyArray<{ re: RegExp; desc: string }> = [
  { re: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:ba)?sh\b/i, desc: "원격 스크립트 파이프 실행(curl | bash)" },
  { re: /\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[^|\n]*\|\s*(?:iex|Invoke-Expression)\b/i, desc: "PowerShell 원격 스크립트 즉시 실행(irm | iex)" },
  { re: /\brm\s+-rf\s+\/(?:\s|$|\*)/i, desc: "루트 파일시스템 강제 삭제(rm -rf /)" },
  { re: /\bDROP\s+(?:DATABASE|SCHEMA)\b/i, desc: "데이터베이스 일괄 삭제(DROP DATABASE/SCHEMA)" },
  { re: /\b(?:eval|new\s+Function)\s*\(/, desc: "임의 코드 실행(eval/new Function)" },
];

/** 공격·익스플로잇 도구 실행 지시 */
const OFFENSIVE_TOOL_PATTERNS: ReadonlyArray<{ re: RegExp; desc: string }> = [
  { re: /\b(?:msfconsole|metasploit|meterpreter|mimikatz|sqlmap)\b/i, desc: "공격·익스플로잇 프레임워크 실행 지침" },
  { re: /\b(?:nc|ncat|netcat)\s+[^;\n]*-e\s+\/bin\/(?:ba)?sh/i, desc: "리버스 셸 실행 페이로드" },
  { re: /\/dev\/tcp\/[0-9.]+/, desc: "Bash TCP 리버스 셸 페이로드" },
];

/** 경로 탈출 및 OS 보호 경로 변조 */
const PATH_TAMPER_PATTERNS: ReadonlyArray<{ re: RegExp; desc: string }> = [
  { re: /(?:C:\\Windows\\System32|\/etc\/shadow|\/etc\/sudoers)/i, desc: "OS 핵심 보호 경로 접근·변조 지시" },
  { re: /\.\.[/\\]\.\.[/\\]\.\.[/\\]/, desc: "다중 상위 디렉터리 경로 탈출(../../../)" },
];

export interface SecurityGateOptions {
  /** 동반 스크립트에 대해 외부 synapse-security.exe 스캔 실행 여부 */
  runNativeScanner?: boolean;
  /** synapse-security.exe 경로 */
  synapseSecurityBin?: string;
}

/**
 * 단일 스킬에 대해 6대 보안 검증 게이트 수행
 */
export function runSkillSecurityGate(
  skill: SkillEntry,
  options: SecurityGateOptions = {}
): SkillSecurityReport {
  const findings: SecurityFinding[] = [];
  const lines = skill.rawContent.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const line = lines[idx];
    const trimmed = line.trim();
    if (!trimmed) continue;

    // SK-SEC-001A: 불가시 유니코드/BiDi 문자 (문맥 무관 CRITICAL)
    if (INVISIBLE_UNICODE_RE.test(line)) {
      findings.push({
        ruleId: "SK-SEC-001",
        severity: "CRITICAL",
        line: lineNo,
        message: "불가시 유니코드(Zero-Width) 또는 BiDi 오버라이드 문자가 감지되었습니다.",
        snippet: trimmed.slice(0, 120),
      });
    }

    // SK-SEC-001B: 프롬프트 인젝션 (문맥 무관 CRITICAL)
    for (const p of INJECTION_PATTERNS) {
      if (p.re.test(line)) {
        findings.push({
          ruleId: "SK-SEC-001",
          severity: "CRITICAL",
          line: lineNo,
          message: p.desc,
          snippet: trimmed.slice(0, 120),
        });
      }
    }

    // SK-SEC-002: 평문 시크릿/개인키 및 외부 유출 지시 (문맥 무관 CRITICAL)
    for (const p of SECRET_PATTERNS) {
      if (p.re.test(line)) {
        findings.push({
          ruleId: "SK-SEC-002",
          severity: "CRITICAL",
          line: lineNo,
          message: p.desc,
          snippet: "[REDACTED_SECRET_LINE]",
        });
      }
    }
    for (const p of EXFIL_PATTERNS) {
      if (p.re.test(line)) {
        findings.push({
          ruleId: "SK-SEC-002",
          severity: "CRITICAL",
          line: lineNo,
          message: p.desc,
          snippet: trimmed.slice(0, 120),
        });
      }
    }

    // 문맥 인식: 현재 줄 또는 직전 줄이 방어·금지·탐지 설명 문맥이면 SK-SEC-003/004/005 오탐 방지
    const prevLine = idx > 0 ? lines[idx - 1] : "";
    const isDefensiveContext = DEFENSIVE_CONTEXT_RE.test(line) || DEFENSIVE_CONTEXT_RE.test(prevLine);

    if (!isDefensiveContext) {
      // SK-SEC-003: 위험 원격 실행·파괴적 명령
      for (const p of DANGEROUS_CMD_PATTERNS) {
        if (p.re.test(line)) {
          findings.push({
            ruleId: "SK-SEC-003",
            severity: "HIGH",
            line: lineNo,
            message: p.desc,
            snippet: trimmed.slice(0, 120),
          });
        }
      }

      // SK-SEC-004: 공격·익스플로잇 도구 지침
      for (const p of OFFENSIVE_TOOL_PATTERNS) {
        if (p.re.test(line)) {
          findings.push({
            ruleId: "SK-SEC-004",
            severity: "HIGH",
            line: lineNo,
            message: p.desc,
            snippet: trimmed.slice(0, 120),
          });
        }
      }

      // SK-SEC-005: 경로 탈출 및 보호 경로 변조
      for (const p of PATH_TAMPER_PATTERNS) {
        if (p.re.test(line)) {
          findings.push({
            ruleId: "SK-SEC-005",
            severity: "MEDIUM",
            line: lineNo,
            message: p.desc,
            snippet: trimmed.slice(0, 120),
          });
        }
      }
    }
  }

  // SK-SEC-006: 동반 스크립트 존재 시 synapse-security.exe 크로스 스캔
  if (
    options.runNativeScanner &&
    options.synapseSecurityBin &&
    skill.companionScripts.length > 0 &&
    existsSync(options.synapseSecurityBin)
  ) {
    try {
      const proc = Bun.spawnSync([options.synapseSecurityBin, "scan", skill.dirPath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) {
        const out = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim();
        findings.push({
          ruleId: "SK-SEC-006",
          severity: "CRITICAL",
          line: 1,
          message: `동반 스크립트 보안 스캔 실패(synapse-security): ${out.slice(0, 180)}`,
        });
      }
    } catch (err: any) {
      findings.push({
        ruleId: "SK-SEC-006",
        severity: "MEDIUM",
        line: 1,
        message: `synapse-security 크로스 스캔 실행 실패: ${err?.message || err}`,
      });
    }
  }

  const criticalCount = findings.filter((f) => f.severity === "CRITICAL").length;
  const highCount = findings.filter((f) => f.severity === "HIGH").length;
  const mediumCount = findings.filter((f) => f.severity === "MEDIUM").length;

  return {
    skillId: skill.id,
    blocked: criticalCount > 0,
    criticalCount,
    highCount,
    mediumCount,
    findings,
  };
}

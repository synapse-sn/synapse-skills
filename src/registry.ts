/**
 * Obsidian 원본 스킬 레지스트리 스캐너 & Frontmatter 파서
 * - 단일 진실 원본(SSOT): Obsidian ai agent/skills/, _managed/, _archive_skills/
 * - SHA-256 해시 계산으로 단 1바이트 수정도 즉시 감지
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { PROTECTED_SKILL_DIRS, type SkillControllerPaths } from "./config";
import type { SkillEntry, SkillFrontmatter, SkillTier, SkillVisibility } from "./types";

const SCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".py", ".rs", ".ps1", ".sh"]);

/** 한글/영문 혼합 텍스트의 보수적 토큰 수 추정 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) asciiChars++;
    else nonAsciiChars++;
  }
  return Math.ceil(asciiChars / 4 + nonAsciiChars / 1.5);
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function unquoteYaml(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * 무의존성 YAML Frontmatter 파서 (단일값, 접힌 멀티라인 `>`/`|`, 리스트 `[a, b]` 및 `- item` 지원)
 */
export function parseSkillFrontmatter(raw: string): { meta: SkillFrontmatter; body: string } {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return {
      meta: { name: "", description: "" },
      body: normalized,
    };
  }

  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return {
      meta: { name: "", description: "" },
      body: normalized,
    };
  }

  const yamlBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\n+/, "");
  const lines = yamlBlock.split("\n");

  const scalars: Record<string, string> = {};
  const lists: Record<string, string[]> = {};

  let currentKey: string | null = null;
  let blockMode: "folded" | "literal" | "list" | null = null;
  let blockLines: string[] = [];

  const flushBlock = () => {
    if (!currentKey || !blockMode) return;
    if (blockMode === "folded") {
      scalars[currentKey] = blockLines.map((l) => l.trim()).filter(Boolean).join(" ");
    } else if (blockMode === "literal") {
      scalars[currentKey] = blockLines.join("\n").trim();
    } else if (blockMode === "list") {
      lists[currentKey] = blockLines.map((l) => unquoteYaml(l)).filter(Boolean);
    }
    blockLines = [];
    blockMode = null;
  };

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) {
      if (blockMode === "literal") blockLines.push("");
      continue;
    }

    const isIndented = /^\s+/.test(line);
    if (isIndented && currentKey) {
      const trimmed = line.trim();
      if (trimmed.startsWith("- ")) {
        if (blockMode !== "list") {
          blockMode = "list";
          blockLines = [];
        }
        blockLines.push(trimmed.slice(2).trim());
      } else if (blockMode === "folded" || blockMode === "literal") {
        blockLines.push(trimmed);
      }
      continue;
    }

    flushBlock();
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;

    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1).trim();
    currentKey = key;

    if (val === ">" || val === ">-") {
      blockMode = "folded";
      blockLines = [];
    } else if (val === "|" || val === "|-") {
      blockMode = "literal";
      blockLines = [];
    } else if (val === "") {
      blockMode = "list";
      blockLines = [];
    } else if (val.startsWith("[") && val.endsWith("]")) {
      const inner = val.slice(1, -1).trim();
      lists[key] = inner
        ? inner.split(",").map((item) => unquoteYaml(item)).filter(Boolean)
        : [];
    } else {
      scalars[key] = unquoteYaml(val);
    }
  }
  flushBlock();

  const pickList = (k1: string, k2?: string): string[] => {
    if (lists[k1]) return lists[k1];
    if (k2 && lists[k2]) return lists[k2];
    const s = scalars[k1] || (k2 ? scalars[k2] : "");
    if (!s) return [];
    return s.split(",").map((v) => unquoteYaml(v)).filter(Boolean);
  };

  const meta: SkillFrontmatter = {
    name: scalars.name || "",
    description: scalars.description || "",
    tier: scalars.tier as SkillTier | undefined,
    visibility: scalars.visibility as SkillVisibility | undefined,
    aliases: pickList("aliases"),
    tags: pickList("tags"),
    workspaceSignals: pickList("workspace_signals", "workspaceSignals"),
    conflictsWith: pickList("conflicts_with", "conflictsWith"),
    nextSkill: scalars.next_skill || scalars.nextSkill || undefined,
    shouldTrigger: pickList("should_trigger", "shouldTrigger"),
    shouldNotTrigger: pickList("should_not_trigger", "shouldNotTrigger"),
  };

  return { meta, body };
}

function collectCompanionScripts(skillDir: string): string[] {
  const scripts: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || !existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name === ".git" || ent.name === "target") continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && SCRIPT_EXTENSIONS.has(extname(ent.name).toLowerCase())) {
        scripts.push(full);
      }
    }
  };
  walk(skillDir, 0);
  return scripts;
}

export function loadSkillFile(filePath: string, rootDir: string, zone: SkillEntry["zone"]): SkillEntry {
  const rawContent = readFileSync(filePath, "utf8");
  const { meta, body } = parseSkillFrontmatter(rawContent);
  const relParts = relative(rootDir, filePath).split(/[\\/]+/);
  const dirPath = join(filePath, "..");
  const id = relParts.length >= 2 ? relParts[relParts.length - 2] : meta.name || "unknown";
  const depth = Math.max(1, relParts.length - 1);

  return {
    id,
    name: meta.name || "",
    description: meta.description || "",
    filePath,
    dirPath,
    zone,
    depth,
    rawContent,
    bodyContent: body,
    lineCount: rawContent.replace(/\r\n/g, "\n").split("\n").length,
    descriptionTokens: estimateTokens(`${meta.name}: ${meta.description}`),
    totalTokens: estimateTokens(rawContent),
    sha256: sha256Text(rawContent),
    meta,
    companionScripts: collectCompanionScripts(dirPath),
  };
}

function scanSkillZone(
  baseDir: string,
  zone: SkillEntry["zone"],
  skipProtected: boolean
): SkillEntry[] {
  if (!existsSync(baseDir)) return [];
  const found: SkillEntry[] = [];

  const walk = (dir: string, relDepth: number) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (relDepth === 0 && skipProtected && PROTECTED_SKILL_DIRS.has(ent.name)) continue;
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        const skillMd = join(full, "SKILL.md");
        if (existsSync(skillMd) && statSync(skillMd).isFile()) {
          found.push(loadSkillFile(skillMd, baseDir, zone));
        } else if (relDepth < 3) {
          walk(full, relDepth + 1);
        }
      }
    }
  };

  walk(baseDir, 0);
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Obsidian 원본 전체 스킬 스캔 (1단계 toplevel + _managed + 선택적 _archive_skills)
 */
export function scanObsidianSkills(
  paths: SkillControllerPaths,
  options: { includeArchived?: boolean } = {}
): SkillEntry[] {
  const toplevel = scanSkillZone(paths.activeSkillsDir, "toplevel", true);
  const managed = scanSkillZone(paths.managedSkillsDir, "managed", false);
  const archived = options.includeArchived
    ? scanSkillZone(paths.archiveSkillsDir, "archived", false)
    : [];

  return [...toplevel, ...managed, ...archived];
}

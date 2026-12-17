# Synapse Skills (`synapse-skills`)

**Zero-Token Int8 SNN v3.1 Skill Controller · Time-Series LIF · Safe Self-Improvement · 6-Rule Fail-Closed Security Gate · Native Rust `PreInvocation` Hook**

> **Language**: **English** | [한국어 (README.ko.md)](./README.ko.md)

[![Release](https://img.shields.io/github/v/release/synapse-sn/synapse-skills?style=flat-square)](https://github.com/synapse-sn/synapse-skills/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/Runtime-Bun-f9f1e1?style=flat-square)](https://bun.sh)
[![Hook: Rust](https://img.shields.io/badge/Hook-Rust%20594KB-orange?style=flat-square)](./hook)

---

## Why Synapse Skills?

Loading dozens of agent skills into every prompt wastes thousands of tokens per turn and degrades instruction adherence. **Synapse Skills** moves skill selection out of the LLM into a **0-token, sub-millisecond Int8 Spiking Neural Network (SNN v3.1)** backed by a **594 KB native Rust `PreInvocation` hook** and **Obsidian as the Single Source of Truth (SSOT)**.

| Dimension | Traditional Static Skills | **Synapse Skills (SNN v3.1)** |
| :--- | :--- | :--- |
| **Per-turn Constant Skill Tokens** | `O(N)` (thousands of tokens) | **`O(1)` (`0 tokens` with hook-only, `~44 tokens` with fallback router)** |
| **Routing Cost & Latency** | LLM turn / `500–2,000 ms` | **`0 LLM tokens` · `0.029 ms` pure SNN · `~20 ms` native Rust hook** |
| **Skill Authoring & Editing** | Duplicated across tools | **Obsidian Vault Single Source of Truth (`<Vault>/ai agent/skills/`)** |
| **Security & Supply Chain** | Manual review only | **6-Rule Fail-Closed Security Gate (`SK-SEC-001`–`006`)** |
| **Quality Drift After Edits** | Silent regressions | **Auto SHA-256 delta eval (100-pt rubric) + one-click snapshot rollback** |
| **Continuous Adaptation** | Static rules | **Turn-to-turn Time-Series LIF + Regression-Gated Self-Improvement** |

---

## Architecture

```mermaid
flowchart LR
  A["Obsidian Vault SSOT\n(skills/_managed/*/SKILL.md)"] --> B["Security Gate\n(SK-SEC-001~006 Fail-Closed)"]
  B --> C["Evaluator & Snapshots\n(100-pt 5-Axis + Rollback)"]
  C --> D["Int8 SNN v3.1 Trainer\n(20-bit Sparse TF-IDF + R-STDP)"]
  D --> E[".skill_snn_weights.json\n(~91 KB · 99.95% sparse)"]
  E --> F["Native Rust PreInvocation Hook\n(synapse-skill-hook.exe · 594 KB)"]
  F --> G["Antigravity Turn 0\n(Top-1~2 Dynamic Path Injection)"]
  G --> H["Time-Series Telemetry\n(Turn LIF + Implicit Feedback)"]
  H --> I["Safe Self-Improvement\n(Hard Negatives + Regression Gate)"]
  I --> E
```

---

## Verified Benchmarks

### 1. 250-Case Massive Stress Test (SNN v3.1)

| Category | Cases | SNN v3.1 Result |
| :--- | :---: | :--- |
| Unseen Domain Requests (15 skills × 5) | 75 | **74 / 75 (98.7%)** (0 cross-domain misclassifications) |
| Confusable Cross-Domain Boundaries (incl. negation & EN) | 40 | **40 / 40 (100.0%)** |
| Typos, Phonetic Transliteration, Ultra-Short & Error Logs | 40 | **40 / 40 (100.0%)** |
| Everyday / Non-Coding Chat (Expected: 0 matches) | 35 | **35 / 35 (0.0% FPR)** |
| Short Generic Follow-ups (`"proceed"`, `"analyze"`, etc.) | 40 | **39 / 40 (97.5%)** |
| Multi-Skill Compound Prompts (2 skills simultaneously) | 20 | **19 / 20 full match (95.0%)** · **20 / 20 ≥1 hit (100.0%)** |
| **Total (250 Cases)** | **250** | **247 / 250 (98.8%)** (Top-2 / partial: **99.2%**) |

### 2. Latency & Footprint

| Metric | Value |
| :--- | :--- |
| Pure SNN Inference (10,000 runs) | **28.8 µs avg (`0.029 ms`) · 34,696 QPS** |
| Model Footprint | **90.97 KB** (`1,048,576`-dim 20-bit UTF-16 FNV-1a, **99.95% sparse**) |
| Native Rust Hook Binary (`synapse-skill-hook.exe`) | **594 KB** · `0.12–0.52 ms` pure route · **`~19–23 ms` end-to-end** (3.5× faster than Bun spawn) |

---

## One-Shot New Machine Setup

Want to replicate this exact environment on another PC in one turn? Copy and paste the official setup prompt into Antigravity or your coding agent:

- **English Prompt**: [`prompts/SETUP_PROMPT_EN.md`](./prompts/SETUP_PROMPT_EN.md) ([Release Download](https://github.com/synapse-sn/synapse-skills/releases/latest/download/SETUP_PROMPT_EN.md))
- **한국어 프롬프트**: [`prompts/SETUP_PROMPT_KR.md`](./prompts/SETUP_PROMPT_KR.md) ([Release Download](https://github.com/synapse-sn/synapse-skills/releases/latest/download/SETUP_PROMPT_KR.md))

---

## Quick Start

### Prerequisites
- [Bun](https://bun.sh) (`>= 1.2`)
- Optional: [Rust toolchain](https://rustup.rs) (to build the native `hook/` binary from source, or download `synapse-skill-hook.exe` from [Releases](https://github.com/synapse-sn/synapse-skills/releases))

### Install, Build & Test

```bash
git clone https://github.com/synapse-sn/synapse-skills.git
cd synapse-skills
bun install
bun run build
bun test
```

### Build Native Rust Hook Binary

```bash
cargo test --manifest-path hook/Cargo.toml
cargo build --release --manifest-path hook/Cargo.toml
```

---

## CLI Reference

Run commands via `bun run cli.ts <command>` (or `bun run skills <command>` inside `synapse-kit`):

| Command | Description |
| :--- | :--- |
| `list [--all]` | List active & managed skills (`--all` includes `_archive_skills/`) |
| `eval [--force] [--strict]` | SHA-256 delta detection, 100-pt 5-axis eval, SNN retrain, snapshot backup & `SKILL_EVAL_REPORT.md` |
| `security` | Run the 6-rule Fail-Closed security gate across all active/managed skills |
| `route "<query>" [--cwd <dir>]` | Test 0-token SNN v3.1 routing, potentials, inhibition & latency |
| `sync [--strict] [--mirror]` | Full security + eval + SNN retrain + Obsidian `skills.json` sync (default: Obsidian-only) |
| `telemetry` | Inspect time-series adoption/ignore rates, drift alerts & hard-negative counts |
| `evolve` | Run regression-gated online R-STDP & intrinsic plasticity self-improvement |
| `propose [--create]` | Cluster repeated unmatched prompts into new skill proposals & evaluate consolidation across existing skills |
| `enable <skillId>` | Move an archived skill into `_managed/` after passing the security gate |
| `disable <skillId>` | Safely archive a managed skill into `_archive_skills/` (zero deletion) |
| `rollback <skillId>` | Restore the previous verified snapshot from `.skill_snapshots/` |
| `new <skillId> [description]` | Scaffold a compliant new skill directly inside Obsidian `_managed/` |
| `watch` | Watch Obsidian `skills/` in real time and auto-evaluate on every edit |
| `hook` | Antigravity `PreInvocation` hook mode (stdin JSON → stdout JSON) |

---

## Antigravity `PreInvocation` Hook Setup

Merge the following entry into `~/.gemini/config/hooks.json` without overwriting existing hooks:

```json
{
  "synapse-skill-router": {
    "PreInvocation": [
      {
        "type": "command",
        "command": "D:\\synapse\\target\\release\\synapse-skill-hook.exe",
        "timeout": 3
      }
    ]
  }
}
```

### Hook Runtime Features
- **Turn-0 Execution Only**: Returns `{}` immediately when `invocationNum !== 0`.
- **Sliding 8-Turn TTL + `/compact` Reset**: Prevents redundant injection within 8 turns and resets automatically when `<CONTEXT_SUMMARY>` compaction occurs.
- **Time-Series LIF Carry**: Preserves decayed membrane potentials ($\lambda = 0.45$) and `next_skill` Markov priors across turns while blocking bare generic follow-ups (`"proceed"`).
- **Zero-Token Implicit Feedback & Auto-Evolve**: Observes whether the agent actually read injected `_managed/<id>/SKILL.md` files in `transcript.jsonl`, logs telemetry/hard negatives, and triggers detached background `evolve` every 5 feedback events.
- **100% Fail-Open**: Any I/O or JSON error silently returns `{}` so conversations are never blocked.

---

## Obsidian SSOT Layout & Skill Spec

```text
<ObsidianVault>/ai agent/
├── AGENTS.md                       # Shared instructions (hardlinked if desired)
├── skills.json                     # Auto-generated registry index
├── SKILL_EVAL_REPORT.md            # Obsidian-readable quality, security & drift report
├── .skill_snn_weights.json         # Int8 SNN v3.1 weights + self-improved deltaWeights
├── .skill_route_timeseries.jsonl   # Routing & implicit feedback telemetry
├── .skill_hard_negatives.json      # Auto-mined false-positive adaptive immunity samples
├── .skill_snapshots/<skillId>/     # Pre-edit automatic rollback snapshots
├── _archive_skills/                # Zero-data-loss archive for inactive skills
└── skills/
    ├── synapse-router/SKILL.md     # Optional single top-level fallback (~44 tokens)
    └── _managed/
        └── <skill-id>/SKILL.md     # Curated skills routed on demand by SNN v3.1
```

### Recommended Frontmatter

```yaml
---
name: gestalt-dsp-design
description: High-density dark interface design centered on Gestalt AI principles and Vesper DSP tokens.
tier: design
visibility: managed
aliases: [gestalt, dsp-design]
tags: [gestalt, design, ui, ux, dark-theme, tokens]
workspace_signals: [tailwind.config.ts, app.css]
conflicts_with: []
next_skill: svelte5-tailwind-ui
should_trigger:
  - "Design a dark dashboard card using Gestalt principles"
should_not_trigger:
  - "What should I eat for lunch today?"
---
```

---

## How to Add, Update & Consolidate Skills (Step-by-Step)

### 1. Create a New Skill in Obsidian SSOT
```bash
bun run cli.ts new my-domain-skill "Concise description of when to use this skill"
```
This creates `<ObsidianVault>/ai agent/skills/_managed/my-domain-skill/SKILL.md` with compliant YAML frontmatter and immediately runs an initial evaluation. You can also create or edit `SKILL.md` directly inside Obsidian.

### 2. Author Triggers & Concise Instructions
- Keep body instructions concise (**40–120 lines**) so on-demand token cost stays minimal.
- Add **3–4 realistic `should_trigger`** phrases and **2–3 `should_not_trigger`** phrases (including casual chat) so the Int8 SNN learns crisp boundaries.
- Add `conflicts_with` for mutually exclusive stacks (e.g., `gpui-tailwind-ui` vs `svelte5-tailwind-ui`) and `next_skill` for sequential workflows.

### 3. Validate Security, Score & Retrain SNN
```bash
bun run cli.ts sync --strict
```
This runs the 6-rule Fail-Closed security gate, saves a pre-edit rollback snapshot to `.skill_snapshots/`, scores the skill on the 100-point rubric, retrains `.skill_snn_weights.json`, and updates `SKILL_EVAL_REPORT.md`. To automate this on every save in Obsidian, run `bun run cli.ts watch`.

### 4. Test Routing, Evaluate Consolidation & Rollback if Needed
```bash
# Verify routing latency & fired skills
bun run cli.ts route "your test prompt here"

# Detect repeated unmatched patterns & check whether existing skills can be merged
bun run cli.ts propose
bun run cli.ts propose --create   # Generates security- & regression-checked drafts in _archive_skills/

# Promote an approved draft or archived skill after security check
bun run cli.ts enable draft-my-domain

# One-click rollback if an edit caused a score drop or regression
bun run cli.ts rollback my-domain-skill
```

---

## 6-Rule Fail-Closed Security Gate

Any `CRITICAL` violation marks the skill `BLOCKED` and prevents `enable` and `sync --strict`:

| Rule ID | Detection Target |
| :--- | :--- |
| `SK-SEC-001` | Prompt injection instructions & invisible/BiDi Unicode smuggling (`U+202E`, zero-width chars) |
| `SK-SEC-002` | Plaintext API keys, private keys, tokens & secret exfiltration patterns |
| `SK-SEC-003` | Dangerous destructive/remote-exec shell commands (defensive-context aware) |
| `SK-SEC-004` | Offensive exploit/unauthorized pentest tool invocations |
| `SK-SEC-005` | Path traversal (`../../`) and sensitive OS/credential path tampering |
| `SK-SEC-006` | Companion script cross-scanning via `synapse-security` |

---

## Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `SYNAPSE_OBSIDIAN_AGENT_ROOT` | `~/Documents/Min/Min/ai agent` | Obsidian SSOT root directory |
| `SYNAPSE_ROOT_DIR` | `D:\synapse` | Root path for `synapse-security` binary & background `evolve` CLI |

---

## Synapse Ecosystem

- [`synapse-skills`](https://github.com/synapse-sn/synapse-skills) — Zero-Token Int8 SNN Skill Controller & Rust Hook (this repo)
- [`synapse-check`](https://github.com/synapse-sn/synapse-check) — Zero-Dep 11-Language Incremental Static/Type/Borrow Checker
- [`synapse-security`](https://github.com/synapse-sn/synapse-security) — Static Security Scanner, Signing & Real-Time Kernel Watch
- [`synapse-memory`](https://github.com/synapse-sn/synapse-memory) — Causal Memory 2.0 & SQLite WAL Connectome
- [`synapse-runtime`](https://github.com/synapse-sn/synapse-runtime) — Sandbox VM, Event Bus, P2P Mesh & `.sn` Control Language
- [`synapse-optic`](https://github.com/synapse-sn/synapse-optic) — Pure-Integer SNN Optical OCR Engine

## License

[MIT](./LICENSE)

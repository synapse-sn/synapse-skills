# Synapse Skills — One-Shot New Machine Setup Prompt (EN)

> Copy and paste the prompt below directly into Antigravity (or your coding agent) on a new machine.

```markdown
Automatically set up and verify **Synapse Skills (Zero-Token Int8 SNN v3.1 Skill Controller + Native Rust PreInvocation Hook)** on this machine.

### 0. Mandatory Rules
- Use `bun` exclusively as the package manager (never use `npm`).
- **Never** place, copy, or junction-link any user skills under `~/.gemini/` (`~/.gemini/config/skills`, `~/.gemini/skills`) — keep constant prompt skill overhead at **0 tokens**.
- Use the **Obsidian Vault** (`<ObsidianVault>/ai agent/skills/`) as the sole Single Source of Truth (SSOT) for all skills.
- Never overwrite existing hooks in `~/.gemini/config/hooks.json`; always merge JSON cleanly while preserving all existing entries.

### 1. Auto-Detect the Obsidian Vault Path
1. Read Obsidian's vault registry for the current OS (`Windows: %APPDATA%\obsidian\obsidian.json`, `macOS: ~/Library/Application Support/obsidian/obsidian.json`, `Linux: ~/.config/obsidian/obsidian.json`) and locate the active vault (`"open": true`).
2. Set `SYNAPSE_OBSIDIAN_AGENT_ROOT` to `<ObsidianVault>/ai agent`. (If no vault is found, ask me for the path before proceeding.)
3. Ensure `<SSOT>/skills/_managed/` exists without overwriting any existing synced skills.

### 2. Install & Build `synapse-skills`
1. Clone (or `git pull` if already present) the public repository into a clean workspace directory (e.g., `D:\synapse-skills` on Windows or `~/synapse-skills` on macOS/Linux):
   - `git clone https://github.com/synapse-sn/synapse-skills.git`
2. Install dependencies, build, and run tests:
   - `bun install && bun run build && bun test`
3. Prepare the native Rust `PreInvocation` hook binary:
   - On Windows, download `synapse-skill-hook.exe` from the latest GitHub release if `gh` CLI is available (`gh release download --repo synapse-sn/synapse-skills -p "synapse-skill-hook.exe"`), or build locally with `cargo build --release --manifest-path hook/Cargo.toml` if Rust is installed.
   - On macOS/Linux, build with `cargo build --release --manifest-path hook/Cargo.toml` if Rust is installed; otherwise fall back to `bun "<install-dir>/dist/skills-hook.js"`.
4. Persist the user environment variable `SYNAPSE_OBSIDIAN_AGENT_ROOT=<resolved Obsidian ai agent path>`.

### 3. Register the Antigravity `PreInvocation` Hook
1. Read `~/.gemini/config/hooks.json` (create `{}` if missing) and merge only the following key without touching existing hook groups:
   ```json
   "synapse-skill-router": {
     "PreInvocation": [
       {
         "type": "command",
         "command": "<absolute path to synapse-skill-hook binary>",
         "timeout": 3
       }
     ]
   }
   ```
   *(If no native binary is available, use `bun "<install-dir>/dist/skills-hook.js"`)*
2. If `~/.gemini/config/skills` junction or user skill directories exist under `~/.gemini/`, safely unlink/archive them (never deleting Obsidian source files) so user skills under `~/.gemini/` equal **0**.
3. If `<SSOT>/AGENTS.md` exists, hardlink it (`mklink /H` on Windows, `ln` on POSIX) to `~/.gemini/config/AGENTS.md` (and `~/.codex/AGENTS.md` if Codex is used) to keep a single source of truth.

### 4. Sync & End-to-End Verification (Report Real Evidence)
1. Run `bun run cli.ts sync --strict` and verify 0 security blocks, `.skill_snn_weights.json` training, and `SKILL_EVAL_REPORT.md` generation.
2. Run `bun run cli.ts security` and confirm 0 blocked skills.
3. Run `bun run cli.ts route "design a dark widget using gestalt principles"` and `bun run cli.ts route "what should I eat for lunch today?"` — confirm domain hit and 0 matches on casual chat.
4. Pipe a mock `invocationNum: 0` JSON payload into the registered `PreInvocation` hook stdin and verify valid JSON output (`injectSteps` or `{}`) and latency in ms.
5. Report a concise verification table covering `hooks.json` validity, zero user skills under `~/.gemini/`, `AGENTS.md` hardlink status, and test/sync results.
```

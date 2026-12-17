# Synapse Skills (`synapse-skills`)

**Zero-Token Int8 SNN v3.1 Skill Controller, Time-Series LIF, Self-Improvement, 6-Rule Fail-Closed Security Gate & Native Rust `PreInvocation` Hook.**

> [한국어 문서 (README.ko.md)](./README.ko.md)

## Key Capabilities

- **O(1) Constant Prompt Overhead**: Keeps only 1 lightweight fallback skill (`~46 tokens`) exposed at top level while dynamically routing managed skills on demand.
- **Collision-Free 20-bit Int8 SNN v3.1 (`0-Token · 0.029ms · 34,696 QPS`)**:
  - 1,048,576-dim sparse FNV-1a UTF-16 hashing (`99.95%` sparsity)
  - Hierarchical Korean/English stem + word + 2/3-gram spikes + `SKILL.md` positive-section TF-IDF + R-STDP training
  - Explicit negation exclusion (`"not X"` / `"X 말고 Y"`), long-query activation density gate, capped Divisive Lateral Inhibition
  - **250-case stress benchmark**: **247/250 (98.8%)**, casual chat false-positive rate **0.0%**
- **Time-Series & Safe Self-Improvement**:
  - Turn-to-turn LIF membrane carry ($\lambda = 0.45$) + Markov `next_skill` prior + drift telemetry
  - Zero-token implicit feedback observation (`read_file` adoption / ignore / miss), hard-negative adaptive immunity, neuron intrinsic plasticity, and a Fail-Closed regression gate
- **6-Rule Fail-Closed Security Gate (`SK-SEC-001`~`006`)**: Blocks prompt injection, invisible BiDi Unicode, plaintext secrets, dangerous commands, exploit tools, path traversal, and cross-scans companion scripts.
- **Native Rust `PreInvocation` Hook (`hook/`)**: 594 KB release binary (`synapse-skill-hook.exe`), bit-identical UTF-16 hashing, `~20ms` end-to-end hook latency (`0.52ms` pure route), sliding 8-turn TTL, `/compact` reset, and automatic background `evolve`.

## CLI Usage

```bash
bun install
bun run build
bun test

bun run cli.ts sync --strict
bun run cli.ts eval --force
bun run cli.ts security
bun run cli.ts route "design a dark widget using gestalt principles"
bun run cli.ts telemetry
bun run cli.ts evolve
bun run cli.ts rollback <skill-id>
bun run cli.ts watch
```

## Native Rust Hook Build

```bash
cd hook
cargo test
cargo build --release
```

## One-Shot New Machine Setup Prompts

Copy and paste directly into Antigravity or your coding agent on a new PC:
- English: [`prompts/SETUP_PROMPT_EN.md`](./prompts/SETUP_PROMPT_EN.md)
- 한국어: [`prompts/SETUP_PROMPT_KR.md`](./prompts/SETUP_PROMPT_KR.md)

## License

MIT

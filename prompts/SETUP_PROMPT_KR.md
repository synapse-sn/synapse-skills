# Synapse Skills — 새 PC 원샷 자동 세팅 프롬프트 (KR)

> 아래 프롬프트를 새 PC의 Antigravity(또는 코딩 에이전트)에 그대로 복사해 붙여넣으세요.

```markdown
이 PC에 **Synapse Skills (SNN v3.1 · 0-토큰 스킬 컨트롤러 + 네이티브 Rust PreInvocation 훅)** 환경을 자동 세팅하고 검증해 줘.

### 0. 필수 규칙
- 패키지 매니저는 반드시 `bun`만 사용 (`npm` 금지).
- `.gemini` 폴더(`~/.gemini/config/skills`, `~/.gemini/skills`)에는 사용자 스킬을 **절대 넣거나 정션 연결하지 말 것** (상시 스킬 토큰 0 유지).
- 모든 스킬 원본과 관리는 **Obsidian 볼트 내부 `<ObsidianVault>/ai agent/skills/`** 한 곳에서만 연결(SSOT).
- `~/.gemini/config/hooks.json`은 기존 훅 항목을 절대 덮어쓰지 말고 JSON 병합(merge)으로 추가할 것.

### 1. Obsidian 볼트 경로 자동 탐지
1. OS별 Obsidian 설정 파일(`Windows: %APPDATA%\obsidian\obsidian.json`, `macOS: ~/Library/Application Support/obsidian/obsidian.json`, `Linux: ~/.config/obsidian/obsidian.json`)에서 `"open": true`인 활성 볼트 경로를 우선 찾는다.
2. 볼트 안의 `<ObsidianVault>/ai agent`를 `SYNAPSE_OBSIDIAN_AGENT_ROOT`로 확정한다. (볼트를 못 찾으면 나에게 경로를 먼저 물어본 뒤 진행한다.)
3. `<SSOT>/skills/_managed/` 폴더가 없으면 생성한다. (Obsidian 동기화로 이미 기존 스킬이 있다면 덮어쓰지 말고 그대로 보존한다.)

### 2. `synapse-skills` 설치 및 빌드
1. 작업 루트(예: Windows `D:\synapse-skills` 또는 `~/synapse-skills`)에 공개 저장소를 클론(이미 있으면 `git pull`)한다:
   - `git clone https://github.com/synapse-sn/synapse-skills.git`
2. 의존성 설치·빌드·테스트 실행:
   - `bun install && bun run build && bun test`
3. 네이티브 Rust 훅 바이너리 준비:
   - Windows이고 `gh` CLI가 가능하면 최신 릴리즈에서 `synapse-skill-hook.exe`를 내려받거나(`gh release download --repo synapse-sn/synapse-skills -p "synapse-skill-hook.exe"`), Rust(`cargo`)가 설치돼 있으면 `cargo build --release --manifest-path hook/Cargo.toml`로 직접 빌드한다.
   - `cargo`가 없는 환경이면 `dist/skills-hook.js` (`bun`)를 폴백으로 사용한다.
4. 사용자 환경 변수에 `SYNAPSE_OBSIDIAN_AGENT_ROOT=<확정된 Obsidian ai agent 경로>`를 영구 등록한다.

### 3. Antigravity `PreInvocation` 훅 병합 등록
1. `~/.gemini/config/hooks.json`을 읽고(없으면 `{}` 생성), 기존 키를 보존한 채 아래 항목만 병합한다:
   ```json
   "synapse-skill-router": {
     "PreInvocation": [
       {
         "type": "command",
         "command": "<synapse-skill-hook 바이너리 절대경로>",
         "timeout": 3
       }
     ]
   }
   ```
   *(바이너리가 없으면 `bun "<설치경로>/dist/skills-hook.js"`로 연결)*
2. `~/.gemini/config/skills` 정션이나 사용자 스킬 파일이 존재하면 안전하게 연결 해제/정리해 `.gemini` 내 사용자 스킬 0개를 보장한다.
3. `<SSOT>/AGENTS.md`가 있으면 `~/.gemini/config/AGENTS.md` (및 Codex 사용 시 `~/.codex/AGENTS.md`)와 하드링크(Windows `mklink /H`, POSIX `ln`)로 연결해 단일 원본을 유지한다.

### 4. 동기화 및 최종 검증 (증거 보고 필수)
1. `bun run cli.ts sync --strict` 실행 → 보안 게이트 차단 0건, SNN v3.1 가중치(`.skill_snn_weights.json`) 학습 및 `SKILL_EVAL_REPORT.md` 생성 확인.
2. `bun run cli.ts security` 실행 → 차단 0건 확인.
3. `bun run cli.ts route "게슈탈트 디자인으로 UI 카드 만들어줘"` 및 `bun run cli.ts route "오늘 점심 뭐 먹지?"` 실행 → 도메인 정상 발화 & 잡담 0건 확인.
4. 등록된 `PreInvocation` 훅에 모의 `invocationNum: 0` JSON을 stdin으로 넣어 정상 JSON 응답(`injectSteps` 또는 `{}`)과 지연시간(ms)을 확인.
5. `hooks.json` 유효성, `.gemini` 사용자 스킬 0개 여부, `AGENTS.md` 하드링크 상태를 표로 요약해 보고한다.
```

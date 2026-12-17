# Synapse Skills (`synapse-skills`)

**0-토큰 초경량 Int8 SNN v3.1 스킬 컨트롤러 · 시계열 LIF · 회귀 게이트 자기개선 · 6대 Fail-Closed 보안 게이트 · 네이티브 Rust `PreInvocation` 훅**

> [English README](./README.md)

## 핵심 기능

1. **O(1) 상시 토큰 초경량 구조**: 최상위에는 폴백 스킬 1개(`~46 토큰`)만 노출하고, 정예 스킬은 `_managed/`에 배치해 SNN이 필요한 턴에만 온디맨드로 경로를 주입합니다.
2. **20-bit 무충돌 Int8 SNN v3.1 (`0-Token · 0.029ms · 34,696 QPS`)**:
   - 1,048,576차원 희소 UTF-16 FNV-1a 해싱(희소성 `99.95%`), 한국어 어간·계층 스파이크, `SKILL.md` 긍정 본문 TF-IDF + R-STDP 학습
   - `"X 말고 Y"` 부정 문맥 완전 제외, 초장문 밀도 게이트, 상한 캡 Divisive Lateral Inhibition
   - **250건 대량 스트레스 테스트 `247/250 (98.8%)`**, 일상 잡담 오탐률 **`0.0%`**
3. **시계열 LIF & 안전한 자기개선**:
   - 턴 간 LIF 막전위 감쇠($\lambda = 0.45$) + `next_skill` 전이 사전확률 + 드리프트 텔레메트리
   - `transcript.jsonl` 암묵적 피드백(채택/무시/미탐) 0토큰 자동 관측, 하드 네거티브 면역 축적, 내재적 가소성(`threshold[i]`), **Fail-Closed 회귀 게이트**
4. **6대 Fail-Closed 보안 게이트 (`SK-SEC-001`~`006`)**: 프롬프트 인젝션·숨은 BiDi 유니코드·평문 시크릿·위험 명령·공격 도구·경로 이탈·동반 스크립트 크로스 스캔.
5. **네이티브 Rust 훅 바이너리 (`hook/`)**: `594 KB` 초경량 바이너리, 순수 추론 `0.52ms`, 프로세스 왕복 `~20ms`, 8턴 슬라이딩 TTL + `/compact` 리셋 + 자동 백그라운드 `evolve`.

## CLI 사용법

```bash
bun install
bun run build
bun test

bun run cli.ts sync --strict       # 보안 검증 + 100점 재평가 + SNN 학습 + 동기화
bun run cli.ts eval --force        # 전체 스킬 재평가 및 리포트 생성
bun run cli.ts security            # 6대 보안 게이트 전수 감사
bun run cli.ts route "요청 문장"    # SNN v3.1 라우팅 테스트
bun run cli.ts telemetry           # 시계열 드리프트·채택/무시율 조회
bun run cli.ts evolve              # 회귀 게이트 자기개선 실행
bun run cli.ts rollback <스킬ID>    # 직전 정상 스냅샷으로 원클릭 복구
bun run cli.ts watch               # Obsidian 원본 실시간 감시
```

## 네이티브 Rust 훅 빌드

```bash
cd hook
cargo test
cargo build --release
```

## 새 PC 원샷 자동 세팅 프롬프트

다른 PC의 Antigravity(또는 코딩 에이전트)에 그대로 붙여넣어 바로 세팅할 수 있습니다:
- 한국어 프롬프트: [`prompts/SETUP_PROMPT_KR.md`](./prompts/SETUP_PROMPT_KR.md)
- English Prompt: [`prompts/SETUP_PROMPT_EN.md`](./prompts/SETUP_PROMPT_EN.md)

## 라이선스

MIT

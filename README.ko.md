# Synapse Skills (`synapse-skills`)

**0-토큰 초경량 Int8 SNN v3.1 스킬 컨트롤러 · 시계열 LIF · 안전한 자기개선 · 6대 Fail-Closed 보안 게이트 · 네이티브 Rust `PreInvocation` 훅**

> **언어**: [English (README.md)](./README.md) | **한국어**

[![Release](https://img.shields.io/github/v/release/synapse-sn/synapse-skills?style=flat-square)](https://github.com/synapse-sn/synapse-skills/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/Runtime-Bun-f9f1e1?style=flat-square)](https://bun.sh)
[![Hook: Rust](https://img.shields.io/badge/Hook-Rust%20594KB-orange?style=flat-square)](./hook)

---

## 왜 Synapse Skills인가?

수십 개의 AI 에이전트 스킬을 매 턴 시스템 프롬프트에 상시 적재하면 턴마다 수천 토큰이 낭비되고 지시 준수율이 떨어집니다. **Synapse Skills**는 스킬 선택 책임을 LLM 밖으로 분리해 **0-토큰·0.03ms Int8 SNN(Spiking Neural Network v3.1)**과 **594 KB 네이티브 Rust `PreInvocation` 훅**, 그리고 **Obsidian 단일 원본(SSOT)**으로 스킬 생태계 전체를 통제합니다.

| 비교 항목 | 기존 정적 스킬 로딩 | **Synapse Skills (SNN v3.1)** |
| :--- | :--- | :--- |
| **매 턴 상시 스킬 토큰** | `O(N)` (수천 토큰 상시 소모) | **`O(1)` (훅 단독 `0 토큰` / 폴백 포함 `~44 토큰`)** |
| **스킬 선택 비용 및 속도** | LLM 1턴 / `500~2,000 ms` | **`0 LLM 토큰` · 순수 SNN `0.029 ms` · Rust 훅 왕복 `~20 ms`** |
| **스킬 작성 및 관리 위치** | 도구별 중복·분기(Split-Brain) | **Obsidian 볼트 단일 원본 (`<Vault>/ai agent/skills/`)** |
| **보안 및 공급망 검증** | 수동 확인 의존 | **6대 Fail-Closed 보안 게이트 (`SK-SEC-001`~`006`)** |
| **수정 후 품질 저하 방지** | 회귀 감지 불가 | **SHA-256 변경 자동 재평가(100점 5축) + 원클릭 스냅샷 롤백** |
| **운영 중 자가 진화** | 정적 규칙 고정 | **턴 시계열 LIF 감쇠 + 회귀 게이트 기반 안전한 자기개선** |

---

## 아키텍처

```mermaid
flowchart LR
  A["Obsidian 볼트 SSOT\n(skills/_managed/*/SKILL.md)"] --> B["6대 보안 게이트\n(SK-SEC-001~006 Fail-Closed)"]
  B --> C["자동 평가 & 스냅샷\n(100점 5축 + 롤백)"]
  C --> D["Int8 SNN v3.1 학습기\n(20-bit 희소 TF-IDF + R-STDP)"]
  D --> E[".skill_snn_weights.json\n(~91 KB · 99.95% 희소)"]
  E --> F["네이티브 Rust PreInvocation 훅\n(synapse-skill-hook.exe · 594 KB)"]
  F --> G["Antigravity 턴 시작\n(Top-1~2 스킬 경로만 동적 주입)"]
  G --> H["시계열 텔레메트리\n(턴 LIF + 암묵적 피드백 관측)"]
  H --> I["안전한 자기개선\n(하드 네거티브 + 회귀 게이트)"]
  I --> E
```

---

## 실측 벤치마크

### 1. 250건 대량 스트레스 테스트 (SNN v3.1)

| 평가 범주 | 건수 | SNN v3.1 실측 결과 |
| :--- | :---: | :--- |
| 미학습 실전 도메인 요청 (15스킬 × 5) | 75 | **74 / 75 (98.7%)** (타 도메인 오분류 0건) |
| 유사 스킬 경계·혼동 유발 (부정 표현·영문 포함) | 40 | **40 / 40 (100.0%)** |
| 오타·한글음차·초단문·초장문(에러 로그) | 40 | **40 / 40 (100.0%)** |
| 일상 잡담·비개발 질문 (기대: 0건 발화) | 35 | **35 / 35 (오탐률 0.0%)** |
| 짧은 후속 지시어 (`"진행"`, `"분석해줘"` 등) | 40 | **39 / 40 (97.5%)** |
| 복합 2스킬 동시 요청 | 20 | **완전 일치 19 / 20 (95.0%)** · **1개 이상 20 / 20 (100.0%)** |
| **총합 (250건)** | **250** | **247 / 250 (98.8%)** (Top-2/부분 포함 **99.2%**) |

### 2. 속도 및 메모리

| 지표 | 실측 수치 |
| :--- | :--- |
| 순수 SNN 추론 속도 (10,000회 측정) | **평균 28.8 µs (`0.029 ms`) · 34,696 QPS** |
| 학습 모델 용량 및 희소성 | **90.97 KB** (`1,048,576`차원 20-bit UTF-16 FNV-1a, **희소성 99.95%**) |
| 네이티브 Rust 훅 (`synapse-skill-hook.exe`) | **594 KB** · 순수 라우팅 `0.12~0.52 ms` · **프로세스 왕복 `~19~23 ms`** (Bun 기동 대비 3.5배 단축) |

---

## 새 PC 원샷 자동 세팅 프롬프트

다른 PC의 Antigravity(또는 코딩 에이전트)에 아래 프롬프트를 그대로 복사해 붙여넣으면 저장소 설치, Obsidian 볼트 탐지, 훅 병합 등록, 보안·라우팅 검증까지 한 번에 완료됩니다.

- **한국어 프롬프트**: [`prompts/SETUP_PROMPT_KR.md`](./prompts/SETUP_PROMPT_KR.md) ([릴리즈 바로 받기](https://github.com/synapse-sn/synapse-skills/releases/latest/download/SETUP_PROMPT_KR.md))
- **English Prompt**: [`prompts/SETUP_PROMPT_EN.md`](./prompts/SETUP_PROMPT_EN.md) ([Release Download](https://github.com/synapse-sn/synapse-skills/releases/latest/download/SETUP_PROMPT_EN.md))

---

## 빠른 시작

### 사전 요구사항
- [Bun](https://bun.sh) (`>= 1.2`)
- 선택: [Rust 툴체인](https://rustup.rs) (소스에서 `hook/` 바이너리를 직접 빌드할 때 필요; Windows는 [Releases](https://github.com/synapse-sn/synapse-skills/releases)에서 `synapse-skill-hook.exe` 바로 다운로드 가능)

### 설치 · 빌드 · 테스트

```bash
git clone https://github.com/synapse-sn/synapse-skills.git
cd synapse-skills
bun install
bun run build
bun test
```

### 네이티브 Rust 훅 빌드

```bash
cargo test --manifest-path hook/Cargo.toml
cargo build --release --manifest-path hook/Cargo.toml
```

---

## CLI 레퍼런스

`bun run cli.ts <명령>` (또는 `synapse-kit` 모노레포에서 `bun run skills <명령>`)으로 실행합니다.

| 명령어 | 설명 |
| :--- | :--- |
| `list [--all]` | 활성·관리 스킬 목록 조회 (`--all` 지정 시 `_archive_skills/` 포함) |
| `eval [--force] [--strict]` | SHA-256 변경 감지, 100점 5축 평가, SNN 재학습, 스냅샷 백업, `SKILL_EVAL_REPORT.md` 갱신 |
| `security` | 전체 활성·관리 스킬에 대해 6대 Fail-Closed 보안 게이트 실행 |
| `route "<요청>" [--cwd <경로>]` | 0-토큰 SNN v3.1 라우팅 결과, 막전위(`V`), 측면 억제 및 지연시간 측정 |
| `sync [--strict] [--mirror]` | 보안 + 평가 + SNN 재학습 + Obsidian `skills.json` 동기화 (기본값: Obsidian 단일 연결) |
| `telemetry` | 시계열 채택/무시율, 오탐 자석 드리프트 경보, 하드 네거티브 누적 현황 조회 |
| `evolve` | 암묵적 피드백 기반 회귀 게이트 자기개선(온라인 R-STDP + 내재적 가소성) 실행 |
| `propose [--create]` | 반복 미발화 패턴 기반 자동 스킬 초안 제안 및 기존 스킬 쌍 통합 가능성(Consolidation) 전수 평가 |
| `enable <skillId>` | 아카이브 스킬을 보안 게이트 통과 후 `_managed/`로 활성화 |
| `disable <skillId>` | 관리 스킬을 삭제 없이 `_archive_skills/`로 안전 격리 |
| `rollback <skillId>` | `.skill_snapshots/`의 직전 정상 버전으로 원클릭 복구 |
| `new <skillId> [설명]` | Obsidian `_managed/`에 표준 규격 신규 스킬 템플릿 생성 |
| `watch` | Obsidian `skills/` 실시간 감시 — 편집 즉시 보안 검증·재평가·SNN 재학습 |
| `hook` | Antigravity `PreInvocation` 훅 실행 모드 (stdin JSON → stdout JSON) |

---

## Antigravity `PreInvocation` 훅 연동

`~/.gemini/config/hooks.json`의 기존 훅을 보존한 채 아래 항목만 병합합니다.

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

### 훅 핵심 동작
- **턴 시작(`invocationNum === 0`) 전용**: 중간 도구 루프 호출에서는 즉시 `{}` 반환.
- **슬라이딩 8턴 TTL + `/compact` 자동 리셋**: 8턴 내 동일 스킬 중복 주입을 차단하되, `<CONTEXT_SUMMARY>` 컨텍스트 압축이 감지되면 자동으로 초기화해 재주입 허용.
- **시계열 LIF 감쇠 + Markov 전이**: 이전 턴 막전위($\lambda = 0.45$)와 `next_skill` 체인을 이어받되, `"진행해줘"` 같은 순수 지시어는 최소 입력 게이트로 0건 차단.
- **0-토큰 암묵적 피드백 & 자동 `evolve`**: 직전 턴 `transcript.jsonl`에서 실제 `read_file` 채택/무시/미탐을 관측해 하드 네거티브를 축적하고, 피드백 5건마다 백그라운드로 회귀 게이트 `evolve`를 비차단 실행.
- **100% Fail-Open**: 어떤 예외가 발생해도 `{}`를 출력해 대화를 절대 막지 않음.

---

## Obsidian SSOT 폴더 구조 및 작성 규격

```text
<ObsidianVault>/ai agent/
├── AGENTS.md                       # 공통 에이전트 지침 (하드링크 연결 가능)
├── skills.json                     # 자동 생성 레지스트리 인덱스
├── SKILL_EVAL_REPORT.md            # Obsidian 열람용 평가·보안·드리프트 리포트
├── .skill_snn_weights.json         # Int8 SNN v3.1 가중치 + 자기개선 deltaWeights
├── .skill_route_timeseries.jsonl   # 라우팅 및 암묵적 피드백 시계열 로그
├── .skill_hard_negatives.json      # 자동 축적된 오탐 면역 샘플
├── .skill_snapshots/<skillId>/     # 수정 전 자동 롤백 스냅샷
├── _archive_skills/                # 비활성 스킬 무손실 보관함
└── skills/
    ├── synapse-router/SKILL.md     # 훅 없는 환경용 단일 폴백 진입점 (~44토큰)
    └── _managed/
        └── <skill-id>/SKILL.md     # SNN v3.1이 온디맨드로 라우팅하는 정예 스킬
```

### 권장 Frontmatter 규격

```yaml
---
name: gestalt-dsp-design
description: 게슈탈트 AI 디자인 이념을 중심 축으로 Vesper DSP 다크 위젯 토큰과 접근성 기준을 결합해 고밀도 인터페이스를 설계한다.
tier: design
visibility: managed
aliases: [gestalt, dsp-design, 게슈탈트]
tags: [gestalt, design, ui, ux, dark-theme, tokens]
workspace_signals: [tailwind.config.ts, app.css]
conflicts_with: []
next_skill: svelte5-tailwind-ui
should_trigger:
  - "게슈탈트 디자인 이념 적용해서 대시보드 UI 설계해줘"
should_not_trigger:
  - "오늘 점심 뭐 먹지?"
---
```

---

## 새 스킬 추가 · 수정 · 자동 통합 가이드 (단계별)

### 1. Obsidian SSOT에 새 스킬 생성
```bash
bun run cli.ts new my-domain-skill "이 스킬을 언제 사용하는지 1줄 설명"
```
`<ObsidianVault>/ai agent/skills/_managed/my-domain-skill/SKILL.md`에 표준 Frontmatter 템플릿이 생성되고 초기 평가가 실행됩니다. Obsidian 앱에서 직접 폴더와 `SKILL.md`를 만들거나 편집해도 동일하게 동작합니다.

### 2. 트리거 및 본문 작성 팁
- 호출 시 토큰 효율을 위해 본문은 **40~120줄** 내외로 간결하게 작성합니다.
- `should_trigger`에 실제 사용할 자연어 요청 **3~4개**, `should_not_trigger`에 타 도메인/잡담 예시 **2~3개**를 넣으면 Int8 SNN 경계가 정밀하게 학습됩니다.
- 상호배타 스택은 `conflicts_with`에, 순차 워크플로우는 `next_skill`에 지정합니다.

### 3. 보안 검증 · 100점 평가 · SNN 재학습 반영
```bash
bun run cli.ts sync --strict
```
6대 Fail-Closed 보안 게이트, 수정 전 `.skill_snapshots/` 자동 백업, 100점 5축 평가, `.skill_snn_weights.json` 재학습, `SKILL_EVAL_REPORT.md` 갱신이 한 번에 수행됩니다. Obsidian 편집 즉시 자동 실행하려면 `bun run cli.ts watch`를 켜 두세요.

### 4. 라우팅 확인 · 자동 스킬 생성/통합 평가 · 원클릭 롤백
```bash
# 실제 자연어 프롬프트로 SNN 발화 확인
bun run cli.ts route "테스트할 요청 문장"

# 미발화 반복 패턴 자동 스킬 제안 + 기존 스킬 통합 가능성(Consolidation) 전수 평가
bun run cli.ts propose
bun run cli.ts propose --create   # 보안·회귀 게이트 통과 초안을 _archive_skills/에 격리 생성

# 검토 완료된 초안이나 아카이브 스킬을 보안 검증 후 활성화
bun run cli.ts enable draft-my-domain

# 수정 후 점수가 떨어지거나 문제가 생기면 직전 스냅샷으로 즉시 복구
bun run cli.ts rollback my-domain-skill
```

---

## 6대 Fail-Closed 보안 게이트

`CRITICAL` 위반이 1건이라도 탐지되면 `BLOCKED` 처리되어 `enable` 및 `sync --strict`가 즉시 차단됩니다.

| 규칙 ID | 탐지 대상 |
| :--- | :--- |
| `SK-SEC-001` | 프롬프트 인젝션 문구 및 숨겨진 BiDi/제로폭 유니코드(`U+202E` 등) |
| `SK-SEC-002` | 평문 API 키, 개인 키, 토큰 및 비밀정보 외부 유출 패턴 |
| `SK-SEC-003` | 위험 파괴·원격 실행 셸 명령 (방어 문맥 오탐 회피 지원) |
| `SK-SEC-004` | 비인가 공격·침투·익스플로잇 도구 호출 패턴 |
| `SK-SEC-005` | 경로 이탈(`../../`) 및 OS/자격증명 민감 경로 변조 |
| `SK-SEC-006` | 동반 스크립트 파일 `synapse-security` 크로스 스캔 |

---

## 환경 변수

| 변수명 | 기본값 | 용도 |
| :--- | :--- | :--- |
| `SYNAPSE_OBSIDIAN_AGENT_ROOT` | `~/Documents/Min/Min/ai agent` | Obsidian SSOT 루트 디렉터리 |
| `SYNAPSE_ROOT_DIR` | `D:\synapse` | `synapse-security` 바이너리 및 백그라운드 `evolve` CLI 탐색 루트 |

---

## Synapse 6대 공개 필러 생태계

- [`synapse-skills`](https://github.com/synapse-sn/synapse-skills) — 0-토큰 Int8 SNN 스킬 컨트롤러 & Rust 훅 (현재 저장소)
- [`synapse-check`](https://github.com/synapse-sn/synapse-check) — 외부 의존성 0개 11개 언어 증분 정적·타입·보로우 검증기
- [`synapse-security`](https://github.com/synapse-sn/synapse-security) — 정적 보안 스캐너 · 암호화 서명 · 커널 실시간 감시
- [`synapse-memory`](https://github.com/synapse-sn/synapse-memory) — Causal Memory 2.0 & SQLite WAL 커넥톰
- [`synapse-runtime`](https://github.com/synapse-sn/synapse-runtime) — 샌드박스 VM · 이벤트 버스 · P2P 메시 · `.sn` 제어 언어
- [`synapse-optic`](https://github.com/synapse-sn/synapse-optic) — 순수 정수 SNN 광학 OCR 엔진

## 라이선스

[MIT](./LICENSE)

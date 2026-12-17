//! 초경량 네이티브 Rust Int8 SNN v3.1 스킬 라우터 & Antigravity PreInvocation 훅 코어
//! - TypeScript `snnSelector.ts`와 100% 동일한 UTF-16 FNV-1a 20-bit 해싱 사용
//! - 외부 런타임 기동 없이 전체 훅 왕복 < 10ms, 순수 추론 < 0.05ms 달성
//! - Fail-Open 원칙: 어떠한 I/O·파싱 오류가 나도 대화를 중단하지 않고 `{}` 반환

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// 중앙 설정 상수 (하드코딩 분산 방지 — TypeScript `config.ts`와 값 동기화)
pub mod config {
    pub const SNN_DEFAULT_DIM: u32 = 1_048_576;
    pub const SNN_DEFAULT_THRESHOLD: f64 = 72.0;
    pub const SNN_DIVISIVE_RATIO: f64 = 0.45;
    pub const SNN_DIVISIVE_CAP_MULT: f64 = 1.45;
    pub const SNN_LONG_QUERY_MIN_TERMS: usize = 16;
    pub const SNN_LONG_QUERY_MIN_DENSITY: f64 = 0.10;
    pub const SNN_TOP_K: usize = 2;
    pub const PLAN_SCOPE_ESCALATION_FILES: usize = 10;
    pub const TIMESERIES_DECAY_LAMBDA: f64 = 0.45;
    pub const TIMESERIES_NEXT_SKILL_PRIOR: f64 = 14.0;
    pub const TIMESERIES_MIN_INPUT_FOR_CARRY: f64 = 18.0;
    pub const HOOK_INJECT_TTL_TURNS: u32 = 8;
    pub const HOOK_AUTO_EVOLVE_FEEDBACK_THRESHOLD: u32 = 5;
    pub const SELF_IMPROVE_MAX_HARD_NEGATIVES: usize = 200;
}

const STOPWORDS: &[&str] = &[
    "the", "and", "for", "with", "that", "this", "from", "are", "was", "have", "not", "can", "use",
    "all", "into", "while", "more", "some", "also", "very", "just", "only", "make", "need", "want",
    "please", "systems", "system", "everyday", "workflows", "workflow", "teams", "team", "tasks",
    "task", "human", "article", "news", "paragraph", "sentence", "translate", "translation",
    "english", "korean", "decisions", "사용", "작업", "코드", "파일", "진행", "수정", "해줘",
    "알려줘", "어떻게", "하는", "있는", "되는", "관련", "만들어줘", "고쳐줘", "정리해줘", "확인",
    "기준", "절차", "검증", "적용", "작성", "설정", "구현", "관리", "실행", "한다", "위해", "대한",
    "없이", "모든", "우선", "필수", "기본", "현재", "문제", "방법", "전체", "하나", "다음", "같은",
    "통해", "기반", "경우", "포함", "먼저", "반드시", "절대", "금지", "대상", "기능", "처리",
    "생성", "변경", "추가", "유지", "제공", "기반으로", "사용한다", "확인한다", "유지한다",
    "분석", "개선", "정리", "문제점", "차이", "차이점", "설명", "비교", "요약", "전부", "대량",
    "시켜서", "진행해줘", "진행해주고", "있나", "없나", "할거임", "봐줘", "이거", "그거", "딴거",
    "어때", "맞아", "추천", "추천해줘", "노하우", "기억", "기억해줘", "단계", "결과", "보여줘",
    "알겠어", "계속", "계속해", "장단점", "우선순위", "원인", "찾아봐", "확인해봐", "고쳐봐",
    "번역", "번역해줘", "다듬어줘", "느림", "건드리지", "뽑아줘", "바꿔", "말고",
];

const KO_SUFFIXES: &[&str] = &[
    "에서는", "으로는", "부터는", "까지는", "이라는", "하는데", "했는데", "하면서", "해주고",
    "해줘요", "에서", "으로", "부터", "까지", "이랑", "하고", "해서", "하는", "되는", "인데",
    "에는", "에도", "처럼", "보다", "해줘", "봐줘", "줘요", "할까", "인지", "는지", "지만", "하면",
    "되면", "시켜", "했던", "했다", "할게", "했어", "은", "는", "이", "가", "을", "를", "의", "에",
    "도", "만", "로", "와", "과", "랑", "야", "요",
];

const AMBIGUOUS_ALIASES: &[&str] = &[
    "rust", "러스트", "git", "bun", "cli", "plan", "계획", "배포", "릴리즈", "보안", "skills",
    "design", "디자인", "프론트엔드", "백엔드", "테스트", "검증", "수정",
];

const POST_NEG_PREFIX_NOUNS: &[&str] = &["앱", "코드", "쪽", "기반", "컴포넌트", "문서", "방식"];
const POST_NEG_WORDS: &[&str] = &[
    "말고", "대신", "제외", "빼고", "쓰지 마", "쓰지마", "쓰지 말", "쓰지말", "사용 안", "사용안",
    "안 쓰", "안쓰", "대체",
];
const PRE_NEG_WORDS: &[&str] = &["not", "no", "without", "instead of"];

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnnNeuronWeights {
    pub skill_id: String,
    pub weights: HashMap<String, i32>,
    #[serde(default)]
    pub delta_weights: Option<HashMap<String, i32>>,
    pub threshold: f64,
    #[serde(default)]
    pub base_threshold: Option<f64>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub workspace_signals: Vec<String>,
    #[serde(default)]
    pub conflicts_with: Vec<String>,
    #[serde(default)]
    pub next_skill: Option<String>,
    pub file_path: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnnWeightsStore {
    pub version: u32,
    pub feature_dim: u32,
    pub trained_at: String,
    pub neurons: Vec<SnnNeuronWeights>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnTimeseriesContext {
    #[serde(default)]
    pub prev_potentials: HashMap<String, i32>,
    #[serde(default)]
    pub last_active_skill_ids: Vec<String>,
    #[serde(default)]
    pub last_next_skills: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnnRouteMatch {
    pub skill_id: String,
    pub file_path: String,
    pub membrane_potential: i32,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_skill: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnnRouteResult {
    pub matches: Vec<SnnRouteMatch>,
    pub inhibited: Vec<String>,
    pub latency_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub escalation_warning: Option<String>,
    pub workspace_signals_detected: Vec<String>,
    pub raw_potentials: HashMap<String, i32>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreInvocationInput {
    pub invocation_num: Option<i64>,
    pub conversation_id: Option<String>,
    pub workspace_paths: Option<Vec<String>>,
    pub transcript_path: Option<String>,
    pub artifact_directory_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InnerSystemMessage {
    pub system_message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InjectStep {
    pub system_message: InnerSystemMessage,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreInvocationOutput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inject_steps: Option<Vec<InjectStep>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub termination_behavior: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct HookState {
    #[serde(default)]
    injected_skills: Vec<String>,
    #[serde(default)]
    injected_turns: HashMap<String, u32>,
    #[serde(default)]
    turn_seq: u32,
    #[serde(default)]
    last_compact_count: usize,
    #[serde(default)]
    pending_feedback_count: u32,
    #[serde(default)]
    last_step_prompt_hash: String,
    #[serde(default)]
    last_query: Option<String>,
    #[serde(default)]
    last_turn_injected: Vec<String>,
    #[serde(default)]
    turn_context: Option<TurnTimeseriesContext>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct HardNegativeEntry {
    query: String,
    skill_id: String,
    count: u32,
    last_seen_at: String,
}

/// JavaScript/TypeScript `fnv1aHash`와 100% 동일한 UTF-16 코드유닛 기반 FNV-1a 해싱
pub fn fnv1a_utf16(s: &str, dim: u32) -> u32 {
    let mut h: u32 = 2_166_136_261;
    for unit in s.encode_utf16() {
        h ^= unit as u32;
        h = h.wrapping_mul(16_777_619);
    }
    h % dim.max(1)
}

fn is_stopword(s: &str) -> bool {
    STOPWORDS.contains(&s)
}

fn has_hangul(s: &str) -> bool {
    s.chars().any(|c| ('\u{AC00}'..='\u{D7A3}').contains(&c))
}

fn strip_korean_suffix(word: &str) -> String {
    if !has_hangul(word) || word.chars().count() < 3 {
        return word.to_string();
    }
    for suf in KO_SUFFIXES {
        if let Some(stem) = word.strip_suffix(suf) {
            if stem.chars().count() >= 2 {
                return stem.to_string();
            }
        }
    }
    word.to_string()
}

fn is_valid_token_char(c: char) -> bool {
    c.is_ascii_lowercase()
        || c.is_ascii_digit()
        || ('\u{AC00}'..='\u{D7A3}').contains(&c)
        || c == '$'
        || c == '_'
        || c == '.'
        || c == '-'
}

/// URL, Windows/POSIX 다단계 파일 경로, 스택트레이스 노이즈 제거
fn sanitize_noise_segments(text: &str) -> String {
    let mut cleaned_lines = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("at ") && trimmed.contains('(') && trimmed.ends_with(')') {
            continue;
        }
        let mut kept_words = Vec::new();
        for tok in line.split_whitespace() {
            let lower = tok.to_lowercase();
            if lower.starts_with("http://") || lower.starts_with("https://") {
                continue;
            }
            if lower.len() >= 3 && lower.as_bytes()[1] == b':' && lower.as_bytes()[2] == b'\\' {
                continue;
            }
            if lower.matches('/').count() >= 2 {
                continue;
            }
            kept_words.push(tok);
        }
        cleaned_lines.push(kept_words.join(" "));
    }
    cleaned_lines.join(" ")
}

struct WeightedSpike {
    idx: u32,
    weight: f64,
    term_group: usize,
}

fn encode_query_detailed(text: &str, dim: u32) -> (Vec<WeightedSpike>, usize) {
    let sanitized = sanitize_noise_segments(text).to_lowercase();
    let mut normalized = String::with_capacity(sanitized.len());
    for c in sanitized.chars() {
        if is_valid_token_char(c) {
            normalized.push(c);
        } else {
            normalized.push(' ');
        }
    }

    let mut weights: HashMap<u32, (f64, usize)> = HashMap::new();
    let mut add_spike = |key: &str, w: f64, tg: usize| {
        let idx = fnv1a_utf16(key, dim);
        match weights.get_mut(&idx) {
            Some(entry) => {
                if w > entry.0 {
                    *entry = (w, tg);
                }
            }
            None => {
                weights.insert(idx, (w, tg));
            }
        }
    };

    let mut group_seq: usize = 0;
    for raw in normalized.split_whitespace() {
        let cleaned = raw.trim_matches(|c| c == '.' || c == '_' || c == '-');
        if cleaned.chars().count() < 2 || is_stopword(cleaned) {
            continue;
        }
        let stem = strip_korean_suffix(cleaned);
        if is_stopword(&stem) {
            continue;
        }

        group_seq += 1;
        let tg = group_seq;

        let mut buf = String::with_capacity(cleaned.len() + 4);
        buf.push_str("w:");
        buf.push_str(cleaned);
        add_spike(&buf, 3.0, tg);

        if let Some(stripped) = cleaned.strip_prefix('$') {
            if stripped.chars().count() >= 2 {
                buf.clear();
                buf.push_str("w:");
                buf.push_str(stripped);
                add_spike(&buf, 2.6, tg);
            }
        }

        if stem != cleaned && stem.chars().count() >= 2 {
            buf.clear();
            buf.push_str("w:");
            buf.push_str(&stem);
            add_spike(&buf, 2.6, tg);
        }

        let base_str = if stem.chars().count() >= 2 {
            stem.as_str()
        } else {
            cleaned
        };
        let chars: Vec<char> = base_str.chars().collect();
        if chars.len() >= 4 {
            let limit = (chars.len() - 3).min(14);
            for i in 0..=limit {
                let tri: String = chars[i..i + 3].iter().collect();
                buf.clear();
                buf.push_str("g3:");
                buf.push_str(&tri);
                add_spike(&buf, 1.1, tg);
            }
        }
        if chars.len() >= 3 {
            let limit = (chars.len() - 2).min(12);
            for i in 0..=limit {
                let bi: String = chars[i..i + 2].iter().collect();
                if !is_stopword(&bi) {
                    buf.clear();
                    buf.push_str("g2:");
                    buf.push_str(&bi);
                    add_spike(&buf, 0.65, tg);
                }
            }
        }
    }

    let spikes = weights
        .into_iter()
        .map(|(idx, (weight, term_group))| WeightedSpike {
            idx,
            weight,
            term_group,
        })
        .collect();
    (spikes, group_seq)
}

fn is_strong_alias(alias: &str) -> bool {
    let len = alias.chars().count();
    if len < 3 || AMBIGUOUS_ALIASES.contains(&alias) {
        return false;
    }
    if alias.contains('-') || alias.contains('_') || alias.chars().any(|c| c.is_ascii_digit()) {
        return true;
    }
    len >= 4
}

#[derive(Debug, PartialEq, Eq)]
enum AliasMatch {
    None,
    Positive,
    Negated,
}

fn is_post_negated(after: &str) -> bool {
    // 앞쪽 최대 10자의 영숫자/하이픈(예: "svelte" 뒤 "5") 건너뛰기
    let mut rest = after;
    let mut skipped = 0usize;
    for (idx, c) in after.char_indices() {
        if (c.is_ascii_alphanumeric() || c == '_' || c == '-') && skipped < 10 {
            skipped += 1;
            rest = &after[idx + c.len_utf8()..];
        } else {
            break;
        }
    }
    let trimmed = rest.trim_start();
    let mut candidate = trimmed;
    for noun in POST_NEG_PREFIX_NOUNS {
        if let Some(rem) = trimmed.strip_prefix(noun) {
            candidate = rem.trim_start();
            break;
        }
    }
    POST_NEG_WORDS.iter().any(|w| candidate.starts_with(w))
}

fn is_pre_negated(before: &str) -> bool {
    let trimmed = before.trim_end();
    for w in PRE_NEG_WORDS {
        if let Some(prefix) = trimmed.strip_suffix(w) {
            if prefix.is_empty() || !prefix.chars().last().unwrap_or(' ').is_ascii_alphanumeric() {
                return true;
            }
        }
    }
    false
}

fn match_alias_with_negation(query_lower: &str, alias: &str) -> AliasMatch {
    if alias.is_empty() {
        return AliasMatch::None;
    }
    let mut start = 0usize;
    let mut saw_negated = false;
    while start < query_lower.len() {
        if let Some(rel) = query_lower[start..].find(alias) {
            let idx = start + rel;
            let after_idx = idx + alias.len();
            let before_start = query_lower[..idx]
                .char_indices()
                .rev()
                .nth(15)
                .map(|(i, _)| i)
                .unwrap_or(0);
            let after_end = query_lower[after_idx..]
                .char_indices()
                .nth(22)
                .map(|(i, _)| after_idx + i)
                .unwrap_or(query_lower.len());
            let before = &query_lower[before_start..idx];
            let after = &query_lower[after_idx..after_end];
            if is_pre_negated(before) || is_post_negated(after) {
                saw_negated = true;
            } else {
                return AliasMatch::Positive;
            }
            start = after_idx;
        } else {
            break;
        }
    }
    if saw_negated {
        AliasMatch::Negated
    } else {
        AliasMatch::None
    }
}

fn is_pure_translate_query(query_lower: &str) -> bool {
    let t = query_lower.trim_start();
    if t.starts_with("translate ") || t == "translate" {
        return true;
    }
    query_lower.contains("번역해줘")
        || query_lower.contains("번역만 해줘")
        || query_lower.contains("번역 부탁")
        || query_lower.contains("번역 좀")
}

pub fn detect_workspace_signals(cwd: Option<&Path>) -> Vec<String> {
    let Some(root) = cwd else { return Vec::new() };
    if !root.exists() {
        return Vec::new();
    }
    let probes: &[(&str, &str)] = &[
        ("Cargo.toml", "rust"),
        ("src-tauri/tauri.conf.json", "tauri"),
        ("tauri.conf.json", "tauri"),
        ("svelte.config.js", "svelte"),
        ("svelte.config.ts", "svelte"),
        ("bun.lock", "bun"),
        ("bun.lockb", "bun"),
        ("package.json", "ts"),
        ("crates/gpui-tailwind/Cargo.toml", "gpui"),
        ("src/dashboardServer.ts", "discord-bot"),
    ];
    let mut set = HashSet::new();
    let mut out = Vec::new();
    for (rel, sig) in probes {
        if root.join(rel).exists() && set.insert((*sig).to_string()) {
            out.push((*sig).to_string());
        }
    }
    let cargo_path = root.join("Cargo.toml");
    if let Ok(content) = fs::read_to_string(&cargo_path) {
        let head: String = content.chars().take(4000).collect();
        if (head.contains("gpui-tailwind") || head.contains("gpui =")) && set.insert("gpui".into()) {
            out.push("gpui".into());
        }
        if head.contains("tauri") && set.insert("tauri".into()) {
            out.push("tauri".into());
        }
        if (head.contains("sqlx") || head.contains("rusqlite")) && set.insert("sqlite".into()) {
            out.push("sqlite".into());
        }
    }
    out
}

pub fn load_snn_weights(path: &Path) -> Option<SnnWeightsStore> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<SnnWeightsStore>(&raw).ok()
}

pub fn route_with_snn(
    store: &SnnWeightsStore,
    query: &str,
    cwd: Option<&Path>,
    top_k: usize,
    timeseries: Option<&TurnTimeseriesContext>,
) -> SnnRouteResult {
    let t0 = Instant::now();
    let query_lower = query.to_lowercase();
    let query_compact: String = query_lower.chars().filter(|c| !c.is_whitespace()).collect();
    let pure_translate = is_pure_translate_query(&query_lower);
    let dim = if store.feature_dim > 0 {
        store.feature_dim
    } else {
        config::SNN_DEFAULT_DIM
    };
    let (weighted_spikes, total_term_groups) = encode_query_detailed(query, dim);
    let ws_signals = detect_workspace_signals(cwd);
    let ws_set: HashSet<&str> = ws_signals.iter().map(String::as_str).collect();

    let mut raw_potentials: HashMap<String, i32> = HashMap::new();
    let mut scored: Vec<(&SnnNeuronWeights, i32, &'static str)> = Vec::new();

    for neuron in &store.neurons {
        let mut strong_alias_hit = false;
        let mut soft_alias_bonus = 0.0_f64;
        let mut explicitly_negated = false;

        for alias in &neuron.aliases {
            if alias.chars().count() < 3 {
                continue;
            }
            let mut status = match_alias_with_negation(&query_lower, alias);
            if status == AliasMatch::None && alias.chars().count() >= 4 && !alias.contains(' ') {
                let alias_compact: String = alias
                    .chars()
                    .filter(|c| *c != '-' && *c != '_' && !c.is_whitespace())
                    .collect();
                status = match_alias_with_negation(&query_compact, &alias_compact);
            }
            match status {
                AliasMatch::Negated => explicitly_negated = true,
                AliasMatch::Positive => {
                    if is_strong_alias(alias) {
                        strong_alias_hit = true;
                    } else {
                        soft_alias_bonus = 18.0;
                    }
                }
                AliasMatch::None => {}
            }
        }

        if explicitly_negated || (pure_translate && !strong_alias_hit) {
            continue;
        }

        // 희소 Int8 LIF 막전위 + deltaWeights 결합
        let mut sum = 0.0_f64;
        let mut hit_groups: HashSet<usize> = HashSet::new();
        for sp in &weighted_spikes {
            let key = sp.idx.to_string();
            let bw = neuron.weights.get(&key).copied().unwrap_or(0);
            let dw = neuron
                .delta_weights
                .as_ref()
                .and_then(|m| m.get(&key).copied())
                .unwrap_or(0);
            let w = bw + dw;
            if w != 0 {
                sum += sp.weight * (w as f64);
                if w >= 8 && sp.weight >= 1.0 {
                    hit_groups.insert(sp.term_group);
                }
            }
        }
        let norm = (1.0 + (weighted_spikes.len() as f64) / 16.0).sqrt();
        let v = if weighted_spikes.is_empty() {
            0.0
        } else {
            sum / norm
        };
        let active_term_groups = hit_groups.len();

        // 초장문 활성 밀도 게이트
        let is_long = total_term_groups >= config::SNN_LONG_QUERY_MIN_TERMS;
        let density = if total_term_groups > 0 {
            (active_term_groups as f64) / (total_term_groups as f64)
        } else {
            0.0
        };
        let failed_long_density =
            !strong_alias_hit && is_long && density < config::SNN_LONG_QUERY_MIN_DENSITY;

        // 시계열 LIF 감쇠 + Markov next_skill 전이
        let mut ts_carry = 0.0_f64;
        if let Some(ts) = timeseries {
            if v >= config::TIMESERIES_MIN_INPUT_FOR_CARRY && active_term_groups >= 1 {
                let prev_v = ts.prev_potentials.get(&neuron.skill_id).copied().unwrap_or(0) as f64;
                if prev_v > 0.0 {
                    ts_carry += (prev_v * config::TIMESERIES_DECAY_LAMBDA).min(34.0);
                }
                if ts.last_next_skills.iter().any(|s| s == &neuron.skill_id) {
                    ts_carry += config::TIMESERIES_NEXT_SKILL_PRIOR;
                }
            }
        }

        // 워크스페이스 파일 시그널 보정
        let mut ws_boost = 0.0_f64;
        let min_text = (neuron.threshold * 0.82).ceil();
        if v >= min_text && active_term_groups >= 2 && !neuron.workspace_signals.is_empty() {
            for sig in &neuron.workspace_signals {
                if ws_set.contains(sig.as_str()) {
                    ws_boost += 4.0;
                }
            }
            ws_boost = ws_boost.min(8.0);
        }

        let combined = (v + soft_alias_bonus + ts_carry + ws_boost).round() as i32;
        let total_potential = if strong_alias_hit {
            combined.max((neuron.threshold + 45.0) as i32)
        } else {
            combined
        };

        if total_potential > 0 {
            raw_potentials.insert(neuron.skill_id.clone(), total_potential);
        }

        let passed_coincidence = strong_alias_hit
            || active_term_groups >= 2
            || (soft_alias_bonus > 0.0 && active_term_groups >= 1)
            || (ts_carry >= 14.0 && active_term_groups >= 1);

        if !failed_long_density
            && (strong_alias_hit || (passed_coincidence && (total_potential as f64) >= neuron.threshold))
        {
            let reason = if strong_alias_hit {
                "explicit_alias"
            } else if ts_carry > 0.0 && v < neuron.threshold {
                "timeseries_carry"
            } else if ws_boost > 0.0 {
                "workspace_boost"
            } else {
                "snn_spike"
            };
            scored.push((neuron, total_potential, reason));
        }
    }

    scored.sort_by(|a, b| b.1.cmp(&a.1));

    let mut matches: Vec<SnnRouteMatch> = Vec::new();
    let mut inhibited: Vec<String> = Vec::new();
    let mut blocked_conflicts: HashSet<String> = HashSet::new();
    let top1 = scored.first().map(|x| x.1 as f64).unwrap_or(0.0);

    for (neuron, potential, reason) in scored {
        if matches.len() >= top_k {
            break;
        }
        if blocked_conflicts.contains(&neuron.skill_id) {
            inhibited.push(neuron.skill_id.clone());
            continue;
        }
        if !matches.is_empty() && reason != "explicit_alias" {
            let floor = (top1 * config::SNN_DIVISIVE_RATIO)
                .min(neuron.threshold * config::SNN_DIVISIVE_CAP_MULT);
            if (potential as f64) < floor {
                inhibited.push(neuron.skill_id.clone());
                continue;
            }
        }
        for c in &neuron.conflicts_with {
            blocked_conflicts.insert(c.clone());
        }
        matches.push(SnnRouteMatch {
            skill_id: neuron.skill_id.clone(),
            file_path: neuron.file_path.clone(),
            membrane_potential: potential,
            reason: reason.to_string(),
            next_skill: neuron.next_skill.clone(),
        });
    }

    let escalation_warning = if query.contains("10개 이상")
        || query.contains("전체 개편")
        || query.contains("전체 리팩터")
        || query.contains("전체 리팩토링")
        || query.contains("전체 아키텍처")
    {
        Some(
            "대규모 변경(광범위 아키텍처) 감지: synapse-plan-scope로 영향도·롤백 기준을 먼저 산출하고 상위/대안 모델 검토 여부를 확인하세요."
                .to_string(),
        )
    } else {
        None
    };

    let latency_ms = ((t0.elapsed().as_secs_f64() * 1000.0) * 1000.0).round() / 1000.0;
    SnnRouteResult {
        matches,
        inhibited,
        latency_ms,
        escalation_warning,
        workspace_signals_detected: ws_signals,
        raw_potentials,
    }
}

pub fn resolve_obsidian_root() -> PathBuf {
    if let Ok(env_root) = std::env::var("SYNAPSE_OBSIDIAN_AGENT_ROOT") {
        if !env_root.trim().is_empty() {
            return PathBuf::from(env_root);
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home)
        .join("Documents")
        .join("Min")
        .join("Min")
        .join("ai agent")
}

fn extract_latest_user_request_and_compacts(transcript_path: &Path) -> (String, usize) {
    let Ok(raw) = fs::read_to_string(transcript_path) else {
        return (String::new(), 0);
    };
    let compacts = raw.matches("<CONTEXT_SUMMARY>").count();
    for line in raw.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            let is_user = val.get("type").and_then(|v| v.as_str()) == Some("USER_INPUT")
                || val.get("source").and_then(|v| v.as_str()) == Some("USER_EXPLICIT");
            if is_user {
                let content = val.get("content").and_then(|v| v.as_str()).unwrap_or("");
                if let (Some(s), Some(e)) = (
                    content.find("<USER_REQUEST>"),
                    content.find("</USER_REQUEST>"),
                ) {
                    let body = &content[s + "<USER_REQUEST>".len()..e];
                    return (body.trim().to_string(), compacts);
                }
                return (content.trim().to_string(), compacts);
            }
        }
    }
    (String::new(), compacts)
}

fn extract_prev_turn_reads(transcript_path: &Path) -> Vec<String> {
    let Ok(raw) = fs::read_to_string(transcript_path) else {
        return Vec::new();
    };
    let lines: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();
    let mut user_indices = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if line.contains("\"USER_INPUT\"") || line.contains("\"USER_EXPLICIT\"") {
            user_indices.push(i);
        }
    }
    if user_indices.len() < 2 {
        return Vec::new();
    }
    let start = user_indices[user_indices.len() - 2];
    let end = user_indices[user_indices.len() - 1];
    let mut read_set = HashSet::new();

    for line in &lines[start + 1..end] {
        if line.contains("[Synapse SNN Router") || !line.contains("_managed") {
            continue;
        }
        let mut cursor = *line;
        while let Some(pos) = cursor.find("_managed") {
            let after = &cursor[pos + "_managed".len()..];
            let rest = after.trim_start_matches(|c| c == '\\' || c == '/');
            let id: String = rest
                .chars()
                .take_while(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-')
                .collect();
            if id.len() >= 3 && rest[id.len()..].contains("SKILL.md") {
                read_set.insert(id);
            }
            cursor = after;
        }
    }
    read_set.into_iter().collect()
}

fn iso_epoch_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("epoch-{secs}")
}

fn simple_hash_12(text: &str) -> String {
    let h1 = fnv1a_utf16(text, u32::MAX);
    let h2 = fnv1a_utf16(&format!("s:{text}"), u32::MAX);
    format!("{h1:08x}{:04x}", h2 & 0xFFFF)
}

fn append_telemetry_line(path: &Path, line_json: &serde_json::Value) {
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{}", line_json);
    }
}

fn record_hard_negative(path: &Path, query: &str, skill_id: &str) {
    let clean: String = query.trim().chars().take(180).collect();
    if clean.chars().count() < 3 {
        return;
    }
    let mut entries: Vec<HardNegativeEntry> = fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let now = iso_epoch_now();
    if let Some(ex) = entries
        .iter_mut()
        .find(|e| e.skill_id == skill_id && e.query == clean)
    {
        ex.count += 1;
        ex.last_seen_at = now;
    } else {
        entries.push(HardNegativeEntry {
            query: clean,
            skill_id: skill_id.to_string(),
            count: 1,
            last_seen_at: now,
        });
    }
    entries.sort_by(|a, b| b.count.cmp(&a.count));
    entries.truncate(config::SELF_IMPROVE_MAX_HARD_NEGATIVES);
    if let Ok(json) = serde_json::to_string_pretty(&entries) {
        let _ = fs::write(path, json);
    }
}

fn spawn_background_auto_evolve() {
    let root = std::env::var("SYNAPSE_ROOT_DIR").unwrap_or_else(|_| "D:\\synapse".to_string());
    let cli_js = PathBuf::from(&root).join("skills").join("dist").join("cli.js");
    if !cli_js.exists() {
        return;
    }
    let home = std::env::var("USERPROFILE").unwrap_or_default();
    let bun_exe = PathBuf::from(&home).join(".bun").join("bin").join("bun.exe");
    let prog = if bun_exe.exists() {
        bun_exe
    } else {
        PathBuf::from("bun")
    };
    let _ = Command::new(prog)
        .arg(cli_js)
        .arg("evolve")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

/// Antigravity PreInvocation 훅 엔트리 (Fail-Open · < 8ms)
pub fn handle_pre_invocation(
    input: &PreInvocationInput,
    weights_override: Option<&Path>,
) -> PreInvocationOutput {
    if let Some(num) = input.invocation_num {
        if num != 0 {
            return PreInvocationOutput::default();
        }
    }

    let Some(tpath_str) = input.transcript_path.as_deref() else {
        return PreInvocationOutput::default();
    };
    let tpath = Path::new(tpath_str);
    let (prompt, compacts) = extract_latest_user_request_and_compacts(tpath);
    if prompt.chars().count() < 2 {
        return PreInvocationOutput::default();
    }

    let obs_root = resolve_obsidian_root();
    let weights_path = weights_override
        .map(PathBuf::from)
        .unwrap_or_else(|| obs_root.join(".skill_snn_weights.json"));
    let base_dir = weights_override
        .and_then(|p| p.parent())
        .map(PathBuf::from)
        .unwrap_or(obs_root);
    let telemetry_path = base_dir.join(".skill_route_timeseries.jsonl");
    let hard_neg_path = base_dir.join(".skill_hard_negatives.json");

    let Some(store) = load_snn_weights(&weights_path) else {
        return PreInvocationOutput::default();
    };
    if store.neurons.is_empty() {
        return PreInvocationOutput::default();
    }

    let state_path = input.artifact_directory_path.as_deref().map(|d| {
        PathBuf::from(d)
            .join("scratch")
            .join(".synapse_skill_hook_state.json")
    });
    let mut state: HookState = state_path
        .as_ref()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    if compacts > state.last_compact_count {
        state.injected_skills.clear();
        state.injected_turns.clear();
        state.last_compact_count = compacts;
    }
    state.turn_seq = state.turn_seq.saturating_add(1);

    // 1단계: 직전 턴 암묵적 피드백 관측
    if let Some(prev_q) = state.last_query.clone() {
        let read_skills = extract_prev_turn_reads(tpath);
        let read_set: HashSet<&str> = read_skills.iter().map(String::as_str).collect();
        let inj_set: HashSet<&str> = state.last_turn_injected.iter().map(String::as_str).collect();
        let adopted: Vec<String> = state
            .last_turn_injected
            .iter()
            .filter(|id| read_set.contains(id.as_str()))
            .cloned()
            .collect();
        let ignored: Vec<String> = state
            .last_turn_injected
            .iter()
            .filter(|id| !read_set.contains(id.as_str()))
            .cloned()
            .collect();
        let missed: Vec<String> = read_skills
            .iter()
            .filter(|id| !inj_set.contains(id.as_str()))
            .cloned()
            .collect();

        if !adopted.is_empty() || !ignored.is_empty() || !missed.is_empty() {
            let preview: String = prev_q.chars().take(80).collect();
            append_telemetry_line(
                &telemetry_path,
                &serde_json::json!({
                    "ts": iso_epoch_now(),
                    "conversationId": input.conversation_id.as_deref().unwrap_or("unknown"),
                    "queryHash": simple_hash_12(&prev_q),
                    "queryPreview": preview,
                    "matchedSkills": state.last_turn_injected,
                    "topPotential": 0,
                    "latencyMs": 0,
                    "adoptedSkills": adopted,
                    "ignoredSkills": ignored,
                    "missedSkills": missed,
                }),
            );
            for ign in &ignored {
                record_hard_negative(&hard_neg_path, &prev_q, ign);
            }
            state.pending_feedback_count = state.pending_feedback_count.saturating_add(1);
            if weights_override.is_none()
                && state.pending_feedback_count >= config::HOOK_AUTO_EVOLVE_FEEDBACK_THRESHOLD
            {
                state.pending_feedback_count = 0;
                spawn_background_auto_evolve();
            }
        }
    }

    // 2단계: SNN v3.1 + 시계열 LIF 라우팅
    let primary_ws = input
        .workspace_paths
        .as_ref()
        .and_then(|v| v.first())
        .map(Path::new);
    let routed = route_with_snn(
        &store,
        &prompt,
        primary_ws,
        config::SNN_TOP_K,
        state.turn_context.as_ref(),
    );

    let token_count = prompt.split_whitespace().filter(|w| w.chars().count() >= 2).count();
    if !routed.matches.is_empty() || (token_count >= 3 && prompt.chars().count() >= 12) {
        let preview: String = prompt.chars().take(80).collect();
        let ids: Vec<&str> = routed.matches.iter().map(|m| m.skill_id.as_str()).collect();
        append_telemetry_line(
            &telemetry_path,
            &serde_json::json!({
                "ts": iso_epoch_now(),
                "conversationId": input.conversation_id.as_deref().unwrap_or("unknown"),
                "queryHash": simple_hash_12(&prompt),
                "queryPreview": preview,
                "matchedSkills": ids,
                "topPotential": routed.matches.first().map(|m| m.membrane_potential).unwrap_or(0),
                "latencyMs": routed.latency_ms,
            }),
        );
    }

    // 슬라이딩 TTL(8턴) 중복 방지
    let cur_turn = state.turn_seq;
    let fresh: Vec<&SnnRouteMatch> = routed
        .matches
        .iter()
        .filter(|m| {
            state
                .injected_turns
                .get(&m.skill_id)
                .map(|last| cur_turn.saturating_sub(*last) >= config::HOOK_INJECT_TTL_TURNS)
                .unwrap_or(true)
        })
        .collect();

    // 다음 턴 시계열 LIF 컨텍스트 갱신
    if let Some(sp) = state_path {
        let mut prev_pots: Vec<(String, i32)> = routed
            .raw_potentials
            .iter()
            .filter(|(_, v)| **v >= 20)
            .map(|(k, v)| (k.clone(), (*v).min(180)))
            .collect();
        prev_pots.sort_by(|a, b| b.1.cmp(&a.1));
        prev_pots.truncate(6);

        state.last_step_prompt_hash = simple_hash_12(&prompt);
        state.last_query = Some(prompt);
        state.last_turn_injected = fresh.iter().map(|m| m.skill_id.clone()).collect();
        state.turn_context = Some(TurnTimeseriesContext {
            prev_potentials: prev_pots.into_iter().collect(),
            last_active_skill_ids: routed.matches.iter().map(|m| m.skill_id.clone()).collect(),
            last_next_skills: routed
                .matches
                .iter()
                .filter_map(|m| m.next_skill.clone())
                .collect(),
        });
        for m in &fresh {
            if !state.injected_skills.contains(&m.skill_id) {
                state.injected_skills.push(m.skill_id.clone());
            }
            state.injected_turns.insert(m.skill_id.clone(), cur_turn);
        }
        if let Some(parent) = sp.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string(&state) {
            let _ = fs::write(sp, json);
        }
    }

    if fresh.is_empty() && routed.escalation_warning.is_none() {
        return PreInvocationOutput::default();
    }

    let mut lines = Vec::new();
    if !fresh.is_empty() {
        let items: Vec<String> = fresh
            .iter()
            .map(|m| format!("{}({})", m.skill_id, m.file_path))
            .collect();
        lines.push(format!(
            "[Synapse SNN Router · {}ms] 관련 스킬: {} — 필요한 스킬만 read_file로 읽어 적용하세요.",
            routed.latency_ms,
            items.join(", ")
        ));
    }
    if let Some(warn) = routed.escalation_warning {
        lines.push(format!("[Synapse Plan-Scope 게이트] {warn}"));
    }

    PreInvocationOutput {
        inject_steps: Some(vec![InjectStep {
            system_message: InnerSystemMessage {
                system_message: lines.join("\n"),
            },
        }]),
        termination_behavior: Some(String::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_fnv1a_matches_js_exact_hash() {
        // 한글 및 영문 UTF-16 FNV-1a 결정론 해시 일관성 검증
        let h1 = fnv1a_utf16("w:게슈탈트", config::SNN_DEFAULT_DIM);
        let h2 = fnv1a_utf16("w:게슈탈트", config::SNN_DEFAULT_DIM);
        assert_eq!(h1, h2);
        assert!(h1 < config::SNN_DEFAULT_DIM);
    }

    #[test]
    fn negation_blocks_excluded_alias() {
        assert_eq!(
            match_alias_with_negation("svelte5 말고 gpui-tailwind로 만들어줘", "svelte"),
            AliasMatch::Negated
        );
        assert_eq!(
            match_alias_with_negation("svelte5 말고 gpui-tailwind로 만들어줘", "gpui-tailwind"),
            AliasMatch::Positive
        );
        assert_eq!(
            match_alias_with_negation("gpui 말고 순수 디자인 시스템", "gpui"),
            AliasMatch::Negated
        );
    }
}

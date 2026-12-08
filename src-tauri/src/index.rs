//! Cross-file knowledge index: full-text search over every library plus the
//! outlink graph that backlinks are read from.
//!
//! No SQLite on purpose.  A single JSON file holding a token -> document
//! postings map answers a query in milliseconds for a few thousand notes, and
//! adding `rusqlite` would drag a C build into a crate that currently has no
//! other native dependency.  If a library ever passes ~20k documents the storage
//! layer can change without touching the command contract below.
//!
//! Chinese text is indexed as bigrams rather than words.  A segmenter (jieba and
//! friends) carries a dictionary larger than this whole application, and bigrams
//! are exact: every 2-character query is a real substring of the body, so
//! ranking only has to deal with false *candidates*, never false semantics.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::scan;

const SCHEMA: u32 = 1;
const MAX_DOCS: usize = 20_000;
/// Only the head of a document is indexed.  The tail of a 2 MB file does not
/// help anyone find it, but reading it would make every rebuild linear in total
/// bytes rather than in document count.
const BODY_CAP: usize = 256 * 1024;
/// Caps for the snippet handed to the list.
const SNIPPET_CHARS: usize = 180;
/// How many candidates may be verified against their file contents.  Metadata
/// ranking decides which ones get the privilege, so the IO stays bounded no
/// matter how common the query is.  120 files measured ~40 ms on Windows, where
/// each `fs::read` carries antivirus overhead; raising this is the single
/// biggest lever on latency, so it stays deliberately small.
const VERIFY_BUDGET: usize = 120;

#[derive(Clone, Serialize, Deserialize)]
pub struct DocMeta {
  pub path: String,
  /// Forward-slash path relative to the library root, used for display and for
  /// resolving `[text](other.md)` links.
  pub rel: String,
  pub title: String,
  pub size: u64,
  pub mtime: u64,
  /// Outgoing links, stored as `path:<absolute>` for markdown links and
  /// `title:<name>` for `[[wiki]]` links.  Backlinks scan this list.
  pub links: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct LibraryIndex {
  pub schema: u32,
  pub root: String,
  pub built_at: u64,
  pub docs: Vec<DocMeta>,
  pub postings: HashMap<String, Vec<u32>>,
}

/// Stable per-library id derived from the root path, so the index file name does
/// not depend on registration order.
pub fn library_id(root: &str) -> String {
  let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
  for byte in root.trim().to_lowercase().as_bytes() {
    hash ^= *byte as u64;
    hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
  }
  format!("{hash:016x}")
}

fn is_cjk(value: char) -> bool {
  matches!(
    value as u32,
    0x3400..=0x4DBF        // extension A
    | 0x4E00..=0x9FFF      // unified
    | 0xF900..=0xFAFF      // compatibility
    | 0x3040..=0x30FF      // kana, indexed the same way
  )
}

fn push_cjk(chars: &[char], out: &mut Vec<String>) {
  match chars.len() {
    0 => {}
    // A single character still has to be findable, otherwise a one-character
    // heading ("税") would be invisible to every query.
    1 => out.push(chars[0].to_string()),
    _ => {
      for pair in chars.windows(2) {
        out.push(pair.iter().collect());
      }
    }
  }
}

/// Splits text into index terms: bigrams for CJK runs, lowercased words for
/// everything else.
pub fn tokens(text: &str) -> Vec<String> {
  let mut out: Vec<String> = Vec::new();
  let mut cjk: Vec<char> = Vec::new();
  let mut word = String::new();
  fn flush_word(word: &mut String, out: &mut Vec<String>) {
    if word.chars().count() >= 2 {
      out.push(word.to_lowercase());
    }
    word.clear();
  }
  for value in text.chars() {
    if is_cjk(value) {
      flush_word(&mut word, &mut out);
      cjk.push(value);
    } else if value.is_alphanumeric() {
      if !cjk.is_empty() {
        push_cjk(&cjk, &mut out);
        cjk.clear();
      }
      word.push(value);
    } else {
      if !cjk.is_empty() {
        push_cjk(&cjk, &mut out);
        cjk.clear();
      }
      flush_word(&mut word, &mut out);
    }
  }
  if !cjk.is_empty() {
    push_cjk(&cjk, &mut out);
  }
  flush_word(&mut word, &mut out);
  out
}

/// First ATX heading becomes the title; falling back to the file name keeps
/// untitled notes searchable by the name the user gave them.
fn extract_title(text: &str, rel: &str) -> String {
  for line in text.lines().take(200) {
    let trimmed = line.trim_start();
    if let Some(rest) = trimmed.strip_prefix('#') {
      let rest = rest.trim_start_matches('#').trim();
      if !rest.is_empty() {
        return rest.to_string();
      }
    }
  }
  rel
    .rsplit('/')
    .next()
    .map(|name| {
      name
        .trim_end_matches(".markdown")
        .trim_end_matches(".md")
        .to_string()
    })
    .unwrap_or_else(|| rel.to_string())
}

/// Collects `[text](target.md)` and `[[wiki]]` links.  Code fences are not
/// skipped: a documentation note that *shows* a link is exactly the kind of
/// false positive that costs nothing here (backlinks are advisory).
fn extract_links(text: &str) -> Vec<String> {
  let mut links = Vec::new();
  let bytes = text.as_bytes();
  let mut cursor = 0usize;
  while cursor < bytes.len() {
    if bytes[cursor] == b'[' {
      if bytes.get(cursor + 1) == Some(&b'[') {
        if let Some(end) = text[cursor + 2..].find("]]") {
          let target = text[cursor + 2..cursor + 2 + end].trim();
          if !target.is_empty() {
            links.push(format!("title:{target}"));
          }
          cursor = cursor + 2 + end + 2;
          continue;
        }
      } else if let Some(open) = text[cursor..].find("](") {
        let start = cursor + open + 2;
        if let Some(close) = text[start..].find(')') {
          let target = text[start..start + close].trim();
          let target = target.split_whitespace().next().unwrap_or("");
          if !target.is_empty() && !target.contains("://") && !target.starts_with('#') {
            links.push(format!("path:{target}"));
          }
          cursor = start + close + 1;
          continue;
        }
      }
    }
    cursor += 1;
  }
  links.sort();
  links.dedup();
  links
}

fn percent_decode(value: &str) -> String {
  let bytes = value.as_bytes();
  let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
  let mut index = 0usize;
  while index < bytes.len() {
    if bytes[index] == b'%' && index + 2 < bytes.len() {
      let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
      if let Some(value) = hex.and_then(|text| u8::from_str_radix(text, 16).ok()) {
        out.push(value);
        index += 3;
        continue;
      }
    }
    out.push(bytes[index]);
    index += 1;
  }
  String::from_utf8(out).unwrap_or_else(|_| value.to_string())
}

/// Lexical `.` / `..` resolution without touching the disk, so a link to a file
/// that does not exist yet still normalises to the path it will have.
fn normalize(path: &Path) -> PathBuf {
  let mut out = PathBuf::new();
  for part in path.components() {
    match part {
      std::path::Component::CurDir => {}
      std::path::Component::ParentDir => {
        out.pop();
      }
      other => out.push(other.as_os_str()),
    }
  }
  out
}

fn convert_links(root: &Path, doc: &Path, raw: &[String]) -> Vec<String> {
  let parent = doc.parent().unwrap_or(root);
  let mut out = Vec::with_capacity(raw.len());
  for link in raw {
    match link.split_once(':') {
      Some(("title", name)) => out.push(format!("title:{name}")),
      Some(("path", target)) => {
        // Links may be written relative to the document, relative to the library
        // root, or percent-encoded by some editors; normalise all three into an
        // absolute path so backlinks compare strings instead of resolving paths.
        let decoded = percent_decode(target);
        let candidate = if decoded.starts_with('/') || decoded.get(1..2) == Some(":") {
          PathBuf::from(&decoded)
        } else {
          parent.join(decoded.trim_start_matches("./"))
        };
        let normalized = normalize(&candidate);
        out.push(format!("path:{}", normalized.to_string_lossy()));
      }
      _ => {}
    }
  }
  out.sort();
  out.dedup();
  out
}

fn now_seconds() -> u64 {
  std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|value| value.as_secs())
    .unwrap_or(0)
}

fn freshness(mtime: u64) -> u32 {
  let age = now_seconds().saturating_sub(mtime);
  if age < 7 * 86_400 {
    4
  } else if age < 30 * 86_400 {
    2
  } else {
    0
  }
}

pub fn build(root: &Path) -> LibraryIndex {
  let found = scan::walk_markdown(root, MAX_DOCS);
  let mut docs: Vec<DocMeta> = Vec::with_capacity(found.len());
  let mut postings: HashMap<String, Vec<u32>> = HashMap::new();
  for entry in found {
    let Some(text) = scan::read_capped(&entry.path, BODY_CAP) else {
      continue;
    };
    let rel = scan::relative_to(root, &entry.path);
    let position = docs.len() as u32;
    let mut seen: HashSet<String> = HashSet::new();
    for token in tokens(&text) {
      if !seen.insert(token.clone()) {
        continue;
      }
      postings.entry(token).or_default().push(position);
    }
    docs.push(DocMeta {
      path: entry.path.to_string_lossy().into_owned(),
      title: extract_title(&text, &rel),
      links: convert_links(root, &entry.path, &extract_links(&text)),
      rel,
      size: entry.size,
      mtime: entry.mtime,
    });
  }
  LibraryIndex {
    schema: SCHEMA,
    root: root.to_string_lossy().into_owned(),
    built_at: now_seconds(),
    docs,
    postings,
  }
}

/// One search result, before the library id is attached.
pub struct Found {
  pub score: u32,
  pub doc: usize,
  pub snippet: String,
  pub line: usize,
}

/// Query terms must appear as written: a bigram intersection alone would match a
/// body that contains "数据" and "据库" in unrelated places.
fn body_matches(body_lower: &str, terms: &[String]) -> bool {
  terms.iter().all(|term| body_lower.contains(term.as_str()))
}

/// Cheap ranking that needs no file IO, used to decide which candidates are
/// worth opening.  Without it a common two-character query would verify the
/// first N documents in path order instead of the most likely ones.
fn prescore(meta: &DocMeta, joined: &str, terms: &[String]) -> u32 {
  let title = meta.title.to_lowercase();
  let rel = meta.rel.to_lowercase();
  let mut score = freshness(meta.mtime);
  if !joined.is_empty() && title.contains(joined) {
    score += 40;
  }
  for term in terms {
    if title.contains(term.as_str()) {
      score += 10;
    }
    if rel.contains(term.as_str()) {
      score += 3;
    }
  }
  score
}

fn locate(body_lower: &str, terms: &[String]) -> (usize, String) {
  let mut best: Option<usize> = None;
  for term in terms {
    if let Some(at) = body_lower.find(term.as_str()) {
      best = Some(best.map(|current| current.min(at)).unwrap_or(at));
    }
  }
  let Some(at) = best else {
    return (1, String::new());
  };
  let line_start = body_lower[..at].rfind('\n').map(|value| value + 1).unwrap_or(0);
  let line = body_lower[..at].matches('\n').count() + 1;
  let line_end = body_lower[at..].find('\n').map(|value| at + value).unwrap_or(body_lower.len());
  let text = body_lower.get(line_start..line_end).unwrap_or("").trim();
  let snippet: String = text.chars().take(SNIPPET_CHARS).collect();
  (line, snippet)
}

impl LibraryIndex {
  /// Returns ranked results as `(score, doc index, snippet, line)`.
  pub fn search(&self, raw: &str, limit: usize) -> Vec<Found> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
      return Vec::new();
    }
    let terms: Vec<String> = trimmed
      .split_whitespace()
      .map(|term| term.to_lowercase())
      .filter(|term| !term.is_empty() && term.chars().count() <= 64)
      .collect();
    if terms.is_empty() {
      return Vec::new();
    }
    let joined = terms.join(" ");

    // A lone CJK character has no bigram, so the index can never answer it: the
    // postings only hold two-character spans.  Scanning is the honest fallback
    // and it is what makes "税" find "税务处理".
    if terms.iter().any(|term| {
      let mut chars = term.chars();
      matches!((chars.next(), chars.next()), (Some(value), None) if is_cjk(value))
    }) {
      return self.scan_all(&terms, limit);
    }

    let mut candidates: Option<HashSet<u32>> = None;
    for term in &terms {
      let term_tokens = tokens(term);
      if term_tokens.is_empty() {
        return self.scan_all(&terms, limit);
      }
      let mut term_hits: Option<HashSet<u32>> = None;
      for token in &term_tokens {
        let Some(list) = self.postings.get(token) else {
          return Vec::new();
        };
        let set: HashSet<u32> = list.iter().copied().collect();
        term_hits = Some(match term_hits {
          None => set,
          Some(current) => current.intersection(&set).copied().collect(),
        });
      }
      let term_hits = term_hits.unwrap_or_default();
      if term_hits.is_empty() {
        return Vec::new();
      }
      candidates = Some(match candidates {
        None => term_hits,
        Some(current) => current.intersection(&term_hits).copied().collect(),
      });
    }
    let Some(candidates) = candidates else {
      return Vec::new();
    };

    let mut ranked: Vec<(u32, u32)> = candidates
      .into_iter()
      .filter_map(|doc| self.docs.get(doc as usize).map(|meta| (prescore(meta, &joined, &terms), doc)))
      .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    ranked.truncate(VERIFY_BUDGET);

    let mut results: Vec<Found> = Vec::new();
    for (meta_score, doc) in ranked {
      let Some(meta) = self.docs.get(doc as usize) else {
        continue;
      };
      let Some(body) = scan::read_capped(Path::new(&meta.path), BODY_CAP) else {
        continue;
      };
      let body_lower = body.to_lowercase();
      if !body_matches(&body_lower, &terms) {
        continue;
      }
      let mut score = meta_score;
      for term in &terms {
        score += body_lower.matches(term.as_str()).count().min(8) as u32;
      }
      let (line, snippet) = locate(&body_lower, &terms);
      results.push(Found { score, doc: doc as usize, snippet, line });
    }
    results.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.doc.cmp(&b.doc)));
    results.truncate(limit);
    results
  }

  /// Bounded linear fallback for queries the bigram index cannot answer.
  fn scan_all(&self, terms: &[String], limit: usize) -> Vec<Found> {
    let joined = terms.join(" ");
    let mut ranked: Vec<(u32, u32)> = self
      .docs
      .iter()
      .enumerate()
      .map(|(doc, meta)| (prescore(meta, &joined, terms), doc as u32))
      .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    ranked.truncate(VERIFY_BUDGET);
    let mut results: Vec<Found> = Vec::new();
    for (meta_score, doc) in ranked {
      let Some(meta) = self.docs.get(doc as usize) else {
        continue;
      };
      let Some(body) = scan::read_capped(Path::new(&meta.path), BODY_CAP) else {
        continue;
      };
      let body_lower = body.to_lowercase();
      if !body_matches(&body_lower, terms) {
        continue;
      }
      let mut score = meta_score;
      for term in terms {
        score += body_lower.matches(term.as_str()).count().min(8) as u32;
      }
      let (line, snippet) = locate(&body_lower, terms);
      results.push(Found { score, doc: doc as usize, snippet, line });
    }
    results.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.doc.cmp(&b.doc)));
    results.truncate(limit);
    results
  }

  pub fn meta(&self, doc: usize) -> Option<&DocMeta> {
    self.docs.get(doc)
  }
}

/// Documents whose outlinks point at `target`, matched by absolute path or by a
/// `[[title]]` that equals the target's title or file name.
pub fn backlinks(index: &LibraryIndex, target: &Path) -> Vec<(String, String)> {
  let normalized = normalize(target);
  let target_key = normalized.to_string_lossy().to_string();
  let stem = normalized
    .file_stem()
    .map(|value| value.to_string_lossy().to_string())
    .unwrap_or_default();
  let title = index
    .docs
    .iter()
    .find(|meta| meta.path.eq_ignore_ascii_case(&target_key))
    .map(|meta| meta.title.clone());
  let mut out: Vec<(String, String)> = Vec::new();
  for meta in &index.docs {
    if meta.path.eq_ignore_ascii_case(&target_key) {
      continue;
    }
    for link in &meta.links {
      let matched = match link.split_once(':') {
        Some(("path", value)) => normalize(Path::new(value))
          .to_string_lossy()
          .eq_ignore_ascii_case(&target_key),
        Some(("title", value)) => {
          value.eq_ignore_ascii_case(&stem)
            || title
              .as_ref()
              .map(|name| name.eq_ignore_ascii_case(value))
              .unwrap_or(false)
        }
        _ => false,
      };
      if matched {
        out.push((meta.path.clone(), meta.title.clone()));
        break;
      }
    }
  }
  out.sort_by(|a, b| a.1.to_lowercase().cmp(&b.1.to_lowercase()));
  out
}

pub fn index_path(config_dir: &Path, id: &str) -> PathBuf {
  config_dir.join("index").join(format!("{id}.json"))
}

pub fn load(config_dir: &Path, id: &str, root: &str) -> Option<LibraryIndex> {
  let text = std::fs::read_to_string(index_path(config_dir, id)).ok()?;
  let index: LibraryIndex = serde_json::from_str(&text).ok()?;
  // A moved or renamed library must not answer with another folder's results.
  if index.schema != SCHEMA || !index.root.eq_ignore_ascii_case(root) {
    return None;
  }
  Some(index)
}

pub fn store(config_dir: &Path, id: &str, index: &LibraryIndex) -> Result<(), String> {
  let path = index_path(config_dir, id);
  if let Some(parent) = path.parent() {
    std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
  }
  // Written through a temporary file: a crash mid-write would otherwise leave
  // an index that never parses, and every launch would rebuild from scratch.
  let temporary = path.with_extension("tmp");
  let text = serde_json::to_string(index).map_err(|err| err.to_string())?;
  std::fs::write(&temporary, text).map_err(|err| err.to_string())?;
  std::fs::rename(&temporary, &path).map_err(|err| err.to_string())
}

pub fn summary(library: &str, index: &LibraryIndex) -> Value {
  json!({
    "library": library,
    "root": index.root,
    "docs": index.docs.len(),
    "builtAt": index.built_at,
    "tokens": index.postings.len(),
  })
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::time::Instant;

  /// Deterministic generator: a benchmark that changes its corpus on every run
  /// tells you nothing about the run before it.
  struct Rng(u64);

  impl Rng {
    fn next(&mut self) -> u64 {
      self.0 = self
        .0
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add(1_442_695_040_888_963_407);
      self.0 >> 33
    }
    fn pick<'a>(&mut self, items: &'a [&'a str]) -> &'a str {
      items[(self.next() as usize) % items.len()]
    }
  }

  const NOUNS: &[&str] = &[
    "知识库", "索引", "倒排", "搜索", "设计", "税务", "报表", "笔记", "文档", "渲染",
    "布局", "撤销", "导出", "表格", "标题", "草稿", "会话", "路径", "窗口", "主题",
  ];
  const VERBS: &[&str] = &[
    "需要", "决定", "覆盖", "保留", "重建", "校验", "打开", "保存", "删除", "排序",
    "拆分", "合并", "缓存", "刷新", "回退", "对齐", "嵌入", "裁剪", "映射", "折叠",
  ];
  const TAIL: &[&str] = &[
    "之后再评估", "不影响现有交互", "需要实测确认", "只改前端", "由内核保证",
    "在窄窗下让位", "写进当日记录", "不要静默丢失", "按段单位比较", "保持字节一致",
  ];
  const WORDS: &[&str] = &[
    "markdown", "render", "layout", "index", "search", "table", "export", "window",
    "theme", "session", "history", "outline", "heading", "paragraph", "segment",
  ];

  fn corpus(root: &Path, count: usize) {
    let mut rng = Rng(20261206);
    std::fs::create_dir_all(root).unwrap();
    for number in 0..count {
      let mut text = format!("# {} 第 {number} 篇\n\n", rng.pick(NOUNS));
      for paragraph in 0..18 {
        let mut line = String::new();
        for _ in 0..6 {
          line.push_str(rng.pick(NOUNS));
          line.push_str(rng.pick(VERBS));
          if rng.next() % 5 == 0 {
            line.push_str(rng.pick(WORDS));
          }
          line.push_str("，");
        }
        line.push_str(rng.pick(TAIL));
        line.push_str("。\n\n");
        text.push_str(&line);
        if paragraph == 8 {
          text.push_str(&format!("[关联](doc-{}.md)\n\n", (number + 1) % count));
        }
      }
      std::fs::write(root.join(format!("doc-{number}.md")), text).unwrap();
    }
  }

  #[test]
  #[ignore = "benchmark; run with --ignored --nocapture"]
  fn bench_large_library() {
    let root = std::env::temp_dir().join("vellora-index-bench");
    if root.exists() {
      std::fs::remove_dir_all(&root).ok();
    }
    corpus(&root, 3000);
    let bytes: u64 = scan::walk_markdown(&root, MAX_DOCS)
      .iter()
      .map(|entry| entry.size)
      .sum();
    println!("corpus: {} docs, {:.1} MB", 3000, bytes as f64 / 1_048_576.0);

    let started = Instant::now();
    let built = build(&root);
    let build_ms = started.elapsed().as_millis();
    println!(
      "build: {build_ms} ms, {} docs, {} tokens, links in {} docs",
      built.docs.len(),
      built.postings.len(),
      built.docs.iter().filter(|meta| !meta.links.is_empty()).count()
    );

    let store_dir = std::env::temp_dir().join("vellora-index-bench-store");
    let started = Instant::now();
    store(&store_dir, "bench", &built).unwrap();
    let size = std::fs::metadata(index_path(&store_dir, "bench")).unwrap().len();
    println!(
      "store: {} ms, {:.1} MB json",
      started.elapsed().as_millis(),
      size as f64 / 1_048_576.0
    );

    let started = Instant::now();
    let loaded = load(&store_dir, "bench", &built.root).expect("index must load back");
    println!("load: {} ms, {} docs", started.elapsed().as_millis(), loaded.docs.len());

    for query in ["知识库", "索引 搜索", "导出", "markdown", "税", "不存在的词组组合", "撤销"] {
      let started = Instant::now();
      let hits = loaded.search(query, 30);
      println!(
        "query {query:?}: {} ms, {} hits, top={:?}",
        started.elapsed().as_millis(),
        hits.len(),
        hits.first().map(|hit| (hit.score, loaded.docs[hit.doc].rel.clone()))
      );
    }

    // Recall probe: every document mentions 知识库 in its body, so the term must
    // reach a wide candidate set without blowing the verification budget.
    let started = Instant::now();
    let wide = loaded.search("知识库", 30);
    println!(
      "wide query: {} hits in {} ms (dedupe check: {})",
      wide.len(),
      started.elapsed().as_millis(),
      wide.iter().map(|hit| hit.doc).collect::<HashSet<_>>().len() == wide.len()
    );

    let backlink_source = Path::new(&loaded.docs[0].path);
    let started = Instant::now();
    let links = backlinks(&loaded, backlink_source);
    println!("backlinks: {} ms, {} found for doc-0", started.elapsed().as_millis(), links.len());
  }

  #[test]
  fn tokens_split_cjk_into_bigrams() {
    assert_eq!(tokens("知识库"), vec!["知识", "识库"]);
    assert_eq!(tokens("税"), vec!["税"]);
    assert_eq!(tokens("Vellora 文档 2026"), vec!["vellora", "文档", "2026"]);
    // A single ASCII letter is not a term; it would match half the corpus.
    assert!(tokens("a b c").is_empty());
  }

  #[test]
  fn links_are_collected_from_both_syntaxes() {
    let links = extract_links("see [a](one.md) and [[Wiki 条目]] plus [web](https://x.dev)");
    assert_eq!(links, vec!["path:one.md".to_string(), "title:Wiki 条目".to_string()]);
  }

  #[test]
  fn backlinks_match_both_link_styles() {
    let doc = |name: &str, title: &str, links: Vec<String>| DocMeta {
      path: format!("C:\\notes\\{name}.md"),
      rel: format!("{name}.md"),
      title: title.to_string(),
      size: 0,
      mtime: 0,
      links,
    };
    let index = LibraryIndex {
      schema: SCHEMA,
      root: "C:\\notes".into(),
      built_at: 0,
      docs: vec![
        doc("a", "Alpha", vec!["path:C:\\notes\\b.md".into()]),
        doc("b", "Beta", vec![]),
        // A wiki link resolves by file stem, so it survives the target's title
        // changing but not its rename.
        doc("c", "Gamma", vec!["title:b".into()]),
      ],
      postings: HashMap::new(),
    };
    let mut titles: Vec<String> = backlinks(&index, Path::new("C:\\notes\\b.md"))
      .into_iter()
      .map(|(_, title)| title)
      .collect();
    titles.sort();
    assert_eq!(titles, vec!["Alpha".to_string(), "Gamma".to_string()]);
  }
}

//! Skill discovery and frontmatter editing.
//!
//! WorkBuddy and Claude Agent Skills share one layout: a directory holding a
//! `SKILL.md` whose head is a YAML frontmatter block.  That means one scanner
//! covers every source, and the editor only has to understand one shape.
//!
//! The frontmatter is edited by replacing *line spans*, never by re-serialising
//! a parsed map.  A YAML dumper reorders keys, drops comments and flattens `|`
//! blocks — unacceptable for files a user hand-tuned, and the reason this module
//! carries its own small scanner instead of a dependency.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::scan;

/// Enough for any reasonable skill folder sweep; a runaway root is cut off
/// rather than allowed to walk a synced drive.
const MAX_SKILLS: usize = 400;
const MAX_SKILL_BYTES: usize = 512 * 1024;
const MAX_FILES: usize = 2000;

#[derive(Clone)]
pub struct KeySpan {
  pub key: String,
  /// First line of the key, 0-based within the frontmatter block (the opening
  /// `---` is line 0).
  pub start: usize,
  /// Exclusive end: the line before the next top-level key, or the closing line.
  pub end: usize,
}

pub struct Frontmatter {
  pub present: bool,
  /// Index of the closing `---`; `lines.len()` when the block never closes.
  pub close: usize,
  pub keys: Vec<KeySpan>,
  pub fields: HashMap<String, String>,
}

impl Frontmatter {
  pub fn empty() -> Self {
    Self { present: false, close: 0, keys: Vec::new(), fields: HashMap::new() }
  }

  pub fn get(&self, key: &str) -> String {
    self.fields.get(key).cloned().unwrap_or_default()
  }
}

fn unquote(value: &str) -> String {
  let trimmed = value.trim();
  for quote in ['"', '\''] {
    if trimmed.len() >= 2 && trimmed.starts_with(quote) && trimmed.ends_with(quote) {
      return trimmed[1..trimmed.len() - 1].to_string();
    }
  }
  trimmed.to_string()
}

/// Value of one key: the inline scalar when present, otherwise the indented
/// continuation lines joined the way their marker asks for.
fn value_of(lines: &[&str], span: &KeySpan) -> String {
  let head = lines.get(span.start).copied().unwrap_or("");
  let inline = head.split_once(':').map(|(_, value)| value.trim()).unwrap_or("");
  if !inline.is_empty() && inline != "|" && inline != ">" && inline != "|-" && inline != ">-" {
    return unquote(inline);
  }
  let block = inline.starts_with('|');
  let mut parts: Vec<String> = Vec::new();
  for index in span.start + 1..span.end.min(lines.len()) {
    let line = lines[index];
    if line.trim().is_empty() {
      continue;
    }
    // List items keep their text; a block scalar keeps its lines verbatim.
    let text = if block {
      line.trim().to_string()
    } else {
      line.trim().trim_start_matches("- ").trim().to_string()
    };
    if !text.is_empty() {
      parts.push(unquote(&text));
    }
  }
  parts.join(if block { "\n" } else { "、" })
}

pub fn parse_frontmatter(lines: &[&str]) -> Frontmatter {
  let Some(first) = lines.first() else {
    return Frontmatter::empty();
  };
  if first.trim_start_matches('\u{feff}').trim_end() != "---" {
    return Frontmatter::empty();
  }
  let mut close = None;
  for (index, line) in lines.iter().enumerate().skip(1) {
    let trimmed = line.trim_end();
    if trimmed == "---" || trimmed == "..." {
      close = Some(index);
      break;
    }
  }
  let Some(close) = close else {
    return Frontmatter::empty();
  };

  let mut keys: Vec<KeySpan> = Vec::new();
  let mut current: Option<KeySpan> = None;
  for index in 1..close {
    let line = lines[index];
    if line.trim().is_empty() {
      continue;
    }
    // Indented lines belong to the key above them, whatever they look like.
    if line.starts_with(' ') || line.starts_with('\t') {
      continue;
    }
    let Some((key, _)) = line.split_once(':') else {
      continue;
    };
    let key = key.trim();
    if key.is_empty() || key.starts_with('-') || key.starts_with('#') {
      continue;
    }
    if let Some(mut span) = current.take() {
      span.end = index;
      keys.push(span);
    }
    current = Some(KeySpan { key: key.to_string(), start: index, end: index + 1 });
  }
  if let Some(mut span) = current.take() {
    span.end = close;
    keys.push(span);
  }

  let mut fields = HashMap::new();
  for span in &keys {
    fields.insert(span.key.clone(), value_of(lines, span));
  }
  Frontmatter { present: true, close, keys, fields }
}

pub struct SkillEntry {
  pub id: String,
  /// What the user picked: a skill folder, or one Markdown file.
  pub path: PathBuf,
  /// The file the editor actually reads and writes — `<path>/SKILL.md` for a
  /// folder entry, `<path>` itself for a file entry.
  pub file: PathBuf,
  /// `"dir"` or `"file"`; the UI says 「文件夹」/「文件」 in the metadata line.
  pub kind: &'static str,
  pub name: String,
  pub description: String,
  pub source: String,
  pub root: PathBuf,
  pub mtime: u64,
  pub files: usize,
}

fn skill_roots(workspace: Option<&str>) -> Vec<(&'static str, PathBuf)> {
  let mut roots: Vec<(&'static str, PathBuf)> = Vec::new();
  if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
    let home = PathBuf::from(home);
    roots.push(("user", home.join(".workbuddy").join("skills")));
    roots.push(("user", home.join(".claude").join("skills")));
  }
  if let Some(workspace) = workspace.filter(|value| !value.trim().is_empty()) {
    let base = Path::new(workspace);
    roots.push(("project", base.join(".workbuddy").join("skills")));
    roots.push(("project", base.join(".claude").join("skills")));
  }
  roots.into_iter().filter(|(_, path)| path.is_dir()).collect()
}

/// One entry, whatever the user pointed at.  `file` is what the editor opens;
/// `path` is the folder or file the entry came from, and it is also the identity
/// the list uses.
fn entry_for(path: &Path, file: &Path, kind: &'static str, source: &str, root: &Path) -> Option<SkillEntry> {
  let text = scan::read_capped(file, MAX_SKILL_BYTES)?;
  let lines: Vec<&str> = text.lines().collect();
  let front = parse_frontmatter(&lines);
  let fallback = if kind == "dir" {
    directory_name(path)
  } else {
    path.file_stem().map(|value| value.to_string_lossy().into_owned()).unwrap_or_default()
  };
  let name = {
    let declared = front.get("name");
    if declared.is_empty() {
      fallback
    } else {
      declared
    }
  };
  // WorkBuddy skills carry bilingual descriptions; the Chinese one is what the
  // list should show when both exist.
  let description = {
    let zh = front.get("description_zh");
    if zh.is_empty() {
      front.get("description")
    } else {
      zh
    }
  };
  let mtime = std::fs::metadata(file)
    .ok()
    .and_then(|meta| meta.modified().ok())
    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
    .map(|value| value.as_secs())
    .unwrap_or(0);
  let files = if kind == "dir" { scan::walk_all(path, MAX_FILES, false).len() } else { 1 };
  Some(SkillEntry {
    id: format!("{:016x}", hash(&path.to_string_lossy())),
    path: path.to_path_buf(),
    file: file.to_path_buf(),
    kind,
    name,
    description,
    source: source.to_string(),
    root: root.to_path_buf(),
    mtime,
    files,
  })
}

fn is_skill_file(path: &Path) -> bool {
  path
    .file_name()
    .map(|name| name.to_string_lossy().eq_ignore_ascii_case("SKILL.md"))
    .unwrap_or(false)
}

/// `<dir>/SKILL.md` — the WorkBuddy / Claude layout.
fn load_dir_skill(dir: &Path, source: &str, root: &Path) -> Option<SkillEntry> {
  entry_for(dir, &dir.join("SKILL.md"), "dir", source, root)
}

/// A single Markdown file the user picked, with or without frontmatter.
fn load_file_skill(file: &Path, source: &str, root: &Path) -> Option<SkillEntry> {
  entry_for(file, file, "file", source, root)
}

pub fn hash(value: &str) -> u64 {
  let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
  for byte in value.trim().to_lowercase().as_bytes() {
    hash ^= *byte as u64;
    hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
  }
  hash
}

/// Paths come back with either separator depending on where they were built (a
/// picker returns `C:/…`, a directory walk returns `C:\…`), so identity has to
/// ignore that as well as case.  Without this the same skill shows up twice —
/// once under each built-in root and once under a manual one.
fn path_key(path: &Path) -> String {
  path.to_string_lossy().to_lowercase().replace('/', "\\")
}

fn push_entry(entry: Option<SkillEntry>, skills: &mut Vec<SkillEntry>, seen: &mut Vec<String>) {
  let Some(entry) = entry else { return };
  let key = path_key(&entry.path);
  if seen.contains(&key) {
    return;
  }
  seen.push(key);
  if skills.len() < MAX_SKILLS {
    skills.push(entry);
  }
}

/// A folder the user added by hand is read more loosely than the built-in roots:
/// a folder holding a `SKILL.md` is one skill and everything under it belongs to
/// that skill (`references/`, `scripts/` are material, not more skills); every
/// other `Markdown` file becomes its own entry, so pointing at a notes folder
/// lists the notes instead of nothing.
fn discover_manual(root: &Path, skills: &mut Vec<SkillEntry>, seen: &mut Vec<String>) {
  let found = scan::walk_all(root, MAX_SKILLS * 8, false);
  let mut owners: Vec<PathBuf> = Vec::new();
  for item in &found {
    if is_skill_file(&item.path) {
      if let Some(dir) = item.path.parent() {
        owners.push(dir.to_path_buf());
      }
    }
  }
  for item in &found {
    if !scan::is_markdown(&item.path) {
      continue;
    }
    if is_skill_file(&item.path) {
      if let Some(dir) = item.path.parent() {
        push_entry(load_dir_skill(dir, "manual", root), skills, seen);
      }
      continue;
    }
    if owners.iter().any(|owner| item.path.starts_with(owner)) {
      continue;
    }
    push_entry(load_file_skill(&item.path, "manual", root), skills, seen);
  }
}

fn discover(workspace: Option<&str>, extra: &[String]) -> Vec<SkillEntry> {
  let mut skills: Vec<SkillEntry> = Vec::new();
  let mut seen: Vec<String> = Vec::new();
  for (source, root) in skill_roots(workspace) {
    for found in scan::walk_all(&root, MAX_SKILLS * 6, false) {
      if !is_skill_file(&found.path) {
        continue;
      }
      if let Some(dir) = found.path.parent() {
        push_entry(load_dir_skill(dir, source, &root), &mut skills, &mut seen);
      }
      if skills.len() >= MAX_SKILLS {
        break;
      }
    }
  }
  // Whatever the user added by hand comes last, so the built-in roots keep their
  // place at the top of the list.  `root` on those entries is the registered
  // path itself: that is what the remove button has to take out of settings, and
  // for a file it is the file, not its folder.
  for target in extra {
    let path = PathBuf::from(target);
    if path.is_dir() {
      discover_manual(&path, &mut skills, &mut seen);
    } else if path.is_file() && scan::is_markdown(&path) {
      push_entry(load_file_skill(&path, "manual", &path), &mut skills, &mut seen);
    }
  }
  // Project skills win over user skills with the same name, matching how a
  // loader resolves them; the list still shows both so the override is visible.
  skills.sort_by(|a, b| {
    a.name
      .to_lowercase()
      .cmp(&b.name.to_lowercase())
      .then_with(|| b.source.cmp(&a.source))
  });
  skills
}

#[tauri::command]
pub fn list_skills(workspace: Option<String>, extra: Option<Vec<String>>) -> Value {
  let extra = extra.unwrap_or_default();
  let skills: Vec<Value> = discover(workspace.as_deref(), &extra)
    .into_iter()
    .map(|entry| {
      json!({
        "id": entry.id,
        "name": entry.name,
        "description": entry.description,
        "source": entry.source,
        "kind": entry.kind,
        "root": entry.root.to_string_lossy(),
        "path": entry.path.to_string_lossy(),
        "file": entry.file.to_string_lossy(),
        "mtime": entry.mtime,
        "files": entry.files,
      })
    })
    .collect();
  json!({ "ok": true, "skills": skills })
}

/// Files inside one skill, for the read-only preview of scripts and reference
/// material the editor cannot open as markdown.  A single-file entry reports
/// just itself — the list is meant to answer 「这个包里还有什么」.
#[tauri::command]
pub fn list_skill_files(path: String) -> Value {
  let base = Path::new(&path);
  if base.is_file() {
    let rel = base.file_name().map(|value| value.to_string_lossy().into_owned()).unwrap_or_default();
    return json!({
      "ok": true,
      "files": [{ "rel": rel, "path": path, "size": std::fs::metadata(base).map(|m| m.len()).unwrap_or(0), "editable": true }],
    });
  }
  if !base.is_dir() {
    return json!({ "ok": false, "code": "NOT_FOUND", "message": "技能文件夹不存在。" });
  }
  let files: Vec<Value> = scan::walk_all(base, MAX_FILES, false)
    .into_iter()
    .map(|found| {
      let rel = scan::relative_to(base, &found.path);
      let editable = scan::is_markdown(&found.path);
      json!({
        "rel": rel,
        "path": found.path.to_string_lossy(),
        "size": found.size,
        "editable": editable,
      })
    })
    .collect();
  json!({ "ok": true, "files": files })
}

/// Resolves an entry path to the Markdown file the editor reads and writes.
fn resolve_target(path: &Path) -> Option<PathBuf> {
  if path.is_dir() {
    let file = path.join("SKILL.md");
    return file.is_file().then_some(file);
  }
  path.is_file().then(|| path.to_path_buf())
}

/// Raw frontmatter plus the body, so the editor can show the YAML as text and
/// drive its form from the same spans the save path will rewrite.
#[tauri::command]
pub fn read_skill(path: String) -> Value {
  let base = PathBuf::from(&path);
  let Some(file) = resolve_target(&base) else {
    return json!({ "ok": false, "code": "NOT_FOUND", "message": "读取技能文件失败。" });
  };
  let Some(text) = scan::read_capped(&file, MAX_SKILL_BYTES) else {
    return json!({ "ok": false, "code": "NOT_FOUND", "message": "读取技能文件失败。" });
  };
  let lines: Vec<&str> = text.lines().collect();
  let front = parse_frontmatter(&lines);
  let frontmatter: String = if front.present {
    lines[..front.close].join("\n")
  } else {
    String::new()
  };
  let body: String = if front.present {
    lines[front.close + 1..].join("\n")
  } else {
    text.clone()
  };
  let spans: Vec<Value> = front
    .keys
    .iter()
    .map(|span| {
      json!({
        "key": span.key,
        "start": span.start,
        "end": span.end,
        "value": front.fields.get(&span.key).cloned().unwrap_or_default(),
      })
    })
    .collect();
  let kind = if base.is_dir() { "dir" } else { "file" };
  json!({
    "ok": true,
    "path": file.to_string_lossy(),
    "kind": kind,
    // A skill's name has to match its folder, because the loader finds skills by
    // folder.  A plain Markdown file has no such rule, so its name is editable.
    "nameLocked": is_skill_file(&file),
    "hasFrontmatter": front.present,
    "frontmatter": frontmatter,
    "body": body,
    "spans": spans,
    "fields": front.fields,
  })
}

fn format_scalar(value: &str) -> String {
  let needs_quotes = value.starts_with(' ')
    || value.ends_with(' ')
    || value.starts_with('-')
    || value.starts_with('#')
    || value.starts_with('[')
    || value.starts_with('{')
    || value.starts_with('"')
    || value.starts_with('\'')
    || value.contains(": ")
    || value.contains('\n');
  if needs_quotes {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
  } else {
    value.to_string()
  }
}

/// One key's replacement lines.  A value with newlines becomes a literal block
/// (`|`) so the text round-trips exactly instead of being folded into one line.
fn scalar_lines(key: &str, value: &str) -> Vec<String> {
  if value.contains('\n') {
    let mut out = vec![format!("{key}: |")];
    for line in value.lines() {
      out.push(if line.is_empty() { String::new() } else { format!("  {line}") });
    }
    out
  } else {
    vec![format!("{key}: {}", format_scalar(value))]
  }
}

fn find_close(lines: &[String], from: usize) -> Option<usize> {
  for (index, line) in lines.iter().enumerate().skip(from.max(1)) {
    let trimmed = line.trim_end();
    if trimmed == "---" || trimmed == "..." {
      return Some(index);
    }
  }
  None
}

/// Rewrites only the keys named in `updates`.  Comments, unknown keys, key order
/// and list formatting stay exactly as the user left them — the whole reason
/// this walks line spans instead of parsing into a map.
pub fn apply_updates(
  lines: &[String],
  front: &Frontmatter,
  updates: &HashMap<String, String>,
) -> Vec<String> {
  let mut out: Vec<String> = lines.to_vec();
  if !front.present {
    if updates.is_empty() {
      return out;
    }
    // No frontmatter yet: prepend one rather than editing an absent block.
    let mut head: Vec<String> = vec!["---".to_string()];
    let mut keys: Vec<&String> = updates.keys().collect();
    keys.sort();
    for key in keys {
      head.extend(scalar_lines(key, &updates[key]));
    }
    head.push("---".to_string());
    head.push(String::new());
    head.extend(out);
    return head;
  }

  let mut edits: Vec<(usize, usize, Vec<String>)> = Vec::new();
  let mut additions: Vec<(&String, &String)> = Vec::new();
  for (key, value) in updates {
    match front.keys.iter().find(|span| span.key == *key) {
      Some(span) => edits.push((span.start, span.end, scalar_lines(key, value))),
      None => additions.push((key, value)),
    }
  }
  // Applied back to front so earlier spans keep their line numbers.
  edits.sort_by_key(|(start, _, _)| *start);
  for (start, end, replacement) in edits.into_iter().rev() {
    out.splice(start..end, replacement);
  }

  if !additions.is_empty() {
    if let Some(close) = find_close(&out, 0) {
      additions.sort_by(|a, b| a.0.cmp(b.0));
      // Inserting each block right after the previous one keeps the requested
      // order; splicing every block at `close` would reverse it.
      let mut at = close;
      for (key, value) in additions {
        let block = scalar_lines(key, value);
        let width = block.len();
        out.splice(at..at, block);
        at += width;
      }
    }
  }
  out
}

fn directory_name(path: &Path) -> String {
  path.file_name().map(|value| value.to_string_lossy().into_owned()).unwrap_or_default()
}

fn atomic_write(path: &Path, content: &str) -> Result<(), String> {
  let temporary = path.with_extension("md.tmp");
  std::fs::write(&temporary, content).map_err(|err| err.to_string())?;
  std::fs::rename(&temporary, path).map_err(|err| err.to_string())
}

/// Saves a skill's frontmatter fields and, optionally, its body.
///
/// The result is verified before it hits the disk: the new frontmatter must
/// still parse, and it must still contain every key the old one had.  A silent
/// drop is the one failure mode this editor cannot allow.
#[tauri::command]
pub fn save_skill(
  path: String,
  fields: HashMap<String, String>,
  body: Option<String>,
) -> Value {
  let base = PathBuf::from(&path);
  let Some(file) = resolve_target(&base) else {
    return json!({ "ok": false, "code": "NOT_FOUND", "message": "读取技能文件失败。" });
  };
  let Some(text) = scan::read_capped(&file, MAX_SKILL_BYTES) else {
    return json!({ "ok": false, "code": "NOT_FOUND", "message": "读取技能文件失败。" });
  };
  let crlf = text.contains("\r\n");
  let lines: Vec<String> = text.lines().map(str::to_string).collect();
  let before = {
    let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
    parse_frontmatter(&refs)
  };

  let mut updates: HashMap<String, String> = HashMap::new();
  for (key, value) in &fields {
    let trimmed = value.trim();
    if trimmed.is_empty() {
      continue;
    }
    updates.insert(key.clone(), trimmed.to_string());
  }
  if let Some(description) = updates.get("description") {
    if description.is_empty() {
      return json!({ "ok": false, "code": "INVALID_DESCRIPTION", "message": "description 不能为空。" });
    }
  }
  if let Some(name) = updates.get("name") {
    // Only a `SKILL.md` is found by folder name; a loose `.md` may be called
    // anything, so its `name` field is free text.
    let expected = if is_skill_file(&file) { directory_name(&base) } else { String::new() };
    if !expected.is_empty() && !name.eq_ignore_ascii_case(&expected) {
      return json!({
        "ok": false,
        "code": "NAME_MISMATCH",
        "message": format!("name「{name}」与文件夹名「{expected}」不一致，加载器会按文件夹名识别。"),
      });
    }
  }

  let mut next = apply_updates(&lines, &before, &updates);
  if let Some(body) = body {
    let close = if before.present { find_close(&next, 0) } else { None };
    let start = match close {
      Some(index) => index + 1,
      // A file without frontmatter keeps its body; only the head was added.
      None => 0,
    };
    next.truncate(start);
    let mut body_lines: Vec<String> = body.lines().map(str::to_string).collect();
    if body_lines.first().map(|line| !line.trim().is_empty()).unwrap_or(false) {
      // Exactly one blank line between the closing marker and the body, which is
      // what every skill in the wild uses.
      body_lines.insert(0, String::new());
    }
    next.extend(body_lines);
  }

  let after = {
    let refs: Vec<&str> = next.iter().map(String::as_str).collect();
    parse_frontmatter(&refs)
  };
  if before.present && !after.present {
    return json!({ "ok": false, "code": "BROKEN_FRONTMATTER", "message": "改动后 frontmatter 无法解析，已放弃保存。" });
  }
  for span in &before.keys {
    if !after.keys.iter().any(|next| next.key == span.key) {
      return json!({
        "ok": false,
        "code": "LOST_KEY",
        "message": format!("键「{}」在改写后丢失，已放弃保存。", span.key),
      });
    }
  }

  let mut content = next.join(if crlf { "\r\n" } else { "\n" });
  if !content.ends_with('\n') {
    content.push_str(if crlf { "\r\n" } else { "\n" });
  }
  match atomic_write(&file, &content) {
    Ok(()) => json!({
      "ok": true,
      "path": file.to_string_lossy(),
      "fields": after.fields,
      "bytes": content.len(),
    }),
    Err(message) => json!({ "ok": false, "code": "WRITE_FAILED", "message": message }),
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  const SAMPLE: &str = "---\n# keep me\nname: humanize-cn\ndescription_zh: rewrite the text\nversion: 1.0.0\nexamples_zh:\n  - one\n  - two\ncategory: writing\n---\n\nbody paragraph\n";

  fn lines_of(text: &str) -> Vec<String> {
    text.lines().map(str::to_string).collect()
  }

  #[test]
  fn spans_cover_whole_keys_including_lists() {
    let lines = lines_of(SAMPLE);
    let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
    let front = parse_frontmatter(&refs);
    assert!(front.present);
    let examples = front.keys.iter().find(|span| span.key == "examples_zh").expect("examples span");
    // Two list items follow the key, so the span has to reach past them.
    assert_eq!(examples.end - examples.start, 3);
    assert_eq!(front.get("name"), "humanize-cn");
    assert_eq!(front.get("description_zh"), "rewrite the text");
  }

  #[test]
  fn editing_one_key_leaves_every_other_byte_alone() {
    let lines = lines_of(SAMPLE);
    let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
    let front = parse_frontmatter(&refs);
    let mut updates = HashMap::new();
    updates.insert("version".to_string(), "1.0.1".to_string());
    let next = apply_updates(&lines, &front, &updates);
    let text = next.join("\n");

    assert!(text.contains("# keep me"), "comment must survive:\n{text}");
    assert!(text.contains("examples_zh:\n  - one\n  - two"));
    assert!(text.contains("version: 1.0.1"));
    assert!(text.contains("description_zh: rewrite the text"));
    assert!(text.ends_with("body paragraph"));
  }

  #[test]
  fn a_multiline_value_becomes_a_literal_block() {
    let lines = lines_of(SAMPLE);
    let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
    let front = parse_frontmatter(&refs);
    let mut updates = HashMap::new();
    updates.insert("description_zh".to_string(), "line one\nline two".to_string());
    let next = apply_updates(&lines, &front, &updates);
    let text = next.join("\n");
    assert!(text.contains("description_zh: |\n  line one\n  line two"), "{text}");

    // The rewritten file has to parse back to the same value.
    let refs: Vec<&str> = next.iter().map(String::as_str).collect();
    let again = parse_frontmatter(&refs);
    assert_eq!(again.get("description_zh"), "line one\nline two");
  }

  #[test]
  fn new_keys_are_appended_in_order_before_the_closing_marker() {
    let lines = lines_of(SAMPLE);
    let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
    let front = parse_frontmatter(&refs);
    let mut updates = HashMap::new();
    updates.insert("license".to_string(), "MIT".to_string());
    updates.insert("author".to_string(), "someone".to_string());
    let next = apply_updates(&lines, &front, &updates);
    let text = next.join("\n");
    let author = text.find("author: someone").expect("author inserted");
    let license = text.find("license: MIT").expect("license inserted");
    assert!(author < license, "insertion order follows the key name");
    assert!(license < text.find("\n---\n").expect("closing marker"));
  }

  #[test]
  fn a_value_with_a_colon_and_space_gets_quoted() {
    assert_eq!(format_scalar("note: value"), "\"note: value\"");
    assert_eq!(format_scalar("普通文本"), "普通文本");
    // A full-width colon is not a YAML separator, so it must stay unquoted.
    assert_eq!(format_scalar("说明：不要引号"), "说明：不要引号");
  }
}

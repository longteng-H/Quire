//! Knowledge-library commands: index lifecycle, cross-library search, and
//! backlinks.
//!
//! The index itself lives in `index.rs`; this module only bridges it to the
//! settings file and to the WebView.  Every command here is synchronous because
//! the frontend drives rebuilds one library at a time and shows its own progress
//! — a background thread plus an event would buy nothing and cost a generation
//! counter to keep stale results from overwriting fresh ones.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};

use crate::index::{self, LibraryIndex};
use crate::settings::{self, Library, Settings};
use crate::state::AppState;

fn config_dir(app: &AppHandle) -> PathBuf {
  app.path().app_config_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn failure(code: &str, message: &str) -> Value {
  json!({ "ok": false, "code": code, "message": message })
}

/// Returns the in-memory index for a library, loading it from disk or building
/// it when the cache is cold.  Never called while holding the state lock.
fn ensure_index(app: &AppHandle, state: &AppState, entry: &Library) -> Arc<LibraryIndex> {
  if let Ok(guard) = state.indexes.lock() {
    if let Some(existing) = guard.get(&entry.id) {
      return existing.clone();
    }
  }
  let dir = config_dir(app);
  let built = index::load(&dir, &entry.id, &entry.root).unwrap_or_else(|| {
    let fresh = index::build(Path::new(&entry.root));
    let _ = index::store(&dir, &entry.id, &fresh);
    fresh
  });
  let arc = Arc::new(built);
  if let Ok(mut guard) = state.indexes.lock() {
    guard.insert(entry.id.clone(), arc.clone());
  }
  arc
}

fn enabled_libraries(app: &AppHandle, filter: Option<&Vec<String>>) -> Vec<Library> {
  let settings = settings::load(app);
  settings
    .libraries
    .into_iter()
    .filter(|entry| entry.enabled && !entry.root.trim().is_empty())
    .filter(|entry| match filter {
      // An empty selection means "every library"; a populated one is a filter.
      Some(ids) if !ids.is_empty() => ids.iter().any(|id| id == &entry.id),
      _ => true,
    })
    .collect()
}

/// Loads every library's index into memory and reports what each one holds.
/// Called when the library view opens, so the first query is already warm.
#[tauri::command]
pub fn index_status(app: AppHandle, state: State<'_, AppState>) -> Value {
  let settings = settings::load(&app);
  let libraries: Vec<Value> = settings
    .libraries
    .iter()
    .map(|entry| {
      let exists = Path::new(&entry.root).is_dir();
      let loaded = state
        .indexes
        .lock()
        .ok()
        .and_then(|guard| guard.get(&entry.id).cloned());
      let index = match loaded {
        Some(index) => Some(index),
        // A cold library is loaded here rather than at first query: the view
        // needs the document count to decide whether to offer a rebuild.
        None if exists => Some(ensure_index(&app, &state, entry)),
        None => None,
      };
      match index {
        Some(index) => index::summary(&entry.id, &index),
        None => json!({ "library": entry.id, "root": entry.root, "docs": 0, "builtAt": 0, "tokens": 0 }),
      }
    })
    .collect();
  json!({
    "ok": true,
    "libraries": libraries,
    "entries": settings.libraries,
  })
}

#[tauri::command]
pub fn index_rebuild(app: AppHandle, state: State<'_, AppState>, library: Option<String>) -> Value {
  let targets = match library.as_ref() {
    Some(id) => settings::load(&app)
      .libraries
      .into_iter()
      .filter(|entry| entry.enabled && &entry.id == id)
      .collect::<Vec<_>>(),
    None => enabled_libraries(&app, None),
  };
  if targets.is_empty() {
    return failure("NO_LIBRARY", "还没有登记知识库。");
  }
  let dir = config_dir(&app);
  let mut reports: Vec<Value> = Vec::new();
  for entry in targets {
    let started = Instant::now();
    let built = index::build(Path::new(&entry.root));
    let docs = built.docs.len();
    let stored = index::store(&dir, &entry.id, &built);
    let arc = Arc::new(built);
    if let Ok(mut guard) = state.indexes.lock() {
      guard.insert(entry.id.clone(), arc);
    }
    reports.push(json!({
      "library": entry.id,
      "root": entry.root,
      "docs": docs,
      "ms": started.elapsed().as_millis() as u64,
      "stored": stored.is_ok(),
    }));
  }
  json!({ "ok": true, "rebuilt": reports })
}

/// Searches every selected library and merges the rankings.  `libraries` is a
/// selection of ids; empty or absent means "all enabled libraries".
#[tauri::command]
pub fn index_search(
  app: AppHandle,
  state: State<'_, AppState>,
  query: String,
  libraries: Option<Vec<String>>,
  limit: Option<usize>,
) -> Value {
  let trimmed = query.trim();
  if trimmed.is_empty() {
    return json!({ "ok": true, "hits": [], "ms": 0 });
  }
  let limit = limit.unwrap_or(30).clamp(1, 200);
  let started = Instant::now();
  let targets = enabled_libraries(&app, libraries.as_ref());
  let mut hits: Vec<Value> = Vec::new();
  for entry in targets {
    if !Path::new(&entry.root).is_dir() {
      continue;
    }
    // Each library gets its own result budget: a large library would otherwise
    // crowd out the small one the user is actually thinking of.
    let index = ensure_index(&app, &state, &entry);
    for found in index.search(trimmed, limit) {
      let Some(meta) = index.meta(found.doc) else {
        continue;
      };
      hits.push(json!({
        "library": entry.id,
        "libraryName": entry.name,
        "path": meta.path,
        "rel": meta.rel,
        "title": meta.title,
        "line": found.line,
        "snippet": found.snippet,
        "score": found.score,
      }));
    }
  }
  hits.sort_by(|a, b| {
    let left = a["score"].as_u64().unwrap_or(0);
    let right = b["score"].as_u64().unwrap_or(0);
    right.cmp(&left)
  });
  hits.truncate(limit);
  json!({ "ok": true, "hits": hits, "ms": started.elapsed().as_millis() as u64 })
}

/// The core hands back a canonical path (`\\?\C:\…`) while the index stores the
/// path its walk saw (`C:\…`); comparing them directly would never match.
fn plain_path(path: &str) -> PathBuf {
  let trimmed = path.trim();
  let stripped = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
  PathBuf::from(stripped)
}

/// Case-insensitive containment with a separator check, so `C:\notes2` is not
/// considered inside `C:\notes`.
fn is_inside(child: &str, root: &str) -> bool {
  let child = child.replace('/', "\\").to_lowercase();
  let mut root = root.replace('/', "\\").to_lowercase();
  while root.ends_with('\\') {
    root.pop();
  }
  if !child.starts_with(&root) {
    return false;
  }
  match child[root.len()..].chars().next() {
    None => true,
    Some(next) => next == '\\',
  }
}

/// Documents linking to `path`, across every library that contains it.
#[tauri::command]
pub fn index_backlinks(app: AppHandle, state: State<'_, AppState>, path: String) -> Value {
  let target = plain_path(&path);
  let target_text = target.to_string_lossy().into_owned();
  let settings = settings::load(&app);
  let mut out: Vec<Value> = Vec::new();
  for entry in settings.libraries.iter().filter(|entry| entry.enabled) {
    if !Path::new(&entry.root).is_dir() {
      continue;
    }
    if !is_inside(&target_text, &entry.root) {
      continue;
    }
    // Backlinks only read an index that is already in memory.  Building one here
    // would stall every document open by the time it takes to walk the library,
    // and the view that owns the rebuild is the place to wait for it.
    let index = state
      .indexes
      .lock()
      .ok()
      .and_then(|guard| guard.get(&entry.id).cloned());
    let Some(index) = index else {
      continue;
    };
    for (source, title) in index::backlinks(&index, &target) {
      out.push(json!({
        "library": entry.id,
        "libraryName": entry.name,
        "path": source,
        "title": title,
      }));
    }
  }
  json!({ "ok": true, "backlinks": out })
}

fn write_settings(app: &AppHandle, settings: &Settings) -> Result<(), String> {
  settings::save(app, settings)
}

#[tauri::command]
pub fn add_library(app: AppHandle, root: String) -> Value {
  let trimmed = root.trim();
  if !Path::new(trimmed).is_dir() {
    return failure("NOT_A_DIRECTORY", "请选择一个存在的文件夹。");
  }
  let mut settings = settings::load(&app);
  for existing in &settings.libraries {
    let current = existing.root.to_lowercase();
    let candidate = trimmed.to_lowercase();
    if current == candidate {
      return failure("DUPLICATE_LIBRARY", "这个文件夹已经是一个知识库了。");
    }
    // Nested roots would return the same document twice under two names; the
    // more specific one is what the user meant, so the outer one has to go first.
    if candidate.starts_with(&format!("{current}\\")) || candidate.starts_with(&format!("{current}/")) {
      return failure("NESTED_LIBRARY", &format!("这个文件夹已在「{}」库内，无需重复添加。", existing.name));
    }
    if current.starts_with(&format!("{candidate}\\")) || current.starts_with(&format!("{candidate}/")) {
      return failure(
        "NESTED_LIBRARY",
        &format!("「{}」库在这个文件夹里面，先移除它再添加。", existing.name),
      );
    }
  }
  settings.libraries.push(Library::from_root(trimmed));
  settings.libraries_migrated = true;
  match write_settings(&app, &settings) {
    Ok(()) => json!({ "ok": true, "settings": settings }),
    Err(message) => failure("SETTINGS_FAILED", &message),
  }
}

#[tauri::command]
pub fn remove_library(app: AppHandle, state: State<'_, AppState>, id: String) -> Value {
  let mut settings = settings::load(&app);
  let before = settings.libraries.len();
  settings.libraries.retain(|entry| entry.id != id);
  if settings.libraries.len() == before {
    return failure("NOT_FOUND", "没有这个知识库。");
  }
  // The index file is derived data; dropping it keeps the config folder from
  // accumulating indexes for libraries that no longer exist.
  let dir = config_dir(&app);
  let _ = std::fs::remove_file(index::index_path(&dir, &id));
  if let Ok(mut guard) = state.indexes.lock() {
    guard.remove(&id);
  }
  match write_settings(&app, &settings) {
    Ok(()) => json!({ "ok": true, "settings": settings }),
    Err(message) => failure("SETTINGS_FAILED", &message),
  }
}

#[tauri::command]
pub fn rename_library(app: AppHandle, id: String, name: String) -> Value {
  let mut settings = settings::load(&app);
  let trimmed = name.trim();
  if trimmed.is_empty() {
    return failure("INVALID_ARGUMENT", "名字不能为空。");
  }
  let mut found = false;
  for entry in settings.libraries.iter_mut() {
    if entry.id == id {
      entry.name = trimmed.to_string();
      found = true;
    }
  }
  if !found {
    return failure("NOT_FOUND", "没有这个知识库。");
  }
  match write_settings(&app, &settings) {
    Ok(()) => json!({ "ok": true, "settings": settings }),
    Err(message) => failure("SETTINGS_FAILED", &message),
  }
}

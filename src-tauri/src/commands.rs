//! Tauri commands.  Each one mirrors a function the frozen Qt shell called
//! through the C ABI bridge, with the same argument order, the same JSON
//! envelope (`{ok, ...}` / `{ok:false, code, message, conflictToken?}`) and the
//! same core entry points, so the boundary rules stay in Rust.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tauri::{AppHandle, State};
use vellora_core::session::{self, DiskDelete};
use vellora_core::types::{CommandResult, LinkInspectData};
use vellora_core::{file_access, image_access, image_import, link_access, rename};

use crate::plan;
use crate::settings::{self, Settings};
use crate::state::AppState;

fn value_of<T: serde::Serialize>(result: CommandResult<T>) -> Value {
  serde_json::to_value(result).unwrap_or_else(|_| {
    json!({ "ok": false, "code": "BRIDGE", "message": "native bridge failed" })
  })
}

fn failure(code: &str, message: &str) -> Value {
  json!({ "ok": false, "code": code, "message": message })
}

fn line_ending(source: &str) -> &'static str {
  match source.find('\n') {
    Some(index) if index > 0 && source.as_bytes()[index - 1] == b'\r' => "\r\n",
    _ => "\n",
  }
}

#[tauri::command]
pub fn version() -> Value {
  json!({ "ok": true, "version": env!("CARGO_PKG_VERSION") })
}

#[tauri::command]
pub fn open_document(path: String, state: State<'_, AppState>) -> Value {
  match file_access::read_markdown_file(&path) {
    CommandResult::Ok { data, .. } => {
      session::remember_opened(&state.session, &CommandResult::success(data.clone()));
      let preserved = vellora_md::PreservedMarkdown::new(&data.document.content);
      json!({
        "ok": true,
        "document": data.document,
        "plan": plan::plan_json(preserved.document()),
        "lineEnding": line_ending(&data.document.content),
      })
    }
    CommandResult::Err { code, message, .. } => failure(&code, &message),
  }
}

#[tauri::command]
pub fn plan_for(markdown: String) -> Value {
  let preserved = vellora_md::PreservedMarkdown::new(&markdown);
  json!({ "ok": true, "plan": plan::plan_json(preserved.document()) })
}

#[tauri::command]
pub fn save_document(
  path: String,
  content: String,
  conflict_token: String,
  state: State<'_, AppState>,
) -> Value {
  let token = if conflict_token.is_empty() { None } else { Some(conflict_token.as_str()) };
  match session::save_document_session(&state.session, &path, &content, token) {
    CommandResult::Ok { data, .. } => json!({ "ok": true, "document": data.document }),
    CommandResult::Err { code, message, conflict_token, .. } => json!({
      "ok": false,
      "code": code,
      "message": message,
      "conflictToken": conflict_token,
    }),
  }
}

#[tauri::command]
pub fn splice_segments(content: String, edits: Vec<Value>) -> Value {
  let mut list = Vec::with_capacity(edits.len());
  for edit in &edits {
    let Some(index) = edit.get("index").and_then(Value::as_u64).map(|v| v as usize) else {
      return failure("BAD_EDITS", "each edit requires a nonnegative integer index");
    };
    let Some(markdown) = edit.get("markdown").and_then(Value::as_str) else {
      return failure("BAD_EDITS", "each edit requires a markdown string");
    };
    list.push((index, markdown.to_string()));
  }
  match vellora_md::splice_markdown(&content, &list) {
    Ok(result) => json!({ "ok": true, "content": result, "applied": list.len() }),
    Err(message) => failure("BAD_EDITS", message),
  }
}

/// Serializes edited blocks in Rust instead of TypeScript.
///
/// The editor sends the block it changed (`{index, align, block}`) using the same
/// JSON shape the plan handed out.  `vellora_md::export` writes the Markdown, so
/// escaping, list markers and reference syntax keep the single tested
/// implementation rather than growing a second one in the web layer.
#[tauri::command]
pub fn commit_edits(content: String, edits: Vec<Value>) -> Value {
  let mut list: Vec<(usize, String)> = Vec::with_capacity(edits.len());
  for edit in &edits {
    let Some(index) = edit.get("index").and_then(Value::as_u64).map(|v| v as usize) else {
      return failure("BAD_EDITS", "each edit requires a nonnegative integer index");
    };
    let Some(block_value) = edit.get("block") else {
      return failure("BAD_EDITS", "each edit requires a block");
    };
    let Some(block) = plan::block_from(block_value) else {
      return failure("BAD_EDITS", "unknown block type");
    };
    let align = plan::alignment_field(edit);
    list.push((index, vellora_md::serialize_aligned(&block, align)));
  }
  match vellora_md::splice_markdown(&content, &list) {
    Ok(result) => json!({ "ok": true, "content": result, "applied": list.len() }),
    Err(message) => failure("BAD_EDITS", message),
  }
}

/// Serializes an edited segment's blocks into Markdown.
///
/// A segment that gained or lost paragraphs (Enter, Backspace at a block edge)
/// arrives here as several blocks; joining them with a blank line is exactly the
/// Qt build's `serializeFlatSegment`.  Only dirty segments take this path, so
/// untouched bytes never go through a serializer.
#[tauri::command]
pub fn serialize_blocks(blocks: Vec<Value>) -> Value {
  let mut parts = Vec::with_capacity(blocks.len());
  for value in &blocks {
    let Some(block) = plan::block_from(value) else {
      return failure("BAD_EDITS", "unknown block type");
    };
    // Alignment is not part of the block model — it rides alongside as an
    // `align` field, exactly like the plan hands it out and `commit_edits`
    // reads it back. Without this the toolbar's alignment survives on screen
    // but is dropped the moment the file is saved.
    let align = plan::alignment_field(value);
    parts.push(vellora_md::serialize_aligned(&block, align).trim_end().to_string());
  }
  json!({ "ok": true, "markdown": parts.join("\n\n") })
}

#[tauri::command]
pub fn stat_image(document_path: String, source: String) -> Value {
  match image_access::authorize_local_image(&document_path, &source, None) {
    CommandResult::Ok { data, .. } => json!({
      "ok": true,
      "size": data.size,
      "modifiedAt": data.modified_at,
    }),
    CommandResult::Err { code, message, .. } => failure(&code, &message),
  }
}

/// Reads an authorized local image and hands it back as a data URL.
///
/// The Qt build painted the bytes straight from memory. A WebView cannot read
/// `file://` under the asset protocol for arbitrary folders, so the same
/// authorized bytes are base64 encoded here — after the identical boundary,
/// extension and size checks, which stay in `core`.
#[tauri::command]
pub fn resolve_image(document_path: String, source: String) -> Value {
  use base64::Engine;
  match image_access::read_local_image(&document_path, &source, None) {
    CommandResult::Ok { data, .. } => {
      let encoded = base64::engine::general_purpose::STANDARD.encode(&data.bytes);
      json!({
        "ok": true,
        "path": data.path.to_string_lossy(),
        "mime": data.mime,
        "src": format!("data:{};base64,{}", data.mime, encoded),
        "modifiedAt": data.modified_at,
      })
    }
    CommandResult::Err { code, message, .. } => failure(&code, &message),
  }
}

#[tauri::command]
pub fn import_image(document_path: String, source_path: String) -> Value {
  match image_import::import_image(&document_path, &source_path) {
    CommandResult::Ok { data, .. } => {
      json!({ "ok": true, "src": data.src, "name": data.name, "size": data.size })
    }
    CommandResult::Err { code, message, .. } => failure(&code, &message),
  }
}

#[tauri::command]
pub fn inspect_link(document_path: String, href: String, state: State<'_, AppState>) -> Value {
  match session::inspect_link_session(&state.session, &document_path, &href) {
    CommandResult::Ok { data, .. } => match data {
      LinkInspectData::Markdown { document, .. } => json!({
        "ok": true,
        "action": "markdown",
        "document": document,
      }),
      LinkInspectData::External { url, .. } => json!({ "ok": true, "action": "external", "url": url }),
    },
    CommandResult::Err { code, message, .. } => failure(&code, &message),
  }
}

#[tauri::command]
pub fn open_link(document_path: String, href: String, state: State<'_, AppState>) -> Value {
  match session::open_link_session(&state.session, &document_path, &href) {
    CommandResult::Ok { data, .. } => json!({ "ok": true, "document": data.document }),
    CommandResult::Err { code, message, .. } => failure(&code, &message),
  }
}

#[tauri::command]
pub fn open_external(url: String) -> Value {
  value_of(link_access::open_external_url(&url, |target| {
    std::process::Command::new("rundll32")
      .arg("url.dll,FileProtocolHandler")
      .arg(target)
      .spawn()
      .map(|_| ())
  }))
}

#[tauri::command]
pub fn rename_entry(path: String, new_name: String, state: State<'_, AppState>) -> Value {
  value_of(session::rename_entry_session(&state.session, &path, &new_name))
}

#[tauri::command]
pub fn create_markdown(directory: String, name: String, state: State<'_, AppState>) -> Value {
  let _ = &state;
  value_of(rename::create_markdown_entry(&directory, &name))
}

#[tauri::command]
pub fn remove_empty_markdown(path: String) -> Value {
  value_of(rename::remove_empty_markdown(&path))
}

#[tauri::command]
pub fn inspect_move(path: String, directory: String, state: State<'_, AppState>) -> Value {
  value_of(session::inspect_move_session(&state.session, &path, &directory))
}

#[tauri::command]
pub fn move_entry(path: String, directory: String, state: State<'_, AppState>) -> Value {
  value_of(session::move_entry_session(&state.session, &path, &directory))
}

#[tauri::command]
pub fn inspect_delete(path: String, state: State<'_, AppState>) -> Value {
  value_of(session::inspect_delete_session(&state.session, &path))
}

#[tauri::command]
pub fn delete_entry(path: String, permanent: bool, state: State<'_, AppState>) -> Value {
  value_of(session::delete_entry_session(&state.session, &path, permanent, |target, permanent| {
    if permanent {
      return match std::fs::remove_dir_all(target).or_else(|err| {
        if err.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(err) }
      }) {
        Ok(()) => DiskDelete::Deleted,
        Err(err) => DiskDelete::Failed(err.raw_os_error().unwrap_or(-1)),
      };
    }
    match trash::delete(target) {
      Ok(()) => DiskDelete::Deleted,
      // The shell refused (no recycle bin, policy, or a locked entry).  The core
      // turns this into RECYCLE_UNAVAILABLE so the UI can offer a permanent
      // delete instead of pretending the file is gone.
      Err(_) => DiskDelete::NotRecyclable,
    }
  }))
}

#[derive(serde::Serialize)]
struct DirEntry {
  name: String,
  path: String,
  #[serde(rename = "isDir")]
  is_dir: bool,
  #[serde(rename = "isMarkdown")]
  is_markdown: bool,
}

/// Lists one folder for the file tree: every subdirectory plus Markdown files,
/// matching the Qt panel's filter.  Hidden entries stay hidden.
#[tauri::command]
pub fn list_directory(path: String) -> Value {
  let directory = Path::new(&path);
  let read = match std::fs::read_dir(directory) {
    Ok(read) => read,
    Err(err) => return failure("READ_FAILED", &format!("无法读取文件夹：{err}")),
  };
  let mut entries: Vec<DirEntry> = Vec::new();
  for item in read.flatten() {
    let name = item.file_name().to_string_lossy().into_owned();
    if name.starts_with('.') {
      continue;
    }
    let entry_path = item.path();
    let Ok(file_type) = item.file_type() else { continue };
    let is_dir = file_type.is_dir();
    let is_markdown = !is_dir && file_access::is_markdown_path(&entry_path);
    if !is_dir && !is_markdown {
      continue;
    }
    entries.push(DirEntry {
      name,
      path: entry_path.to_string_lossy().into_owned(),
      is_dir,
      is_markdown,
    });
  }
  entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
    (true, false) => std::cmp::Ordering::Less,
    (false, true) => std::cmp::Ordering::Greater,
    _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
  });
  json!({ "ok": true, "path": path, "entries": entries })
}

#[tauri::command]
pub async fn pick_markdown_file(app: AppHandle) -> Value {
  use tauri_plugin_dialog::DialogExt;
  let picked = tauri::async_runtime::spawn_blocking(move || {
    app
      .dialog()
      .file()
      .add_filter("Markdown", &["md", "markdown"])
      .blocking_pick_file()
  })
  .await
  .ok()
  .flatten();
  match picked {
    Some(file) => json!({ "ok": true, "path": file.to_string() }),
    None => json!({ "ok": false, "code": "CANCELLED", "message": "未选择文件。" }),
  }
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Value {
  use tauri_plugin_dialog::DialogExt;
  let picked = tauri::async_runtime::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
    .await
    .ok()
    .flatten();
  match picked {
    Some(folder) => json!({ "ok": true, "path": folder.to_string() }),
    None => json!({ "ok": false, "code": "CANCELLED", "message": "未选择文件夹。" }),
  }
}

#[tauri::command]
pub async fn pick_image(app: AppHandle) -> Value {
  use tauri_plugin_dialog::DialogExt;
  let picked = tauri::async_runtime::spawn_blocking(move || {
    app
      .dialog()
      .file()
      .add_filter("图片", &["png", "jpg", "jpeg", "gif", "webp", "bmp"])
      .blocking_pick_file()
  })
  .await
  .ok()
  .flatten();
  match picked {
    Some(file) => json!({ "ok": true, "path": file.to_string() }),
    None => json!({ "ok": false, "code": "CANCELLED", "message": "未选择图片。" }),
  }
}

#[tauri::command]
pub fn load_settings(app: AppHandle) -> Value {
  let settings = settings::load(&app);
  json!({
    "ok": true,
    "settings": settings,
    "portable": settings::is_portable(),
    "configPath": settings::config_location(&app),
  })
}

#[tauri::command]
pub fn save_settings(app: AppHandle, settings_value: Settings) -> Value {
  match settings::save(&app, &settings_value) {
    Ok(()) => json!({ "ok": true }),
    Err(message) => failure("SETTINGS_FAILED", &message),
  }
}

/// Splits a command line into the document it names and the source-mode flag.
/// `main.cpp` read the first non-flag argument as the path and treated
/// `--source` / `--source-mode` as "show the raw markdown", so the same rule
/// applies to the first instance and to a hand-off from a second one.
pub fn request_from_args<I: IntoIterator<Item = String>>(args: I) -> (Option<String>, bool) {
  let mut path = None;
  let mut source = false;
  for arg in args {
    if arg == "--source" || arg == "--source-mode" {
      source = true;
    } else if !arg.starts_with('-') && path.is_none() {
      path = Some(arg);
    }
  }
  (path, source)
}

/// The path handed to the process on the command line, the way the Qt build
/// opened the file it was launched with (a shell association or "Open with").
/// Flags are skipped so a future `--flag` never looks like a document.
#[tauri::command]
pub fn initial_path() -> Value {
  let (path, source) = request_from_args(std::env::args().skip(1));
  json!({ "ok": true, "path": path, "source": source })
}

/// Classifies a path delivered by a drag-and-drop, so the drop handler can pick
/// between "open this document" and "use this folder as the root" the same way
/// the Qt `dropEvent` did with `QFileInfo`.
#[tauri::command]
pub fn path_kind(path: String) -> Value {
  match std::fs::metadata(&path) {
    Ok(meta) if meta.is_dir() => json!({ "ok": true, "kind": "dir" }),
    Ok(_) if file_access::is_markdown_path(Path::new(&path)) => json!({ "ok": true, "kind": "markdown" }),
    Ok(_) => json!({ "ok": true, "kind": "other" }),
    Err(err) => failure("READ_FAILED", &format!("无法读取路径：{err}")),
  }
}

/// Absolute path used to prove the command layer sees the same file the caller
/// means (used by the file tree when a root is relative).
#[tauri::command]
pub fn absolute_path(path: String) -> Value {
  let resolved = std::fs::canonicalize(&path).unwrap_or_else(|_| PathBuf::from(&path));
  json!({ "ok": true, "path": resolved.to_string_lossy() })
}

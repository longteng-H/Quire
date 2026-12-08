//! Appearance and workspace preferences.
//!
//! The Qt build stored these in `QSettings` (`appearance/scheme`,
//! `sidebar/root`, ...).  The WebView build keeps the same names in a JSON file
//! so the meaning of every value is unchanged, and reads the old INI once so a
//! user does not lose their theme and reading metrics on first launch.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

/// One registered knowledge library.  `id` is derived from the root path so the
/// index file name is stable across launches and registration order.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Library {
  pub id: String,
  pub name: String,
  pub root: String,
  pub enabled: bool,
}

impl Default for Library {
  fn default() -> Self {
    Self { id: String::new(), name: String::new(), root: String::new(), enabled: true }
  }
}

impl Library {
  pub fn from_root(root: &str) -> Self {
    let root = root.trim().to_string();
    let name = Path::new(&root)
      .file_name()
      .map(|value| value.to_string_lossy().into_owned())
      .filter(|value| !value.is_empty())
      .unwrap_or_else(|| root.clone());
    Self { id: crate::index::library_id(&root), name, root, enabled: true }
  }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
  pub scheme: String,
  pub accent: String,
  pub body_size: u32,
  /// Thousands, matching the Qt build (`1750` = 1.75).
  pub line_height: u32,
  pub reduced_motion: bool,
  pub measure: String,
  pub tools: bool,
  pub sidebar: bool,
  pub sidebar_tab: String,
  /// The folder the file tree is showing.  Always one of `libraries[].root`
  /// once a library exists; kept separate because the tree can still be opened
  /// on a folder the user has not registered.
  pub root: Option<String>,
  pub libraries: Vec<Library>,
  /// Whether the single `root` has already been turned into a library entry.
  pub libraries_migrated: bool,
  /// Folders and `.md` files the user added to the skills view by hand.  Kept
  /// even when the path is temporarily missing (an unmounted drive), so the
  /// entry comes back when the drive does.
  pub skill_paths: Vec<String>,
  pub geometry: Option<Geometry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Geometry {
  pub width: u32,
  pub height: u32,
  #[serde(default)]
  pub x: i32,
  #[serde(default)]
  pub y: i32,
  /// `QSettings`' `window/geometry` blob carried the maximised flag alongside
  /// the frame rectangle; the JSON store keeps the same two facts apart.
  #[serde(default)]
  pub maximized: bool,
}

impl Default for Settings {
  fn default() -> Self {
    Self {
      scheme: "system".into(),
      accent: "indigo".into(),
      body_size: 16,
      line_height: 1750,
      reduced_motion: false,
      measure: "standard".into(),
      tools: true,
      sidebar: false,
      sidebar_tab: "files".into(),
      root: None,
      libraries: Vec::new(),
      libraries_migrated: false,
      skill_paths: Vec::new(),
      geometry: None,
    }
  }
}

impl Settings {
  /// Clamps every value the same way `theme.h` did, so a hand-edited file
  /// cannot produce an unreadable window.
  pub fn sanitized(mut self) -> Self {
    if !matches!(self.scheme.as_str(), "system" | "light" | "dark") {
      self.scheme = "system".into();
    }
    if !matches!(self.accent.as_str(), "indigo" | "teal" | "violet" | "amber" | "rose") {
      self.accent = "indigo".into();
    }
    if !(13..=22).contains(&self.body_size) {
      self.body_size = 16;
    }
    if !(1300..=2200).contains(&self.line_height) {
      self.line_height = 1750;
    }
    if !matches!(self.measure.as_str(), "narrow" | "standard" | "wide" | "fill") {
      self.measure = "standard".into();
    }
    if !matches!(self.sidebar_tab.as_str(), "files" | "outline" | "library" | "skills") {
      self.sidebar_tab = "files".into();
    }
    // One-time promotion of the single `root` into the library list.  Guarded by
    // a flag rather than by "libraries is empty": otherwise removing the last
    // library in the UI would silently come back on the next launch.
    if !self.libraries_migrated {
      self.libraries_migrated = true;
      if let Some(root) = self.root.as_ref().filter(|value| !value.trim().is_empty()) {
        self.libraries.push(Library::from_root(root));
      }
    }
    let mut seen: Vec<String> = Vec::new();
    self.libraries = self
      .libraries
      .drain(..)
      .filter_map(|mut library| {
        library.root = library.root.trim().to_string();
        if library.root.is_empty() {
          return None;
        }
        library.id = crate::index::library_id(&library.root);
        let key = library.root.to_lowercase();
        if seen.contains(&key) {
          return None;
        }
        seen.push(key);
        if library.name.trim().is_empty() {
          library.name = Library::from_root(&library.root).name;
        }
        Some(library)
      })
      .collect();
    // Manual skill paths: trimmed, de-duplicated case-insensitively.  A path that
    // does not exist right now is still kept — the skills view simply skips it.
    let mut skill_seen: Vec<String> = Vec::new();
    self.skill_paths = self
      .skill_paths
      .drain(..)
      .filter_map(|path| {
        let path = path.trim().to_string();
        if path.is_empty() {
          return None;
        }
        let key = path.to_lowercase().replace('/', "\\");
        if skill_seen.contains(&key) {
          return None;
        }
        skill_seen.push(key);
        Some(path)
      })
      .collect();
    self
  }
}

fn exe_dir() -> Option<PathBuf> {
  std::env::current_exe().ok().and_then(|path| path.parent().map(Path::to_path_buf))
}

/// `portable.txt` next to the executable keeps settings beside the program,
/// exactly like the Qt portable build.
pub fn is_portable() -> bool {
  exe_dir().map(|dir| dir.join("portable.txt").is_file()).unwrap_or(false)
}

fn settings_path(app: &AppHandle) -> PathBuf {
  if is_portable() {
    if let Some(dir) = exe_dir() {
      return dir.join("settings.json");
    }
  }
  app
    .path()
    .app_config_dir()
    .unwrap_or_else(|_| PathBuf::from("."))
    .join("settings.json")
}

pub fn load(app: &AppHandle) -> Settings {
  let path = settings_path(app);
  if let Ok(text) = fs::read_to_string(&path) {
    if let Ok(settings) = serde_json::from_str::<Settings>(&text) {
      return settings.sanitized();
    }
  }
  migrate_from_qt().sanitized()
}

pub fn save(app: &AppHandle, settings: &Settings) -> Result<(), String> {
  let path = settings_path(app);
  if let Some(parent) = path.parent() {
    fs::create_dir_all(parent).map_err(|err| err.to_string())?;
  }
  let text = serde_json::to_string_pretty(settings).map_err(|err| err.to_string())?;
  fs::write(&path, text).map_err(|err| err.to_string())
}

pub fn config_location(app: &AppHandle) -> String {
  settings_path(app).to_string_lossy().into_owned()
}

// --- one-time migration from the Qt build's QSettings INI -------------------

fn qt_ini_path() -> Option<PathBuf> {
  // The Qt portable build kept its `QSettings` beside the program, so an
  // existing portable install is migrated from there; an installed copy went to
  // the registry, which `QSettings` mirrored into this INI.
  if let Some(dir) = exe_dir() {
    let beside = dir.join("Vellora.ini");
    if beside.is_file() {
      return Some(beside);
    }
  }
  let appdata = std::env::var_os("APPDATA")?;
  Some(PathBuf::from(appdata).join("Vellora Contributors").join("Vellora.ini"))
}

fn parse_ini(text: &str) -> HashMap<String, String> {
  let mut values = HashMap::new();
  let mut section = String::new();
  for line in text.lines() {
    let line = line.trim();
    if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
      continue;
    }
    if let Some(name) = line.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')) {
      section = name.trim().to_string();
      continue;
    }
    if let Some((key, value)) = line.split_once('=') {
      let key = key.trim();
      let full = if section.is_empty() { key.to_string() } else { format!("{section}/{key}") };
      // QSettings quotes strings that contain spaces or specials.
      let raw = value.trim();
      let unquoted = raw
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .map(|inner| inner.replace("\\\"", "\"").replace("\\\\", "\\"))
        .unwrap_or_else(|| raw.to_string());
      values.insert(full, unquoted);
    }
  }
  values
}

fn migrate_from_qt() -> Settings {
  let Some(path) = qt_ini_path() else {
    return Settings::default();
  };
  let Ok(text) = fs::read_to_string(path) else {
    return Settings::default();
  };
  let values = parse_ini(&text);
  let mut settings = Settings::default();
  if let Some(value) = values.get("appearance/scheme") {
    settings.scheme = value.clone();
  }
  if let Some(value) = values.get("appearance/accent") {
    settings.accent = value.clone();
  }
  if let Some(value) = values.get("appearance/bodySize").and_then(|v| v.parse::<u32>().ok()) {
    settings.body_size = value;
  }
  if let Some(value) = values.get("appearance/lineHeight").and_then(|v| v.parse::<u32>().ok()) {
    settings.line_height = value;
  }
  if let Some(value) = values.get("appearance/reducedMotion") {
    settings.reduced_motion = matches!(value.as_str(), "true" | "1");
  }
  if let Some(value) = values.get("appearance/measure") {
    settings.measure = value.clone();
  }
  if let Some(value) = values.get("sidebar/tools") {
    settings.tools = matches!(value.as_str(), "true" | "1");
  }
  if let Some(value) = values.get("sidebar/visible") {
    settings.sidebar = matches!(value.as_str(), "true" | "1");
  }
  if let Some(value) = values.get("sidebar/tab") {
    settings.sidebar_tab = value.clone();
  }
  settings.root = values.get("sidebar/root").filter(|v| !v.is_empty()).cloned();
  settings
}

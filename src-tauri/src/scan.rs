//! Recursive folder walking shared by the knowledge index and the skills view.
//!
//! Both features need the same three things — walk a tree, skip the folders that
//! never hold notes, read a file as text without pulling a 40 MB binary into
//! memory — so they live here instead of being written twice with slightly
//! different rules.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Folders whose contents never belong in an index.  A note library that sits
/// above a source tree would otherwise index every README in `node_modules`.
const SKIP_DIRS: &[&str] = &[
  "node_modules",
  "target",
  "dist",
  "build",
  "out",
  "obj",
  "bin",
  "vendor",
  "__pycache__",
  "AppData",
  "Application Data",
  "Program Files",
  "Program Files (x86)",
  "System Volume Information",
  "Windows",
];

/// Depth cap: deep enough for any sane folder layout, shallow enough that a
/// junction loop cannot hang the walk.
const MAX_DEPTH: usize = 40;

pub struct Found {
  pub path: PathBuf,
  pub size: u64,
  pub mtime: u64,
}

pub fn is_markdown(path: &Path) -> bool {
  matches!(
    path.extension().and_then(|value| value.to_str()).map(|value| value.to_ascii_lowercase()),
    Some(ext) if ext == "md" || ext == "markdown"
  )
}

fn mtime_of(meta: &fs::Metadata) -> u64 {
  meta
    .modified()
    .ok()
    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
    .map(|duration| duration.as_secs())
    .unwrap_or(0)
}

/// Markdown files under `root`, newest metadata kept so the caller can decide
/// what changed without reading a byte.
pub fn walk_markdown(root: &Path, limit: usize) -> Vec<Found> {
  let mut found = Vec::new();
  walk_into(root, limit, 0, true, true, &mut found);
  found.sort_by(|a, b| a.path.cmp(&b.path));
  found
}

/// Every file under `root`.  `skip_hidden` is what tells a skill root
/// (`~/.workbuddy/skills`) apart from a note library: the former *is* hidden
/// and its children must be reachable, the latter should ignore `.git`.
pub fn walk_all(root: &Path, limit: usize, skip_hidden: bool) -> Vec<Found> {
  let mut found = Vec::new();
  walk_into(root, limit, 0, false, skip_hidden, &mut found);
  found.sort_by(|a, b| a.path.cmp(&b.path));
  found
}

fn walk_into(
  dir: &Path,
  limit: usize,
  depth: usize,
  only_markdown: bool,
  skip_hidden: bool,
  out: &mut Vec<Found>,
) {
  if out.len() >= limit || depth > MAX_DEPTH {
    return;
  }
  let Ok(entries) = fs::read_dir(dir) else {
    return;
  };
  let mut subdirs: Vec<PathBuf> = Vec::new();
  for entry in entries.flatten() {
    if out.len() >= limit {
      return;
    }
    let name = entry.file_name().to_string_lossy().into_owned();
    if skip_hidden && name.starts_with('.') {
      continue;
    }
    // Symlinks are skipped rather than followed: a folder link back up the tree
    // is the classic way to make a recursive walk never terminate.
    let Ok(file_type) = entry.file_type() else {
      continue;
    };
    if file_type.is_symlink() {
      continue;
    }
    let path = entry.path();
    if file_type.is_dir() {
      if SKIP_DIRS.iter().any(|skip| name.eq_ignore_ascii_case(skip)) {
        continue;
      }
      subdirs.push(path);
    } else if file_type.is_file() {
      if only_markdown && !is_markdown(&path) {
        continue;
      }
      if let Ok(meta) = entry.metadata() {
        out.push(Found { path, size: meta.len(), mtime: mtime_of(&meta) });
      }
    }
  }
  for subdir in subdirs {
    walk_into(&subdir, limit, depth + 1, only_markdown, skip_hidden, out);
  }
}

/// Reads a text file, capped so one giant file cannot stall a rebuild.  The cut
/// is rounded down to a character boundary: slicing UTF-8 mid-character panics.
pub fn read_capped(path: &Path, cap: usize) -> Option<String> {
  let bytes = fs::read(path).ok()?;
  let end = if bytes.len() <= cap {
    bytes.len()
  } else {
    let mut end = cap;
    while end > 0 && (bytes[end] & 0xC0) == 0x80 {
      end -= 1;
    }
    end
  };
  String::from_utf8(bytes[..end].to_vec()).ok()
}

/// Relative path with forward slashes, for display and for link resolution to
/// behave the same on Windows and anywhere else.
pub fn relative_to(root: &Path, path: &Path) -> String {
  path.strip_prefix(root)
    .unwrap_or(path)
    .components()
    .map(|part| part.as_os_str().to_string_lossy().into_owned())
    .collect::<Vec<_>>()
    .join("/")
}

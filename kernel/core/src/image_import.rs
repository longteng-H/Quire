//! Copies a picture the user picked next to the document it is inserted into.
//!
//! A Markdown file may only reference images inside its own folder (see
//! `image_access`), so an image chosen anywhere else has to be brought in. The
//! copy goes to `<document dir>/assets/` and the caller gets the document
//! relative source to write into `![]()`. Nothing is ever overwritten: a name
//! that already exists with different bytes gets a `-1`, `-2` … suffix.

use std::fs;
use std::io::{self, Read, Write};
use std::path::Path;

use crate::image_access::DEFAULT_MAX_MARKDOWN_IMAGE_BYTES;
use crate::types::CommandResult;

const ASSET_DIRECTORY: &str = "assets";

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedImage {
  /// Document relative, forward slashes: what belongs inside `![]()`.
  pub src: String,
  pub name: String,
  pub size: u64,
}

fn mime_for_extension(ext: &str) -> Option<&'static str> {
  match ext.to_ascii_lowercase().as_str() {
    "png" => Some("image/png"),
    "jpg" | "jpeg" => Some("image/jpeg"),
    "gif" => Some("image/gif"),
    "webp" => Some("image/webp"),
    "bmp" => Some("image/bmp"),
    _ => None,
  }
}

/// Filesystem safe name for the copy. Keeps the user's spelling where Windows
/// allows it, and never produces an empty stem or a reserved device name.
fn safe_file_name(source: &Path) -> Option<String> {
  let original = source.file_name()?.to_string_lossy();
  let stem = source.file_stem()?.to_string_lossy();
  let ext = source.extension()?.to_string_lossy().to_ascii_lowercase();
  let mut cleaned: String = stem
    .chars()
    .map(|c| {
      if c.is_control() || matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*') {
        '_'
      } else {
        c
      }
    })
    .collect();
  cleaned = cleaned.trim().trim_end_matches('.').to_string();
  if cleaned.is_empty() {
    cleaned = "image".to_string();
  }
  let device = cleaned.split('.').next().unwrap_or(&cleaned).to_ascii_uppercase();
  if matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL")
    || (device.len() == 4
      && (device.starts_with("COM") || device.starts_with("LPT"))
      && matches!(device.as_bytes()[3], b'1'..=b'9'))
  {
    cleaned = format!("_{cleaned}");
  }
  if cleaned.encode_utf16().count() > 120 {
    cleaned = cleaned.chars().take(120).collect();
  }
  if original.len() > 240 {
    // Pathologically long source names would break the copy on Windows.
    return Some(format!("{cleaned}.{ext}"));
  }
  Some(format!("{cleaned}.{ext}"))
}

fn same_bytes(a: &Path, b: &Path) -> bool {
  let (Ok(one), Ok(two)) = (fs::metadata(a), fs::metadata(b)) else {
    return false;
  };
  if one.len() != two.len() {
    return false;
  }
  let (Ok(mut first), Ok(mut second)) = (fs::File::open(a), fs::File::open(b)) else {
    return false;
  };
  let mut left = Vec::new();
  let mut right = Vec::new();
  first.read_to_end(&mut left).is_ok() && second.read_to_end(&mut right).is_ok() && left == right
}

fn copy_into(directory: &Path, name: &str, source: &Path, size: u64) -> io::Result<(String, u64)> {
  let stem = Path::new(name).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
  let ext = Path::new(name).extension().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
  for index in 0..=999u32 {
    let candidate = if index == 0 {
      name.to_string()
    } else if ext.is_empty() {
      format!("{stem}-{index}")
    } else {
      format!("{stem}-{index}.{ext}")
    };
    let target = directory.join(&candidate);
    match fs::symlink_metadata(&target) {
      Ok(_) => {
        // Re-inserting the same picture must not pile up copies.
        if same_bytes(&target, source) {
          return Ok((candidate, size));
        }
        continue;
      }
      Err(error) if error.kind() == io::ErrorKind::NotFound => {}
      Err(error) => return Err(error),
    }
    let mut input = fs::File::open(source)?;
    let mut output = fs::OpenOptions::new().write(true).create_new(true).open(&target)?;
    let copied = io::copy(&mut input, &mut output)?;
    output.flush()?;
    drop(output);
    return Ok((candidate, copied));
  }
  Err(io::Error::new(io::ErrorKind::AlreadyExists, "too many copies with the same name"))
}

/// Copies `source_path` into the document's `assets/` folder.
pub fn import_image(document_path: &str, source_path: &str) -> CommandResult<ImportedImage> {
  let document = document_path.trim();
  let source_text = source_path.trim();
  if document.is_empty() || source_text.is_empty() {
    return CommandResult::failure("INVALID_ARGUMENT", "图片导入路径无效。");
  }
  let document = Path::new(document);
  let source = Path::new(source_text);
  if !source.is_absolute() {
    return CommandResult::failure("INVALID_ARGUMENT", "请选择一张本地图片。");
  }
  let Some(extension) = source.extension().and_then(|value| value.to_str()) else {
    return CommandResult::failure("UNSUPPORTED_IMAGE_TYPE", "不支持该图片类型。");
  };
  if mime_for_extension(extension).is_none() {
    return CommandResult::failure("UNSUPPORTED_IMAGE_TYPE", "仅支持 PNG、JPEG、GIF、WebP 或 BMP 图片。");
  }
  let metadata = match fs::metadata(source) {
    Ok(metadata) if metadata.is_file() => metadata,
    Ok(_) => return CommandResult::failure("NOT_A_FILE", "选择的路径不是图片文件。"),
    Err(_) => return CommandResult::failure("NOT_FOUND", "找不到所选的图片。"),
  };
  if metadata.len() == 0 {
    return CommandResult::failure("EMPTY_IMAGE", "图片文件是空的。");
  }
  if metadata.len() > DEFAULT_MAX_MARKDOWN_IMAGE_BYTES {
    return CommandResult::failure("IMAGE_TOO_LARGE", "图片超过 10 MB，请压缩后再插入。");
  }
  let Some(document_directory) = document.parent().filter(|dir| !dir.as_os_str().is_empty()) else {
    return CommandResult::failure("INVALID_ARGUMENT", "文档路径无效。");
  };
  if !document_directory.is_absolute() {
    return CommandResult::failure("INVALID_ARGUMENT", "文档路径必须是绝对路径。");
  }
  let Some(name) = safe_file_name(source) else {
    return CommandResult::failure("INVALID_ARGUMENT", "无法从文件名生成图片名。");
  };
  let assets = document_directory.join(ASSET_DIRECTORY);
  if let Err(error) = fs::create_dir(&assets) {
    if error.kind() != io::ErrorKind::AlreadyExists {
      return CommandResult::failure("IMPORT_FAILED", format!("无法创建图片文件夹：{error}"));
    }
  }
  // A file that already sits in `assets/` is referenced in place.
  if let (Ok(directory), Ok(file)) = (fs::canonicalize(&assets), fs::canonicalize(source)) {
    if file.parent() == Some(directory.as_path()) {
      return match fs::metadata(&file) {
        Ok(own) => {
          let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(name);
          CommandResult::success(ImportedImage {
            src: format!("{ASSET_DIRECTORY}/{name}"),
            name,
            size: own.len(),
          })
        }
        Err(error) => CommandResult::failure("IMPORT_FAILED", format!("无法读取图片：{error}")),
      };
    }
  }
  match copy_into(&assets, &name, source, metadata.len()) {
    Ok((name, size)) => CommandResult::success(ImportedImage {
      src: format!("{ASSET_DIRECTORY}/{name}"),
      name,
      size,
    }),
    Err(error) => CommandResult::failure("IMPORT_FAILED", format!("无法复制图片：{error}")),
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::path::PathBuf;

  fn temp_dir(tag: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("vellora-import-{tag}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&path);
    fs::create_dir_all(&path).unwrap();
    path
  }

  #[test]
  fn copies_into_assets_and_reuses_identical_bytes() {
    let root = temp_dir("copy");
    let document = root.join("note.md");
    fs::write(&document, "# note\n").unwrap();
    let picture = root.join("shot.png");
    fs::write(&picture, b"\x89PNG first").unwrap();
    let document_text = document.to_string_lossy().into_owned();
    let picture_text = picture.to_string_lossy().into_owned();

    let first = import_image(&document_text, &picture_text).into_result().unwrap();
    assert_eq!(first.src, "assets/shot.png");
    assert!(root.join("assets/shot.png").is_file());

    let again = import_image(&document_text, &picture_text).into_result().unwrap();
    assert_eq!(again.src, "assets/shot.png");

    fs::write(&picture, b"\x89PNG second").unwrap();
    let renamed = import_image(&document_text, &picture_text).into_result().unwrap();
    assert_eq!(renamed.src, "assets/shot-1.png");
    let _ = fs::remove_dir_all(&root);
  }

  #[test]
  fn rejects_unsupported_and_oversized_sources() {
    let root = temp_dir("reject");
    let document = root.join("note.md");
    fs::write(&document, "").unwrap();
    let text = root.join("note.txt");
    fs::write(&text, b"x").unwrap();
    let result = import_image(
      &document.to_string_lossy(),
      &text.to_string_lossy(),
    )
    .into_result();
    assert_eq!(result.unwrap_err().code, "UNSUPPORTED_IMAGE_TYPE");
    let _ = fs::remove_dir_all(&root);
  }
}

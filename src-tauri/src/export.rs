//! Export targets that need the native side: the save dialog, writing a
//! generated `.docx`, and WebView2's own page printer.
//!
//! PDF is produced by `ICoreWebView2_7::PrintToPdf` rather than by rasterising
//! the page: the text stays selectable, the file stays small, and the page box
//! comes from the same numbers the dialog shows. The frontend switches the
//! window into its print stylesheet before calling, so what is printed is the
//! document column only.

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::AppHandle;

fn failure(code: &str, message: &str) -> Value {
  json!({ "ok": false, "code": code, "message": message })
}

/// Page geometry in millimetres. `width_mm`/`height_mm` always describe the
/// portrait box; `landscape` rotates it, which is how Word stores it too —
/// otherwise a 297×210 entry would print as a portrait A4.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSetup {
  pub width_mm: f64,
  pub height_mm: f64,
  pub margin_mm: f64,
  pub landscape: bool,
}

#[tauri::command]
pub async fn pick_export_path(
  app: AppHandle,
  file_name: String,
  extension: String,
  directory: String,
) -> Value {
  use tauri_plugin_dialog::DialogExt;
  let filter_name = match extension.as_str() {
    "pdf" => "PDF 文档",
    "docx" => "Word 文档",
    _ => "文件",
  }
  .to_string();
  let extension = extension.trim_start_matches('.').to_string();
  let picked = tauri::async_runtime::spawn_blocking(move || {
    let mut builder = app
      .dialog()
      .file()
      .set_file_name(file_name)
      .add_filter(filter_name, &[extension.as_str()]);
    if !directory.is_empty() {
      builder = builder.set_directory(directory);
    }
    builder.blocking_save_file()
  })
  .await
  .ok()
  .flatten();
  match picked {
    Some(file) => json!({ "ok": true, "path": file.to_string() }),
    None => failure("CANCELLED", "未选择保存位置。"),
  }
}

/// Writes the bytes the frontend packed. The `.docx` is a zip, so it crosses the
/// bridge as base64 — the core has no opinion about Word files.
#[tauri::command]
pub fn export_docx(path: String, data: String) -> Value {
  use base64::Engine;
  let bytes = match base64::engine::general_purpose::STANDARD.decode(data.as_bytes()) {
    Ok(bytes) => bytes,
    Err(_) => return failure("EXPORT_FAILED", "生成的文档数据不完整。"),
  };
  match std::fs::write(&path, &bytes) {
    Ok(()) => json!({ "ok": true, "path": path, "bytes": bytes.len() }),
    Err(error) => failure("EXPORT_FAILED", &format!("无法写入文件：{error}")),
  }
}

#[tauri::command]
pub async fn export_pdf(window: tauri::WebviewWindow, path: String, page: PageSetup) -> Value {
  match print_to_pdf(&window, &path, &page) {
    Ok(()) => json!({ "ok": true, "path": path }),
    Err(message) => failure("EXPORT_FAILED", &message),
  }
}

#[cfg(windows)]
fn print_to_pdf(
  window: &tauri::WebviewWindow,
  path: &str,
  page: &PageSetup,
) -> Result<(), String> {
  use std::sync::mpsc;
  use std::time::Duration;

  // `with_webview` posts to the UI thread when it is called from elsewhere and
  // returns immediately, so the result has to be waited for explicitly.
  let (sender, receiver) = mpsc::channel();
  let target = path.to_string();
  let setup = page.clone();
  window
    .with_webview(move |webview| {
      let _ = sender.send(ui_thread_print(&webview, &target, &setup));
    })
    .map_err(|error| format!("无法访问 WebView：{error}"))?;

  receiver
    .recv_timeout(Duration::from_secs(180))
    .map_err(|_| "打印超时，未生成文件。".to_string())?
}

#[cfg(windows)]
fn ui_thread_print(
  webview: &tauri::webview::PlatformWebview,
  path: &str,
  page: &PageSetup,
) -> Result<(), String> {
  use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Environment6, ICoreWebView2_2, ICoreWebView2_7,
    COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE, COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT,
  };
  use webview2_com::PrintToPdfCompletedHandler;
  use windows_core::{Interface, HSTRING};

  let inches = |millimetres: f64| millimetres / 25.4;
  unsafe {
    let core = webview
      .controller()
      .CoreWebView2()
      .map_err(|error| format!("无法访问 WebView2：{error}"))?;
    let environment = core
      .cast::<ICoreWebView2_2>()
      .map_err(|_| "当前 WebView2 运行时太旧，无法读取打印环境。".to_string())?
      .Environment()
      .map_err(|error| format!("无法访问 WebView2 环境：{error}"))?;
    let settings = environment
      .cast::<ICoreWebView2Environment6>()
      .map_err(|_| "当前 WebView2 运行时太旧，无法设置纸张尺寸。".to_string())?
      .CreatePrintSettings()
      .map_err(|error| format!("无法创建设置：{error}"))?;
    // The page box is the physical sheet; WebView2 subtracts the margins itself,
    // so the print stylesheet must keep its own margins at zero.
    settings
      .SetPageWidth(inches(page.width_mm))
      .map_err(|error| format!("纸张宽度无效：{error}"))?;
    settings
      .SetPageHeight(inches(page.height_mm))
      .map_err(|error| format!("纸张高度无效：{error}"))?;
    let margin = inches(page.margin_mm);
    settings
      .SetMarginTop(margin)
      .map_err(|error| format!("页边距无效：{error}"))?;
    settings
      .SetMarginBottom(margin)
      .map_err(|error| format!("页边距无效：{error}"))?;
    settings
      .SetMarginLeft(margin)
      .map_err(|error| format!("页边距无效：{error}"))?;
    settings
      .SetMarginRight(margin)
      .map_err(|error| format!("页边距无效：{error}"))?;
    settings
      .SetOrientation(if page.landscape {
        COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE
      } else {
        COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT
      })
      .map_err(|error| format!("方向无效：{error}"))?;
    // Backgrounds carry code blocks, quote bars and table header fills; headers
    // and footers would print the local path and a page counter nobody asked for.
    let _ = settings.SetShouldPrintBackgrounds(true);
    let _ = settings.SetShouldPrintHeaderAndFooter(false);
    let _ = settings.SetScaleFactor(1.0);

    let printer = core
      .cast::<ICoreWebView2_7>()
      .map_err(|_| "当前 WebView2 运行时太旧，不支持导出 PDF。".to_string())?;
    let file = HSTRING::from(path);
    PrintToPdfCompletedHandler::wait_for_async_operation(
      Box::new(move |handler| {
        printer
          .PrintToPdf(&file, &settings, &handler)
          .map_err(webview2_com::Error::from)
      }),
      Box::new(|code, succeeded| {
        // The HRESULT argument arrives pre-converted; a failure there is the
        // reason the file never appeared.
        code?;
        if succeeded {
          Ok(())
        } else {
          Err(windows_core::Error::from_hresult(windows_core::HRESULT(
            0x8000_4005u32 as i32,
          )))
        }
      }),
    )
    .map_err(|error| format!("打印失败：{error}"))
  }
}

#[cfg(not(windows))]
fn print_to_pdf(
  _window: &tauri::WebviewWindow,
  _path: &str,
  _page: &PageSetup,
) -> Result<(), String> {
  Err("当前平台不支持导出 PDF。".to_string())
}

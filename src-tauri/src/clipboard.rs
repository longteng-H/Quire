//! Clipboard access for the editor's own context menu.
//!
//! A web page cannot read the clipboard without a permission prompt, and the
//! WebView's native menu is the one thing a themed menu must replace. Reading
//! and writing `CF_UNICODETEXT` here keeps cut / copy / paste working from the
//! menu without pulling in another plugin.

use serde_json::{json, Value};

#[cfg(windows)]
mod win {
  use windows_sys::Win32::Foundation::{GlobalFree, HGLOBAL};
  use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    SetClipboardData,
  };
  use windows_sys::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
  };
  use windows_sys::Win32::System::Ole::CF_UNICODETEXT;

  /// Another process can hold the clipboard for a few milliseconds, which is
  /// what `OpenClipboard` reports as a failure rather than an error code.
  fn open() -> bool {
    for _ in 0..10 {
      // SAFETY: the null owner window is what a window-less reader passes; the
      // clipboard is released again in the same function.
      if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
        return true;
      }
      std::thread::sleep(std::time::Duration::from_millis(15));
    }
    false
  }

  pub fn read() -> Option<String> {
    if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT as u32) } == 0 {
      return Some(String::new());
    }
    if !open() {
      return None;
    }
    let handle = unsafe { GetClipboardData(CF_UNICODETEXT as u32) };
    let mut text = None;
    if !handle.is_null() {
      let size = unsafe { GlobalSize(handle as HGLOBAL) };
      let ptr = unsafe { GlobalLock(handle as HGLOBAL) };
      if !ptr.is_null() && size >= 2 {
        let units = size / 2;
        let slice = unsafe { std::slice::from_raw_parts(ptr as *const u16, units) };
        let end = slice.iter().position(|unit| *unit == 0).unwrap_or(units);
        text = Some(String::from_utf16_lossy(&slice[..end]));
        unsafe { GlobalUnlock(handle as HGLOBAL) };
      }
    }
    unsafe { CloseClipboard() };
    Some(text.unwrap_or_default())
  }

  pub fn write(text: &str) -> bool {
    if !open() {
      return false;
    }
    unsafe { EmptyClipboard() };
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let handle = unsafe { GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2) };
    let mut ok = false;
    if !handle.is_null() {
      let ptr = unsafe { GlobalLock(handle) };
      if !ptr.is_null() {
        unsafe {
          std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr as *mut u16, wide.len());
          GlobalUnlock(handle);
        }
        // The system owns the block once SetClipboardData succeeds.
        ok = !unsafe { SetClipboardData(CF_UNICODETEXT as u32, handle) }.is_null();
      }
      if !ok {
        unsafe { GlobalFree(handle) };
      }
    }
    unsafe { CloseClipboard() };
    ok
  }
}

#[cfg(windows)]
#[tauri::command]
pub fn read_clipboard() -> Value {
  match win::read() {
    Some(text) => json!({ "ok": true, "text": text }),
    None => json!({ "ok": false, "code": "CLIPBOARD", "message": "剪贴板被其他程序占用" }),
  }
}

#[cfg(not(windows))]
#[tauri::command]
pub fn read_clipboard() -> Value {
  json!({ "ok": true, "text": "" })
}

#[cfg(windows)]
#[tauri::command]
pub fn write_clipboard(text: String) -> Value {
  if win::write(&text) {
    json!({ "ok": true })
  } else {
    json!({ "ok": false, "code": "CLIPBOARD", "message": "无法写入剪贴板" })
  }
}

#[cfg(not(windows))]
#[tauri::command]
pub fn write_clipboard(_text: String) -> Value {
  json!({ "ok": false, "code": "CLIPBOARD", "message": "不支持的系统" })
}

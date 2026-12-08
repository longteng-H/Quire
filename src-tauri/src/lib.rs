mod clipboard;
mod commands;
mod export;
mod index;
mod library;
mod plan;
mod scan;
mod skills;
mod settings;
mod state;

use state::AppState;
use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    // Registered first so a second launch is intercepted before any window or
    // plugin work happens; it is the replacement for the `QLocalServer` that the
    // Qt build used to forward the path and the source-mode flag.
    .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
      // `argv` still carries the executable as its first element; only the
      // arguments after it describe the request.
      let (path, source) = commands::request_from_args(argv.into_iter().skip(1));
      if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
      }
      // Only the request travels; the frontend decides whether the open can go
      // ahead, because an unsaved draft still has to be confirmed first.
      let _ = app.emit(
        "vellora://handoff",
        serde_json::json!({ "path": path, "source": source }),
      );
    }))
    .plugin(tauri_plugin_dialog::init())
    .manage(AppState::default())
    .setup(|app| {
      let settings = settings::load(app.handle());
      let width = settings
        .geometry
        .as_ref()
        .map(|geometry| geometry.width.max(640) as f64)
        .unwrap_or(820.0);
      let height = settings
        .geometry
        .as_ref()
        .map(|geometry| geometry.height.max(400) as f64)
        .unwrap_or(900.0);
      // Created hidden so the saved geometry lands in logical units before the
      // first paint; the builder's own size is physical and would double-scale.
      let window = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
        .title("Quire")
        .min_inner_size(640.0, 400.0)
        .resizable(true)
        .visible(false)
        .build()?;
      let _ = window.set_size(tauri::LogicalSize::new(width, height));
      if let Some(geometry) = settings.geometry.as_ref() {
        if geometry.x != 0 || geometry.y != 0 {
          let _ = window.set_position(tauri::LogicalPosition::new(
            geometry.x as f64,
            geometry.y as f64,
          ));
        } else {
          let _ = window.center();
        }
        // Applied after the frame so the restored normal size is what an
        // un-maximise returns to, which is how `restoreGeometry` behaves.
        if geometry.maximized {
          let _ = window.maximize();
        }
      } else {
        let _ = window.center();
      }
      let _ = window.show();
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      commands::version,
      commands::open_document,
      commands::plan_for,
      commands::save_document,
      commands::splice_segments,
      commands::commit_edits,
      commands::serialize_blocks,
      commands::stat_image,
      commands::resolve_image,
      commands::import_image,
      commands::inspect_link,
      commands::open_link,
      commands::open_external,
      commands::rename_entry,
      commands::create_markdown,
      commands::remove_empty_markdown,
      commands::inspect_move,
      commands::move_entry,
      commands::inspect_delete,
      commands::delete_entry,
      commands::list_directory,
      commands::pick_markdown_file,
      commands::pick_folder,
      commands::pick_image,
      commands::load_settings,
      commands::save_settings,
      commands::path_kind,
      commands::initial_path,
      commands::absolute_path,
      export::pick_export_path,
      export::export_docx,
      export::export_pdf,
      library::index_status,
      library::index_rebuild,
      library::index_search,
      library::index_backlinks,
      library::add_library,
      library::remove_library,
      library::rename_library,
      skills::list_skills,
      skills::list_skill_files,
      skills::read_skill,
      skills::save_skill,
      clipboard::read_clipboard,
      clipboard::write_clipboard,
    ])
    .run(tauri::generate_context!())
    .expect("error while running Quire");
}

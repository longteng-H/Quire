use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use vellora_core::session::SessionState;

use crate::index::LibraryIndex;

/// Process-wide state shared by every command.
///
/// `SessionState` is the frozen core's own type: it serializes disk reads with
/// saves and tracks which document may be saved or used as a link base.  Keeping
/// it here means the WebView shell cannot bypass those rules.
pub struct AppState {
  pub session: SessionState,
  /// Built indexes, keyed by library id.  Held as `Arc` so a search can clone a
  /// reference and release the lock: verification reads files, and holding the
  /// mutex across that IO would stall every other command.
  pub indexes: Mutex<HashMap<String, Arc<LibraryIndex>>>,
}

impl Default for AppState {
  fn default() -> Self {
    Self { session: SessionState::default(), indexes: Mutex::new(HashMap::new()) }
  }
}

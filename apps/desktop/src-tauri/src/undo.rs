//! One transient edit. Never publish transcript text to unrelated windows.
use crate::{injection::InsertionTarget, session::undo_notice};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const LIFETIME: Duration = Duration::from_secs(120);
struct Edit {
    original: String,
    #[cfg(target_os = "macos")]
    target: InsertionTarget,
    #[cfg(target_os = "macos")]
    inserted: String,
    at: Instant,
}
#[derive(Default)]
pub struct LastEdit(Mutex<Option<Arc<Edit>>>);

pub fn clear(app: &AppHandle) {
    if let Ok(mut edit) = app.state::<LastEdit>().0.lock() {
        *edit = None;
    }
}

pub fn remember(
    app: &AppHandle,
    _target: &InsertionTarget,
    _inserted: &str,
    original: Option<String>,
) {
    clear(app);
    let Some(original) = original else { return };
    let item = Arc::new(Edit {
        original,
        at: Instant::now(),
        #[cfg(target_os = "macos")]
        target: _target.clone(),
        #[cfg(target_os = "macos")]
        inserted: _inserted.to_owned(),
    });
    let weak = Arc::downgrade(&item);
    if let Ok(mut edit) = app.state::<LastEdit>().0.lock() {
        *edit = Some(item);
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(LIFETIME).await;
        if let Some(expired) = weak.upgrade() {
            forget(&app, &expired);
        }
    });
}

fn forget(app: &AppHandle, item: &Arc<Edit>) {
    if let Ok(mut edit) = app.state::<LastEdit>().0.lock() {
        if edit.as_ref().is_some_and(|entry| Arc::ptr_eq(entry, item)) {
            *edit = None;
        }
    }
}

fn latest(app: &AppHandle) -> Option<Arc<Edit>> {
    let edit = app
        .state::<LastEdit>()
        .0
        .lock()
        .ok()?
        .clone()
        .filter(|e| e.at.elapsed() < LIFETIME);
    if edit.is_none() {
        undo_notice(app, "No recent cleanup", false);
    }
    edit
}

pub fn copy(app: &AppHandle) {
    let Some(edit) = latest(app) else {
        return;
    };
    let ok = arboard::Clipboard::new()
        .and_then(|mut c| c.set_text(edit.original.clone()))
        .is_ok();
    undo_notice(app, if ok { "Original copied" } else { "Copy failed" }, ok);
}

#[cfg(target_os = "macos")]
pub fn restore(app: &AppHandle) {
    let Some(edit) = latest(app) else {
        return;
    };
    if crate::injection::restore_original(
        &edit.target,
        &edit.inserted,
        &format!("{} ", edit.original),
    ) {
        forget(app, &edit);
        undo_notice(app, "Original restored", true);
    } else {
        undo_notice(app, "Use Copy original", false);
    }
}

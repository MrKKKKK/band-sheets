//! The performance panel in a second window (D5-3c, #231; canvas
//! 「ICE デスクトップUI案」 › Popout): the session mode's viewer, put beside
//! SYNCROOM or on a second monitor. The page is the same web app at
//! `#/popout`; the two windows talk over a `BroadcastChannel` (same origin),
//! so these commands only open, place and close the window (`panel.rs`).

use tauri::{AppHandle, State};

use crate::panel::{PanelSettings, Panels};

#[tauri::command(async)]
pub fn popout_open(app: AppHandle, panels: State<'_, Panels>) -> Result<(), String> {
    panels.popout.open(&app, |p| &p.popout).map(|_| ())
}

#[tauri::command(async)]
pub fn popout_close(app: AppHandle, panels: State<'_, Panels>) -> Result<(), String> {
    panels.popout.close(&app)
}

#[tauri::command]
pub fn popout_is_open(app: AppHandle, panels: State<'_, Panels>) -> bool {
    panels.popout.is_open(&app)
}

#[tauri::command]
pub fn popout_settings(app: AppHandle, panels: State<'_, Panels>) -> PanelSettings {
    panels.popout.settings(&app)
}

#[tauri::command(async)]
pub fn popout_set_on_top(
    app: AppHandle,
    panels: State<'_, Panels>,
    on: bool,
) -> Result<(), String> {
    panels.popout.set_on_top(&app, on)
}

#[tauri::command(async)]
pub fn popout_set_fullscreen(
    app: AppHandle,
    panels: State<'_, Panels>,
    on: bool,
) -> Result<(), String> {
    panels.popout.set_fullscreen(&app, on)
}

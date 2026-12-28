//! The MIDI visualizer's window (#315, docs/midi-visualizer-design.md §4):
//! the same web app at `#/visualizer`, which reads the instrument through
//! the `midi_play_*` commands itself. These commands open, place and close
//! the window (`panel.rs`).

use tauri::{AppHandle, Manager, State, WindowEvent};

use crate::midi::Midi;
use crate::panel::{PanelSettings, Panels};

#[tauri::command(async)]
pub fn visualizer_open(app: AppHandle, panels: State<'_, Panels>) -> Result<(), String> {
    if let Some(window) = panels.visualizer.open(&app, |p| &p.visualizer)? {
        // Nobody listens once the window is gone.
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                app.state::<Midi>().play_close();
            }
        });
    }
    Ok(())
}

#[tauri::command]
pub fn visualizer_settings(app: AppHandle, panels: State<'_, Panels>) -> PanelSettings {
    panels.visualizer.settings(&app)
}

#[tauri::command(async)]
pub fn visualizer_set_on_top(
    app: AppHandle,
    panels: State<'_, Panels>,
    on: bool,
) -> Result<(), String> {
    panels.visualizer.set_on_top(&app, on)
}

#[tauri::command(async)]
pub fn visualizer_set_fullscreen(
    app: AppHandle,
    panels: State<'_, Panels>,
    on: bool,
) -> Result<(), String> {
    panels.visualizer.set_fullscreen(&app, on)
}

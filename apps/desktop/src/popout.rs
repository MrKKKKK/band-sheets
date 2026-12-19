//! The performance panel in a second window (D5-3c, #231; canvas
//! 「ICE デスクトップUI案」 › Popout): the session mode's viewer, put beside
//! SYNCROOM or on a second monitor. The page is the same web app at
//! `#/popout`; the two windows talk over a `BroadcastChannel` (same origin),
//! so these commands only open, place and close the window.
//!
//! Where it was and 「常に手前」 are this installation's, kept in
//! `popout.json` in the app config folder (next to `sync.json`), written
//! through a temp name when it moves or changes size (at most every
//! `SAVE_EVERY`) and when it closes.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, Position, Size, State, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};

/// The window's label (also in `capabilities/default.json`).
pub const LABEL: &str = "popout";
const SAVE_EVERY: Duration = Duration::from_millis(500);
const DEFAULT_WIDTH: f64 = 900.0;
const DEFAULT_HEIGHT: f64 = 700.0;

/// What is remembered, in physical pixels (the monitor it was on decides
/// the scale; restoring physical pixels puts it back on the same spot).
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default)]
    pub on_top: bool,
}

/// What the page reads (`popout_settings`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PopoutSettings {
    on_top: bool,
    /// The window is full screen now (whoever made it so).
    fullscreen: bool,
}

pub struct Popout {
    file: Option<PathBuf>,
    placement: Mutex<Placement>,
    saved: Mutex<Option<Instant>>,
}

pub fn state(config_dir: Option<PathBuf>) -> Popout {
    let file = config_dir.map(|d| d.join("popout.json"));
    let placement = file
        .as_ref()
        .and_then(|f| std::fs::read_to_string(f).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    Popout {
        file,
        placement: Mutex::new(placement),
        saved: Mutex::new(None),
    }
}

impl Popout {
    fn placement(&self) -> Placement {
        *self.placement.lock().unwrap()
    }

    fn change(&self, f: impl FnOnce(&mut Placement)) {
        f(&mut self.placement.lock().unwrap());
    }

    /// Writes `popout.json`; `force` = also within `SAVE_EVERY` of the last.
    fn save(&self, force: bool) {
        let Some(file) = &self.file else { return };
        {
            let mut saved = self.saved.lock().unwrap();
            if !force && saved.is_some_and(|at| at.elapsed() < SAVE_EVERY) {
                return;
            }
            *saved = Some(Instant::now());
        }
        let text = match serde_json::to_string(&self.placement()) {
            Ok(text) => text,
            Err(_) => return,
        };
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = file.with_extension("json.tmp");
        if std::fs::write(&tmp, text).is_ok() {
            let _ = std::fs::rename(&tmp, file);
        }
    }
}

/// How far above a monitor's top a window may start: Windows puts the
/// invisible resize border of a window snapped to the top there (~8 px).
const TOP_SLACK: i32 = 16;

/// Whether a window at `p` would show on one of `monitors` (position and
/// size of each, physical): at least 100 × 50 px of its top-left part, its
/// title bar not above the monitor (but for the border).
pub fn visible_on(p: &Placement, monitors: &[(i32, i32, u32, u32)]) -> bool {
    let (Some(x), Some(y)) = (p.x, p.y) else {
        return false;
    };
    let (left, top) = (x.saturating_add(100), y.saturating_add(50));
    monitors.iter().any(|&(mx, my, mw, mh)| {
        let right = mx.saturating_add(i32::try_from(mw).unwrap_or(i32::MAX));
        let bottom = my.saturating_add(i32::try_from(mh).unwrap_or(i32::MAX));
        left > mx && left < right && y >= my.saturating_sub(TOP_SLACK) && top < bottom
    })
}

/// Full screen, maximized or minimized: not where the window goes.
fn not_its_place(window: &tauri::WebviewWindow) -> bool {
    window.is_fullscreen().unwrap_or(false)
        || window.is_maximized().unwrap_or(false)
        || window.is_minimized().unwrap_or(false)
}

fn remember(app: &AppHandle, event: &WindowEvent) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let popout = app.state::<Popout>();
    match event {
        WindowEvent::Moved(pos) => {
            if not_its_place(&window) {
                return;
            }
            popout.change(|p| {
                p.x = Some(pos.x);
                p.y = Some(pos.y);
            });
            popout.save(false);
        }
        WindowEvent::Resized(size) => {
            if not_its_place(&window) || size.width == 0 || size.height == 0 {
                return;
            }
            popout.change(|p| {
                p.width = Some(size.width);
                p.height = Some(size.height);
            });
            popout.save(false);
        }
        WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed => popout.save(true),
        _ => {}
    }
}

/// Opens the panel's window, or brings it to the front when it is open.
/// Async: building a window inside a synchronous command deadlocks on
/// Windows.
#[tauri::command(async)]
pub fn popout_open(app: AppHandle, popout: State<'_, Popout>) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        return window.set_focus().map_err(|e| e.to_string());
    }
    let p = popout.placement();
    let window =
        WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("index.html#/popout".into()))
            .title("ICE · 演奏パネル")
            .inner_size(DEFAULT_WIDTH, DEFAULT_HEIGHT)
            .min_inner_size(480.0, 360.0)
            .always_on_top(p.on_top)
            .visible(false)
            .build()
            .map_err(|e| e.to_string())?;
    let monitors: Vec<_> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let (pos, size) = (m.position(), m.size());
            (pos.x, pos.y, size.width, size.height)
        })
        .collect();
    let size = |window: &tauri::WebviewWindow| {
        if let (Some(width), Some(height)) = (p.width, p.height) {
            let _ = window.set_size(Size::Physical(PhysicalSize::new(width, height)));
        }
    };
    if visible_on(&p, &monitors) {
        // The position first: moving to a monitor of another scale rescales
        // the window, which would change a size set before.
        let (x, y) = (p.x.unwrap_or(0), p.y.unwrap_or(0));
        let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, y)));
        size(&window);
    } else {
        size(&window);
        let _ = window.center();
    }
    let handle = app.clone();
    window.on_window_event(move |event| remember(&handle, event));
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

/// Closes the panel's window (the main window shows the viewer again).
#[tauri::command(async)]
pub fn popout_close(app: AppHandle) -> Result<(), String> {
    match app.get_webview_window(LABEL) {
        Some(window) => window.close().map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

#[tauri::command]
pub fn popout_is_open(app: AppHandle) -> bool {
    app.get_webview_window(LABEL).is_some()
}

#[tauri::command]
pub fn popout_settings(app: AppHandle, popout: State<'_, Popout>) -> PopoutSettings {
    PopoutSettings {
        on_top: popout.placement().on_top,
        fullscreen: app
            .get_webview_window(LABEL)
            .and_then(|w| w.is_fullscreen().ok())
            .unwrap_or(false),
    }
}

/// 「常に手前」: kept for the next time it opens.
#[tauri::command(async)]
pub fn popout_set_on_top(
    app: AppHandle,
    popout: State<'_, Popout>,
    on: bool,
) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        window.set_always_on_top(on).map_err(|e| e.to_string())?;
    }
    popout.change(|p| p.on_top = on);
    popout.save(true);
    Ok(())
}

/// 「全画面」 (not remembered).
#[tauri::command(async)]
pub fn popout_set_fullscreen(app: AppHandle, on: bool) -> Result<(), String> {
    match app.get_webview_window(LABEL) {
        Some(window) => window.set_fullscreen(on).map_err(|e| e.to_string()),
        None => Err("演奏パネルの窓が開いていません".into()),
    }
}

/// The main window closing takes the panel with it (and so saves where it
/// was).
pub fn main_closing(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placement_reads_what_it_wrote_and_missing_fields() {
        let p = Placement {
            x: Some(-1800),
            y: Some(40),
            width: Some(900),
            height: Some(700),
            on_top: true,
        };
        let text = serde_json::to_string(&p).unwrap();
        assert_eq!(serde_json::from_str::<Placement>(&text).unwrap(), p);
        assert_eq!(
            serde_json::from_str::<Placement>("{}").unwrap(),
            Placement::default()
        );
    }

    #[test]
    fn a_window_off_every_monitor_is_not_put_back_there() {
        let monitors = [(0, 0, 1920, 1080), (-1920, 0, 1920, 1080)];
        let at = |x, y| Placement {
            x: Some(x),
            y: Some(y),
            ..Placement::default()
        };
        assert!(visible_on(&at(100, 100), &monitors));
        assert!(visible_on(&at(-1800, 40), &monitors));
        assert!(!visible_on(&at(4000, 100), &monitors));
        assert!(!visible_on(&at(100, 2000), &monitors));
        assert!(!visible_on(&Placement::default(), &monitors));
        // Snapped to the top: its border is a little above the monitor.
        assert!(visible_on(&at(-8, -8), &monitors));
        assert!(!visible_on(&at(100, -40), &monitors));
        assert!(!visible_on(&at(i32::MAX, i32::MAX), &monitors));
    }
}

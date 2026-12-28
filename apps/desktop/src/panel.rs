//! The app's extra windows: the performance panel (`popout.rs`) and the MIDI
//! visualizer (`visualizer.rs`). Each shows the same web app at its own
//! route; this file opens, places and closes them.
//!
//! Where a window was, whether it was maximized and 「常に手前」 are this
//! installation's, kept in a file per window in the app config folder (next
//! to `sync.json`), written through a temp name `SETTLE` after it stops
//! moving or changing size, and when it closes.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

/// What tells one window from another.
pub struct Kind {
    /// The window's label (also in `capabilities/default.json`).
    pub label: &'static str,
    pub title: &'static str,
    pub page: &'static str,
    /// Where its placement is kept.
    pub file: &'static str,
    /// The first time it opens.
    pub size: (f64, f64),
}

pub const POPOUT: Kind = Kind {
    label: "popout",
    title: "ICE · 演奏パネル",
    page: "index.html#/popout",
    file: "popout.json",
    size: (900.0, 700.0),
};

pub const VISUALIZER: Kind = Kind {
    label: "visualizer",
    title: "ICE · MIDI ビジュアライザー",
    page: "index.html#/visualizer",
    file: "visualizer.json",
    size: (900.0, 680.0),
};

/// How long the window stays still before its state is read: maximizing
/// moves it first and only then reports it maximized, so reading at once
/// would keep the maximized place as its own. (A window maximized within
/// this time of a move, or moved while maximized, goes back to its earlier
/// place: what Tauri tells allows no better.)
const SETTLE: Duration = Duration::from_millis(400);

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
    /// Opened maximized next time (x / y / width / height stay the place
    /// it goes back to).
    #[serde(default)]
    pub maximized: bool,
    #[serde(default)]
    pub on_top: bool,
}

/// The window's state, as read when it settled or closes.
#[derive(Clone, Copy, Debug)]
pub struct Seen {
    pub fullscreen: bool,
    pub maximized: bool,
    pub minimized: bool,
    pub position: (i32, i32),
    pub size: (u32, u32),
}

impl Placement {
    /// Takes what the window shows: its place only when it is neither
    /// maximized, minimized nor full screen; full screen and minimized
    /// keep whether it was maximized.
    pub fn take(&mut self, seen: Seen) {
        if seen.fullscreen || seen.minimized {
            return;
        }
        if seen.maximized {
            self.maximized = true;
            return;
        }
        // A window in between (no size yet) says nothing.
        if seen.size.0 == 0 || seen.size.1 == 0 {
            return;
        }
        self.maximized = false;
        self.x = Some(seen.position.0);
        self.y = Some(seen.position.1);
        self.width = Some(seen.size.0);
        self.height = Some(seen.size.1);
    }
}

/// What the page reads (`popout_settings`, `visualizer_settings`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelSettings {
    on_top: bool,
    /// The window is full screen now (whoever made it so).
    fullscreen: bool,
}

pub struct Panel {
    kind: Kind,
    file: Option<PathBuf>,
    placement: Mutex<Placement>,
    /// When the window is read after its last move or resize, and whether
    /// a thread waits for it (at most one).
    pending: Mutex<Pending>,
    /// One write of the file at a time (the waiting thread, a close,
    /// 「常に手前」).
    writing: Mutex<()>,
}

#[derive(Default)]
struct Pending {
    at: Option<Instant>,
    waiting: bool,
}

/// The app's state: every extra window.
pub struct Panels {
    pub popout: Panel,
    pub visualizer: Panel,
}

pub fn state(config_dir: Option<PathBuf>) -> Panels {
    Panels {
        popout: Panel::new(POPOUT, config_dir.clone()),
        visualizer: Panel::new(VISUALIZER, config_dir),
    }
}

/// Which of [`Panels`] (its events name it so).
pub type Which = fn(&Panels) -> &Panel;

impl Panel {
    fn new(kind: Kind, config_dir: Option<PathBuf>) -> Self {
        let file = config_dir.map(|d| d.join(kind.file));
        let placement = file
            .as_ref()
            .and_then(|f| std::fs::read_to_string(f).ok())
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        Self {
            kind,
            file,
            placement: Mutex::new(placement),
            pending: Mutex::new(Pending::default()),
            writing: Mutex::new(()),
        }
    }

    fn window(&self, app: &AppHandle) -> Option<WebviewWindow> {
        app.get_webview_window(self.kind.label)
    }

    fn placement(&self) -> Placement {
        *self.placement.lock().unwrap()
    }

    fn change(&self, f: impl FnOnce(&mut Placement)) {
        f(&mut self.placement.lock().unwrap());
    }

    /// Writes the file.
    fn save(&self) {
        let Some(file) = &self.file else { return };
        let _writing = self.writing.lock().unwrap();
        // Read under the lock: the last writer writes the latest placement.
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

    /// Reads the window now and saves what it shows.
    fn take_and_save(&self, window: &WebviewWindow) {
        if let Some(seen) = seen(window) {
            self.change(|p| p.take(seen));
        }
        self.save();
    }

    /// Opens the window, or brings it to the front when it is open. Answers
    /// the window when it is a new one. Only from an async command: building
    /// a window inside a synchronous one deadlocks on Windows.
    pub fn open(&self, app: &AppHandle, which: Which) -> Result<Option<WebviewWindow>, String> {
        if let Some(window) = self.window(app) {
            let _ = window.unminimize();
            window.set_focus().map_err(|e| e.to_string())?;
            return Ok(None);
        }
        let p = self.placement();
        let window =
            WebviewWindowBuilder::new(app, self.kind.label, WebviewUrl::App(self.kind.page.into()))
                .title(self.kind.title)
                .inner_size(self.kind.size.0, self.kind.size.1)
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
        let size = |window: &WebviewWindow| {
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
        window.on_window_event(move |event| remember(&handle, which, event));
        window.show().map_err(|e| e.to_string())?;
        // Shown first (a hidden window's maximize may not hold), over the place
        // it goes back to, so on the same monitor.
        if p.maximized {
            let _ = window.maximize();
        }
        window.set_focus().map_err(|e| e.to_string())?;
        Ok(Some(window))
    }

    pub fn close(&self, app: &AppHandle) -> Result<(), String> {
        match self.window(app) {
            Some(window) => window.close().map_err(|e| e.to_string()),
            None => Ok(()),
        }
    }

    pub fn is_open(&self, app: &AppHandle) -> bool {
        self.window(app).is_some()
    }

    pub fn settings(&self, app: &AppHandle) -> PanelSettings {
        PanelSettings {
            on_top: self.placement().on_top,
            fullscreen: self
                .window(app)
                .and_then(|w| w.is_fullscreen().ok())
                .unwrap_or(false),
        }
    }

    /// 「常に手前」: kept for the next time it opens.
    pub fn set_on_top(&self, app: &AppHandle, on: bool) -> Result<(), String> {
        if let Some(window) = self.window(app) {
            window.set_always_on_top(on).map_err(|e| e.to_string())?;
        }
        self.change(|p| p.on_top = on);
        self.save();
        Ok(())
    }

    /// 「全画面」 (not remembered).
    pub fn set_fullscreen(&self, app: &AppHandle, on: bool) -> Result<(), String> {
        match self.window(app) {
            Some(window) => window.set_fullscreen(on).map_err(|e| e.to_string()),
            None => Err(format!("{}の窓が開いていません", self.kind.title)),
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

fn seen(window: &WebviewWindow) -> Option<Seen> {
    let position = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    Some(Seen {
        fullscreen: window.is_fullscreen().ok()?,
        maximized: window.is_maximized().ok()?,
        minimized: window.is_minimized().ok()?,
        position: (position.x, position.y),
        size: (size.width, size.height),
    })
}

/// Waits until `SETTLE` after the last move or resize (each one moves the
/// time on), then reads the window that is open then; ends without reading
/// when a close took the wait away.
fn wait_and_take(app: AppHandle, which: Which) {
    loop {
        let wake = {
            let panels = app.state::<Panels>();
            let mut pending = which(&panels).pending.lock().unwrap();
            match pending.at {
                None => {
                    pending.waiting = false;
                    return;
                }
                Some(at) if Instant::now() >= at => {
                    *pending = Pending::default();
                    break;
                }
                Some(at) => at,
            }
        };
        std::thread::sleep(wake.saturating_duration_since(Instant::now()));
    }
    let panels = app.state::<Panels>();
    let panel = which(&panels);
    if let Some(window) = panel.window(&app) {
        panel.take_and_save(&window);
    }
}

fn remember(app: &AppHandle, which: Which, event: &WindowEvent) {
    let panels = app.state::<Panels>();
    let panel = which(&panels);
    match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            let mut pending = panel.pending.lock().unwrap();
            pending.at = Some(Instant::now() + SETTLE);
            if !pending.waiting {
                pending.waiting = true;
                let app = app.clone();
                std::thread::spawn(move || wait_and_take(app, which));
            }
        }
        WindowEvent::CloseRequested { .. } => {
            // Read now; a wait still running reads nothing after this.
            panel.pending.lock().unwrap().at = None;
            if let Some(window) = panel.window(app) {
                panel.take_and_save(&window);
            }
        }
        WindowEvent::Destroyed => {
            panel.pending.lock().unwrap().at = None;
        }
        _ => {}
    }
}

/// The main window closing takes the others with it (and so saves where they
/// were).
pub fn main_closing(app: &AppHandle) {
    let panels = app.state::<Panels>();
    for panel in [&panels.popout, &panels.visualizer] {
        let _ = panel.close(app);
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
            maximized: true,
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

    #[test]
    fn a_maximized_window_keeps_the_place_it_goes_back_to() {
        let normal = Seen {
            fullscreen: false,
            maximized: false,
            minimized: false,
            position: (-1800, 40),
            size: (900, 700),
        };
        let mut p = Placement::default();
        p.take(normal);
        assert_eq!(
            (p.x, p.y, p.width, p.height),
            (Some(-1800), Some(40), Some(900), Some(700))
        );
        assert!(!p.maximized);
        // Maximized on that monitor: remembered, its place kept.
        p.take(Seen {
            maximized: true,
            position: (-1928, -8),
            size: (1936, 1048),
            ..normal
        });
        assert!(p.maximized);
        assert_eq!(
            (p.x, p.y, p.width, p.height),
            (Some(-1800), Some(40), Some(900), Some(700))
        );
        // Full screen or minimized from there: still maximized.
        p.take(Seen {
            fullscreen: true,
            maximized: false,
            ..normal
        });
        p.take(Seen {
            minimized: true,
            maximized: false,
            position: (-32000, -32000),
            ..normal
        });
        assert!(p.maximized);
        assert_eq!(p.x, Some(-1800));
        // A window in between (no size yet): still maximized.
        p.take(Seen {
            size: (0, 0),
            ..normal
        });
        assert!(p.maximized);
        // Back to normal somewhere else.
        p.take(Seen {
            position: (200, 100),
            ..normal
        });
        assert!(!p.maximized);
        assert_eq!((p.x, p.y), (Some(200), Some(100)));
    }
}

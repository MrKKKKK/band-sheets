//! MIDI controls on the desktop (issue #217, D2): every MIDI input port is
//! opened with `midir`; each message goes through the core's
//! [`band_sheets_core::midi`] (press or not, which action). Mapped presses
//! wait in a queue for the page, which long-polls `midi_next_action` (no
//! `@tauri-apps/api` events, like the sync commands). The mappings are this
//! installation's, in `midi.json` next to `sync.json`.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use band_sheets_core::midi::{Mapping, Mappings, Presses, Trigger, is_action};
use midir::{MidiInput, MidiInputConnection};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

/// How long one `midi_next_action` call waits before answering `None`.
const POLL: Duration = Duration::from_secs(20);
/// How long `midi_learn` waits for a control to move.
const LEARN: Duration = Duration::from_secs(60);
/// A press older than this when the page asks is dropped: nobody was
/// listening (no viewer open), and turning pages later would surprise.
const STALE: Duration = Duration::from_secs(2);

/// What the learn mode saw.
struct Learned {
    trigger: Trigger,
    device: String,
}

/// Shared with every port's callback.
struct Shared {
    mappings: Mutex<Mappings>,
    /// Set while a `midi_learn` waits (with its number): the next press
    /// goes there, not to its action.
    learn: Mutex<Option<(u64, SyncSender<Learned>)>>,
    learns: AtomicU64,
    actions: Mutex<Sender<(Instant, String)>>,
}

impl Shared {
    /// A press on `device`: a waiting learn takes it, else its action (if
    /// it has one) waits for the page.
    fn pressed(&self, trigger: Trigger, device: &str) {
        if let Some((_, learn)) = self.learn.lock().unwrap().take() {
            let _ = learn.try_send(Learned {
                trigger,
                device: device.to_string(),
            });
            return;
        }
        let action = self
            .mappings
            .lock()
            .unwrap()
            .action_for(&trigger, device)
            .map(str::to_string);
        if let Some(action) = action {
            let _ = self.actions.lock().unwrap().send((Instant::now(), action));
        }
    }
}

pub struct Midi {
    file: PathBuf,
    shared: Arc<Shared>,
    inputs: Mutex<Option<Inputs>>,
    queue: Mutex<Receiver<(Instant, String)>>,
    /// Tests: never open the machine's ports.
    #[cfg(test)]
    no_ports: bool,
}

/// The open ports (closed when dropped).
struct Inputs {
    names: Vec<String>,
    error: Option<String>,
    _connections: Vec<MidiInputConnection<()>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Devices {
    /// The input ports open now, by name.
    pub inputs: Vec<String>,
    /// Why MIDI could not be opened (or a port could not), if so.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn state(app: &AppHandle) -> Result<Midi, Box<dyn std::error::Error>> {
    let dir = app.path().app_config_dir()?;
    Ok(Midi::new(dir.join("midi.json")))
}

impl Midi {
    pub fn new(file: PathBuf) -> Self {
        let mappings = std::fs::read_to_string(&file)
            .map(|t| Mappings::from_json(&t))
            .unwrap_or_default();
        let (tx, rx) = mpsc::channel();
        Self {
            file,
            shared: Arc::new(Shared {
                mappings: Mutex::new(mappings),
                learn: Mutex::new(None),
                learns: AtomicU64::new(0),
                actions: Mutex::new(tx),
            }),
            inputs: Mutex::new(None),
            queue: Mutex::new(rx),
            #[cfg(test)]
            no_ports: true,
        }
    }

    fn ensure_open(&self) {
        #[cfg(test)]
        if self.no_ports {
            return;
        }
        let mut inputs = self.inputs.lock().unwrap();
        if inputs.is_none() {
            *inputs = Some(open_all(&self.shared));
        }
    }

    /// Closes and opens every port again (「機器を探す」).
    pub fn rescan(&self) -> Devices {
        let mut inputs = self.inputs.lock().unwrap();
        *inputs = None; // close first: some drivers allow one opener per port
        let opened = open_all(&self.shared);
        let devices = Devices {
            inputs: opened.names.clone(),
            error: opened.error.clone(),
        };
        *inputs = Some(opened);
        devices
    }

    pub fn mappings(&self) -> Mappings {
        self.shared.mappings.lock().unwrap().clone()
    }

    fn save(&self, mappings: &Mappings) -> Result<(), String> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = self.file.with_extension("json.tmp");
        std::fs::write(&tmp, mappings.to_json()).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &self.file).map_err(|e| e.to_string())
    }

    /// Waits for the next press and maps `action` to it. `None` = nothing
    /// moved in time, or the learning was cancelled.
    pub fn learn(&self, action: &str) -> Result<Option<Mapping>, String> {
        if !is_action(action) {
            return Err(format!("unknown action: {action}"));
        }
        self.ensure_open();
        let (tx, rx) = mpsc::sync_channel(1);
        let id = self.shared.learns.fetch_add(1, Ordering::Relaxed);
        // A learn already waiting is cancelled (its sender is dropped).
        *self.shared.learn.lock().unwrap() = Some((id, tx));
        let learned = match rx.recv_timeout(LEARN) {
            Ok(l) => l,
            Err(_) => {
                let mut slot = self.shared.learn.lock().unwrap();
                // Still ours (no newer learn took it): stop learning.
                if slot.as_ref().is_some_and(|(n, _)| *n == id) {
                    *slot = None;
                }
                return Ok(None);
            }
        };
        let mut mappings = self.shared.mappings.lock().unwrap();
        let mut next = mappings.clone();
        next.set(action, learned.trigger, Some(learned.device));
        self.save(&next)?;
        *mappings = next;
        Ok(mappings.get(action).cloned())
    }

    pub fn cancel_learn(&self) {
        self.shared.learn.lock().unwrap().take();
    }

    pub fn clear(&self, action: &str) -> Result<Mappings, String> {
        let mut mappings = self.shared.mappings.lock().unwrap();
        let mut next = mappings.clone();
        if next.clear(action) {
            self.save(&next)?;
            *mappings = next;
        }
        Ok(mappings.clone())
    }

    /// The next mapped press, waiting up to [`POLL`].
    pub fn next_action(&self) -> Option<String> {
        self.ensure_open();
        let queue = self.queue.lock().unwrap();
        let until = Instant::now() + POLL;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            match queue.recv_timeout(left) {
                Ok((at, action)) if at.elapsed() <= STALE => return Some(action),
                Ok(_) => continue,
                Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => return None,
            }
        }
    }
}

/// Opens every input port; one that cannot be opened is reported, not fatal.
fn open_all(shared: &Arc<Shared>) -> Inputs {
    let mut names = Vec::new();
    let mut connections = Vec::new();
    let mut errors = Vec::new();
    let count = match MidiInput::new("band-sheets") {
        Ok(input) => input.port_count(),
        Err(e) => {
            return Inputs {
                names,
                error: Some(e.to_string()),
                _connections: connections,
            };
        }
    };
    for i in 0..count {
        let input = match MidiInput::new("band-sheets") {
            Ok(input) => input,
            Err(e) => {
                errors.push(e.to_string());
                continue;
            }
        };
        let Some(port) = input.ports().into_iter().nth(i) else {
            continue;
        };
        let name = input
            .port_name(&port)
            .unwrap_or_else(|_| format!("MIDI {}", i + 1));
        let shared = Arc::clone(shared);
        let device = name.clone();
        let mut presses = Presses::new();
        let connected = input.connect(
            &port,
            "band-sheets-in",
            move |_, bytes, _| {
                if let Some(trigger) = presses.press_bytes(bytes) {
                    shared.pressed(trigger, &device);
                }
            },
            (),
        );
        match connected {
            Ok(c) => {
                names.push(name);
                connections.push(c);
            }
            Err(e) => errors.push(format!("{name}: {e}")),
        }
    }
    Inputs {
        names,
        error: (!errors.is_empty()).then(|| errors.join(" / ")),
        _connections: connections,
    }
}

#[tauri::command(async)]
pub fn midi_devices(midi: State<'_, Midi>) -> Devices {
    midi.rescan()
}

#[tauri::command(async)]
pub fn midi_mappings(midi: State<'_, Midi>) -> Mappings {
    midi.mappings()
}

#[tauri::command(async)]
pub fn midi_learn(midi: State<'_, Midi>, action: String) -> Result<Option<Mapping>, String> {
    midi.learn(&action)
}

#[tauri::command(async)]
pub fn midi_learn_cancel(midi: State<'_, Midi>) {
    midi.cancel_learn();
}

#[tauri::command(async)]
pub fn midi_clear(midi: State<'_, Midi>, action: String) -> Result<Mappings, String> {
    midi.clear(&action)
}

#[tauri::command(async)]
pub fn midi_next_action(midi: State<'_, Midi>) -> Option<String> {
    midi.next_action()
}

#[cfg(test)]
mod tests {
    use super::*;
    use band_sheets_core::midi::{TriggerKind, VIEWER_NEXT, VIEWER_PREV};
    use std::thread;

    const PEDAL: Trigger = Trigger {
        kind: TriggerKind::Cc,
        number: 64,
        channel: 1,
    };

    fn temp_file(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("band-sheets-midi-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("midi.json")
    }

    /// Presses once a learn is waiting (the slot is filled).
    fn press_when_learning(midi: &Midi, trigger: Trigger, device: &'static str) {
        let shared = Arc::clone(&midi.shared);
        thread::spawn(move || {
            for _ in 0..200 {
                if shared.learn.lock().unwrap().is_some() {
                    shared.pressed(trigger, device);
                    return;
                }
                thread::sleep(Duration::from_millis(5));
            }
        });
    }

    #[test]
    fn learning_maps_the_next_press_and_saves_it() {
        let file = temp_file("learn");
        let midi = Midi::new(file.clone());
        press_when_learning(&midi, PEDAL, "FS-6");
        let mapping = midi.learn(VIEWER_NEXT).unwrap().unwrap();
        assert_eq!(mapping.trigger, PEDAL);
        assert_eq!(mapping.device.as_deref(), Some("FS-6"));
        // Saved: a new start reads it back.
        let again = Midi::new(file.clone());
        assert_eq!(again.mappings(), midi.mappings());
        // The press that was learned is not an action.
        assert!(midi.queue.lock().unwrap().try_recv().is_err());

        assert!(midi.learn("mixer.mute").is_err());
        let cleared = midi.clear(VIEWER_NEXT).unwrap();
        assert!(cleared.mappings.is_empty());
        assert!(Midi::new(file).mappings().mappings.is_empty());
    }

    #[test]
    fn a_cancelled_learn_maps_nothing() {
        let midi = Midi::new(temp_file("cancel"));
        let shared = Arc::clone(&midi.shared);
        thread::spawn(move || {
            for _ in 0..200 {
                if shared.learn.lock().unwrap().take().is_some() {
                    return; // = midi_learn_cancel
                }
                thread::sleep(Duration::from_millis(5));
            }
        });
        assert_eq!(midi.learn(VIEWER_PREV).unwrap(), None);
        assert!(midi.mappings().mappings.is_empty());
    }

    #[test]
    fn mapped_presses_wait_for_the_page_and_old_ones_are_dropped() {
        let midi = Midi::new(temp_file("queue"));
        press_when_learning(&midi, PEDAL, "FS-6");
        midi.learn(VIEWER_NEXT).unwrap();

        midi.shared.pressed(PEDAL, "FS-6");
        assert_eq!(midi.next_action().as_deref(), Some(VIEWER_NEXT));
        // Another port: not mapped there.
        midi.shared.pressed(PEDAL, "nanoKONTROL2");
        // A press nobody asked for in time is dropped.
        midi.shared
            .actions
            .lock()
            .unwrap()
            .send((Instant::now() - STALE * 2, VIEWER_NEXT.to_string()))
            .unwrap();
        midi.shared.pressed(PEDAL, "FS-6");
        assert_eq!(midi.next_action().as_deref(), Some(VIEWER_NEXT));
        assert!(midi.queue.lock().unwrap().try_recv().is_err());
    }
}

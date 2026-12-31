//! MIDI controls on the desktop (issue #217, D2): every MIDI input port is
//! opened with `midir`; each message goes through the core's
//! [`band_sheets_core::midi`] (press or release, which action). Mapped presses
//! (and the releases of held actions) wait in a queue for the page, which long-polls `midi_next_action` (no
//! `@tauri-apps/api` events, like the sync commands). The mappings are this
//! installation's, in `midi.json` next to `sync.json`; what the drums' notes
//! are, where the person changed it (#315), in `drumkit.json`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use band_sheets_core::midi::{
    Mapping, Mappings, Phase, Presses, Trigger, is_action, is_held_action,
};
use band_sheets_core::play::{KitChange, KitView, Kits, PlayedAs, Reader};
use midir::{MidiInput, MidiInputConnection};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::midi_take::{MidiTrackWant, Takes};
use crate::play::{Heard, Play};

/// How long one `midi_next_action` call waits before answering `None`.
const POLL: Duration = Duration::from_secs(20);
/// How long `midi_learn` waits for a control to move.
const LEARN: Duration = Duration::from_secs(60);
/// A press older than this when the page asks is dropped: nobody was
/// listening (no viewer open), and turning pages later would surprise. A
/// release is never dropped: the microphone would stay open.
const STALE: Duration = Duration::from_secs(2);

/// What the learn mode saw.
struct Learned {
    trigger: Trigger,
    device: String,
}

/// What the page is told: an action's control was pressed or let go of.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct MidiPress {
    pub action: String,
    pub phase: Phase,
}

/// Shared with every port's callback.
struct Shared {
    mappings: Mutex<Mappings>,
    /// Set while a `midi_learn` waits (with its number): the next press
    /// goes there, not to its action.
    learn: Mutex<Option<(u64, SyncSender<Learned>)>>,
    learns: AtomicU64,
    actions: Mutex<Sender<(Instant, MidiPress)>>,
    /// What the visualizer hears (#315).
    play: Play,
    /// What is recorded and what sounds while played (D11).
    takes: Arc<Takes>,
}

impl Shared {
    /// A control moved on `device`: a waiting learn takes a press, else its
    /// action (if it has one) waits for the page. A release goes only to a
    /// held action. True = the learn took it.
    fn moved(&self, trigger: Trigger, phase: Phase, device: &str) -> bool {
        if phase != Phase::Up
            && let Some((_, learn)) = self.learn.lock().unwrap().take()
        {
            let learned = Learned {
                trigger,
                device: device.to_string(),
            };
            // A learn that has just given up takes nothing.
            if learn.try_send(learned).is_ok() {
                return true;
            }
        }
        let action = self
            .mappings
            .lock()
            .unwrap()
            .action_for(&trigger, device)
            .map(str::to_string);
        if let Some(action) = action
            && (phase != Phase::Up || is_held_action(&action))
        {
            let press = MidiPress { action, phase };
            let _ = self.actions.lock().unwrap().send((Instant::now(), press));
        }
        false
    }

    /// One message of the port `device`: a control, and something played,
    /// unless a learn took it.
    fn received(&self, presses: &mut Presses, bytes: &[u8], device: &str) {
        let learned = presses
            .read_bytes(bytes)
            .is_some_and(|(trigger, phase)| self.moved(trigger, phase, device));
        if !learned {
            self.takes.received(device, bytes);
            self.play.received(device, bytes);
        }
    }
}

pub struct Midi {
    file: PathBuf,
    kits_file: PathBuf,
    /// Locked before the listening, so a change reaches one that begins.
    kits: Mutex<Kits>,
    shared: Arc<Shared>,
    inputs: Mutex<Option<Inputs>>,
    queue: Mutex<Receiver<(Instant, MidiPress)>>,
    /// Tests: never open the machine's ports.
    #[cfg(test)]
    no_ports: bool,
}

/// The open ports (closed when dropped).
#[derive(Default)]
struct Inputs {
    open: Vec<OpenPort>,
    error: Option<String>,
}

struct OpenPort {
    /// The system's id of the port (names repeat).
    id: String,
    name: String,
    _connection: MidiInputConnection<()>,
}

#[derive(Default, Serialize)]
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
        let kits_file = file.with_file_name("drumkit.json");
        let kits = std::fs::read_to_string(&kits_file)
            .map(|t| Kits::from_json(&t))
            .unwrap_or_default();
        let (tx, rx) = mpsc::channel();
        Self {
            file,
            kits_file,
            kits: Mutex::new(kits),
            shared: Arc::new(Shared {
                mappings: Mutex::new(mappings),
                learn: Mutex::new(None),
                learns: AtomicU64::new(0),
                actions: Mutex::new(tx),
                play: Play::new(),
                takes: Arc::new(Takes::new()),
            }),
            inputs: Mutex::new(None),
            queue: Mutex::new(rx),
            #[cfg(test)]
            no_ports: true,
        }
    }

    pub fn takes(&self) -> &Arc<Takes> {
        &self.shared.takes
    }

    /// Whether a port of that name is there.
    pub fn has_input(&self, device: &str) -> bool {
        #[cfg(test)]
        if self.no_ports {
            return true;
        }
        self.inputs().inputs.iter().any(|name| name == device)
    }

    /// A device's kit as a track's line keeps it.
    pub fn kit_text(&self, device: &str) -> String {
        self.kits.lock().unwrap().text(device)
    }

    /// The tracks that sound while played.
    pub fn monitor(&self, tracks: Vec<MidiTrackWant>) {
        if !tracks.is_empty() {
            self.ensure_open();
        }
        let kits = self.kits.lock().unwrap();
        self.shared.takes.monitor(tracks, &kits);
    }

    /// With the machine's ports (a measurement by hand).
    #[cfg(test)]
    pub fn with_ports(file: PathBuf) -> Self {
        Self {
            no_ports: false,
            ..Self::new(file)
        }
    }

    /// A message as if `device` had sent it.
    #[cfg(test)]
    pub fn feed(&self, device: &str, bytes: &[u8]) {
        self.shared.received(&mut Presses::new(), bytes, device);
    }

    /// Ends the visualizer's listening (its window closed).
    pub fn play_close(&self) {
        self.shared.play.close();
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

    /// The ports there are now: one plugged in since is opened, one gone is
    /// closed, the others stay as they are (nothing played is lost).
    pub fn inputs(&self) -> Devices {
        let mut inputs = self.inputs.lock().unwrap();
        #[cfg(test)]
        if self.no_ports {
            return Inputs::default().devices();
        }
        inputs
            .get_or_insert_with(Inputs::default)
            .follow(&self.shared);
        inputs.as_ref().map(Inputs::devices).unwrap_or_default()
    }

    /// Listens to one port for the visualizer.
    pub fn play_open(&self, device: &str, played_as: PlayedAs) -> Result<u64, String> {
        self.ensure_open();
        // Held until it listens, so a rescan comes before or after it.
        let inputs = self.inputs.lock().unwrap();
        let there = inputs
            .as_ref()
            .is_some_and(|i| i.open.iter().any(|p| p.name == device));
        if !there {
            return Err(format!("no MIDI input: {device}"));
        }
        let kits = self.kits.lock().unwrap();
        let reader = Reader::new(played_as, device, &kits);
        Ok(self.shared.play.open(device, reader))
    }

    /// What the notes of a device are.
    pub fn kit(&self, device: &str) -> KitView {
        self.kits.lock().unwrap().view(device)
    }

    /// `changes` are all of the device's from now on, also for what is
    /// listened to.
    pub fn set_kit(&self, device: &str, changes: Vec<KitChange>) -> Result<KitView, String> {
        let mut kits = self.kits.lock().unwrap();
        let mut next = kits.clone();
        next.set(device, changes);
        write(&self.kits_file, &next.to_json())?;
        *kits = next;
        self.shared.takes.set_kit(device, &kits.kit(device));
        self.shared.play.set_kit(device, kits.kit(device));
        Ok(kits.view(device))
    }

    /// Closes and opens every port again (「機器を探す」). A visualizer
    /// opens its port anew: a key held meanwhile would never end.
    pub fn rescan(&self) -> Devices {
        let mut inputs = self.inputs.lock().unwrap();
        self.shared.play.close();
        let before = inputs.as_ref().map(Inputs::devices).unwrap_or_default();
        *inputs = None; // close first: some drivers allow one opener per port
        // Only now nothing more comes from them.
        for name in &before.inputs {
            self.shared.takes.close_device(name);
        }
        let opened = open_all(&self.shared);
        let devices = opened.devices();
        *inputs = Some(opened);
        devices
    }

    pub fn mappings(&self) -> Mappings {
        self.shared.mappings.lock().unwrap().clone()
    }

    fn save(&self, mappings: &Mappings) -> Result<(), String> {
        write(&self.file, &mappings.to_json())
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

    /// The next mapped press (or release), waiting up to [`POLL`].
    pub fn next_action(&self) -> Option<MidiPress> {
        self.ensure_open();
        let queue = self.queue.lock().unwrap();
        let until = Instant::now() + POLL;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            match queue.recv_timeout(left) {
                Ok((at, press)) if press.phase == Phase::Up || at.elapsed() <= STALE => {
                    return Some(press);
                }
                Ok(_) => continue,
                Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => return None,
            }
        }
    }
}

/// Writes a settings file through a temp name.
fn write(file: &Path, text: &str) -> Result<(), String> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, file).map_err(|e| e.to_string())
}

impl Inputs {
    fn devices(&self) -> Devices {
        Devices {
            inputs: self.open.iter().map(|p| p.name.clone()).collect(),
            error: self.error.clone(),
        }
    }

    /// Closes the ports that are gone and opens the new ones; one that
    /// cannot be opened is reported, not fatal (tried again next time).
    fn follow(&mut self, shared: &Arc<Shared>) {
        let ports = match MidiInput::new("band-sheets") {
            Ok(input) => input.ports(),
            Err(e) => {
                self.error = Some(e.to_string());
                return;
            }
        };
        let ids: Vec<String> = ports.iter().map(|p| p.id()).collect();
        let (open, gone): (Vec<_>, Vec<_>) = std::mem::take(&mut self.open)
            .into_iter()
            .partition(|p| ids.contains(&p.id));
        self.open = open;
        // Closed first: nothing more comes from them.
        let gone: Vec<String> = gone.into_iter().map(|p| p.name).collect();
        for name in &gone {
            // Another port of that name may still be listened to.
            if !self.open.iter().any(|p| p.name == *name) {
                shared.play.close_device(name);
                shared.takes.close_device(name);
            }
        }
        let mut errors = Vec::new();
        for (i, (port, id)) in ports.iter().zip(ids).enumerate() {
            if self.open.iter().any(|p| p.id == id) {
                continue;
            }
            let input = match MidiInput::new("band-sheets") {
                Ok(input) => input,
                Err(e) => {
                    errors.push(e.to_string());
                    continue;
                }
            };
            let name = input
                .port_name(port)
                .unwrap_or_else(|_| format!("MIDI {}", i + 1));
            let shared = Arc::clone(shared);
            let device = name.clone();
            let mut presses = Presses::new();
            let connected = input.connect(
                port,
                "band-sheets-in",
                move |_, bytes, _| shared.received(&mut presses, bytes, &device),
                (),
            );
            match connected {
                Ok(connection) => self.open.push(OpenPort {
                    id,
                    name,
                    _connection: connection,
                }),
                Err(e) => errors.push(format!("{name}: {e}")),
            }
        }
        self.error = (!errors.is_empty()).then(|| errors.join(" / "));
    }
}

/// Opens every input port.
fn open_all(shared: &Arc<Shared>) -> Inputs {
    let mut inputs = Inputs::default();
    inputs.follow(shared);
    inputs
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
pub fn midi_next_action(midi: State<'_, Midi>) -> Option<MidiPress> {
    midi.next_action()
}

#[tauri::command(async)]
pub fn midi_inputs(midi: State<'_, Midi>) -> Devices {
    midi.inputs()
}

#[tauri::command(async)]
pub fn midi_play_open(
    midi: State<'_, Midi>,
    device: String,
    played_as: PlayedAs,
) -> Result<u64, String> {
    midi.play_open(&device, played_as)
}

#[tauri::command(async)]
pub fn midi_play_next(midi: State<'_, Midi>, listen: u64, after: u64) -> Heard {
    midi.shared.play.next(listen, after)
}

#[tauri::command(async)]
pub fn midi_play_close(midi: State<'_, Midi>, listen: u64) {
    midi.shared.play.close_listen(listen);
}

/// The MIDI tracks that sound while played (D11: 「弾いた音を ICE で鳴らす」),
/// all of them; the engine has their `midi.set`.
#[tauri::command(async)]
pub fn midi_monitor(midi: State<'_, Midi>, tracks: Vec<MidiTrackWant>) {
    midi.monitor(tracks);
}

#[tauri::command(async)]
pub fn midi_kit(midi: State<'_, Midi>, device: String) -> KitView {
    midi.kit(&device)
}

#[tauri::command(async)]
pub fn midi_set_kit(
    midi: State<'_, Midi>,
    device: String,
    changes: Vec<KitChange>,
) -> Result<KitView, String> {
    midi.set_kit(&device, changes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use band_sheets_core::midi::{SESSION_TALK, TriggerKind, VIEWER_NEXT, VIEWER_PREV};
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

    fn press(action: &str, phase: Phase) -> Option<MidiPress> {
        Some(MidiPress {
            action: action.to_string(),
            phase,
        })
    }

    /// Presses once a learn is waiting (the slot is filled).
    fn press_when_learning(midi: &Midi, trigger: Trigger, device: &'static str) {
        let shared = Arc::clone(&midi.shared);
        thread::spawn(move || {
            for _ in 0..200 {
                if shared.learn.lock().unwrap().is_some() {
                    shared.moved(trigger, Phase::Down, device);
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

        midi.shared.moved(PEDAL, Phase::Down, "FS-6");
        assert_eq!(midi.next_action(), press(VIEWER_NEXT, Phase::Down));
        // Another port: not mapped there.
        midi.shared.moved(PEDAL, Phase::Down, "nanoKONTROL2");
        // A press nobody asked for in time is dropped.
        midi.shared
            .actions
            .lock()
            .unwrap()
            .send((
                Instant::now() - STALE * 2,
                press(VIEWER_NEXT, Phase::Down).unwrap(),
            ))
            .unwrap();
        midi.shared.moved(PEDAL, Phase::Down, "FS-6");
        assert_eq!(midi.next_action(), press(VIEWER_NEXT, Phase::Down));
        assert!(midi.queue.lock().unwrap().try_recv().is_err());
    }

    #[test]
    fn a_mapped_pad_is_played_too_but_a_learned_one_is_not() {
        let midi = Midi::new(temp_file("play"));
        assert!(midi.play_open("aD5", PlayedAs::Drums).is_err()); // not there
        let reader = Reader::new(PlayedAs::Drums, "aD5", &Kits::default());
        let listen = midi.shared.play.open("aD5", reader);
        let mut presses = Presses::new();
        let (tx, rx) = mpsc::sync_channel(1);
        *midi.shared.learn.lock().unwrap() = Some((9, tx));
        midi.shared.received(&mut presses, &[0x99, 39, 50], "aD5");
        let learned = rx.try_recv().unwrap().trigger;
        let mapped = Some("aD5".to_string());
        let mut mappings = midi.shared.mappings.lock().unwrap();
        mappings.set(VIEWER_NEXT, learned, mapped);
        drop(mappings);

        midi.shared.received(&mut presses, &[0x99, 39, 60], "aD5");
        assert_eq!(midi.next_action(), press(VIEWER_NEXT, Phase::Down));
        let heard = midi.shared.play.next(listen, 0);
        assert_eq!(heard.events.len(), 1, "{heard:?}");
        let json = serde_json::to_string(&heard.events[0]).unwrap();
        assert!(json.contains(r#""velocity":60"#), "{json}");
    }

    #[test]
    fn a_changed_kit_is_saved_and_heard_at_once() {
        let file = temp_file("kit");
        let midi = Midi::new(file.clone());
        let reader = Reader::new(PlayedAs::Drums, "aD5", &Kits::default());
        let listen = midi.shared.play.open("aD5", reader);
        let change: KitChange = serde_json::from_str(r#"{"note":47,"pad":"tom2"}"#).unwrap();
        // Another device's change is not this one's.
        midi.set_kit("TD-17", vec![KitChange { note: 38, ..change }])
            .unwrap();
        let view = midi.set_kit("aD5", vec![change]).unwrap();
        assert_eq!(view.changes.len(), 1);
        for note in [47, 38] {
            midi.shared.play.received("aD5", &[0x99, note, 60]);
        }
        let heard = serde_json::to_value(midi.shared.play.next(listen, 0)).unwrap();
        assert_eq!(heard["events"][0]["pad"], "tom2");
        assert_eq!(heard["events"][1]["pad"], "snare");
        // A new start reads it back; the controls are a file of their own.
        assert_eq!(Midi::new(file.clone()).kit("aD5"), view);
        assert!(!file.exists());
        assert!(midi.set_kit("aD5", vec![]).unwrap().changes.is_empty());
    }

    #[test]
    fn a_held_action_hears_its_release_however_old() {
        let midi = Midi::new(temp_file("held"));
        press_when_learning(&midi, PEDAL, "FS-6");
        midi.learn(SESSION_TALK).unwrap();
        midi.shared.moved(PEDAL, Phase::Down, "FS-6");
        midi.shared.moved(PEDAL, Phase::Up, "FS-6");
        assert_eq!(midi.next_action(), press(SESSION_TALK, Phase::Down));
        assert_eq!(midi.next_action(), press(SESSION_TALK, Phase::Up));

        // The press was missed, its release still comes.
        for phase in [Phase::Down, Phase::Up] {
            let old = (
                Instant::now() - STALE * 2,
                press(SESSION_TALK, phase).unwrap(),
            );
            midi.shared.actions.lock().unwrap().send(old).unwrap();
        }
        assert_eq!(midi.next_action(), press(SESSION_TALK, Phase::Up));

        // A waiting learn takes a press, never a release.
        let (tx, rx) = mpsc::sync_channel(1);
        *midi.shared.learn.lock().unwrap() = Some((9, tx));
        midi.shared.moved(PEDAL, Phase::Up, "FS-6");
        assert!(rx.try_recv().is_err());
        assert_eq!(midi.next_action(), press(SESSION_TALK, Phase::Up));
        midi.cancel_learn();

        // Another action's release is nobody's.
        press_when_learning(&midi, PEDAL, "FS-6");
        midi.learn(VIEWER_NEXT).unwrap();
        midi.shared.moved(PEDAL, Phase::Up, "FS-6");
        assert!(midi.queue.lock().unwrap().try_recv().is_err());
        assert_eq!(
            serde_json::to_string(&press(SESSION_TALK, Phase::Toggle)).unwrap(),
            r#"{"action":"session.talk","phase":"toggle"}"#
        );
    }
}

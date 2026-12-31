//! What is played on MIDI instruments (D11, #340, docs/midi-design.md §1,
//! §4): kept while a recording runs, made into clips at its end, and passed
//! on to the engine for the tracks that sound in ICE while played.
//!
//! The port's callback (`midi.rs`) hands every message here with the moment
//! it came, on this module's clock. The engine alone knows where in the song
//! that was: at the stop it gets every time, on its own clock (the difference
//! is measured before the start), and answers with ticks. Meanwhile each
//! message is also written to a file in the takes' folder, which goes once
//! every clip is stored: an engine that dies takes nothing played with it.

use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use band_sheets_core::midi_clip::{MidiClip, Recorded, Sound};
use band_sheets_core::play::{Kit, Kits, Played, PlayedAs, Reader};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::engine::{Engine, WantedTake};
use crate::midi::Midi;

/// What one recording keeps at most (the engine's `record.stop` takes as
/// many times): hours of playing.
const MAX_MESSAGES: usize = 1_000_000;
/// A note that waited longer for the engine is not played any more.
const STALE: Duration = Duration::from_millis(300);

/// How much of a loopback's offset is the input's side (ms), measured with an
/// aD5 whose sound and MIDI were recorded together through a ZOOM L-12: the
/// offset was 58.4 ms, the MIDI 50.7 ms late (docs/midi-design.md §1).
const INPUT_SIDE_MS: f64 = 8.0;

/// How much later than what was heard a message comes (ms): the output's side
/// of the loopback's offset; 0 where none was measured.
fn late_ms(loopback: Option<f64>) -> f64 {
    loopback.map_or(0.0, |ms| (ms - INPUT_SIDE_MS).max(0.0))
}

/// When what was heard as a message came (`us` on this module's clock) went
/// out, on the engine's clock (ns).
fn heard_ns(us: u64, clock: i64, late_ms: f64) -> u64 {
    let ns = (us * 1_000) as i64 + clock - (late_ms * 1e6) as i64;
    u64::try_from(ns).unwrap_or(0)
}

/// A MIDI track that listens to a port: to be recorded, or to sound.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MidiTrackWant {
    /// The engine's project.
    pub project: String,
    pub track: String,
    /// The port's name.
    pub device: String,
    /// The instrument; `drums` are read with a kit.
    pub sound: String,
    /// As in the track's line; none = the port's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kit: Option<String>,
}

impl MidiTrackWant {
    fn is_drums(&self) -> bool {
        self.sound == "drums"
    }
}

/// Recorded over the loop: a pass is a take, or with `overdub` they become
/// one clip and each sounds from the next one on.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct MidiLoop {
    pub overdub: bool,
}

/// A key pressed or (`velocity` 0) let go of now.
#[derive(Clone, Debug)]
pub struct LiveNote {
    pub project: String,
    pub track: String,
    pub key: u8,
    pub velocity: u8,
    at: Instant,
}

#[derive(Clone, Copy)]
struct Message {
    us: u64,
    /// Which of the recording's devices.
    device: usize,
    bytes: [u8; 3],
}

/// The file what is played goes to, written on a thread of its own.
struct Log {
    path: PathBuf,
    lines: Sender<String>,
    writer: JoinHandle<()>,
}

impl Log {
    fn new(dir: &Path) -> Result<Self, String> {
        let fail = |e: std::io::Error| format!("{}: {e}", dir.display());
        std::fs::create_dir_all(dir).map_err(fail)?;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let path = dir.join(format!("midi-{nanos}-{}.jsonl", std::process::id()));
        let file = std::fs::File::create_new(&path).map_err(fail)?;
        let (lines, rx) = mpsc::channel::<String>();
        let shown = path.display().to_string();
        let writer = std::thread::spawn(move || {
            let mut out = std::io::BufWriter::new(file);
            let mut failed = false;
            while let Ok(line) = rx.recv() {
                // Everything that waits, then on to the disk.
                let written = std::iter::once(line)
                    .chain(rx.try_iter())
                    .try_for_each(|line| writeln!(out, "{line}"))
                    .and_then(|()| out.flush());
                if let Err(e) = written
                    && !std::mem::replace(&mut failed, true)
                {
                    log::warn!("{shown}: {e}");
                }
            }
        });
        Ok(Self {
            path,
            lines,
            writer,
        })
    }

    /// Everything is written and the file closed.
    fn close(self) -> PathBuf {
        drop(self.lines);
        let _ = self.writer.join();
        self.path
    }
}

struct Running {
    tracks: Vec<MidiTrackWant>,
    devices: Vec<String>,
    messages: Vec<Message>,
    /// The engine's clock less this module's (ns).
    clock: i64,
    /// The loopback's offset for the setup it is recorded with.
    loopback: Option<f64>,
    looped: Option<MidiLoop>,
    /// Gives the engine what the passes before had.
    layers: Option<Layers>,
    log: Log,
}

/// How often an overdub's notes go to the engine.
const LAYERS_EVERY: Duration = Duration::from_millis(150);

/// While a loop is overdubbed: what was played goes into the track's notes
/// once its place has passed, so it sounds from the next pass on, also where
/// playing does not sound in ICE (it is what was recorded).
struct Layers {
    /// Dropped = stop.
    stop: Sender<()>,
    thread: JoinHandle<()>,
}

/// What [`Layers`] needs to know of the recording.
struct LayerJob {
    /// The tracks with their kits (keys have none).
    tracks: Vec<(MidiTrackWant, Option<Kit>)>,
    devices: Vec<String>,
    clock: i64,
    loopback: Option<f64>,
    /// Where the recording began, in the song.
    tick: u64,
}

impl Layers {
    fn new(hub: Arc<Takes>, engine: Engine, job: LayerJob) -> Self {
        let (stop, stopped) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            let mut heard: Vec<(usize, Recorded)> = Vec::new();
            let mut sent: Vec<Option<Vec<Value>>> = vec![None; job.tracks.len()];
            while stopped.recv_timeout(LAYERS_EVERY) == Err(RecvTimeoutError::Timeout) {
                let Some(new) = hub.after(heard.len()) else {
                    break;
                };
                let times: Vec<u64> = (new.iter())
                    .map(|m| heard_ns(m.us, job.clock, late_ms(job.loopback)))
                    .collect();
                // Counting in, or an engine that does not answer: next time.
                let Ok(told) = engine.record_ticks(&times) else {
                    continue;
                };
                let ticks = told["ticks"].as_array().into_iter().flatten();
                let ticks: Vec<i64> = ticks.filter_map(Value::as_i64).collect();
                let (Some(len), Some(lap)) = (told["len"].as_u64(), told["lap"].as_u64()) else {
                    continue;
                };
                if ticks.len() != new.len() {
                    continue;
                }
                heard.extend(new.iter().zip(ticks).map(|(m, tick)| {
                    let Message { us, device, bytes } = *m;
                    (device, Recorded { us, tick, bytes })
                }));
                for ((want, kit), sent) in job.tracks.iter().zip(&mut sent) {
                    let device = job.devices.iter().position(|d| *d == want.device);
                    let messages: Vec<Recorded> = (heard.iter())
                        .filter(|(d, _)| Some(*d) == device)
                        .map(|(_, m)| *m)
                        .collect();
                    let notes = layer(&messages, len, lap, kit.as_ref(), job.tick);
                    if notes.is_empty() {
                        continue;
                    }
                    let Some(mut params) = engine.midi_params(&want.project, &want.track) else {
                        continue;
                    };
                    let own = params["notes"].as_array().into_iter().flatten();
                    let all: Vec<Value> = own.cloned().chain(notes).collect();
                    if sent.as_ref() == Some(&all) {
                        continue;
                    }
                    params.insert("notes".into(), json!(all));
                    match engine.midi_over(params) {
                        Ok(_) => *sent = Some(all),
                        Err(e) => log::warn!("an overdub's pass: {e}"),
                    }
                }
            }
            // The page's own again: it knows nothing of these.
            for ((want, _), sent) in job.tracks.iter().zip(sent) {
                let own = engine.midi_params(&want.project, &want.track);
                if let (Some(_), Some(own)) = (sent, own) {
                    let _ = engine.midi_over(own);
                }
            }
        });
        Self { stop, thread }
    }

    fn end(self) {
        drop(self.stop);
        let _ = self.thread.join();
    }
}

/// The notes of an overdubbed loop for the engine: those whose place `len`
/// has passed, together in one pass that begins at the song's `tick`.
fn layer(messages: &[Recorded], len: u64, lap: u64, kit: Option<&Kit>, tick: u64) -> Vec<Value> {
    let (Ok(len), Ok(lap)) = (u32::try_from(len), u32::try_from(lap)) else {
        return Vec::new();
    };
    let mut all = MidiClip::default();
    for (pass, clip) in MidiClip::passes(messages, len, lap, kit, true) {
        let now = len.saturating_sub(pass * lap);
        let over = clip.notes().iter().filter(|n| n.at < now);
        let over = MidiClip::new(over.copied().collect(), clip.events().to_vec());
        all = all.with(&over, 0);
    }
    let sound = kit.map_or(Sound::Keys(0), Sound::Drums);
    let notes = all.sounding(&sound).into_iter();
    notes
        .map(|n| json!([tick + u64::from(n.at), n.len, n.key, n.velocity]))
        .collect()
}

/// A track that sounds while played.
struct Monitor {
    want: MidiTrackWant,
    reader: Reader,
    held: BTreeSet<u8>,
}

impl Monitor {
    fn new(want: MidiTrackWant, kits: &Kits) -> Self {
        let mut reader = if want.is_drums() {
            Reader::new(PlayedAs::Drums, &want.device, kits)
        } else {
            Reader::new(PlayedAs::Keys, &want.device, kits)
        };
        if let Some(kit) = &want.kit {
            reader.set_kit(Kit::from_text(kit));
        }
        Self {
            want,
            reader,
            held: BTreeSet::new(),
        }
    }

    fn note(&self, key: u8, velocity: u8) -> LiveNote {
        LiveNote {
            project: self.want.project.clone(),
            track: self.want.track.clone(),
            key,
            velocity,
            at: Instant::now(),
        }
    }

    /// What a message sounds as. As in a clip, the damper is not heard.
    fn heard(&mut self, us: u64, bytes: &[u8]) -> Vec<LiveNote> {
        match self.reader.read(us, bytes) {
            Some(hit @ Played::Hit { velocity, .. }) => {
                let key = hit.gm_key().into_iter();
                key.map(|key| self.note(key, velocity)).collect()
            }
            Some(Played::NoteOn { key, velocity }) => {
                // Pressed again without being let go of.
                let again = !self.held.insert(key);
                let off = again.then(|| self.note(key, 0));
                off.into_iter().chain([self.note(key, velocity)]).collect()
            }
            Some(Played::NoteOff { key }) if self.held.remove(&key) => vec![self.note(key, 0)],
            _ => Vec::new(),
        }
    }

    fn let_go(&mut self) -> Vec<LiveNote> {
        let held = std::mem::take(&mut self.held);
        held.into_iter().map(|key| self.note(key, 0)).collect()
    }
}

/// Shared with the ports' callbacks.
pub struct Takes {
    epoch: Instant,
    running: Mutex<Option<Running>>,
    monitors: Mutex<Vec<Monitor>>,
    live: Mutex<Sender<LiveNote>>,
    /// Taken by [`Takes::play_on`].
    notes: Mutex<Option<Receiver<LiveNote>>>,
}

impl Takes {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel();
        Self {
            epoch: Instant::now(),
            running: Mutex::default(),
            monitors: Mutex::default(),
            live: Mutex::new(tx),
            notes: Mutex::new(Some(rx)),
        }
    }

    fn now_us(&self) -> u64 {
        self.epoch.elapsed().as_micros() as u64
    }

    /// A message came in on `device` (called in the port's callback).
    pub fn received(&self, device: &str, bytes: &[u8]) {
        let us = self.now_us();
        // Channel messages only: the clock and system exclusive say nothing
        // about notes.
        let bytes = match *bytes {
            [status @ 0x80..=0xEF, a, b] => [status, a, b],
            [status @ 0xC0..=0xDF, a] => [status, a, 0],
            _ => return,
        };
        self.heard(device, us, bytes);
    }

    fn heard(&self, device: &str, us: u64, bytes: [u8; 3]) {
        if let Some(run) = self.running.lock().unwrap().as_mut()
            && let Some(device) = run.devices.iter().position(|d| d == device)
            && run.messages.len() < MAX_MESSAGES
        {
            run.messages.push(Message { us, device, bytes });
            let [status, a, b] = bytes;
            let line = format!("[{us},{device},{status},{a},{b}]");
            let _ = run.log.lines.send(line);
        }
        let mut monitors = self.monitors.lock().unwrap();
        for monitor in monitors.iter_mut().filter(|m| m.want.device == device) {
            self.send(monitor.heard(us, &bytes));
        }
    }

    fn send(&self, notes: Vec<LiveNote>) {
        if !notes.is_empty() {
            let live = self.live.lock().unwrap();
            for note in notes {
                let _ = live.send(note);
            }
        }
    }

    /// The tracks that sound while played, from now on: one that stays as it
    /// is goes on, the keys held on the others are let go of.
    pub fn monitor(&self, tracks: Vec<MidiTrackWant>, kits: &Kits) {
        let mut monitors = self.monitors.lock().unwrap();
        let mut before = std::mem::take(&mut *monitors);
        for want in tracks {
            let same = before.iter().position(|m| m.want == want);
            monitors.push(match same {
                // Its kit may have been changed.
                Some(i) if want.is_drums() && want.kit.is_none() => {
                    let mut monitor = before.swap_remove(i);
                    monitor.reader.set_kit(kits.kit(&want.device));
                    monitor
                }
                Some(i) => before.swap_remove(i),
                None => Monitor::new(want, kits),
            });
        }
        for mut gone in before {
            self.send(gone.let_go());
        }
    }

    /// The port is gone: nobody will let its keys go.
    pub fn close_device(&self, device: &str) {
        let mut monitors = self.monitors.lock().unwrap();
        for monitor in monitors.iter_mut().filter(|m| m.want.device == device) {
            self.send(monitor.let_go());
        }
    }

    /// The kit of `device` was changed.
    pub fn set_kit(&self, device: &str, kit: &Kit) {
        let mut monitors = self.monitors.lock().unwrap();
        for m in monitors.iter_mut().filter(|m| m.want.device == device) {
            if m.want.kit.is_none() {
                m.reader.set_kit(kit.clone());
            }
        }
    }

    /// Plays what is played on `engine`, on a thread of its own (the
    /// callback never waits for it). Once.
    pub fn play_on(&self, engine: Engine) {
        let Some(notes) = self.notes.lock().unwrap().take() else {
            return;
        };
        std::thread::spawn(move || {
            for note in notes {
                // An engine that was stuck: not all of it at once now.
                if note.velocity > 0 && note.at.elapsed() > STALE {
                    continue;
                }
                engine.midi_note(&note.project, &note.track, note.key, note.velocity);
            }
        });
    }

    /// The recording's messages from the `n`th on; None when none runs.
    fn after(&self, n: usize) -> Option<Vec<Message>> {
        let running = self.running.lock().unwrap();
        let run = running.as_ref()?;
        Some(run.messages.get(n..).unwrap_or_default().to_vec())
    }

    /// What the page draws of the recording that runs: `{now, next, tracks:
    /// [{track, device}], notes: [[device, µs, key, velocity], …]}`, the
    /// notes from the `after`th message on (`next` is asked for then), a
    /// velocity of 0 lets the key go; `now` on the same clock.
    pub fn recorded(&self, after: usize) -> Value {
        let running = self.running.lock().unwrap();
        let Some(run) = running.as_ref() else {
            return Value::Null;
        };
        let tracks: Vec<Value> = (run.tracks.iter())
            .map(|want| {
                let device = run.devices.iter().position(|d| *d == want.device);
                json!({ "track": want.track, "device": device })
            })
            .collect();
        let notes: Vec<Value> = (run.messages.iter().skip(after))
            .filter_map(|m| match (m.bytes[0] & 0xF0, m.bytes[2]) {
                (0x90, velocity) => Some(json!([m.device, m.us, m.bytes[1], velocity])),
                (0x80, _) => Some(json!([m.device, m.us, m.bytes[1], 0])),
                _ => None,
            })
            .collect();
        json!({
            "now": self.now_us(), "next": run.messages.len(), "tracks": tracks, "notes": notes,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn begin(
        self: &Arc<Self>,
        tracks: Vec<MidiTrackWant>,
        devices: Vec<String>,
        clock: i64,
        loopback: Option<f64>,
        looped: Option<MidiLoop>,
        tick: &Value,
        layers: Option<(Engine, LayerJob)>,
        log: Log,
    ) {
        let head = json!({
            "tracks": tracks, "devices": devices, "tick": tick, "clockNs": clock,
            "lateMs": late_ms(loopback), "loop": looped,
        });
        let _ = log.lines.send(head.to_string());
        self.forget();
        // Its thread waits for this lock before it looks for the recording.
        let mut running = self.running.lock().unwrap();
        *running = Some(Running {
            tracks,
            devices,
            messages: Vec::new(),
            clock,
            loopback,
            looped,
            layers: layers.map(|(engine, job)| Layers::new(self.clone(), engine, job)),
            log,
        });
    }

    /// A recording whose engine died and that nobody stopped is over: its
    /// file stays, and it is not taken for the one that begins now.
    fn forget(&self) {
        let left = self.running.lock().unwrap().take();
        if let Some(left) = left {
            let _ = self.drop_empty(left);
        }
    }

    /// Closes the file of a recording that gives no clips; none when nothing
    /// was played.
    fn drop_empty(&self, mut run: Running) -> Option<PathBuf> {
        if let Some(layers) = run.layers.take() {
            layers.end();
        }
        let empty = run.messages.is_empty();
        let path = run.log.close();
        if empty {
            let _ = std::fs::remove_file(&path);
            return None;
        }
        log::warn!("a MIDI recording without clips: {}", path.display());
        Some(path)
    }
}

/// Starts recording `takes` and, with `tracks`, what is played on their
/// ports; with `looped` (no `takes`) over the loop, from its first beat.
/// The engine's answer.
pub fn record_start(
    engine: &Engine,
    midi: &Midi,
    takes: &[WantedTake],
    tracks: Vec<MidiTrackWant>,
    looped: Option<MidiLoop>,
) -> Result<Value, String> {
    if tracks.is_empty() {
        let answer = engine.record_start(takes, false, false)?;
        midi.takes().forget();
        return Ok(answer);
    }
    if let Some(want) = tracks.iter().find(|t| !midi.has_input(&t.device)) {
        return Err(format!("no MIDI input: {}", want.device));
    }
    let hub = midi.takes();
    let log = Log::new(engine.takes_dir().ok_or("no folder for takes")?)?;
    // From here on only the count-in is missed, and only its first moment.
    let loopback = engine.audio_settings().latency_offset();
    let started = engine
        .clock_offset(|| hub.now_us() * 1_000)
        .and_then(|clock| Ok((clock, engine.record_start(takes, true, looped.is_some())?)));
    match started {
        Ok((clock, answer)) => {
            let mut devices: Vec<String> = Vec::new();
            for want in &tracks {
                if !devices.contains(&want.device) {
                    devices.push(want.device.clone());
                }
            }
            let job = looped.is_some_and(|l| l.overdub).then(|| LayerJob {
                tracks: (tracks.iter())
                    .map(|want| (want.clone(), kit_of(want, midi).0))
                    .collect(),
                devices: devices.clone(),
                clock,
                loopback,
                tick: answer["tick"].as_u64().unwrap_or(0),
            });
            hub.begin(
                tracks,
                devices,
                clock,
                loopback,
                looped,
                &answer["tick"],
                job.map(|job| (engine.clone(), job)),
                log,
            );
            Ok(answer)
        }
        Err(e) => {
            let _ = std::fs::remove_file(log.close());
            Err(e)
        }
    }
}

/// Stops the recording: the takes as [`Engine::record_stop`] stores them
/// with `put`, and with MIDI tracks `midi: {len, measured, tracks: [{project, track,
/// blob, kit?} | {project, track, empty: true} | {project, track, error}],
/// path?}` (`len` in ticks; `kit` = the text for the track's line when it had
/// none; `measured` = whether a loopback's offset said how late the messages
/// are; `path` = where what was played stays when a clip was not stored).
/// Over a loop `midi` has `passes` = how many there were (the last may be cut
/// short), `len` is one pass's, and a track has `passes: [{pass, blob}]` (from
/// 1, those in which something was played) in place of `blob`, unless they
/// were overdubbed into one (then `laid` = how many had notes).
pub fn record_stop(
    engine: &Engine,
    midi: &Midi,
    put: impl FnMut(&Path) -> Result<String, String>,
    mut put_midi: impl FnMut(&[u8]) -> Result<String, String>,
) -> Result<Value, String> {
    let hub = midi.takes();
    // First, as what is played goes on being kept meanwhile.
    let layers = (hub.running.lock().unwrap().as_mut()).and_then(|run| run.layers.take());
    if let Some(layers) = layers {
        layers.end();
    }
    let taken = hub.running.lock().unwrap().take();
    let Some(run) = taken else {
        return engine.record_stop(&[], put);
    };
    let times: Vec<u64> = (run.messages.iter())
        .map(|m| heard_ns(m.us, run.clock, late_ms(run.loopback)))
        .collect();
    let mut answer = match engine.record_stop(&times, put) {
        Ok(answer) => answer,
        Err(e) => {
            return Err(match hub.drop_empty(run) {
                Some(path) => format!("{e} (MIDI: {})", path.display()),
                None => e,
            });
        }
    };
    if answer.get("cancelled").and_then(Value::as_bool) == Some(true) {
        let _ = std::fs::remove_file(run.log.close());
        return Ok(answer);
    }
    let told = answer["midi"]["len"].as_u64();
    let len = told.unwrap_or(0);
    let lap = answer["midi"]["lap"].as_u64().filter(|lap| *lap > 0);
    let ticks: Option<Vec<i64>> = answer["midi"]["ticks"]
        .as_array()
        .map(|t| t.iter().filter_map(Value::as_i64).collect())
        .filter(|t: &Vec<i64>| told.is_some() && t.len() == run.messages.len());
    let mut kept = false;
    let tracks: Vec<Value> = (run.tracks.iter())
        .map(|want| {
            let mut told = json!({ "project": want.project, "track": want.track });
            let made = match &ticks {
                Some(ticks) => clips(&run, want, ticks, len, lap, midi),
                None => Err("the engine gave no places".into()),
            };
            let one = lap.is_none() || run.looped.is_some_and(|l| l.overdub);
            let stored = made.and_then(|(clips, kit, laid)| {
                let blobs = (clips.iter())
                    .map(|(pass, bytes)| Ok(json!({ "pass": pass + 1, "blob": put_midi(bytes)? })))
                    .collect::<Result<Vec<Value>, String>>()?;
                Ok((blobs, kit, laid))
            });
            match stored {
                Ok((blobs, ..)) if blobs.is_empty() => told["empty"] = json!(true),
                Ok((blobs, kit, laid)) => {
                    if one {
                        told["blob"] = blobs[0]["blob"].clone();
                        if lap.is_some() {
                            told["laid"] = json!(laid);
                        }
                    } else {
                        told["passes"] = json!(blobs);
                    }
                    if let Some(kit) = kit {
                        told["kit"] = json!(kit);
                    }
                }
                Err(e) => {
                    kept = true;
                    told["error"] = json!(e);
                }
            }
            told
        })
        .collect();
    let path = run.log.close();
    answer["midi"] = json!({
        "len": lap.map_or(len, |lap| len.min(lap)),
        "measured": run.loopback.is_some(),
        "tracks": tracks,
    });
    if let Some(lap) = lap {
        answer["midi"]["passes"] = json!(len.div_ceil(lap));
    }
    if kept {
        answer["midi"]["path"] = json!(path.to_string_lossy());
    } else {
        let _ = std::fs::remove_file(&path);
    }
    Ok(answer)
}

/// The kit a drum track is read with, and its text where it is the port's
/// own (the track names none).
fn kit_of(want: &MidiTrackWant, midi: &Midi) -> (Option<Kit>, Option<String>) {
    let own = (want.is_drums() && want.kit.is_none()).then(|| midi.kit_text(&want.device));
    let kit = want.is_drums().then(|| {
        let text = want.kit.as_ref().or(own.as_ref());
        Kit::from_text(text.map_or("gm", String::as_str))
    });
    (kit, own)
}

/// A track's clips' files with their passes (from 0), and, for drums whose
/// track names no kit, the kit they were played with; the passes that had
/// notes.
type Clips = (Vec<(u32, Vec<u8>)>, Option<String>, usize);

/// The clips of a track, those without notes left out: one, or over a loop
/// (`lap`) one for each pass that is no overdub.
fn clips(
    run: &Running,
    want: &MidiTrackWant,
    ticks: &[i64],
    len: u64,
    lap: Option<u64>,
    midi: &Midi,
) -> Result<Clips, String> {
    let ticks_of = |v: u64| u32::try_from(v).map_err(|_| "too long".to_string());
    let len = ticks_of(len)?;
    let device = run.devices.iter().position(|d| *d == want.device);
    let messages: Vec<Recorded> = (run.messages.iter().zip(ticks))
        .filter(|(m, _)| Some(m.device) == device)
        .map(|(m, &tick)| Recorded {
            us: m.us,
            tick,
            bytes: m.bytes,
        })
        .collect();
    let (kit, own) = kit_of(want, midi);
    let mut laid = 1;
    let made = match lap {
        None => vec![(0, MidiClip::from_take(&messages, len, kit.as_ref()))],
        Some(lap) => {
            let over = run.looped.is_some_and(|l| l.overdub);
            let passes = MidiClip::passes(&messages, len, ticks_of(lap)?, kit.as_ref(), over);
            laid = passes.len();
            if over {
                let all = passes.iter();
                let all = all.fold(MidiClip::default(), |all, (_, clip)| all.with(clip, 0));
                vec![(0, all)]
            } else {
                passes
            }
        }
    };
    let made = made
        .into_iter()
        .filter(|(_, clip)| !clip.notes().is_empty());
    Ok((
        made.map(|(pass, clip)| (pass, clip.to_smf())).collect(),
        own,
        laid,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn want(track: &str, device: &str, sound: &str) -> MidiTrackWant {
        MidiTrackWant {
            project: "song".into(),
            track: track.into(),
            device: device.into(),
            sound: sound.into(),
            kit: None,
        }
    }

    fn sent(takes: &Takes) -> Vec<(String, u8, u8)> {
        let notes = takes.notes.lock().unwrap();
        let notes = notes.as_ref().unwrap().try_iter();
        notes.map(|n| (n.track, n.key, n.velocity)).collect()
    }

    fn note(track: &str, key: u8, velocity: u8) -> (String, u8, u8) {
        (track.into(), key, velocity)
    }

    #[test]
    fn a_monitored_track_sounds_what_is_played_on_its_port() {
        let takes = Takes::new();
        let kits = Kits::default();
        let (piano, drums) = (want("m1", "D1", "chords"), want("m2", "aD5", "drums"));
        takes.received("D1", &[0x90, 60, 80]);
        takes.monitor(vec![piano.clone(), drums.clone()], &kits);
        takes.received("D1", &[0x90, 60, 80]);
        takes.received("D1", &[0xFE]);
        takes.received("D1", &[0xB0, 64, 127]);
        takes.received("D1", &[0x90, 60, 90]);
        takes.received("other", &[0x90, 61, 90]);
        takes.received("aD5", &[0x99, 38, 70]);
        takes.received("aD5", &[0x89, 38, 0]);
        let expected = [
            note("m1", 60, 80),
            note("m1", 60, 0),
            note("m1", 60, 90),
            note("m2", 38, 70),
        ];
        assert_eq!(sent(&takes), expected);

        // The key held goes on with its track, and is let go of with it.
        takes.monitor(vec![drums, piano.clone()], &kits);
        assert_eq!(sent(&takes), []);
        takes.monitor(vec![], &kits);
        assert_eq!(sent(&takes), [note("m1", 60, 0)]);
        takes.monitor(vec![piano], &kits);
        takes.received("D1", &[0x90, 64, 80]);
        takes.close_device("D1");
        takes.received("D1", &[0x80, 64, 0]);
        assert_eq!(sent(&takes), [note("m1", 64, 80), note("m1", 64, 0)]);
    }

    #[test]
    fn a_message_belongs_to_what_was_heard_as_it_came() {
        assert_eq!(late_ms(None), 0.0);
        assert_eq!(late_ms(Some(58.5)), 50.5);
        assert_eq!(late_ms(Some(3.0)), 0.0);
        // A second here is 0.4 s there; the sound had left 50 ms before.
        let there = heard_ns(1_000_000, -600_000_000, 50.0);
        assert_eq!(there, 350_000_000);
        assert_eq!(heard_ns(0, -1, 50.0), 0);
    }

    #[test]
    fn a_monitored_kit_follows_its_changes() {
        let takes = Takes::new();
        let mut kits = Kits::default();
        let mut own = want("m2", "aD5", "drums");
        own.kit = Some("ad5, 47=crash1.bow".into());
        takes.monitor(vec![want("m1", "aD5", "drums"), own], &kits);
        let change = serde_json::from_str(r#"{"note":47,"pad":"snare"}"#).unwrap();
        kits.set("aD5", vec![change]);
        takes.set_kit("aD5", &kits.kit("aD5"));
        takes.received("aD5", &[0x99, 47, 70]);
        assert_eq!(sent(&takes), [note("m1", 38, 70), note("m2", 49, 70)]);
    }

    #[test]
    fn what_is_played_becomes_clips_without_an_audio_input() {
        use crate::engine::tests::{counted_in, engine};
        let engine = engine();
        let midi = Midi::new(std::env::temp_dir().join("band-sheets-no-such/midi.json"));
        engine.start().unwrap();
        let tempo = json!({ "bpm": 240, "beatsPerBar": 4 });
        engine.call("transport.tempo", tempo).unwrap();
        let start = |tracks: Vec<MidiTrackWant>| record_start(&engine, &midi, &[], tracks, None);
        let logs = || {
            let run = midi.takes().running.lock().unwrap();
            run.as_ref().map(|r| r.log.path.clone())
        };
        let tracks = vec![
            want("m1", "D1", "chords"),
            want("m2", "aD5", "drums"),
            want("m3", "nobody", "lead"),
        ];

        // Stopped in the count-in: nothing is kept.
        assert_eq!(midi.takes().recorded(0), Value::Null);
        let started = start(tracks.clone()).unwrap();
        assert_eq!(started, json!({ "tick": 0, "takes": [] }));
        let log = logs().unwrap();
        midi.feed("D1", &[0x90, 60, 80]);
        midi.feed("D1", &[0xB0, 64, 127]);
        midi.feed("aD5", &[0x89, 38, 64]);
        let drawn = midi.takes().recorded(0);
        assert_eq!(drawn["next"], 3);
        assert_eq!(drawn["tracks"][1], json!({ "track": "m2", "device": 1 }));
        let us = |i: usize| drawn["notes"][i][1].as_u64().unwrap();
        assert_eq!(
            drawn["notes"],
            json!([[0, us(0), 60, 80], [1, us(1), 38, 0]])
        );
        assert!(us(1) <= drawn["now"].as_u64().unwrap());
        assert_eq!(midi.takes().recorded(3)["notes"], json!([]));
        let audio = |_: &Path| -> Result<String, String> { panic!("no takes") };
        let stopped = record_stop(&engine, &midi, audio, |_| panic!("no clips")).unwrap();
        assert_eq!(stopped, json!({ "cancelled": true }));
        assert!(!log.exists());

        // A beat is 250 ms.
        start(tracks.clone()).unwrap();
        let log = logs().unwrap();
        counted_in(&engine);
        std::thread::sleep(Duration::from_millis(300));
        let first = Instant::now();
        midi.feed("D1", &[0x90, 60, 80]);
        midi.feed("aD5", &[0x99, 38, 90]);
        std::thread::sleep(Duration::from_millis(500));
        midi.feed("D1", &[0x80, 60, 0]);
        let held = first.elapsed().as_secs_f64();
        std::thread::sleep(Duration::from_millis(100));
        let mut clips = Vec::new();
        let done = record_stop(&engine, &midi, audio, |bytes| {
            clips.push(MidiClip::from_smf(bytes).unwrap());
            match clips.len() {
                1 => Ok("a.mid".into()),
                _ => Err("disk full".into()),
            }
        })
        .unwrap();
        let len = done["midi"]["len"].as_u64().unwrap();
        assert!((2_800..6_000).contains(&len), "{done}");
        assert_eq!(done["takes"], json!([]));
        assert_eq!(done["midi"]["measured"], false);
        assert_eq!(
            done["midi"]["tracks"],
            json!([
                { "project": "song", "track": "m1", "blob": "a.mid" },
                { "project": "song", "track": "m2", "error": "disk full" },
                { "project": "song", "track": "m3", "empty": true },
            ])
        );
        let note = clips[0].notes()[0];
        assert_eq!((note.key, note.velocity), (60, 80));
        // The moment counts, not when the engine was asked.
        let expected = held * 3_840.0;
        let off = (f64::from(note.len) - expected).abs();
        assert!(off < 25.0, "{} for {expected}", note.len);
        assert!((500..3_000).contains(&note.at), "{note:?}");
        assert!(clips[1].notes()[0].at.abs_diff(note.at) < 10);
        // One clip was not stored: what was played stays.
        assert_eq!(done["midi"]["path"], log.to_str().unwrap());
        let text = std::fs::read_to_string(&log).unwrap();
        assert_eq!(text.lines().count(), 4, "{text}");
        std::fs::remove_file(&log).unwrap();

        // One that nobody stopped is not the next recording's, and stays.
        start(tracks.clone()).unwrap();
        let log = logs().unwrap();
        midi.feed("D1", &[0x90, 60, 80]);
        midi.takes().forget();
        assert!(log.exists() && logs().is_none());
        std::fs::remove_file(&log).unwrap();
        engine.record_stop(&[], audio).unwrap();

        // The engine dies: the error says where it is.
        start(tracks).unwrap();
        let log = logs().unwrap();
        midi.feed("D1", &[0x90, 60, 80]);
        engine.call("debug.crash", Value::Null).unwrap();
        let until = Instant::now() + Duration::from_secs(15);
        while engine.status().crashes == 0 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        let failed = record_stop(&engine, &midi, audio, |_| panic!("no clips")).unwrap_err();
        assert!(failed.contains(log.to_str().unwrap()), "{failed}");
        std::fs::remove_file(&log).unwrap();
        engine.shutdown();
    }

    #[test]
    fn a_loops_passes_are_takes_or_one_overdubbed_clip() {
        use crate::engine::tests::{counted_in, engine};
        let engine = engine();
        let midi = Midi::new(std::env::temp_dir().join("band-sheets-no-such/midi.json"));
        engine.start().unwrap();
        let call = |method: &str, p: Value| engine.call(method, p).unwrap();
        call("master.gain", json!({ "gain": 0 }));
        call("project.set", json!({ "id": "song" }));
        let empty = json!({ "project": "song", "track": "m1", "instrument": "lead", "notes": [] });
        call("midi.set", empty.clone());
        // A pass is a second.
        call("transport.tempo", json!({ "bpm": 240, "beatsPerBar": 4 }));
        let bars = json!({ "on": true, "startBar": 1, "endBar": 2 });
        call("transport.loop", bars);
        let pass = || engine.status().meters.unwrap()["recording"]["pass"].as_u64();
        let until = |done: &dyn Fn() -> bool| {
            let end = Instant::now() + Duration::from_secs(5);
            while !done() {
                assert!(Instant::now() < end, "it never came");
                std::thread::sleep(Duration::from_millis(5));
            }
        };
        let hit = |key: u8| {
            midi.feed("D1", &[0x90, key, 100]);
            std::thread::sleep(Duration::from_millis(100));
            midi.feed("D1", &[0x80, key, 0]);
        };
        // A key in the first pass and one in the third, stopped in the fourth.
        let record = |overdub: bool, heard: &dyn Fn()| {
            let tracks = vec![want("m1", "D1", "lead"), want("m2", "aD5", "drums")];
            let looped = Some(MidiLoop { overdub });
            // The audio thread stops a moment after a stop was answered.
            until(&|| {
                engine
                    .status()
                    .meters
                    .is_some_and(|m| m["playing"] == false)
            });
            record_start(&engine, &midi, &[], tracks, looped).unwrap();
            counted_in(&engine);
            std::thread::sleep(Duration::from_millis(200));
            hit(60);
            until(&|| pass() == Some(2));
            heard();
            until(&|| pass() == Some(3));
            std::thread::sleep(Duration::from_millis(200));
            hit(64);
            until(&|| pass() == Some(4));
            let mut clips = Vec::new();
            let audio = |_: &Path| -> Result<String, String> { panic!("no takes") };
            let done = record_stop(&engine, &midi, audio, |bytes| {
                clips.push(MidiClip::from_smf(bytes).unwrap());
                Ok(format!("{}.mid", clips.len()))
            });
            (done.unwrap()["midi"].clone(), clips)
        };
        let peak = || {
            let meters = engine.status().meters.unwrap();
            let peak = &meters["channels"]["song"]["track"]["m1"][0];
            peak.as_f64().unwrap_or(0.0)
        };
        let keys = |clip: &MidiClip| -> Vec<u8> { clip.notes().iter().map(|n| n.key).collect() };

        let silent = || {
            let end = Instant::now() + Duration::from_millis(500);
            while Instant::now() < end {
                assert!(peak() < 1e-3, "a take does not sound in the next");
                std::thread::sleep(Duration::from_millis(5));
            }
        };
        let (told, clips) = record(false, &silent);
        assert_eq!((&told["len"], &told["passes"]), (&json!(3_840), &json!(4)));
        assert_eq!(
            told["tracks"],
            json!([
                { "project": "song", "track": "m1", "passes": [
                    { "pass": 1, "blob": "1.mid" }, { "pass": 3, "blob": "2.mid" }] },
                { "project": "song", "track": "m2", "empty": true },
            ])
        );
        assert_eq!(clips.iter().map(keys).collect::<Vec<_>>(), [[60], [64]]);
        assert!(clips.iter().all(|c| c.notes()[0].at < 1_920));

        let (told, clips) = record(true, &|| until(&|| peak() > 0.02));
        assert_eq!(told["tracks"][0]["blob"], "1.mid");
        assert_eq!(told["tracks"][0]["laid"], 2);
        assert_eq!(told["passes"], 4);
        let mut both = keys(&clips[0]);
        both.sort_unstable();
        assert_eq!((clips.len(), both), (1, vec![60, 64]));
        // The page's notes are the track's again.
        assert_eq!(
            Value::Object(engine.midi_params("song", "m1").unwrap()),
            empty
        );
        call("transport.play", json!({}));
        silent();
        engine.shutdown();
    }

    /// The first moment (ms from the window's start) a hit is heard: over a
    /// tenth of the window's peak, and well over what was there before.
    fn onset(samples: &[f32], rate: f64) -> Option<f64> {
        let peak = |s: &[f32]| s.iter().fold(0.0_f32, |p, v| p.max(v.abs()));
        let quiet = peak(&samples[..samples.len() / 20]);
        let loudest = peak(samples);
        if loudest < 0.002 || loudest < quiet * 8.0 {
            return None;
        }
        let over = (loudest * 0.1).max(quiet * 2.0);
        let first = samples.iter().position(|v| v.abs() >= over)?;
        Some(first as f64 / rate * 1_000.0)
    }

    #[test]
    fn an_onset_is_where_the_sound_begins() {
        let mut samples = vec![0.0005_f32; 9_600];
        for (i, v) in samples.iter_mut().enumerate().skip(4_800) {
            *v = 0.5 * (-((i - 4_800) as f32) / 2_000.0).exp();
        }
        assert_eq!(onset(&samples, 48_000.0), Some(100.0));
        assert_eq!(onset(&vec![0.001; 9_600], 48_000.0), None);
        // Another drum still rings.
        assert_eq!(onset(&vec![0.2; 9_600], 48_000.0), None);
    }

    /// By hand, with drums on MIDI whose sound goes into the input: how far
    /// a hit's MIDI is from its sound (docs/midi-design.md §1; about 0 now
    /// that `late_ms` is taken off). Records 30 hits, two minutes at most,
    /// every channel, with `MIDI_TIMING_AUDIO` (a copy of audio.json) into
    /// `MIDI_TIMING_DIR`; what is there already is only read.
    #[test]
    #[ignore = "needs an instrument and someone who plays it"]
    fn how_far_midi_is_from_its_sound() {
        use crate::engine::tests::{counted_in, engine_with};
        use std::collections::BTreeMap;
        let dir = PathBuf::from(std::env::var("MIDI_TIMING_DIR").expect("MIDI_TIMING_DIR"));
        let answer = dir.join("answer.json");
        if !answer.exists() {
            std::fs::create_dir_all(&dir).unwrap();
            let settings = std::env::var("MIDI_TIMING_AUDIO").expect("a copy of audio.json");
            let engine = engine_with(Some(settings.into()));
            let midi = Midi::with_ports(dir.join("midi.json"));
            let device = midi.inputs().inputs.into_iter();
            let mut device = device.filter(|d| d.to_ascii_lowercase().contains("ad5"));
            let device = device.next_back().expect("no aD5");
            engine.start().unwrap();
            let tempo = json!({ "bpm": 120, "beatsPerBar": 4 });
            engine.call("transport.tempo", tempo).unwrap();
            let channels = std::env::var("MIDI_TIMING_CHANNELS").map_or(14, |c| c.parse().unwrap());
            let takes: Vec<WantedTake> = (1..=channels)
                .map(|c| WantedTake { channels: vec![c] })
                .collect();
            let tracks = vec![want("m1", &device, "drums")];
            let started = record_start(&engine, &midi, &takes, tracks, None).unwrap();
            println!("{started}");
            counted_in(&engine);
            println!("PLAY");
            let hits = || {
                let run = midi.takes().running.lock().unwrap();
                let messages = run.as_ref().map_or(&[][..], |r| &r.messages);
                let on = |m: &&Message| m.bytes[0] & 0xF0 == 0x90 && m.bytes[2] > 0;
                messages.iter().filter(on).count()
            };
            let until = Instant::now() + Duration::from_secs(120);
            while hits() < 30 && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(200));
            }
            println!("{} hits", hits());
            std::thread::sleep(Duration::from_millis(500));
            let mut n = 0;
            let done = record_stop(
                &engine,
                &midi,
                |take| {
                    n += 1;
                    let name = format!("{n}.{}", take.extension().unwrap().to_str().unwrap());
                    std::fs::copy(take, dir.join(&name)).map_err(|e| e.to_string())?;
                    Ok(name)
                },
                |clip| {
                    std::fs::write(dir.join("a.mid"), clip).map_err(|e| e.to_string())?;
                    Ok("a.mid".into())
                },
            )
            .unwrap();
            engine.shutdown();
            std::fs::write(&answer, done.to_string()).unwrap();
        }
        let done: Value = serde_json::from_slice(&std::fs::read(&answer).unwrap()).unwrap();
        println!("{done}");
        let clip = MidiClip::from_smf(&std::fs::read(dir.join("a.mid")).unwrap()).unwrap();
        let rate = done["rate"].as_f64().unwrap();
        let start = done["in"].as_f64().unwrap();
        // 120 bpm: 1920 ticks a second.
        let hits: Vec<(f64, u8)> = (clip.notes().iter())
            .map(|n| (f64::from(n.at) / 1_920.0, n.key))
            .collect();
        for take in done["takes"].as_array().unwrap() {
            let path = dir.join(take["blob"].as_str().unwrap());
            let mut audio = ice_engine::audio::open(&path).unwrap();
            let frames = audio.info.frames;
            let samples = ice_engine::audio::read_range(&path, &mut audio, 0, frames).unwrap();
            let mut by_note: BTreeMap<u8, Vec<f64>> = BTreeMap::new();
            for (i, &(at, key)) in hits.iter().enumerate() {
                // Only a hit alone: nothing 200 ms before or 150 ms after.
                let alone = (i == 0 || at - hits[i - 1].0 > 0.2)
                    && hits.get(i + 1).is_none_or(|n| n.0 - at > 0.15);
                let from = start + (at - 0.12) * rate;
                let to = from + 0.24 * rate;
                if !alone || from < 0.0 || to >= samples.len() as f64 {
                    continue;
                }
                if let Some(ms) = onset(&samples[from as usize..to as usize], rate) {
                    by_note.entry(key).or_default().push(ms - 120.0);
                }
            }
            let mut all: Vec<f64> = by_note.values().flatten().copied().collect();
            println!("{} ({} hits)", path.display(), all.len());
            for (key, found) in by_note.iter_mut().chain([(&255, &mut all)]) {
                found.sort_by(f64::total_cmp);
                if let (Some(low), Some(high)) = (found.first(), found.last()) {
                    let middle = found[found.len() / 2];
                    let n = found.len();
                    println!("  {key}: {middle:.1} ms ({low:.1} – {high:.1}, {n})");
                }
            }
        }
    }
}

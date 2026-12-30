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
use std::sync::Mutex;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use band_sheets_core::midi_clip::{MidiClip, Recorded};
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

/// A key pressed or (`velocity` 0) let go of now.
#[derive(Clone, Debug)]
pub struct LiveNote {
    pub project: String,
    pub track: String,
    pub key: u8,
    pub velocity: u8,
    at: Instant,
}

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
    log: Log,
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

    fn begin(&self, tracks: Vec<MidiTrackWant>, clock: i64, tick: &Value, log: Log) {
        let mut devices: Vec<String> = Vec::new();
        for want in &tracks {
            if !devices.contains(&want.device) {
                devices.push(want.device.clone());
            }
        }
        let head = json!({
            "tracks": tracks, "devices": devices, "tick": tick, "clockNs": clock,
        });
        let _ = log.lines.send(head.to_string());
        self.forget();
        *self.running.lock().unwrap() = Some(Running {
            tracks,
            devices,
            messages: Vec::new(),
            clock,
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
    fn drop_empty(&self, run: Running) -> Option<PathBuf> {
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
/// ports. The engine's answer.
pub fn record_start(
    engine: &Engine,
    midi: &Midi,
    takes: &[WantedTake],
    tracks: Vec<MidiTrackWant>,
) -> Result<Value, String> {
    if tracks.is_empty() {
        let answer = engine.record_start(takes, false)?;
        midi.takes().forget();
        return Ok(answer);
    }
    if let Some(want) = tracks.iter().find(|t| !midi.has_input(&t.device)) {
        return Err(format!("no MIDI input: {}", want.device));
    }
    let hub = midi.takes();
    let log = Log::new(engine.takes_dir().ok_or("no folder for takes")?)?;
    // From here on only the count-in is missed, and only its first moment.
    let started = engine
        .clock_offset(|| hub.now_us() * 1_000)
        .and_then(|clock| Ok((clock, engine.record_start(takes, true)?)));
    match started {
        Ok((clock, answer)) => {
            hub.begin(tracks, clock, &answer["tick"], log);
            Ok(answer)
        }
        Err(e) => {
            let _ = std::fs::remove_file(log.close());
            Err(e)
        }
    }
}

/// Stops the recording: the takes as [`Engine::record_stop`] stores them
/// with `put`, and with MIDI tracks `midi: {len, tracks: [{project, track,
/// blob, kit?} | {project, track, empty: true} | {project, track, error}],
/// path?}` (`len` in ticks; `kit` = the text for the track's line when it had
/// none; `path` = where what was played stays when a clip was not stored).
pub fn record_stop(
    engine: &Engine,
    midi: &Midi,
    put: impl FnMut(&Path) -> Result<String, String>,
    mut put_midi: impl FnMut(&[u8]) -> Result<String, String>,
) -> Result<Value, String> {
    let hub = midi.takes();
    let Some(run) = hub.running.lock().unwrap().take() else {
        return engine.record_stop(&[], put);
    };
    let times: Vec<u64> = (run.messages.iter())
        .map(|m| u64::try_from((m.us * 1_000) as i64 + run.clock).unwrap_or(0))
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
    let len = answer["midi"]["len"].as_u64().unwrap_or(0);
    let ticks: Option<Vec<i64>> = answer["midi"]["ticks"]
        .as_array()
        .map(|t| t.iter().filter_map(Value::as_i64).collect())
        .filter(|t: &Vec<i64>| t.len() == run.messages.len());
    let mut kept = false;
    let tracks: Vec<Value> = (run.tracks.iter())
        .map(|want| {
            let mut told = json!({ "project": want.project, "track": want.track });
            let made = match &ticks {
                Some(ticks) => clip(&run, want, ticks, len, midi),
                None => Err("the engine gave no places".into()),
            };
            let stored = made.and_then(|(bytes, kit)| match bytes {
                Some(bytes) => Ok((Some(put_midi(&bytes)?), kit)),
                None => Ok((None, kit)),
            });
            match stored {
                Ok((Some(blob), kit)) => {
                    told["blob"] = json!(blob);
                    if let Some(kit) = kit {
                        told["kit"] = json!(kit);
                    }
                }
                Ok((None, _)) => told["empty"] = json!(true),
                Err(e) => {
                    kept = true;
                    told["error"] = json!(e);
                }
            }
            told
        })
        .collect();
    let path = run.log.close();
    answer["midi"] = json!({ "len": len, "tracks": tracks });
    if kept {
        answer["midi"]["path"] = json!(path.to_string_lossy());
    } else {
        let _ = std::fs::remove_file(&path);
    }
    Ok(answer)
}

/// A clip's file and, for drums whose track names no kit, the kit it was
/// played with.
type Clip = (Option<Vec<u8>>, Option<String>);

/// The clip of a track; no bytes when no note was played.
fn clip(
    run: &Running,
    want: &MidiTrackWant,
    ticks: &[i64],
    len: u64,
    midi: &Midi,
) -> Result<Clip, String> {
    let len = u32::try_from(len).map_err(|_| "too long".to_string())?;
    let device = run.devices.iter().position(|d| *d == want.device);
    let messages: Vec<Recorded> = (run.messages.iter().zip(ticks))
        .filter(|(m, _)| Some(m.device) == device)
        .map(|(m, &tick)| Recorded {
            us: m.us,
            tick,
            bytes: m.bytes,
        })
        .collect();
    let own = (want.is_drums() && want.kit.is_none()).then(|| midi.kit_text(&want.device));
    let kit = want.is_drums().then(|| {
        let text = want.kit.as_ref().or(own.as_ref());
        Kit::from_text(text.map_or("gm", String::as_str))
    });
    let clip = MidiClip::from_take(&messages, len, kit.as_ref());
    let bytes = (!clip.notes().is_empty()).then(|| clip.to_smf());
    Ok((bytes, own))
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
        let start = |tracks: Vec<MidiTrackWant>| record_start(&engine, &midi, &[], tracks);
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
        let started = start(tracks.clone()).unwrap();
        assert_eq!(started, json!({ "tick": 0, "takes": [] }));
        let log = logs().unwrap();
        midi.feed("D1", &[0x90, 60, 80]);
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
}

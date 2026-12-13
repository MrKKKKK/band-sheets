//! The engine's side of the protocol: JSON-RPC 2.0, one message per line on
//! the engine's stdin (requests from the app) and stdout (answers, and the
//! `engine.meters` / `engine.device` notifications). Only commands and meter
//! values travel; audio stays in the engine.
//!
//! Methods (params in camelCase):
//! - `engine.hello` → the engine and its output (`host`, `device`,
//!   `outputId`, `sampleRate`, `channels`, `format`, `bufferFrames` /
//!   `requestedBufferFrames`, `fallback` when the chosen output was missing,
//!   `error` when no output could be opened), `protocol`, `maxProjects`.
//! - `engine.ping` → `{}`; `engine.status` → the transport and counters.
//! - `engine.devices` → `{outputs, inputs}` (answered by the main loop, which
//!   owns the sound card: [`Reply::Devices`]).
//! - `audio.open {output?, input?, sampleRate?, bufferFrames?}` (null or
//!   missing = the default) → the new `engine.hello`: the main loop reopens
//!   the output ([`Reply::Open`]), then [`Server::attach`] gives the new
//!   output everything sent so far. The transport stops there, at the same
//!   time.
//! - `transport.play` / `transport.stop` / `transport.seek {seconds}` /
//!   `transport.tempo {bpm, beatsPerBar}` / `transport.loop {on, startBar?,
//!   endBar?}` (1-based bars, end not included) / `transport.click {on,
//!   gain?}` (the metronome on the master).
//! - `project.set {id, gain?, mute?, tone?}` (adds the project's bus the
//!   first time) / `project.remove {id}` / `master.gain {gain}`.
//! - `test.tone {on}`: A4 at −18 dBFS on the master, also while stopped.
//! - `meters.rate {hz}` (0 = off, at most 60; 30 at start).
//! - `engine.shutdown` (answers, then exits), `debug.crash` (aborts the
//!   process at once: how a crashed plugin looks to the app) and
//!   `debug.hang` (stops answering and sending meters, a hung plugin).
//!
//! Notifications: `engine.meters` (see [`Server::meters`]) and
//! `engine.device` (the new `engine.hello` after the engine reopened a lost
//! output by itself).

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::mix::{BusSettings, Command, MAX_PROJECTS, Shared};

pub const PROTOCOL: u32 = 2;
pub const DEFAULT_METERS_HZ: u32 = 30;
/// Glitches are counted over this window (`underruns10m`).
pub const UNDERRUN_WINDOW: Duration = Duration::from_secs(600);

/// The output the engine opened (or why it has none).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DeviceInfo {
    pub host: String,
    pub device: String,
    /// The host's id of the device (stable across runs; what the settings
    /// save).
    pub output_id: Option<String>,
    pub sample_rate: u32,
    pub channels: u16,
    /// The sample format written (`f32`, `i16`, …).
    pub format: String,
    /// The buffer the host says it uses, when it says one; the real one is
    /// in the meters (`bufferFrames` of the last callback).
    pub buffer_frames: Option<u32>,
    /// The buffer asked for (the settings), when one was.
    pub requested_buffer_frames: Option<u32>,
    /// The chosen output was not found: the default one is used.
    pub fallback: bool,
    pub error: Option<String>,
}

/// What `audio.open` asks for (and the engine starts with: `--audio`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AudioSettings {
    pub output: Option<String>,
    pub input: Option<String>,
    pub sample_rate: Option<u32>,
    pub buffer_frames: Option<u32>,
}

impl AudioSettings {
    /// Reads `{output, input, sampleRate, bufferFrames}`; null or missing
    /// is the default.
    pub fn from_json(p: &Map<String, Value>) -> Result<Self, String> {
        let text = |key: &str| -> Result<Option<String>, String> {
            match p.get(key) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::String(s)) if !s.is_empty() => Ok(Some(s.clone())),
                _ => Err(format!("{key} must be a device id or null")),
            }
        };
        let number =
            |key: &str, range: std::ops::RangeInclusive<u64>| -> Result<Option<u32>, String> {
                match p.get(key) {
                    None | Some(Value::Null) => Ok(None),
                    Some(v) => v
                        .as_u64()
                        .filter(|n| range.contains(n))
                        .map(|n| Some(n as u32))
                        .ok_or_else(|| {
                            format!("{key} must be {}-{} or null", range.start(), range.end())
                        }),
                }
            };
        Ok(Self {
            output: text("output")?,
            input: text("input")?,
            sample_rate: number("sampleRate", 8_000..=384_000)?,
            buffer_frames: number("bufferFrames", 16..=8_192)?,
        })
    }
}

/// What the main loop does after a line.
#[derive(Debug, PartialEq)]
pub enum Reply {
    /// Write this line (an answer).
    Answer(Value),
    /// Nothing to write (a notification).
    Nothing,
    /// Write this answer, then exit.
    Shutdown(Value),
    /// Abort the process now.
    Crash,
    /// Stop answering and sending meters, without exiting.
    Hang,
    /// List the sound cards and answer (the main loop owns them).
    Devices(Value),
    /// Reopen the output with these settings, `attach` it and answer with
    /// the new `engine.hello`.
    Open(Value, AudioSettings),
}

pub struct Server {
    commands: Option<rtrb::Producer<Command>>,
    shared: Arc<Shared>,
    info: DeviceInfo,
    slots: [Option<String>; MAX_PROJECTS],
    buses: [BusSettings; MAX_PROJECTS],
    meters_hz: u32,
    // What was sent, so a new output gets it back (`attach`).
    tempo: (f64, u32),
    master_gain: f32,
    loop_bars: Option<(u32, u32)>,
    click: (bool, f32),
    test_tone: bool,
    // Glitches seen by the meters: (when, how many) within the window.
    underrun_log: VecDeque<(Instant, u64)>,
    underruns_seen: u64,
    /// The position while there is no output (no rate to count frames in).
    held_seconds: f64,
}

fn error(id: &Value, code: i64, message: impl Into<String>) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

/// An answer.
pub fn result(id: &Value, value: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": value })
}

/// A failed answer (for the main loop's own replies).
pub fn failure(id: &Value, message: impl Into<String>) -> Value {
    error(id, -32000, message)
}

fn round(v: f32) -> f64 {
    (f64::from(v) * 10_000.0).round() / 10_000.0
}

impl Server {
    /// `commands` is `None` when no output could be opened: the engine still
    /// answers, so the app can say why.
    pub fn new(
        commands: Option<rtrb::Producer<Command>>,
        shared: Arc<Shared>,
        info: DeviceInfo,
    ) -> Self {
        Self {
            commands,
            shared,
            info,
            slots: Default::default(),
            buses: [BusSettings::default(); MAX_PROJECTS],
            meters_hz: DEFAULT_METERS_HZ,
            tempo: (120.0, 4),
            master_gain: 1.0,
            loop_bars: None,
            click: (false, 1.0),
            test_tone: false,
            underrun_log: VecDeque::new(),
            underruns_seen: 0,
            held_seconds: 0.0,
        }
    }

    pub fn meters_hz(&self) -> u32 {
        self.meters_hz
    }

    /// A new output (or none, with `info.error`): it gets everything sent so
    /// far, stopped at the same time. Call with the old output gone.
    pub fn attach(&mut self, commands: Option<rtrb::Producer<Command>>, info: DeviceInfo) {
        let seconds = self.seconds();
        self.held_seconds = seconds;
        self.commands = commands;
        self.info = info;
        self.shared.lost.store(false, Ordering::Relaxed);
        self.shared.playing.store(false, Ordering::Relaxed);
        let frame = (seconds * f64::from(self.info.sample_rate)).round() as u64;
        self.shared.frame.store(frame, Ordering::Relaxed);
        let mut replay = vec![
            Command::Tempo {
                bpm: self.tempo.0,
                beats_per_bar: self.tempo.1,
            },
            Command::MasterGain(self.master_gain),
            Command::Loop(self.loop_bars),
            Command::Click {
                on: self.click.0,
                gain: self.click.1,
            },
            Command::TestTone(self.test_tone),
            Command::Seek(frame),
        ];
        for (slot, id) in self.slots.iter().enumerate() {
            if id.is_some() {
                replay.push(Command::Project {
                    slot,
                    bus: self.buses[slot],
                });
            }
        }
        if let Some(tx) = self.commands.as_mut() {
            for command in replay {
                // A fresh ring holds far more than this.
                let _ = tx.push(command);
            }
        }
    }

    /// The output in use.
    pub fn info(&self) -> &DeviceInfo {
        &self.info
    }

    fn send(&mut self, command: Command) -> Result<(), (i64, String)> {
        let Some(tx) = self.commands.as_mut() else {
            let why = self.info.error.clone().unwrap_or_default();
            return Err((-32001, format!("no audio output: {why}")));
        };
        tx.push(command)
            .map_err(|_| (-32002, "the engine is busy: try again".to_string()))
    }

    fn seconds(&self) -> f64 {
        if self.info.sample_rate == 0 {
            return self.held_seconds;
        }
        let rate = f64::from(self.info.sample_rate);
        self.shared.frame.load(Ordering::Relaxed) as f64 / rate
    }

    /// `engine.hello`'s result (also `audio.open`'s and `engine.device`'s).
    pub fn hello(&self) -> Value {
        let i = &self.info;
        json!({
            "name": "ice-engine",
            "version": env!("CARGO_PKG_VERSION"),
            "protocol": PROTOCOL,
            "host": i.host,
            "device": i.device,
            "outputId": i.output_id,
            "sampleRate": i.sample_rate,
            "channels": i.channels,
            "format": i.format,
            "bufferFrames": i.buffer_frames,
            "requestedBufferFrames": i.requested_buffer_frames,
            "fallback": i.fallback,
            "error": i.error,
            "maxProjects": MAX_PROJECTS,
        })
    }

    /// Answers one line.
    pub fn handle(&mut self, line: &str) -> Reply {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return Reply::Answer(error(&Value::Null, -32700, "parse error"));
        };
        let method = message.get("method").and_then(Value::as_str);
        let id = message.get("id").cloned();
        let (Some(method), Some(id)) = (method, id) else {
            // A notification (or an answer): the engine takes none yet.
            return Reply::Nothing;
        };
        let empty = Map::new();
        let params = message
            .get("params")
            .and_then(Value::as_object)
            .unwrap_or(&empty);
        match method {
            "engine.shutdown" => Reply::Shutdown(result(&id, json!({}))),
            "debug.crash" => Reply::Crash,
            "debug.hang" => Reply::Hang,
            "engine.devices" => Reply::Devices(id),
            "audio.open" => match AudioSettings::from_json(params) {
                Ok(settings) => Reply::Open(id, settings),
                Err(why) => Reply::Answer(error(&id, -32602, why)),
            },
            _ => Reply::Answer(match self.call(method, params) {
                Ok(value) => result(&id, value),
                Err((code, why)) => error(&id, code, why),
            }),
        }
    }

    fn call(&mut self, method: &str, p: &Map<String, Value>) -> Result<Value, (i64, String)> {
        let invalid = |why: &str| (-32602, why.to_string());
        let number = |key: &str| p.get(key).and_then(Value::as_f64);
        let flag = |key: &str| {
            p.get(key)
                .and_then(Value::as_bool)
                .ok_or_else(|| invalid(&format!("{key} is true or false")))
        };
        match method {
            "engine.hello" => Ok(self.hello()),
            "engine.ping" => Ok(json!({})),
            "engine.status" => Ok(json!({
                "playing": self.shared.playing.load(Ordering::Relaxed),
                "seconds": self.seconds(),
                "callbacks": self.shared.callbacks.load(Ordering::Relaxed),
                "bufferFrames": self.shared.last_frames.load(Ordering::Relaxed),
                "underruns": self.shared.underruns.load(Ordering::Relaxed),
                "outputLost": self.shared.lost.load(Ordering::Relaxed),
            })),
            "transport.play" => self.send(Command::Play).map(|()| json!({})),
            "transport.stop" => self.send(Command::Stop).map(|()| json!({})),
            "transport.seek" => {
                let s = number("seconds")
                    .filter(|s| s.is_finite() && *s >= 0.0)
                    .ok_or_else(|| invalid("seconds must be 0 or more"))?;
                let frame = (s * f64::from(self.info.sample_rate)).round() as u64;
                self.send(Command::Seek(frame)).map(|()| json!({}))
            }
            "transport.tempo" => {
                let bpm = number("bpm")
                    .filter(|b| (20.0..=400.0).contains(b))
                    .ok_or_else(|| invalid("bpm must be 20-400"))?;
                let beats = p
                    .get("beatsPerBar")
                    .map(|v| v.as_u64().filter(|b| (1..=16).contains(b)))
                    .unwrap_or(Some(4))
                    .ok_or_else(|| invalid("beatsPerBar must be 1-16"))?
                    as u32;
                self.send(Command::Tempo {
                    bpm,
                    beats_per_bar: beats,
                })?;
                self.tempo = (bpm, beats);
                Ok(json!({}))
            }
            "transport.loop" => {
                let bars = if flag("on")? {
                    let bar = |key: &str| {
                        p.get(key)
                            .and_then(Value::as_u64)
                            .filter(|b| (1..=10_000).contains(b))
                            .map(|b| b as u32)
                            .ok_or_else(|| invalid(&format!("{key} must be 1-10000")))
                    };
                    let (start, end) = (bar("startBar")?, bar("endBar")?);
                    if end <= start {
                        return Err(invalid("endBar must be after startBar"));
                    }
                    Some((start, end))
                } else {
                    None
                };
                self.send(Command::Loop(bars))?;
                self.loop_bars = bars;
                Ok(json!({}))
            }
            "transport.click" => {
                let on = flag("on")?;
                let gain = match p.get("gain") {
                    None => self.click.1,
                    Some(g) => g
                        .as_f64()
                        .filter(|g| (0.0..=2.0).contains(g))
                        .ok_or_else(|| invalid("gain must be 0-2"))?
                        as f32,
                };
                self.send(Command::Click { on, gain })?;
                self.click = (on, gain);
                Ok(json!({}))
            }
            "test.tone" => {
                let on = flag("on")?;
                self.send(Command::TestTone(on))?;
                self.test_tone = on;
                Ok(json!({}))
            }
            "project.set" => {
                let id = p
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| invalid("id is required"))?;
                let slot = match self.slots.iter().position(|s| s.as_deref() == Some(id)) {
                    Some(slot) => slot,
                    None => self
                        .slots
                        .iter()
                        .position(Option::is_none)
                        .ok_or_else(|| invalid("too many projects"))?,
                };
                let was = self.slots[slot].is_some();
                let mut bus = if was {
                    self.buses[slot]
                } else {
                    BusSettings::default()
                };
                if let Some(gain) = p.get("gain") {
                    bus.gain = gain
                        .as_f64()
                        .filter(|g| (0.0..=2.0).contains(g))
                        .ok_or_else(|| invalid("gain must be 0-2"))?
                        as f32;
                }
                for (key, value) in [("mute", &mut bus.mute), ("tone", &mut bus.tone)] {
                    if let Some(v) = p.get(key) {
                        *value = v
                            .as_bool()
                            .ok_or_else(|| invalid("mute and tone are true or false"))?;
                    }
                }
                self.send(Command::Project { slot, bus })?;
                self.slots[slot] = Some(id.to_string());
                self.buses[slot] = bus;
                Ok(json!({ "slot": slot }))
            }
            "project.remove" => {
                let id = p.get("id").and_then(Value::as_str);
                let Some(slot) = self.slots.iter().position(|s| s.as_deref() == id) else {
                    return Ok(json!({ "removed": false }));
                };
                self.send(Command::Remove(slot))?;
                self.slots[slot] = None;
                Ok(json!({ "removed": true }))
            }
            "master.gain" => {
                let gain = number("gain")
                    .filter(|g| (0.0..=2.0).contains(g))
                    .ok_or_else(|| invalid("gain must be 0-2"))?;
                self.send(Command::MasterGain(gain as f32))?;
                self.master_gain = gain as f32;
                Ok(json!({}))
            }
            "meters.rate" => {
                let hz = p
                    .get("hz")
                    .and_then(Value::as_u64)
                    .filter(|h| *h <= 60)
                    .ok_or_else(|| invalid("hz must be 0-60"))?;
                self.meters_hz = hz as u32;
                Ok(json!({}))
            }
            _ => Err((-32601, format!("unknown method: {method}"))),
        }
    }

    /// Glitches within [`UNDERRUN_WINDOW`] before `now`, counting the ones
    /// the audio side has seen since the last call.
    fn underruns_in_window(&mut self, now: Instant) -> u64 {
        let total = self.shared.underruns.load(Ordering::Relaxed);
        if total > self.underruns_seen {
            self.underrun_log
                .push_back((now, total - self.underruns_seen));
        }
        self.underruns_seen = total;
        while self
            .underrun_log
            .front()
            .is_some_and(|(t, _)| now.duration_since(*t) > UNDERRUN_WINDOW)
        {
            self.underrun_log.pop_front();
        }
        self.underrun_log.iter().map(|(_, n)| n).sum()
    }

    /// The `engine.meters` notification: peaks since the last one (0 … 1)
    /// of the master and each project, the transport, and glitches.
    pub fn meters(&mut self, now: Instant) -> Value {
        let peaks = self.shared.take_peaks();
        let pair = |p: [f32; 2]| json!([round(p[0]), round(p[1])]);
        let mut projects = Map::new();
        for (slot, id) in self.slots.iter().enumerate() {
            if let Some(id) = id {
                projects.insert(id.clone(), pair(peaks[slot + 1]));
            }
        }
        let underruns10m = self.underruns_in_window(now);
        json!({
            "jsonrpc": "2.0",
            "method": "engine.meters",
            "params": {
                "playing": self.shared.playing.load(Ordering::Relaxed),
                "seconds": self.seconds(),
                "callbacks": self.shared.callbacks.load(Ordering::Relaxed),
                "bufferFrames": self.shared.last_frames.load(Ordering::Relaxed),
                "underruns": self.shared.underruns.load(Ordering::Relaxed),
                "underruns10m": underruns10m,
                "outputLost": self.shared.lost.load(Ordering::Relaxed),
                "click": self.click.0,
                "loop": self.loop_bars.map(|(a, b)| json!({ "startBar": a, "endBar": b })),
                "master": pair(peaks[0]),
                "projects": projects,
            }
        })
    }

    /// The `engine.device` notification: the output changed by itself.
    pub fn device_notice(&self) -> Value {
        json!({ "jsonrpc": "2.0", "method": "engine.device", "params": self.hello() })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mix::Renderer;

    fn info() -> DeviceInfo {
        DeviceInfo {
            host: "Test".into(),
            device: "Speakers".into(),
            sample_rate: 48_000,
            channels: 2,
            format: "f32".into(),
            ..DeviceInfo::default()
        }
    }

    fn engine() -> (Server, Renderer) {
        let (tx, rx) = rtrb::RingBuffer::new(64);
        let shared = Arc::new(Shared::default());
        let renderer = Renderer::new(48_000, 2, rx, shared.clone());
        (Server::new(Some(tx), shared, info()), renderer)
    }

    fn answer(server: &mut Server, line: &str) -> Value {
        match server.handle(line) {
            Reply::Answer(v) => v,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn hello_names_the_output() {
        let (mut s, _) = engine();
        let v = answer(
            &mut s,
            r#"{"jsonrpc":"2.0","id":1,"method":"engine.hello"}"#,
        );
        assert_eq!(v["id"], 1);
        assert_eq!(v["result"]["sampleRate"], 48_000);
        assert_eq!(v["result"]["protocol"], PROTOCOL);
        assert_eq!(v["result"]["maxProjects"], MAX_PROJECTS);
    }

    #[test]
    fn two_projects_play_into_one_master() {
        let (mut s, mut r) = engine();
        let call = |s: &mut Server, m: &str, p: Value| {
            answer(
                s,
                &json!({ "jsonrpc": "2.0", "id": 7, "method": m, "params": p }).to_string(),
            )
        };
        assert_eq!(
            call(
                &mut s,
                "project.set",
                json!({ "id": "song-a", "tone": true })
            )["result"]["slot"],
            0
        );
        assert_eq!(
            call(
                &mut s,
                "project.set",
                json!({ "id": "song-b", "tone": true })
            )["result"]["slot"],
            1
        );
        assert_eq!(
            call(
                &mut s,
                "project.set",
                json!({ "id": "song-a", "mute": true })
            )["result"]["slot"],
            0,
            "same id, same slot"
        );
        call(
            &mut s,
            "transport.tempo",
            json!({ "bpm": 90, "beatsPerBar": 3 }),
        );
        call(&mut s, "transport.play", json!({}));
        let mut out = vec![0.0; 9600];
        r.render(&mut out);
        let m = s.meters(Instant::now());
        assert_eq!(m["method"], "engine.meters");
        let p = &m["params"];
        assert_eq!(p["playing"], true);
        assert_eq!(p["seconds"], 0.1);
        assert_eq!(p["projects"]["song-a"][0], 0.0, "muted");
        assert!(p["projects"]["song-b"][0].as_f64().unwrap() > 0.1);
        assert!(p["master"][0].as_f64().unwrap() > 0.1);

        assert_eq!(
            call(&mut s, "project.remove", json!({ "id": "song-a" }))["result"]["removed"],
            true
        );
        assert_eq!(
            call(&mut s, "project.remove", json!({ "id": "song-a" }))["result"]["removed"],
            false
        );
        assert_eq!(
            call(&mut s, "project.set", json!({ "id": "song-c" }))["result"]["slot"],
            0,
            "the freed slot"
        );
    }

    #[test]
    fn bad_calls_are_errors_and_notifications_get_nothing() {
        let (mut s, _) = engine();
        assert_eq!(answer(&mut s, "{nope")["error"]["code"], -32700);
        let bad = answer(
            &mut s,
            r#"{"jsonrpc":"2.0","id":2,"method":"transport.tempo","params":{"bpm":5}}"#,
        );
        assert_eq!(bad["error"]["code"], -32602);
        let unknown = answer(&mut s, r#"{"jsonrpc":"2.0","id":3,"method":"nope"}"#);
        assert_eq!(unknown["error"]["code"], -32601);
        assert_eq!(
            s.handle(r#"{"jsonrpc":"2.0","method":"transport.play"}"#),
            Reply::Nothing
        );
        assert_eq!(
            s.handle(r#"{"jsonrpc":"2.0","id":4,"method":"debug.crash"}"#),
            Reply::Crash
        );
        assert_eq!(
            s.handle(r#"{"jsonrpc":"2.0","id":6,"method":"debug.hang"}"#),
            Reply::Hang
        );
        assert!(matches!(
            s.handle(r#"{"jsonrpc":"2.0","id":5,"method":"engine.shutdown"}"#),
            Reply::Shutdown(_)
        ));
        let rate = answer(
            &mut s,
            r#"{"jsonrpc":"2.0","id":6,"method":"meters.rate","params":{"hz":0}}"#,
        );
        assert!(rate.get("result").is_some());
        assert_eq!(s.meters_hz(), 0);
    }

    #[test]
    fn without_an_output_it_still_answers_and_says_why() {
        let shared = Arc::new(Shared::default());
        let info = DeviceInfo {
            error: Some("no output device".into()),
            ..DeviceInfo::default()
        };
        let mut s = Server::new(None, shared, info);
        let hello = answer(
            &mut s,
            r#"{"jsonrpc":"2.0","id":1,"method":"engine.hello"}"#,
        );
        assert_eq!(hello["result"]["error"], "no output device");
        let play = answer(
            &mut s,
            r#"{"jsonrpc":"2.0","id":2,"method":"transport.play"}"#,
        );
        assert_eq!(play["error"]["code"], -32001);
        assert!(
            play["error"]["message"]
                .as_str()
                .unwrap()
                .contains("no output device")
        );
    }

    fn call(s: &mut Server, m: &str, p: Value) -> Value {
        answer(
            s,
            &json!({ "jsonrpc": "2.0", "id": 9, "method": m, "params": p }).to_string(),
        )
    }

    #[test]
    fn a_new_output_gets_everything_back_stopped_at_the_same_time() {
        let (mut s, mut r) = engine();
        call(
            &mut s,
            "transport.tempo",
            json!({ "bpm": 90, "beatsPerBar": 3 }),
        );
        call(
            &mut s,
            "transport.click",
            json!({ "on": true, "gain": 0.5 }),
        );
        call(
            &mut s,
            "transport.loop",
            json!({ "on": true, "startBar": 2, "endBar": 4 }),
        );
        call(
            &mut s,
            "project.set",
            json!({ "id": "song-a", "tone": true }),
        );
        call(&mut s, "master.gain", json!({ "gain": 0.8 }));
        call(&mut s, "transport.seek", json!({ "seconds": 1.5 }));
        call(&mut s, "transport.play", json!({}));
        let mut out = vec![0.0; 960];
        r.render(&mut out);

        // An open that fails keeps the position for the next output.
        s.attach(
            None,
            DeviceInfo {
                sample_rate: 0,
                error: Some("no output device".into()),
                ..info()
            },
        );
        let seconds = s.meters(Instant::now())["params"]["seconds"]
            .as_f64()
            .unwrap();
        assert!((seconds - 1.51).abs() < 0.001, "{seconds}");

        // The output is reopened at 44.1 kHz.
        let (tx, rx) = rtrb::RingBuffer::new(64);
        let shared = s.shared.clone();
        let mut r = Renderer::new(44_100, 2, rx, shared.clone());
        s.attach(
            Some(tx),
            DeviceInfo {
                sample_rate: 44_100,
                ..info()
            },
        );
        r.render(&mut out);
        let m = s.meters(Instant::now());
        let p = &m["params"];
        assert_eq!(p["playing"], false, "stopped");
        let seconds = p["seconds"].as_f64().unwrap();
        assert!((seconds - 1.51).abs() < 0.001, "{seconds}");
        assert_eq!(p["click"], true);
        assert_eq!(p["loop"], json!({ "startBar": 2, "endBar": 4 }));
        assert!(p["projects"]["song-a"].is_array(), "the project is back");
        assert_eq!(s.hello()["sampleRate"], 44_100);

        // Playing again sounds the project and the click on the new output.
        call(&mut s, "transport.play", json!({}));
        r.render(&mut out);
        let m = s.meters(Instant::now());
        assert!(m["params"]["projects"]["song-a"][0].as_f64().unwrap() > 0.05);
    }

    #[test]
    fn audio_open_reads_its_settings() {
        let (mut s, _) = engine();
        let open = |s: &mut Server, p: Value| {
            s.handle(
                &json!({ "jsonrpc": "2.0", "id": 3, "method": "audio.open", "params": p })
                    .to_string(),
            )
        };
        assert_eq!(
            open(
                &mut s,
                json!({ "output": "wasapi:{x}", "sampleRate": 48000, "bufferFrames": 256 })
            ),
            Reply::Open(
                json!(3),
                AudioSettings {
                    output: Some("wasapi:{x}".into()),
                    input: None,
                    sample_rate: Some(48_000),
                    buffer_frames: Some(256),
                }
            )
        );
        assert_eq!(
            open(&mut s, json!({ "output": null })),
            Reply::Open(json!(3), AudioSettings::default())
        );
        let Reply::Answer(bad) = open(&mut s, json!({ "bufferFrames": 4 })) else {
            panic!()
        };
        assert_eq!(bad["error"]["code"], -32602);
        assert_eq!(
            s.handle(r#"{"jsonrpc":"2.0","id":4,"method":"engine.devices"}"#),
            Reply::Devices(json!(4))
        );
    }

    #[test]
    fn loop_click_and_tone_check_their_params() {
        let (mut s, _) = engine();
        for (m, p) in [
            (
                "transport.loop",
                json!({ "on": true, "startBar": 3, "endBar": 3 }),
            ),
            (
                "transport.loop",
                json!({ "on": true, "startBar": 0, "endBar": 2 }),
            ),
            ("transport.loop", json!({})),
            ("transport.click", json!({ "on": true, "gain": 3 })),
            ("test.tone", json!({ "on": "yes" })),
        ] {
            assert_eq!(
                call(&mut s, m, p.clone())["error"]["code"],
                -32602,
                "{m} {p}"
            );
        }
        assert!(
            call(&mut s, "transport.loop", json!({ "on": false }))
                .get("result")
                .is_some()
        );
        assert!(
            call(&mut s, "test.tone", json!({ "on": true }))
                .get("result")
                .is_some()
        );
    }

    #[test]
    fn glitches_are_counted_over_ten_minutes() {
        let (mut s, _) = engine();
        let t0 = Instant::now();
        assert_eq!(s.meters(t0)["params"]["underruns10m"], 0);
        s.shared.underruns.fetch_add(2, Ordering::Relaxed);
        assert_eq!(s.meters(t0)["params"]["underruns10m"], 2);
        s.shared.underruns.fetch_add(1, Ordering::Relaxed);
        let later = t0 + Duration::from_secs(300);
        assert_eq!(s.meters(later)["params"]["underruns10m"], 3);
        let much_later = t0 + Duration::from_secs(601);
        assert_eq!(s.meters(much_later)["params"]["underruns10m"], 1);
        let gone = t0 + Duration::from_secs(1000);
        assert_eq!(s.meters(gone)["params"]["underruns10m"], 0);
        assert_eq!(s.meters(gone)["params"]["underruns"], 3, "the total stays");
    }
}

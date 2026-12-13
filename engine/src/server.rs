//! The engine's side of the protocol: JSON-RPC 2.0, one message per line on
//! the engine's stdin (requests from the app) and stdout (answers, and the
//! `engine.meters` notification). Only commands and meter values travel;
//! audio stays in the engine.
//!
//! Methods (params in camelCase):
//! - `engine.hello` → the engine and its output (`host`, `device`,
//!   `sampleRate`, `channels`, `bufferFrames`, `error` when no output could
//!   be opened), `protocol`, `maxProjects`.
//! - `engine.ping` → `{}`; `engine.status` → the transport and counters.
//! - `transport.play` / `transport.stop` / `transport.seek {seconds}` /
//!   `transport.tempo {bpm, beatsPerBar}`.
//! - `project.set {id, gain?, mute?, click?, tone?}` (adds the project's bus
//!   the first time) / `project.remove {id}` / `master.gain {gain}`.
//! - `meters.rate {hz}` (0 = off, at most 60; 30 at start).
//! - `engine.shutdown` (answers, then exits), `debug.crash` (aborts the
//!   process at once: how a crashed plugin looks to the app) and
//!   `debug.hang` (stops answering and sending meters, a hung plugin).

use std::sync::Arc;
use std::sync::atomic::Ordering;

use serde_json::{Map, Value, json};

use crate::mix::{BusSettings, Command, MAX_PROJECTS, Shared};

pub const PROTOCOL: u32 = 1;
pub const DEFAULT_METERS_HZ: u32 = 30;

/// The output the engine opened (or why it has none).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DeviceInfo {
    pub host: String,
    pub device: String,
    pub sample_rate: u32,
    pub channels: u16,
    /// The buffer asked for, when the host tells it; the real one is in the
    /// status (`bufferFrames` of the last callback).
    pub buffer_frames: Option<u32>,
    pub error: Option<String>,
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
}

pub struct Server {
    commands: Option<rtrb::Producer<Command>>,
    shared: Arc<Shared>,
    info: DeviceInfo,
    slots: [Option<String>; MAX_PROJECTS],
    buses: [BusSettings; MAX_PROJECTS],
    meters_hz: u32,
}

fn error(id: &Value, code: i64, message: impl Into<String>) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

fn result(id: &Value, value: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": value })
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
        }
    }

    pub fn meters_hz(&self) -> u32 {
        self.meters_hz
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
        let rate = f64::from(self.info.sample_rate.max(1));
        self.shared.frame.load(Ordering::Relaxed) as f64 / rate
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
            _ => Reply::Answer(match self.call(method, params) {
                Ok(value) => result(&id, value),
                Err((code, why)) => error(&id, code, why),
            }),
        }
    }

    fn call(&mut self, method: &str, p: &Map<String, Value>) -> Result<Value, (i64, String)> {
        let invalid = |why: &str| (-32602, why.to_string());
        let number = |key: &str| p.get(key).and_then(Value::as_f64);
        match method {
            "engine.hello" => {
                let i = &self.info;
                Ok(json!({
                    "name": "ice-engine",
                    "version": env!("CARGO_PKG_VERSION"),
                    "protocol": PROTOCOL,
                    "host": i.host,
                    "device": i.device,
                    "sampleRate": i.sample_rate,
                    "channels": i.channels,
                    "bufferFrames": i.buffer_frames,
                    "error": i.error,
                    "maxProjects": MAX_PROJECTS,
                }))
            }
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
                    .ok_or_else(|| invalid("beatsPerBar must be 1-16"))?;
                self.send(Command::Tempo {
                    bpm,
                    beats_per_bar: beats as u32,
                })
                .map(|()| json!({}))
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
                for (key, flag) in [
                    ("mute", &mut bus.mute),
                    ("click", &mut bus.click),
                    ("tone", &mut bus.tone),
                ] {
                    if let Some(v) = p.get(key) {
                        *flag = v
                            .as_bool()
                            .ok_or_else(|| invalid("mute, click and tone are true or false"))?;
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
                self.send(Command::MasterGain(gain as f32))
                    .map(|()| json!({}))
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

    /// The `engine.meters` notification: peaks since the last one (0 … 1)
    /// of the master and each project, and the transport.
    pub fn meters(&self) -> Value {
        let peaks = self.shared.take_peaks();
        let pair = |p: [f32; 2]| json!([round(p[0]), round(p[1])]);
        let mut projects = Map::new();
        for (slot, id) in self.slots.iter().enumerate() {
            if let Some(id) = id {
                projects.insert(id.clone(), pair(peaks[slot + 1]));
            }
        }
        json!({
            "jsonrpc": "2.0",
            "method": "engine.meters",
            "params": {
                "playing": self.shared.playing.load(Ordering::Relaxed),
                "seconds": self.seconds(),
                "callbacks": self.shared.callbacks.load(Ordering::Relaxed),
                "bufferFrames": self.shared.last_frames.load(Ordering::Relaxed),
                "underruns": self.shared.underruns.load(Ordering::Relaxed),
                "outputLost": self.shared.lost.load(Ordering::Relaxed),
                "master": pair(peaks[0]),
                "projects": projects,
            }
        })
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
            buffer_frames: None,
            error: None,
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
                json!({ "id": "song-b", "click": false, "tone": true })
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
        let m = s.meters();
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
}

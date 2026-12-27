//! What this PC sends to SYNCROOM (D8-3, docs/syncroom-design.md): the
//! settings kept in `audio.json`, and the engine's `send.set` made of them.
//! Whether it is on is not kept: the bridge starts SYNCROOM and sends the
//! microphone, so it starts only when somebody turns it on.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::engine::MAX_INPUT_CHANNEL;

/// SYNCROOM Ver.2's effect plugin (`syncroom_vst_bridge2.vst3`), as our
/// VST3 layer names its class.
pub const BRIDGE: &str = "vst3:BA44BE8FA0CDF25EA82E309E6C25F31B";
/// As the engine's `MAX_INPUTS` and `MAX_CHANNEL_DB`.
const MAX_INPUTS: usize = 2;
const MAX_DB: f64 = 12.0;

/// An instrument played live: a channel of the input (from 1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendInput {
    pub channel: u16,
    /// dB.
    #[serde(default)]
    pub gain: f64,
    /// −1 … 1.
    #[serde(default)]
    pub pan: f64,
    #[serde(default)]
    pub mute: bool,
}

/// The microphone 「押して話す」 opens.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TalkInput {
    pub channel: u16,
    #[serde(default)]
    pub gain: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SendSettings {
    /// 「送る量」 (dB), before the limiter.
    pub gain: f64,
    /// The song is sent too (one person of the room does).
    pub backing: bool,
    pub inputs: Vec<SendInput>,
    pub talk: Option<TalkInput>,
}

impl Default for SendSettings {
    fn default() -> Self {
        Self {
            gain: 0.0,
            backing: false,
            inputs: vec![SendInput {
                channel: 1,
                gain: 0.0,
                pan: 0.0,
                mute: false,
            }],
            talk: None,
        }
    }
}

impl SendSettings {
    /// What the engine would refuse is not saved either.
    pub fn check(&self) -> Result<(), String> {
        let inputs = self.inputs.iter().map(|i| (i.channel, i.gain, i.pan));
        let talk = self.talk.iter().map(|t| (t.channel, t.gain, 0.0));
        if self.inputs.len() > MAX_INPUTS {
            return Err(format!("at most {MAX_INPUTS} inputs"));
        }
        let gain = |g: f64| g.is_finite() && g <= MAX_DB;
        if !gain(self.gain) {
            return Err(format!("a gain is at most {MAX_DB} dB"));
        }
        for (channel, db, pan) in inputs.chain(talk) {
            if !(1..=MAX_INPUT_CHANNEL).contains(&channel) {
                return Err(format!("a channel is 1…{MAX_INPUT_CHANNEL}"));
            }
            if !gain(db) || !(-1.0..=1.0).contains(&pan) {
                return Err(format!("a gain is at most {MAX_DB} dB, a pan −1…1"));
            }
        }
        Ok(())
    }

    /// `send.set`'s params with the bridge at `path`.
    pub fn params(&self, (path, plugin): &(String, String), crumb: u32) -> Value {
        json!({
            "plugin": { "path": path, "plugin": plugin, "crumb": crumb },
            "gain": self.gain,
            "backing": self.backing,
            "inputs": self.inputs,
            "talk": self.talk,
        })
    }
}

/// `engine_status`'s `send`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SendUse {
    Off,
    /// The engine has it: how it goes is in the meters' `send`.
    On,
    /// Turned on, but the plugin is not among those found on this PC.
    Missing,
    /// It took the engine down twice in a minute (or the engine runs
    /// without plugins): not loaded until 「再起動」.
    Crashed,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_fill_in_what_is_not_there_and_refuse_what_the_engine_would() {
        let read = |v: Value| serde_json::from_value::<SendSettings>(v).unwrap();
        assert_eq!(read(json!({})), SendSettings::default());
        let s = read(json!({ "inputs": [{ "channel": 2 }], "talk": { "channel": 1 } }));
        assert!(s.check().is_ok());
        assert_eq!(
            s.params(&("C:/b.vst3".into(), "AB".into()), 3),
            json!({
                "plugin": { "path": "C:/b.vst3", "plugin": "AB", "crumb": 3 },
                "gain": 0.0, "backing": false,
                "inputs": [{ "channel": 2, "gain": 0.0, "pan": 0.0, "mute": false }],
                "talk": { "channel": 1, "gain": 0.0 },
            })
        );
        for bad in [
            json!({ "gain": 13 }),
            json!({ "inputs": [{ "channel": 0 }] }),
            json!({ "inputs": [{ "channel": 1, "pan": 2 }] }),
            json!({ "inputs": [{ "channel": 1 }, { "channel": 2 }, { "channel": 3 }] }),
            json!({ "talk": { "channel": 65 } }),
        ] {
            assert!(read(bad.clone()).check().is_err(), "{bad}");
        }
    }
}

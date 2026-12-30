//! Effects in the engine's process (D7-0 spike; docs/mix-design.md §3–§5):
//! VST3 ([`vst3`], our own thin layer over raw bindings) and CLAP
//! ([`clap`], Clack). Each plugin has a main-thread side ([`Plugin`]: the
//! state, the editor in a window of its own, [`window`]) and an audio side
//! ([`Processor`], `Send`) that processes stereo blocks. [`shared`] keeps
//! the crumbs ([`crate::guard`]) in memory the desktop shares.
//!
//! The thread that opens editors must run [`window::pump`]. VST3 editors
//! expect a single-threaded COM apartment on it; `cpal` already makes the
//! thread that opens the output one (D7-0 checks it).

pub mod clap;
pub mod vst3;
pub mod window;

use std::path::Path;

use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Vst3,
    Clap,
}

impl Format {
    /// By the file's extension.
    pub fn of(path: &Path) -> Option<Format> {
        match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "vst3" => Some(Format::Vst3),
            "clap" => Some(Format::Clap),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Format::Vst3 => "vst3",
            Format::Clap => "clap",
        }
    }
}

/// What a plugin says it is (VST3 sub-categories, CLAP features).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Effect,
    Instrument,
    Other,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Effect => "effect",
            Kind::Instrument => "instrument",
            Kind::Other => "other",
        }
    }

    /// From a VST3 class's sub-categories (`Fx|Delay`, `Instrument|Synth`).
    pub fn of_vst3(sub_categories: &str) -> Kind {
        let parts: Vec<&str> = sub_categories.split('|').collect();
        if parts.contains(&"Instrument") {
            Kind::Instrument
        } else if parts.contains(&"Fx") {
            Kind::Effect
        } else {
            Kind::Other
        }
    }

    /// From a CLAP plugin's features.
    pub fn of_clap<'a>(features: impl IntoIterator<Item = &'a str>) -> Kind {
        let features: Vec<&str> = features.into_iter().collect();
        if features.contains(&"instrument") {
            Kind::Instrument
        } else if features.contains(&"audio-effect") {
            Kind::Effect
        } else {
            Kind::Other
        }
    }
}

#[cfg(test)]
mod kind_tests {
    use super::Kind;

    #[test]
    fn tells_effects_from_instruments() {
        assert_eq!(Kind::of_vst3("Fx|Delay"), Kind::Effect);
        assert_eq!(Kind::of_vst3("Instrument|Synth"), Kind::Instrument);
        assert_eq!(Kind::of_vst3("Fx|Instrument"), Kind::Instrument);
        assert_eq!(Kind::of_vst3("Spatial"), Kind::Other);
        assert_eq!(Kind::of_vst3("Fxx"), Kind::Other);
        assert_eq!(Kind::of_clap(["audio-effect", "stereo"]), Kind::Effect);
        assert_eq!(
            Kind::of_clap(["instrument", "synthesizer"]),
            Kind::Instrument
        );
        assert_eq!(Kind::of_clap(["note-effect"]), Kind::Other);
    }
}

/// One plugin a file offers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Info {
    pub format: Format,
    /// The VST3 class id (32 hex digits) or the CLAP plugin id.
    pub id: String,
    pub name: String,
    pub vendor: String,
    pub kind: Kind,
}

/// The plugins in a file (`ice-engine --scan <file>`, run apart: loading
/// an unknown plugin may crash or hang).
pub fn scan(path: &Path) -> Result<Vec<Info>, String> {
    match Format::of(path) {
        Some(Format::Vst3) => vst3::scan(path),
        Some(Format::Clap) => clap::scan(path),
        None => Err("neither a .vst3 nor a .clap".into()),
    }
}

/// `--scan`'s answer, one line on stdout.
pub fn scan_answer(path: &Path) -> Value {
    match scan(path) {
        Ok(found) => json!({
            "plugins": found.iter().map(|i| json!({
                "format": i.format.name(),
                "id": i.id,
                "name": i.name,
                "vendor": i.vendor,
                "kind": i.kind.name(),
            })).collect::<Vec<_>>()
        }),
        Err(e) => json!({ "error": e }),
    }
}

pub enum Plugin {
    Vst3(vst3::Vst3),
    Clap(clap::Clap),
}

pub enum Processor {
    Vst3(vst3::Processor),
    Clap(clap::Processor),
}

/// Loads plugin `id` (none = the file's first) of `path`.
pub fn load(
    path: &Path,
    id: Option<&str>,
    rate: f64,
    max_block: usize,
) -> Result<(Plugin, Processor), String> {
    load_for(path, id, rate, max_block, false)
}

/// As [`load`]; `offline` = to write a file, not to play (#328): the plugin
/// is told so (some do better work then).
pub fn load_for(
    path: &Path,
    id: Option<&str>,
    rate: f64,
    max_block: usize,
    offline: bool,
) -> Result<(Plugin, Processor), String> {
    match Format::of(path) {
        Some(Format::Vst3) => vst3::load(path, id, rate, max_block, offline)
            .map(|(p, q)| (Plugin::Vst3(p), Processor::Vst3(q))),
        Some(Format::Clap) => clap::load(path, id, rate, max_block, offline)
            .map(|(p, q)| (Plugin::Clap(p), Processor::Clap(q))),
        None => Err("neither a .vst3 nor a .clap".into()),
    }
}

impl Plugin {
    pub fn latency(&mut self) -> u32 {
        match self {
            Plugin::Vst3(p) => p.latency(),
            Plugin::Clap(p) => p.latency(),
        }
    }

    pub fn save_state(&mut self) -> Result<Vec<u8>, String> {
        match self {
            Plugin::Vst3(p) => p.save_state(),
            Plugin::Clap(p) => p.save_state(),
        }
    }

    /// The same, without counting it as saved ([`Plugin::state_dirty`]).
    pub fn read_state(&mut self) -> Result<Vec<u8>, String> {
        match self {
            Plugin::Vst3(p) => p.read_state(),
            Plugin::Clap(p) => p.read_state(),
        }
    }

    pub fn load_state(&mut self, state: &[u8]) -> Result<(), String> {
        match self {
            Plugin::Vst3(p) => p.load_state(state),
            Plugin::Clap(p) => p.load_state(state),
        }
    }

    /// The plugin said its state changed since it was last saved or loaded
    /// (VST3: an edit, a restart or `setDirty`; CLAP: `mark_dirty`).
    pub fn state_dirty(&mut self) -> bool {
        match self {
            Plugin::Vst3(p) => p.state_dirty(),
            Plugin::Clap(p) => p.state_dirty(),
        }
    }

    /// Whether the plugin said its latency changed since this was last
    /// asked (then [`Plugin::latency`] again).
    pub fn take_latency_change(&mut self) -> bool {
        match self {
            Plugin::Vst3(p) => p.take_latency_change(),
            Plugin::Clap(p) => p.take_latency_change(),
        }
    }

    /// Counts the state as not saved again.
    pub fn mark_state_dirty(&mut self) {
        match self {
            Plugin::Vst3(p) => p.mark_state_dirty(),
            Plugin::Clap(p) => p.mark_state_dirty(),
        }
    }

    pub fn open_editor(&mut self, title: &str) -> Result<(), String> {
        match self {
            Plugin::Vst3(p) => p.open_editor(title),
            Plugin::Clap(p) => p.open_editor(title),
        }
    }

    pub fn editor_open(&self) -> bool {
        match self {
            Plugin::Vst3(p) => p.editor_open(),
            Plugin::Clap(p) => p.editor_open(),
        }
    }

    pub fn editor_close_requested(&self) -> bool {
        match self {
            Plugin::Vst3(p) => p.editor_close_requested(),
            Plugin::Clap(p) => p.editor_close_requested(),
        }
    }

    /// What the main thread does between messages: callbacks the plugin
    /// asked for, a size its editor asked for.
    pub fn idle(&mut self) {
        match self {
            Plugin::Vst3(p) => p.idle(),
            Plugin::Clap(p) => p.idle(),
        }
    }

    pub fn editor_window(&self) -> Option<windows_sys::Win32::Foundation::HWND> {
        match self {
            Plugin::Vst3(p) => p.editor_window(),
            Plugin::Clap(p) => p.editor_window(),
        }
    }

    pub fn close_editor(&mut self) {
        match self {
            Plugin::Vst3(p) => p.close_editor(),
            Plugin::Clap(p) => p.close_editor(),
        }
    }

    /// Stops and unloads it; `processor` must be the one `load` gave.
    pub fn close(self, processor: Processor) {
        match (self, processor) {
            (Plugin::Vst3(p), Processor::Vst3(q)) => p.close(q),
            (Plugin::Clap(p), Processor::Clap(q)) => p.close(q),
            _ => panic!("a processor of another plugin"),
        }
    }
}

impl Processor {
    /// One stereo block from `input` into `output` (the same length).
    pub fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], playing: bool) {
        match self {
            Processor::Vst3(p) => p.process(input, output, playing),
            Processor::Clap(p) => p.process(input, output, playing),
        }
    }
}

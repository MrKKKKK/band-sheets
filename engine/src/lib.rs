//! ICE's audio engine (D4 spike, #226): a separate process the desktop app
//! starts as a Tauri sidecar and drives over JSON-RPC on stdin / stdout
//! ([`server`]). A crash here (later: in a third-party plugin) never takes
//! the app down; the app sees the pipe close and starts it again.
//!
//! - [`audio`]: the files clips play, WAV or FLAC (D10).
//! - [`mix`]: the audio thread (transport, one bus per project summed into
//!   the master, the parts' notes, meters), lock-free.
//! - [`synth`]: the built-in sound source the parts play (D5-2).
//! - [`clip`] / [`wav`]: audio clips read from WAV blobs (D6-2).
//! - [`peaks`]: waveform peaks of a blob for the arrange view (D6-3).
//! - [`record`]: takes from the input, written as they come (D6-2).
//! - [`detect`]: the loopback measurement's click finder (D6-2).
//! - [`loudness`]: BS.1770 loudness and true peak, the master's meters (D7-4).
//! - [`measure`]: each channel's loudness measured offline, for the initial
//!   balance (D7-4).
//! - [`export`]: the song written to an audio file (#328).
//! - [`server`]: the protocol, platform-free like the core's `mcp`.
//! - `device` (feature `device`): the output through `cpal` (WASAPI shared
//!   on Windows).
//! - [`guard`]: crumbs that tell which plugin crashed, silence for NaN (D7).
//! - [`host`]: the plugins the inserts run, on the main thread (D7-3).
//! - `import` (feature `import`): audio files of other formats read into a
//!   WAV (`--import`, D12).
//! - [`input`]: the one input stream shared by takes, the level, the
//!   loopback and live input; [`live`]: live input read at the output's
//!   clock (D8-1).
//! - [`send`]: the send bus into the SYNCROOM bridge (D8-1).
//! - `plugin` (feature `plugins`, Windows): VST3 and CLAP effects in this
//!   process, their editors in windows of their own (D7-0 spike).
//! - [`plugin_files`]: the plugin files in the folders to search, found
//!   without loading them (`--list`, D7-2).

pub mod audio;
pub mod clip;
pub mod compensate;
pub mod detect;
#[cfg(feature = "device")]
pub mod device;
pub mod exclusive;
pub mod export;
pub mod guard;
pub mod host;
#[cfg(feature = "import")]
pub mod import;
pub mod input;
pub mod limiter;
pub mod live;
pub mod loudness;
pub mod measure;
pub mod media;
pub mod mix;
pub mod peaks;
#[cfg(all(feature = "plugins", windows))]
pub mod plugin;
pub mod plugin_files;
pub mod record;
pub mod send;
pub mod server;
#[cfg(all(feature = "crumbs", windows))]
pub mod shared;
pub mod synth;
pub mod take_clock;
pub mod wav;

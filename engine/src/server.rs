//! The engine's side of the protocol: JSON-RPC 2.0, one message per line on
//! the engine's stdin (requests from the app) and stdout (answers, and the
//! `engine.meters` / `engine.device` notifications). Only commands and meter
//! values travel; audio stays in the engine.
//!
//! Methods (params in camelCase):
//! - `engine.hello` → the engine and its output (`host`, `device`,
//!   `outputId`, `sampleRate`, `channels`, `format`, `bufferFrames` /
//!   `requestedBufferFrames`, `fallback` when the chosen output was missing,
//!   `error` when no output could be opened), `protocol`, `maxProjects`,
//!   `maxParts`, `maxClips`, `maxTracks`, `maxReturns`, `maxInserts`,
//!   `ticksPerQuarter`,
//!   `instruments`.
//! - `engine.ping` → `{}`; `engine.status` → the transport and counters.
//! - `engine.devices` → `{outputs, inputs}` (answered by the main loop, which
//!   owns the sound card: [`Reply::Devices`]).
//! - `audio.open {output?, input?, sampleRate?, bufferFrames?, inputMode?}`
//!   (null or missing = the default; `inputMode` `exclusive` (protocol 21,
//!   #257, docs/multichannel-input-design.md) opens the input alone with
//!   every channel it has, `shared` as other apps use it) → the new `engine.hello`: the main loop reopens
//!   the output ([`Reply::Open`]), then [`Server::attach`] gives the new
//!   output everything sent so far. The transport stops there, at the same
//!   time.
//! - `transport.play {countIn?}` (protocol 19, #240: that many beats of
//!   clicks first, 1–16, the click on or off, the transport still; the
//!   meters' `countIn` = the beats left, null when none; a stop ends the
//!   count) / `transport.stop {fadeMs?}` (protocol 18, D8-5: the
//!   song fades out over that time, then stops; the answer does not wait) /
//!   `transport.seek {seconds}` /
//!   `transport.tempo {bpm, beatsPerBar}` / `transport.loop {on, startBar?,
//!   endBar?}` (1-based bars, end not included) / `transport.click {on,
//!   gain?}` (the metronome on the master).
//! - `project.set {id, gain?, mute?, tone?}` (adds the project's bus the
//!   first time) / `project.remove {id}` (and its parts and clips) / `master.gain
//!   {gain}`.
//! - The next song without a gap (protocol 20, #240,
//!   docs/attacca-design.md): `project.set {id, standby: true, bpm,
//!   beatsPerBar?}` makes a project that waits: silent, not processed, its
//!   plugins warmed up, with a tempo of its own (given again to change it).
//!   One at a time, and only once the last song's project was removed
//!   (else -32005). `transport.next {project, endTick}` has it start on the
//!   very frame the song that plays reaches `endTick` (its ticks) by
//!   playing, not in a loop; -32005 when that is too near or past. The song
//!   that ends rings on for at most 4 s and is then not processed any more;
//!   the app removes it. `transport.next {project: null}` takes it back.
//!   Recording and a new output drop the reservation. The meters' `songs` =
//!   `{<project>: current | waiting | next | ringing | ended}`; `seconds`,
//!   `latency` and the `transport.*` calls are about the current ones.
//! - `part.set {project, id, instrument, notes, mute?, gain?}`: a part of a
//!   project's song, played by the built-in synth (`instrument` = `drums`,
//!   `bass`, `chords` or `lead`; `notes` = `[[tick, ticks, key, velocity],
//!   …]`, ticks at `ticksPerQuarter` from bar 1, keys GM drum keys for
//!   drums). Setting an id again replaces its notes and keeps its mix.
//!   `part.remove {project, id}`; `part.mix {project, parts: {<id>: {mute?,
//!   gain?}}}` changes several parts at once (a scene) and answers the ids it
//!   does not know (`missing`).
//! - `midi.set {project, track, instrument?, notes?, mute?}` (protocol 29,
//!   D11, docs/midi-design.md §5): the notes of a MIDI track, as `part.set`
//!   takes them (every clip's, in the song's ticks), played by the synth on
//!   the track's channel (`track` = its id, one of the `maxTracks` slots;
//!   clips may sound on it too). `instrument` and `notes` come together;
//!   without them only `mute` (the page's M / S) changes. What sounds is cut
//!   when the notes change. A track in the meters, `loudness.measure`
//!   (whatever its `mute`), the stems and a file. Answers `{slot}`.
//!   `midi.remove {project, track}`.
//! - `midi.note {project, track, key, velocity}` (protocol 30): a key played
//!   now on a track `midi.set` made (maybe without notes), with its
//!   instrument: it sounds until `velocity` 0, also while stopped.
//! - `channel.set {project, kind, id, gain?, pan?, mute?, sends?}`
//!   (protocol 7, D7-1, docs/mix-design.md §2): the fader of a project's
//!   channel, `kind` = `part` (a part's id, the channel after its
//!   `part.set` mute and gain), `track` (an audio track's id, the channel
//!   its clips sound on) or `return`; `gain` in dB (−60 or less =
//!   silence, at most +12, 0 at first), `pan` −1 (left) … 1 (right),
//!   `sends` = `{<return id>: dB}` (post-fader; replaces the earlier ones;
//!   a return's own are ignored). What is not given stays. Kept for a part
//!   not set yet too; a track or a return takes one of `maxTracks` /
//!   `maxReturns` slots. Answers `{slot}` (the track's or return's, or the
//!   part's when it is set). `channel.remove {project, kind, id}` puts it
//!   back as at first (and frees a track's slot once no clip is on it).
//! - `insert.set {project, kind, id?, inserts: [{id, path, plugin?,
//!   bypass?, state?}]}` (protocol 8, D7-3, docs/mix-design.md §7): the
//!   whole chain of a channel's inserts (at most `maxInserts`), in the
//!   order they run, before its fader; `kind` = `part`, `track`, `return`
//!   or `master` (the project's bus, no `id`). `path` = the plugin's file
//!   (a `.vst3` bundle or a `.clap`), `plugin` = its id in the file (none
//!   = the first), `state` = a state file for a new instance, `crumb`
//!   (protocol 10, D7-3b) = the number the crumbs name it by (the
//!   desktop's, kept through reloads; none = 0). An insert
//!   whose id, path and plugin stay keeps its running instance (only its
//!   bypass changes); the others are loaded on the main thread
//!   ([`Reply::Insert`]: [`Server::take_jobs`], then
//!   [`Server::chain_ready`]), holding no lock. Kept for a part not set yet
//!   (`{inserts: [], waiting: true}`); a track or a return takes its slot
//!   (given back once no `channel.set`, `insert.set` or clip names it).
//!   Answers `{inserts: [{id, state: running | bypassed | stopped |
//!   failed, error?, stateError?}]}`; a failed insert is not loaded again
//!   until its line changes. A new output loads every insert again from
//!   the state of the instance it replaces. An insert that gives NaN or
//!   infinity is passed by (`stopped`). The meters carry `inserts:
//!   {project: {"track:a1" | "master" | …: {<insert>: failed | stopped}}}`
//!   and `unsaved: {project: {"track:a1" | …: [<insert>, …]}}` (protocol
//!   11, D7-3b): the plugins that said their state changed since it was
//!   last saved (`insert.state`) or loaded.
//! - The meters carry `loudness: {shortTerm, truePeak}` (protocol 13, D7-4,
//!   [`crate::loudness`]): the song on the master (every project after the
//!   master gain, without the click and the test tones), its short-term
//!   loudness (LUFS, the last 3 s) and its true peak since the last meters
//!   (dBTP), each 0.1 dB, null for silence (a loudness under −70 LUFS) or
//!   without an output.
//! - `loudness.measure {project, bpm?, clips?}` (protocol 14, D7-4,
//!   [`crate::measure`]): the integrated loudness of each of the project's
//!   parts (rendered by the synth, without the scene's mute and gain) and
//!   of each track that has clips (its unmuted ones, or those `clips`
//!   names whatever their mute, at their gains, read from their files), before inserts and faders, at `bpm` (none = the
//!   transport's tempo). Measured on a thread of its own
//!   ([`Reply::Loudness`]), faster than it plays; refused while recording
//!   or measuring the latency, which are refused while it runs (-32005).
//!   Answers
//!   `{parts: {<id>: LUFS}, tracks: {<id>: LUFS}, errors: [{track, clip,
//!   message}]}` (0.1 dB, null for silence; a track's clips that cannot be
//!   read are in `errors` and the track is measured from the others).
//! - `insert.editor {project, kind, id?, insert, open, title?}`: opens or
//!   closes a running insert's editor in a window of the engine's own
//!   ([`Reply::Editor`]); answers `{open}`. When it closes by its × or
//!   with its plugin, an `engine.editor {project, kind, id?, insert, open:
//!   false}` notification says so.
//! - `insert.state {project, kind, id?, insert, path}` (protocol 9,
//!   D7-3b): writes a running insert's state (the plugin's own bytes, at
//!   most [`MAX_STATE_BYTES`]) to the file at `path` ([`Reply::State`], on
//!   the main thread); answers `{bytes}`. The desktop stores it as a
//!   `<sha256>.state` blob the insert's line names. With `keep: true`
//!   (protocol 25, for a file written of the song) a state not saved yet
//!   stays so; `of: {path, plugin?}` refuses (-32602) an insert that runs
//!   another plugin by now.
//! - `clip.set {project, id, path, in, len, tick, gain?, mute?, track?,
//!   reverse?, start?, end?}`
//!   (D6-2, docs/recording-design.md §2): frames `in..in + len` of the WAV
//!   at `path` (what the file has of them), sounding from `tick`, `gain` in
//!   dB (−60…+24, 0 at first), on the channel of `track` (protocol 7; at
//!   first none = straight into the project's bus; like `gain` and `mute`
//!   it stays when not given, null takes it off). It is read on the loader thread
//!   ([`Reply::Load`], answered by [`Server::loaded`] with `{slot, frames}`);
//!   setting an id again with the same `path`, `in`, `len` and `reverse`
//!   only moves it and answers at once with `{slot}`. Protocol 32 (D14,
//!   docs/clip-edit-design.md §5): `reverse: true` plays the range
//!   backwards; `start` / `end` say what happens at the ends as heard:
//!   `{fade: <frames of the file>, curve?: "line" | "fast" | "slow"}`,
//!   `"join"` (it goes on in the next clip / is the one it goes on in), null
//!   = a cut (2 ms outside the clip, so that it does not click; at first);
//!   like `gain` they stay when not given. Clips of one range share its
//!   samples. At most `maxClips` a project and
//!   [`Server::set_clip_bytes`] of samples in all. `clip.remove {project, id}`.
//! - `clip.level {path, in, len}` (protocol 32): the loudest sample of that
//!   range of the file, `{peak}` in dBFS (null for silence), read on the
//!   peaks thread ([`Reply::Level`]). Needs no output.
//! - `clip.room` (protocol 24, D12): what is left for more clips, `{limit,
//!   left, rate, reading}` (bytes at the output's `rate`, null without an
//!   output; `reading` = clips still being read, not in `left` yet).
//! - `clip.peaks {path}` (protocol 5, D6-3, docs/arrange-design.md §2): the
//!   waveform of the whole WAV at `path`, read on the peaks thread (never
//!   delaying a `clip.set`; [`Reply::Peaks`], answered by
//!   [`Server::peaks_read`]): `{rate, frames,
//!   every, peaks}` (`peaks` = base64, one byte per `every` frames, see
//!   [`crate::peaks`]). The last [`MAX_PEAKS`] files' peaks are kept and
//!   answered at once; an unreadable file is -32004. Needs no output.
//! - `record.start {takes: [{path, channels}], offsetMs?}` (D6-2,
//!   docs/recording-design.md §4; several takes: protocol 22, #303,
//!   docs/multitrack-recording-design.md §2; only while stopped): the main
//!   loop opens the input ([`Reply::RecordStart`]), each take is written to
//!   its `path` (24-bit WAV) from then on, of one or two of the input's
//!   `channels` (from 1; no channel and no path twice), and the transport
//!   counts in one bar once the input flows, then plays. Answers `{tick,
//!   inputRate, input, inputId, fallback, channelFallback, takes:
//!   [{channels}]}` (`takes` = what is recorded: ONE mono take of a shared
//!   input falls back to channel 1; otherwise a channel the input lacks is
//!   the fault `noChannel` below). While recording, the transport
//!   (`transport.*`) and `audio.open` are refused (-32005). `record.stop`
//!   ([`Reply::RecordStop`]) stops, closes the files and answers `{rate, in,
//!   len, tick, dropped, limited, measured, takes: [{path, channels}],
//!   error?}`: all takes are equally long, in the order asked for (`in` =
//!   the frame heard at `tick`: the time correspondence's frame +
//!   `offsetMs`, the loopback's offset for this setup; `measured` = one was
//!   given), or `{cancelled: true, error?}` (stopped during the count-in, or
//!   nothing was written; the files are gone). A recording that reaches 60
//!   minutes, or whose files cannot be written on, stops by itself and says
//!   so with an `engine.recording {state: "limit" | "failed"}` notification
//!   and in the meters (`recording.limited` / `recording.failed`); `error`
//!   then says why, and the takes hold what all files got.
//! - Recording MIDI (protocol 30, D11, docs/midi-design.md §1): the app
//!   keeps what is played and asks for its places at the end.
//!   `engine.clock {}` → `{ns}`, now on the engine's clock (its own zero).
//!   `record.start {midi: true, takes}`: `takes` may be empty, and then no
//!   input is opened and the count-in begins at once (answer: `{tick, takes:
//!   []}`). `record.stop {times: [ns, …]}` adds `midi: {len, ticks}` to the
//!   answer: how many ticks after `tick` what was heard at each time was
//!   (before the first beat: less than 0; `len` = at the stop), see
//!   [`crate::take_clock`]. Without takes the answer is `{tick, limited,
//!   takes: [], midi}` or `{cancelled: true}`.
//! - Recording MIDI in a loop (protocol 31, docs/midi-design.md §4):
//!   `record.start {midi: true, loop: true}`, without takes, begins at the
//!   loop's first beat and goes on looping. The ticks count on
//!   from pass to pass, `midi` has `lap` = a pass in ticks, and the meters'
//!   `recording` the `pass` it is in (from 1). `record.ticks {times}` →
//!   `{len, ticks, lap?}` as `record.stop`'s `midi`, while it records (null
//!   in the count-in). `midi.set {…, keep: true}` gives a track other notes
//!   without cutting the ones that sound (what was played in a pass, for the
//!   next one).
//! - An input in exclusive mode (protocol 21) opens on its own thread:
//!   `record.start`, `latency.measure` and `input.monitor` answer once it is
//!   open. Until then the first two hold the transport as a take does, and
//!   `record.stop` cancels a `record.start` that waits. An input that does
//!   not open is -32007 with `data: {reason: inUse | notAllowed | absent |
//!   unsupported | noChannel | cancelled | other}` (`noChannel` with the
//!   `channels` it lacks): neither shared mode nor
//!   another device nor another channel is taken instead.
//! - `latency.measure {}` (D6-2, §5.2; stopped, not recording): the main
//!   loop opens the input ([`Reply::Measure`]), the output plays
//!   [`crate::detect::CLICKS`] clicks once the input flows, and the answer comes when they
//!   are found: `{offsetMs, spreadMs, found, clicks, input, inputId}`, or
//!   an error -32006 with `data: {reason: tooFew | unstable | outOfRange |
//!   noInput}`. Meanwhile the transport, `audio.open`, `record.start` and
//!   another measurement are refused (-32005).
//! - `input.monitor {on}` (D6-2, §6): opens or closes the input for its
//!   level only ([`Reply::Monitor`]); the meters carry `input` while it is
//!   open (`{peak, clipped, lost, channels}`; `channels` (protocol 17,
//!   D8-4) = the peak of each of its first 16 channels
//!   (8 before protocol 21), `lost` = it went away and is tried
//!   again every second, but not during a take: that keeps what came). A
//!   take or a measurement ends it. All of them share one stream
//!   (`crate::input`, D8-1).
//! - `send.set {plugin: {path, plugin?, crumb?} | null, inputs?:
//!   [{channel, gain?, pan?, mute?}], backing?, gain?, talk?: {channel,
//!   gain?} | null}` (protocol 15, D8-1; `gain`, `talk`: 16, D8-2;
//!   docs/syncroom-design.md): the send bus into the SYNCROOM bridge
//!   ([`crate::send`]), the whole setting each time and kept for the next
//!   output. `inputs` = the channels of the input played live (from 1, at
//!   most 2; gain in dB as `channel.set`), `backing` = the song is sent
//!   too, `gain` = the dB of it all (≤ −60 = silence, ≤ +12) before the
//!   limiter (−1 dBFS), `talk` = the microphone `send.talk` opens.
//!   Another plugin (or none) closes the bridge that runs (it fades out in
//!   0.3 s) before it loads the new one (SYNCROOM takes one; [`Reply::Send`]); anything else
//!   changes only the gains. Answers `{bridge, error?, latency?}`, `bridge`
//!   = `loading` (also without an output) | `checking` (nothing sounded
//!   yet) | `running` | `through` (not connected to SYNCROOM: it gives back
//!   what it gets, which is not heard) | `stopped` | `failed`, null for
//!   none; the meters' `send` = `{bridge, error, peak, reduction,
//!   talk, liveMs, liveGaps}`
//!   (the live input's wait before it is read, the times it ran dry). While
//!   a bridge is set `latency.measure` is refused, and `send.set` during
//!   one (-32005).
//! - `send.talk {on}` (protocol 16, D8-2): opens or shuts the talk channel
//!   (held down by the app); answers `{talk}`, false without a bridge or a
//!   talk channel. A channel sent as an instrument already is not sent
//!   twice; a take of that channel is silent while it is open.
//! - `test.tone {on}`: A4 at −18 dBFS on the master, also while stopped.
//! - `meters.rate {hz}` (0 = off, at most 60; 30 at start).
//! - `engine.shutdown` (answers, then exits), `debug.crash` (aborts the
//!   process at once: how a crashed plugin looks to the app) and
//!   `debug.hang` (stops answering and sending meters, a hung plugin).
//! - `render.start {path, temp, endTick, format, bits?, kbps?, lufs?}` (protocol
//!   23, #328, docs/export-design.md; only in an engine started with
//!   `--render <rate>`, which has no sound card): writes the song as a
//!   stereo file at that rate: `format` (protocol 26) `wav` (`bits` 16,
//!   dithered, 24 or 32 = float), `flac` (`bits` 16 or 24), `mp3` or `aac`
//!   (in an MP4 file; `kbps`, by Windows' encoders from dithered 16 bits,
//!   whatever this PC's offer; `lufs` (protocol 27) = one gain for the
//!   whole song that takes it to that integrated loudness, or as near as
//!   its true peak stays under −1 dBTP), from bar 1 to `endTick` (or the
//!   end of the last clip heard after it) and until it has rung out, faster
//!   than it plays. `temp` = a file for the first pass; neither may exist.
//!   Once per engine, when every clip and plugin sent is loaded
//!   ([`Reply::Render`]). Answers `{frames, rate, format, bits, kbps,
//!   loudness, samplePeak, truePeak, over, overs, firstOver, lufs, gain,
//!   capped, latencyCapped, inserts}`: LUFS to 0.1, dBFS / dBTP to
//!   0.01 (null for silence), `over` = a sample past 0 dBFS (cut off except
//!   in 32 bits), with `overs` = in how many places and `firstOver` = the
//!   first one's frame (protocol 25; null for none), `lufs` = the target,
//!   `gain` = the dB it took (null without a target, or for silence),
//!   `capped` = the ceiling stopped it before the target, `latencyCapped` =
//!   plugins too late to line up, `inserts` = as in the meters. A fault is
//!   -32008 with `data.reason` (`cancelled` / `empty` / `tooLong` / `full` /
//!   `noEncoder` = this PC cannot write that format / `other`). Meanwhile
//!   only `render.cancel` and `engine.*` are taken, and the meters carry
//!   `render` (0–1).
//!   With `{project, stems: [{kind: part|track|return, id, path}]}` in
//!   place of `path` (protocol 28) it writes the project's channels
//!   instead, each as it leaves its fader (inserts, fader, pan; a return
//!   with what is sent to it): together they are the mix before the
//!   `master` inserts and gain, which leave no mark on them. All begin at
//!   bar 1 and are equally long. `wav` or `flac`, no `lufs`; all files or
//!   none. Answers `{frames, rate, format, bits, stems, latencyCapped,
//!   inserts}`, `stems` in the order asked for: `{kind, id, loudness,
//!   samplePeak, truePeak, over, overs, firstOver}`.
//!
//! Notifications: `engine.meters` (see [`Server::meters`]),
//! `engine.device` (the new `engine.hello` after the engine reopened a lost
//! output by itself) and `engine.editor` (an insert's editor closed).

use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::clip::{ClipAudio, Curve, Edge, MAX_CLIP_BYTES, MAX_CLIPS, Range};
use crate::compensate::{self, ProjectLatency};
use crate::export::{Done, Fault, Format, Job, Spec, Stem, StemsSpec, Watch, Written};
use crate::mix::{
    BUS_CHAIN, BusSettings, ChainSlot, ChannelSettings, ClipPlace, Command, Controls, DECKS, Delay,
    DelayAt, Effect, FIRST_RETURN, FIRST_TRACK, MAX_CHANNELS, MAX_INSERTS, MAX_PROJECTS, Next,
    Note, PART_CHANNELS, PartData, PartMix, RETURN_CHANNELS, SOURCES, Shared, TICKS_PER_QUARTER,
    TRACK_CHANNELS,
};
use crate::peaks::{self, Peaks};
use crate::record::{Ended, TakeFile};
use crate::send::{
    Bridge, BridgeWant, InputWant, LiveWant, MAX_INPUTS, SendDesk, SendJob, SendMix,
};
use crate::synth::{Instrument, MAX_PARTS};
use crate::take_clock::TakeClock;

pub const PROTOCOL: u32 = 32;

/// The longest fade before a stop.
const MAX_FADE_MS: f64 = 5_000.0;

/// The largest state `insert.state` writes (docs/mix-design.md §6): a
/// plugin that gives more is answered with an error, nothing written.
pub const MAX_STATE_BYTES: usize = 16 << 20;
/// The loudest a channel's fader goes (dB); −60 or less is silence.
pub const MAX_CHANNEL_DB: f64 = 12.0;
/// The highest input channel `record.start` takes (D6-3c); as many takes at
/// most.
pub const MAX_INPUT_CHANNEL: u64 = 64;
/// Files whose peaks are kept (`clip.peaks`).
pub const MAX_PEAKS: usize = 32;
/// Notes in one part at most.
pub const MAX_NOTES: usize = 200_000;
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
    /// The input is opened in exclusive mode ([`crate::exclusive`]).
    pub exclusive_input: bool,
}

impl AudioSettings {
    /// Reads `{output, input, sampleRate, bufferFrames, inputMode}`; null or
    /// missing is the default.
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
            exclusive_input: match p.get("inputMode") {
                None | Some(Value::Null) => false,
                Some(v) => match v.as_str() {
                    Some("shared") => false,
                    Some("exclusive") => true,
                    _ => return Err("inputMode must be shared, exclusive or null".into()),
                },
            },
        })
    }
}

/// What waits for the input to open (exclusive mode, #257).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Waiting {
    /// `record.start`.
    Take,
    /// `latency.measure`.
    Measurement,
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
    /// Read a clip on the loader thread ([`Load::run`]), then hand it to
    /// [`Server::loaded`], which answers.
    Load(Load),
    /// Open the input and start writing `takes`, then
    /// [`Server::begin_recording`] at `tick` and answer.
    RecordStart {
        id: Value,
        takes: Vec<TakeFile>,
        tick: u64,
    },
    /// [`Server::end_recording`] with these times, finish the takes and
    /// answer.
    RecordStop(Value, Vec<u64>),
    /// Open the input, [`Server::begin_measuring`], and answer when the
    /// clicks are done ([`Server::end_measuring`]).
    Measure(Value),
    /// Open (true) or close the input for its level, then
    /// [`Server::set_monitoring`] and answer.
    Monitor(Value, bool),
    /// `send.set`: do [`Server::take_send_job`] (as after every line), then
    /// answer with [`Server::send_answer`].
    Send(Value),
    /// `insert.set`: run [`Server::take_jobs`] (as after every line), then
    /// answer with [`Server::insert_answer`] for this channel.
    Insert {
        id: Value,
        project: String,
        kind: &'static str,
        name: String,
    },
    /// Open (`open`) or close the editor of the plugin with this serial,
    /// titled `title`; `who` names the insert for the `engine.editor`
    /// notification when it closes ([`editor_notice`]).
    Editor {
        id: Value,
        serial: u64,
        open: bool,
        title: String,
        who: Value,
    },
    /// Write the state of the plugin with this serial to `path`
    /// (`insert.state`; [`crate::host::Host::save_state`]).
    State {
        id: Value,
        serial: u64,
        path: PathBuf,
        /// A state not saved yet stays so.
        keep: bool,
    },
    /// Read the peaks of the file at the path on the peaks thread
    /// ([`crate::peaks::compute`]; [`Server::kept_peaks`] first, a read
    /// asked twice is done once), then [`Server::peaks_read`] answers.
    Peaks(Value, PathBuf),
    /// Find the loudest sample of `len` frames from `start` on the peaks
    /// thread ([`crate::clip::level`]), then answer with [`level_answer`].
    Level {
        id: Value,
        path: PathBuf,
        start: u64,
        len: u64,
    },
    /// Measure a project's channels on the measuring thread
    /// ([`crate::measure::Job::run`]), answer with [`loudness_answer`],
    /// then [`Server::loudness_done`].
    Loudness(Value, crate::measure::Job),
    /// Write the song on the render thread ([`Job::run`]),
    /// answer with [`Server::render_done`].
    Render(Value, Job),
}

/// A clip to read off the main thread.
#[derive(Debug, Clone, PartialEq)]
pub struct Load {
    /// The request to answer (none for a reload after `attach`).
    pub id: Option<Value>,
    project: usize,
    clip: usize,
    serial: u64,
    range: Range,
    rate: u32,
}

/// Where a clip's samples come from ([`Server::source`]).
#[derive(Debug, Clone, PartialEq)]
pub enum Source {
    /// Another clip plays the same range: its samples.
    Kept(Arc<ClipAudio>),
    /// The file, as long as they take no more than these bytes.
    File(u64),
}

impl Load {
    /// Reads the clip (slow: hold no lock).
    pub fn run(&self, source: Source) -> Result<Arc<ClipAudio>, String> {
        match source {
            Source::Kept(audio) => Ok(audio),
            Source::File(budget) => crate::clip::load(&self.range, self.rate, budget).map(Arc::new),
        }
    }
}

/// A clip as sent, so a new output gets it back. The server keeps no
/// samples: a new output reads the file again.
#[derive(Debug, Clone)]
struct StoredClip {
    id: String,
    range: Range,
    place: ClipPlace,
    /// Counts reads, so an older read that ends later is dropped.
    serial: u64,
    /// The samples it plays (None before the first read): what they are of
    /// (not `range` while that is being read) and the bytes they take.
    held: Option<(Range, u64)>,
    /// New samples are being read.
    reading: bool,
}

/// What `channel.set` names (D7-1); `insert.set` also names the
/// project's bus, `master` (D7-3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum ChannelKind {
    Part,
    Track,
    Return,
    Master,
}

impl ChannelKind {
    fn parse(s: &str) -> Option<Self> {
        match s {
            "part" => Some(Self::Part),
            "track" => Some(Self::Track),
            "return" => Some(Self::Return),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Part => "part",
            Self::Track => "track",
            Self::Return => "return",
            Self::Master => "master",
        }
    }
}

/// An insert as `insert.set` gave it (D7-3).
#[derive(Debug, Clone, PartialEq)]
struct InsertWant {
    id: String,
    path: PathBuf,
    plugin: Option<String>,
    bypass: bool,
    /// A state file to load into a new instance.
    state: Option<PathBuf>,
    /// What the crumbs name it by (the desktop's number, D7-3b; 0 = none).
    crumb: u32,
}

impl InsertWant {
    /// The same plugin: a running instance of `other` can stay for it.
    fn same_plugin(&self, other: &InsertWant) -> bool {
        self.id == other.id && self.path == other.path && self.plugin == other.plugin
    }
}

/// An insert as the audio thread has it (or could not get it).
#[derive(Debug, Clone, PartialEq)]
struct InsertSent {
    want: InsertWant,
    serial: u64,
    /// It could not be loaded (nothing runs for it).
    failed: Option<String>,
    /// It gave NaN or infinity and is passed by.
    stopped: bool,
    /// Its state could not be given to it (it runs with its defaults).
    state_error: Option<String>,
    /// Its latency in frames, as its plugin says (D7-3c).
    latency: u64,
}

/// Where a new instance's state comes from.
#[derive(Debug, Clone, PartialEq)]
pub enum StateFrom {
    /// The plugin's own defaults.
    Nothing,
    /// A state file (`insert.set`'s `state`).
    File(PathBuf),
    /// The instance with this serial (a reload for a new output).
    Instance(u64),
}

/// A plugin to load on the main thread for a [`ChainJob`].
#[derive(Debug, Clone, PartialEq)]
pub struct PluginLoad {
    pub serial: u64,
    /// The insert's number in the crumbs ([`crate::guard`]).
    pub crumb: u32,
    pub path: PathBuf,
    /// The plugin's id in the file (none = its first).
    pub plugin: Option<String>,
    pub state: StateFrom,
    /// Run silence through it first (the SYNCROOM bridge, D8-1).
    pub warm_up: bool,
}

/// A channel's inserts to put in place once their plugins are loaded
/// ([`Server::take_jobs`], then [`Server::chain_ready`]).
#[derive(Debug, Clone, PartialEq)]
pub struct ChainJob {
    project: usize,
    chain: usize,
    /// The output's rate to load at.
    pub rate: u32,
    /// The inserts in order: a serial in `loads` is new, else kept.
    plan: Vec<InsertSent>,
    pub loads: Vec<PluginLoad>,
}

/// A plugin loaded for a [`ChainJob`]: its effect, and why its state could
/// not be given to it (it runs with its defaults then).
pub struct Loaded {
    pub effect: Box<dyn Effect>,
    pub state_error: Option<String>,
    /// Its latency in frames at the rate it was loaded at (D7-3c).
    pub latency: u32,
}

/// A channel's fader as sent: linear gain, sends by return id.
#[derive(Debug, Clone, PartialEq)]
struct ChannelWant {
    gain: f32,
    pan: f32,
    mute: bool,
    sends: Vec<(String, f32)>,
}

impl Default for ChannelWant {
    fn default() -> Self {
        Self {
            gain: 1.0,
            pan: 0.0,
            mute: false,
            sends: Vec::new(),
        }
    }
}

/// dB into a linear gain; −60 dB or less is silence.
fn db_gain(db: f64) -> f32 {
    if db <= -60.0 {
        0.0
    } else {
        10f64.powf(db.min(MAX_CHANNEL_DB) / 20.0) as f32
    }
}

/// A recording that was stopped ([`Server::end_recording`]).
#[derive(Debug, Clone, PartialEq)]
pub struct Stopped {
    /// Where it began.
    pub tick: u64,
    /// The loopback offset `record.start` gave.
    pub offset_ms: Option<f64>,
    /// `record.stop`'s `midi`; none when nothing played yet.
    pub midi: Option<Value>,
    /// It had ended by itself at the longest a recording may be.
    pub limited: bool,
}

impl Stopped {
    /// `record.stop`'s answer without audio takes.
    pub fn answer(self) -> Value {
        match self.midi {
            None => json!({ "cancelled": true }),
            Some(midi) => json!({
                "tick": self.tick, "limited": self.limited, "takes": [], "midi": midi,
            }),
        }
    }
}

/// `times`, none given = none; None when it is no list of times.
fn read_times(params: &Map<String, Value>) -> Option<Vec<u64>> {
    match params.get("times") {
        None | Some(Value::Null) => Some(Vec::new()),
        Some(Value::Array(list)) if list.len() <= MAX_TIMES => {
            list.iter().map(Value::as_u64).collect()
        }
        Some(_) => None,
    }
}

/// The most times `record.stop` takes.
const MAX_TIMES: usize = 1_000_000;

/// A part as sent, so a new output gets it back.
#[derive(Debug, Clone)]
struct StoredPart {
    id: String,
    data: PartData,
    mix: PartMix,
}

/// A MIDI track's notes as sent (D11).
#[derive(Debug, Clone)]
struct StoredNotes {
    data: PartData,
    mute: bool,
}

pub struct Server {
    commands: Option<Controls>,
    shared: Arc<Shared>,
    info: DeviceInfo,
    slots: [Option<String>; MAX_PROJECTS],
    buses: [BusSettings; MAX_PROJECTS],
    meters_hz: u32,
    // What was sent, so a new output gets it back (`attach`).
    /// Each deck's tempo and beats per bar.
    tempos: [(f64, u32); DECKS],
    /// The deck each project is on, and the one that plays (as the audio
    /// thread last said: [`Server::follow`]).
    decks: [usize; MAX_PROJECTS],
    now: usize,
    /// The project that waits on the other deck, and what it was told to
    /// follow (#240).
    waiting: Option<usize>,
    next: Option<Next>,
    master_gain: f32,
    loop_bars: Option<(u32, u32)>,
    click: (bool, f32),
    test_tone: bool,
    // Glitches seen by the meters: (when, how many) within the window.
    underrun_log: VecDeque<(Instant, u64)>,
    underruns_seen: u64,
    /// The position while there is no output (no rate to count frames in).
    held_seconds: f64,
    parts: [[Option<StoredPart>; MAX_PARTS]; MAX_PROJECTS],
    clips: Vec<Vec<Option<StoredClip>>>,
    /// What the clips' samples may take in all.
    clip_bytes: u64,
    /// The samples read, by range and output rate, while a clip plays them
    /// (never the last to let go of them but on this thread).
    samples: Vec<(Range, u32, Weak<ClipAudio>)>,
    /// `channel.set` by project and (kind, id), also for a part not set yet.
    channel_wants: [BTreeMap<(ChannelKind, String), ChannelWant>; MAX_PROJECTS],
    /// The track and return id of each slot.
    tracks: [[Option<String>; TRACK_CHANNELS]; MAX_PROJECTS],
    returns: [[Option<String>; RETURN_CHANNELS]; MAX_PROJECTS],
    /// The notes of the MIDI track on each track slot (D11).
    midi: [[Option<StoredNotes>; TRACK_CHANNELS]; MAX_PROJECTS],
    /// What the audio thread has of each channel (sent only when it
    /// changes).
    channels_sent: [[ChannelSettings; MAX_CHANNELS]; MAX_PROJECTS],
    serial: u64,
    /// The tick a take being recorded starts at.
    recording: Option<u64>,
    /// A pass in ticks, while the loop goes on under the recording.
    lap: Option<u64>,
    /// Its buffers' times, for what was played on MIDI.
    clock: Option<TakeClock>,
    /// The recording ended by itself (meters say so until `record.stop`).
    recording_ended: Option<Ended>,
    /// The loopback offset `record.start` gave (ms).
    recording_offset: Option<f64>,
    /// A loopback measurement is running.
    measuring: bool,
    /// A take or a measurement waits for the input to open.
    input_waits: Option<Waiting>,
    /// The input is open for its level (the settings page).
    monitoring: bool,
    /// The serials whose plugin says its state is not saved (D7-3b).
    unsaved: std::collections::BTreeSet<u64>,
    /// The last files' peaks, the latest used last.
    peaks: VecDeque<(PathBuf, Peaks)>,
    /// `insert.set` by project and (kind, id) (the bus = master, "").
    insert_wants: [BTreeMap<(ChannelKind, String), Vec<InsertWant>>; MAX_PROJECTS],
    /// What each chain runs (`project * (MAX_CHANNELS + 1) + chain`).
    chains_sent: Vec<Vec<InsertSent>>,
    /// Chains waiting for plugins to load.
    jobs: Vec<ChainJob>,
    /// The delay lines the audio thread has (frames by place), and how
    /// late the song is (D7-3c).
    delays_sent: BTreeMap<DelayAt, u64>,
    latencies: [u64; DECKS],
    /// `loudness.measure` jobs not answered yet ([`Server::loudness_done`]).
    loudness_jobs: usize,
    /// The send bus (D8-1).
    desk: SendDesk,
    /// The input channels being recorded, and the one that is cut now
    /// (D8-2).
    recorded: Vec<u16>,
    cut: Option<u16>,
    /// Counts the outputs attached (each renderer needs its own live
    /// input), and whether this one was given one.
    output: u64,
    live: bool,
    /// An engine that writes a file (`--render`, #328).
    offline: bool,
    render: Render,
    watch: Arc<Watch>,
}

/// Where an engine started with `--render` is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Render {
    NotYet,
    Running,
    Done,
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

/// The answer when the input cannot be used.
pub fn input_failure(id: &Value, why: &crate::input::InputFault) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": {
        "code": -32007,
        "message": why.to_string(),
        "data": match why {
            crate::input::InputFault::NoChannel(channels) =>
                json!({ "reason": why.reason(), "channels": channels }),
            _ => json!({ "reason": why.reason() }),
        },
    } })
}

/// The answer to `loudness.measure`: `{parts: {id: LUFS}, tracks: {id:
/// LUFS}, errors: [{track, clip, message}]}`, 0.1 dB, null for silence.
pub fn loudness_answer(id: &Value, measured: &crate::measure::Measured) -> Value {
    let tenth = |v: &Option<f64>| v.map(|db| (db * 10.0).round() / 10.0);
    let map = |list: &[(String, Option<f64>)]| {
        list.iter()
            .map(|(id, v)| (id.clone(), json!(tenth(v))))
            .collect::<Map<String, Value>>()
    };
    let errors: Vec<Value> = measured
        .errors
        .iter()
        .map(|(track, clip, why)| json!({ "track": track, "clip": clip, "message": why }))
        .collect();
    result(
        id,
        json!({
            "parts": map(&measured.parts),
            "tracks": map(&measured.tracks),
            "errors": errors,
        }),
    )
}

fn round(v: f32) -> f64 {
    (f64::from(v) * 10_000.0).round() / 10_000.0
}

impl Server {
    /// `commands` is `None` when no output could be opened: the engine still
    /// answers, so the app can say why.
    pub fn new(commands: Option<Controls>, shared: Arc<Shared>, info: DeviceInfo) -> Self {
        Self {
            commands,
            shared,
            info,
            slots: Default::default(),
            buses: [BusSettings::default(); MAX_PROJECTS],
            meters_hz: DEFAULT_METERS_HZ,
            tempos: [(120.0, 4); DECKS],
            decks: [0; MAX_PROJECTS],
            now: 0,
            waiting: None,
            next: None,
            master_gain: 1.0,
            loop_bars: None,
            click: (false, 1.0),
            test_tone: false,
            underrun_log: VecDeque::new(),
            underruns_seen: 0,
            held_seconds: 0.0,
            parts: std::array::from_fn(|_| std::array::from_fn(|_| None)),
            clips: vec![vec![None; MAX_CLIPS]; MAX_PROJECTS],
            clip_bytes: MAX_CLIP_BYTES,
            samples: Vec::new(),
            channel_wants: std::array::from_fn(|_| BTreeMap::new()),
            tracks: std::array::from_fn(|_| std::array::from_fn(|_| None)),
            returns: std::array::from_fn(|_| std::array::from_fn(|_| None)),
            midi: std::array::from_fn(|_| std::array::from_fn(|_| None)),
            channels_sent: [[ChannelSettings::default(); MAX_CHANNELS]; MAX_PROJECTS],
            serial: 0,
            recording: None,
            lap: None,
            clock: None,
            recording_ended: None,
            recording_offset: None,
            measuring: false,
            input_waits: None,
            monitoring: false,
            unsaved: std::collections::BTreeSet::new(),
            peaks: VecDeque::new(),
            insert_wants: std::array::from_fn(|_| BTreeMap::new()),
            chains_sent: vec![Vec::new(); MAX_PROJECTS * (MAX_CHANNELS + 1)],
            jobs: Vec::new(),
            delays_sent: BTreeMap::new(),
            latencies: [0; DECKS],
            loudness_jobs: 0,
            desk: SendDesk::default(),
            recorded: Vec::new(),
            cut: None,
            output: 0,
            live: false,
            offline: false,
            render: Render::NotYet,
            watch: Arc::default(),
        }
    }

    /// The server of an engine started with `--render`: no sound card, one
    /// `render.start`. `watch` is the render thread's too.
    pub fn offline(mut self, watch: Arc<Watch>) -> Self {
        self.offline = true;
        self.watch = watch;
        self
    }

    /// The answer to `clip.peaks` for `path`'s peaks.
    fn peaks_answer(peaks: &Peaks) -> Value {
        json!({
            "rate": peaks.rate,
            "frames": peaks.frames,
            "every": peaks.every,
            "peaks": peaks::base64(&peaks.data),
        })
    }

    /// The answer for `path`'s peaks when they are kept (it becomes the
    /// latest used).
    pub fn kept_peaks(&mut self, id: &Value, path: &std::path::Path) -> Option<Value> {
        let at = self.peaks.iter().position(|(p, _)| p == path)?;
        let kept = self.peaks.remove(at).expect("found");
        let answer = Self::peaks_answer(&kept.1);
        self.peaks.push_back(kept);
        Some(result(id, answer))
    }

    /// A `clip.peaks` read ended: keeps the peaks and answers.
    pub fn peaks_read(&mut self, id: &Value, path: PathBuf, read: Result<Peaks, String>) -> Value {
        match read {
            Ok(peaks) => {
                let answer = Self::peaks_answer(&peaks);
                self.peaks.retain(|(p, _)| *p != path);
                if self.peaks.len() >= MAX_PEAKS {
                    self.peaks.pop_front();
                }
                self.peaks.push_back((path, peaks));
                result(id, answer)
            }
            Err(why) => error(id, -32004, why),
        }
    }

    pub fn meters_hz(&self) -> u32 {
        self.meters_hz
    }

    /// A new output (or none, with `info.error`): it gets everything sent so
    /// far, stopped at the same time, and the clips to read again at its rate
    /// (run each like a [`Reply::Load`]). Call with the old output gone.
    pub fn attach(&mut self, commands: Option<Controls>, info: DeviceInfo) -> Vec<Load> {
        self.follow();
        let seconds = self.seconds();
        self.held_seconds = seconds;
        // The new renderer begins on deck 0: the song that plays goes there.
        if self.now != 0 {
            self.tempos.swap(0, 1);
            for deck in &mut self.decks {
                *deck = usize::from(*deck != self.now);
            }
            self.now = 0;
        }
        self.next = None;
        self.shared.ringing.store(false, Ordering::Relaxed);
        self.commands = commands;
        self.info = info;
        self.shared.lost.store(false, Ordering::Relaxed);
        self.shared.playing.store(false, Ordering::Relaxed);
        self.shared.count_left.store(0, Ordering::Relaxed);
        let frame = (seconds * f64::from(self.info.sample_rate)).round() as u64;
        self.shared.set_place(0, frame);
        self.shared.reset_loudness();
        // A new renderer has no delay lines: they go again below.
        self.delays_sent.clear();
        let mut replay = vec![
            self.tempo_command(0),
            self.tempo_command(1),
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
                replay.push(Command::Deck {
                    slot,
                    deck: self.decks[slot],
                });
                let mut mix = [None; SOURCES];
                for (i, part) in self.parts[slot].iter().enumerate() {
                    if let Some(part) = part {
                        replay.push(Command::Part {
                            project: slot,
                            part: i,
                            data: Some(Box::new(part.data.clone())),
                        });
                        mix[i] = Some(part.mix);
                    }
                }
                for (t, notes) in self.midi[slot].iter().enumerate() {
                    if let Some(notes) = notes {
                        replay.push(Command::Part {
                            project: slot,
                            part: FIRST_TRACK + t,
                            data: Some(Box::new(notes.data.clone())),
                        });
                        mix[FIRST_TRACK + t] = Some(PartMix {
                            mute: notes.mute,
                            ..PartMix::default()
                        });
                    }
                }
                replay.push(Command::Mix {
                    project: slot,
                    parts: mix,
                });
                for channel in 0..MAX_CHANNELS {
                    let settings = self.channel_settings(slot, channel);
                    self.channels_sent[slot][channel] = settings;
                    if settings != ChannelSettings::default() {
                        replay.push(Command::Channel {
                            project: slot,
                            channel,
                            settings,
                        });
                    }
                }
            }
        }
        if let Some(tx) = self.commands.as_mut() {
            for command in replay {
                // A fresh ring holds far more than this.
                let _ = tx.push(command);
            }
        }
        // Every insert is loaded again at the new rate, from the state of
        // the instance it replaces. Without an output the old instances
        // stay (live) until one comes.
        self.jobs.clear();
        // The bridge went with the old output; the next job loads it again.
        self.output += 1;
        self.live = false;
        self.desk.output_changed();
        if self.commands.is_some() {
            for project in 0..MAX_PROJECTS {
                if self.slots[project].is_some() {
                    for chain in 0..=MAX_CHANNELS {
                        if let Err((_, why)) = self.plan_chain(project, chain, true) {
                            eprintln!("ice-engine: inserts not put back: {why}");
                        }
                    }
                }
            }
        }
        let mut loads = Vec::new();
        let rate = self.info.sample_rate;
        let has_output = self.commands.is_some();
        for project in 0..MAX_PROJECTS {
            for clip in 0..MAX_CLIPS {
                if let Some(c) = self.clips[project][clip].as_mut() {
                    // A read for the old output is dropped when it ends.
                    self.serial += 1;
                    c.serial = self.serial;
                    c.held = None;
                    c.reading = has_output;
                    if has_output {
                        loads.push(Load {
                            id: None,
                            project,
                            clip,
                            serial: c.serial,
                            range: c.range.clone(),
                            rate,
                        });
                    }
                }
            }
        }
        self.sync_latency();
        loads
    }

    /// A clip whose read failed: gone from the server (so the next
    /// clip.set reads it again) and from the audio thread (the samples of
    /// its earlier range must not keep sounding).
    fn forget_clip(&mut self, load: &Load) {
        self.clips[load.project][load.clip] = None;
        self.free_tracks(load.project);
        let _ = self.send(Command::Clip {
            project: load.project,
            clip: load.clip,
            audio: None,
            place: ClipPlace::default(),
        });
    }

    fn clip_slot(&self, project: usize, id: &str) -> Option<usize> {
        self.clips[project]
            .iter()
            .position(|c| c.as_ref().is_some_and(|c| c.id == id))
    }

    /// Where `load`'s samples come from: another clip's that play the same
    /// range, else the file, with the bytes the other clips leave. None when
    /// the read is no longer wanted (its clip was set again, removed, or the
    /// output changed).
    pub fn source(&self, load: &Load) -> Option<Source> {
        self.clips[load.project][load.clip]
            .as_ref()
            .filter(|c| c.serial == load.serial)?;
        let kept = self
            .samples
            .iter()
            .find(|(range, rate, _)| *range == load.range && *rate == load.rate)
            .and_then(|(.., audio)| audio.upgrade());
        let budget = self.clip_bytes.saturating_sub(self.held(Some(load.serial)));
        // Samples only the audio thread still has (their clip just went)
        // count anew.
        let counted = (self.clips.iter().flatten().flatten())
            .filter(|c| c.serial != load.serial)
            .any(|c| c.held.as_ref().is_some_and(|(r, _)| *r == load.range));
        Some(match kept {
            Some(audio) if counted || audio.bytes() <= budget => Source::Kept(audio),
            _ => Source::File(budget),
        })
    }

    /// The bytes the clips' samples take, shared ones once, without the
    /// clip with the serial `but`.
    fn held(&self, but: Option<u64>) -> u64 {
        let mut counted = std::collections::HashSet::new();
        self.clips
            .iter()
            .flatten()
            .flatten()
            .filter(|c| Some(c.serial) != but)
            .filter_map(|c| c.held.as_ref())
            .filter(|(range, _)| counted.insert(range))
            .map(|(_, bytes)| bytes)
            .sum()
    }

    /// What the clips' samples may take in all on this PC
    /// ([`crate::clip::clip_bytes`]).
    pub fn set_clip_bytes(&mut self, bytes: u64) {
        self.clip_bytes = bytes;
    }

    /// A read ended: hands the samples to the audio thread when the clip
    /// still wants them, and the answer to write (none for a reload).
    /// `audio` = None means the read was not wanted any more when it began.
    pub fn loaded(
        &mut self,
        load: Load,
        audio: Option<Result<Arc<ClipAudio>, String>>,
    ) -> Option<Value> {
        let answer = self.finish_load(&load, audio);
        if load.id.is_none()
            && let Err((code, why)) = &answer
            && *code != -32003
        {
            eprintln!("ice-engine: a clip could not be read again: {why}");
        }
        let id = load.id?;
        Some(match answer {
            Ok(value) => result(&id, value),
            Err((code, why)) => error(&id, code, why),
        })
    }

    fn finish_load(
        &mut self,
        load: &Load,
        audio: Option<Result<Arc<ClipAudio>, String>>,
    ) -> Result<Value, (i64, String)> {
        let replaced = || (-32003, "replaced by a later clip.set".to_string());
        let source = self.source(load).ok_or_else(replaced)?;
        let audio = match audio.ok_or_else(replaced)? {
            Ok(audio) => audio,
            Err(why) => {
                self.forget_clip(load);
                return Err((-32004, why));
            }
        };
        if let Source::File(budget) = source
            && audio.bytes() > budget
        {
            self.forget_clip(load);
            return Err((-32004, crate::clip::too_long(&load.range.path, budget)));
        }
        let bytes = audio.bytes();
        let frames = audio.body;
        // Before they go to the audio thread, which may let go of others.
        self.samples.retain(|(.., audio)| audio.strong_count() > 0);
        if matches!(source, Source::File(_)) {
            let kept = (load.range.clone(), load.rate, Arc::downgrade(&audio));
            self.samples.push(kept);
        }
        let place = self.clips[load.project][load.clip]
            .as_ref()
            .map(|c| c.place)
            .unwrap_or_default();
        self.send(Command::Clip {
            project: load.project,
            clip: load.clip,
            audio: Some(audio),
            place,
        })
        .inspect_err(|_| {
            self.clips[load.project][load.clip] = None;
            self.free_tracks(load.project);
        })?;
        if let Some(c) = self.clips[load.project][load.clip].as_mut() {
            c.held = Some((load.range.clone(), bytes));
            c.reading = false;
        }
        Ok(json!({ "slot": load.clip, "frames": frames }))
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
        // Also here, not only in `meters`: with `meters.rate` 0 nothing else
        // would take replaced parts back from the audio thread.
        let stopped = tx.empty_trash();
        let pushed = tx
            .push(command)
            .map_err(|_| (-32002, "the engine is busy: try again".to_string()));
        self.mark_stopped(&stopped);
        pushed
    }

    /// The slot of project `id`.
    fn project(&self, p: &Map<String, Value>) -> Result<usize, (i64, String)> {
        let id = p
            .get("project")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "project is required".to_string()))?;
        self.slots
            .iter()
            .position(|s| s.as_deref() == Some(id))
            .ok_or_else(|| {
                (
                    -32602,
                    format!("unknown project: {id} (project.set it first)"),
                )
            })
    }

    /// A `loudness.measure` job was answered.
    pub fn loudness_done(&mut self) {
        self.loudness_jobs = self.loudness_jobs.saturating_sub(1);
    }

    fn render_start(&mut self, p: &Map<String, Value>) -> Result<Job, (i64, String)> {
        let path = |key: &str| {
            p.get(key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .ok_or_else(|| (-32602, format!("{key} is required")))
        };
        let end_tick = p
            .get("endTick")
            .and_then(Value::as_u64)
            .ok_or_else(|| (-32602, "endTick must be a number of ticks".to_string()))?;
        let number = |key: &str| p.get(key).and_then(Value::as_u64);
        let format = p
            .get("format")
            .and_then(Value::as_str)
            .and_then(|name| Format::new(name, number("bits"), number("kbps")))
            .ok_or_else(|| (-32602, "no such format, bits or kbps".to_string()))?;
        let lufs = match p.get("lufs") {
            None | Some(Value::Null) => None,
            Some(v) => Some(
                v.as_f64()
                    .filter(|v| (-70.0..=0.0).contains(v))
                    .ok_or_else(|| (-32602, "lufs must be -70 to 0".to_string()))?,
            ),
        };
        let temp = path("temp")?;
        let stems = match p.get("stems") {
            None | Some(Value::Null) => None,
            Some(stems) => {
                if format.kbps().is_some() || lufs.is_some() {
                    return Err((-32602, "stems are wav or flac, without lufs".into()));
                }
                Some(self.stems(self.project(p)?, stems)?)
            }
        };
        let song = match stems {
            None => path("path")?,
            Some(_) => PathBuf::new(),
        };
        if self.render != Render::NotYet {
            return Err((-32005, "one file per engine: start another".into()));
        }
        let reading = self.clips.iter().flatten().flatten();
        if reading.into_iter().any(|c| c.reading) {
            return Err((-32005, "a clip is still being read".into()));
        }
        self.sync_latency();
        let projects = self.latencies_of_projects();
        if compensate::plan(&projects, &self.decks, self.delay_cap()).0 != self.delays_sent {
            // Some delays did not fit in the ring.
            return Err((-32002, "the engine is busy: try again".into()));
        }
        self.render = Render::Running;
        if let Some(mut stems) = stems {
            for stem in &mut stems {
                let project = projects[stem.project].as_ref();
                let (channels, returns) = project.map_or((0, 0), |p| p.channels_and_returns());
                stem.latency = channels
                    + if stem.channel < FIRST_RETURN {
                        0
                    } else {
                        returns
                    };
            }
            return Ok(Job::Stems(StemsSpec {
                stems,
                temp,
                end_tick,
                format,
            }));
        }
        Ok(Job::Song(Spec {
            path: song,
            temp,
            end_tick,
            format,
            lufs,
            latency: self.latency(),
        }))
    }

    /// `render.start`'s `stems`; how late each is comes later.
    fn stems(&self, project: usize, stems: &Value) -> Result<Vec<Stem>, (i64, String)> {
        let bad = |why: String| (-32602, why);
        let mut out: Vec<Stem> = Vec::new();
        for stem in stems.as_array().into_iter().flatten() {
            let text = |key: &str| {
                let text = stem.get(key).and_then(Value::as_str);
                text.filter(|s| !s.is_empty())
                    .ok_or_else(|| bad(format!("a stem's {key} is required")))
            };
            let (kind, id, path) = (text("kind")?, text("id")?, PathBuf::from(text("path")?));
            let among = |ids: &[Option<String>], first: usize| {
                let slot = ids.iter().position(|s| s.as_deref() == Some(id));
                slot.map(|slot| first + slot)
            };
            let channel = match kind {
                "part" => self.part_slot(project, id),
                "track" => among(&self.tracks[project], FIRST_TRACK),
                "return" => among(&self.returns[project], FIRST_RETURN),
                _ => None,
            }
            .ok_or_else(|| bad(format!("no such channel: {kind} {id}")))?;
            if out.iter().any(|s| s.channel == channel || s.path == path) {
                return Err(bad(format!("twice: {kind} {id}")));
            }
            out.push(Stem {
                kind: kind.into(),
                id: id.into(),
                project,
                channel,
                path,
                latency: 0,
            });
        }
        if out.is_empty() {
            return Err(bad("stems must name a channel".into()));
        }
        Ok(out)
    }

    /// The render ended: the answer to its `render.start`.
    pub fn render_done(&mut self, id: &Value, done: Result<impl Into<Written>, Fault>) -> Value {
        // An insert it stopped (NaN) is among the troubled ones.
        self.empty_trash();
        self.render = Render::Done;
        let written = match done {
            Ok(done) => done.into(),
            Err(why) => {
                return json!({ "jsonrpc": "2.0", "id": id, "error": {
                    "code": -32008,
                    "message": why.to_string(),
                    "data": { "reason": why.reason() },
                } });
            }
        };
        let rounded = |v: f64, steps: f64| v.is_finite().then(|| (v * steps).round() / steps);
        let peak = |v: f32| rounded(crate::loudness::db(f64::from(v)), 100.0);
        let mut inserts = Map::new();
        for (slot, project) in self.slots.iter().enumerate() {
            if let Some(project) = project {
                let troubled = self.troubled_inserts(slot);
                if !troubled.is_empty() {
                    inserts.insert(project.clone(), Value::Object(troubled));
                }
            }
        }
        let levels = |done: &Done| {
            json!({
                "loudness": done.loudness.and_then(|v| rounded(v, 10.0)),
                "samplePeak": peak(done.sample_peak),
                "truePeak": peak(done.true_peak),
                "over": done.sample_peak > 1.0,
                "overs": done.overs,
                "firstOver": done.first_over,
            })
        };
        let file = |done: &Done| {
            json!({
                "frames": done.frames,
                "rate": done.rate,
                "format": done.format.name(),
                "bits": done.format.bits(),
                "latencyCapped": self.latency_capped(matches!(written, Written::Stems(_))),
                "inserts": inserts,
            })
        };
        let join = |mut a: Value, b: Value| {
            if let (Some(a), Value::Object(b)) = (a.as_object_mut(), b) {
                a.extend(b);
            }
            a
        };
        let answer = match &written {
            Written::Song(done) => join(
                join(file(done), levels(done)),
                json!({
                    "kbps": done.format.kbps(),
                    "lufs": done.lufs,
                    "gain": done.aligned.and_then(|a| rounded(a.gain_db, 100.0)),
                    "capped": done.aligned.is_some_and(|a| a.capped),
                }),
            ),
            Written::Stems(stems) => {
                let each = stems.iter().map(|(stem, done)| {
                    join(json!({ "kind": stem.kind, "id": stem.id }), levels(done))
                });
                let each: Vec<Value> = each.collect();
                let first = stems.first().map_or(json!({}), |(_, done)| file(done));
                join(first, json!({ "stems": each }))
            }
        };
        result(id, answer)
    }

    /// Some path is later than the delays go ([`MAX_DELAY_SECONDS`]);
    /// for `stems` only their own count, not what comes after the faders.
    fn latency_capped(&self, stems: bool) -> bool {
        let projects = self.latencies_of_projects();
        let cap = self.delay_cap();
        compensate::plan(&projects, &self.decks, u64::MAX)
            .0
            .iter()
            .any(|(at, frames)| {
                *frames > cap
                    && match at {
                        // The click is not in the file.
                        DelayAt::Click(_) => false,
                        DelayAt::Chain { chain, .. } => !stems || *chain < MAX_CHANNELS,
                        _ => !stems,
                    }
            })
    }

    fn latencies_of_projects(&self) -> [Option<ProjectLatency>; MAX_PROJECTS] {
        std::array::from_fn(|p| self.slots[p].is_some().then(|| self.latency_of(p)))
    }

    fn delay_cap(&self) -> u64 {
        (MAX_DELAY_SECONDS * f64::from(self.info.sample_rate)) as u64
    }

    /// What `loudness.measure` measures: the project's parts, and each track
    /// that has a clip (its unmuted ones) or notes.
    fn measure_job(&self, p: &Map<String, Value>) -> Result<crate::measure::Job, (i64, String)> {
        let project = self.project(p)?;
        let bpm = match p.get("bpm") {
            None | Some(Value::Null) => self.tempos[self.decks[project]].0,
            Some(v) => v
                .as_f64()
                .filter(|b| (20.0..=400.0).contains(b))
                .ok_or_else(|| (-32602, "bpm must be 20-400".to_string()))?,
        };
        // The clips named, else the unmuted ones: the page's mutes also
        // carry M / S and the practice speed, which a balance ignores.
        let named: Option<std::collections::BTreeSet<&str>> = match p.get("clips") {
            None | Some(Value::Null) => None,
            Some(Value::Array(list)) => Some(
                list.iter()
                    .map(|v| v.as_str())
                    .collect::<Option<_>>()
                    .ok_or_else(|| (-32602, "clips are clip ids".to_string()))?,
            ),
            Some(_) => return Err((-32602, "clips are clip ids".to_string())),
        };
        let counts = |c: &StoredClip| match &named {
            Some(ids) => ids.contains(c.id.as_str()),
            None => !c.place.mute,
        };
        let parts = self.parts[project]
            .iter()
            .flatten()
            .map(|part| (part.id.clone(), part.data.clone()))
            .collect();
        let mut tracks = Vec::new();
        for slot in 0..TRACK_CHANNELS {
            let Some(track) = &self.tracks[project][slot] else {
                continue;
            };
            let on_it: Vec<&StoredClip> = self.clips[project]
                .iter()
                .flatten()
                .filter(|c| c.place.channel == Some(slot as u8))
                .collect();
            let notes = self.midi[project][slot].as_ref().map(|n| n.data.clone());
            if on_it.is_empty() && notes.is_none() {
                continue;
            }
            let clips = on_it
                .into_iter()
                .filter(|c| counts(c))
                .map(|c| {
                    (
                        c.id.clone(),
                        crate::measure::ClipSource {
                            range: c.range.clone(),
                            tick: c.place.tick,
                            gain: c.place.gain,
                            edges: (c.place.start, c.place.end),
                        },
                    )
                })
                .collect();
            tracks.push(crate::measure::Track {
                id: track.clone(),
                clips,
                notes,
            });
        }
        Ok(crate::measure::Job { bpm, parts, tracks })
    }

    fn part_slot(&self, project: usize, id: &str) -> Option<usize> {
        self.parts[project]
            .iter()
            .position(|p| p.as_ref().is_some_and(|p| p.id == id))
    }

    fn seconds(&self) -> f64 {
        self.seconds_at(self.shared.place().1)
    }

    fn seconds_at(&self, frame: u64) -> f64 {
        if self.info.sample_rate == 0 {
            return self.held_seconds;
        }
        frame as f64 / f64::from(self.info.sample_rate)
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
            "maxParts": MAX_PARTS,
            "maxClips": MAX_CLIPS,
            "maxTracks": TRACK_CHANNELS,
            "maxReturns": RETURN_CHANNELS,
            "maxInserts": MAX_INSERTS,
            "ticksPerQuarter": TICKS_PER_QUARTER,
            "instruments": ["drums", "bass", "chords", "lead"],
        })
    }

    /// Notes that the next song took over (the audio thread did it), and
    /// answers the frame the song that plays is on.
    fn follow(&mut self) -> u64 {
        let (deck, frame) = self.shared.place();
        if self.commands.is_some() && deck != self.now {
            self.now = deck;
            self.waiting = None;
            self.next = None;
        }
        frame
    }

    fn tempo_command(&self, deck: usize) -> Command {
        let (bpm, beats_per_bar) = self.tempos[deck];
        Command::Tempo {
            deck,
            bpm,
            beats_per_bar,
        }
    }

    /// `bpm` and `beatsPerBar` (4 at first).
    fn read_tempo(p: &Map<String, Value>) -> Result<(f64, u32), (i64, String)> {
        let bpm = p
            .get("bpm")
            .and_then(Value::as_f64)
            .filter(|b| (20.0..=400.0).contains(b))
            .ok_or_else(|| (-32602, "bpm must be 20-400".to_string()))?;
        let beats = p
            .get("beatsPerBar")
            .map(|v| v.as_u64().filter(|b| (1..=16).contains(b)))
            .unwrap_or(Some(4))
            .ok_or_else(|| (-32602, "beatsPerBar must be 1-16".to_string()))?;
        Ok((bpm, beats as u32))
    }

    /// How many frames before the end of the song that plays the waiting one
    /// starts: how much later it sounds.
    fn lead(&self) -> i64 {
        let late = |deck: usize| self.latencies[deck] as i64;
        late(DECKS - 1 - self.now) - late(self.now)
    }

    /// `transport.next`.
    fn set_next(&mut self, p: &Map<String, Value>) -> Result<Value, (i64, String)> {
        let id = match p.get("project") {
            Some(Value::Null) => {
                self.send(Command::Next(None))?;
                self.next = None;
                return Ok(json!({}));
            }
            Some(Value::String(id)) => id,
            _ => return Err((-32602, "project is an id or null".to_string())),
        };
        let Some(waiting) = self.waiting else {
            return Err((-32005, "no project waits".to_string()));
        };
        if self.slots[waiting].as_deref() != Some(id) {
            return Err((-32005, format!("{id} does not wait")));
        }
        let end_tick = p
            .get("endTick")
            .and_then(Value::as_u64)
            .filter(|t| (1..=1 << 32).contains(t))
            .ok_or_else(|| (-32602, "endTick must be 1 or more".to_string()))?;
        let next = Next {
            deck: self.now,
            end_tick,
            lead: self.lead(),
        };
        let playing = self.shared.playing.load(Ordering::Relaxed);
        // The same again changes nothing, however near the end is.
        if playing && self.next.map(|n| n.end_tick) != Some(end_tick) {
            // Where it starts, with room for the buffers on their way. When
            // refused, an earlier reservation stands.
            let rate = f64::from(self.info.sample_rate);
            let bpm = self.tempos[self.now].0;
            let end = end_tick as f64 * rate * 60.0 / (bpm * f64::from(TICKS_PER_QUARTER));
            let margin = 2 * i64::from(self.shared.last_frames.load(Ordering::Relaxed));
            if self.shared.place().1 as i64 + margin >= end as i64 - next.lead.max(0) {
                return Err((-32005, "too near the end".to_string()));
            }
        }
        self.send(Command::Next(Some(next)))?;
        self.next = Some(next);
        Ok(json!({}))
    }

    /// What each project is now (the meters' `songs`).
    fn song_state(&self, slot: usize) -> &'static str {
        if self.decks[slot] == self.now {
            "current"
        } else if self.waiting == Some(slot) {
            if self.next.is_some() {
                "next"
            } else {
                "waiting"
            }
        } else if self.shared.ringing.load(Ordering::Relaxed) {
            "ringing"
        } else {
            "ended"
        }
    }

    /// Answers one line.
    pub fn handle(&mut self, line: &str) -> Reply {
        let reply = self.handle_line(line);
        // Whatever changed what plays, the paths stay in time (D7-3c).
        self.sync_latency();
        reply
    }

    fn handle_line(&mut self, line: &str) -> Reply {
        self.follow();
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
            "render.start" | "render.cancel" if !self.offline => Reply::Answer(error(
                &id,
                -32601,
                "only in an engine started with --render",
            )),
            "render.cancel" => {
                self.watch.cancel.store(true, Ordering::Relaxed);
                Reply::Answer(result(&id, json!({})))
            }
            m if self.render == Render::Running && !m.starts_with("engine.") => {
                Reply::Answer(error(&id, -32005, "writing a file"))
            }
            m if self.offline
                && (m == "audio.open"
                    || m == "engine.devices"
                    || ["record.", "latency.", "input.", "send."]
                        .iter()
                        .any(|p| m.starts_with(p))) =>
            {
                Reply::Answer(error(&id, -32601, "not in an engine that writes a file"))
            }
            "render.start" => match self.render_start(params) {
                Ok(job) => Reply::Render(id, job),
                Err((code, why)) => Reply::Answer(error(&id, code, why)),
            },
            "engine.devices" => Reply::Devices(id),
            m if self.recording.is_some()
                && (m.starts_with("transport.")
                    || m == "audio.open"
                    || m == "record.start"
                    || m == "loudness.measure") =>
            {
                Reply::Answer(error(&id, -32005, "recording: record.stop first"))
            }
            m if self.measuring
                && (m.starts_with("transport.")
                    || m == "audio.open"
                    || m == "record.start"
                    || m == "latency.measure"
                    || m == "loudness.measure"
                    || m == "send.set") =>
            {
                Reply::Answer(error(&id, -32005, "measuring the latency"))
            }
            // As under the take or the measurement that comes; only
            // `record.stop` gets through.
            m if self.input_waits.is_some()
                && (m.starts_with("transport.")
                    || matches!(
                        m,
                        "audio.open"
                            | "record.start"
                            | "latency.measure"
                            | "loudness.measure"
                            | "input.monitor"
                    )
                    || m == "send.set" && self.input_waits == Some(Waiting::Measurement)) =>
            {
                Reply::Answer(error(&id, -32005, "the input is opening"))
            }
            // A take or the loopback wants every core it can get.
            "record.start" | "latency.measure" if self.loudness_jobs > 0 => {
                Reply::Answer(error(&id, -32005, "measuring the loudness"))
            }
            // Its clicks would come back from the room.
            "latency.measure" if self.desk.want.is_some() => {
                Reply::Answer(error(&id, -32005, "the SYNCROOM bridge is on"))
            }
            "send.talk" => match self.send_talk(params) {
                Ok(v) => Reply::Answer(result(&id, v)),
                Err((code, why)) => Reply::Answer(error(&id, code, why)),
            },
            "send.set" => match self.send_set(params) {
                Ok(()) => Reply::Send(id),
                Err((code, why)) => Reply::Answer(error(&id, code, why)),
            },
            "latency.measure" => {
                if self.recording.is_some() {
                    Reply::Answer(error(&id, -32005, "recording: record.stop first"))
                } else if self.commands.is_none() {
                    let why = self.info.error.clone().unwrap_or_default();
                    Reply::Answer(error(&id, -32001, format!("no audio output: {why}")))
                } else if self.moving() {
                    Reply::Answer(error(&id, -32005, "playing: stop first"))
                } else {
                    Reply::Measure(id)
                }
            }
            "input.monitor" => match params.get("on").and_then(Value::as_bool) {
                Some(_) if self.recording.is_some() || self.measuring => {
                    Reply::Answer(error(&id, -32005, "the input is in use"))
                }
                Some(on) => Reply::Monitor(id, on),
                None => Reply::Answer(error(&id, -32602, "on must be true or false")),
            },
            "record.start" => match self.record_start(params) {
                Ok((takes, tick)) => {
                    self.recording_offset = params.get("offsetMs").and_then(Value::as_f64);
                    Reply::RecordStart { id, takes, tick }
                }
                Err((code, why)) => Reply::Answer(error(&id, code, why)),
            },
            "record.ticks" => Reply::Answer(match read_times(params) {
                _ if self.recording.is_none() => error(&id, -32005, "not recording"),
                None => error(&id, -32602, "times is a list of ns"),
                Some(times) => {
                    let told = self.heard_at(&times);
                    result(&id, told.unwrap_or(Value::Null))
                }
            }),
            "record.stop" => {
                let times = read_times(params);
                if self.recording.is_none() && self.input_waits != Some(Waiting::Take) {
                    return Reply::Answer(error(&id, -32005, "not recording"));
                }
                // It stops in any case: the times are not worth a take.
                Reply::RecordStop(id, times.unwrap_or_default())
            }
            "engine.clock" => Reply::Answer(result(&id, json!({ "ns": self.shared.now_ns() }))),
            "audio.open" => match AudioSettings::from_json(params) {
                Ok(settings) => Reply::Open(id, settings),
                Err(why) => Reply::Answer(error(&id, -32602, why)),
            },
            "loudness.measure" => match self.measure_job(params) {
                Ok(job) => {
                    self.loudness_jobs += 1;
                    Reply::Loudness(id, job)
                }
                Err((code, why)) => Reply::Answer(error(&id, code, why)),
            },
            "clip.peaks" => {
                let Some(path) = params
                    .get("path")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                else {
                    return Reply::Answer(error(&id, -32602, "path is required"));
                };
                match self.kept_peaks(&id, &path) {
                    Some(answer) => Reply::Answer(answer),
                    None => Reply::Peaks(id, path),
                }
            }
            "clip.level" => {
                let path = params.get("path").and_then(Value::as_str);
                let frames =
                    |key: &str| (params.get(key).and_then(Value::as_u64)).filter(|n| *n <= 1 << 40);
                match (path.filter(|s| !s.is_empty()), frames("in"), frames("len")) {
                    (Some(path), Some(start), Some(len)) => Reply::Level {
                        id,
                        path: path.into(),
                        start,
                        len,
                    },
                    _ => Reply::Answer(error(&id, -32602, "path, in and len are required")),
                }
            }
            "insert.set" => match self.set_inserts(params) {
                Ok((kind, name)) => Reply::Insert {
                    id,
                    project: params["project"].as_str().unwrap_or_default().to_string(),
                    kind: kind.name(),
                    name,
                },
                Err((code, why)) => Reply::Answer(error(&id, code, why)),
            },
            "insert.state" => match self.insert_state(params) {
                Ok((serial, path)) => Reply::State {
                    id,
                    serial,
                    path,
                    keep: params.get("keep") == Some(&Value::Bool(true)),
                },
                Err((code, why)) => Reply::Answer(error(&id, code, why)),
            },
            "insert.editor" => match self.editor(params) {
                Ok((serial, open, title, who)) => Reply::Editor {
                    id,
                    serial,
                    open,
                    title,
                    who,
                },
                Err((code, why)) => Reply::Answer(error(&id, code, why)),
            },
            "clip.set" => match self.set_clip(params) {
                Ok(Ok(value)) => Reply::Answer(result(&id, value)),
                Ok(Err(mut load)) => {
                    load.id = Some(id);
                    Reply::Load(load)
                }
                Err((code, why)) => Reply::Answer(error(&id, code, why)),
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
            "transport.play" => {
                let beats = match p.get("countIn") {
                    None | Some(Value::Null) => 0,
                    Some(n) => n
                        .as_u64()
                        .filter(|n| (0..=16).contains(n))
                        .ok_or_else(|| invalid("countIn must be 0-16"))?,
                };
                self.send(match beats as u32 {
                    0 => Command::Play,
                    beats => Command::CountIn { beats },
                })
                .map(|()| json!({}))
            }
            "transport.stop" => {
                let ms = match p.get("fadeMs") {
                    None | Some(Value::Null) => 0.0,
                    Some(ms) => ms
                        .as_f64()
                        .filter(|ms| (0.0..=MAX_FADE_MS).contains(ms))
                        .ok_or_else(|| invalid("fadeMs must be 0-5000"))?,
                };
                let frames = (ms / 1000.0 * f64::from(self.info.sample_rate)).round() as u32;
                self.send(match frames {
                    0 => Command::Stop,
                    frames => Command::FadeStop(frames),
                })
                .map(|()| json!({}))
            }
            "transport.seek" => {
                let s = number("seconds")
                    .filter(|s| s.is_finite() && *s >= 0.0)
                    .ok_or_else(|| invalid("seconds must be 0 or more"))?;
                let frame = (s * f64::from(self.info.sample_rate)).round() as u64;
                self.send(Command::Seek(frame)).map(|()| json!({}))
            }
            "transport.tempo" => {
                let tempo = Self::read_tempo(p)?;
                let deck = self.now;
                self.send(Command::Tempo {
                    deck,
                    bpm: tempo.0,
                    beats_per_bar: tempo.1,
                })?;
                self.tempos[deck] = tempo;
                Ok(json!({}))
            }
            "transport.next" => self.set_next(p),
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
                let standby = match p.get("standby") {
                    Some(v) if v.as_bool() == Some(true) => Some(Self::read_tempo(p)?),
                    _ => None,
                };
                let other = DECKS - 1 - self.now;
                let deck = if was {
                    if standby.is_some() && self.waiting != Some(slot) {
                        return Err((-32005, "this project does not wait".to_string()));
                    }
                    self.decks[slot]
                } else if standby.is_some() {
                    let taken = |s: usize| self.slots[s].is_some() && self.decks[s] == other;
                    if (0..MAX_PROJECTS).any(taken) {
                        let why = "another song waits or rings: remove it first";
                        return Err((-32005, why.to_string()));
                    }
                    other
                } else {
                    self.now
                };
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
                // Its clock before itself: it never sounds on another one.
                if !was {
                    self.send(Command::Deck { slot, deck })?;
                }
                if let Some((bpm, beats_per_bar)) = standby {
                    self.send(Command::Tempo {
                        deck,
                        bpm,
                        beats_per_bar,
                    })?;
                }
                self.send(Command::Project { slot, bus })?;
                self.slots[slot] = Some(id.to_string());
                self.buses[slot] = bus;
                self.decks[slot] = deck;
                if let Some(tempo) = standby {
                    self.waiting = Some(slot);
                    self.tempos[deck] = tempo;
                }
                Ok(json!({ "slot": slot }))
            }
            "project.remove" => {
                let id = p.get("id").and_then(Value::as_str);
                let Some(slot) = self.slots.iter().position(|s| s.as_deref() == id) else {
                    return Ok(json!({ "removed": false }));
                };
                self.send(Command::Remove(slot))?;
                self.slots[slot] = None;
                self.decks[slot] = 0;
                if self.waiting == Some(slot) {
                    self.waiting = None;
                    self.next = None;
                }
                self.parts[slot].fill(None);
                self.clips[slot].fill(None);
                self.channel_wants[slot].clear();
                self.tracks[slot].fill(None);
                self.returns[slot].fill(None);
                self.midi[slot].fill(None);
                self.channels_sent[slot] = [ChannelSettings::default(); MAX_CHANNELS];
                // The audio thread trashed its inserts.
                self.insert_wants[slot].clear();
                for chain in 0..=MAX_CHANNELS {
                    self.chains_sent[Self::chain_at(slot, chain)].clear();
                }
                self.jobs.retain(|j| j.project != slot);
                Ok(json!({ "removed": true }))
            }
            "part.set" => {
                let project = self.project(p)?;
                let id = p
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && s.len() <= 100)
                    .ok_or_else(|| invalid("id is required (at most 100 bytes)"))?;
                let instrument = p
                    .get("instrument")
                    .and_then(Value::as_str)
                    .and_then(Instrument::parse)
                    .ok_or_else(|| invalid("instrument is drums, bass, chords or lead"))?;
                let notes = read_notes(p.get("notes")).map_err(|why| invalid(&why))?;
                let slot = match self.part_slot(project, id) {
                    Some(slot) => slot,
                    None => self.parts[project]
                        .iter()
                        .position(Option::is_none)
                        .ok_or_else(|| invalid("too many parts"))?,
                };
                let mut mix = self.parts[project][slot]
                    .as_ref()
                    .map_or_else(PartMix::default, |p| p.mix);
                read_mix(p, &mut mix).map_err(|why| invalid(&why))?;
                let data = PartData { instrument, notes };
                self.send(Command::Part {
                    project,
                    part: slot,
                    data: Some(Box::new(data.clone())),
                })?;
                let mut parts = [None; SOURCES];
                parts[slot] = Some(mix);
                self.send(Command::Mix { project, parts })?;
                self.parts[project][slot] = Some(StoredPart {
                    id: id.to_string(),
                    data,
                    mix,
                });
                self.sync_channels(project)?;
                self.sync_chains(project)?;
                Ok(json!({ "slot": slot }))
            }
            "part.remove" => {
                let project = self.project(p)?;
                let id = p.get("id").and_then(Value::as_str).unwrap_or_default();
                let Some(slot) = self.part_slot(project, id) else {
                    return Ok(json!({ "removed": false }));
                };
                self.send(Command::Part {
                    project,
                    part: slot,
                    data: None,
                })?;
                self.parts[project][slot] = None;
                // The audio thread put the emptied slot's channel back.
                self.channels_sent[project][slot] = ChannelSettings::default();
                self.sync_chains(project)?;
                Ok(json!({ "removed": true }))
            }
            "part.mix" => {
                let project = self.project(p)?;
                let wanted = p
                    .get("parts")
                    .and_then(Value::as_object)
                    .ok_or_else(|| invalid("parts is {<id>: {mute?, gain?}}"))?;
                let mut parts = [None; SOURCES];
                let mut missing = Vec::new();
                for (id, change) in wanted {
                    let Some(slot) = self.part_slot(project, id) else {
                        missing.push(id.clone());
                        continue;
                    };
                    let change = change
                        .as_object()
                        .ok_or_else(|| invalid("each part is {mute?, gain?}"))?;
                    let mut mix = self.parts[project][slot]
                        .as_ref()
                        .map(|p| p.mix)
                        .unwrap_or_default();
                    read_mix(change, &mut mix).map_err(|why| invalid(&why))?;
                    parts[slot] = Some(mix);
                }
                self.send(Command::Mix { project, parts })?;
                for (part, mix) in self.parts[project].iter_mut().zip(parts) {
                    if let (Some(part), Some(mix)) = (part, mix) {
                        part.mix = mix;
                    }
                }
                Ok(json!({ "missing": missing }))
            }
            "midi.set" => self.set_midi(p),
            "midi.note" => {
                let project = self.project(p)?;
                let id = p.get("track").and_then(Value::as_str);
                let slot = id
                    .and_then(|id| self.track_slot(project, id))
                    .filter(|&t| self.midi[project][t].is_some())
                    .ok_or_else(|| invalid("no such MIDI track"))?;
                let byte = |key: &str| {
                    let v = p.get(key).and_then(Value::as_u64).filter(|v| *v < 0x80);
                    v.map(|v| v as u8)
                        .ok_or_else(|| invalid("key and velocity are 0-127"))
                };
                self.send(Command::Note {
                    project,
                    part: FIRST_TRACK + slot,
                    key: byte("key")?,
                    velocity: byte("velocity")?,
                })?;
                Ok(json!({}))
            }
            "midi.remove" => {
                let project = self.project(p)?;
                let id = p.get("track").and_then(Value::as_str);
                let slot = id.and_then(|id| self.track_slot(project, id));
                let Some(slot) = slot.filter(|&t| self.midi[project][t].is_some()) else {
                    return Ok(json!({ "removed": false }));
                };
                self.send(Command::Part {
                    project,
                    part: FIRST_TRACK + slot,
                    data: None,
                })?;
                self.midi[project][slot] = None;
                self.free_tracks(project);
                Ok(json!({ "removed": true }))
            }
            "clip.room" => {
                let clips = || self.clips.iter().flatten().flatten();
                let used = self.held(None);
                let rate = self.info.sample_rate;
                Ok(json!({
                    "limit": self.clip_bytes,
                    "left": self.clip_bytes.saturating_sub(used),
                    "rate": (rate > 0).then_some(rate),
                    "reading": clips().filter(|c| c.reading).count(),
                }))
            }
            "clip.remove" => {
                let project = self.project(p)?;
                let id = p.get("id").and_then(Value::as_str).unwrap_or_default();
                let Some(slot) = self.clip_slot(project, id) else {
                    return Ok(json!({ "removed": false }));
                };
                self.send(Command::Clip {
                    project,
                    clip: slot,
                    audio: None,
                    place: ClipPlace::default(),
                })?;
                self.clips[project][slot] = None;
                self.free_tracks(project);
                Ok(json!({ "removed": true }))
            }
            "channel.set" => self.set_channel(p),
            "channel.remove" => {
                let project = self.project(p)?;
                let (kind, id) = channel_name(p)?;
                self.has_output()?;
                let removed = self.channel_wants[project]
                    .remove(&(kind, id.to_string()))
                    .is_some();
                self.free_tracks(project);
                self.free_returns(project);
                self.sync_channels(project)?;
                self.sync_chains(project)?;
                Ok(json!({ "removed": removed }))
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

    /// Playing, or counting before it plays.
    fn moving(&self) -> bool {
        self.shared.playing.load(Ordering::Relaxed)
            || self.shared.count_left.load(Ordering::Relaxed) > 0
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
        self.empty_trash();
        // An insert stopped since (or a busy ring before) moves the delays.
        self.sync_latency();
        // Read once: the place is the one of the song said to be current.
        let frame = self.follow();
        let peaks = self.shared.take_peaks();
        let channel_peaks = self.shared.take_channel_peaks();
        let cpu = self.shared.take_cpu();
        let (short_term, true_peak) = self.shared.take_loudness();
        let tenth = |db: f64| {
            (db.is_finite() && self.commands.is_some()).then(|| (db * 10.0).round() / 10.0)
        };
        let short_term = f64::from(short_term);
        let loudness = json!({
            "shortTerm": tenth(if short_term < crate::loudness::SILENCE_LUFS {
                f64::NEG_INFINITY
            } else {
                short_term
            }),
            "truePeak": tenth(crate::loudness::db(f64::from(true_peak))),
        });
        let pair = |p: [f32; 2]| json!([round(p[0]), round(p[1])]);
        let mut projects = Map::new();
        let mut parts = Map::new();
        let mut channels = Map::new();
        let mut inserts = Map::new();
        let mut unsaved = Map::new();
        let mut songs = Map::new();
        for (slot, id) in self.slots.iter().enumerate() {
            if let Some(id) = id {
                projects.insert(id.clone(), pair(peaks[slot + 1]));
                songs.insert(id.clone(), self.song_state(slot).into());
                let peaks = &channel_peaks[slot];
                let mut mine = Map::new();
                let mut by_kind = [Map::new(), Map::new(), Map::new()];
                for (i, part) in self.parts[slot].iter().enumerate() {
                    if let Some(part) = part {
                        let [l, r] = peaks[i];
                        mine.insert(part.id.clone(), json!(round(l.max(r))));
                        by_kind[0].insert(part.id.clone(), pair(peaks[i]));
                    }
                }
                for (t, track) in self.tracks[slot].iter().enumerate() {
                    if let Some(track) = track {
                        by_kind[1].insert(track.clone(), pair(peaks[FIRST_TRACK + t]));
                    }
                }
                for (r, ret) in self.returns[slot].iter().enumerate() {
                    if let Some(ret) = ret {
                        by_kind[2].insert(ret.clone(), pair(peaks[FIRST_RETURN + r]));
                    }
                }
                if !mine.is_empty() {
                    parts.insert(id.clone(), Value::Object(mine));
                }
                let mut kinds = Map::new();
                for (kind, map) in ["part", "track", "return"].into_iter().zip(by_kind) {
                    if !map.is_empty() {
                        kinds.insert(kind.to_string(), Value::Object(map));
                    }
                }
                if !kinds.is_empty() {
                    channels.insert(id.clone(), Value::Object(kinds));
                }
                let troubled = self.troubled_inserts(slot);
                if !troubled.is_empty() {
                    inserts.insert(id.clone(), Value::Object(troubled));
                }
                let changed = self.unsaved_inserts(slot);
                if !changed.is_empty() {
                    unsaved.insert(id.clone(), Value::Object(changed));
                }
            }
        }
        let underruns10m = self.underruns_in_window(now);
        let (input_peak, clipped) = self.shared.take_input_peak();
        let channel_peaks: Vec<_> = (self.shared.take_input_channels().into_iter())
            .map(round)
            .collect();
        let input = (self.recording.is_some() && !self.recorded.is_empty()
            || self.measuring
            || self.monitoring
            || self.live_want().is_some())
        .then(|| {
            json!({
                "peak": round(input_peak),
                "clipped": clipped,
                "channels": channel_peaks,
                "lost": self.shared.input_lost.load(Ordering::Relaxed),
            })
        });
        let recording = self.recording.map(|tick| {
            json!({
                "tick": tick,
                "countingIn": self.shared.counting_in.load(Ordering::Relaxed),
                "started": self.shared.record_started.load(Ordering::Acquire),
                "limited": self.recording_ended == Some(Ended::Limit),
                "failed": self.recording_ended == Some(Ended::Failed),
                "dropped": self.shared.input_dropped.load(Ordering::Relaxed),
                "pass": self.lap.map(|_| self.shared.record_laps.load(Ordering::Relaxed) + 1),
            })
        });
        let (send_peak, send_cut) = self.shared.take_send_peak();
        let send = self.send_state().map(|mut send| {
            let held = f32::from_bits(self.shared.live_held.load(Ordering::Relaxed));
            send["peak"] = round(send_peak).into();
            let db = -20.0 * f64::from(1.0 - send_cut).max(1e-6).log10();
            send["reduction"] = json!((db * 10.0).round().abs() / 10.0);
            send["liveMs"] = json!(self.live.then(|| (f64::from(held) * 1e4).round() / 10.0));
            send["liveGaps"] = self.shared.live_gaps.load(Ordering::Relaxed).into();
            send
        });
        let count_in = match self.shared.count_left.load(Ordering::Relaxed) {
            0 => Value::Null,
            left => left.into(),
        };
        json!({
            "jsonrpc": "2.0",
            "method": "engine.meters",
            "params": {
                "playing": self.shared.playing.load(Ordering::Relaxed),
                "countIn": count_in,
                "seconds": self.seconds_at(frame),
                "callbacks": self.shared.callbacks.load(Ordering::Relaxed),
                "bufferFrames": self.shared.last_frames.load(Ordering::Relaxed),
                "underruns": self.shared.underruns.load(Ordering::Relaxed),
                "underruns10m": underruns10m,
                "outputLost": self.shared.lost.load(Ordering::Relaxed),
                "click": self.click.0,
                "loop": self.loop_bars.map(|(a, b)| json!({ "startBar": a, "endBar": b })),
                "master": pair(peaks[0]),
                "songs": songs,
                "projects": projects,
                "parts": parts,
                "channels": channels,
                "cpu": round(cpu),
                "latency": self.latency(),
                "loudness": loudness,
                "inserts": inserts,
                "unsaved": unsaved,
                "input": input,
                "recording": recording,
                "send": send,
                "render": (self.render == Render::Running).then(|| round(self.watch.progress() as f32)),
            }
        })
    }

    /// `send.set`: keeps what it asks for; the gains go at once, a bridge
    /// waits for [`Server::take_send_job`].
    fn send_set(&mut self, p: &Map<String, Value>) -> Result<(), (i64, String)> {
        let invalid = |why: &str| (-32602, why.to_string());
        let flag = |p: &Map<String, Value>, name: &str| match p.get(name) {
            None | Some(Value::Null) => Ok(false),
            Some(v) => v
                .as_bool()
                .ok_or_else(|| invalid(&format!("{name} must be true or false"))),
        };
        let want = match p.get("plugin") {
            Some(Value::Null) => None,
            Some(Value::Object(o)) => {
                let text = |name: &str| match o.get(name) {
                    None | Some(Value::Null) => Ok(None),
                    Some(Value::String(s)) => Ok(Some(s.clone())),
                    Some(_) => Err(invalid(&format!("plugin.{name} is a string"))),
                };
                Some(BridgeWant {
                    path: text("path")?
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| invalid("plugin.path is required"))?
                        .into(),
                    plugin: text("plugin")?,
                    crumb: match o.get("crumb") {
                        None | Some(Value::Null) => 0,
                        Some(c) => c
                            .as_u64()
                            .and_then(|c| u32::try_from(c).ok())
                            .ok_or_else(|| invalid("crumb is a number"))?,
                    },
                })
            }
            _ => return Err(invalid("plugin is {path, plugin?, crumb?} or null")),
        };
        let mut inputs = Vec::new();
        let list = match p.get("inputs") {
            None | Some(Value::Null) => &[][..],
            Some(v) => v.as_array().ok_or_else(|| invalid("inputs is a list"))?,
        };
        if list.len() > MAX_INPUTS {
            return Err(invalid(&format!("at most {MAX_INPUTS} inputs")));
        }
        let input = |item: &Value| {
            let item = item
                .as_object()
                .ok_or_else(|| invalid("an input is {channel, gain?, pan?, mute?}"))?;
            let number = |name: &str| match item.get(name) {
                None | Some(Value::Null) => Ok(0.0),
                Some(v) => v
                    .as_f64()
                    .filter(|v| v.is_finite())
                    .ok_or_else(|| invalid(&format!("an input's {name} is a number"))),
            };
            let (gain, pan) = (number("gain")?, number("pan")?);
            if gain > MAX_CHANNEL_DB || !(-1.0..=1.0).contains(&pan) {
                return Err(invalid("an input's gain is at most 12 dB, its pan −1…1"));
            }
            Ok(InputWant {
                channel: item
                    .get("channel")
                    .and_then(Value::as_u64)
                    .filter(|c| (1..=MAX_INPUT_CHANNEL).contains(c))
                    .map(|c| c as u16)
                    .ok_or_else(|| invalid(&format!("channel must be 1…{MAX_INPUT_CHANNEL}")))?,
                gain: db_gain(gain),
                pan: pan as f32,
                mute: flag(item, "mute")?,
            })
        };
        for item in list {
            inputs.push(input(item)?);
        }
        let level = match p.get("gain") {
            None | Some(Value::Null) => 0.0,
            Some(v) => v
                .as_f64()
                .filter(|v| v.is_finite() && *v <= MAX_CHANNEL_DB)
                .ok_or_else(|| invalid("gain is at most 12 dB"))?,
        };
        let mix = SendMix {
            inputs,
            backing: flag(p, "backing")?,
            level: db_gain(level),
            talk: p
                .get("talk")
                .filter(|t| !t.is_null())
                .map(input)
                .transpose()?,
        };
        self.desk.set(want, mix);
        self.sync_send()
    }

    /// `send.talk`: opens or shuts the microphone.
    fn send_talk(&mut self, p: &Map<String, Value>) -> Result<Value, (i64, String)> {
        let on = p
            .get("on")
            .and_then(Value::as_bool)
            .ok_or_else(|| (-32602, "on must be true or false".to_string()))?;
        let was = self.desk.talking();
        self.desk.set_talk(on);
        if let Err(e) = self.sync_send() {
            // The audio thread did not hear of it.
            self.desk.set_talk(was);
            self.sync_cut();
            return Err(e);
        }
        Ok(json!({ "talk": self.desk.talking() }))
    }

    /// Tells the take, then the audio thread what the send bus is set to.
    fn sync_send(&mut self) -> Result<(), (i64, String)> {
        self.sync_cut();
        if self.commands.is_some() {
            self.send(Command::Send(self.desk.settings()))?;
        }
        Ok(())
    }

    /// The channel being talked into is silent in its take meanwhile.
    fn sync_cut(&mut self) {
        let talk = self.desk.talk_channel();
        let cut = talk.filter(|c| self.recorded.contains(c));
        if cut != self.cut {
            for (channel, on) in [(self.cut, false), (cut, true)] {
                if let Some(channel) = channel {
                    self.shared.cut_take(channel, on);
                }
            }
            self.cut = cut;
        }
    }

    /// The bridge to close and the one to load, when the one that runs is
    /// not the one wanted: the main loop waits until the old one is closed
    /// ([`Server::send_closed`]), then loads the new one and gives it to
    /// [`Server::send_ready`]. None when nothing is to do (or the audio
    /// thread is busy: again after the next line).
    pub fn take_send_job(&mut self) -> Option<SendJob> {
        if !self.desk.waits() {
            return None;
        }
        if self.desk.running.is_some() {
            self.send(Command::Bridge(None)).ok()?;
        }
        self.serial += 1;
        let rate = self.commands.is_some().then_some(self.info.sample_rate);
        Some(self.desk.job(rate, self.serial))
    }

    pub fn send_closed(&mut self) {
        self.desk.closed();
    }

    /// The bridge of a [`SendJob`] is loaded, or failed.
    pub fn send_ready(&mut self, serial: u64, loaded: Result<Loaded, String>) {
        let put = loaded.and_then(|l| {
            self.shared
                .send_link
                .store(crate::send::LINK_CHECKING, Ordering::Relaxed);
            // A new renderer has not heard of these.
            self.send(Command::Send(self.desk.settings()))
                .and_then(|()| {
                    self.send(Command::Bridge(Some(Bridge {
                        serial,
                        effect: l.effect,
                    })))
                })
                .map_err(|(_, why)| why)?;
            Ok(l.latency)
        });
        match put {
            Ok(latency) => {
                self.desk.running = Some(serial);
                self.desk.latency = latency;
            }
            Err(why) => self.desk.failed = Some(why),
        }
    }

    /// `{bridge, error, latency}`; none without a bridge wanted.
    fn send_state(&self) -> Option<Value> {
        let link = self.shared.send_link.load(Ordering::Relaxed);
        let state = self.desk.state(link)?;
        Some(json!({
            "bridge": state,
            "talk": self.desk.talking(),
            "error": self.desk.failed,
            "latency": self.desk.running.map(|_| self.desk.latency),
        }))
    }

    /// `send.set`'s answer.
    pub fn send_answer(&self, id: &Value) -> Value {
        result(id, self.send_state().unwrap_or(json!({ "bridge": null })))
    }

    /// The live input the audio thread should have now.
    pub fn live_want(&self) -> Option<LiveWant> {
        self.commands.as_ref()?;
        self.desk.live(self.info.sample_rate, self.output)
    }

    /// The audio thread has a live input.
    pub fn has_live(&self) -> bool {
        self.live
    }

    /// Gives the audio thread its live input (none = takes it away); false
    /// when it is busy.
    pub fn set_live(&mut self, reader: Option<crate::live::LiveReader>) -> bool {
        let on = reader.is_some();
        let sent = self.send(Command::Live(reader.map(Box::new))).is_ok();
        if sent {
            self.live = on;
        }
        sent
    }

    /// `record.start`'s checks: the takes, and the tick they start at (the
    /// transport's place now).
    fn record_start(
        &mut self,
        p: &Map<String, Value>,
    ) -> Result<(Vec<TakeFile>, u64), (i64, String)> {
        let midi = p.get("midi").and_then(Value::as_bool) == Some(true);
        let none = |takes: &Value| takes.as_array().is_some_and(Vec::is_empty);
        let takes = if midi && p.get("takes").is_none_or(none) {
            Vec::new()
        } else {
            wanted_takes(p).map_err(|why| (-32602, why))?
        };
        if self.commands.is_none() {
            let why = self.info.error.clone().unwrap_or_default();
            return Err((-32001, format!("no audio output: {why}")));
        }
        if self.moving() {
            return Err((-32005, "playing: stop first".to_string()));
        }
        let rate = f64::from(self.info.sample_rate);
        let tick_frames = rate * 60.0 / (self.tempos[self.now].0 * f64::from(TICKS_PER_QUARTER));
        let frame = self.shared.place().1 as f64;
        let tick = (frame / tick_frames).round() as u64;
        self.lap = None;
        if p.get("loop").and_then(Value::as_bool) == Some(true) {
            let invalid = |why: &str| (-32602, why.to_string());
            if !takes.is_empty() {
                return Err(invalid("only MIDI is recorded in a loop"));
            }
            let (from, to) = self.loop_bars.ok_or_else(|| invalid("no loop is set"))?;
            let bar = u64::from(self.tempos[self.now].1) * u64::from(TICKS_PER_QUARTER);
            let tick = u64::from(from - 1) * bar;
            let frame = (tick as f64 * tick_frames).round() as u64;
            self.send(Command::Seek(frame))?;
            self.lap = Some(u64::from(to - from) * bar);
            return Ok((takes, tick));
        }
        Ok((takes, tick))
    }

    /// The input is open and its `channels` are being written (none: only
    /// MIDI): arm the transport (one bar of count-in once the input flows).
    pub fn begin_recording(&mut self, tick: u64, channels: Vec<u16>) -> Result<(), (i64, String)> {
        // What another recording left.
        self.take_stamps();
        self.send(Command::Arm {
            count_in_beats: self.tempos[self.now].1,
            looped: self.lap.is_some(),
        })?;
        // The audio thread dropped it too.
        self.next = None;
        self.recording = Some(tick);
        self.clock = Some(TakeClock {
            rate: f64::from(self.info.sample_rate),
            bpm: self.tempos[self.now].0,
            stamps: Vec::new(),
        });
        self.recorded = channels;
        self.sync_cut();
        self.recording_ended = None;
        self.monitoring = false;
        Ok(())
    }

    /// Stops the transport and ends the recording; `times` = when things
    /// were played on MIDI, on [`Shared::now_ns`]'s clock.
    pub fn end_recording(&mut self, times: &[u64]) -> Option<Stopped> {
        let midi = self.heard_at(times);
        let _ = self.send(Command::Disarm);
        let limited = self.recording_ended.take() == Some(Ended::Limit);
        // A cut stays on for the take's last frames.
        (self.recorded, self.cut) = (Vec::new(), None);
        (self.clock, self.lap) = (None, None);
        let offset_ms = self.recording_offset.take();
        self.recording.take().map(|tick| Stopped {
            tick,
            offset_ms,
            midi,
            limited,
        })
    }

    /// `record.stop`'s `midi`: until now, or until the transport stopped by
    /// itself. None while nothing was heard of the song yet.
    fn heard_at(&mut self, times: &[u64]) -> Option<Value> {
        self.take_stamps();
        let clock = self.clock.as_ref()?;
        let buffer = f64::from(self.shared.last_frames.load(Ordering::Relaxed)) / clock.rate;
        let ended = clock.stamps.last()?.ns + (buffer * 1e9) as u64;
        let len = clock.ticks(&[ended.min(self.shared.now_ns())])?[0];
        if len <= 0 {
            return None;
        }
        let mut told = json!({ "len": len, "ticks": clock.ticks(times)? });
        if let Some(lap) = self.lap {
            told["lap"] = json!(lap);
        }
        Some(told)
    }

    /// Keeps the audio thread's stamps while recording.
    fn take_stamps(&mut self) {
        if let Some(c) = self.commands.as_mut() {
            let stamps = c.take_stamps();
            match &mut self.clock {
                Some(clock) => clock.stamps.extend(stamps),
                None => stamps.for_each(drop),
            }
        }
    }

    /// Only MIDI is recorded, and for as long as a recording may be (a
    /// take's writer sees to it otherwise).
    pub fn over_limit(&self) -> bool {
        self.recorded.is_empty()
            && self.recording_ended.is_none()
            && self
                .clock
                .as_ref()
                .is_some_and(|c| c.frames() as f64 >= crate::record::MAX_SECONDS as f64 * c.rate)
    }

    /// The input is open: play the loopback clicks (every half second)
    /// once it flows.
    pub fn begin_measuring(&mut self) -> Result<(), (i64, String)> {
        let every_frames = u64::from(self.info.sample_rate) / 2;
        self.send(Command::Probe { every_frames })?;
        self.measuring = true;
        self.monitoring = false;
        Ok(())
    }

    /// The measurement ended (done, timed out or failed).
    pub fn end_measuring(&mut self) {
        let _ = self.send(Command::ProbeStop);
        self.measuring = false;
    }

    /// What waits for the input to open now.
    pub fn set_waiting(&mut self, waiting: Option<Waiting>) {
        self.input_waits = waiting;
    }

    pub fn measuring(&self) -> bool {
        self.measuring
    }

    /// The input is open (or closed) for its level.
    pub fn set_monitoring(&mut self, on: bool) {
        self.monitoring = on;
    }

    /// The recording ended by itself: the transport stops (the takes wait
    /// for `record.stop`); the `engine.recording` notification to send. None
    /// when it has not begun, was stopped meanwhile or has said so already.
    pub fn recording_ended(&mut self, end: Ended) -> Option<Value> {
        if self.recording.is_none() || self.recording_ended.is_some() {
            return None;
        }
        let _ = self.send(Command::Disarm);
        self.recording_ended = Some(end);
        let state = match end {
            Ended::Limit => "limit",
            Ended::Failed => "failed",
        };
        Some(json!({
            "jsonrpc": "2.0", "method": "engine.recording", "params": { "state": state }
        }))
    }

    /// The `engine.device` notification: the output changed by itself.
    pub fn device_notice(&self) -> Value {
        json!({ "jsonrpc": "2.0", "method": "engine.device", "params": self.hello() })
    }
}

/// What `clip.set` says of one end of a clip; None when it does not read.
fn edge_of(v: &Value) -> Option<Edge> {
    match v {
        Value::Null => Some(Edge::Plain),
        Value::String(s) if s == "join" => Some(Edge::Join),
        Value::Object(o) => {
            let frames = o.get("fade")?.as_u64().filter(|n| *n <= 1 << 40)?;
            let curve = match o.get("curve").map(Value::as_str) {
                None | Some(Some("line")) => Curve::Line,
                Some(Some("fast")) => Curve::Fast,
                Some(Some("slow")) => Curve::Slow,
                Some(_) => return None,
            };
            Some(Edge::Fade { frames, curve })
        }
        _ => None,
    }
}

/// Under this a clip counts as silent: below what 16 bits hold.
const SILENT_DB: f64 = -96.0;

/// `clip.level`'s answer.
pub fn level_answer(id: &Value, level: Result<f32, String>) -> Value {
    match level {
        Ok(top) => {
            let db = 20.0 * f64::from(top).log10();
            let peak = (db > SILENT_DB).then(|| (db * 100.0).round() / 100.0);
            result(id, json!({ "peak": peak }))
        }
        Err(why) => error(id, -32004, why),
    }
}

impl Server {
    /// `clip.set`: `Ok(Err(load))` = read it first, `Ok(Ok(answer))` =
    /// moved only.
    fn set_clip(&mut self, p: &Map<String, Value>) -> Result<Result<Value, Load>, (i64, String)> {
        let invalid = |why: &str| (-32602, why.to_string());
        let project = self.project(p)?;
        let id = p
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 100)
            .ok_or_else(|| invalid("id is required (at most 100 bytes)"))?;
        let path = p
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| invalid("path is required"))?;
        let frames = |key: &str| {
            p.get(key)
                .and_then(Value::as_u64)
                .filter(|n| *n <= 1 << 40)
                .ok_or_else(|| invalid(&format!("{key} is a frame count")))
        };
        let (start, len) = (frames("in")?, frames("len")?);
        if len == 0 {
            return Err(invalid("len must be 1 or more"));
        }
        let reverse = match p.get("reverse") {
            None | Some(Value::Null) => false,
            Some(v) => v
                .as_bool()
                .ok_or_else(|| invalid("reverse is true or false"))?,
        };
        let range = Range {
            path,
            start,
            len,
            reverse,
        };
        let tick = p
            .get("tick")
            .and_then(Value::as_u64)
            .filter(|t| *t <= 1 << 40)
            .ok_or_else(|| invalid("tick is a tick count"))?;
        let slot = self.clip_slot(project, id);
        let mut place = slot
            .and_then(|s| self.clips[project][s].as_ref())
            .map_or_else(ClipPlace::default, |c| c.place);
        place.tick = tick;
        if let Some(db) = p.get("gain") {
            let db = db.as_f64().ok_or_else(|| invalid("gain is in dB"))?;
            place.gain = 10f64.powf(db.clamp(-60.0, 24.0) / 20.0) as f32;
        }
        if let Some(m) = p.get("mute") {
            place.mute = m
                .as_bool()
                .ok_or_else(|| invalid("mute is true or false"))?;
        }
        for (key, edge) in [("start", &mut place.start), ("end", &mut place.end)] {
            if let Some(v) = p.get(key) {
                *edge = edge_of(v).ok_or_else(|| {
                    invalid(&format!("{key} is {{fade, curve?}}, \"join\" or null"))
                })?;
            }
        }
        // Like gain and mute, a track not given stays; null takes it off.
        let track = match p.get("track") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(t) => Some(Some(
                t.as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 100)
                    .ok_or_else(|| invalid("track is an id (at most 100 bytes)"))?
                    .to_string(),
            )),
        };
        if self.commands.is_none() {
            let why = self.info.error.clone().unwrap_or_default();
            return Err((-32001, format!("no audio output: {why}")));
        }
        match &track {
            Some(Some(track)) => place.channel = Some(self.take_track(project, track)? as u8),
            Some(None) => place.channel = None,
            None => {}
        }
        if let Some(slot) = slot {
            let c = self.clips[project][slot].as_ref().expect("found");
            if c.range == range {
                // While it is being read the old range sounds, where it was:
                // the place goes with the new samples.
                if !c.reading {
                    // A track taken for it is given back if this fails.
                    self.send(Command::ClipPlace {
                        project,
                        clip: slot,
                        place,
                    })
                    .inspect_err(|_| self.free_tracks(project))?;
                }
                self.clips[project][slot].as_mut().expect("found").place = place;
                self.free_tracks(project);
                return Ok(Ok(json!({ "slot": slot })));
            }
        }
        let slot = match slot {
            Some(slot) => slot,
            None => match self.clips[project].iter().position(Option::is_none) {
                Some(slot) => slot,
                None => {
                    self.free_tracks(project);
                    return Err(invalid("too many clips"));
                }
            },
        };
        self.serial += 1;
        // Until the new samples come, the old ones (if any) keep playing at
        // their old place.
        let held = self.clips[project][slot]
            .as_ref()
            .and_then(|c| c.held.clone());
        self.clips[project][slot] = Some(StoredClip {
            id: id.to_string(),
            range: range.clone(),
            place,
            serial: self.serial,
            held,
            reading: true,
        });
        self.free_tracks(project);
        Ok(Err(Load {
            id: None,
            project,
            clip: slot,
            serial: self.serial,
            range,
            rate: self.info.sample_rate,
        }))
    }
}

impl Server {
    /// -32001 without an output (checked before anything changes).
    fn has_output(&self) -> Result<(), (i64, String)> {
        if self.commands.is_none() {
            let why = self.info.error.clone().unwrap_or_default();
            return Err((-32001, format!("no audio output: {why}")));
        }
        Ok(())
    }

    fn return_slot(&self, project: usize, id: &str) -> Option<usize> {
        self.returns[project]
            .iter()
            .position(|r| r.as_deref() == Some(id))
    }

    fn track_slot(&self, project: usize, id: &str) -> Option<usize> {
        self.tracks[project]
            .iter()
            .position(|t| t.as_deref() == Some(id))
    }

    /// The slot of track `id`, taking a free one the first time.
    fn take_track(&mut self, project: usize, id: &str) -> Result<usize, (i64, String)> {
        if let Some(t) = self.track_slot(project, id) {
            return Ok(t);
        }
        let tracks = &mut self.tracks[project];
        let t = tracks
            .iter()
            .position(Option::is_none)
            .ok_or_else(|| (-32602, "too many tracks".to_string()))?;
        tracks[t] = Some(id.to_string());
        Ok(t)
    }

    /// The slot of return `id`, taking a free one the first time.
    fn take_return(&mut self, project: usize, id: &str) -> Result<usize, (i64, String)> {
        if let Some(r) = self.return_slot(project, id) {
            return Ok(r);
        }
        let r = self.returns[project]
            .iter()
            .position(Option::is_none)
            .ok_or_else(|| (-32602, "too many returns".to_string()))?;
        self.returns[project][r] = Some(id.to_string());
        Ok(r)
    }

    /// Frees the return slots no channel.set and no insert.set names.
    fn free_returns(&mut self, project: usize) {
        for r in 0..RETURN_CHANNELS {
            let Some(id) = self.returns[project][r].clone() else {
                continue;
            };
            let key = (ChannelKind::Return, id);
            if !self.channel_wants[project].contains_key(&key)
                && !self.insert_wants[project].contains_key(&key)
            {
                self.returns[project][r] = None;
            }
        }
    }

    /// Frees the track slots no channel.set, insert.set, midi.set or clip
    /// names (a track without a channel.set has the default channel, so nothing changes
    /// in the audio thread; `channel.remove` syncs after this).
    fn free_tracks(&mut self, project: usize) {
        for t in 0..TRACK_CHANNELS {
            let Some(id) = self.tracks[project][t].clone() else {
                continue;
            };
            let key = (ChannelKind::Track, id);
            let wanted = self.channel_wants[project].contains_key(&key)
                || self.insert_wants[project].contains_key(&key);
            let used = self.clips[project]
                .iter()
                .flatten()
                .any(|c| c.place.channel == Some(t as u8))
                || self.midi[project][t].is_some();
            if !wanted && !used {
                self.tracks[project][t] = None;
            }
        }
    }

    /// What channel `channel` of `project` should be: the want of what is
    /// on that slot, its sends found by return id.
    fn channel_settings(&self, project: usize, channel: usize) -> ChannelSettings {
        let (kind, id) = if channel < PART_CHANNELS {
            let id = self.parts[project][channel].as_ref().map(|p| p.id.clone());
            (ChannelKind::Part, id)
        } else if channel < FIRST_RETURN {
            (
                ChannelKind::Track,
                self.tracks[project][channel - FIRST_TRACK].clone(),
            )
        } else {
            (
                ChannelKind::Return,
                self.returns[project][channel - FIRST_RETURN].clone(),
            )
        };
        let Some(want) = id.and_then(|id| self.channel_wants[project].get(&(kind, id))) else {
            return ChannelSettings::default();
        };
        let mut sends = [0.0; RETURN_CHANNELS];
        if kind != ChannelKind::Return {
            for (ret, gain) in &want.sends {
                if let Some(r) = self.return_slot(project, ret) {
                    sends[r] = *gain;
                }
            }
        }
        ChannelSettings {
            gain: want.gain,
            pan: want.pan,
            mute: want.mute,
            sends,
        }
    }

    /// Sends the channels of `project` that changed.
    fn sync_channels(&mut self, project: usize) -> Result<(), (i64, String)> {
        for channel in 0..MAX_CHANNELS {
            let settings = self.channel_settings(project, channel);
            if settings != self.channels_sent[project][channel] {
                self.send(Command::Channel {
                    project,
                    channel,
                    settings,
                })?;
                self.channels_sent[project][channel] = settings;
            }
        }
        Ok(())
    }

    /// `midi.set`.
    fn set_midi(&mut self, p: &Map<String, Value>) -> Result<Value, (i64, String)> {
        let invalid = |why: &str| (-32602, why.to_string());
        let project = self.project(p)?;
        let id = p
            .get("track")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 100)
            .ok_or_else(|| invalid("track is required (at most 100 bytes)"))?;
        let data = match (p.get("instrument"), p.get("notes")) {
            (None, None) => None,
            (instrument, notes) => Some(PartData {
                instrument: instrument
                    .and_then(Value::as_str)
                    .and_then(Instrument::parse)
                    .ok_or_else(|| invalid("instrument is drums, bass, chords or lead"))?,
                notes: read_notes(notes).map_err(|why| invalid(&why))?,
            }),
        };
        let before = self
            .track_slot(project, id)
            .and_then(|t| self.midi[project][t].as_ref());
        if data.is_none() && before.is_none() {
            return Err(invalid("instrument and notes are required at first"));
        }
        let mut mix = PartMix {
            mute: before.is_some_and(|n| n.mute),
            ..PartMix::default()
        };
        if let Some(m) = p.get("mute") {
            mix.mute = m
                .as_bool()
                .ok_or_else(|| invalid("mute is true or false"))?;
        }
        let keep = p.get("keep").and_then(Value::as_bool) == Some(true);
        self.has_output()?;
        let slot = self.take_track(project, id)?;
        // One that did not get its notes keeps no slot.
        self.send_midi(project, slot, mix, data, keep)
            .inspect_err(|_| self.free_tracks(project))?;
        self.sync_channels(project)?;
        self.sync_chains(project)?;
        Ok(json!({ "slot": slot }))
    }

    /// A MIDI track's mix and notes (none = the ones it has), each kept as
    /// soon as the audio thread gets it.
    fn send_midi(
        &mut self,
        project: usize,
        slot: usize,
        mix: PartMix,
        data: Option<PartData>,
        keep: bool,
    ) -> Result<(), (i64, String)> {
        let part = FIRST_TRACK + slot;
        // The mute first: a muted track's new notes never sound.
        let mut parts = [None; SOURCES];
        parts[part] = Some(mix);
        self.send(Command::Mix { project, parts })?;
        if let Some(notes) = &mut self.midi[project][slot] {
            notes.mute = mix.mute;
        }
        if let Some(data) = data {
            let sent = Box::new(data.clone());
            self.send(if keep {
                Command::PartNotes {
                    project,
                    part,
                    data: sent,
                }
            } else {
                Command::Part {
                    project,
                    part,
                    data: Some(sent),
                }
            })?;
            let mute = mix.mute;
            self.midi[project][slot] = Some(StoredNotes { data, mute });
        }
        Ok(())
    }

    /// `channel.set`.
    fn set_channel(&mut self, p: &Map<String, Value>) -> Result<Value, (i64, String)> {
        let invalid = |why: &str| (-32602, why.to_string());
        let project = self.project(p)?;
        let (kind, id) = channel_name(p)?;
        let key = (kind, id.to_string());
        let mut want = self.channel_wants[project]
            .get(&key)
            .cloned()
            .unwrap_or_default();
        if let Some(g) = p.get("gain") {
            let db = g
                .as_f64()
                .filter(|g| *g <= MAX_CHANNEL_DB)
                .ok_or_else(|| invalid("gain is in dB, at most +12"))?;
            want.gain = db_gain(db);
        }
        if let Some(pan) = p.get("pan") {
            want.pan = pan
                .as_f64()
                .filter(|p| (-1.0..=1.0).contains(p))
                .ok_or_else(|| invalid("pan must be -1 to 1"))? as f32;
        }
        if let Some(m) = p.get("mute") {
            want.mute = m
                .as_bool()
                .ok_or_else(|| invalid("mute is true or false"))?;
        }
        if let Some(sends) = p.get("sends") {
            let sends = sends
                .as_object()
                .ok_or_else(|| invalid("sends is {<return id>: dB}"))?;
            want.sends = sends
                .iter()
                .map(|(ret, db)| {
                    let db = db
                        .as_f64()
                        .filter(|g| *g <= MAX_CHANNEL_DB)
                        .ok_or_else(|| invalid("each send is in dB, at most +12"))?;
                    Ok((ret.clone(), db_gain(db)))
                })
                .collect::<Result<_, (i64, String)>>()?;
        }
        self.has_output()?;
        let slot = match kind {
            ChannelKind::Part => self.part_slot(project, id),
            ChannelKind::Track => Some(self.take_track(project, id)?),
            ChannelKind::Return => Some(self.take_return(project, id)?),
            ChannelKind::Master => None,
        };
        self.channel_wants[project].insert(key, want);
        self.sync_channels(project)?;
        self.sync_chains(project)?;
        Ok(json!({ "slot": slot }))
    }
}

/// Inserts (D7-3).
impl Server {
    fn chain_at(project: usize, chain: usize) -> usize {
        project * (MAX_CHANNELS + 1) + chain
    }

    /// What is on chain `chain` of `project` now.
    fn target_of(&self, project: usize, chain: usize) -> Option<(ChannelKind, String)> {
        if chain == BUS_CHAIN {
            Some((ChannelKind::Master, String::new()))
        } else if chain < PART_CHANNELS {
            let part = self.parts[project][chain].as_ref()?;
            Some((ChannelKind::Part, part.id.clone()))
        } else if chain < FIRST_RETURN {
            let id = self.tracks[project][chain - FIRST_TRACK].clone()?;
            Some((ChannelKind::Track, id))
        } else {
            let id = self.returns[project][chain - FIRST_RETURN].clone()?;
            Some((ChannelKind::Return, id))
        }
    }

    /// The chain of `kind` `id` (none while it has no slot).
    fn chain_of(&self, project: usize, kind: ChannelKind, id: &str) -> Option<usize> {
        match kind {
            ChannelKind::Master => Some(BUS_CHAIN),
            ChannelKind::Part => self.part_slot(project, id),
            ChannelKind::Track => self.track_slot(project, id).map(|t| FIRST_TRACK + t),
            ChannelKind::Return => self.return_slot(project, id).map(|r| FIRST_RETURN + r),
        }
    }

    /// Brings every chain of `project` in line with what is wanted on it.
    fn sync_chains(&mut self, project: usize) -> Result<(), (i64, String)> {
        if self.commands.is_none() {
            return Ok(());
        }
        for chain in 0..=MAX_CHANNELS {
            self.plan_chain(project, chain, false)?;
        }
        Ok(())
    }

    /// Plans chain `chain` of `project` from what is wanted on it: a
    /// running instance of the same plugin stays (also with another state
    /// file: the state given is only for a new instance), others are
    /// loaded ([`ChainJob`]); a chain that loads nothing is sent at once.
    /// `reload` (a new output) loads every one again, from the state of
    /// the instance it replaces.
    fn plan_chain(
        &mut self,
        project: usize,
        chain: usize,
        reload: bool,
    ) -> Result<(), (i64, String)> {
        let wanted = self
            .target_of(project, chain)
            .and_then(|key| self.insert_wants[project].get(&key))
            .cloned()
            .unwrap_or_default();
        let at = Self::chain_at(project, chain);
        let sent = self.chains_sent[at].clone();
        self.jobs
            .retain(|j| !(j.project == project && j.chain == chain));
        let unchanged =
            sent.len() == wanted.len() && sent.iter().zip(&wanted).all(|(s, w)| s.want == *w);
        if unchanged && !(reload && !sent.is_empty()) {
            return Ok(());
        }
        let mut used = vec![false; sent.len()];
        let mut plan = Vec::new();
        let mut loads = Vec::new();
        for want in wanted {
            // A failed one is not loaded again until its line changes.
            let failed = (0..sent.len())
                .find(|&i| !used[i] && sent[i].failed.is_some() && sent[i].want == want);
            if let (Some(i), false) = (failed, reload) {
                used[i] = true;
                plan.push(sent[i].clone());
                continue;
            }
            let old = (0..sent.len())
                .find(|&i| !used[i] && sent[i].failed.is_none() && sent[i].want.same_plugin(&want));
            if let Some(i) = old {
                used[i] = true;
            }
            match old {
                Some(i) if !reload => plan.push(InsertSent {
                    want,
                    serial: sent[i].serial,
                    failed: None,
                    stopped: sent[i].stopped,
                    state_error: sent[i].state_error.clone(),
                    latency: sent[i].latency,
                }),
                _ => {
                    self.serial += 1;
                    let state = match (old, &want.state) {
                        (Some(i), _) => StateFrom::Instance(sent[i].serial),
                        (None, Some(file)) => StateFrom::File(file.clone()),
                        (None, None) => StateFrom::Nothing,
                    };
                    loads.push(PluginLoad {
                        serial: self.serial,
                        crumb: want.crumb,
                        path: want.path.clone(),
                        plugin: want.plugin.clone(),
                        state,
                        // It starts while another song plays: no first
                        // block may be slow (#240).
                        warm_up: self.waiting == Some(project),
                    });
                    plan.push(InsertSent {
                        want,
                        serial: self.serial,
                        failed: None,
                        stopped: false,
                        state_error: None,
                        latency: 0,
                    });
                }
            }
        }
        if loads.is_empty() {
            self.put_chain(project, chain, plan, Vec::new())
        } else {
            self.jobs.push(ChainJob {
                project,
                chain,
                rate: self.info.sample_rate,
                plan,
                loads,
            });
            Ok(())
        }
    }

    /// Sends a planned chain with the plugins loaded for it.
    fn put_chain(
        &mut self,
        project: usize,
        chain: usize,
        mut plan: Vec<InsertSent>,
        mut loaded: Vec<(u64, Result<Loaded, String>)>,
    ) -> Result<(), (i64, String)> {
        let mut slots: [Option<ChainSlot>; MAX_INSERTS] = std::array::from_fn(|_| None);
        let mut n = 0;
        for item in &mut plan {
            if item.failed.is_some() {
                continue;
            }
            let effect = match loaded.iter().position(|(serial, _)| *serial == item.serial) {
                None => None,
                Some(i) => match loaded.swap_remove(i).1 {
                    Ok(l) => {
                        item.state_error = l.state_error;
                        item.latency = u64::from(l.latency);
                        Some(l.effect)
                    }
                    Err(why) => {
                        item.failed = Some(why);
                        continue;
                    }
                },
            };
            slots[n] = Some(ChainSlot {
                serial: item.serial,
                bypass: item.want.bypass,
                effect,
            });
            n += 1;
        }
        self.send(Command::Chain {
            project,
            chain,
            slots,
        })?;
        // A kept insert may have stopped since it was planned (the meters
        // run meanwhile, and `send` empties the trash).
        let at = Self::chain_at(project, chain);
        for item in &mut plan {
            if self.chains_sent[at]
                .iter()
                .any(|s| s.serial == item.serial && s.stopped)
            {
                item.stopped = true;
            }
        }
        self.chains_sent[at] = plan;
        Ok(())
    }

    /// The chains waiting for their plugins: load each [`PluginLoad`] on
    /// the main thread (holding no lock), then [`Server::chain_ready`].
    /// Call after every line and every [`Server::attach`].
    pub fn take_jobs(&mut self) -> Vec<ChainJob> {
        std::mem::take(&mut self.jobs)
    }

    /// A job's plugins are loaded (or failed, with why): its chain goes to
    /// the audio thread.
    pub fn chain_ready(&mut self, job: ChainJob, loaded: Vec<(u64, Result<Loaded, String>)>) {
        if self.slots[job.project].is_none() {
            return;
        }
        if let Err((_, why)) = self.put_chain(job.project, job.chain, job.plan, loaded) {
            eprintln!("ice-engine: inserts not put in place: {why}");
        }
        self.sync_latency();
    }

    /// A plugin's latency changed (the host noticed it on the main thread).
    pub fn set_latencies(&mut self, changed: &[(u64, u32)]) {
        if changed.is_empty() {
            return;
        }
        for sent in self.chains_sent.iter_mut().flatten() {
            if let Some((_, latency)) = changed.iter().find(|(s, _)| *s == sent.serial) {
                sent.latency = u64::from(*latency);
            }
        }
        self.sync_latency();
    }

    /// How late the song sounds, in frames (D7-3c).
    pub fn latency(&self) -> u64 {
        self.latencies[self.now]
    }

    /// What each project's chains hold for the latency plan.
    fn latency_of(&self, project: usize) -> ProjectLatency {
        let mut out = ProjectLatency::default();
        for (chain, c) in out.chains.iter_mut().enumerate() {
            for s in &self.chains_sent[Self::chain_at(project, chain)] {
                if s.failed.is_some() {
                    continue;
                }
                c.full += s.latency;
                if !(s.want.bypass || s.stopped) {
                    c.active += s.latency;
                }
            }
        }
        for (i, part) in self.parts[project].iter().enumerate() {
            if part.is_some() {
                out.present |= 1 << i;
            }
        }
        for (t, track) in self.tracks[project].iter().enumerate() {
            if track.is_some() {
                out.present |= 1 << (FIRST_TRACK + t);
            }
        }
        for (r, ret) in self.returns[project].iter().enumerate() {
            if ret.is_some() {
                out.present |= 1 << (FIRST_RETURN + r);
            }
        }
        out
    }

    /// Sends the delay lines that changed, so every path is as late as the
    /// latest one ([`compensate::plan`]); none is longer than
    /// [`MAX_DELAY_SECONDS`].
    fn sync_latency(&mut self) {
        if self.commands.is_none() {
            // Nothing sounds: nothing is late (the next output gets them all).
            self.latencies = [0; DECKS];
            return;
        }
        if self.render != Render::NotYet {
            // What is left out at the file's front was counted when it
            // began: a plugin stopped meanwhile moves nothing.
            return;
        }
        self.follow();
        let projects = self.latencies_of_projects();
        let (wanted, latencies) = compensate::plan(&projects, &self.decks, self.delay_cap());
        self.latencies = latencies;
        // The next song starts so much earlier as it is later.
        if let Some(next) = self.next
            && next.lead != self.lead()
        {
            let lead = self.lead();
            let next = Next { lead, ..next };
            if self.send(Command::Next(Some(next))).is_ok() {
                self.next = Some(next);
            }
        }
        if wanted == self.delays_sent {
            return;
        }
        let places: std::collections::BTreeSet<DelayAt> = wanted
            .keys()
            .chain(self.delays_sent.keys())
            .copied()
            .collect();
        for at in places {
            let frames = wanted.get(&at).copied();
            if frames == self.delays_sent.get(&at).copied() {
                continue;
            }
            let delay = frames.map(|f| Delay::new(f as usize));
            if self.send(Command::Delay { at, delay }).is_err() {
                // Busy: the next sync tries again.
                return;
            }
            match frames {
                Some(f) => self.delays_sent.insert(at, f),
                None => self.delays_sent.remove(&at),
            };
        }
    }

    /// A serial whose instance must stay open (it runs, or a reload is to
    /// take its state).
    pub fn is_live(&self, serial: u64) -> bool {
        self.chains_sent
            .iter()
            .flatten()
            .any(|s| s.serial == serial && s.failed.is_none())
            || self.desk.running == Some(serial)
    }

    /// Lets go of the audio thread's ring (the engine ends: the output is
    /// gone), so the effects it holds are dropped.
    pub fn detach(&mut self) {
        self.commands = None;
    }

    /// Takes back what the audio thread is done with (the inserts it took
    /// out go, so their plugins can close), keeps its stamps and notes the
    /// inserts it stopped. The meters do it too; the main loop also, for when they
    /// are off.
    pub fn empty_trash(&mut self) {
        if let Some(c) = self.commands.as_mut() {
            let stopped = c.empty_trash();
            self.mark_stopped(&stopped);
        }
        self.take_stamps();
    }

    /// Every serial [`Server::is_live`] holds.
    pub fn live_serials(&self) -> std::collections::BTreeSet<u64> {
        self.chains_sent
            .iter()
            .flatten()
            .filter(|s| s.failed.is_none())
            .map(|s| s.serial)
            .chain(self.desk.running)
            .collect()
    }

    fn mark_stopped(&mut self, serials: &[u64]) {
        if serials.is_empty() {
            return;
        }
        for sent in self.chains_sent.iter_mut().flatten() {
            if serials.contains(&sent.serial) {
                sent.stopped = true;
            }
        }
        if self.desk.running.is_some_and(|s| serials.contains(&s)) {
            self.desk.stopped = true;
        }
    }

    /// What [`Host::unsaved`](crate::host::Host::unsaved) said, for the
    /// main loop to give after every idle.
    pub fn set_unsaved(&mut self, serials: std::collections::BTreeSet<u64>) {
        self.unsaved = serials;
    }

    /// The project's running inserts whose state is not saved, by channel:
    /// the meters' `unsaved` (`{"track:a1" | "master" | …: [insert, …]}`).
    fn unsaved_inserts(&self, project: usize) -> Map<String, Value> {
        let mut out = Map::new();
        if self.unsaved.is_empty() {
            return out;
        }
        for chain in 0..=MAX_CHANNELS {
            let ids: Vec<Value> = self.chains_sent[Self::chain_at(project, chain)]
                .iter()
                .filter(|s| s.failed.is_none() && self.unsaved.contains(&s.serial))
                .map(|s| json!(s.want.id))
                .collect();
            if ids.is_empty() {
                continue;
            }
            if let Some((kind, id)) = self.target_of(project, chain) {
                out.insert(channel_label(kind, &id), Value::Array(ids));
            }
        }
        out
    }

    /// The meters' `inserts` of `project`: `{"track:a1": {"fx1": "failed"
    /// | "stopped"}}` (only those).
    fn troubled_inserts(&self, project: usize) -> Map<String, Value> {
        let mut out = Map::new();
        for chain in 0..=MAX_CHANNELS {
            let sent = &self.chains_sent[Self::chain_at(project, chain)];
            let mut mine = Map::new();
            for s in sent {
                if s.failed.is_some() {
                    mine.insert(s.want.id.clone(), json!("failed"));
                } else if s.stopped {
                    mine.insert(s.want.id.clone(), json!("stopped"));
                }
            }
            if mine.is_empty() {
                continue;
            }
            if let Some((kind, id)) = self.target_of(project, chain) {
                out.insert(channel_label(kind, &id), Value::Object(mine));
            }
        }
        out
    }

    /// `insert.set`: keeps the channel's inserts and plans its chain.
    fn set_inserts(
        &mut self,
        p: &Map<String, Value>,
    ) -> Result<(ChannelKind, String), (i64, String)> {
        let invalid = |why: &str| (-32602, why.to_string());
        let project = self.project(p)?;
        let (kind, id) = insert_target(p)?;
        let list = p
            .get("inserts")
            .and_then(Value::as_array)
            .ok_or_else(|| invalid("inserts is [{id, path, plugin?, bypass?, state?}]"))?;
        if list.len() > MAX_INSERTS {
            return Err(invalid(&format!("at most {MAX_INSERTS} inserts")));
        }
        let mut wants: Vec<InsertWant> = Vec::new();
        for item in list {
            let item = item
                .as_object()
                .ok_or_else(|| invalid("each insert is {id, path, plugin?, bypass?, state?}"))?;
            let text = |key: &str| -> Result<Option<String>, (i64, String)> {
                match item.get(key) {
                    None | Some(Value::Null) => Ok(None),
                    Some(Value::String(s)) if !s.is_empty() && s.len() <= 4096 => {
                        Ok(Some(s.clone()))
                    }
                    _ => Err(invalid(&format!("{key} is a text or null"))),
                }
            };
            let insert = text("id")?
                .filter(|s| s.len() <= 100)
                .ok_or_else(|| invalid("each insert's id is required (at most 100 bytes)"))?;
            if wants.iter().any(|w| w.id == insert) {
                return Err(invalid(&format!("insert {insert} is there twice")));
            }
            let path = text("path")?.ok_or_else(|| invalid("each insert's path is required"))?;
            let bypass = match item.get("bypass") {
                None | Some(Value::Null) => false,
                Some(b) => b
                    .as_bool()
                    .ok_or_else(|| invalid("bypass is true or false"))?,
            };
            wants.push(InsertWant {
                id: insert,
                path: PathBuf::from(path),
                plugin: text("plugin")?,
                bypass,
                state: text("state")?.map(PathBuf::from),
                crumb: match item.get("crumb") {
                    None | Some(Value::Null) => 0,
                    Some(c) => c
                        .as_u64()
                        .and_then(|c| u32::try_from(c).ok())
                        .ok_or_else(|| invalid("crumb is a number"))?,
                },
            });
        }
        self.has_output()?;
        match kind {
            ChannelKind::Track if !wants.is_empty() => {
                self.take_track(project, &id)?;
            }
            ChannelKind::Return if !wants.is_empty() => {
                self.take_return(project, &id)?;
            }
            _ => {}
        }
        let key = (kind, id.clone());
        if wants.is_empty() {
            self.insert_wants[project].remove(&key);
        } else {
            self.insert_wants[project].insert(key, wants);
        }
        self.free_tracks(project);
        self.free_returns(project);
        // A return taken or given back changes where the sends go.
        self.sync_channels(project)?;
        self.sync_chains(project)?;
        Ok((kind, id))
    }

    /// `insert.set`'s answer once its plugins are loaded: each insert of
    /// the channel as it runs now (`running`, `bypassed`, `stopped` or
    /// `failed` with `error`; `stateError` when its state could not be
    /// given), or `waiting: true` for a part not set yet.
    pub fn insert_answer(&self, id: &Value, project: &str, kind: &str, name: &str) -> Value {
        let slot = self
            .slots
            .iter()
            .position(|s| s.as_deref() == Some(project));
        let kind = match kind {
            "master" => ChannelKind::Master,
            other => ChannelKind::parse(other).unwrap_or(ChannelKind::Part),
        };
        let Some(chain) = slot.and_then(|p| self.chain_of(p, kind, name).map(|c| (p, c))) else {
            // Waiting only while inserts are wanted there (a part not set).
            let wanted =
                slot.is_some_and(|p| self.insert_wants[p].contains_key(&(kind, name.to_string())));
            return result(id, json!({ "inserts": [], "waiting": wanted }));
        };
        let inserts: Vec<Value> = self.chains_sent[Self::chain_at(chain.0, chain.1)]
            .iter()
            .map(|s| {
                let state = if s.failed.is_some() {
                    "failed"
                } else if s.stopped {
                    "stopped"
                } else if s.want.bypass {
                    "bypassed"
                } else {
                    "running"
                };
                let mut v = json!({ "id": s.want.id, "state": state });
                if let Some(why) = &s.failed {
                    v["error"] = json!(why);
                }
                if let Some(why) = &s.state_error {
                    v["stateError"] = json!(why);
                }
                if s.latency > 0 {
                    v["latency"] = json!(s.latency);
                }
                v
            })
            .collect();
        result(id, json!({ "inserts": inserts }))
    }

    /// The running insert `insert` of the channel `p` names.
    fn running_insert(&self, p: &Map<String, Value>) -> Result<RunningInsert, (i64, String)> {
        let invalid = |why: &str| (-32602, why.to_string());
        let project = self.project(p)?;
        let (kind, id) = insert_target(p)?;
        let insert = p
            .get("insert")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("insert is required"))?;
        let serial = self
            .chain_of(project, kind, &id)
            .and_then(|chain| {
                self.chains_sent[Self::chain_at(project, chain)]
                    .iter()
                    .find(|s| s.want.id == insert && s.failed.is_none())
            })
            .map(|s| s.serial)
            .ok_or_else(|| invalid(&format!("no insert {insert} runs there")))?;
        Ok(RunningInsert {
            kind,
            id,
            insert: insert.to_string(),
            serial,
        })
    }

    /// `insert.state`: the running insert and the file to write.
    fn insert_state(&self, p: &Map<String, Value>) -> Result<(u64, PathBuf), (i64, String)> {
        let path = p
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| (-32602, "path is required".to_string()))?;
        let serial = self.running_insert(p)?.serial;
        if let Some(of) = p.get("of") {
            let running = (self.chains_sent.iter().flatten()).find(|s| s.serial == serial);
            let same = running.is_some_and(|s| {
                of.get("path")
                    .and_then(Value::as_str)
                    .map(PathBuf::from)
                    .as_ref()
                    == Some(&s.want.path)
                    && of.get("plugin").and_then(Value::as_str) == s.want.plugin.as_deref()
            });
            if !same {
                return Err((-32602, "another plugin runs there".into()));
            }
        }
        Ok((serial, path))
    }

    /// `insert.editor`: the serial of the running insert named, and the
    /// `who` of its `engine.editor` notification.
    fn editor(&self, p: &Map<String, Value>) -> Result<(u64, bool, String, Value), (i64, String)> {
        let invalid = |why: &str| (-32602, why.to_string());
        let RunningInsert {
            kind,
            id,
            insert,
            serial,
        } = self.running_insert(p)?;
        let insert = insert.as_str();
        let open = p
            .get("open")
            .and_then(Value::as_bool)
            .ok_or_else(|| invalid("open is true or false"))?;
        let title = match p.get("title") {
            None | Some(Value::Null) => insert.to_string(),
            Some(Value::String(t)) => t.chars().take(200).collect(),
            Some(_) => return Err(invalid("title is a text")),
        };
        let mut who = json!({
            "project": p["project"],
            "kind": kind.name(),
            "insert": insert,
        });
        if kind != ChannelKind::Master {
            who["id"] = json!(id);
        }
        Ok((serial, open, title, who))
    }
}

/// A running insert as `insert.editor` / `insert.state` name it.
struct RunningInsert {
    kind: ChannelKind,
    id: String,
    insert: String,
    serial: u64,
}

/// The `engine.editor` notification: the editor of the insert `who` names
/// closed (by its × or with its plugin).
pub fn editor_notice(who: &Value) -> Value {
    let mut params = who.clone();
    params["open"] = json!(false);
    json!({ "jsonrpc": "2.0", "method": "engine.editor", "params": params })
}

/// A channel as the meters' `inserts` name it.
fn channel_label(kind: ChannelKind, id: &str) -> String {
    match kind {
        ChannelKind::Master => "master".to_string(),
        _ => format!("{}:{id}", kind.name()),
    }
}

/// `insert.set` / `insert.editor`'s `kind` and `id` (none for `master`).
fn insert_target(p: &Map<String, Value>) -> Result<(ChannelKind, String), (i64, String)> {
    if p.get("kind").and_then(Value::as_str) == Some("master") {
        return Ok((ChannelKind::Master, String::new()));
    }
    let (kind, id) = channel_name(p).map_err(|_| {
        (
            -32602,
            "kind is part, track, return or master, with an id".to_string(),
        )
    })?;
    Ok((kind, id.to_string()))
}

/// `channel.set` / `channel.remove`'s `kind` and `id`.
fn channel_name(p: &Map<String, Value>) -> Result<(ChannelKind, &str), (i64, String)> {
    let kind = p
        .get("kind")
        .and_then(Value::as_str)
        .and_then(ChannelKind::parse)
        .ok_or_else(|| (-32602, "kind is part, track or return".to_string()))?;
    let id = p
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 100)
        .ok_or_else(|| (-32602, "id is required (at most 100 bytes)".to_string()))?;
    Ok((kind, id))
}

/// `record.start`'s `takes`: 1…[`MAX_INPUT_CHANNEL`] of them, each of one or
/// two channels, no channel and no path twice.
fn wanted_takes(p: &Map<String, Value>) -> Result<Vec<TakeFile>, String> {
    let list = p
        .get("takes")
        .and_then(Value::as_array)
        .filter(|l| (1..=MAX_INPUT_CHANNEL).contains(&(l.len() as u64)))
        .ok_or_else(|| format!("takes must be 1…{MAX_INPUT_CHANNEL} takes"))?;
    let mut takes: Vec<TakeFile> = Vec::with_capacity(list.len());
    for take in list {
        let path = take
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .ok_or("path is required")?;
        let channels: Vec<u16> = take
            .get("channels")
            .and_then(Value::as_array)
            .filter(|c| (1..=2).contains(&c.len()))
            .ok_or("channels must be one or two channels")?
            .iter()
            .map(|v| {
                v.as_u64()
                    .filter(|c| (1..=MAX_INPUT_CHANNEL).contains(c))
                    .map(|c| c as u16)
                    .ok_or_else(|| format!("a channel is 1…{MAX_INPUT_CHANNEL}"))
            })
            .collect::<Result<_, _>>()?;
        let used = |c: &u16| takes.iter().any(|t| t.channels.contains(c));
        if channels.iter().any(used) || channels.len() == 2 && channels[0] == channels[1] {
            return Err("a channel is recorded once".into());
        }
        if takes.iter().any(|t| t.path == path) {
            return Err("a path is written once".into());
        }
        takes.push(TakeFile { path, channels });
    }
    Ok(takes)
}

/// `record.stop`'s answer for a finished recording started at `tick`; one
/// stopped during the count-in is `{cancelled: true}` (the caller removes
/// its files).
pub fn take_answer(take: &crate::record::Take, tick: u64, offset_ms: Option<f64>) -> Value {
    // The loopback's offset: the sound came that much later.
    let shift = (offset_ms.unwrap_or(0.0) * f64::from(take.rate) / 1000.0).round() as i64;
    let start = take
        .start
        .map(|s| s.saturating_add_signed(shift))
        .filter(|&s| s < take.frames);
    let mut answer = match start {
        None => json!({ "cancelled": true }),
        Some(start) => {
            let takes: Vec<Value> = (take.files.iter())
                .map(|f| json!({ "path": f.path.to_string_lossy(), "channels": f.channels }))
                .collect();
            json!({
                "measured": offset_ms.is_some(),
                "rate": take.rate,
                "in": start,
                "len": take.frames - start,
                "tick": tick,
                "dropped": take.dropped,
                "limited": take.limited,
                "takes": takes,
            })
        }
    };
    if let Some(why) = &take.error {
        answer["error"] = why.as_str().into();
    }
    answer
}

/// The longest delay line (D7-3c): a plugin saying more is cut to this.
pub const MAX_DELAY_SECONDS: f64 = 2.0;

/// The start of `latency.measure`'s error message; the reason follows.
pub const MEASURE_FAILED: &str = "the latency could not be measured: ";

/// `latency.measure`'s answer: the verdict (None = the input never gave
/// anything) with the input that was measured (`{input, inputId}`).
pub fn measure_answer(
    id: &Value,
    verdict: Option<Result<crate::detect::Verdict, crate::detect::Fault>>,
    input: &Value,
) -> Value {
    match verdict {
        Some(Ok(v)) => result(
            id,
            json!({
                "offsetMs": (v.offset_ms * 10.0).round() / 10.0,
                "spreadMs": (v.spread_ms * 10.0).round() / 10.0,
                "found": v.found,
                "clicks": crate::detect::CLICKS,
                "input": input["input"],
                "inputId": input["inputId"],
            }),
        ),
        Some(Err(fault)) => measure_error(id, fault.key()),
        None => measure_error(id, "noInput"),
    }
}

fn measure_error(id: &Value, reason: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": -32006,
            "message": format!("{MEASURE_FAILED}{reason}"),
            "data": { "reason": reason },
        },
    })
}

/// `[[tick, ticks, key, velocity], …]` → notes sorted by tick.
fn read_notes(v: Option<&Value>) -> Result<Vec<Note>, String> {
    let list = v
        .and_then(Value::as_array)
        .ok_or("notes is [[tick, ticks, key, velocity], …]")?;
    if list.len() > MAX_NOTES {
        return Err(format!("at most {MAX_NOTES} notes"));
    }
    let mut notes = Vec::with_capacity(list.len());
    for (i, n) in list.iter().enumerate() {
        let bad = || format!("note {i} is [tick, ticks 1+, key 0-127, velocity 1-127]");
        let f = n.as_array().filter(|a| a.len() == 4).ok_or_else(bad)?;
        let int = |j: usize| f[j].as_u64().ok_or_else(bad);
        let (tick, ticks, key, velocity) = (int(0)?, int(1)?, int(2)?, int(3)?);
        if tick > (1 << 40)
            || !(1..=u64::from(u32::MAX)).contains(&ticks)
            || key > 127
            || !(1..=127).contains(&velocity)
        {
            return Err(bad());
        }
        notes.push(Note {
            tick,
            ticks: ticks as u32,
            key: key as u8,
            velocity: velocity as u8,
        });
    }
    notes.sort_by_key(|n| n.tick);
    Ok(notes)
}

/// `mute?` and `gain?` (0-2) into `mix`.
fn read_mix(p: &Map<String, Value>, mix: &mut PartMix) -> Result<(), String> {
    if let Some(m) = p.get("mute") {
        mix.mute = m.as_bool().ok_or("mute is true or false")?;
    }
    if let Some(g) = p.get("gain") {
        mix.gain = g
            .as_f64()
            .filter(|g| (0.0..=2.0).contains(g))
            .ok_or("gain must be 0-2")? as f32;
    }
    Ok(())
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
        let (tx, rx) = crate::mix::channel(256);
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
    fn the_bridge_is_sent_to_heard_and_replaced_only_after_it_closed() {
        let (mut s, mut r) = engine();
        let mut out = vec![0.0; 2 * 480];
        let set = |s: &mut Server, p: Value| {
            s.handle(
                &json!({ "jsonrpc": "2.0", "id": 1, "method": "send.set", "params": p })
                    .to_string(),
            )
        };
        let send = |s: &mut Server| s.meters(Instant::now())["params"]["send"].clone();
        assert!(send(&mut s).is_null());
        for bad in [
            json!({}),
            json!({ "plugin": {} }),
            json!({ "plugin": null, "inputs": [{ "channel": 0 }] }),
            json!({ "plugin": null, "inputs": [{ "channel": 1, "pan": 2 }] }),
            json!({ "plugin": null, "inputs": [{ "channel": 1, "gain": 13 }] }),
            json!({ "plugin": null, "backing": 1 }),
            json!({ "plugin": null, "gain": 13 }),
            json!({ "plugin": null, "talk": {} }),
            json!({ "plugin": null, "inputs": [{"channel": 1}, {"channel": 2}, {"channel": 3}] }),
        ] {
            assert!(
                matches!(set(&mut s, bad.clone()), Reply::Answer(v) if v["error"]["code"] == -32602),
                "{bad}"
            );
        }

        let on = |path: &str, backing: bool| {
            json!({ "plugin": { "path": path, "crumb": 7 }, "backing": backing,
                    "inputs": [{ "channel": 2, "gain": -6 }] })
        };
        assert!(matches!(set(&mut s, on("a", true)), Reply::Send(_)));
        assert_eq!(s.send_answer(&json!(1))["result"]["bridge"], "loading");
        assert_eq!(s.live_want(), None, "nothing to read it yet");
        let job = s.take_send_job().unwrap();
        let first = job.load.unwrap();
        assert_eq!((job.old, first.crumb, first.warm_up), (None, 7, true));
        let (loaded, dropped) = times(0.5);
        s.send_ready(first.serial, loaded);
        assert!(s.is_live(first.serial) && s.live_serials().contains(&first.serial));
        assert_eq!(send(&mut s)["bridge"], "checking");
        assert_eq!(s.live_want().unwrap().channels, [Some(2), None, None]);
        assert!(s.meters(Instant::now())["params"]["input"].is_object());
        assert!(s.take_send_job().is_none());

        // The song goes in (faded in over 2 s); half of it comes back, the
        // limiter's look-ahead later, and is heard with it. The click stays
        // here, and the song's meters see only the song.
        call(&mut s, "project.set", json!({ "id": "p", "tone": true }));
        call(&mut s, "transport.play", json!({}));
        for _ in 0..210 {
            r.render(&mut out);
        }
        s.meters(Instant::now());
        r.render(&mut out);
        let m = s.meters(Instant::now());
        let p = &m["params"];
        assert_eq!(p["send"]["bridge"], "running");
        assert_eq!(p["send"]["reduction"], 0.0);
        assert_eq!(p["send"]["peak"], p["projects"]["p"][0]);
        let (song, heard) = (
            p["projects"]["p"][0].as_f64().unwrap(),
            p["master"][0].as_f64().unwrap(),
        );
        // A 440 Hz sine and half of it 1.5 ms later.
        let late = 0.0015 * 440.0 * std::f64::consts::TAU;
        let both = (1.25 + late.cos()).sqrt();
        assert!((heard - song * both).abs() < 2e-3, "{heard} of {song}");
        call(&mut s, "transport.click", json!({ "on": true, "gain": 1 }));
        call(&mut s, "transport.seek", json!({ "seconds": 0 }));
        r.render(&mut out);
        let m = s.meters(Instant::now());
        assert!(m["params"]["master"][0].as_f64().unwrap() > 0.2);
        assert!(m["params"]["send"]["peak"].as_f64().unwrap() < 0.13);

        // No loopback measurement meanwhile.
        call(&mut s, "transport.stop", json!({}));
        r.render(&mut out);
        let refused = answer(
            &mut s,
            r#"{"jsonrpc":"2.0","id":1,"method":"latency.measure"}"#,
        );
        assert_eq!(refused["error"]["code"], -32005);

        // Only a gain: the bridge stays. Another plugin: the first one is
        // given back before the next is loaded.
        set(&mut s, on("a", false));
        assert!(s.take_send_job().is_none());
        set(&mut s, on("b", false));
        let job = s.take_send_job().unwrap();
        assert_eq!(job.old, Some(first.serial));
        assert!(!s.is_live(first.serial));
        // It fades out in 0.3 s.
        for _ in 0..=48_000 * 3 / 10 / (out.len() / 2) + 1 {
            r.render(&mut out);
        }
        s.empty_trash();
        assert!(dropped.load(Ordering::Relaxed));
        s.send_closed();
        s.send_ready(job.load.unwrap().serial, Err("no such file".into()));
        assert_eq!(send(&mut s)["bridge"], "failed");
        assert_eq!(send(&mut s)["error"], "no such file");
        set(&mut s, on("b", true));
        assert!(s.take_send_job().is_none(), "not tried again by itself");

        // A new output loads it again; NaN stops it.
        let (tx, rx) = crate::mix::channel(256);
        let mut r = Renderer::new(48_000, 2, rx, s.shared.clone());
        s.attach(Some(tx), info());
        let load = s.take_send_job().unwrap().load.unwrap();
        s.send_ready(load.serial, times(f32::NAN).0);
        r.render(&mut out);
        assert_eq!(send(&mut s)["bridge"], "stopped");
        assert!(matches!(
            set(&mut s, json!({ "plugin": null })),
            Reply::Send(_)
        ));
        let job = s.take_send_job().unwrap();
        assert_eq!((job.old, job.load), (Some(load.serial), None));
        assert!(send(&mut s).is_null());
        assert!(s.send_answer(&json!(1))["result"]["bridge"].is_null());
    }

    #[test]
    fn push_to_talk_opens_the_microphone_and_silences_a_take_of_it() {
        let (mut s, _r) = engine();
        let set = |s: &mut Server, p: Value| {
            let line = json!({ "jsonrpc": "2.0", "id": 1, "method": "send.set", "params": p });
            assert!(matches!(s.handle(&line.to_string()), Reply::Send(_)));
        };
        let talk = |s: &mut Server, on: bool| {
            call(s, "send.talk", json!({ "on": on }))["result"]["talk"].clone()
        };
        let cuts = |s: &Server| -> Vec<(u16, bool)> {
            s.shared
                .take_cuts()
                .into_iter()
                .map(|c| (c.channel, c.on))
                .collect()
        };
        assert_eq!(talk(&mut s, true), false, "no bridge");
        set(
            &mut s,
            json!({ "plugin": { "path": "a" }, "gain": -3, "talk": { "channel": 2, "gain": 6 } }),
        );
        assert_eq!(talk(&mut s, true), true);
        assert_eq!(s.meters(Instant::now())["params"]["send"]["talk"], true);
        assert!((s.desk.settings().level - 0.708).abs() < 1e-3);
        assert!(cuts(&s).is_empty(), "no take");
        // Another channel is recorded: nothing to cut.
        s.begin_recording(0, vec![1, 3, 4]).unwrap();
        assert!(cuts(&s).is_empty());
        s.end_recording(&[]);
        // One of these, already open: silent from the start.
        s.begin_recording(0, vec![1, 2]).unwrap();
        assert_eq!(cuts(&s), [(2, true)]);
        talk(&mut s, true);
        assert!(cuts(&s).is_empty(), "said once");
        talk(&mut s, false);
        talk(&mut s, true);
        assert_eq!(cuts(&s), [(2, false), (2, true)]);
        // Another recorded channel is talked into now.
        set(
            &mut s,
            json!({ "plugin": { "path": "a" }, "gain": -3, "talk": { "channel": 1 } }),
        );
        talk(&mut s, true);
        assert_eq!(cuts(&s).last(), Some(&(1, true)));
        // The bridge taken off shuts it.
        set(&mut s, json!({ "plugin": null }));
        assert_eq!(cuts(&s), [(1, false)]);
        s.end_recording(&[]);
        assert_eq!(talk(&mut s, true), false);
        assert!(cuts(&s).is_empty());
    }

    #[test]
    fn the_meters_carry_the_masters_loudness_and_true_peak() {
        let (mut s, mut r) = engine();
        let m = s.meters(Instant::now());
        assert_eq!(
            m["params"]["loudness"],
            json!({ "shortTerm": null, "truePeak": null }),
            "silence"
        );
        call(&mut s, "project.set", json!({ "id": "song", "tone": true }));
        call(&mut s, "transport.play", json!({}));
        let mut out = vec![0.0; 2 * 48_000];
        for _ in 0..4 {
            r.render(&mut out);
        }
        let m = s.meters(Instant::now());
        let loudness = &m["params"]["loudness"];
        let short_term = loudness["shortTerm"].as_f64().unwrap();
        assert!((-19.5..-17.5).contains(&short_term), "{loudness}");
        assert_eq!(loudness["truePeak"], -18.1, "a −18 dBFS sine");
        let m = s.meters(Instant::now());
        assert_eq!(m["params"]["loudness"]["truePeak"], Value::Null, "taken");
        assert_eq!(m["params"]["loudness"]["shortTerm"], short_term, "kept");

        // Stopped: the filters' tail never shows as a reading.
        call(&mut s, "transport.stop", json!({}));
        let mut quarter = vec![0.0; 2 * 12_000];
        for _ in 0..12 {
            r.render(&mut quarter);
            let m = s.meters(Instant::now());
            let v = &m["params"]["loudness"]["shortTerm"];
            assert!(v.is_null() || v.as_f64().unwrap() > -70.0, "{v}");
        }
        r.render(&mut out);
        let m = s.meters(Instant::now());
        assert_eq!(m["params"]["loudness"]["shortTerm"], Value::Null);

        // A new output measures from silence; none measures nothing.
        s.attach(None, DeviceInfo::default());
        let m = s.meters(Instant::now());
        assert_eq!(m["params"]["loudness"]["shortTerm"], Value::Null);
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
        assert_eq!(v["result"]["maxClips"], MAX_CLIPS);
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
        let (tx, rx) = crate::mix::channel(256);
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
                json!({ "output": "wasapi:{x}", "sampleRate": 48000, "bufferFrames": 256,
                        "inputMode": "exclusive" })
            ),
            Reply::Open(
                json!(3),
                AudioSettings {
                    output: Some("wasapi:{x}".into()),
                    input: None,
                    sample_rate: Some(48_000),
                    buffer_frames: Some(256),
                    exclusive_input: true,
                }
            )
        );
        assert_eq!(
            open(&mut s, json!({ "output": null, "inputMode": "shared" })),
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

    #[test]
    fn parts_are_set_mixed_and_given_back_to_a_new_output() {
        let (mut s, mut r) = engine();
        let err = call(
            &mut s,
            "part.set",
            json!({ "project": "song-a", "id": "ドラム", "instrument": "drums", "notes": [] }),
        );
        assert_eq!(err["error"]["code"], -32602, "the project comes first");
        call(&mut s, "project.set", json!({ "id": "song-a" }));
        let set = call(
            &mut s,
            "part.set",
            json!({
                "project": "song-a", "id": "ドラム", "instrument": "drums",
                "notes": [[960, 240, 38, 100], [0, 240, 36, 110]],
            }),
        );
        assert_eq!(set["result"]["slot"], 0);
        call(
            &mut s,
            "part.set",
            json!({
                "project": "song-a", "id": "ベース", "instrument": "bass",
                "notes": [[0, 960, 40, 100]], "gain": 0.5,
            }),
        );
        let stored = s.parts[0][0].as_ref().unwrap();
        assert_eq!(stored.data.notes[0].key, 36, "sorted by tick");
        assert_eq!(s.parts[0][1].as_ref().unwrap().mix.gain, 0.5);

        // A scene: mute the drums, the bass back to full; an unknown id is said.
        let mix = call(
            &mut s,
            "part.mix",
            json!({ "project": "song-a", "parts": {
                "ドラム": { "mute": true }, "ベース": { "gain": 1.0 }, "ギター": { "mute": true },
            }}),
        );
        assert_eq!(mix["result"]["missing"], json!(["ギター"]));
        assert!(s.parts[0][0].as_ref().unwrap().mix.mute);

        call(&mut s, "transport.play", json!({}));
        let mut out = vec![0.0; 9600];
        r.render(&mut out);
        let parts = &s.meters(Instant::now())["params"]["parts"]["song-a"];
        assert_eq!(parts["ドラム"], 0.0, "muted");
        assert!(parts["ベース"].as_f64().unwrap() > 0.01);

        // A new output gets both parts and their mix back.
        let (tx, rx) = crate::mix::channel(256);
        let mut r = Renderer::new(48_000, 2, rx, s.shared.clone());
        s.attach(Some(tx), info());
        call(&mut s, "transport.seek", json!({ "seconds": 0 }));
        call(&mut s, "transport.play", json!({}));
        r.render(&mut out);
        let parts = &s.meters(Instant::now())["params"]["parts"]["song-a"];
        assert_eq!(parts["ドラム"], 0.0, "still muted");
        assert!(parts["ベース"].as_f64().unwrap() > 0.01, "the bass is back");

        // Removing the project takes its parts.
        assert_eq!(
            call(
                &mut s,
                "part.remove",
                json!({ "project": "song-a", "id": "ドラム" })
            )["result"]["removed"],
            true
        );
        call(&mut s, "project.remove", json!({ "id": "song-a" }));
        assert!(s.parts[0].iter().all(Option::is_none));
    }

    #[test]
    fn part_set_checks_its_notes() {
        let (mut s, _) = engine();
        call(&mut s, "project.set", json!({ "id": "p" }));
        for notes in [
            json!([[0, 0, 60, 100]]),
            json!([[0, 10, 128, 100]]),
            json!([[0, 10, 60, 0]]),
            json!([[0, 10, 60]]),
            json!("C4"),
        ] {
            let r = call(
                &mut s,
                "part.set",
                json!({ "project": "p", "id": "x", "instrument": "lead", "notes": notes }),
            );
            assert_eq!(r["error"]["code"], -32602, "{notes}");
        }
        let r = call(
            &mut s,
            "part.set",
            json!({ "project": "p", "id": "x", "instrument": "piano", "notes": [] }),
        );
        assert_eq!(r["error"]["code"], -32602);
        assert_eq!(s.hello()["ticksPerQuarter"], 960);
    }

    /// A WAV of `frames` frames at 0.5 (mono), in the temp folder.
    fn wav_file(name: &str, rate: u32, frames: usize) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "ice-engine-server-{name}-{}.wav",
            std::process::id()
        ));
        let mut bytes = Vec::new();
        crate::wav::write_f32(&mut bytes, rate, 1, &vec![0.5; frames]).unwrap();
        std::fs::write(&path, bytes).unwrap();
        path
    }

    fn set_clip(s: &mut Server, p: Value) -> Reply {
        s.handle(
            &json!({ "jsonrpc": "2.0", "id": 7, "method": "clip.set", "params": p }).to_string(),
        )
    }

    /// Runs a load the way the loader thread does.
    fn run(s: &mut Server, reply: Reply) -> Option<Value> {
        let Reply::Load(load) = reply else {
            panic!("{reply:?}")
        };
        let audio = s.source(&load).map(|source| load.run(source));
        s.loaded(load, audio)
    }

    fn set_and_run(s: &mut Server, p: Value) -> Option<Value> {
        let reply = set_clip(s, p);
        run(s, reply)
    }

    fn peak(r: &mut Renderer, s: &Server, frames: usize) -> [f32; 2] {
        let mut out = vec![0.0; frames * 2];
        r.render(&mut out);
        s.shared.take_peaks()[1]
    }

    #[test]
    fn a_file_waits_for_every_clip_and_leaves_out_the_whole_latency() {
        let (s, mut r) = engine();
        let mut s = s.offline(Arc::new(Watch::default()));
        let path = wav_file("file", 48_000, 4_800);
        call(&mut s, "project.set", json!({ "id": "song" }));
        let mut clip = json!({
            "project": "song", "id": "c1", "path": path.to_str().unwrap(),
            "in": 0, "len": 4_800, "tick": 0, "track": "a1",
        });
        set_and_run(&mut s, clip.clone()).unwrap();
        // 1.25 + 1.25 s: later than the longest delay, none so long itself.
        let mut late = |_: &PluginLoad| {
            let mut loaded = times(1.0).0;
            loaded.as_mut().unwrap().latency = 60_000;
            loaded
        };
        for (kind, id) in [("track", Some("a1")), ("master", None)] {
            let mut p = json!({ "project": "song", "kind": kind,
                                "inserts": [insert("fx", "C:/late.clap")] });
            if let Some(id) = id {
                p["id"] = json!(id);
            }
            set_inserts(&mut s, p, &mut late);
        }
        let start = json!({ "jsonrpc": "2.0", "id": 1, "method": "render.start", "params": {
            "path": "C:/x.wav", "temp": "C:/x.tmp", "endTick": 960, "format": "wav", "bits": 24 } })
        .to_string();

        // Another range of a clip that plays already is being read.
        clip["len"] = json!(100);
        let read = set_clip(&mut s, clip);
        assert_eq!(answer(&mut s, &start)["error"]["code"], -32005);
        run(&mut s, read);
        r.take_commands();
        match s.handle(&start) {
            Reply::Render(_, Job::Song(spec)) => assert_eq!(spec.latency, 120_000),
            other => panic!("{other:?}"),
        }
        assert!(!s.latency_capped(false));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn clips_are_read_off_the_main_thread_and_moved_without_reading_again() {
        let (mut s, mut r) = engine();
        let path = wav_file("set", 48_000, 4_800);
        let path_text = path.to_str().unwrap();
        call(&mut s, "project.set", json!({ "id": "song" }));
        let clip = json!({
            "project": "song", "id": "c1", "path": path_text,
            "in": 0, "len": 4_800, "tick": 960,
        });
        let v = set_and_run(&mut s, clip.clone()).unwrap();
        assert_eq!(v["id"], 7);
        assert_eq!(v["result"], json!({ "slot": 0, "frames": 4_800 }));
        call(&mut s, "transport.play", json!({}));
        assert_eq!(peak(&mut r, &s, 24_000), [0.0, 0.0]);
        assert_eq!(peak(&mut r, &s, 100), [0.5, 0.5]);

        // The same file and range: moved and turned down at once (−6 dB).
        let mut moved = clip.clone();
        moved["tick"] = json!(0);
        moved["gain"] = json!(-6.0206);
        match set_clip(&mut s, moved.clone()) {
            Reply::Answer(v) => assert_eq!(v["result"], json!({ "slot": 0 })),
            other => panic!("{other:?}"),
        }
        call(&mut s, "transport.seek", json!({ "seconds": 0 }));
        let p = peak(&mut r, &s, 100);
        assert!((p[0] - 0.25).abs() < 1e-4, "{p:?}");
        // A gain past +24 dB is +24 dB.
        moved["gain"] = json!(100);
        set_clip(&mut s, moved.clone());
        call(&mut s, "transport.seek", json!({ "seconds": 0 }));
        let p = peak(&mut r, &s, 100);
        assert!((p[0] - 0.5 * 15.8489).abs() < 1e-2, "{p:?}");

        // Another range is read again; a read overtaken by a later set is
        // dropped with an error.
        moved["len"] = json!(100);
        let first = set_clip(&mut s, moved.clone());
        moved["len"] = json!(200);
        let second = set_clip(&mut s, moved.clone());
        assert_eq!(run(&mut s, first).unwrap()["error"]["code"], -32003);
        assert_eq!(run(&mut s, second).unwrap()["result"]["frames"], 200);

        // A new output reads every clip again at its rate.
        let (tx, mut r2) = {
            let (tx, rx) = crate::mix::channel(256);
            (tx, Renderer::new(44_100, 2, rx, s.shared.clone()))
        };
        let loads = s.attach(
            Some(tx),
            DeviceInfo {
                sample_rate: 44_100,
                ..info()
            },
        );
        assert_eq!(loads.len(), 1);
        for load in loads {
            assert_eq!(
                run(&mut s, Reply::Load(load)),
                None,
                "a reload answers nobody"
            );
        }
        call(&mut s, "transport.play", json!({}));
        let p = peak(&mut r2, &s, 100);
        assert!(p[0] > 1.0, "the gain stays: {p:?}");

        // What is left for more clips (D12).
        let room = call(&mut s, "clip.room", json!({}))["result"].clone();
        let bytes: u64 = s.clips[0]
            .iter()
            .flatten()
            .filter_map(|c| c.held.as_ref().map(|h| h.1))
            .sum();
        assert!(bytes > 0);
        assert_eq!(room["left"], s.clip_bytes - bytes);
        assert_eq!(
            (&room["limit"], &room["reading"]),
            (&json!(s.clip_bytes), &json!(0))
        );
        assert_eq!(room["rate"], s.info.sample_rate);
        assert_eq!(
            call(
                &mut s,
                "clip.remove",
                json!({ "project": "song", "id": "c1" })
            )["result"],
            json!({ "removed": true })
        );
        assert_eq!(peak(&mut r2, &s, 100), [0.0, 0.0]);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn clips_of_one_range_share_their_samples() {
        let (mut s, mut r) = engine();
        let path = wav_file("share", 48_000, 4_800);
        call(&mut s, "project.set", json!({ "id": "song" }));
        let clip = |id: &str, reverse: bool| {
            json!({ "project": "song", "id": id, "path": path.to_str().unwrap(),
                    "in": 100, "len": 1_000, "tick": 0, "reverse": reverse })
        };
        let left = |s: &mut Server| call(s, "clip.room", json!({}))["result"]["left"].clone();
        set_and_run(&mut s, clip("a", false)).unwrap();
        let one = left(&mut s);
        assert_eq!(s.samples.len(), 1);

        // The file is gone: the copy can only come from the first clip.
        std::fs::remove_file(&path).unwrap();
        let v = set_and_run(&mut s, clip("b", false)).unwrap();
        assert_eq!(v["result"], json!({ "slot": 1, "frames": 1_000 }));
        assert_eq!(left(&mut s), one, "counted once");
        r.take_commands();
        // The other direction is another range, which needs the file.
        assert_eq!(
            set_and_run(&mut s, clip("c", true)).unwrap()["error"]["code"],
            -32004
        );

        // The copy keeps them when the first goes; nobody keeps them after.
        let gone = |s: &mut Server, r: &mut Renderer, id: &str| {
            call(s, "clip.remove", json!({ "project": "song", "id": id }));
            r.take_commands();
            s.meters(Instant::now());
        };
        gone(&mut s, &mut r, "a");
        assert_eq!(left(&mut s), one);
        assert!(set_and_run(&mut s, clip("a", false)).unwrap()["result"].is_object());
        gone(&mut s, &mut r, "a");
        gone(&mut s, &mut r, "b");
        assert_eq!(left(&mut s), json!(s.clip_bytes));
        let again = set_and_run(&mut s, clip("a", false)).unwrap();
        assert_eq!(again["error"]["code"], -32004, "read from the file again");

        // Samples the audio thread has not let go of yet are no way round
        // the limit.
        let path = wav_file("share", 48_000, 4_800);
        set_and_run(&mut s, clip("a", false)).unwrap();
        r.take_commands();
        call(
            &mut s,
            "clip.remove",
            json!({ "project": "song", "id": "a" }),
        );
        s.clip_bytes = 100;
        assert_eq!(s.samples[0].2.strong_count(), 1);
        let over = set_and_run(&mut s, clip("a", false)).unwrap();
        assert_eq!(over["error"]["code"], -32004);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_clips_ends_change_without_reading_it_again() {
        let (mut s, mut r) = engine();
        let path = wav_file("ends", 48_000, 4_800);
        call(&mut s, "project.set", json!({ "id": "song" }));
        let mut clip = json!({
            "project": "song", "id": "c1", "path": path.to_str().unwrap(),
            "in": 0, "len": 4_800, "tick": 0,
            "start": { "fade": 480, "curve": "slow" }, "end": "join",
        });
        set_and_run(&mut s, clip.clone()).unwrap();
        let ends = |s: &Server| {
            let place = s.clips[0][0].as_ref().unwrap().place;
            (place.start, place.end)
        };
        let fade = |frames, curve| Edge::Fade { frames, curve };
        assert_eq!(ends(&s), (fade(480, Curve::Slow), Edge::Join));
        call(&mut s, "transport.play", json!({}));
        assert!(peak(&mut r, &s, 48)[0] < 0.01);

        // What is not given stays; null is a cut; a curve not given is even.
        clip.as_object_mut().unwrap().remove("end");
        clip["start"] = json!(null);
        assert!(matches!(set_clip(&mut s, clip.clone()), Reply::Answer(_)));
        assert_eq!(ends(&s), (Edge::Plain, Edge::Join));
        clip["end"] = json!({ "fade": 10 });
        assert!(matches!(set_clip(&mut s, clip.clone()), Reply::Answer(_)));
        assert_eq!(ends(&s), (Edge::Plain, fade(10, Curve::Line)));
        // Another range is read again; meanwhile the old one sounds as it
        // was, and a place set by then goes with the new samples.
        clip["len"] = json!(2_400);
        let read = set_clip(&mut s, clip.clone());
        assert!(matches!(read, Reply::Load(_)));
        clip["tick"] = json!(960);
        assert!(matches!(set_clip(&mut s, clip.clone()), Reply::Answer(_)));
        call(&mut s, "transport.seek", json!({ "seconds": 0 }));
        assert_eq!(peak(&mut r, &s, 100), [0.5, 0.5]);
        run(&mut s, read).unwrap();
        call(&mut s, "transport.seek", json!({ "seconds": 0 }));
        assert_eq!(peak(&mut r, &s, 23_000), [0.0, 0.0]);
        assert_eq!(peak(&mut r, &s, 2_000), [0.5, 0.5]);
        // So is the other direction.
        clip["reverse"] = json!(true);
        assert!(matches!(set_clip(&mut s, clip), Reply::Load(_)));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_split_clip_of_another_rate_sounds_like_the_whole() {
        // 44.1 kHz on a 48 kHz output: 1 s of a 440 Hz sine.
        let (mut s, mut r) = engine();
        let path = wav_file("seam", 44_100, 1);
        let wave: Vec<f32> = (0..44_100)
            .map(|i| (i as f32 * 440.0 * std::f32::consts::TAU / 44_100.0).sin() * 0.5)
            .collect();
        let mut bytes = Vec::new();
        crate::wav::write_f32(&mut bytes, 44_100, 1, &wave).unwrap();
        std::fs::write(&path, bytes).unwrap();
        call(&mut s, "project.set", json!({ "id": "song" }));
        let mut play = |s: &mut Server| {
            r.take_commands();
            call(s, "transport.seek", json!({ "seconds": 0 }));
            call(s, "transport.play", json!({}));
            let mut out = vec![0.0; 2 * 40_000];
            r.render(&mut out);
            call(s, "transport.stop", json!({}));
            r.render(&mut [0.0; 2]);
            out.iter().step_by(2).copied().collect::<Vec<f32>>()
        };
        for reverse in [false, true] {
            let clip = |id: &str, start: u64, len: u64, tick: u64, join: &str| {
                let mut p = json!({ "project": "song", "id": id,
                    "path": path.to_str().unwrap(), "in": start, "len": len,
                    "tick": tick, "reverse": reverse, "start": null, "end": null });
                if !join.is_empty() {
                    p[join] = json!("join");
                }
                p
            };
            set_and_run(&mut s, clip("a", 1_000, 30_000, 0, "")).unwrap();
            let whole = play(&mut s);
            // At tick 501 (120 bpm): 11 507.3 frames in.
            let (left, right) = if reverse {
                ((1_000 + 30_000 - 11_507, 11_507), (1_000, 18_493))
            } else {
                ((1_000, 11_507), (12_507, 18_493))
            };
            set_and_run(&mut s, clip("a", left.0, left.1, 0, "end")).unwrap();
            set_and_run(&mut s, clip("b", right.0, right.1, 501, "start")).unwrap();
            let halves = play(&mut s);
            // Half a frame of the output apart at most, plus the tick's own
            // rounding: 0.5 × 2π × 440 / 48 000 a frame.
            let off = whole
                .iter()
                .zip(&halves)
                .map(|(a, b)| (a - b).abs())
                .fold(0.0, f32::max);
            assert!(off < 0.03, "reverse {reverse}: {off}");
            call(
                &mut s,
                "clip.remove",
                json!({ "project": "song", "id": "b" }),
            );
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn says_how_loud_a_range_is() {
        let (mut s, _) = engine();
        let line = |p: Value| {
            json!({ "jsonrpc": "2.0", "id": 3, "method": "clip.level", "params": p }).to_string()
        };
        match s.handle(&line(json!({ "path": "C:/a.wav", "in": 5, "len": 10 }))) {
            Reply::Level {
                id,
                path,
                start,
                len,
            } => assert_eq!(
                (id, path, start, len),
                (json!(3), PathBuf::from("C:/a.wav"), 5, 10)
            ),
            other => panic!("{other:?}"),
        }
        assert_eq!(
            answer(&mut s, &line(json!({ "path": "C:/a.wav" })))["error"]["code"],
            -32602
        );
        let level = |top| level_answer(&json!(3), Ok(top))["result"]["peak"].clone();
        assert_eq!(level(0.5), json!(-6.02));
        assert_eq!(level(2.0), json!(6.02));
        assert_eq!((level(0.0), level(1e-5)), (json!(null), json!(null)));
        let failed = level_answer(&json!(3), Err("gone".into()));
        assert_eq!(failed["error"]["code"], -32004);
    }

    #[test]
    fn clip_set_checks_its_params_and_what_it_reads() {
        let (mut s, _) = engine();
        call(&mut s, "project.set", json!({ "id": "song" }));
        let path = wav_file("check", 48_000, 100);
        let good = json!({
            "project": "song", "id": "c1", "path": path.to_str().unwrap(),
            "in": 0, "len": 100, "tick": 0,
        });
        for (key, bad) in [
            ("project", json!("other")),
            ("id", json!("")),
            ("path", json!(null)),
            ("in", json!(-1)),
            ("len", json!(0)),
            ("tick", json!(1.5)),
            ("gain", json!("loud")),
            ("mute", json!(1)),
            ("reverse", json!(1)),
            ("start", json!("fade")),
            ("start", json!({ "fade": -1 })),
            ("end", json!({ "fade": 1, "curve": "round" })),
            ("end", json!({ "curve": "fast" })),
        ] {
            let mut p = good.clone();
            p[key] = bad;
            match set_clip(&mut s, p) {
                Reply::Answer(v) => assert_eq!(v["error"]["code"], -32602, "{key}"),
                other => panic!("{key}: {other:?}"),
            }
        }
        // A range past the file's end, or a file that is not there, fails
        // when read, and the next set reads again.
        let mut past = good.clone();
        past["in"] = json!(100);
        assert_eq!(set_and_run(&mut s, past).unwrap()["error"]["code"], -32004);
        let mut missing = good.clone();
        missing["path"] = json!(path.with_extension("none").to_str().unwrap());
        assert_eq!(
            set_and_run(&mut s, missing).unwrap()["error"]["code"],
            -32004
        );
        assert!(matches!(set_clip(&mut s, good.clone()), Reply::Load(_)));

        // Without an output nothing is read.
        let mut s = Server::new(
            None,
            Arc::new(Shared::default()),
            DeviceInfo {
                error: Some("no device".into()),
                ..DeviceInfo::default()
            },
        );
        s.slots[0] = Some("song".into());
        match set_clip(&mut s, good) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32001),
            other => panic!("{other:?}"),
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_failed_read_again_silences_the_old_range() {
        let (mut s, mut r) = engine();
        let path = wav_file("again", 48_000, 4_800);
        call(&mut s, "project.set", json!({ "id": "song" }));
        let mut clip = json!({
            "project": "song", "id": "c1", "path": path.to_str().unwrap(),
            "in": 0, "len": 4_800, "tick": 0,
        });
        assert!(set_and_run(&mut s, clip.clone()).unwrap()["result"].is_object());
        call(&mut s, "transport.play", json!({}));
        assert_eq!(peak(&mut r, &s, 100), [0.5, 0.5]);
        clip["in"] = json!(10_000);
        assert_eq!(set_and_run(&mut s, clip).unwrap()["error"]["code"], -32004);
        assert_eq!(peak(&mut r, &s, 100), [0.0, 0.0], "the old range is gone");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_recording_starts_where_the_transport_is_and_holds_it_still() {
        let (mut s, mut r) = engine();
        let line = |m: &str, p: Value| {
            json!({ "jsonrpc": "2.0", "id": 5, "method": m, "params": p }).to_string()
        };
        // 120 bpm: 2 s in is beat 5 = tick 3 840.
        call(&mut s, "transport.seek", json!({ "seconds": 2.0 }));
        let mut out = vec![0.0; 20];
        r.render(&mut out);
        match s.handle(&line(
            "record.start",
            json!({ "takes": [{ "path": "C:/takes/a.wav", "channels": [1] },
                              { "path": "C:/takes/b.wav", "channels": [3, 4] }] }),
        )) {
            Reply::RecordStart { id, takes, tick } => {
                assert_eq!((id, tick), (json!(5), 3_840));
                assert_eq!(takes[0].path, PathBuf::from("C:/takes/a.wav"));
                assert_eq!((takes.len(), &takes[1].channels), (2, &vec![3, 4]));
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(s.recording_ended(Ended::Failed), None, "not begun");
        s.begin_recording(3_840, vec![1, 3, 4]).unwrap();
        for m in [
            "transport.play",
            "transport.seek",
            "transport.loop",
            "transport.tempo",
            "audio.open",
            "record.start",
        ] {
            match s.handle(&line(m, json!({}))) {
                Reply::Answer(v) => assert_eq!(v["error"]["code"], -32005, "{m}"),
                other => panic!("{m}: {other:?}"),
            }
        }
        let meters = s.meters(Instant::now());
        assert_eq!(meters["params"]["recording"]["tick"], 3_840);
        assert_eq!(meters["params"]["recording"]["started"], false);
        assert_eq!(meters["params"]["recording"]["limited"], false);
        assert!(meters["params"]["input"].is_object());
        // A take at its limit says so until record.stop.
        let notice = s.recording_ended(Ended::Limit).unwrap();
        assert_eq!(notice["params"]["state"], "limit");
        assert_eq!(
            s.meters(Instant::now())["params"]["recording"]["limited"],
            true
        );
        assert_eq!(s.recording_ended(Ended::Limit), None, "said once");
        assert!(matches!(
            s.handle(&line("record.stop", json!({}))),
            Reply::RecordStop(..)
        ));
        let stopped = s.end_recording(&[]).unwrap();
        assert_eq!((stopped.tick, stopped.offset_ms), (3_840, None));
        assert!(stopped.limited);
        assert!(s.meters(Instant::now())["params"]["recording"].is_null());
        assert_eq!(s.recording_ended(Ended::Failed), None, "stopped");
        // A file that cannot be written on, the same way.
        s.begin_recording(0, vec![1]).unwrap();
        let notice = s.recording_ended(Ended::Failed).unwrap();
        assert_eq!(notice["params"]["state"], "failed");
        let recording = s.meters(Instant::now())["params"]["recording"].clone();
        assert_eq!(
            (&recording["failed"], &recording["limited"]),
            (&json!(true), &json!(false))
        );
        s.end_recording(&[]);
        match s.handle(&line("record.stop", json!({}))) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32005),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn record_start_needs_a_path_an_output_and_a_still_transport() {
        let (mut s, mut r) = engine();
        let start = |s: &mut Server, p: Value| match s.handle(
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "record.start", "params": p })
                .to_string(),
        ) {
            Reply::Answer(v) => v["error"]["code"].clone(),
            Reply::RecordStart { .. } => json!("start"),
            other => panic!("{other:?}"),
        };
        assert_eq!(start(&mut s, json!({})), -32602);
        let one = json!({ "takes": [{ "path": "a.wav", "channels": [2] }] });
        // One or two channels a take, from 1; none and no path twice.
        let take = |path: &str, channels: Value| json!({ "path": path, "channels": channels });
        for bad in [
            json!([]),
            json!("a.wav"),
            json!([take("", json!([1]))]),
            json!([{ "path": "a.wav" }]),
            json!([take("a.wav", json!([]))]),
            json!([take("a.wav", json!([0]))]),
            json!([take("a.wav", json!([65]))]),
            json!([take("a.wav", json!(["2"]))]),
            json!([take("a.wav", json!([1.5]))]),
            json!([take("a.wav", json!([1, 2, 3]))]),
            json!([take("a.wav", json!([1, 1]))]),
            json!([take("a.wav", json!([3])), take("b.wav", json!([3, 4]))]),
            json!([take("a.wav", json!([1])), take("a.wav", json!([2]))]),
        ] {
            assert_eq!(start(&mut s, json!({ "takes": bad })), -32602, "{bad}");
        }
        assert_eq!(start(&mut s, one.clone()), "start");
        call(&mut s, "transport.play", json!({}));
        let mut out = vec![0.0; 20];
        r.render(&mut out);
        assert_eq!(start(&mut s, one.clone()), -32005);
        let mut none = Server::new(None, Arc::new(Shared::default()), DeviceInfo::default());
        assert_eq!(start(&mut none, one), -32001);
    }

    #[test]
    fn a_take_answers_where_its_first_beat_is_or_that_it_was_cancelled() {
        let take = crate::record::Take {
            files: vec![
                TakeFile {
                    path: PathBuf::from("t.wav"),
                    channels: vec![5],
                },
                TakeFile {
                    path: PathBuf::from("u.wav"),
                    channels: vec![1, 2],
                },
            ],
            rate: 44_100,
            frames: 100_000,
            start: Some(30_000),
            dropped: 0,
            limited: false,
            error: None,
        };
        assert_eq!(
            take_answer(&take, 3_840, None),
            json!({ "rate": 44_100, "in": 30_000, "len": 70_000, "tick": 3_840,
                    "dropped": 0, "limited": false, "measured": false,
                    "takes": [{ "path": "t.wav", "channels": [5] },
                              { "path": "u.wav", "channels": [1, 2] }] })
        );
        // A file that could not be written on: what was kept, and why.
        let failed = crate::record::Take {
            error: Some("full".into()),
            ..take.clone()
        };
        let answer = take_answer(&failed, 0, None);
        assert_eq!(
            (&answer["error"], &answer["len"]),
            (&json!("full"), &json!(70_000))
        );
        let nothing = crate::record::Take {
            start: None,
            ..failed
        };
        assert_eq!(
            take_answer(&nothing, 0, None),
            json!({ "cancelled": true, "error": "full" })
        );
        // The loopback's 20 ms: the beat is 882 frames later in the file.
        let measured = take_answer(&take, 3_840, Some(20.0));
        assert_eq!(
            (&measured["in"], &measured["len"]),
            (&json!(30_882), &json!(69_118))
        );
        assert_eq!(measured["measured"], true);
        // An offset past the end leaves nothing.
        let past = crate::record::Take {
            frames: 30_500,
            ..take.clone()
        };
        assert_eq!(
            take_answer(&past, 0, Some(20.0)),
            json!({ "cancelled": true })
        );
        let cancelled = crate::record::Take {
            start: None,
            ..take
        };
        assert_eq!(
            take_answer(&cancelled, 0, None),
            json!({ "cancelled": true })
        );
    }

    #[test]
    fn a_play_takes_a_count() {
        let (mut s, mut r) = engine();
        for bad in [json!(-1), json!(17), json!(1.5), json!("4")] {
            let line = json!({ "jsonrpc": "2.0", "id": 1, "method": "transport.play",
                               "params": { "countIn": bad } });
            assert_eq!(answer(&mut s, &line.to_string())["error"]["code"], -32602);
        }
        call(&mut s, "transport.play", json!({ "countIn": 4 }));
        let mut out = vec![0.0; 2 * 4_800];
        r.render(&mut out);
        let meters = s.meters(Instant::now());
        assert_eq!(meters["params"]["countIn"], 4);
        assert_eq!(meters["params"]["playing"], false);
        for (method, params) in [
            (
                "record.start",
                json!({ "takes": [{ "path": "C:/takes/a.wav", "channels": [1] }] }),
            ),
            ("latency.measure", json!({})),
        ] {
            let line = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
            assert_eq!(
                answer(&mut s, &line.to_string())["error"]["code"],
                -32005,
                "{method}"
            );
        }
        call(&mut s, "transport.stop", json!({}));
        r.render(&mut out);
        assert!(s.meters(Instant::now())["params"]["countIn"].is_null());
        // An output lost during a count: nothing renders the rest of it.
        call(&mut s, "transport.play", json!({ "countIn": 4 }));
        r.render(&mut out);
        s.attach(None, DeviceInfo::default());
        assert!(s.meters(Instant::now())["params"]["countIn"].is_null());
    }

    #[test]
    fn a_take_that_waits_for_its_input_holds_the_transport() {
        let (mut s, _r) = engine();
        let line = |method: &str, p: Value| {
            json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": p }).to_string()
        };
        s.set_waiting(Some(Waiting::Take));
        for method in [
            "transport.play",
            "audio.open",
            "record.start",
            "latency.measure",
            "loudness.measure",
            "input.monitor",
        ] {
            assert_eq!(
                answer(&mut s, &line(method, json!({})))["error"]["code"],
                -32005,
                "{method}"
            );
        }
        // Stopped before it began.
        assert_eq!(
            s.handle(&line("record.stop", json!({}))),
            Reply::RecordStop(json!(1), Vec::new())
        );
        s.set_waiting(Some(Waiting::Measurement));
        for method in ["record.stop", "send.set"] {
            assert_eq!(
                answer(&mut s, &line(method, json!({})))["error"]["code"],
                -32005,
                "{method}"
            );
        }
        s.set_waiting(None);
        call(&mut s, "transport.play", json!({}));
        let fault = input_failure(
            &json!(4),
            &crate::input::InputFault::NoChannel(vec![15, 16]),
        );
        assert_eq!(
            fault["error"]["data"],
            json!({ "reason": "noChannel", "channels": [15, 16] })
        );
    }

    #[test]
    fn a_stop_takes_a_fade() {
        let (mut s, mut r) = engine();
        call(&mut s, "transport.play", json!({}));
        let mut out = vec![0.0; 2 * 4_800];
        r.render(&mut out);
        for bad in [json!(-1), json!(5_001), json!("300")] {
            let line = json!({ "jsonrpc": "2.0", "id": 1, "method": "transport.stop",
                               "params": { "fadeMs": bad } });
            assert_eq!(answer(&mut s, &line.to_string())["error"]["code"], -32602);
        }
        call(&mut s, "transport.stop", json!({ "fadeMs": 300 }));
        r.render(&mut out);
        assert_eq!(s.meters(Instant::now())["params"]["playing"], true);
        for _ in 0..3 {
            r.render(&mut out);
        }
        assert_eq!(s.meters(Instant::now())["params"]["playing"], false);
    }

    #[test]
    fn a_measurement_holds_the_transport_and_answers_what_it_found() {
        let (mut s, mut r) = engine();
        let line = |m: &str, p: Value| {
            json!({ "jsonrpc": "2.0", "id": 5, "method": m, "params": p }).to_string()
        };
        match s.handle(&line("latency.measure", json!({}))) {
            Reply::Measure(id) => assert_eq!(id, json!(5)),
            other => panic!("{other:?}"),
        }
        s.begin_measuring().unwrap();
        assert!(s.measuring());
        // The clicks wait for the input, then sound without the transport.
        s.shared.input_flowing.store(true, Ordering::Relaxed);
        let mut out = vec![0.0; 2 * 48_000];
        r.render(&mut out);
        assert!(out.iter().any(|v| v.abs() > 0.1));
        assert!(!s.shared.playing.load(Ordering::Relaxed));
        for m in [
            "transport.play",
            "audio.open",
            "record.start",
            "latency.measure",
            "send.set",
        ] {
            match s.handle(&line(m, json!({ "path": "a.wav" }))) {
                Reply::Answer(v) => assert_eq!(v["error"]["code"], -32005, "{m}"),
                other => panic!("{m}: {other:?}"),
            }
        }
        match s.handle(&line("input.monitor", json!({ "on": true }))) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32005),
            other => panic!("{other:?}"),
        }
        assert!(s.meters(Instant::now())["params"]["input"].is_object());
        s.end_measuring();
        assert!(!s.measuring());
        assert!(s.meters(Instant::now())["params"]["input"].is_null());

        let input = json!({ "input": "Mic", "inputId": "m1" });
        let ok = crate::detect::Verdict {
            offset_ms: 12.345,
            spread_ms: 0.81,
            found: 7,
        };
        assert_eq!(
            measure_answer(&json!(5), Some(Ok(ok)), &input)["result"],
            json!({ "offsetMs": 12.3, "spreadMs": 0.8, "found": 7, "clicks": 8,
                    "input": "Mic", "inputId": "m1" })
        );
        let few = measure_answer(&json!(5), Some(Err(crate::detect::Fault::TooFew)), &input);
        assert_eq!(few["error"]["code"], -32006);
        assert_eq!(few["error"]["data"]["reason"], "tooFew");
        let none = measure_answer(&json!(5), None, &input);
        assert_eq!(none["error"]["data"]["reason"], "noInput");
    }

    #[test]
    fn the_input_level_opens_and_closes_by_itself() {
        let (mut s, _r) = engine();
        let line = |m: &str, p: Value| {
            json!({ "jsonrpc": "2.0", "id": 5, "method": m, "params": p }).to_string()
        };
        match s.handle(&line("input.monitor", json!({ "on": true }))) {
            Reply::Monitor(_, true) => {}
            other => panic!("{other:?}"),
        }
        s.set_monitoring(true);
        assert!(s.meters(Instant::now())["params"]["input"].is_object());
        assert!(s.meters(Instant::now())["params"]["recording"].is_null());
        // A take takes the input over.
        s.begin_recording(0, vec![1]).unwrap();
        match s.handle(&line("input.monitor", json!({ "on": false }))) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32005),
            other => panic!("{other:?}"),
        }
        assert_eq!(s.end_recording(&[]).unwrap().tick, 0);
        assert!(s.meters(Instant::now())["params"]["input"].is_null());
        match s.handle(&line("input.monitor", json!({}))) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32602),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn peaks_are_read_once_and_kept_for_the_latest_files() {
        let mut s = Server::new(None, Arc::new(Shared::default()), DeviceInfo::default());
        let ask = |s: &mut Server, path: &str| {
            s.handle(
                &json!({ "jsonrpc": "2.0", "id": 3, "method": "clip.peaks", "params": { "path": path } })
                    .to_string(),
            )
        };
        let path = wav_file("peaks", 1000, 25);
        let text = path.to_str().unwrap();
        // Not kept yet: the loader reads it (no output needed).
        let Reply::Peaks(id, asked) = ask(&mut s, text) else {
            panic!("expected a read");
        };
        assert_eq!(asked, path);
        let answer = s.peaks_read(&id, asked, crate::peaks::compute(&path));
        assert_eq!(
            answer["result"],
            json!({ "rate": 1000, "frames": 25, "every": 10, "peaks": crate::peaks::base64(&[128, 128, 128]) })
        );
        // Kept: answered at once, even with the file gone.
        std::fs::remove_file(&path).unwrap();
        match ask(&mut s, text) {
            Reply::Answer(v) => assert_eq!(v["result"], answer["result"]),
            other => panic!("{other:?}"),
        }
        // An unreadable file is -32004 and is not kept.
        let read = crate::peaks::compute(&path);
        assert_eq!(
            s.peaks_read(&json!(4), path.with_extension("x"), read)["error"]["code"],
            -32004
        );
        assert!(matches!(
            ask(&mut s, path.with_extension("x").to_str().unwrap()),
            Reply::Peaks(..)
        ));
        // Only the latest MAX_PEAKS files are kept.
        let fake = |n: usize| PathBuf::from(format!("f{n}.wav"));
        let one = Peaks {
            rate: 1,
            frames: 0,
            every: 1,
            data: vec![],
        };
        for n in 0..MAX_PEAKS {
            s.peaks_read(&json!(5), fake(n), Ok(one.clone()));
        }
        assert!(matches!(ask(&mut s, text), Reply::Peaks(..)));
        // Asking keeps a file longest: f0 stays, f1 goes.
        assert!(matches!(ask(&mut s, "f0.wav"), Reply::Answer(_)));
        s.peaks_read(&json!(6), fake(MAX_PEAKS), Ok(one.clone()));
        assert!(matches!(ask(&mut s, "f0.wav"), Reply::Answer(_)));
        assert!(matches!(ask(&mut s, "f1.wav"), Reply::Peaks(..)));
        assert!(s.kept_peaks(&json!(7), &fake(2)).is_some());
        match ask(&mut s, "") {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32602),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn channels_are_set_by_id_sent_to_returns_and_given_back_to_a_new_output() {
        let (mut s, mut r) = engine();
        let hello = call(&mut s, "engine.hello", json!({}));
        assert!(hello["result"]["protocol"].as_u64().unwrap() >= 7);
        assert_eq!(hello["result"]["maxTracks"], TRACK_CHANNELS);
        assert_eq!(hello["result"]["maxReturns"], RETURN_CHANNELS);
        call(&mut s, "project.set", json!({ "id": "song-a" }));

        // Kept for a part not set yet, and given to it when it comes.
        let early = call(
            &mut s,
            "channel.set",
            json!({ "project": "song-a", "kind": "part", "id": "ベース", "gain": -60 }),
        );
        assert_eq!(early["result"]["slot"], Value::Null);
        call(
            &mut s,
            "part.set",
            json!({
                "project": "song-a", "id": "ベース", "instrument": "bass",
                "notes": [[0, 96_000, 40, 100]],
            }),
        );
        call(&mut s, "transport.play", json!({}));
        let mut out = vec![0.0; 4800];
        // The first block fades from where the channel was.
        r.render(&mut out);
        s.meters(Instant::now());
        r.render(&mut out);
        let meters = s.meters(Instant::now());
        let m = &meters["params"];
        assert_eq!(
            m["parts"]["song-a"]["ベース"], 0.0,
            "silenced on its channel"
        );
        assert_eq!(m["channels"]["song-a"]["part"]["ベース"], json!([0.0, 0.0]));
        assert!(m["cpu"].as_f64().unwrap() > 0.0);

        // Up again, sending to a return; what is not given stays.
        let ret = call(
            &mut s,
            "channel.set",
            json!({ "project": "song-a", "kind": "return", "id": "rev", "pan": -1 }),
        );
        assert_eq!(ret["result"]["slot"], 0);
        let set = call(
            &mut s,
            "channel.set",
            json!({ "project": "song-a", "kind": "part", "id": "ベース", "gain": 0,
                    "sends": { "rev": -6, "nope": 0 } }),
        );
        assert_eq!(set["result"]["slot"], 0);
        r.render(&mut out);
        s.meters(Instant::now());
        r.render(&mut out);
        let meters = s.meters(Instant::now());
        let ch = &meters["params"]["channels"]["song-a"];
        assert!(ch["part"]["ベース"][0].as_f64().unwrap() > 0.01);
        let [l, right] = [0, 1].map(|i| ch["return"]["rev"][i].as_f64().unwrap());
        assert!(l > 0.005 && right == 0.0, "panned left: {l} {right}");

        // Bad values.
        for bad in [
            json!({ "project": "song-a", "kind": "track", "id": "g", "pan": 2 }),
            json!({ "project": "song-a", "kind": "track", "id": "g", "gain": 13 }),
            json!({ "project": "song-a", "kind": "bus", "id": "g" }),
            json!({ "project": "song-a", "kind": "track", "id": "" }),
            json!({ "project": "song-a", "kind": "track", "id": "g", "sends": { "rev": "x" } }),
        ] {
            assert_eq!(call(&mut s, "channel.set", bad)["error"]["code"], -32602);
        }
        assert!(s.tracks[0].iter().all(Option::is_none), "nothing taken");

        // A new output gets the channels back.
        let (tx, rx) = crate::mix::channel(256);
        let mut r = Renderer::new(48_000, 2, rx, s.shared.clone());
        s.attach(Some(tx), info());
        call(&mut s, "transport.seek", json!({ "seconds": 0 }));
        call(&mut s, "transport.play", json!({}));
        r.render(&mut out);
        s.meters(Instant::now());
        r.render(&mut out);
        let meters = s.meters(Instant::now());
        let rev = &meters["params"]["channels"]["song-a"]["return"]["rev"];
        assert!(rev[0].as_f64().unwrap() > 0.005 && rev[1] == 0.0, "{rev}");

        // Removed: back as at first, the return no longer sounds.
        // Without an output it is refused and nothing changes.
        let commands = s.commands.take();
        let refused = call(
            &mut s,
            "channel.remove",
            json!({ "project": "song-a", "kind": "return", "id": "rev" }),
        );
        assert_eq!(refused["error"]["code"], -32001);
        assert_eq!(s.returns[0][0].as_deref(), Some("rev"));
        s.commands = commands;
        let removed = call(
            &mut s,
            "channel.remove",
            json!({ "project": "song-a", "kind": "return", "id": "rev" }),
        );
        assert_eq!(removed["result"]["removed"], true);
        assert!(s.returns[0].iter().all(Option::is_none));
        r.render(&mut out);
        s.meters(Instant::now());
        r.render(&mut out);
        let meters = s.meters(Instant::now());
        assert!(
            meters["params"]["channels"]["song-a"]
                .get("return")
                .is_none()
        );
        call(&mut s, "project.remove", json!({ "id": "song-a" }));
        assert!(s.channel_wants[0].is_empty());
    }

    #[test]
    fn a_midi_track_plays_on_its_tracks_channel() {
        let (mut s, mut r) = engine();
        call(&mut s, "project.set", json!({ "id": "p" }));
        let set = |s: &mut Server, more: Value| {
            let mut p = json!({ "project": "p", "track": "m1" });
            p.as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            call(s, "midi.set", p)
        };
        for bad in [
            json!({}),
            json!({ "mute": true }),
            json!({ "notes": [] }),
            json!({ "instrument": "bass" }),
            json!({ "instrument": "kazoo", "notes": [] }),
            json!({ "instrument": "bass", "notes": [[0, 0, 40, 100]] }),
            json!({ "instrument": "bass", "notes": [], "mute": 1 }),
        ] {
            assert_eq!(set(&mut s, bad.clone())["error"]["code"], -32602, "{bad}");
        }
        assert!(s.tracks[0].iter().all(Option::is_none), "nothing taken");

        // The fader first, as the page may send it.
        call(
            &mut s,
            "channel.set",
            json!({ "project": "p", "kind": "track", "id": "m1", "pan": -1 }),
        );
        let bars: Vec<Value> = (0..8).map(|b| json!([b * 960, 900, 40, 100])).collect();
        let answer = set(&mut s, json!({ "instrument": "bass", "notes": bars }));
        assert_eq!(answer["result"]["slot"], 0);
        call(&mut s, "transport.play", json!({}));
        let peaks = |s: &mut Server, r: &mut crate::mix::Renderer| {
            let mut out = vec![0.0; 9_600];
            r.render(&mut out);
            // What rang before a change is in the first peaks.
            s.meters(Instant::now());
            r.render(&mut out);
            let meters = s.meters(Instant::now())["params"].clone();
            assert_eq!(meters["parts"], json!({}), "it is no part");
            let p = &meters["channels"]["p"]["track"]["m1"];
            [p[0].as_f64().unwrap(), p[1].as_f64().unwrap()]
        };
        let [l, right] = peaks(&mut s, &mut r);
        assert!(l > 0.02 && right < 1e-3, "panned left: {l} {right}");

        // Muted by itself, its notes kept; a new output gets both.
        assert!(set(&mut s, json!({ "mute": true })).get("error").is_none());
        assert_eq!(peaks(&mut s, &mut r), [0.0, 0.0]);
        let (tx, rx) = crate::mix::channel(256);
        s.attach(Some(tx), info());
        let mut r = crate::mix::Renderer::new(48_000, 2, rx, s.shared.clone());
        call(&mut s, "transport.play", json!({}));
        assert_eq!(peaks(&mut s, &mut r), [0.0, 0.0]);
        set(&mut s, json!({ "mute": false }));
        assert!(peaks(&mut s, &mut r)[0] > 0.02);

        // Measured whatever its mute, as a track.
        set(&mut s, json!({ "mute": true }));
        let ask = json!({ "jsonrpc": "2.0", "id": 9, "method": "loudness.measure",
                          "params": { "project": "p" } });
        let Reply::Loudness(_, job) = s.handle(&ask.to_string()) else {
            panic!("expected a measurement");
        };
        s.loudness_done();
        assert!(job.parts.is_empty());
        assert_eq!(job.tracks[0].id, "m1");
        assert_eq!(job.tracks[0].notes.as_ref().unwrap().notes.len(), 8);

        // Removed: its slot is kept for its fader, then given back.
        let remove = json!({ "project": "p", "track": "m1" });
        let gone = call(&mut s, "midi.remove", remove.clone());
        assert_eq!(gone["result"]["removed"], true);
        let gone = call(&mut s, "midi.remove", remove);
        assert_eq!(gone["result"]["removed"], false);
        let settings = s.channels_sent[0][FIRST_TRACK];
        assert_eq!(settings.pan, -1.0, "the fader stays");
        assert!(s.tracks[0][0].is_some());
        call(
            &mut s,
            "channel.remove",
            json!({ "project": "p", "kind": "track", "id": "m1" }),
        );
        assert!(s.tracks[0].iter().all(Option::is_none));
    }

    #[test]
    fn midi_is_recorded_without_an_input_and_its_times_become_ticks() {
        let (mut s, mut r) = engine();
        let line = |method: &str, p: Value| {
            json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": p }).to_string()
        };
        for p in [json!({ "takes": [] }), json!({ "midi": false })] {
            let answer = s.handle(&line("record.start", p));
            assert!(matches!(answer, Reply::Answer(_)), "an input or MIDI");
        }
        let start = |s: &mut Server| {
            let answer = s.handle(&line("record.start", json!({ "midi": true })));
            assert!(
                matches!(&answer, Reply::RecordStart { takes, .. } if takes.is_empty()),
                "{answer:?}"
            );
            s.shared.reset_recording();
            s.shared.input_flowing.store(true, Ordering::Relaxed);
            s.begin_recording(0, Vec::new()).unwrap();
        };
        // 120 bpm at 48 kHz: the count-in is 96 000 frames.
        let run = |r: &mut Renderer, frames: usize| {
            for _ in 0..frames / 480 {
                r.render(&mut [0.0; 960]);
            }
        };
        start(&mut s);
        assert!(s.meters(Instant::now())["params"]["input"].is_null());
        run(&mut r, 48_000);
        let stopped = s.end_recording(&[1]).unwrap();
        assert_eq!(stopped.answer(), json!({ "cancelled": true }));

        start(&mut s);
        run(&mut r, 96_000 + 48_000);
        s.empty_trash();
        assert!(!s.over_limit());
        // The test renders faster than it would play: only the order of
        // things is real here, the arithmetic is `take_clock`'s.
        let stamps = s.clock.as_ref().unwrap().stamps.clone();
        assert_eq!(stamps.len(), 299);
        assert_eq!(stamps.last().unwrap().frame, 48_000 - 480 - 1);
        let clock = s.clock.as_mut().unwrap();
        for (i, stamp) in clock.stamps.iter_mut().enumerate() {
            stamp.ns = i as u64 * 10_000_000;
        }
        let first_beat = 199 * 10_000_000_u64;
        // `end_recording` never counts past now.
        while s.shared.now_ns() < 3_000_000_000 {
            std::thread::sleep(Duration::from_millis(50));
        }
        let times = match s.handle(&line(
            "record.stop",
            json!({ "times": [first_beat, first_beat + 500_000_000, 0] }),
        )) {
            Reply::RecordStop(_, times) => times,
            other => panic!("{other:?}"),
        };
        let answer = s.end_recording(&times).unwrap().answer();
        assert_eq!(
            answer,
            json!({ "tick": 0, "limited": false, "takes": [],
                    "midi": { "len": 1_920, "ticks": [0, 960, -3_821] } })
        );
        assert!(s.clock.is_none());
        run(&mut r, 480);

        // An hour at most.
        start(&mut s);
        s.clock
            .as_mut()
            .unwrap()
            .stamps
            .push(crate::take_clock::Stamp {
                ns: 1,
                frame: 48_000 * 3_600,
            });
        assert!(s.over_limit());
        assert!(s.recording_ended(Ended::Limit).is_some());
        assert!(!s.over_limit(), "said once");
        assert!(s.end_recording(&[]).unwrap().limited);
    }

    #[test]
    fn midi_is_recorded_while_the_loop_goes_on() {
        let (mut s, mut r) = engine();
        let start = |s: &mut Server, more: Value| {
            let mut p = json!({ "midi": true, "loop": true });
            p.as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            let line = json!({ "jsonrpc": "2.0", "id": 1, "method": "record.start", "params": p });
            s.handle(&line.to_string())
        };
        let refused =
            |reply: Reply| matches!(reply, Reply::Answer(v) if v["error"]["code"] == -32602);
        assert!(refused(start(&mut s, json!({}))), "no loop");
        let bars = json!({ "on": true, "startBar": 2, "endBar": 3 });
        call(&mut s, "transport.loop", bars);
        let takes = json!({ "takes": [{ "path": "C:/a.wav", "channels": [1] }] });
        assert!(refused(start(&mut s, takes)), "only MIDI");
        assert!(matches!(
            start(&mut s, json!({})),
            Reply::RecordStart { tick: 3_840, .. }
        ));
        s.shared.reset_recording();
        s.shared.input_flowing.store(true, Ordering::Relaxed);
        s.begin_recording(3_840, Vec::new()).unwrap();
        let ticks = |s: &mut Server| call(s, "record.ticks", json!({ "times": [1] }));
        assert_eq!(ticks(&mut s)["result"], Value::Null, "counting in");

        // The count-in's bar, then one and a half of the loop's.
        for _ in 0..500 {
            r.render(&mut [0.0; 960]);
        }
        let recording = &s.meters(Instant::now())["params"]["recording"];
        assert_eq!(recording["pass"], 2, "{recording}");
        s.take_stamps();
        let clock = s.clock.as_mut().unwrap();
        for (i, stamp) in clock.stamps.iter_mut().enumerate() {
            stamp.ns = i as u64 * 10_000_000;
        }
        while s.shared.now_ns() < 5_000_000_000 {
            std::thread::sleep(Duration::from_millis(50));
        }
        let told = ticks(&mut s)["result"].clone();
        assert_eq!(told["lap"], 3_840);
        assert!(
            (5_700..5_800).contains(&told["len"].as_i64().unwrap()),
            "{told}"
        );
        assert_eq!(s.end_recording(&[]).unwrap().midi.unwrap()["lap"], 3_840);
        assert_eq!(ticks(&mut s)["error"]["code"], -32005);
    }

    #[test]
    fn a_key_played_now_sounds_on_its_track_while_stopped() {
        let (mut s, mut r) = engine();
        call(&mut s, "project.set", json!({ "id": "p" }));
        let mut note = |s: &mut Server, velocity: u32| {
            let p = json!({ "project": "p", "track": "m1", "key": 60, "velocity": velocity });
            let answer = call(s, "midi.note", p);
            let mut out = vec![0.0; 24_000];
            r.render(&mut out);
            s.meters(Instant::now());
            r.render(&mut out);
            let meters = s.meters(Instant::now());
            let peak = meters["params"]["channels"]["p"]["track"]["m1"][0].as_f64();
            (answer["error"]["code"].as_i64(), peak.unwrap_or(0.0))
        };
        assert_eq!(note(&mut s, 100), (Some(-32602), 0.0), "no such track");
        let set = json!({ "project": "p", "track": "m1", "instrument": "lead", "notes": [] });
        call(&mut s, "midi.set", set);
        assert_eq!(note(&mut s, 128).0, Some(-32602));
        let kept = json!({ "project": "p", "track": "m1", "instrument": "lead",
                           "notes": [[960, 480, 60, 90]], "keep": true });
        call(&mut s, "midi.set", kept);
        assert_eq!(s.midi[0][0].as_ref().unwrap().data.notes.len(), 1);
        let (fault, peak) = note(&mut s, 100);
        assert!(fault.is_none() && peak > 0.02, "{fault:?} {peak}");
        let (_, peak) = note(&mut s, 0);
        assert!(peak < 1e-3, "let go of: {peak}");
    }

    #[test]
    fn a_midi_track_that_did_not_get_through_leaves_nothing() {
        // Nobody takes the commands: room for the project's two, then for
        // the track's mix but not its notes.
        let (tx, _rx) = crate::mix::channel(3);
        let mut s = Server::new(Some(tx), Arc::new(Shared::default()), info());
        let made = call(&mut s, "project.set", json!({ "id": "p" }));
        assert!(made.get("error").is_none(), "{made}");
        let notes = json!({ "project": "p", "track": "m1", "instrument": "bass",
                            "notes": [[0, 960, 40, 100]] });
        assert_eq!(call(&mut s, "midi.set", notes)["error"]["code"], -32002);
        assert!(s.tracks[0].iter().all(Option::is_none));
        assert!(s.midi[0].iter().all(Option::is_none));
    }

    #[test]
    fn loudness_measure_takes_the_parts_and_each_tracks_unmuted_clips() {
        let (mut s, _r) = engine();
        let ask = |s: &mut Server, p: Value| {
            s.handle(
                &json!({ "jsonrpc": "2.0", "id": 9, "method": "loudness.measure", "params": p })
                    .to_string(),
            )
        };
        match ask(&mut s, json!({ "project": "p" })) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32602),
            other => panic!("{other:?}"),
        }
        call(&mut s, "project.set", json!({ "id": "p" }));
        call(
            &mut s,
            "part.set",
            json!({ "project": "p", "id": "chart:bass", "instrument": "bass",
                    "notes": [[0, 960, 40, 100]] }),
        );
        let path = wav_file("measure", 48_000, 48_000);
        let clip = |s: &mut Server, id: &str, track: &str, extra: Value| {
            let mut p = json!({ "project": "p", "id": id, "path": path, "in": 0, "len": 48_000,
                                "tick": 1920, "track": track });
            p.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            set_clip(s, p);
        };
        clip(&mut s, "c1", "vox", json!({ "gain": -6.0206 }));
        clip(&mut s, "c2", "vox", json!({ "mute": true }));
        clip(&mut s, "c3", "gt", json!({ "mute": true }));
        let Reply::Loudness(id, job) = ask(&mut s, json!({ "project": "p", "bpm": 90 })) else {
            panic!("expected a measurement");
        };
        assert_eq!(job.bpm, 90.0);
        assert_eq!(job.parts.len(), 1);
        assert_eq!(job.parts[0].0, "chart:bass");
        assert_eq!(job.tracks.len(), 2);
        assert_eq!(job.tracks[0].id, "vox");
        assert_eq!(job.tracks[0].clips.len(), 1, "the muted clip is left out");
        let (c1, source) = &job.tracks[0].clips[0];
        assert_eq!(c1, "c1");
        assert_eq!(
            (source.range.start, source.range.len, source.tick),
            (0, 48_000, 1920)
        );
        assert!((source.gain - 0.5).abs() < 1e-4);
        assert_eq!(job.tracks[1].id, "gt");
        assert!(job.tracks[1].clips.is_empty() && job.tracks[1].notes.is_none());
        // Named clips count whatever their mute; the others do not.
        let Reply::Loudness(_, named) =
            ask(&mut s, json!({ "project": "p", "clips": ["c2", "c3"] }))
        else {
            panic!("expected a measurement");
        };
        let ids = |t: &crate::measure::Track| {
            let clips = t.clips.iter();
            clips.map(|(id, _)| id.clone()).collect::<Vec<_>>()
        };
        assert_eq!(ids(&named.tracks[0]), ["c2"]);
        assert_eq!(ids(&named.tracks[1]), ["c3"]);
        s.loudness_done();
        match ask(&mut s, json!({ "project": "p", "clips": [1] })) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32602),
            other => panic!("{other:?}"),
        }
        let answer = loudness_answer(&id, &job.run());
        let r = &answer["result"];
        // A 0.5 DC file at −6 dB is nearly nothing once K-weighted (a high
        // pass): silence, past the click of its start.
        assert!(r["parts"]["chart:bass"].as_f64().unwrap() < -3.0);
        assert!(r["tracks"].get("vox").is_some());
        assert_eq!(r["tracks"]["gt"], Value::Null);
        assert_eq!(r["errors"], json!([]));
        // Without bpm, the transport's tempo; a wrong one is refused.
        let Reply::Loudness(_, job) = ask(&mut s, json!({ "project": "p" })) else {
            panic!("expected a measurement");
        };
        assert_eq!(job.bpm, s.tempos[0].0);
        match ask(&mut s, json!({ "project": "p", "bpm": 5 })) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32602),
            other => panic!("{other:?}"),
        }
        // While a measurement runs, a take and the loopback wait.
        let record = |s: &mut Server| {
            s.handle(
                &json!({ "jsonrpc": "2.0", "id": 10, "method": "record.start",
                         "params": { "takes": [{ "path": "take.wav", "channels": [1] }] } })
                .to_string(),
            )
        };
        match record(&mut s) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32005),
            other => panic!("{other:?}"),
        }
        s.loudness_done();
        assert!(matches!(record(&mut s), Reply::Answer(_)), "one still runs");
        s.loudness_done();
        assert!(matches!(record(&mut s), Reply::RecordStart { .. }));
        // While recording, no measurement.
        s.begin_recording(0, vec![1]).unwrap();
        match ask(&mut s, json!({ "project": "p" })) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32005),
            other => panic!("{other:?}"),
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_clip_takes_its_tracks_slot_and_gives_it_back() {
        let (mut s, _r) = engine();
        call(&mut s, "project.set", json!({ "id": "p" }));
        let clip = |s: &mut Server, id: &str, track: Value| {
            let p = json!({ "project": "p", "id": id, "path": "x.wav", "in": 0, "len": 10,
                            "tick": 0, "track": track });
            s.handle(
                &json!({ "jsonrpc": "2.0", "id": 1, "method": "clip.set", "params": p })
                    .to_string(),
            )
        };
        assert!(matches!(clip(&mut s, "c1", json!("vox")), Reply::Load(_)));
        assert!(matches!(clip(&mut s, "c2", json!("vox")), Reply::Load(_)));
        assert_eq!(s.tracks[0][0].as_deref(), Some("vox"));
        assert_eq!(s.clips[0][1].as_ref().unwrap().place.channel, Some(0));
        call(
            &mut s,
            "channel.set",
            json!({ "project": "p", "kind": "track", "id": "gt", "gain": -3 }),
        );
        assert_eq!(s.tracks[0][1].as_deref(), Some("gt"));

        // Moving c1 onto gt only moves it; vox still has c2.
        assert!(matches!(clip(&mut s, "c1", json!("gt")), Reply::Answer(_)));
        assert_eq!(s.clips[0][0].as_ref().unwrap().place.channel, Some(1));
        assert_eq!(s.tracks[0][0].as_deref(), Some("vox"));
        // Not given: it stays on its track.
        let p =
            json!({ "project": "p", "id": "c2", "path": "x.wav", "in": 0, "len": 10, "tick": 5 });
        let line = json!({ "jsonrpc": "2.0", "id": 2, "method": "clip.set", "params": p });
        assert!(matches!(s.handle(&line.to_string()), Reply::Answer(_)));
        assert_eq!(s.clips[0][1].as_ref().unwrap().place.channel, Some(0));
        // c2 to no track: vox is free again.
        assert!(matches!(clip(&mut s, "c2", Value::Null), Reply::Answer(_)));
        assert_eq!(s.tracks[0][0], None);
        assert_eq!(s.clips[0][1].as_ref().unwrap().place.channel, None);
        // gt keeps its slot while channel.set names it, even with no clip.
        call(&mut s, "clip.remove", json!({ "project": "p", "id": "c1" }));
        assert_eq!(s.tracks[0][1].as_deref(), Some("gt"));
        call(
            &mut s,
            "channel.remove",
            json!({ "project": "p", "kind": "track", "id": "gt" }),
        );
        assert_eq!(s.tracks[0][1], None);
        match clip(&mut s, "c3", json!(7)) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32602),
            other => panic!("{other:?}"),
        }
    }

    /// A test insert: times `gain` (NaN when `nan`); `closed` turns true
    /// when it is dropped.
    struct Times {
        gain: f32,
        nan: bool,
        dropped: Arc<std::sync::atomic::AtomicBool>,
    }

    impl Effect for Times {
        fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], _playing: bool) {
            for (i, o) in input.iter().zip(output) {
                for (a, b) in i.iter().zip(o.iter_mut()) {
                    *b = if self.nan { f32::NAN } else { a * self.gain };
                }
            }
        }
    }

    impl Drop for Times {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::Relaxed);
        }
    }

    fn times(gain: f32) -> (Result<Loaded, String>, Arc<std::sync::atomic::AtomicBool>) {
        let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let effect = Times {
            gain,
            nan: gain.is_nan(),
            dropped: dropped.clone(),
        };
        let loaded = Loaded {
            effect: Box::new(effect),
            state_error: None,
            latency: 0,
        };
        (Ok(loaded), dropped)
    }

    /// `insert.set` as the main loop runs it: the jobs loaded with
    /// `load` (by plugin path), then the answer.
    fn set_inserts(
        s: &mut Server,
        p: Value,
        load: &mut dyn FnMut(&PluginLoad) -> Result<Loaded, String>,
    ) -> Value {
        let line = json!({ "jsonrpc": "2.0", "id": 3, "method": "insert.set", "params": p });
        let reply = s.handle(&line.to_string());
        let Reply::Insert {
            id,
            project,
            kind,
            name,
        } = reply
        else {
            panic!("{reply:?}")
        };
        run_jobs(s, load);
        s.insert_answer(&id, &project, kind, &name)
    }

    fn run_jobs(s: &mut Server, load: &mut dyn FnMut(&PluginLoad) -> Result<Loaded, String>) {
        for job in s.take_jobs() {
            let loaded = job.loads.iter().map(|l| (l.serial, load(l))).collect();
            s.chain_ready(job, loaded);
        }
    }

    fn insert(id: &str, path: &str) -> Value {
        json!({ "id": id, "path": path })
    }

    /// As late as it says.
    struct Late(Vec<std::collections::VecDeque<f32>>);

    impl Effect for Late {
        fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], _playing: bool) {
            for ((i, o), line) in input.iter().zip(output).zip(&mut self.0) {
                for (a, b) in i.iter().zip(o.iter_mut()) {
                    line.push_back(*a);
                    *b = line.pop_front().unwrap_or(0.0);
                }
            }
        }
    }

    /// `C:/la<frames>.clap` = an insert that late.
    fn late(l: &PluginLoad) -> Result<Loaded, String> {
        let name = l.path.file_stem().unwrap().to_str().unwrap();
        let latency: u32 = name.trim_start_matches("la").parse().unwrap();
        let line = std::collections::VecDeque::from(vec![0.0; latency as usize]);
        Ok(Loaded {
            effect: Box::new(Late(vec![line; 2])),
            state_error: None,
            latency,
        })
    }

    /// A one-bar song with a bass note on each beat (no noise in it, so it
    /// sounds the same each time) and an insert.
    fn put_late_song(s: &mut Server, project: Value, key: u32, path: &str) {
        let id = project["id"].clone();
        let v = call(s, "project.set", project);
        assert!(v["error"].is_null(), "{v}");
        let notes: Vec<_> = (0..4).map(|b| json!([b * 960, 100, key, 100])).collect();
        call(
            s,
            "part.set",
            json!({ "project": id, "id": "bass", "instrument": "bass", "notes": notes }),
        );
        set_inserts(
            s,
            json!({ "project": id, "kind": "part", "id": "bass", "inserts": [insert("fx", path)] }),
            &mut |l| late(l),
        );
    }

    fn left(r: &mut Renderer, frames: usize) -> Vec<f32> {
        let mut out = vec![0.0; frames * 2];
        for chunk in out.chunks_mut(2 * 480) {
            r.render(chunk);
        }
        out.into_iter().step_by(2).collect()
    }

    fn songs(s: &mut Server) -> Value {
        s.meters(Instant::now())["params"]["songs"].clone()
    }

    #[test]
    fn songs_of_different_latencies_meet_where_they_are_heard() {
        let waits = |id: &str| json!({ "id": id, "standby": true, "bpm": 120, "beatsPerBar": 4 });
        // What the second song sounds like, from when it is heard.
        let heard = |path: &str, from: usize| {
            let (mut s, mut r) = engine();
            put_late_song(&mut s, json!({ "id": "b" }), 40, path);
            call(&mut s, "transport.click", json!({ "on": true }));
            call(&mut s, "transport.play", json!({}));
            left(&mut r, 60_000)[from..].to_vec()
        };
        for (a, b) in [(100, 400), (400, 100), (250, 250)] {
            let (mut s, mut r) = engine();
            put_late_song(&mut s, json!({ "id": "a" }), 45, &format!("C:/la{a}.clap"));
            call(&mut s, "transport.click", json!({ "on": true }));
            put_late_song(&mut s, waits("b"), 40, &format!("C:/la{b}.clap"));
            assert_eq!(songs(&mut s), json!({ "a": "current", "b": "waiting" }));
            assert_eq!(s.latency(), a as u64, "what plays is not moved");
            let v = call(
                &mut s,
                "transport.next",
                json!({ "project": "b", "endTick": 3840 }),
            );
            assert!(v["error"].is_null(), "{v}");
            assert_eq!(songs(&mut s)["b"], "next");
            call(&mut s, "transport.play", json!({}));
            let out = left(&mut r, 96_000 + 50_000);
            let want = heard(&format!("C:/la{b}.clap"), b);
            // The last note of the first song has died away.
            for i in 0..40_000 {
                let d = (out[96_000 + a + i] - want[i]).abs();
                assert!(d < 1e-3, "{a} {b} frame {i}: {d}");
            }
            assert_eq!(songs(&mut s), json!({ "a": "ringing", "b": "current" }));
            assert_eq!(s.latency(), b as u64);
        }
    }

    #[test]
    fn a_song_waits_goes_on_and_makes_room_for_the_next() {
        let (mut s, mut r) = engine();
        let code = |v: Value| v["error"]["code"].clone();
        let next = |s: &mut Server, id: &str, tick: u64| {
            call(
                s,
                "transport.next",
                json!({ "project": id, "endTick": tick }),
            )
        };
        let wait = |s: &mut Server, id: &str, bpm: f64| {
            call(
                s,
                "project.set",
                json!({ "id": id, "standby": true, "bpm": bpm, "beatsPerBar": 3 }),
            )
        };
        call(&mut s, "project.set", json!({ "id": "a" }));
        assert_eq!(code(next(&mut s, "b", 960)), -32005, "nothing waits");
        assert_eq!(code(wait(&mut s, "a", 100.0)), -32005, "it plays");
        let bare = json!({ "id": "b", "standby": true });
        assert_eq!(code(call(&mut s, "project.set", bare)), -32602, "no tempo");
        assert_eq!(code(wait(&mut s, "b", 100.0)), Value::Null);
        assert_eq!(code(wait(&mut s, "c", 100.0)), -32005, "one at a time");
        assert_eq!(code(wait(&mut s, "b", 90.0)), Value::Null, "its tempo");
        assert_eq!(code(next(&mut s, "a", 960)), -32005);
        assert_eq!(code(next(&mut s, "b", 0)), -32602);

        call(&mut s, "transport.play", json!({}));
        left(&mut r, 23_500);
        assert_eq!(code(next(&mut s, "b", 960)), -32005, "too near the end");
        assert_eq!(code(next(&mut s, "b", 1920)), Value::Null);
        // An end already passed is refused; the reservation stands.
        assert_eq!(code(next(&mut s, "b", 480)), -32005);
        assert_eq!(s.next.map(|n| n.end_tick), Some(1920));
        left(&mut r, 24_000);
        assert_eq!(code(next(&mut s, "b", 1920)), Value::Null, "the same");
        left(&mut r, 24_000);
        assert_eq!(songs(&mut s), json!({ "a": "ringing", "b": "current" }));
        assert_eq!(s.tempos[s.now], (90.0, 3));
        // The tempo is the new song's; one that waits needs the room.
        call(
            &mut s,
            "transport.tempo",
            json!({ "bpm": 80, "beatsPerBar": 3 }),
        );
        assert_eq!(code(wait(&mut s, "c", 100.0)), -32005);
        left(&mut r, 48_000 * 4);
        assert_eq!(songs(&mut s)["a"], "ended");
        call(&mut s, "project.remove", json!({ "id": "a" }));
        assert_eq!(code(wait(&mut s, "c", 100.0)), Value::Null);
        // Another song beside the one that plays is on its deck.
        call(&mut s, "project.set", json!({ "id": "beside" }));
        assert_eq!(
            songs(&mut s),
            json!({ "b": "current", "beside": "current", "c": "waiting" })
        );

        // A new output: the same songs, nothing reserved.
        next(&mut s, "c", 1 << 20);
        let (tx, rx) = crate::mix::channel(256);
        let shared = s.shared.clone();
        let seconds = s.seconds();
        s.attach(Some(tx), info());
        let mut r = Renderer::new(48_000, 2, rx, shared);
        left(&mut r, 480);
        assert!((s.seconds() - seconds).abs() < 1e-4);
        assert_eq!(
            songs(&mut s),
            json!({ "b": "current", "beside": "current", "c": "waiting" })
        );
        assert_eq!((s.tempos[0].0, s.tempos[1].0), (80.0, 100.0));
        let at = (s.seconds() * 80.0 / 60.0 * 960.0) as u64 + 960;
        assert_eq!(code(next(&mut s, "c", at)), Value::Null);
        call(&mut s, "transport.play", json!({}));
        left(&mut r, 48_000);
        assert_eq!(songs(&mut s)["c"], "current");
        // Taken out while it waits: nothing follows.
        call(&mut s, "project.remove", json!({ "id": "b" }));
        call(&mut s, "project.remove", json!({ "id": "beside" }));
        wait(&mut s, "d", 100.0);
        next(&mut s, "d", 1 << 20);
        call(&mut s, "project.remove", json!({ "id": "d" }));
        assert_eq!((s.waiting, s.next), (None, None));
    }

    #[test]
    fn a_waiting_songs_plugins_are_warmed_up() {
        let (mut s, _r) = engine();
        call(&mut s, "project.set", json!({ "id": "a" }));
        call(
            &mut s,
            "project.set",
            json!({ "id": "b", "standby": true, "bpm": 100 }),
        );
        for (id, warm) in [("a", false), ("b", true)] {
            let p = json!({ "project": id, "kind": "master", "inserts": [insert("fx", "C:/la1.clap")] });
            set_inserts(&mut s, p, &mut |l| {
                assert_eq!(l.warm_up, warm);
                late(l)
            });
        }
    }

    #[test]
    fn the_paths_wait_for_the_latest_insert_and_the_song_is_as_late_as_it() {
        let (mut s, _r) = engine();
        call(&mut s, "project.set", json!({ "id": "song" }));
        call(
            &mut s,
            "part.set",
            json!({ "project": "song", "id": "bass", "instrument": "bass", "notes": [] }),
        );
        // A plugin's latency from its file name: `C:/la<frames>.clap`.
        let mut load = |l: &PluginLoad| {
            let name = l.path.file_stem().unwrap().to_str().unwrap();
            let mut loaded = times(1.0).0;
            if let Ok(loaded) = loaded.as_mut() {
                loaded.latency = name.trim_start_matches("la").parse().unwrap_or(0);
            }
            loaded
        };
        let chains = [
            ("part", Some("bass"), "C:/la64.clap"),
            ("track", Some("a1"), "C:/la100.clap"),
            ("return", Some("rv"), "C:/la50.clap"),
            ("master", None, "C:/la10.clap"),
        ];
        for (kind, id, path) in chains {
            let mut p = json!({ "project": "song", "kind": kind, "inserts": [insert("fx", path)] });
            if let Some(id) = id {
                p["id"] = json!(id);
            }
            set_inserts(&mut s, p, &mut load);
        }
        let at = |chain| DelayAt::Chain { project: 0, chain };
        let track = FIRST_TRACK;
        let expected = BTreeMap::from([
            (at(0), 36),
            (DelayAt::Direct(0), 100),
            (DelayAt::Dry(0), 50),
            (DelayAt::Click(0), 160),
        ]);
        assert_eq!(s.delays_sent, expected);
        assert_eq!(s.latency(), 160);
        assert_eq!(s.meters(Instant::now())["params"]["latency"], 160);
        let v = set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "track", "id": "a1",
                    "inserts": [{ "id": "fx", "path": "C:/la100.clap", "bypass": true }] }),
            &mut load,
        );
        // Bypassed: its latency is made up, nothing else moves.
        assert_eq!(v["result"]["inserts"][0]["latency"], 100);
        let mut bypassed = expected.clone();
        bypassed.insert(at(track), 100);
        assert_eq!(s.delays_sent, bypassed);

        // A plugin says its latency changed.
        let serial = s.chains_sent[Server::chain_at(0, BUS_CHAIN)][0].serial;
        s.set_latencies(&[(serial, 40)]);
        assert_eq!(s.latency(), 190);
        assert_eq!(s.delays_sent.get(&DelayAt::Click(0)), Some(&190));

        // Without an output nothing is late; one coming gets them again,
        // as the reloaded plugins say (the bus's 10 again here).
        s.attach(None, DeviceInfo::default());
        assert_eq!(s.latency(), 0);
        let (tx, _rx) = crate::mix::channel(256);
        s.attach(Some(tx), info());
        run_jobs(&mut s, &mut load);
        assert_eq!(s.latency(), 160);
        assert_eq!(s.delays_sent, bypassed);

        // The project goes: no delay is left.
        call(&mut s, "project.remove", json!({ "id": "song" }));
        assert!(s.delays_sent.is_empty());
        assert_eq!(s.latency(), 0);
    }

    #[test]
    fn inserts_load_on_the_main_thread_and_running_ones_stay() {
        let (mut s, mut r) = engine();
        call(&mut s, "project.set", json!({ "id": "song", "tone": true }));
        call(&mut s, "transport.play", json!({}));
        let full = peak(&mut r, &s, 4_800)[0];
        assert!(full > 0.05, "{full}");

        let loads = std::cell::RefCell::new(Vec::new());
        let mut dropped = Vec::new();
        let mut load = |l: &PluginLoad| {
            loads.borrow_mut().push(l.clone());
            if l.path.ends_with("broken.vst3") {
                return Err("it does not load".to_string());
            }
            let (loaded, flag) = times(0.5);
            dropped.push(flag);
            loaded
        };
        let v = set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "master",
                    "inserts": [insert("fx1", "C:/a.vst3")] }),
            &mut load,
        );
        assert_eq!(
            v["result"],
            json!({ "inserts": [{ "id": "fx1", "state": "running" }] })
        );
        let half = peak(&mut r, &s, 4_800)[0];
        assert!((half - full / 2.0).abs() < 0.01, "{half} of {full}");

        // fx1 stays as it runs; fx2 is loaded, bypassed; the state file is
        // for a new instance only.
        let mut fx1 = insert("fx1", "C:/a.vst3");
        fx1["state"] = json!("C:/blobs/x.state");
        let mut fx2 = insert("fx2", "C:/b.clap");
        fx2["plugin"] = json!("org.example.b");
        fx2["bypass"] = json!(true);
        let v = set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "master", "inserts": [fx1, fx2] }),
            &mut load,
        );
        assert_eq!(v["result"]["inserts"][1]["state"], "bypassed");
        let half2 = peak(&mut r, &s, 4_800)[0];
        assert!((half2 - half).abs() < 0.01, "{half2}");

        // Another plugin for fx1 replaces it; a plugin that fails is said.
        let v = set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "master",
                    "inserts": [insert("fx1", "C:/c.vst3"), insert("fx3", "C:/broken.vst3")] }),
            &mut load,
        );
        assert_eq!(v["result"]["inserts"][0]["state"], "running");
        assert_eq!(v["result"]["inserts"][1]["state"], "failed");
        assert_eq!(v["result"]["inserts"][1]["error"], "it does not load");
        let m = s.meters(Instant::now());
        assert_eq!(
            m["params"]["inserts"],
            json!({ "song": { "master": { "fx3": "failed" } } })
        );
        // The host's unsaved instances show by insert, the running ones only.
        assert_eq!(m["params"]["unsaved"], json!({}));
        let mut dirty: std::collections::BTreeSet<u64> = s.live_serials().into_iter().collect();
        dirty.insert(u64::MAX);
        s.set_unsaved(dirty);
        let m = s.meters(Instant::now());
        assert_eq!(
            m["params"]["unsaved"],
            json!({ "song": { "master": ["fx1"] } })
        );
        s.set_unsaved(Default::default());
        assert_eq!(s.meters(Instant::now())["params"]["unsaved"], json!({}));
        // The same again changes nothing (the failed one is not retried).
        let v = set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "master",
                    "inserts": [insert("fx1", "C:/c.vst3"), insert("fx3", "C:/broken.vst3")] }),
            &mut load,
        );
        assert_eq!(v["result"]["inserts"][1]["state"], "failed");
        // Nor when another insert of the chain changes.
        let mut bypassed = insert("fx1", "C:/c.vst3");
        bypassed["bypass"] = json!(true);
        let v = set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "master",
                    "inserts": [bypassed, insert("fx3", "C:/broken.vst3")] }),
            &mut load,
        );
        assert_eq!(v["result"]["inserts"][0]["state"], "bypassed");
        assert_eq!(v["result"]["inserts"][1]["state"], "failed");
        set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "master",
                    "inserts": [insert("fx1", "C:/c.vst3"), insert("fx3", "C:/broken.vst3")] }),
            &mut load,
        );

        let loads = loads.borrow().clone();
        let paths: Vec<_> = loads.iter().map(|l| l.path.clone()).collect();
        assert_eq!(
            paths,
            ["C:/a.vst3", "C:/b.clap", "C:/c.vst3", "C:/broken.vst3"].map(PathBuf::from)
        );
        assert_eq!(loads[0].state, StateFrom::Nothing);
        assert_eq!(loads[1].plugin.as_deref(), Some("org.example.b"));
        let live = s.live_serials();
        assert_eq!(live.len(), 1, "only the new fx1 runs: {live:?}");
        assert!(live.contains(&loads[2].serial));

        // Taken out: the audio thread gives the replaced ones back.
        set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "master", "inserts": [] }),
            &mut load,
        );
        let back = peak(&mut r, &s, 4_800)[0];
        assert!((back - full).abs() < 0.01, "{back}");
        s.meters(Instant::now());
        assert!(dropped.iter().all(|d| d.load(Ordering::Relaxed)));
        assert!(s.live_serials().is_empty());
    }

    #[test]
    fn a_part_gets_its_inserts_when_it_is_set_and_a_new_output_reloads_them() {
        let (mut s, _r) = engine();
        call(&mut s, "project.set", json!({ "id": "song" }));
        let loads = std::cell::RefCell::new(Vec::new());
        let mut load = |l: &PluginLoad| {
            loads.borrow_mut().push(l.clone());
            times(1.0).0
        };
        let mut fx = insert("eq", "C:/eq.vst3");
        fx["state"] = json!("C:/blobs/eq.state");
        fx["crumb"] = json!(7);
        let v = set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "part", "id": "bass", "inserts": [fx] }),
            &mut load,
        );
        assert_eq!(v["result"], json!({ "inserts": [], "waiting": true }));
        call(
            &mut s,
            "part.set",
            json!({ "project": "song", "id": "bass", "instrument": "bass", "notes": [] }),
        );
        run_jobs(&mut s, &mut load);
        assert_eq!(loads.borrow().len(), 1);
        assert_eq!(
            loads.borrow()[0].state,
            StateFrom::File(PathBuf::from("C:/blobs/eq.state"))
        );
        // The crumbs name it by the desktop's number.
        assert_eq!(loads.borrow()[0].crumb, 7);
        let first = loads.borrow()[0].serial;
        // A track's and a return's inserts take their slots.
        set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "track", "id": "a1",
                    "inserts": [insert("comp", "C:/comp.clap")] }),
            &mut load,
        );
        set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "return", "id": "rv",
                    "inserts": [insert("verb", "C:/verb.clap")] }),
            &mut load,
        );
        assert_eq!(s.tracks[0][0].as_deref(), Some("a1"));
        assert_eq!(s.returns[0][0].as_deref(), Some("rv"));
        assert_eq!(s.live_serials().len(), 3);

        // No output: the instances stay (live) until one comes.
        let held = s.live_serials();
        assert!(s.attach(None, DeviceInfo::default()).is_empty());
        assert!(s.take_jobs().is_empty());
        assert_eq!(s.live_serials(), held);
        let (tx, _rx) = crate::mix::channel(256);
        s.attach(Some(tx), info());
        loads.borrow_mut().clear();
        run_jobs(&mut s, &mut load);
        let again = loads.borrow().clone();
        assert_eq!(again.len(), 3, "every insert again");
        // Reloaded for the new output, it keeps its number.
        assert!(again.contains(&PluginLoad {
            serial: again[0].serial,
            crumb: 7,
            path: PathBuf::from("C:/eq.vst3"),
            plugin: None,
            state: StateFrom::Instance(first),
            warm_up: false,
        }));
        assert!(s.live_serials().is_disjoint(&held));

        // The part goes: its chain goes too; set again, it comes back.
        call(
            &mut s,
            "part.remove",
            json!({ "project": "song", "id": "bass" }),
        );
        assert_eq!(s.live_serials().len(), 2);
        // The track's slot stays while inserts name it.
        call(
            &mut s,
            "channel.remove",
            json!({ "project": "song", "kind": "track", "id": "a1" }),
        );
        assert_eq!(s.tracks[0][0].as_deref(), Some("a1"));
        set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "track", "id": "a1", "inserts": [] }),
            &mut load,
        );
        assert_eq!(s.tracks[0][0], None);
        // A return's slot too, and an emptied channel is not waiting.
        let v = set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "return", "id": "rv", "inserts": [] }),
            &mut load,
        );
        assert_eq!(v["result"], json!({ "inserts": [], "waiting": false }));
        assert_eq!(s.returns[0][0], None);
        // channel.remove keeps a return that inserts still name.
        set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "return", "id": "rv",
                    "inserts": [insert("verb", "C:/verb.clap")] }),
            &mut load,
        );
        call(
            &mut s,
            "channel.set",
            json!({ "project": "song", "kind": "return", "id": "rv" }),
        );
        call(
            &mut s,
            "channel.remove",
            json!({ "project": "song", "kind": "return", "id": "rv" }),
        );
        assert_eq!(s.returns[0][0].as_deref(), Some("rv"));
        // A send reaches a return that only inserts name, and leaves with it.
        call(
            &mut s,
            "channel.set",
            json!({ "project": "song", "kind": "track", "id": "a2", "sends": { "rv": 0 } }),
        );
        let a2 = FIRST_TRACK
            + s.tracks[0]
                .iter()
                .position(|t| t.as_deref() == Some("a2"))
                .unwrap();
        assert_eq!(s.channels_sent[0][a2].sends[0], 1.0);
        set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "return", "id": "rv", "inserts": [] }),
            &mut load,
        );
        assert_eq!(s.returns[0][0], None);
        assert_eq!(s.channels_sent[0][a2].sends[0], 0.0);
        set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "return", "id": "rv",
                    "inserts": [insert("verb", "C:/verb.clap")] }),
            &mut load,
        );
        assert_eq!(s.channels_sent[0][a2].sends[0], 1.0);
        call(&mut s, "project.remove", json!({ "id": "song" }));
        assert!(s.live_serials().is_empty());
    }

    #[test]
    fn an_insert_that_gives_nan_is_stopped_and_said() {
        let (mut s, mut r) = engine();
        call(&mut s, "project.set", json!({ "id": "song", "tone": true }));
        call(&mut s, "transport.play", json!({}));
        let v = set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "master",
                    "inserts": [insert("bad", "C:/bad.vst3")] }),
            &mut |_| times(f32::NAN).0,
        );
        assert_eq!(v["result"]["inserts"][0]["state"], "running");
        assert_eq!(peak(&mut r, &s, 512), [0.0, 0.0]);
        let m = s.meters(Instant::now());
        assert_eq!(
            m["params"]["inserts"],
            json!({ "song": { "master": { "bad": "stopped" } } })
        );
        assert_eq!(
            s.insert_answer(&json!(1), "song", "master", "")["result"]["inserts"][0]["state"],
            "stopped"
        );
        // Passed by from then on.
        assert!(peak(&mut r, &s, 4_800)[0] > 0.05);
    }

    /// A plugin that writes nothing.
    struct Lazy;

    impl Effect for Lazy {
        fn process(&mut self, _: [&[f32]; 2], _: [&mut [f32]; 2], _: bool) {}
    }

    #[test]
    fn a_plugin_that_writes_nothing_gives_silence() {
        let (mut s, mut r) = engine();
        call(&mut s, "project.set", json!({ "id": "song", "tone": true }));
        call(&mut s, "transport.play", json!({}));
        set_inserts(
            &mut s,
            json!({ "project": "song", "kind": "master",
                    "inserts": [insert("half", "C:/half.vst3"), insert("lazy", "C:/lazy.vst3")] }),
            &mut |l| {
                if l.path.ends_with("half.vst3") {
                    return times(0.5).0;
                }
                Ok(Loaded {
                    effect: Box::new(Lazy),
                    state_error: None,
                    latency: 0,
                })
            },
        );
        // Not what the insert before it wrote.
        assert_eq!(peak(&mut r, &s, 4_800), [0.0, 0.0]);
    }

    #[test]
    fn insert_set_and_insert_editor_check_their_params() {
        let (mut s, _r) = engine();
        call(&mut s, "project.set", json!({ "id": "song" }));
        let good = json!({ "project": "song", "kind": "track", "id": "a1",
                           "inserts": [insert("fx", "C:/a.vst3")] });
        let nine: Vec<Value> = (0..9)
            .map(|i| insert(&format!("f{i}"), "C:/a.vst3"))
            .collect();
        for bad in [
            json!({ "project": "other", "kind": "master", "inserts": [] }),
            json!({ "project": "song", "kind": "bus", "id": "x", "inserts": [] }),
            json!({ "project": "song", "kind": "track", "inserts": [] }),
            json!({ "project": "song", "kind": "master" }),
            json!({ "project": "song", "kind": "master", "inserts": nine }),
            json!({ "project": "song", "kind": "master",
                    "inserts": [insert("fx", "a"), insert("fx", "b")] }),
            json!({ "project": "song", "kind": "master", "inserts": [{ "id": "fx" }] }),
            json!({ "project": "song", "kind": "master",
                    "inserts": [{ "id": "fx", "path": "a", "bypass": 1 }] }),
        ] {
            let line = json!({ "jsonrpc": "2.0", "id": 3, "method": "insert.set", "params": bad });
            match s.handle(&line.to_string()) {
                Reply::Answer(v) => assert_eq!(v["error"]["code"], -32602, "{bad}"),
                other => panic!("{bad}: {other:?}"),
            }
        }
        set_inserts(&mut s, good, &mut |_| times(1.0).0);
        let serial = *s.live_serials().first().unwrap();
        let line = json!({ "jsonrpc": "2.0", "id": 4, "method": "insert.editor",
            "params": { "project": "song", "kind": "track", "id": "a1", "insert": "fx",
                        "open": true, "title": "Gain — a1" } });
        assert_eq!(
            s.handle(&line.to_string()),
            Reply::Editor {
                id: json!(4),
                serial,
                open: true,
                title: "Gain — a1".into(),
                who: json!({ "project": "song", "kind": "track", "id": "a1", "insert": "fx" }),
            }
        );
        assert_eq!(
            editor_notice(&json!({ "project": "song", "kind": "master", "insert": "fx" }))["params"],
            json!({ "project": "song", "kind": "master", "insert": "fx", "open": false })
        );
        let line = json!({ "jsonrpc": "2.0", "id": 5, "method": "insert.editor",
            "params": { "project": "song", "kind": "track", "id": "a1", "insert": "nope",
                        "open": true } });
        match s.handle(&line.to_string()) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32602),
            other => panic!("{other:?}"),
        }
        // D7-3b: a running insert's state goes to the file named.
        let line = json!({ "jsonrpc": "2.0", "id": 6, "method": "insert.state",
            "params": { "project": "song", "kind": "track", "id": "a1", "insert": "fx",
                        "path": "C:/t/s.bin", "of": { "path": "C:/a.vst3" } } });
        assert_eq!(
            s.handle(&line.to_string()),
            Reply::State {
                id: json!(6),
                serial,
                path: PathBuf::from("C:/t/s.bin"),
                keep: false,
            }
        );
        for bad in [
            json!({ "project": "song", "kind": "track", "id": "a1", "insert": "fx" }),
            json!({ "project": "song", "kind": "track", "id": "a1", "insert": "nope",
                    "path": "C:/t/s.bin" }),
            json!({ "project": "song", "kind": "track", "id": "a1", "insert": "fx",
                    "path": "C:/t/s.bin", "of": { "path": "C:/b.vst3" } }),
            json!({ "project": "song", "kind": "track", "id": "a1", "insert": "fx",
                    "path": "C:/t/s.bin", "of": { "path": "C:/a.vst3", "plugin": "x" } }),
        ] {
            let line =
                json!({ "jsonrpc": "2.0", "id": 7, "method": "insert.state", "params": bad });
            match s.handle(&line.to_string()) {
                Reply::Answer(v) => assert_eq!(v["error"]["code"], -32602, "{bad}"),
                other => panic!("{bad}: {other:?}"),
            }
        }
        // Without an output nothing is kept.
        let (mut s, _) = engine();
        call(&mut s, "project.set", json!({ "id": "song" }));
        s.attach(None, DeviceInfo::default());
        let line = json!({ "jsonrpc": "2.0", "id": 3, "method": "insert.set",
            "params": { "project": "song", "kind": "master", "inserts": [] } });
        match s.handle(&line.to_string()) {
            Reply::Answer(v) => assert_eq!(v["error"]["code"], -32001),
            other => panic!("{other:?}"),
        }
    }
}

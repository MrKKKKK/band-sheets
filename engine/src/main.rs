// No console window in release builds (the app reads the pipes; the desktop
// also starts it with CREATE_NO_WINDOW).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! `ice-engine`: started by the desktop app (Tauri sidecar), optionally with
//! `--audio <json>` (the saved audio settings, as `audio.open` takes them).
//!
//! Two other ways to run it, each answering one line on stdout and exiting
//! (D7-2, docs/mix-design.md §3; the desktop runs them apart, as loading an
//! unknown plugin may crash or hang): `--list <json array of folders>` lists
//! the plugin files there without loading any (`plugin_files`), `--scan
//! <file>` loads one and says what it offers (`plugin::scan_answer`).
//! `--render <rate>` (#328, docs/export-design.md) is a run of its own that
//! writes one song to a file (`render.start`): no sound card, the renderer
//! on a thread of its own ([`Offline`]).
//! JSON-RPC on stdin / stdout, one message per line; logs on stderr. It
//! exits when stdin closes, so it never outlives the app.
//!
//! The main thread owns the output (a `cpal` stream may not move between
//! threads): it handles each line, and between lines reopens an output
//! that went away (the chosen one, else the default) every
//! [`REOPEN_EVERY`], telling the app with `engine.device`. Clips are read
//! on the loader thread, one at a time (`clip.peaks` files on a thread of
//! their own), without the server's lock (the
//! meters must keep coming). The input's stream lives here too (also
//! !Send): one for everything that listens to it (`Input`, D8-1), a take
//! (its writer is a thread of its own, `record::Recorder`), the loopback
//! measurement (a `record::Collector`) and the level, open while one of
//! them needs it and reopened like the output when it went away. In
//! exclusive mode (#257) it opens on a thread of its own: what needs it
//! waits in a queue meanwhile, the loop goes on.

use std::collections::VecDeque;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ice_engine::exclusive::Exclusive;
use ice_engine::export::{Fault, Job, Watch, Written};
use ice_engine::host::{Host, run_loads};
use ice_engine::input::{InputControls, InputFault, InputInfo};
use ice_engine::mix::{Controls, Renderer, Shared};
use ice_engine::record::{Ended, Recorder, TakeFile};
use ice_engine::send::LiveWant;
use ice_engine::server::{
    AudioSettings, DeviceInfo, Load, Reply, Server, Waiting, editor_notice, failure, input_failure,
    measure_answer, result, take_answer,
};

const RING: usize = 1024;
/// How long the audio thread has to let the SYNCROOM bridge go.
const BRIDGE_CLOSE: Duration = Duration::from_secs(1);
const REOPEN_EVERY: Duration = Duration::from_secs(1);
/// How often the main loop idles while plugins are loaded (their editors'
/// windows, their main-thread callbacks).
const PLUGIN_IDLE: Duration = Duration::from_millis(15);

/// Loads the plugins the server's chains wait for, holding no lock (the
/// meters go on meanwhile), then puts each chain in place.
fn run_jobs(server: &Mutex<Server>, host: &mut Host) {
    loop {
        let jobs = server.lock().unwrap_or_else(|e| e.into_inner()).take_jobs();
        if jobs.is_empty() {
            return;
        }
        for job in jobs {
            let loaded = run_loads(host, &job);
            server
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .chain_ready(job, loaded);
        }
    }
}

/// Closes the SYNCROOM bridge that is to go, then loads the one wanted
/// (D8-1): never two at once. Holds no lock while it waits or loads.
fn run_send(server: &Mutex<Server>, host: &mut Host) -> Vec<serde_json::Value> {
    let lock = || server.lock().unwrap_or_else(|e| e.into_inner());
    let mut closed = Vec::new();
    let Some(job) = lock().take_send_job() else {
        return closed;
    };
    if let Some(old) = job.old {
        // The audio thread fades it out, then gives it back.
        let until = Instant::now() + BRIDGE_CLOSE;
        loop {
            let live = {
                let mut s = lock();
                s.empty_trash();
                s.live_serials()
            };
            closed.extend(host.collect(&|serial| live.contains(&serial)));
            if !host.holds(old) {
                lock().send_closed();
                break;
            }
            if Instant::now() >= until {
                if let Some(load) = job.load {
                    lock().send_ready(load.serial, Err("the last bridge did not close".into()));
                }
                return closed;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    if let Some(load) = job.load {
        let loaded = host.load(&load, job.rate);
        lock().send_ready(load.serial, loaded);
    }
    closed
}

/// This engine writes a file (`--render`).
static WRITES_FILE: AtomicBool = AtomicBool::new(false);
/// Nobody reads what such an engine says any more: the main loop ends.
static APP_GONE: AtomicBool = AtomicBool::new(false);

fn write_line(out: &Mutex<std::io::Stdout>, value: &serde_json::Value) {
    let mut out = out.lock().unwrap_or_else(|e| e.into_inner());
    if writeln!(out, "{value}").and_then(|()| out.flush()).is_err() {
        // The app is gone. An engine writing a file leaves through the main
        // loop, which removes what is not finished.
        if WRITES_FILE.load(Ordering::Relaxed) {
            APP_GONE.store(true, Ordering::Relaxed);
        } else {
            std::process::exit(0);
        }
    }
}

/// What the peaks thread is asked.
enum Look {
    Peaks(serde_json::Value, PathBuf),
    Level {
        id: serde_json::Value,
        path: PathBuf,
        start: u64,
        len: u64,
    },
}

/// Reads `clip.peaks` and `clip.level` files as they come (`Reply::Peaks`), on a thread of
/// their own so a long take never delays a clip. A file read for an
/// earlier request is answered from what the server kept.
fn spawn_peaks(server: Arc<Mutex<Server>>, out: Arc<Mutex<std::io::Stdout>>) -> mpsc::Sender<Look> {
    let (tx, rx) = mpsc::channel::<Look>();
    std::thread::spawn(move || {
        for look in rx {
            let (id, path) = match look {
                Look::Peaks(id, path) => (id, path),
                Look::Level {
                    id,
                    path,
                    start,
                    len,
                } => {
                    let level = ice_engine::clip::level(&path, start, len);
                    write_line(&out, &ice_engine::server::level_answer(&id, level));
                    continue;
                }
            };
            let kept = server
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .kept_peaks(&id, &path);
            let answer = kept.unwrap_or_else(|| {
                let read = ice_engine::peaks::compute(&path);
                server
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .peaks_read(&id, path, read)
            });
            write_line(&out, &answer);
        }
    });
    tx
}

/// Measures `loudness.measure` jobs one after another (seconds for a long
/// song: never in the way of a line, and never two at once).
fn spawn_loudness(
    server: Arc<Mutex<Server>>,
    out: Arc<Mutex<std::io::Stdout>>,
) -> mpsc::Sender<(serde_json::Value, ice_engine::measure::Job)> {
    let (tx, rx) = mpsc::channel::<(serde_json::Value, ice_engine::measure::Job)>();
    std::thread::spawn(move || {
        for (id, job) in rx {
            let answer = ice_engine::server::loudness_answer(&id, &job.run());
            server
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .loudness_done();
            write_line(&out, &answer);
        }
    });
    tx
}

/// Reads clips as they come (`Reply::Load`, and those `attach` gives back),
/// then hands them to the server, which answers.
fn spawn_loader(
    server: Arc<Mutex<Server>>,
    out: Arc<Mutex<std::io::Stdout>>,
) -> mpsc::Sender<Load> {
    let (tx, rx) = mpsc::channel::<Load>();
    std::thread::spawn(move || {
        for load in rx {
            let source = server
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .source(&load);
            let audio = source.map(|source| load.run(source));
            let answer = server
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .loaded(load, audio);
            if let Some(answer) = answer {
                write_line(&out, &answer);
            }
        }
    });
    tx
}

/// The settings given on the command line (`--audio <json>`); anything
/// unreadable is the default.
fn settings_from_args() -> AudioSettings {
    arg("--audio")
        .and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok())
        .and_then(|v| v.as_object().and_then(|o| AudioSettings::from_json(o).ok()))
        .unwrap_or_default()
}

/// What follows `flag` on the command line.
fn arg(flag: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    let at = args.iter().position(|a| a == flag)?;
    args.get(at + 1).cloned()
}

/// A crash ends the process at once, without Windows' box or its wait, and
/// the calls into plugins are marked in the slots the desktop made
/// (`--crumbs <name>`, D7-3b), so it reads which plugin it was.
#[cfg(all(feature = "crumbs", windows))]
fn guard_plugins() {
    use windows_sys::Win32::System::Diagnostics::Debug::{
        SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SetErrorMode,
    };
    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX) };
    if let Some(name) = arg("--crumbs") {
        match ice_engine::shared::SharedCrumbs::open(&name) {
            Ok(shared) => {
                shared.share();
            }
            Err(e) => eprintln!("ice-engine: {e}"),
        }
    }
}

#[cfg(not(all(feature = "crumbs", windows)))]
fn guard_plugins() {}

/// How often the render thread takes what was sent while it waits.
const TAKE_EVERY: Duration = Duration::from_millis(2);

/// In place of the sound card in an engine that writes a file (`--render`):
/// a thread with the renderer, which takes what is sent and then writes the
/// one file. Dropped, it stops (what is not finished is removed).
struct Offline {
    watch: Arc<Watch>,
    jobs: Option<mpsc::Sender<Job>>,
    done: mpsc::Receiver<Result<Written, Fault>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Offline {
    fn start(rate: u32, shared: Arc<Shared>, watch: Arc<Watch>) -> (Self, Controls, DeviceInfo) {
        let (tx, rx) = ice_engine::mix::channel(RING);
        let (jobs, wanted) = mpsc::channel::<Job>();
        let (say_done, done) = mpsc::channel();
        let its_watch = watch.clone();
        let thread = std::thread::spawn(move || {
            let mut renderer = Renderer::new(rate, 2, rx, shared).to_file();
            loop {
                match wanted.recv_timeout(TAKE_EVERY) {
                    Ok(job) => {
                        let _ = say_done.send(job.run(&mut renderer, rate, &its_watch));
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => renderer.take_commands(),
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                }
            }
        });
        let info = DeviceInfo {
            host: "file".into(),
            device: "file".into(),
            sample_rate: rate,
            channels: 2,
            format: "f32".into(),
            ..Default::default()
        };
        let offline = Self {
            watch,
            jobs: Some(jobs),
            done,
            thread: Some(thread),
        };
        (offline, tx, info)
    }
}

impl Drop for Offline {
    fn drop(&mut self) {
        self.watch.cancel.store(true, Ordering::Relaxed);
        self.jobs = None;
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// VST3 plugins expect a single-threaded COM apartment on the main thread;
/// opening a sound card makes it one, here nothing does.
#[cfg(all(feature = "plugins", windows))]
fn apartment() {
    use windows_sys::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};
    // SAFETY: the main thread, before anything uses COM; never undone, as
    // the process ends with it.
    unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) };
}

#[cfg(not(all(feature = "plugins", windows)))]
fn apartment() {}

/// The sound card side, kept on the main thread.
struct Output {
    /// Instead of a sound card.
    offline: Option<Offline>,
    #[cfg(feature = "device")]
    stream: Option<cpal::Stream>,
    shared: Arc<Shared>,
}

/// The input's one stream, open while something listens to it.
struct InputLine {
    /// The live input the audio thread reads from this stream.
    live: Option<LiveWant>,
    _stream: InputStream,
    controls: InputControls,
    rate: u32,
    channels: u16,
    exclusive: bool,
    /// `{inputRate, input, inputId, fallback}`.
    info: serde_json::Value,
}

/// Held only to keep the input open.
#[allow(dead_code)]
enum InputStream {
    #[cfg(feature = "device")]
    Shared(cpal::Stream),
    Exclusive(Exclusive),
}

impl InputLine {
    fn new(stream: InputStream, info: InputInfo, controls: InputControls) -> Self {
        Self {
            live: None,
            _stream: stream,
            controls,
            rate: info.sample_rate,
            channels: info.channels,
            exclusive: info.exclusive,
            info: serde_json::json!({
                "inputRate": info.sample_rate,
                "input": info.device,
                "inputId": info.input_id,
                "fallback": info.fallback,
            }),
        }
    }
}

/// How long the input's callback has to let go of a capture (it runs
/// every ~10 ms; longer = the device is gone).
const CAPTURE_END: Duration = Duration::from_millis(500);

/// How long an exclusive input is tried while another app has it: the
/// first try already puts out one that shares it (~1 s).
const PATIENCE: Duration = Duration::from_secs(2);

struct Opening {
    input: Exclusive,
    /// Something waits for it (or it is the first try): its failure is
    /// said, not only tried again.
    patient: bool,
}

/// What holds the transport among what waits for the input.
fn waits_for_input(waiting: &VecDeque<Reply>) -> Option<Waiting> {
    waiting.iter().find_map(|w| match w {
        Reply::RecordStart { .. } => Some(Waiting::Take),
        Reply::Measure(_) => Some(Waiting::Measurement),
        _ => None,
    })
}

/// Whether the input can be used now.
enum Ready {
    Open,
    /// It is opening: ask again once [`Input::opening`] ended.
    Wait,
    Failed(InputFault),
}

struct Input {
    line: Option<InputLine>,
    opening: Option<Opening>,
    /// Why the last patient opening failed, for what waited for it.
    failed: Option<InputFault>,
    /// An opening given up that still lets go of its device.
    leaving: Option<std::thread::JoinHandle<()>>,
    shared: Arc<Shared>,
    last_try: Instant,
}

impl Input {
    fn close(&mut self) {
        self.line = None;
        if let Some(opening) = self.opening.take() {
            self.leave(opening);
        }
        self.shared.input_lost.store(false, Ordering::Relaxed);
    }

    fn leave(&mut self, opening: Opening) {
        self.leaving = opening.input.leave();
    }

    /// Starts opening `settings`' input in exclusive mode.
    fn start(&mut self, settings: &AudioSettings, patient: bool) {
        self.line = None;
        self.last_try = Instant::now();
        self.opening = Some(Opening {
            input: Exclusive::open(
                settings.input.clone(),
                if patient { PATIENCE } else { Duration::ZERO },
                self.shared.clone(),
                self.leaving.take(),
            ),
            patient,
        });
    }

    /// Takes what an exclusive opening gave.
    fn poll(&mut self) {
        let Some(answer) = self.opening.as_ref().and_then(|o| o.input.answer()) else {
            return;
        };
        let opening = self.opening.take().expect("opening");
        match answer {
            // It opened and went away at once: said, never tried without end.
            Ok(_) if self.shared.input_lost.load(Ordering::Relaxed) => {
                self.gave_up(opening, InputFault::Other("the input stopped".into()));
            }
            Ok((info, controls)) => {
                let stream = InputStream::Exclusive(opening.input);
                self.line = Some(InputLine::new(stream, info, controls));
            }
            Err(why) => self.gave_up(opening, why),
        }
    }

    fn gave_up(&mut self, opening: Opening, why: InputFault) {
        eprintln!("ice-engine: input: {why}");
        self.shared.input_lost.store(true, Ordering::Relaxed);
        self.last_try = Instant::now();
        if opening.patient {
            self.failed = Some(why);
        }
        self.leave(opening);
    }

    /// The stream for `settings`: the open one, unless it went away. A
    /// shared one opens here, an exclusive one on its thread.
    fn ready(&mut self, settings: &AudioSettings) -> Ready {
        if let Some(why) = &self.failed {
            return Ready::Failed(why.clone());
        }
        if self.shared.input_lost.load(Ordering::Relaxed) {
            self.line = None;
        }
        if self.line.is_some() {
            return Ready::Open;
        }
        if settings.exclusive_input {
            if self.opening.is_none() {
                self.start(settings, true);
            }
            return Ready::Wait;
        }
        self.last_try = Instant::now();
        // An exclusive one given up may still hold the device.
        if let Some(leaving) = self.leaving.take() {
            let _ = leaving.join();
        }
        match open_line(settings, &self.shared) {
            Ok(line) => {
                self.line = Some(line);
                Ready::Open
            }
            Err(why) => Ready::Failed(InputFault::Other(why)),
        }
    }

    /// While something listens: opens the stream again when it went away
    /// (or could not be opened), every [`REOPEN_EVERY`].
    fn keep_open(&mut self, settings: &AudioSettings) {
        let lost = self.shared.input_lost.load(Ordering::Relaxed);
        if self.opening.is_some()
            || self.line.is_some() && !lost
            || lost && self.last_try.elapsed() < REOPEN_EVERY
        {
            return;
        }
        if settings.exclusive_input {
            self.start(settings, !lost);
        } else if let Ready::Failed(why) = self.ready(settings) {
            eprintln!("ice-engine: input: {why}");
            self.shared.input_lost.store(true, Ordering::Relaxed);
        }
    }

    /// Captures the channels of `takes` (from 1) of the open stream from now
    /// on; a channel it does not have is a fault, but see
    /// [`input_channels`](ice_engine::record::input_channels).
    fn capture(&mut self, takes: &[Vec<u16>]) -> Result<Captured, InputFault> {
        let shared = self.shared.clone();
        let Some(line) = &mut self.line else {
            return Err(InputFault::Other("the input is not open".into()));
        };
        let (takes, fallback) =
            ice_engine::record::input_channels(takes, line.channels, !line.exclusive)
                .map_err(InputFault::NoChannel)?;
        let indexes: Box<[usize]> = (takes.iter().flatten())
            .map(|&c| usize::from(c) - 1)
            .collect();
        shared.reset_recording();
        let (sink, source) = ice_engine::record::input_ring(line.rate, indexes.len(), shared);
        if !line.controls.capture(sink, indexes) {
            self.line = None;
            return Err(InputFault::Other("the input stopped".into()));
        }
        Ok(Captured {
            source,
            rate: line.rate,
            info: line.info.clone(),
            takes,
            fallback,
        })
    }

    /// Gives the audio thread the live input it should have from the open
    /// stream (another one, another output or other channels: a new ring).
    fn sync_live(&mut self, server: &Mutex<Server>) {
        let mut server = server.lock().unwrap_or_else(|e| e.into_inner());
        let want = server.live_want();
        let Some(line) = &mut self.line else {
            // Also while the input is away: the old reader would only run dry.
            if server.has_live() {
                server.set_live(None);
            }
            return;
        };
        if want == line.live {
            return;
        }
        let Some(live) = want else {
            line.controls.live(None);
            server.set_live(None);
            line.live = None;
            return;
        };
        // A channel the device does not have stays silent.
        let channels = live.channels.map(|c| {
            c.filter(|c| *c <= line.channels)
                .map(|c| usize::from(c) - 1)
        });
        let (sink, reader) = ice_engine::live::live_ring(line.rate, live.rate, channels);
        if server.set_live(Some(reader)) && line.controls.live(Some(sink)) {
            line.live = want;
        }
    }

    /// Ends the capture: nothing more comes into its ring after this.
    fn end_capture(&mut self) {
        if let Some(line) = &mut self.line
            && !line.controls.end_capture(CAPTURE_END)
        {
            self.line = None;
        }
    }
}

#[cfg(feature = "device")]
fn open_line(settings: &AudioSettings, shared: &Arc<Shared>) -> Result<InputLine, String> {
    let (stream, info, controls) = ice_engine::device::open_input(settings, shared.clone())?;
    Ok(InputLine::new(InputStream::Shared(stream), info, controls))
}

#[cfg(not(feature = "device"))]
fn open_line(_: &AudioSettings, _: &Arc<Shared>) -> Result<InputLine, String> {
    Err("built without the device feature".into())
}

/// What comes of the input from now on ([`Input::capture`]).
struct Captured {
    /// The channels of `takes`, one after another.
    source: ice_engine::record::InputSource,
    rate: u32,
    /// What the input is: `{inputRate, input, inputId, fallback}`.
    info: serde_json::Value,
    /// The channels each take gets.
    takes: Vec<Vec<u16>>,
    /// They are not the ones asked for.
    fallback: bool,
}

/// A loopback measurement waiting for its clicks.
struct Measuring {
    collector: ice_engine::record::Collector,
    id: serde_json::Value,
    input: serde_json::Value,
    since: Instant,
}

/// A measurement gives up when the input gives nothing for this long …
const MEASURE_NO_INPUT: Duration = Duration::from_secs(5);
/// … or when its clicks are not done after this long.
const MEASURE_LIMIT: Duration = Duration::from_secs(15);
/// What a measurement keeps of the input (it takes ~5 s).
const MEASURE_KEEP_SECONDS: u64 = 15;

/// Starts writing `takes` (their channels become the ones recorded); what
/// the input is (`{inputRate, input, inputId, fallback, channelFallback,
/// takes: [{channels}]}`).
fn start_takes(
    input: &mut Input,
    takes: &mut [TakeFile],
    on_end: impl FnOnce(Ended) + Send + 'static,
) -> Result<(Recorder, serde_json::Value), InputFault> {
    let wanted: Vec<Vec<u16>> = takes.iter().map(|t| t.channels.clone()).collect();
    let captured = input.capture(&wanted)?;
    for (take, channels) in takes.iter_mut().zip(captured.takes) {
        take.channels = channels;
    }
    let mut info = captured.info;
    info["channelFallback"] = captured.fallback.into();
    info["takes"] = takes
        .iter()
        .map(|t| serde_json::json!({ "channels": t.channels }))
        .collect();
    let started = Recorder::start(
        takes,
        captured.rate,
        captured.source,
        input.shared.clone(),
        ice_engine::record::MAX_SECONDS,
        on_end,
    );
    match started {
        Ok(recorder) => Ok((recorder, info)),
        Err(why) => {
            input.end_capture();
            Err(InputFault::Other(why))
        }
    }
}

fn remove_files(takes: &[TakeFile]) {
    for take in takes {
        let _ = std::fs::remove_file(&take.path);
    }
}

/// The PC's memory in bytes, when it says.
#[cfg(all(feature = "device", windows))]
fn memory() -> Option<u64> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: a live struct that says its own size.
    unsafe { GlobalMemoryStatusEx(&mut status) }.ok()?;
    Some(status.ullTotalPhys)
}

#[cfg(not(all(feature = "device", windows)))]
fn memory() -> Option<u64> {
    None
}

impl Output {
    /// Closes the output in use and opens one for `settings`: the ring's
    /// sending end and what was opened (or why nothing was).
    fn open(&mut self, settings: &AudioSettings) -> (Option<Controls>, DeviceInfo) {
        let (tx, rx) = ice_engine::mix::channel(RING);
        #[cfg(feature = "device")]
        {
            self.stream = None;
            match ice_engine::device::open(settings, rx, self.shared.clone()) {
                Ok((stream, info)) => {
                    self.stream = Some(stream);
                    (Some(tx), info)
                }
                Err(e) => (
                    None,
                    DeviceInfo {
                        error: Some(e),
                        ..Default::default()
                    },
                ),
            }
        }
        #[cfg(not(feature = "device"))]
        {
            let _ = (settings, rx, &self.shared);
            drop(tx);
            (
                None,
                DeviceInfo {
                    error: Some("built without the device feature".into()),
                    ..Default::default()
                },
            )
        }
    }

    fn devices() -> serde_json::Value {
        #[cfg(feature = "device")]
        {
            ice_engine::device::list()
        }
        #[cfg(not(feature = "device"))]
        {
            serde_json::json!({ "outputs": [], "inputs": [] })
        }
    }
}

/// `--list` / `--scan`: answers one line and exits; false for a normal run.
fn plugin_command() -> bool {
    let args: Vec<String> = std::env::args().collect();
    let answer = match (args.get(1).map(String::as_str), args.get(2)) {
        (Some("--list"), Some(json)) => {
            let roots: Vec<PathBuf> = serde_json::from_str::<Vec<String>>(json)
                .unwrap_or_default()
                .into_iter()
                .map(PathBuf::from)
                .collect();
            ice_engine::plugin_files::list_answer(&roots)
        }
        (Some("--scan"), Some(path)) => scan_answer(std::path::Path::new(path)),
        _ => return false,
    };
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{answer}").and_then(|()| out.flush());
    true
}

#[cfg(all(feature = "plugins", windows))]
fn scan_answer(path: &std::path::Path) -> serde_json::Value {
    // A plugin that crashes while scanned ends this process at once: no
    // Windows Error Reporting box or wait (the desktop reads the exit code).
    use windows_sys::Win32::System::Diagnostics::Debug::{
        SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SetErrorMode,
    };
    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX) };
    ice_engine::plugin::scan_answer(path)
}

#[cfg(not(all(feature = "plugins", windows)))]
fn scan_answer(_path: &std::path::Path) -> serde_json::Value {
    serde_json::json!({ "error": "this engine has no plugin support" })
}

/// `--import <file> <wav>` (D12): `{"progress": 0…1}` lines, then
/// `{"done": …}` or `{"error": {reason, message}}`. False for another run.
fn import_command() -> bool {
    // Any file name, also one that is no Unicode.
    let mut args = std::env::args_os().skip(1);
    if args.next().is_none_or(|a| a != "--import") {
        return false;
    }
    let (Some(input), Some(output)) = (args.next(), args.next()) else {
        eprintln!("ice-engine: --import takes a file and the WAV to write");
        std::process::exit(2);
    };
    let say = |line: &serde_json::Value| {
        let mut out = std::io::stdout();
        writeln!(out, "{line}").and_then(|()| out.flush()).is_ok()
    };
    let answer = import_answer(&PathBuf::from(input), &PathBuf::from(&output), &mut |p| {
        say(&serde_json::json!({ "progress": p }))
    });
    // Nobody there any more: the file is nobody's.
    if !say(&answer) && answer["done"].is_object() {
        let _ = std::fs::remove_file(output);
    }
    true
}

#[cfg(feature = "import")]
fn import_answer(
    input: &std::path::Path,
    output: &std::path::Path,
    progress: &mut dyn FnMut(f64) -> bool,
) -> serde_json::Value {
    match ice_engine::import::import(input, output, progress) {
        Ok(done) => serde_json::json!({ "done": done.to_json() }),
        Err(e) => serde_json::json!({ "error": { "reason": e.reason, "message": e.message } }),
    }
}

#[cfg(not(feature = "import"))]
fn import_answer(
    _input: &std::path::Path,
    _output: &std::path::Path,
    _progress: &mut dyn FnMut(f64) -> bool,
) -> serde_json::Value {
    serde_json::json!({ "error": { "reason": "unsupported", "message": "this engine reads no files" } })
}

fn main() {
    // First the one that takes any file name: the other reads them as text.
    if import_command() || plugin_command() {
        return;
    }
    guard_plugins();
    let render_rate = match arg("--render").map(|v| v.parse::<u32>()) {
        None => None,
        Some(Ok(rate)) if (8_000..=384_000).contains(&rate) => Some(rate),
        Some(_) => {
            eprintln!("ice-engine: --render takes a sample rate");
            std::process::exit(2);
        }
    };
    let mut settings = settings_from_args();
    let shared = Arc::new(Shared::default());
    let mut output = Output {
        #[cfg(feature = "device")]
        stream: None,
        shared: shared.clone(),
        offline: None,
    };
    let mut server = if let Some(rate) = render_rate {
        WRITES_FILE.store(true, Ordering::Relaxed);
        apartment();
        let watch = Arc::new(Watch::default());
        let (offline, tx, info) = Offline::start(rate, shared.clone(), watch.clone());
        output.offline = Some(offline);
        Server::new(Some(tx), shared.clone(), info).offline(watch)
    } else {
        let (tx, info) = output.open(&settings);
        Server::new(tx, shared.clone(), info)
    };
    server.set_clip_bytes(ice_engine::clip::clip_bytes(memory()));
    let server = Arc::new(Mutex::new(server));
    let out = Arc::new(Mutex::new(std::io::stdout()));

    {
        let (server, out) = (server.clone(), out.clone());
        std::thread::spawn(move || {
            loop {
                let hz = server.lock().unwrap_or_else(|e| e.into_inner()).meters_hz();
                if hz == 0 {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                }
                std::thread::sleep(Duration::from_secs_f64(1.0 / f64::from(hz)));
                let meters = server
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .meters(Instant::now());
                write_line(&out, &meters);
            }
        });
    }

    let loader = spawn_loader(server.clone(), out.clone());
    let peaks = spawn_peaks(server.clone(), out.clone());
    let loudness = spawn_loudness(server.clone(), out.clone());
    let reload = |loads: Vec<Load>| {
        for load in loads {
            let _ = loader.send(load);
        }
    };

    // Lines from the app; the channel closes with stdin.
    let (lines_tx, lines) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if lines_tx.send(line).is_err() {
                break;
            }
        }
    });

    let mut recording: Option<Recorder> = None;
    let mut input = Input {
        line: None,
        opening: None,
        failed: None,
        leaving: None,
        shared: shared.clone(),
        last_try: Instant::now(),
    };
    // The settings page shows the input's level.
    let mut monitoring = false;
    let mut measuring: Option<Measuring> = None;
    // What needs the input while it opens (exclusive mode).
    let mut waiting: VecDeque<Reply> = VecDeque::new();
    let mut last_try = Instant::now();
    let mut host = if render_rate.is_some() {
        Host::offline()
    } else {
        Host::new()
    };
    // The `render.start` to answer.
    let mut rendering: Option<serde_json::Value> = None;
    'run: loop {
        let wait = if rendering.is_some()
            || measuring.is_some()
            || input.opening.is_some()
            || !waiting.is_empty()
        {
            Duration::from_millis(20)
        } else if host.busy() {
            PLUGIN_IDLE
        } else {
            Duration::from_millis(250)
        };
        let mut line = match lines.recv_timeout(wait) {
            Ok(line) => Some(line),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        if APP_GONE.load(Ordering::Relaxed) {
            break;
        }
        // First what waited for the input, if it opened (or did not).
        input.poll();
        let mut todo = if input.opening.is_none() {
            std::mem::take(&mut waiting)
        } else {
            VecDeque::new()
        };
        loop {
            let reply = if let Some(reply) = todo.pop_front() {
                reply
            } else {
                // Said to everything that waited; the next one tries again.
                input.failed = None;
                let Some(line) = line.take() else { break };
                let line = line.trim();
                if line.is_empty() {
                    break;
                }
                let mut s = server.lock().unwrap_or_else(|e| e.into_inner());
                // What waited may just have been answered.
                s.set_waiting(waits_for_input(&waiting));
                s.handle(line)
            };
            match reply {
                Reply::Answer(v) => write_line(&out, &v),
                Reply::Nothing => {}
                Reply::Shutdown(v) => {
                    write_line(&out, &v);
                    break 'run;
                }
                Reply::Crash => std::process::abort(),
                Reply::Hang => {
                    // Holding the server keeps the meters thread from sending.
                    let _held = server.lock().unwrap_or_else(|e| e.into_inner());
                    loop {
                        std::thread::sleep(Duration::from_secs(3600));
                    }
                }
                Reply::Devices(id) => write_line(&out, &result(&id, Output::devices())),
                Reply::Load(load) => reload(vec![load]),
                Reply::Insert {
                    id,
                    project,
                    kind,
                    name,
                } => {
                    run_jobs(&server, &mut host);
                    let answer = server
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert_answer(&id, &project, kind, &name);
                    write_line(&out, &answer);
                }
                Reply::Send(id) => {
                    for who in run_send(&server, &mut host) {
                        write_line(&out, &editor_notice(&who));
                    }
                    let answer = server
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .send_answer(&id);
                    write_line(&out, &answer);
                }
                Reply::Editor {
                    id,
                    serial,
                    open,
                    title,
                    who,
                } => {
                    let answer = match host.editor(serial, open, &title, who) {
                        Ok(()) => {
                            result(&id, serde_json::json!({ "open": host.editor_open(serial) }))
                        }
                        Err(why) => failure(&id, why),
                    };
                    write_line(&out, &answer);
                }
                Reply::State {
                    id,
                    serial,
                    path,
                    keep,
                } => {
                    let state = if keep {
                        host.read_state(serial)
                    } else {
                        host.save_state(serial)
                    };
                    let answer = match state.map(|bytes| write_state(&path, &bytes)) {
                        Ok(Ok(bytes)) => result(&id, serde_json::json!({ "bytes": bytes })),
                        Ok(Err((why, again))) => {
                            // Not written: still a change the song lacks,
                            // tried again at the page's next save; not for a
                            // state too large, which would only fail again.
                            if again && !keep {
                                host.mark_unsaved(serial);
                            }
                            failure(&id, why)
                        }
                        Err(why) => failure(&id, why),
                    };
                    write_line(&out, &answer);
                }
                Reply::Peaks(id, path) => {
                    let _ = peaks.send(Look::Peaks(id, path));
                }
                Reply::Level {
                    id,
                    path,
                    start,
                    len,
                } => {
                    let _ = peaks.send(Look::Level {
                        id,
                        path,
                        start,
                        len,
                    });
                }
                Reply::Loudness(id, job) => {
                    let _ = loudness.send((id, job));
                }
                Reply::Render(id, job) => {
                    let jobs = output.offline.as_ref().and_then(|o| o.jobs.as_ref());
                    if jobs.is_some_and(|j| j.send(job).is_ok()) {
                        rendering = Some(id);
                    }
                }
                Reply::Monitor(id, on) => {
                    let answer = if on {
                        match input.ready(&settings) {
                            Ready::Wait => {
                                waiting.push_back(Reply::Monitor(id, on));
                                continue;
                            }
                            Ready::Open => {
                                let line = input.line.as_ref().expect("open");
                                result(&id, line.info.clone())
                            }
                            Ready::Failed(why) => input_failure(&id, &why),
                        }
                    } else {
                        // One that still waits for the input is over too.
                        waiting.retain(|w| match w {
                            Reply::Monitor(id, _) => {
                                write_line(&out, &result(id, serde_json::json!({})));
                                false
                            }
                            _ => true,
                        });
                        result(&id, serde_json::json!({}))
                    };
                    monitoring = on && answer.get("error").is_none();
                    server
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .set_monitoring(monitoring);
                    write_line(&out, &answer);
                }
                Reply::Measure(id) => {
                    monitoring = false;
                    server
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .set_monitoring(false);
                    let captured = match input.ready(&settings) {
                        Ready::Wait => {
                            waiting.push_back(Reply::Measure(id));
                            continue;
                        }
                        Ready::Open => input.capture(&[vec![1]]),
                        Ready::Failed(why) => Err(why),
                    };
                    match captured {
                        Err(why) => write_line(&out, &input_failure(&id, &why)),
                        Ok(Captured {
                            source, rate, info, ..
                        }) => {
                            let collector = ice_engine::record::Collector::start(
                                source,
                                rate,
                                MEASURE_KEEP_SECONDS,
                            );
                            let begun = server
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .begin_measuring();
                            match begun {
                                Ok(()) => {
                                    measuring = Some(Measuring {
                                        collector,
                                        id,
                                        input: info,
                                        since: Instant::now(),
                                    });
                                }
                                Err((_, why)) => {
                                    input.end_capture();
                                    drop(collector.finish());
                                    write_line(&out, &failure(&id, why));
                                }
                            }
                        }
                    }
                }
                // Only MIDI: no input to wait for.
                Reply::RecordStart { id, takes, tick } if takes.is_empty() => {
                    monitoring = false;
                    // A level still waiting for its input must not open it
                    // during the recording.
                    waiting.retain(|w| match w {
                        Reply::Monitor(id, _) => {
                            write_line(&out, &result(id, serde_json::json!({})));
                            false
                        }
                        _ => true,
                    });
                    shared.reset_recording();
                    shared.input_flowing.store(true, Ordering::Relaxed);
                    let begun = {
                        let mut s = server.lock().unwrap_or_else(|e| e.into_inner());
                        s.set_monitoring(false);
                        s.begin_recording(tick, Vec::new())
                    };
                    if begun.is_err() {
                        shared.reset_recording();
                    }
                    let answer = match begun {
                        Ok(()) => result(&id, serde_json::json!({ "tick": tick, "takes": [] })),
                        Err((_, why)) => failure(&id, why),
                    };
                    write_line(&out, &answer);
                }
                Reply::RecordStart {
                    id,
                    mut takes,
                    tick,
                } => {
                    monitoring = false;
                    server
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .set_monitoring(false);
                    let ready = match input.ready(&settings) {
                        Ready::Wait => {
                            waiting.push_back(Reply::RecordStart { id, takes, tick });
                            continue;
                        }
                        Ready::Open => Ok(()),
                        Ready::Failed(why) => Err(why),
                    };
                    let say_ended = {
                        let (server, out) = (server.clone(), out.clone());
                        move |end| {
                            let notice = server
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .recording_ended(end);
                            if let Some(notice) = notice {
                                write_line(&out, &notice);
                            }
                        }
                    };
                    let started =
                        ready.and_then(|()| start_takes(&mut input, &mut takes, say_ended.clone()));
                    let answer = match started {
                        Err(why) => input_failure(&id, &why),
                        Ok((recorder, mut info)) => {
                            let channels = takes.iter().flat_map(|t| t.channels.clone());
                            let begun = server
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .begin_recording(tick, channels.collect());
                            match begun {
                                Ok(()) => {
                                    recording = Some(recorder);
                                    info["tick"] = tick.into();
                                    result(&id, info)
                                }
                                Err((_, why)) => {
                                    input.end_capture();
                                    drop(recorder.finish());
                                    remove_files(&takes);
                                    failure(&id, why)
                                }
                            }
                        }
                    };
                    write_line(&out, &answer);
                    // It may have ended before it began: nobody heard it.
                    if let Some(end) = recording.as_ref().and_then(Recorder::ended) {
                        say_ended(end);
                    }
                }
                // Before the input was open: nothing was recorded.
                Reply::RecordStop(id, _)
                    if waiting
                        .iter()
                        .any(|w| matches!(w, Reply::RecordStart { .. })) =>
                {
                    waiting.retain(|w| match w {
                        Reply::RecordStart { id, .. } => {
                            write_line(&out, &input_failure(id, &InputFault::Cancelled));
                            false
                        }
                        _ => true,
                    });
                    let answer = result(&id, serde_json::json!({ "cancelled": true }));
                    write_line(&out, &answer);
                }
                Reply::RecordStop(id, times) => {
                    let stopped = server
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .end_recording(&times);
                    let answer = match (recording.take(), stopped) {
                        (Some(recorder), Some(stopped)) => {
                            // First, so that nothing more comes.
                            input.end_capture();
                            match recorder.finish() {
                                Ok(done) => {
                                    let mut answer =
                                        take_answer(&done, stopped.tick, stopped.offset_ms);
                                    // Also takes the offset leaves empty.
                                    if answer.get("cancelled").is_some() {
                                        remove_files(&done.files);
                                    } else if let Some(midi) = stopped.midi {
                                        answer["midi"] = midi;
                                    }
                                    result(&id, answer)
                                }
                                Err(why) => failure(&id, why),
                            }
                        }
                        (None, Some(stopped)) => result(&id, stopped.answer()),
                        _ => failure(&id, "not recording"),
                    };
                    write_line(&out, &answer);
                }
                Reply::Open(id, wanted) => {
                    let input_changed = wanted.input != settings.input
                        || wanted.exclusive_input != settings.exclusive_input;
                    settings = wanted;
                    // What listens gets the input chosen now, opened below
                    // (refused while a take or a measurement runs).
                    if input_changed {
                        input.close();
                    }
                    let (tx, info) = output.open(&settings);
                    let mut s = server.lock().unwrap_or_else(|e| e.into_inner());
                    let loads = s.attach(tx, info);
                    let answer = match &s.info().error {
                        None => result(&id, s.hello()),
                        Some(why) => failure(&id, why.clone()),
                    };
                    drop(s);
                    write_line(&out, &answer);
                    reload(loads);
                }
            }
            // A line may have changed what a chain runs (a part set, a
            // channel removed).
            run_jobs(&server, &mut host);
        }
        server
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .set_waiting(waits_for_input(&waiting));
        for who in run_send(&server, &mut host) {
            write_line(&out, &editor_notice(&who));
        }
        // Plugins: their editors and callbacks, and the ones done with.
        let mut closed = host.idle();
        let unsaved = host.unsaved();
        let latencies = host.latencies();
        let live = {
            let mut s = server.lock().unwrap_or_else(|e| e.into_inner());
            s.empty_trash();
            if s.over_limit()
                && let Some(notice) = s.recording_ended(Ended::Limit)
            {
                write_line(&out, &notice);
            }
            s.set_unsaved(unsaved);
            s.set_latencies(&latencies);
            s.live_serials()
        };
        closed.extend(host.collect(&|serial| live.contains(&serial)));
        for who in closed {
            write_line(&out, &editor_notice(&who));
        }
        if rendering.is_some()
            && let Some(offline) = &output.offline
        {
            let done = match offline.done.try_recv() {
                Ok(done) => Some(done),
                Err(mpsc::TryRecvError::Empty) => None,
                Err(mpsc::TryRecvError::Disconnected) => {
                    Some(Err(Fault::Other("the render thread stopped".into())))
                }
            };
            if let Some(done) = done {
                let id = rendering.take().expect("rendering");
                let answer = server
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .render_done(&id, done);
                write_line(&out, &answer);
            }
        }
        // A measurement answers once its clicks are done (or gives up).
        if let Some(m) = &measuring {
            let done = shared.probe_done.load(Ordering::Acquire);
            // Nothing came, or the input went away meanwhile.
            let silent = shared.input_lost.load(Ordering::Relaxed)
                || !shared.input_flowing.load(Ordering::Relaxed)
                    && m.since.elapsed() >= MEASURE_NO_INPUT;
            if done || silent || m.since.elapsed() >= MEASURE_LIMIT {
                let m = measuring.take().expect("measuring");
                server
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .end_measuring();
                input.end_capture();
                let collected = m.collector.finish();
                let verdict = if done {
                    let sent: Vec<u64> = shared
                        .probe_ns
                        .iter()
                        .map(|ns| ns.load(Ordering::Relaxed))
                        .collect();
                    Some(ice_engine::detect::measure(&collected, &sent))
                } else if silent {
                    None
                } else {
                    Some(Err(ice_engine::detect::Fault::TooFew))
                };
                write_line(&out, &measure_answer(&m.id, verdict, &m.input));
            }
        }
        // The input closes once nothing listens, and is tried again when it
        // went away — not under a take, whose times a new stream would
        // break: it keeps what came.
        if recording.is_none() && measuring.is_none() && waiting.is_empty() {
            let live = server
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .live_want()
                .is_some();
            if monitoring || live {
                input.keep_open(&settings);
            } else {
                input.close();
            }
        }
        input.sync_live(&server);
        // An output that went away (or never opened) is tried again.
        let lost = shared.lost.load(Ordering::Relaxed)
            || server
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .info()
                .error
                .is_some();
        if cfg!(feature = "device") && lost && last_try.elapsed() >= REOPEN_EVERY {
            last_try = Instant::now();
            let (tx, info) = output.open(&settings);
            if info.error.is_none() {
                let mut s = server.lock().unwrap_or_else(|e| e.into_inner());
                let loads = s.attach(tx, info);
                let notice = s.device_notice();
                drop(s);
                write_line(&out, &notice);
                reload(loads);
                run_jobs(&server, &mut host);
                for who in run_send(&server, &mut host) {
                    write_line(&out, &editor_notice(&who));
                }
            }
        }
    }
    // The audio thread stops first (and drops the effects it runs), then
    // the server lets go of the ring (and the effects in its trash), then
    // every plugin closes: none is closed while it may still process.
    drop(output);
    server.lock().unwrap_or_else(|e| e.into_inner()).detach();
    host.collect(&|_| false);
}

/// Writes a plugin's state for `insert.state`: refused past
/// [`ice_engine::server::MAX_STATE_BYTES`], nothing written then. A failure
/// says whether trying again may help (not for a state too large).
fn write_state(path: &std::path::Path, bytes: &[u8]) -> Result<usize, (String, bool)> {
    if bytes.len() > ice_engine::server::MAX_STATE_BYTES {
        return Err((
            format!(
                "the plugin's state is {} bytes, more than {} MiB",
                bytes.len(),
                ice_engine::server::MAX_STATE_BYTES >> 20
            ),
            false,
        ));
    }
    std::fs::write(path, bytes).map_err(|e| (format!("{}: {e}", path.display()), true))?;
    Ok(bytes.len())
}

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
//! !Send), for a take (its writer is a thread of its own,
//! `record::Recorder`), the loopback measurement or the level alone (a
//! `record::Collector`); one at a time.

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ice_engine::host::{Host, run_loads};
use ice_engine::mix::{Controls, Shared};
use ice_engine::server::{
    AudioSettings, DeviceInfo, Load, Reply, Server, editor_notice, failure, measure_answer, result,
    take_answer,
};

const RING: usize = 1024;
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

fn write_line(out: &Mutex<std::io::Stdout>, value: &serde_json::Value) {
    let mut out = out.lock().unwrap_or_else(|e| e.into_inner());
    if writeln!(out, "{value}").and_then(|()| out.flush()).is_err() {
        // The app is gone.
        std::process::exit(0);
    }
}

/// Reads `clip.peaks` files as they come (`Reply::Peaks`), on a thread of
/// their own so a long take never delays a clip. A file read for an
/// earlier request is answered from what the server kept.
fn spawn_peaks(
    server: Arc<Mutex<Server>>,
    out: Arc<Mutex<std::io::Stdout>>,
) -> mpsc::Sender<(serde_json::Value, PathBuf)> {
    let (tx, rx) = mpsc::channel::<(serde_json::Value, PathBuf)>();
    std::thread::spawn(move || {
        for (id, path) in rx {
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
            let budget = server
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .budget(&load);
            let audio = budget.map(|budget| load.run(budget));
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

/// The sound card side, kept on the main thread.
struct Output {
    #[cfg(feature = "device")]
    stream: Option<cpal::Stream>,
    shared: Arc<Shared>,
}

/// A take being recorded: the input's stream, its writer, its tick.
struct Recording {
    #[cfg(feature = "device")]
    _input: cpal::Stream,
    recorder: ice_engine::record::Recorder,
}

/// The input open for its level or the loopback measurement.
struct Listening {
    #[cfg(feature = "device")]
    _input: cpal::Stream,
    collector: ice_engine::record::Collector,
}

impl Listening {
    /// Closes the input first, then gives what was kept.
    fn close(self) -> ice_engine::record::Collected {
        #[cfg(feature = "device")]
        drop(self._input);
        self.collector.finish()
    }
}

/// A loopback measurement waiting for its clicks.
struct Measuring {
    listening: Listening,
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

#[cfg(feature = "device")]
fn input_answer(info: &ice_engine::device::InputInfo) -> serde_json::Value {
    serde_json::json!({
        "inputRate": info.sample_rate,
        "input": info.device,
        "inputId": info.input_id,
        "fallback": info.fallback,
        "channel": info.channel,
        "channelFallback": info.channel_fallback,
    })
}

/// Opens the input into a collector keeping `keep_seconds` (0 = the level
/// only); the input's `{inputRate, input, inputId, fallback}`.
fn listen(
    settings: &AudioSettings,
    shared: &Arc<Shared>,
    keep_seconds: u64,
) -> Result<(Listening, serde_json::Value), String> {
    #[cfg(feature = "device")]
    {
        // The level and a measurement listen to the first channel.
        let (input, info, source) = ice_engine::device::open_input(settings, 1, shared.clone())?;
        let collector =
            ice_engine::record::Collector::start(source, info.sample_rate, keep_seconds);
        Ok((
            Listening {
                _input: input,
                collector,
            },
            input_answer(&info),
        ))
    }
    #[cfg(not(feature = "device"))]
    {
        let _ = (settings, shared, keep_seconds);
        Err("built without the device feature".into())
    }
}

/// Opens the input and starts writing a take of its channel `channel` at
/// `path`; the input's `{inputRate, input, fallback, channel,
/// channelFallback}`.
fn start_take(
    settings: &AudioSettings,
    channel: u16,
    path: &std::path::Path,
    shared: &Arc<Shared>,
    on_limit: impl FnOnce() + Send + 'static,
) -> Result<(Recording, serde_json::Value), String> {
    #[cfg(feature = "device")]
    {
        let (input, info, source) =
            ice_engine::device::open_input(settings, channel, shared.clone())?;
        let recorder = ice_engine::record::Recorder::start(
            path,
            info.sample_rate,
            source,
            shared.clone(),
            ice_engine::record::MAX_SECONDS,
            on_limit,
        )?;
        Ok((
            Recording {
                _input: input,
                recorder,
            },
            input_answer(&info),
        ))
    }
    #[cfg(not(feature = "device"))]
    {
        let _ = (settings, channel, path, shared, on_limit);
        Err("built without the device feature".into())
    }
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

fn main() {
    if plugin_command() {
        return;
    }
    guard_plugins();
    let mut settings = settings_from_args();
    let shared = Arc::new(Shared::default());
    let mut output = Output {
        #[cfg(feature = "device")]
        stream: None,
        shared: shared.clone(),
    };
    let (tx, info) = output.open(&settings);
    let server = Arc::new(Mutex::new(Server::new(tx, shared.clone(), info)));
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

    let mut recording: Option<Recording> = None;
    let mut level: Option<Listening> = None;
    let mut measuring: Option<Measuring> = None;
    let mut last_try = Instant::now();
    let mut host = Host::new();
    loop {
        let wait = if measuring.is_some() {
            Duration::from_millis(20)
        } else if host.busy() {
            PLUGIN_IDLE
        } else {
            Duration::from_millis(250)
        };
        let line = match lines.recv_timeout(wait) {
            Ok(line) => Some(line),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        if let Some(line) = line {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let reply = server
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .handle(line);
            match reply {
                Reply::Answer(v) => write_line(&out, &v),
                Reply::Nothing => {}
                Reply::Shutdown(v) => {
                    write_line(&out, &v);
                    break;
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
                Reply::State { id, serial, path } => {
                    let answer = match host
                        .save_state(serial)
                        .map(|bytes| write_state(&path, &bytes))
                    {
                        Ok(Ok(bytes)) => result(&id, serde_json::json!({ "bytes": bytes })),
                        Ok(Err((why, again))) => {
                            // Not written: still a change the song lacks,
                            // tried again at the page's next save; not for a
                            // state too large, which would only fail again.
                            if again {
                                host.mark_unsaved(serial);
                            }
                            failure(&id, why)
                        }
                        Err(why) => failure(&id, why),
                    };
                    write_line(&out, &answer);
                }
                Reply::Peaks(id, path) => {
                    let _ = peaks.send((id, path));
                }
                Reply::Loudness(id, job) => {
                    let _ = loudness.send((id, job));
                }
                Reply::Monitor(id, on) => {
                    if let Some(open) = level.take() {
                        open.close();
                    }
                    let answer = if on {
                        match listen(&settings, &shared, 0) {
                            Ok((open, info)) => {
                                level = Some(open);
                                result(&id, info)
                            }
                            Err(why) => failure(&id, why),
                        }
                    } else {
                        result(&id, serde_json::json!({}))
                    };
                    server
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .set_monitoring(level.is_some());
                    write_line(&out, &answer);
                }
                Reply::Measure(id) => {
                    if let Some(open) = level.take() {
                        open.close();
                    }
                    server
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .set_monitoring(false);
                    match listen(&settings, &shared, MEASURE_KEEP_SECONDS) {
                        Err(why) => write_line(&out, &failure(&id, why)),
                        Ok((listening, input)) => {
                            let begun = server
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .begin_measuring();
                            match begun {
                                Ok(()) => {
                                    measuring = Some(Measuring {
                                        listening,
                                        id,
                                        input,
                                        since: Instant::now(),
                                    });
                                }
                                Err((_, why)) => {
                                    listening.close();
                                    write_line(&out, &failure(&id, why));
                                }
                            }
                        }
                    }
                }
                Reply::RecordStart {
                    id,
                    path,
                    tick,
                    channel,
                } => {
                    if let Some(open) = level.take() {
                        open.close();
                    }
                    server
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .set_monitoring(false);
                    let on_limit = {
                        let (server, out) = (server.clone(), out.clone());
                        move || {
                            let notice = server
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .recording_limit();
                            write_line(&out, &notice);
                        }
                    };
                    let answer = match start_take(&settings, channel, &path, &shared, on_limit) {
                        Err(why) => failure(&id, why),
                        Ok((take, mut input)) => {
                            let begun = server
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .begin_recording(tick);
                            match begun {
                                Ok(()) => {
                                    recording = Some(take);
                                    input["tick"] = tick.into();
                                    result(&id, input)
                                }
                                Err((_, why)) => {
                                    let recorder = take.recorder;
                                    #[cfg(feature = "device")]
                                    drop(take._input);
                                    drop(recorder.finish());
                                    let _ = std::fs::remove_file(&path);
                                    failure(&id, why)
                                }
                            }
                        }
                    };
                    write_line(&out, &answer);
                }
                Reply::RecordStop(id) => {
                    let tick = server
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .end_recording();
                    let answer = match (recording.take(), tick) {
                        (Some(take), Some((tick, offset))) => {
                            let recorder = take.recorder;
                            // The input stops first: nothing more comes.
                            #[cfg(feature = "device")]
                            drop(take._input);
                            match recorder.finish() {
                                Ok(done) => {
                                    let answer = take_answer(&done, tick, offset);
                                    // Also a take the offset leaves empty.
                                    if answer.get("cancelled").is_some() {
                                        let _ = std::fs::remove_file(&done.path);
                                    }
                                    result(&id, answer)
                                }
                                Err(why) => failure(&id, why),
                            }
                        }
                        _ => failure(&id, "not recording"),
                    };
                    write_line(&out, &answer);
                }
                Reply::Open(id, wanted) => {
                    let input_changed = wanted.input != settings.input;
                    settings = wanted;
                    // The level shows the input chosen now.
                    if input_changed && let Some(open) = level.take() {
                        open.close();
                        match listen(&settings, &shared, 0) {
                            Ok((open, _)) => level = Some(open),
                            Err(why) => eprintln!("ice-engine: input: {why}"),
                        }
                        server
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .set_monitoring(level.is_some());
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
        // Plugins: their editors and callbacks, and the ones done with.
        let mut closed = host.idle();
        let unsaved = host.unsaved();
        let latencies = host.latencies();
        let live = {
            let mut s = server.lock().unwrap_or_else(|e| e.into_inner());
            s.empty_trash();
            s.set_unsaved(unsaved);
            s.set_latencies(&latencies);
            s.live_serials()
        };
        closed.extend(host.collect(&|serial| live.contains(&serial)));
        for who in closed {
            write_line(&out, &editor_notice(&who));
        }
        // A measurement answers once its clicks are done (or gives up).
        if let Some(m) = &measuring {
            use std::sync::atomic::Ordering;
            let done = shared.probe_done.load(Ordering::Acquire);
            let silent = !shared.input_flowing.load(Ordering::Relaxed)
                && m.since.elapsed() >= MEASURE_NO_INPUT;
            if done || silent || m.since.elapsed() >= MEASURE_LIMIT {
                let m = measuring.take().expect("measuring");
                server
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .end_measuring();
                let collected = m.listening.close();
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
        // An output that went away (or never opened) is tried again.
        let lost = shared.lost.load(std::sync::atomic::Ordering::Relaxed)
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

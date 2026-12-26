//! D7-0's checks that need the sound card (results in docs/ice-decisions.md
//! §6 「D7-0」). Windows only, with the test plugins built
//! (`cargo build -p ice-test-vst3 -p ice-test-clap`):
//!
//! - `cargo run -p ice-engine --example plugin_spike -- audio`: opens the
//!   default output with cpal, then on the same (main) thread reads its COM
//!   apartment, runs each test plugin inside the output's callback for 3 s
//!   (callbacks, the time a block takes) and opens both editors for 3 s.
//! - `… -- try <file.vst3 | file.clap>`: any plugin: scans it, runs it in
//!   the output's callback, opens its editor until its window is closed,
//!   then gives its state to a second instance and compares.
//! - `… -- crash-time`: how long a crashing child takes to end, as the
//!   desktop starts the engine (CREATE_NO_WINDOW), with and without the
//!   crash box turned off (`SetErrorMode`).

#[cfg(all(windows, feature = "plugins", feature = "device"))]
fn main() {
    spike::main();
}

#[cfg(not(all(windows, feature = "plugins", feature = "device")))]
fn main() {
    eprintln!("Windows with the `plugins` and `device` features only");
}

#[cfg(all(windows, feature = "plugins", feature = "device"))]
mod spike {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use ice_engine::plugin::{self, Processor};

    pub fn main() {
        let args: Vec<String> = std::env::args().collect();
        match args.get(1).map(String::as_str) {
            Some("audio") => audio(),
            Some("try") => match args.get(2) {
                Some(path) => try_plugin(Path::new(path)),
                None => eprintln!("usage: plugin_spike try <file.vst3 | file.clap>"),
            },
            Some("crash-time") => crash_time(),
            Some("child-crash") => child_crash(args.get(2).map(String::as_str) == Some("nobox")),
            _ => eprintln!("usage: plugin_spike audio | try <file> | crash-time"),
        }
    }

    fn plugins() -> [(PathBuf, &'static str); 2] {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/debug");
        let tmp = std::env::temp_dir().join("ice-plugin-spike");
        std::fs::create_dir_all(&tmp).unwrap();
        let vst3 = tmp.join("ICE Test Gain.vst3");
        let clap = tmp.join("ICE Test Gain.clap");
        std::fs::copy(dir.join("ice_test_vst3.dll"), &vst3).expect("test plugins built");
        std::fs::copy(dir.join("ice_test_clap.dll"), &clap).expect("test plugins built");
        [(vst3, "VST3"), (clap, "CLAP")]
    }

    fn apartment() -> &'static str {
        use windows_sys::Win32::System::Com::{APTTYPEQUALIFIER, CoGetApartmentType};
        let mut kind = -1;
        let mut q: APTTYPEQUALIFIER = 0;
        let r = unsafe { CoGetApartmentType(&mut kind, &mut q) };
        match (r, kind) {
            (0, 0) => "STA",
            (0, 1) => "MTA",
            (0, 2) => "NA",
            (0, 3) => "main STA",
            _ => "none (COM not initialized)",
        }
    }

    #[derive(Default)]
    struct Timing {
        callbacks: AtomicU64,
        frames: AtomicU64,
        total_ns: AtomicU64,
        max_ns: AtomicU64,
    }

    /// The default output playing a silent tone through whatever processor
    /// is in the slot; the rate, the stream and the timing.
    fn output(slot: Arc<Mutex<Option<Processor>>>, timing: Arc<Timing>) -> (f64, cpal::Stream) {
        let host = cpal::default_host();
        let device = host.default_output_device().expect("an output");
        let config = device.default_output_config().unwrap();
        let rate = config.sample_rate() as f64;
        let channels = config.channels() as usize;
        println!(
            "output: {} at {rate} Hz, {channels} channels, {:?}",
            device
                .description()
                .map(|d| d.to_string())
                .unwrap_or_default(),
            config.sample_format()
        );
        let (cb_slot, cb_timing) = (slot, timing);
        let mut phase = 0f32;
        let mut l = vec![0f32; 8192];
        let mut r = vec![0f32; 8192];
        let mut ol = vec![0f32; 8192];
        let mut or = vec![0f32; 8192];
        let stream = device
            .build_output_stream(
                &config.config(),
                move |data: &mut [f32], _| {
                    let frames = (data.len() / channels).min(8192);
                    for i in 0..frames {
                        // Silent: the point is the processing, not the sound.
                        let s = (phase * std::f32::consts::TAU).sin() * 0.0;
                        phase = (phase + 440.0 / rate as f32) % 1.0;
                        l[i] = s;
                        r[i] = s;
                    }
                    let start = Instant::now();
                    if let Ok(mut p) = cb_slot.try_lock()
                        && let Some(p) = p.as_mut()
                    {
                        p.process(
                            [&l[..frames], &r[..frames]],
                            [&mut ol[..frames], &mut or[..frames]],
                            true,
                        );
                    } else {
                        ol[..frames].copy_from_slice(&l[..frames]);
                        or[..frames].copy_from_slice(&r[..frames]);
                    }
                    let ns = start.elapsed().as_nanos() as u64;
                    cb_timing.callbacks.fetch_add(1, Ordering::Relaxed);
                    cb_timing.frames.fetch_add(frames as u64, Ordering::Relaxed);
                    cb_timing.total_ns.fetch_add(ns, Ordering::Relaxed);
                    cb_timing.max_ns.fetch_max(ns, Ordering::Relaxed);
                    for (i, frame) in data.chunks_mut(channels).enumerate().take(frames) {
                        for (c, out) in frame.iter_mut().enumerate() {
                            *out = if c % 2 == 0 { ol[i] } else { or[i] };
                        }
                    }
                },
                |e| eprintln!("stream error: {e}"),
                None,
            )
            .expect("the output opens (f32)");
        stream.play().unwrap();
        (rate, stream)
    }

    fn reset(timing: &Timing) {
        for t in [
            &timing.callbacks,
            &timing.frames,
            &timing.total_ns,
            &timing.max_ns,
        ] {
            t.store(0, Ordering::Relaxed);
        }
    }

    fn report(label: &str, timing: &Timing, seconds: f64) -> u64 {
        let calls = timing.callbacks.load(Ordering::Relaxed).max(1);
        println!(
            "{label}: {calls} callbacks in {seconds:.1} s, {} frames each, a block {:.1} µs on average, {:.1} µs at most",
            timing.frames.load(Ordering::Relaxed) / calls,
            timing.total_ns.load(Ordering::Relaxed) as f64 / calls as f64 / 1000.0,
            timing.max_ns.load(Ordering::Relaxed) as f64 / 1000.0
        );
        calls
    }

    fn audio() {
        println!("main thread before the output: {}", apartment());
        // The processor the callback uses; swapped per plugin.
        let slot: Arc<Mutex<Option<Processor>>> = Arc::new(Mutex::new(None));
        let timing = Arc::new(Timing::default());
        let (rate, stream) = output(slot.clone(), timing.clone());
        println!("main thread after the output opened: {}", apartment());

        for (path, label) in plugins() {
            let (mut p, q) = plugin::load(&path, None, rate, 8192).expect("loads");
            *slot.lock().unwrap() = Some(q);
            reset(&timing);
            std::thread::sleep(Duration::from_secs(3));
            let calls = report(label, &timing, 3.0);
            // The editor, on this thread, while the output keeps playing.
            match p.open_editor(&format!("ICE Test Gain ({label})")) {
                Ok(()) => {
                    let start = Instant::now();
                    while start.elapsed() < Duration::from_secs(3) && !p.editor_close_requested() {
                        plugin::window::pump();
                        p.follow_editor();
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    p.close_editor();
                    println!(
                        "{label}: the editor opened and closed; callbacks went on: {}",
                        timing.callbacks.load(Ordering::Relaxed) > calls
                    );
                }
                Err(e) => println!("{label}: the editor did not open: {e}"),
            }
            let q = slot.lock().unwrap().take().unwrap();
            p.close(q);
        }
        drop(stream);
    }

    fn try_plugin(path: &Path) {
        match plugin::scan(path) {
            Ok(found) => {
                for info in &found {
                    println!(
                        "found: {} by {} ({}, id {})",
                        info.name,
                        info.vendor,
                        info.format.name(),
                        info.id
                    );
                }
            }
            Err(e) => {
                println!("the scan failed: {e}");
                return;
            }
        }
        let slot: Arc<Mutex<Option<Processor>>> = Arc::new(Mutex::new(None));
        let timing = Arc::new(Timing::default());
        let (rate, stream) = output(slot.clone(), timing.clone());
        println!("main thread: {}", apartment());
        let (mut p, q) = match plugin::load(path, None, rate, 8192) {
            Ok(loaded) => loaded,
            Err(e) => {
                println!("it did not load: {e}");
                return;
            }
        };
        println!("latency: {} frames", p.latency());
        *slot.lock().unwrap() = Some(q);
        reset(&timing);
        let start = Instant::now();
        match p.open_editor("plugin_spike") {
            Ok(()) => {
                println!("the editor is open: change something, then close its window");
                while !p.editor_close_requested() {
                    plugin::window::pump();
                    p.follow_editor();
                    std::thread::sleep(Duration::from_millis(10));
                }
                p.close_editor();
            }
            Err(e) => {
                println!("the editor did not open: {e}");
                std::thread::sleep(Duration::from_secs(3));
            }
        }
        report("processing", &timing, start.elapsed().as_secs_f64());
        let state = p.save_state();
        let q = slot.lock().unwrap().take().unwrap();
        p.close(q);
        drop(stream);
        let state = match state {
            Ok(state) => state,
            Err(e) => {
                println!("no state: {e}");
                return;
            }
        };
        println!("state: {} bytes", state.len());
        let (mut again, q) = plugin::load(path, None, rate, 8192).expect("it loads again");
        match again.load_state(&state) {
            Ok(()) => {
                let back = again.save_state().unwrap_or_default();
                println!(
                    "a second instance took the state; it gives back the same bytes: {}",
                    back == state
                );
            }
            Err(e) => println!("a second instance refused the state: {e}"),
        }
        again.close(q);
    }

    fn crash_time() {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let flags = if std::env::args().any(|a| a == "detached") {
            0x0000_0008
        } else {
            CREATE_NO_WINDOW
        };
        let me = std::env::current_exe().unwrap();
        for nobox in [false, true] {
            let mut times = Vec::new();
            for _ in 0..3 {
                let start = Instant::now();
                let mut cmd = std::process::Command::new(&me);
                cmd.arg("child-crash");
                if nobox {
                    cmd.arg("nobox");
                }
                let status = cmd
                    .creation_flags(flags)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::null())
                    .spawn()
                    .unwrap()
                    .wait()
                    .unwrap();
                times.push((start.elapsed(), status.code().map(|c| c as u32)));
            }
            println!(
                "crash box {}: {:?}",
                if nobox { "off" } else { "on" },
                times
                    .iter()
                    .map(|(t, c)| format!("{} ms ({:#x})", t.as_millis(), c.unwrap_or(0)))
                    .collect::<Vec<_>>()
            );
        }
    }

    fn child_crash(nobox: bool) {
        if nobox {
            use windows_sys::Win32::System::Diagnostics::Debug::{
                SEM_NOGPFAULTERRORBOX, SetErrorMode,
            };
            unsafe {
                SetErrorMode(SEM_NOGPFAULTERRORBOX);
            }
        }
        // Started, then a crash like a plugin's (the time to load is apart).
        std::thread::sleep(Duration::from_millis(100));
        unsafe {
            std::ptr::write_volatile(std::ptr::null_mut::<u8>(), 1);
        }
    }
}

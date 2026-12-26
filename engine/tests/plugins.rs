//! The plugin host against the test plugins (`engine/test-plugins/`, built
//! here with cargo): VST3 and CLAP, sound, state, the editor, and what a
//! crash or a hang in a plugin leaves for the desktop (D7-0). Windows only;
//! CI (Linux) builds the engine without plugins.

#![cfg(all(windows, feature = "plugins"))]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use ice_engine::guard::{Crumb, Doing, Thread, finite_or_silence};
use ice_engine::plugin::shared::SharedCrumbs;
use ice_engine::plugin::{self, Format, Plugin, Processor};

const RATE: f64 = 48_000.0;
const BLOCK: usize = 480;

/// The test plugins, built once and copied as `.vst3` (a bundle) and
/// `.clap` files into a folder of this run.
struct Built {
    vst3: PathBuf,
    clap: PathBuf,
}

fn built() -> &'static Built {
    static BUILT: OnceLock<Built> = OnceLock::new();
    BUILT.get_or_init(|| {
        let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
        let status = Command::new(cargo)
            .args(["build", "-p", "ice-test-vst3", "-p", "ice-test-clap"])
            .status()
            .expect("cargo runs");
        assert!(status.success(), "the test plugins build");
        let target = std::env::var_os("CARGO_TARGET_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../target"))
            .join("debug");
        let dir = std::env::temp_dir().join(format!("ice-plugin-tests-{}", std::process::id()));
        // The bundle layout: ICE Test Gain.vst3/Contents/x86_64-win/ICE Test Gain.vst3
        let bundle = dir.join("ICE Test Gain.vst3");
        let inside = bundle.join("Contents").join("x86_64-win");
        std::fs::create_dir_all(&inside).unwrap();
        std::fs::copy(
            target.join("ice_test_vst3.dll"),
            inside.join("ICE Test Gain.vst3"),
        )
        .unwrap();
        let clap = dir.join("ICE Test Gain.clap");
        std::fs::copy(target.join("ice_test_clap.dll"), &clap).unwrap();
        Built { vst3: bundle, clap }
    })
}

fn path_of(format: Format) -> &'static Path {
    match format {
        Format::Vst3 => &built().vst3,
        Format::Clap => &built().clap,
    }
}

/// The test plugins' state: gain and fault (engine/test-plugins/common.rs).
fn test_state(gain: f32, fault: u8) -> Vec<u8> {
    let mut s = b"ICET\x01".to_vec();
    s.extend(gain.to_le_bytes());
    s.push(fault);
    s
}

/// The state as the host stores it: VST3 adds the two lengths.
fn host_state(format: Format, inner: &[u8]) -> Vec<u8> {
    match format {
        Format::Clap => inner.to_vec(),
        Format::Vst3 => {
            let mut s = (inner.len() as u32).to_le_bytes().to_vec();
            s.extend(inner);
            s.extend(0u32.to_le_bytes());
            s
        }
    }
}

fn gain_of(format: Format, state: &[u8]) -> f32 {
    let inner = match format {
        Format::Clap => state,
        Format::Vst3 => &state[4..14],
    };
    assert_eq!(&inner[..5], b"ICET\x01");
    f32::from_le_bytes(inner[5..9].try_into().unwrap())
}

fn tone() -> [Vec<f32>; 2] {
    let left: Vec<f32> = (0..BLOCK).map(|i| (i as f32 * 0.05).sin() * 0.5).collect();
    let right = left.iter().map(|s| -s).collect();
    [left, right]
}

fn run(processor: &mut Processor, input: &[Vec<f32>; 2]) -> [Vec<f32>; 2] {
    let mut out = [vec![9.0; BLOCK], vec![9.0; BLOCK]];
    let [a, b] = &mut out;
    processor.process([&input[0], &input[1]], [a, b], true);
    out
}

fn open(format: Format) -> (Plugin, Processor) {
    plugin::load(path_of(format), None, RATE, BLOCK).expect("the test plugin loads")
}

const BOTH: [Format; 2] = [Format::Vst3, Format::Clap];

#[test]
fn a_scan_finds_the_test_plugins() {
    let vst3 = plugin::scan(path_of(Format::Vst3)).unwrap();
    assert_eq!(vst3.len(), 1);
    assert_eq!(vst3[0].name, "ICE Test Gain");
    assert_eq!(vst3[0].vendor, "ICE tests");
    assert_eq!(vst3[0].id.len(), 32);
    assert_eq!(vst3[0].kind, plugin::Kind::Effect);
    let clap = plugin::scan(path_of(Format::Clap)).unwrap();
    assert_eq!(clap.len(), 1);
    assert_eq!(clap[0].id, "io.github.mrkkkkk.ice-test-gain");
    assert_eq!(clap[0].name, "ICE Test Gain");
    assert_eq!(clap[0].kind, plugin::Kind::Effect);
    // Loading by the id the scan gave.
    for (format, info) in [(Format::Vst3, &vst3[0]), (Format::Clap, &clap[0])] {
        let (p, q) = plugin::load(path_of(format), Some(&info.id), RATE, BLOCK).unwrap();
        p.close(q);
    }
    let answer = plugin::scan_answer(Path::new("nothing.dll"));
    assert!(answer["error"].is_string());
    assert_eq!(
        plugin::scan_answer(path_of(Format::Clap))["plugins"][0]["kind"],
        "effect"
    );
}

#[test]
fn a_plugin_passes_the_sound_through_its_gain() {
    for format in BOTH {
        let (mut p, mut q) = open(format);
        assert_eq!(p.latency(), 0);
        let input = tone();
        let out = run(&mut q, &input);
        assert_eq!(out, input, "{format:?} at gain 1");
        p.load_state(&host_state(format, &test_state(0.5, 0)))
            .unwrap();
        let out = run(&mut q, &input);
        for c in 0..2 {
            for (o, i) in out[c].iter().zip(&input[c]) {
                assert!((o - i * 0.5).abs() < 1e-6, "{format:?} at gain 0.5");
            }
        }
        p.close(q);
    }
}

#[test]
fn only_the_frames_every_buffer_has_are_processed() {
    for format in BOTH {
        let (p, mut q) = open(format);
        let input = tone();
        let mut left = vec![9.0; BLOCK];
        let mut right = vec![9.0; 100];
        q.process([&input[0], &input[1][..200]], [&mut left, &mut right], true);
        assert_eq!(&left[..100], &input[0][..100], "{format:?}");
        assert!(left[100..].iter().all(|&s| s == 9.0), "{format:?}");
        assert_eq!(&right[..], &input[1][..100]);
        // Nothing to do: nothing happens.
        q.process([&[], &[]], [&mut [], &mut []], true);
        p.close(q);
    }
}

#[test]
fn a_state_goes_to_another_instance() {
    for format in BOTH {
        let (mut a, qa) = open(format);
        a.load_state(&host_state(format, &test_state(0.25, 0)))
            .unwrap();
        let saved = a.save_state().unwrap();
        assert_eq!(gain_of(format, &saved), 0.25);
        a.close(qa);
        let (mut b, qb) = open(format);
        b.load_state(&saved).unwrap();
        assert_eq!(b.save_state().unwrap(), saved, "{format:?}");
        // Something that is not its state changes nothing.
        assert!(b.load_state(b"nonsense").is_err());
        assert_eq!(b.save_state().unwrap(), saved);
        b.close(qb);
    }
}

#[test]
fn nan_from_a_plugin_becomes_silence() {
    for format in BOTH {
        let (mut p, mut q) = open(format);
        p.load_state(&host_state(format, &test_state(1.0, 3)))
            .unwrap();
        let mut out = run(&mut q, &tone());
        assert!(out[0].iter().all(|s| s.is_nan()));
        assert!(!finite_or_silence(&mut out[0]));
        assert!(out[0].iter().all(|&s| s == 0.0));
        p.close(q);
    }
}

mod win {
    use windows_sys::Win32::System::Com::{
        APTTYPE, APTTYPEQUALIFIER, COINIT_APARTMENTTHREADED, CoGetApartmentType, CoInitializeEx,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GW_CHILD, GetWindow, IsWindow, SendMessageW, WM_CLOSE, WM_LBUTTONDOWN,
    };

    pub use windows_sys::Win32::Foundation::HWND;

    /// What cpal does on the thread that opens the output.
    pub fn single_threaded_apartment() {
        unsafe {
            CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        }
    }

    /// The thread's COM apartment (APTTYPE: 0 STA, 1 MTA, 3 main STA).
    pub fn apartment() -> APTTYPE {
        let mut kind: APTTYPE = -1;
        let mut qualifier: APTTYPEQUALIFIER = 0;
        unsafe {
            CoGetApartmentType(&mut kind, &mut qualifier);
        }
        kind
    }

    pub fn click_inside(window: HWND) {
        unsafe {
            let child = GetWindow(window, GW_CHILD);
            assert!(!child.is_null(), "the editor put a window in ours");
            SendMessageW(child, WM_LBUTTONDOWN, 0, 0);
        }
    }

    pub fn press_close(window: HWND) {
        unsafe {
            SendMessageW(window, WM_CLOSE, 0, 0);
        }
    }

    pub fn exists(window: HWND) -> bool {
        unsafe { IsWindow(window) != 0 }
    }
}

#[test]
fn an_editor_opens_in_its_own_window_and_its_changes_reach_the_state() {
    win::single_threaded_apartment();
    // APTTYPE_STA (0), or APTTYPE_MAINSTA (3) for the process's first one.
    assert!(
        matches!(win::apartment(), 0 | 3),
        "the editor's thread is single-threaded"
    );
    for format in BOTH {
        let (mut p, q) = open(format);
        p.open_editor("ICE Test Gain").unwrap();
        assert!(p.editor_open());
        let window = p.editor_window().unwrap();
        plugin::window::pump();
        win::click_inside(window);
        plugin::window::pump();
        // The × only asks; the host takes the editor out, then the window.
        win::press_close(window);
        assert!(p.editor_close_requested());
        assert!(win::exists(window));
        p.close_editor();
        assert!(!win::exists(window));
        assert_eq!(gain_of(format, &p.save_state().unwrap()), 0.5, "{format:?}");
        // It opens again.
        p.open_editor("ICE Test Gain").unwrap();
        p.close(q);
        plugin::window::pump();
    }
}

// --- Crashes and hangs, in a child process --------------------------------

const CHILD: &str = "ICE_PLUGIN_TEST_CHILD";

/// Runs a fault in this test binary started again (`child_runs_a_fault`).
fn child(format: Format, fault: u8, crumbs: &str) -> std::process::Child {
    Command::new(std::env::current_exe().unwrap())
        .args(["child_runs_a_fault", "--exact", "--ignored", "--nocapture"])
        .env(
            CHILD,
            format!(
                "{}|{}|{}|{}",
                format.name(),
                fault,
                crumbs,
                path_of(format).display()
            ),
        )
        .spawn()
        .unwrap()
}

/// The child: loads the plugin as insert 3, gives it the fault and calls it
/// as the engine would, marking each call.
#[test]
#[ignore = "started by the crash tests"]
fn child_runs_a_fault() {
    let Ok(spec) = std::env::var(CHILD) else {
        return;
    };
    // No Windows crash box: the parent waits for the exit.
    unsafe {
        windows_sys::Win32::System::Diagnostics::Debug::SetErrorMode(
            windows_sys::Win32::System::Diagnostics::Debug::SEM_NOGPFAULTERRORBOX,
        );
    }
    let parts: Vec<&str> = spec.splitn(4, '|').collect();
    let format = if parts[0] == "vst3" {
        Format::Vst3
    } else {
        Format::Clap
    };
    let fault: u8 = parts[1].parse().unwrap();
    let shared = SharedCrumbs::open(parts[2]).unwrap();
    let crumbs = shared.crumbs();
    let (mut p, mut q) = {
        let _mark = crumbs.mark(Thread::Main, 3, Doing::Load);
        plugin::load(Path::new(parts[3]), None, RATE, BLOCK).unwrap()
    };
    {
        let _mark = crumbs.mark(Thread::Main, 3, Doing::State);
        p.load_state(&host_state(format, &test_state(1.0, fault)))
            .unwrap();
    }
    if fault == 4 {
        win::single_threaded_apartment();
        let _mark = crumbs.mark(Thread::Main, 3, Doing::Editor);
        let _ = p.open_editor("crash");
    } else {
        // The main thread stays marked too (before the audio thread starts,
        // so the crash always finds it): the slots are apart.
        let _mark = crumbs.mark(Thread::Main, 1, Doing::Editor);
        let input = tone();
        let name = parts[2].to_string();
        let audio = std::thread::spawn(move || {
            let shared = SharedCrumbs::open(&name).unwrap();
            let _mark = shared.crumbs().mark(Thread::Audio, 3, Doing::Process);
            run(&mut q, &input);
        });
        let _ = audio.join();
    }
    std::process::exit(0);
}

/// Ends a child that hangs, also when an assert fails first.
struct Killed(std::process::Child);

impl Drop for Killed {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn crumbs_name(what: &str) -> String {
    format!("Local\\ice-test-crumbs-{}-{what}", std::process::id())
}

#[test]
fn a_crash_in_processing_leaves_the_audio_threads_crumb() {
    for format in BOTH {
        let name = crumbs_name(&format!("process-{}", format.name()));
        let shared = SharedCrumbs::create(&name).unwrap();
        let status = child(format, 1, &name).wait().unwrap();
        assert!(!status.success());
        // 0xC0000005: an access violation.
        assert_eq!(
            status.code().map(|c| c as u32),
            Some(0xC000_0005),
            "{format:?}"
        );
        let [audio, main] = shared.crumbs().read_all();
        assert_eq!(
            audio,
            Some(Crumb {
                insert: 3,
                doing: Doing::Process
            }),
            "{format:?}"
        );
        assert_eq!(
            main,
            Some(Crumb {
                insert: 1,
                doing: Doing::Editor
            })
        );
    }
}

#[test]
fn a_crash_in_an_editor_leaves_the_main_threads_crumb() {
    for format in BOTH {
        let name = crumbs_name(&format!("editor-{}", format.name()));
        let shared = SharedCrumbs::create(&name).unwrap();
        let status = child(format, 4, &name).wait().unwrap();
        assert_eq!(
            status.code().map(|c| c as u32),
            Some(0xC000_0005),
            "{format:?}"
        );
        assert_eq!(
            shared.crumbs().read_all(),
            [
                None,
                Some(Crumb {
                    insert: 3,
                    doing: Doing::Editor
                })
            ],
            "{format:?}"
        );
    }
}

#[test]
fn a_hang_in_processing_shows_while_the_process_lives() {
    for format in BOTH {
        let name = crumbs_name(&format!("hang-{}", format.name()));
        let shared = SharedCrumbs::create(&name).unwrap();
        let mut running = Killed(child(format, 2, &name));
        let start = Instant::now();
        let mut seen = None;
        while start.elapsed() < Duration::from_secs(20) {
            if let Some(crumb) = shared.crumbs().read(Thread::Audio) {
                seen = Some(crumb);
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        // A second later it is still in the plugin, and still alive.
        std::thread::sleep(Duration::from_secs(1));
        assert_eq!(
            shared.crumbs().read(Thread::Audio),
            seen.filter(|c| c.doing == Doing::Process),
            "{format:?}"
        );
        assert!(seen.is_some());
        assert!(running.0.try_wait().unwrap().is_none());
    }
}

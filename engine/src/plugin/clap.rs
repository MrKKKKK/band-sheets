//! CLAP effects through Clack (`clack-host`, MIT / Apache-2.0). Stereo in,
//! stereo out, 32-bit; no parameters, events or automation yet (D7-3).

use std::ffi::{CStr, CString};
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use clack_extensions::gui::{
    GuiApiType, GuiConfiguration, GuiSize, HostGui, HostGuiImpl, PluginGui, Window,
};
use clack_extensions::latency::{HostLatency, HostLatencyImpl, PluginLatency};
use clack_extensions::render::{PluginRender, RenderMode};
use clack_extensions::state::{HostState, HostStateImpl, PluginState};
use clack_host::prelude::*;

use super::Info;
use super::window::EditorWindow;

pub struct Host;

pub struct Shared {
    /// A resize the editor asked for (applied on the main thread).
    resize: Mutex<Option<(u32, u32)>>,
    restart: AtomicBool,
    callback: AtomicBool,
}

impl<'a> SharedHandler<'a> for Shared {
    fn request_restart(&self) {
        self.restart.store(true, Ordering::Relaxed);
    }
    fn request_process(&self) {}
    fn request_callback(&self) {
        self.callback.store(true, Ordering::Relaxed);
    }
}

impl HostGuiImpl for Shared {
    fn resize_hints_changed(&self) {}

    fn request_resize(&self, size: GuiSize) -> Result<(), HostError> {
        *self.resize.lock().unwrap_or_else(|e| e.into_inner()) = Some((size.width, size.height));
        Ok(())
    }

    fn request_show(&self) -> Result<(), HostError> {
        Ok(())
    }

    fn request_hide(&self) -> Result<(), HostError> {
        Ok(())
    }

    fn closed(&self, _was_destroyed: bool) {}
}

pub struct MainThread {
    /// The state changed since it was last saved (the plugin said so).
    dirty: AtomicBool,
    /// The plugin said its latency changed (D7-3c).
    latency: AtomicBool,
}

impl<'a> MainThreadHandler<'a> for MainThread {}

impl HostStateImpl for MainThread {
    fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::Relaxed);
    }
}

impl HostLatencyImpl for MainThread {
    fn changed(&self) {
        self.latency.store(true, Ordering::Relaxed);
    }
}

impl HostHandlers for Host {
    type Shared<'a> = Shared;
    type MainThread<'a> = MainThread;
    type AudioProcessor<'a> = ();

    fn declare_extensions(builder: &mut HostExtensions<Self>, _shared: &Shared) {
        builder
            .register::<HostGui>()
            .register::<HostState>()
            .register::<HostLatency>();
    }
}

fn host_info() -> Result<HostInfo, String> {
    HostInfo::new(
        "ICE",
        "ICE",
        "https://github.com/MrKKKKK/band-sheets",
        "0.1.0",
    )
    .map_err(|e| e.to_string())
}

fn load_entry(path: &Path) -> Result<PluginEntry, String> {
    unsafe { PluginEntry::load(path) }.map_err(|e| format!("{} did not load: {e}", path.display()))
}

fn text(s: Option<&CStr>) -> String {
    s.map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// The plugins a `.clap` file offers.
pub fn scan(path: &Path) -> Result<Vec<Info>, String> {
    infos(&load_entry(path)?)
}

fn infos(entry: &PluginEntry) -> Result<Vec<Info>, String> {
    let factory = entry
        .get_plugin_factory()
        .ok_or("the file has no plugin factory")?;
    Ok(factory
        .plugin_descriptors()
        .filter_map(|d| {
            Some(Info {
                format: super::Format::Clap,
                id: text(Some(d.id()?)),
                name: text(d.name()),
                vendor: text(d.vendor()),
                kind: super::Kind::of_clap(d.features().filter_map(|f| f.to_str().ok())),
            })
        })
        .collect())
}

/// The main thread's side.
pub struct Clap {
    editor: Option<EditorWindow>,
    gui: Option<PluginGui>,
    state: Option<PluginState>,
    latency: Option<PluginLatency>,
    instance: PluginInstance<Host>,
    _entry: PluginEntry,
}

/// The audio thread's side.
pub struct Processor {
    processor: StartedPluginAudioProcessor<Host>,
    inputs: AudioPorts,
    outputs: AudioPorts,
    /// The input copied here: CLAP hands the plugin mutable buffers.
    scratch: [Vec<f32>; 2],
    events_in: EventBuffer,
    events_out: EventBuffer,
    steady: u64,
}

/// Loads the plugin `id` (none = the first one) of the file at `path`.
pub fn load(
    path: &Path,
    id: Option<&str>,
    rate: f64,
    max_block: usize,
    offline: bool,
) -> Result<(Clap, Processor), String> {
    let entry = load_entry(path)?;
    let id = match id {
        Some(id) => CString::new(id).map_err(|_| "bad plugin id")?,
        None => {
            let first = infos(&entry)?
                .into_iter()
                .next()
                .ok_or("the file has no plugin")?;
            CString::new(first.id).map_err(|_| "bad plugin id")?
        }
    };
    let mut instance = PluginInstance::<Host>::new(
        |_| Shared {
            resize: Mutex::new(None),
            restart: AtomicBool::new(false),
            callback: AtomicBool::new(false),
        },
        |_| MainThread {
            dirty: AtomicBool::new(false),
            latency: AtomicBool::new(false),
        },
        &entry,
        &id,
        &host_info()?,
    )
    .map_err(|e| format!("the plugin did not start: {e}"))?;
    let handle = instance.plugin_handle();
    let gui = handle.get_extension::<PluginGui>();
    let state = handle.get_extension::<PluginState>();
    let latency = handle.get_extension::<PluginLatency>();
    if offline && let Some(render) = handle.get_extension::<PluginRender>() {
        // Refused: it runs as it always does.
        let _ = render.set(&handle, RenderMode::Offline);
    }
    let config = PluginAudioConfiguration {
        sample_rate: rate,
        min_frames_count: 1,
        max_frames_count: max_block as u32,
    };
    let stopped = instance
        .activate(|_, _| (), config)
        .map_err(|e| format!("the plugin did not activate: {e}"))?;
    let processor = match stopped.start_processing() {
        Ok(p) => p,
        Err(e) => {
            instance.deactivate(e.into_stopped_processor());
            return Err("the plugin did not start processing".into());
        }
    };
    // What starting made it say is no change of the person's.
    instance.access_handler(|h| h.dirty.store(false, Ordering::Relaxed));
    let plugin = Clap {
        editor: None,
        gui,
        state,
        latency,
        instance,
        _entry: entry,
    };
    let processor = Processor {
        processor,
        inputs: AudioPorts::with_capacity(2, 1),
        outputs: AudioPorts::with_capacity(2, 1),
        scratch: [vec![0.0; max_block], vec![0.0; max_block]],
        events_in: EventBuffer::with_capacity(0),
        events_out: EventBuffer::with_capacity(16),
        steady: 0,
    };
    Ok((plugin, processor))
}

impl Clap {
    pub fn latency(&mut self) -> u32 {
        match self.latency {
            Some(latency) => latency.get(&self.instance.plugin_handle()),
            None => 0,
        }
    }

    pub fn save_state(&mut self) -> Result<Vec<u8>, String> {
        // Taken before the state is read, so a change while it is read
        // stays unsaved; put back when there is no state.
        let was = self
            .instance
            .access_handler(|h| h.dirty.swap(false, Ordering::Relaxed));
        let read = self.read_state();
        if read.is_err() && was {
            self.mark_state_dirty();
        }
        read
    }

    /// The same, without counting it as saved.
    pub fn read_state(&mut self) -> Result<Vec<u8>, String> {
        let state = self.state.ok_or("the plugin keeps no state")?;
        let mut out = Vec::new();
        state
            .save(&self.instance.plugin_handle(), &mut out)
            .map_err(|e| format!("the plugin gave no state: {e}"))?;
        Ok(out)
    }

    pub fn load_state(&mut self, bytes: &[u8]) -> Result<(), String> {
        let state = self.state.ok_or("the plugin keeps no state")?;
        let mut reader = bytes;
        state
            .load(&self.instance.plugin_handle(), &mut reader)
            .map_err(|e| format!("the plugin refused the state: {e}"))?;
        // What loading made it say is no change of the person's.
        self.instance
            .access_handler(|h| h.dirty.store(false, Ordering::Relaxed));
        Ok(())
    }

    /// The plugin said its latency changed since this was last asked.
    pub fn take_latency_change(&mut self) -> bool {
        self.instance
            .access_handler(|h| h.latency.swap(false, Ordering::Relaxed))
    }

    /// The plugin said its state changed since it was last saved.
    pub fn state_dirty(&mut self) -> bool {
        self.instance
            .access_handler(|h| h.dirty.load(Ordering::Relaxed))
    }

    /// Counts the state as not saved (a reload carried a change over, or
    /// the state read could not be stored).
    pub fn mark_state_dirty(&mut self) {
        self.instance
            .access_handler(|h| h.dirty.store(true, Ordering::Relaxed));
    }

    pub fn open_editor(&mut self, title: &str) -> Result<(), String> {
        if self.editor.is_some() {
            return Ok(());
        }
        let gui = self.gui.ok_or("the plugin has no editor")?;
        let handle = self.instance.plugin_handle();
        let config = GuiConfiguration {
            api_type: GuiApiType::WIN32,
            is_floating: false,
        };
        if !gui.is_api_supported(&handle, config) {
            return Err("the editor is not an embedded Windows one".into());
        }
        gui.create(&handle, config)
            .map_err(|e| format!("the editor did not open: {e}"))?;
        let size = gui.get_size(&handle).unwrap_or(GuiSize {
            width: 400,
            height: 300,
        });
        let window = match EditorWindow::open(title, size.width as i32, size.height as i32) {
            Ok(w) => w,
            Err(e) => {
                gui.destroy(&handle);
                return Err(e);
            }
        };
        let parent = Window::from_generic_ptr(GuiApiType::WIN32, window.hwnd());
        if let Err(e) = unsafe { gui.set_parent(&handle, parent) } {
            gui.destroy(&handle);
            return Err(format!("the editor did not open: {e}"));
        }
        let _ = gui.show(&handle);
        window.show();
        self.editor = Some(window);
        Ok(())
    }

    pub fn editor_open(&self) -> bool {
        self.editor.is_some()
    }

    pub fn editor_close_requested(&self) -> bool {
        self.editor.as_ref().is_some_and(|w| w.close_requested())
    }

    /// Between messages on the main thread: the callback the plugin asked
    /// for, and a resize its editor asked for.
    pub fn idle(&mut self) {
        if self
            .instance
            .access_shared_handler(|h| h.callback.swap(false, Ordering::Relaxed))
        {
            self.instance.call_on_main_thread_callback();
        }
        let asked = self
            .instance
            .access_shared_handler(|h| h.resize.lock().unwrap_or_else(|e| e.into_inner()).take());
        if let (Some(window), Some((w, h))) = (&self.editor, asked) {
            window.resize(w as i32, h as i32);
            if let Some(gui) = self.gui {
                let _ = gui.set_size(
                    &self.instance.plugin_handle(),
                    GuiSize {
                        width: w,
                        height: h,
                    },
                );
            }
        }
    }

    pub fn editor_window(&self) -> Option<windows_sys::Win32::Foundation::HWND> {
        self.editor.as_ref().map(|w| w.hwnd())
    }

    pub fn close_editor(&mut self) {
        if let Some(window) = self.editor.take() {
            if let Some(gui) = self.gui {
                gui.destroy(&self.instance.plugin_handle());
            }
            drop(window);
        }
    }

    /// Stops the plugin; `processor` must be the one `load` gave.
    pub fn close(mut self, processor: Processor) {
        self.close_editor();
        let stopped = processor.processor.stop_processing();
        self.instance.deactivate(stopped);
    }
}

impl Processor {
    pub fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], _playing: bool) {
        let frames = input[0]
            .len()
            .min(input[1].len())
            .min(output[0].len())
            .min(output[1].len())
            .min(self.scratch[0].len());
        if frames == 0 {
            return;
        }
        let [a, b] = &mut self.scratch;
        a[..frames].copy_from_slice(&input[0][..frames]);
        b[..frames].copy_from_slice(&input[1][..frames]);
        let ins = self.inputs.with_input_buffers([AudioPortBuffer {
            latency: 0,
            channels: AudioPortBufferType::f32_input_only(
                [&mut a[..frames], &mut b[..frames]]
                    .into_iter()
                    .map(InputChannel::variable),
            ),
        }]);
        let [o0, o1] = output;
        let mut outs = self.outputs.with_output_buffers([AudioPortBuffer {
            latency: 0,
            channels: AudioPortBufferType::f32_output_only(
                [&mut o0[..frames], &mut o1[..frames]].into_iter(),
            ),
        }]);
        self.events_out.clear();
        let events_in = InputEvents::from_buffer(&self.events_in);
        let mut events_out = OutputEvents::from_buffer(&mut self.events_out);
        let _ = self.processor.process(
            &ins,
            &mut outs,
            &events_in,
            &mut events_out,
            Some(self.steady),
            None,
        );
        self.steady += frames as u64;
    }
}

//! A CLAP effect for the engine's plugin tests (D7-0): the same stereo gain,
//! state, editor and faults as the VST3 one (`common.rs`), through Clack.

#[path = "../../common.rs"]
mod common;

use std::cell::Cell;
use std::io::{Read, Write};
use std::sync::Arc;

use clack_extensions::audio_ports::{
    AudioPortFlags, AudioPortInfo, AudioPortInfoWriter, AudioPortType, PluginAudioPorts,
    PluginAudioPortsImpl,
};
use clack_extensions::gui::{
    GuiApiType, GuiConfiguration, GuiSize, PluginGui, PluginGuiImpl, Window,
};
use clack_extensions::render::{PluginRender, PluginRenderImpl, RenderMode};
use clack_extensions::state::{HostState, PluginState, PluginStateImpl};
use clack_plugin::prelude::*;
use clack_plugin::stream::{InputStream, OutputStream};

use common::{Fault, MainOnly, STATE_LEN, Settings};

/// The plugin id the host's tests look for.
pub const PLUGIN_ID: &str = "io.github.mrkkkkk.ice-test-gain";

pub struct TestGain;

impl Plugin for TestGain {
    type AudioProcessor<'a> = Processor<'a>;
    type Shared<'a> = Shared;
    type MainThread<'a> = MainThread<'a>;

    fn declare_extensions(builder: &mut PluginExtensions<Self>, _shared: Option<&Shared>) {
        builder
            .register::<PluginAudioPorts>()
            .register::<PluginRender>()
            .register::<PluginState>()
            .register::<PluginGui>();
    }
}

impl DefaultPluginFactory for TestGain {
    fn get_descriptor() -> PluginDescriptor {
        common::scan_fault();
        PluginDescriptor::new(PLUGIN_ID, "ICE Test Gain")
            .with_vendor("ICE tests")
            .with_features([c"audio-effect", c"stereo"])
    }

    fn new_shared(_host: HostSharedHandle<'_>) -> Result<Shared, PluginError> {
        Ok(Shared {
            settings: Arc::new(Settings::default()),
        })
    }

    fn new_main_thread<'a>(
        host: HostMainThreadHandle<'a>,
        shared: &'a Shared,
    ) -> Result<MainThread<'a>, PluginError> {
        // The editor's change marks the state dirty. The handle is used
        // only while the editor is open, inside the plugin's lifetime.
        if let Some(state) = host.get_extension::<HostState>() {
            let host: HostMainThreadHandle<'static> = unsafe { host.with_arbitrary_lifetime() };
            let host = MainOnly::new((state, host));
            shared.settings.set_on_change(Some(Box::new(move || {
                let (state, host) = host.get();
                state.mark_dirty(host);
            })));
        }
        Ok(MainThread {
            shared,
            window: Cell::new(0),
        })
    }
}

pub struct Shared {
    settings: Arc<Settings>,
}

impl PluginShared<'_> for Shared {}

pub struct MainThread<'a> {
    shared: &'a Shared,
    /// The editor's window (an HWND as an integer, 0 = none).
    window: Cell<isize>,
}

impl<'a> PluginMainThread<'a, Shared> for MainThread<'a> {}

pub struct Processor<'a> {
    shared: &'a Shared,
}

impl<'a> PluginAudioProcessor<'a, Shared, MainThread<'a>> for Processor<'a> {
    fn activate(
        _host: HostAudioProcessorHandle<'a>,
        _main_thread: &MainThread<'a>,
        shared: &'a Shared,
        _config: PluginAudioConfiguration,
    ) -> Result<Self, PluginError> {
        Ok(Processor { shared })
    }

    fn process(
        &mut self,
        _process: Process,
        mut audio: Audio,
        _events: Events,
    ) -> Result<ProcessStatus, PluginError> {
        let settings = &self.shared.settings;
        for mut port in &mut audio {
            let Some(channels) = port.channels()?.into_f32() else {
                continue;
            };
            for channel in channels {
                match channel {
                    ChannelPair::InputOnly(_) => {}
                    ChannelPair::OutputOnly(out) => out.fill(0.0),
                    ChannelPair::InputOutput(input, output) => settings.process(input, output),
                    ChannelPair::InPlace(buf) => {
                        // The faults first; then the gain in place.
                        match settings.fault() {
                            Fault::None | Fault::CrashInEditor => {
                                let gain = settings.gain();
                                buf.iter_mut().for_each(|s| *s *= gain);
                            }
                            _ => {
                                let copy = buf.to_vec();
                                settings.process(&copy, buf);
                            }
                        }
                    }
                }
            }
        }
        Ok(ProcessStatus::Continue)
    }
}

impl PluginAudioPortsImpl for MainThread<'_> {
    fn count(&self, _is_input: bool) -> u32 {
        1
    }

    fn get(&self, index: u32, is_input: bool, writer: &mut AudioPortInfoWriter) {
        if index == 0 {
            writer.set(&AudioPortInfo {
                id: ClapId::new(0),
                name: if is_input {
                    b"Stereo In"
                } else {
                    b"Stereo Out"
                },
                channel_count: 2,
                flags: AudioPortFlags::IS_MAIN,
                port_type: Some(AudioPortType::STEREO),
                in_place_pair: None,
            });
        }
    }
}

impl PluginRenderImpl for MainThread<'_> {
    fn has_hard_realtime_requirement(&self) -> bool {
        false
    }

    fn set(&self, mode: RenderMode) -> Result<(), PluginError> {
        self.shared
            .settings
            .set_offline(mode == RenderMode::Offline);
        Ok(())
    }
}

impl PluginStateImpl for MainThread<'_> {
    fn save(&self, output: &mut OutputStream) -> Result<(), PluginError> {
        output.write_all(&self.shared.settings.save())?;
        Ok(())
    }

    fn load(&self, input: &mut InputStream) -> Result<(), PluginError> {
        let mut bytes = Vec::new();
        input.read_to_end(&mut bytes)?;
        if bytes.len() != STATE_LEN || !self.shared.settings.load(&bytes) {
            return Err(PluginError::Message("not an ICE test state"));
        }
        Ok(())
    }
}

impl PluginGuiImpl for MainThread<'_> {
    fn is_api_supported(&self, config: GuiConfiguration) -> bool {
        config.api_type == GuiApiType::WIN32 && !config.is_floating
    }

    fn get_preferred_api(&self) -> Option<GuiConfiguration<'_>> {
        Some(GuiConfiguration {
            api_type: GuiApiType::WIN32,
            is_floating: false,
        })
    }

    fn create(&self, config: GuiConfiguration) -> Result<(), PluginError> {
        if self.is_api_supported(config) {
            Ok(())
        } else {
            Err(PluginError::Message("only an embedded win32 window"))
        }
    }

    fn destroy(&self) {
        let window = self.window.replace(0);
        #[cfg(windows)]
        common::editor::close(window as _);
        #[cfg(not(windows))]
        let _ = window;
    }

    fn set_scale(&self, _scale: f64) -> Result<(), PluginError> {
        Ok(())
    }

    fn get_size(&self) -> Option<GuiSize> {
        Some(GuiSize {
            width: 320,
            height: 120,
        })
    }

    fn set_size(&self, _size: GuiSize) -> Result<(), PluginError> {
        Ok(())
    }

    fn set_parent(&self, window: Window) -> Result<(), PluginError> {
        if self.shared.settings.fault() == Fault::CrashInEditor {
            common::crash();
        }
        let Some(parent) = window.as_win32_hwnd() else {
            return Err(PluginError::Message("not a win32 window"));
        };
        #[cfg(windows)]
        {
            let opened = common::editor::open(parent, self.shared.settings.clone(), "CLAP");
            if opened.is_null() {
                return Err(PluginError::Message("the window did not open"));
            }
            self.window.set(opened as isize);
            Ok(())
        }
        #[cfg(not(windows))]
        {
            let _ = parent;
            Err(PluginError::Message("only on Windows"))
        }
    }

    fn set_transient(&self, _window: Window) -> Result<(), PluginError> {
        Err(PluginError::Message("not floating"))
    }

    fn show(&self) -> Result<(), PluginError> {
        Ok(())
    }

    fn hide(&self) -> Result<(), PluginError> {
        Ok(())
    }
}

clack_export_entry!(SinglePluginEntry<TestGain>);

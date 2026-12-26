//! The plugins the engine's inserts run (D7-3, docs/mix-design.md §7): the
//! main thread's side. [`Host::load`] loads one for a [`ChainJob`] (with
//! its state), hands the audio thread an [`Effect`] over its processor,
//! and keeps the plugin; [`Host::collect`] closes the plugins whose effect
//! came back from the audio thread (dropped) once the server no longer
//! needs them ([`Server::is_live`]). Editors open in windows of their own
//! on this thread ([`Host::idle`] pumps them).
//!
//! Every call into a plugin, here and on the audio thread, is marked in the
//! crumbs ([`crate::guard::crumbs`]) with the insert's serial, so the desktop
//! learns which plugin a crash or a hang came from.
//!
//! Without plugin support (another platform, or the `plugins` feature off)
//! every load fails with [`NO_PLUGINS`].
//!
//! [`ChainJob`]: crate::server::ChainJob
//! [`Effect`]: crate::mix::Effect
//! [`Server::is_live`]: crate::server::Server::is_live

use serde_json::Value;

use crate::server::{Loaded, PluginLoad};

/// Why a load fails in an engine built without plugin support.
pub const NO_PLUGINS: &str = "this engine has no plugin support";

#[cfg(all(feature = "plugins", windows))]
mod imp {
    use std::cell::UnsafeCell;
    use std::collections::BTreeMap;
    use std::sync::Arc;

    use serde_json::Value;

    use crate::guard::{Doing, SOME_PLUGIN, Thread, crumbs};
    use crate::mix::{BLOCK, Effect};
    use crate::plugin::{self, Plugin, Processor};
    use crate::server::{Loaded, PluginLoad, StateFrom};

    /// A processor shared by the audio thread's effect and the host, which
    /// takes it back only once the effect is gone (`Arc::try_unwrap`).
    struct Cell(UnsafeCell<Processor>);

    // Only one side touches it: the effect while it lives, then the host.
    unsafe impl Send for Cell {}
    unsafe impl Sync for Cell {}

    struct HostedEffect(Arc<Cell>, u32);

    impl Effect for HostedEffect {
        fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], playing: bool) {
            let _mark = crumbs().mark(Thread::Audio, self.1, Doing::Process);
            // SAFETY: the host never touches the processor while an effect
            // holds it (it waits for the strong count to be 1).
            unsafe { (*self.0.0.get()).process(input, output, playing) }
        }
    }

    /// Marks a main-thread call into the plugin with this serial.
    fn mark(serial: u64, doing: Doing) -> crate::guard::Mark<'static> {
        crumbs().mark(Thread::Main, crumb_of(serial), doing)
    }

    fn crumb_of(serial: u64) -> u32 {
        u32::try_from(serial).unwrap_or(u32::MAX)
    }

    struct Hosted {
        plugin: Plugin,
        processor: Arc<Cell>,
        /// The editor's `who` while it is open.
        editor: Option<Value>,
    }

    #[derive(Default)]
    pub struct Host {
        plugins: BTreeMap<u64, Hosted>,
    }

    impl Host {
        pub fn load(&mut self, load: &PluginLoad, rate: u32) -> Result<Loaded, String> {
            let state = match &load.state {
                StateFrom::Nothing => None,
                StateFrom::File(path) => {
                    Some(std::fs::read(path).map_err(|e| format!("{}: {e}", path.display())))
                }
                StateFrom::Instance(serial) => self.plugins.get_mut(serial).map(|h| {
                    let _mark = mark(*serial, Doing::State);
                    h.plugin.save_state()
                }),
            };
            let _mark = mark(load.serial, Doing::Load);
            let (mut plugin, processor) =
                plugin::load(&load.path, load.plugin.as_deref(), f64::from(rate), BLOCK)?;
            let state_error = match state {
                None => None,
                Some(Ok(bytes)) => plugin.load_state(&bytes).err(),
                Some(Err(why)) => Some(why),
            };
            if let Some(why) = &state_error {
                eprintln!("ice-engine: {}: state: {why}", load.path.display());
            }
            let processor = Arc::new(Cell(UnsafeCell::new(processor)));
            self.plugins.insert(
                load.serial,
                Hosted {
                    plugin,
                    processor: processor.clone(),
                    editor: None,
                },
            );
            Ok(Loaded {
                effect: Box::new(HostedEffect(processor, crumb_of(load.serial))),
                state_error,
            })
        }

        pub fn collect(&mut self, live: &dyn Fn(u64) -> bool) -> Vec<Value> {
            let gone: Vec<u64> = self
                .plugins
                .iter()
                .filter(|(serial, h)| Arc::strong_count(&h.processor) == 1 && !live(**serial))
                .map(|(serial, _)| *serial)
                .collect();
            let mut closed = Vec::new();
            for serial in gone {
                let mut h = self.plugins.remove(&serial).expect("listed");
                let _mark = mark(serial, Doing::Close);
                if let Some(who) = h.editor.take() {
                    h.plugin.close_editor();
                    closed.push(who);
                }
                let Ok(cell) = Arc::try_unwrap(h.processor) else {
                    unreachable!("the count was 1");
                };
                h.plugin.close(cell.0.into_inner());
            }
            closed
        }

        pub fn editor(
            &mut self,
            serial: u64,
            open: bool,
            title: &str,
            who: Value,
        ) -> Result<(), String> {
            let h = self
                .plugins
                .get_mut(&serial)
                .ok_or("the plugin is not loaded")?;
            let _mark = mark(serial, Doing::Editor);
            if open {
                h.plugin.open_editor(title)?;
                h.editor = Some(who);
            } else {
                h.plugin.close_editor();
                h.editor = None;
            }
            Ok(())
        }

        pub fn idle(&mut self) -> Vec<Value> {
            {
                // The windows' messages go to whichever editor they are
                // for: named when only one is open.
                let mut open = self.plugins.iter().filter(|(_, h)| h.editor.is_some());
                let serial = match (open.next(), open.next()) {
                    (Some((serial, _)), None) => crumb_of(*serial),
                    _ => SOME_PLUGIN,
                };
                let _mark = crumbs().mark(Thread::Main, serial, Doing::Idle);
                plugin::window::pump();
            }
            let mut closed = Vec::new();
            for (serial, h) in self.plugins.iter_mut() {
                let _mark = mark(*serial, Doing::Idle);
                h.plugin.idle();
                if h.plugin.editor_close_requested() {
                    h.plugin.close_editor();
                    closed.extend(h.editor.take());
                }
            }
            closed
        }

        pub fn busy(&self) -> bool {
            !self.plugins.is_empty()
        }

        pub fn save_state(&mut self, serial: u64) -> Result<Vec<u8>, String> {
            let h = self
                .plugins
                .get_mut(&serial)
                .ok_or("the plugin is not loaded")?;
            let _mark = mark(serial, Doing::State);
            h.plugin.save_state()
        }

        pub fn editor_open(&self, serial: u64) -> bool {
            self.plugins
                .get(&serial)
                .is_some_and(|h| h.plugin.editor_open())
        }
    }
}

#[cfg(not(all(feature = "plugins", windows)))]
mod imp {
    use serde_json::Value;

    use crate::server::{Loaded, PluginLoad};

    #[derive(Default)]
    pub struct Host;

    impl Host {
        pub fn load(&mut self, _load: &PluginLoad, _rate: u32) -> Result<Loaded, String> {
            Err(super::NO_PLUGINS.into())
        }

        pub fn collect(&mut self, _live: &dyn Fn(u64) -> bool) -> Vec<Value> {
            Vec::new()
        }

        pub fn editor(
            &mut self,
            _serial: u64,
            _open: bool,
            _title: &str,
            _who: Value,
        ) -> Result<(), String> {
            Err(super::NO_PLUGINS.into())
        }

        pub fn idle(&mut self) -> Vec<Value> {
            Vec::new()
        }

        pub fn busy(&self) -> bool {
            false
        }

        pub fn save_state(&mut self, _serial: u64) -> Result<Vec<u8>, String> {
            Err(super::NO_PLUGINS.into())
        }

        pub fn editor_open(&self, _serial: u64) -> bool {
            false
        }
    }
}

/// The plugins loaded for inserts. Lives on the main thread (a plugin's
/// main side is not `Send`).
#[derive(Default)]
pub struct Host(imp::Host);

impl Host {
    pub fn new() -> Self {
        Self::default()
    }

    /// Loads one plugin of a job at `rate`, its state from a file or from
    /// the instance it replaces (a state that does not load is
    /// `state_error`; the plugin runs with its defaults).
    pub fn load(&mut self, load: &PluginLoad, rate: u32) -> Result<Loaded, String> {
        self.0.load(load, rate)
    }

    /// Closes the plugins whose effect is gone and that are not `live`;
    /// answers the `who` of the editors that closed with them.
    pub fn collect(&mut self, live: &dyn Fn(u64) -> bool) -> Vec<Value> {
        self.0.collect(live)
    }

    /// Opens or closes the editor of the plugin with `serial`.
    pub fn editor(
        &mut self,
        serial: u64,
        open: bool,
        title: &str,
        who: Value,
    ) -> Result<(), String> {
        self.0.editor(serial, open, title, who)
    }

    /// Between messages: the editors' windows, the plugins' main-thread
    /// callbacks; answers the `who` of the editors closed by their ×.
    pub fn idle(&mut self) -> Vec<Value> {
        self.0.idle()
    }

    /// Some plugin is loaded (the main loop then idles often).
    pub fn busy(&self) -> bool {
        self.0.busy()
    }

    /// The state of the plugin with `serial` (its own bytes).
    pub fn save_state(&mut self, serial: u64) -> Result<Vec<u8>, String> {
        self.0.save_state(serial)
    }

    /// The editor of `serial` is open.
    pub fn editor_open(&self, serial: u64) -> bool {
        self.0.editor_open(serial)
    }
}

/// Runs a job's loads on `host` (the main thread, no lock held).
pub fn run_loads(
    host: &mut Host,
    job: &crate::server::ChainJob,
) -> Vec<(u64, Result<Loaded, String>)> {
    job.loads
        .iter()
        .map(|load| (load.serial, host.load(load, job.rate)))
        .collect()
}

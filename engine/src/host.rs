//! The plugins the engine's inserts run (D7-3, docs/mix-design.md §7): the
//! main thread's side. [`Host::load`] loads one for a [`ChainJob`] (with
//! its state), hands the audio thread an [`Effect`] over its processor,
//! and keeps the plugin; [`Host::collect`] closes the plugins whose effect
//! came back from the audio thread (dropped) once the server no longer
//! needs them ([`Server::is_live`]). Editors open in windows of their own
//! on this thread ([`Host::idle`] pumps them).
//!
//! Every call into a plugin, here and on the audio thread, is marked in the
//! crumbs ([`crate::guard::crumbs`]) with the insert's number (`crumb`), so
//! the desktop learns which plugin a crash or a hang came from.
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
    use std::time::{Duration, Instant};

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

    /// Marks a main-thread call into the plugin the crumbs name `crumb`.
    fn mark(crumb: u32, doing: Doing) -> crate::guard::Mark<'static> {
        crumbs().mark(Thread::Main, crumb, doing)
    }

    /// Runs silence through a plugin whose first blocks take long (the
    /// SYNCROOM bridge: 0.4 s, then 25 ms, D8-0) here, not on the audio
    /// thread: [`WARM_BLOCKS`] at least, until one is quick or
    /// [`WARM_LIMIT`] passed.
    fn warm_up(crumb: u32, processor: &mut Processor) {
        let silence = [0.0f32; BLOCK];
        let (mut l, mut r) = ([0.0f32; BLOCK], [0.0f32; BLOCK]);
        let began = Instant::now();
        for block in 1.. {
            let at = Instant::now();
            {
                let _mark = mark(crumb, Doing::Process);
                processor.process([&silence, &silence], [&mut l, &mut r], false);
            }
            let quick = at.elapsed() < WARM_ENOUGH;
            if (quick && block >= WARM_BLOCKS) || began.elapsed() >= WARM_LIMIT {
                return;
            }
        }
    }

    const WARM_BLOCKS: u32 = 3;
    const WARM_ENOUGH: Duration = Duration::from_millis(5);
    const WARM_LIMIT: Duration = Duration::from_secs(1);

    struct Hosted {
        plugin: Plugin,
        /// Its number in the crumbs.
        crumb: u32,
        processor: Arc<Cell>,
        /// The editor's `who` while it is open.
        editor: Option<Value>,
    }

    #[derive(Default)]
    pub struct Host {
        plugins: BTreeMap<u64, Hosted>,
        /// To write a file, not to play (#328).
        pub offline: bool,
    }

    impl Host {
        pub fn load(&mut self, load: &PluginLoad, rate: u32) -> Result<Loaded, String> {
            let mut carried = false;
            let state = match &load.state {
                StateFrom::Nothing => None,
                StateFrom::File(path) => {
                    Some(std::fs::read(path).map_err(|e| format!("{}: {e}", path.display())))
                }
                StateFrom::Instance(serial) => self.plugins.get_mut(serial).map(|h| {
                    let _mark = mark(h.crumb, Doing::State);
                    // A change not in the song yet stays one in the new
                    // instance (the old one is not saved by this).
                    let unsaved = h.plugin.state_dirty();
                    let state = h.plugin.save_state();
                    if unsaved {
                        h.plugin.mark_state_dirty();
                        carried = true;
                    }
                    state
                }),
            };
            let _mark = mark(load.crumb, Doing::Load);
            let (mut plugin, processor) = plugin::load_for(
                &load.path,
                load.plugin.as_deref(),
                f64::from(rate),
                BLOCK,
                self.offline,
            )?;
            let state_error = match state {
                None => None,
                Some(Ok(bytes)) => plugin.load_state(&bytes).err(),
                Some(Err(why)) => Some(why),
            };
            if let Some(why) = &state_error {
                eprintln!("ice-engine: {}: state: {why}", load.path.display());
            } else if carried {
                plugin.mark_state_dirty();
            }
            let mut processor = processor;
            if load.warm_up {
                warm_up(load.crumb, &mut processor);
            }
            // Asked once it holds its state (a setting may change it).
            let latency = plugin.latency();
            let processor = Arc::new(Cell(UnsafeCell::new(processor)));
            self.plugins.insert(
                load.serial,
                Hosted {
                    plugin,
                    crumb: load.crumb,
                    processor: processor.clone(),
                    editor: None,
                },
            );
            Ok(Loaded {
                effect: Box::new(HostedEffect(processor, load.crumb)),
                state_error,
                latency,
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
                let _mark = mark(h.crumb, Doing::Close);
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
            let _mark = mark(h.crumb, Doing::Editor);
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
                let crumb = match (open.next(), open.next()) {
                    (Some((_, h)), None) => h.crumb,
                    _ => SOME_PLUGIN,
                };
                let _mark = crumbs().mark(Thread::Main, crumb, Doing::Idle);
                plugin::window::pump();
            }
            let mut closed = Vec::new();
            for h in self.plugins.values_mut() {
                let _mark = mark(h.crumb, Doing::Idle);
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

        pub fn unsaved(&mut self) -> std::collections::BTreeSet<u64> {
            self.plugins
                .iter_mut()
                .filter_map(|(serial, h)| h.plugin.state_dirty().then_some(*serial))
                .collect()
        }

        pub fn mark_unsaved(&mut self, serial: u64) {
            if let Some(h) = self.plugins.get_mut(&serial) {
                h.plugin.mark_state_dirty();
            }
        }

        pub fn latencies(&mut self) -> Vec<(u64, u32)> {
            let mut changed = Vec::new();
            for (serial, h) in &mut self.plugins {
                if h.plugin.take_latency_change() {
                    let _mark = mark(h.crumb, Doing::Idle);
                    changed.push((*serial, h.plugin.latency()));
                }
            }
            changed
        }

        pub fn save_state(&mut self, serial: u64) -> Result<Vec<u8>, String> {
            let h = self
                .plugins
                .get_mut(&serial)
                .ok_or("the plugin is not loaded")?;
            let _mark = mark(h.crumb, Doing::State);
            h.plugin.save_state()
        }

        pub fn read_state(&mut self, serial: u64) -> Result<Vec<u8>, String> {
            let h = self
                .plugins
                .get_mut(&serial)
                .ok_or("the plugin is not loaded")?;
            let _mark = mark(h.crumb, Doing::State);
            h.plugin.read_state()
        }

        pub fn editor_open(&self, serial: u64) -> bool {
            self.plugins
                .get(&serial)
                .is_some_and(|h| h.plugin.editor_open())
        }

        pub fn holds(&self, serial: u64) -> bool {
            self.plugins.contains_key(&serial)
        }
    }
}

#[cfg(not(all(feature = "plugins", windows)))]
mod imp {
    use serde_json::Value;

    use crate::server::{Loaded, PluginLoad};

    #[derive(Default)]
    pub struct Host {
        pub offline: bool,
    }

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

        pub fn unsaved(&mut self) -> std::collections::BTreeSet<u64> {
            std::collections::BTreeSet::new()
        }

        pub fn mark_unsaved(&mut self, _serial: u64) {}

        pub fn latencies(&mut self) -> Vec<(u64, u32)> {
            Vec::new()
        }

        pub fn save_state(&mut self, _serial: u64) -> Result<Vec<u8>, String> {
            Err(super::NO_PLUGINS.into())
        }

        pub fn read_state(&mut self, _serial: u64) -> Result<Vec<u8>, String> {
            Err(super::NO_PLUGINS.into())
        }

        pub fn editor_open(&self, _serial: u64) -> bool {
            false
        }

        pub fn holds(&self, _serial: u64) -> bool {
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

    /// Its plugins are told they work for a file, not for the ear (#328).
    pub fn offline() -> Self {
        let mut host = Self::new();
        host.0.offline = true;
        host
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

    /// The serials of the plugins that said their state changed since it
    /// was last saved or loaded (D7-3b; no call into the plugin).
    pub fn unsaved(&mut self) -> std::collections::BTreeSet<u64> {
        self.0.unsaved()
    }

    /// The plugins whose latency changed since they were loaded or last
    /// asked (VST3 `kLatencyChanged`, CLAP `latency.changed`), with the
    /// latency they say now (D7-3c).
    pub fn latencies(&mut self) -> Vec<(u64, u32)> {
        self.0.latencies()
    }

    /// Counts the state of the plugin with `serial` as not saved again
    /// (what [`Host::save_state`] gave could not be stored).
    pub fn mark_unsaved(&mut self, serial: u64) {
        self.0.mark_unsaved(serial)
    }

    /// The state of the plugin with `serial` (its own bytes).
    pub fn save_state(&mut self, serial: u64) -> Result<Vec<u8>, String> {
        self.0.save_state(serial)
    }

    /// The same, without counting it as saved.
    pub fn read_state(&mut self, serial: u64) -> Result<Vec<u8>, String> {
        self.0.read_state(serial)
    }

    /// The plugin with `serial` is not closed yet.
    pub fn holds(&self, serial: u64) -> bool {
        self.0.holds(serial)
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

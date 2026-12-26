//! What keeps a plugin's faults from becoming the engine's (D7,
//! docs/mix-design.md §3), platform-free so CI tests it:
//!
//! - **Crumbs**: before calling a plugin the engine writes which insert it
//!   calls and what for into a slot of memory the desktop shares; after the
//!   call it clears the slot. A crashed engine sends nothing, so the
//!   desktop reads the slots to learn which plugin took it down (an empty
//!   slot: not a plugin). One slot per thread that calls plugins (the audio
//!   thread, the main thread), so one never clears the other's. A store is
//!   one atomic write: the audio thread may do it.
//! - **Silence for bad numbers**: a plugin's output with NaN or infinity
//!   becomes silence, and the insert is treated as stopped.

use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};

/// The slots marked when no shared ones were given (`--crumbs`).
static LOCAL: [AtomicU64; SLOTS] = [AtomicU64::new(0), AtomicU64::new(0)];
static SHARED: OnceLock<&'static [AtomicU64; SLOTS]> = OnceLock::new();

/// Makes `slots` the ones [`crumbs`] marks (once; false after that).
pub fn share(slots: &'static [AtomicU64; SLOTS]) -> bool {
    SHARED.set(slots).is_ok()
}

/// The engine's crumbs: the shared slots, else slots of its own.
pub fn crumbs() -> Crumbs<'static> {
    Crumbs::new(SHARED.get().copied().unwrap_or(&LOCAL))
}

/// The insert a crumb names when the plugin is not known (the editors'
/// windows' messages, with several open).
pub const SOME_PLUGIN: u32 = 0;

/// The threads that call plugins, one slot each.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(usize)]
pub enum Thread {
    Audio = 0,
    Main = 1,
}

pub const SLOTS: usize = 2;

/// What the plugin was called for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Doing {
    Load = 1,
    Process = 2,
    Editor = 3,
    State = 4,
    /// Its idle time: callbacks it asked for, its editor's window messages.
    Idle = 5,
    Close = 6,
}

impl Doing {
    fn from_u8(v: u8) -> Option<Doing> {
        match v {
            1 => Some(Doing::Load),
            2 => Some(Doing::Process),
            3 => Some(Doing::Editor),
            4 => Some(Doing::State),
            5 => Some(Doing::Idle),
            6 => Some(Doing::Close),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Doing::Load => "load",
            Doing::Process => "process",
            Doing::Editor => "editor",
            Doing::State => "state",
            Doing::Idle => "idle",
            Doing::Close => "close",
        }
    }
}

/// One slot's reading: the insert (an index the engine gives) and what.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Crumb {
    pub insert: u32,
    pub doing: Doing,
}

fn encode(crumb: Crumb) -> u64 {
    // `doing` is never 0, so 0 stays "empty".
    ((crumb.doing as u64) << 32) | u64::from(crumb.insert)
}

fn decode(value: u64) -> Option<Crumb> {
    Some(Crumb {
        insert: (value & 0xFFFF_FFFF) as u32,
        doing: Doing::from_u8((value >> 32) as u8)?,
    })
}

/// The slots, wherever they live (shared memory, or a test's array).
pub struct Crumbs<'a> {
    slots: &'a [AtomicU64; SLOTS],
}

impl<'a> Crumbs<'a> {
    pub fn new(slots: &'a [AtomicU64; SLOTS]) -> Self {
        Crumbs { slots }
    }

    /// Marks a call; the mark goes when the returned guard drops (after the
    /// call returned). A crash never drops it.
    pub fn mark(&self, thread: Thread, insert: u32, doing: Doing) -> Mark<'a> {
        let slot = &self.slots[thread as usize];
        slot.store(encode(Crumb { insert, doing }), Ordering::Release);
        Mark { slot }
    }

    pub fn read(&self, thread: Thread) -> Option<Crumb> {
        decode(self.slots[thread as usize].load(Ordering::Acquire))
    }

    /// Empties every slot (the desktop, before it starts an engine).
    pub fn clear(&self) {
        for slot in self.slots {
            slot.store(0, Ordering::Release);
        }
    }

    /// Every slot's reading (what the desktop reads after a crash).
    pub fn read_all(&self) -> [Option<Crumb>; SLOTS] {
        [self.read(Thread::Audio), self.read(Thread::Main)]
    }
}

/// Clears its slot when dropped.
pub struct Mark<'a> {
    slot: &'a AtomicU64,
}

impl Drop for Mark<'_> {
    fn drop(&mut self) {
        self.slot.store(0, Ordering::Release);
    }
}

/// True when every sample is a number; otherwise the buffer becomes
/// silence and the caller stops the insert.
pub fn finite_or_silence(buffer: &mut [f32]) -> bool {
    if buffer.iter().all(|s| s.is_finite()) {
        true
    } else {
        buffer.fill(0.0);
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mark_shows_until_the_call_returns() {
        let slots = [AtomicU64::new(0), AtomicU64::new(0)];
        let crumbs = Crumbs::new(&slots);
        assert_eq!(crumbs.read_all(), [None, None]);
        {
            let _mark = crumbs.mark(Thread::Audio, 0, Doing::Process);
            assert_eq!(
                crumbs.read(Thread::Audio),
                Some(Crumb {
                    insert: 0,
                    doing: Doing::Process
                })
            );
        }
        assert_eq!(crumbs.read(Thread::Audio), None);
    }

    #[test]
    fn each_thread_keeps_its_own_mark() {
        let slots = [AtomicU64::new(0), AtomicU64::new(0)];
        let crumbs = Crumbs::new(&slots);
        let editor = crumbs.mark(Thread::Main, 7, Doing::Editor);
        {
            let _process = crumbs.mark(Thread::Audio, 3, Doing::Process);
        }
        // The audio thread's call returned; the editor's has not.
        assert_eq!(
            crumbs.read_all(),
            [
                None,
                Some(Crumb {
                    insert: 7,
                    doing: Doing::Editor
                })
            ]
        );
        drop(editor);
        assert_eq!(crumbs.read_all(), [None, None]);
    }

    #[test]
    fn the_engine_marks_its_own_slots_until_shared_ones_come_and_clear_empties_them() {
        let slots: &'static [AtomicU64; SLOTS] =
            Box::leak(Box::new([AtomicU64::new(0), AtomicU64::new(0)]));
        let before = crumbs().mark(Thread::Main, 5, Doing::Idle);
        assert_eq!(slots[1].load(Ordering::Acquire), 0);
        drop(before);
        assert!(share(slots));
        assert!(!share(slots));
        let _mark = crumbs().mark(Thread::Main, 5, Doing::Idle);
        let shared = Crumbs::new(slots);
        assert_eq!(
            shared.read(Thread::Main),
            Some(Crumb {
                insert: 5,
                doing: Doing::Idle
            })
        );
        shared.clear();
        assert_eq!(shared.read_all(), [None, None]);
    }

    #[test]
    fn a_crumb_survives_its_encoding() {
        for doing in [
            Doing::Load,
            Doing::Process,
            Doing::Editor,
            Doing::State,
            Doing::Idle,
            Doing::Close,
        ] {
            for insert in [0, 1, 63, u32::MAX] {
                let crumb = Crumb { insert, doing };
                assert_eq!(decode(encode(crumb)), Some(crumb));
            }
        }
        assert_eq!(decode(0), None);
        assert_eq!(decode(7 << 32 | 1), None);
        assert_eq!(decode(1), None);
    }

    #[test]
    fn bad_numbers_become_silence() {
        let mut fine = [0.5, -0.25, 0.0];
        assert!(finite_or_silence(&mut fine));
        assert_eq!(fine, [0.5, -0.25, 0.0]);
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut buffer = [0.5, bad, 0.25];
            assert!(!finite_or_silence(&mut buffer));
            assert_eq!(buffer, [0.0; 3]);
        }
    }
}

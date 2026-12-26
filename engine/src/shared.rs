//! The crumbs' slots in memory the desktop shares with the engine (a named
//! file mapping, no file). The desktop creates it before starting the
//! engine and keeps it open, so the slots outlive a crash; the engine
//! opens it by the name it was given (`--crumbs <name>`).

use std::sync::atomic::AtomicU64;

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Memory::{
    CreateFileMappingW, FILE_MAP_ALL_ACCESS, MEMORY_MAPPED_VIEW_ADDRESS, MapViewOfFile,
    OpenFileMappingW, PAGE_READWRITE, UnmapViewOfFile,
};

use crate::guard::{Crumbs, SLOTS};

const SIZE: usize = std::mem::size_of::<[AtomicU64; SLOTS]>();

pub struct SharedCrumbs {
    mapping: HANDLE,
    view: MEMORY_MAPPED_VIEW_ADDRESS,
}

// The view is plain memory used only through atomics.
unsafe impl Send for SharedCrumbs {}
unsafe impl Sync for SharedCrumbs {}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

impl SharedCrumbs {
    /// Makes the slots (the desktop's side), all empty.
    pub fn create(name: &str) -> Result<SharedCrumbs, String> {
        let name = wide(name);
        let mapping = unsafe {
            CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                std::ptr::null(),
                PAGE_READWRITE,
                0,
                SIZE as u32,
                name.as_ptr(),
            )
        };
        Self::map(mapping)
    }

    /// Opens the slots the desktop made (the engine's side).
    pub fn open(name: &str) -> Result<SharedCrumbs, String> {
        let name = wide(name);
        let mapping = unsafe { OpenFileMappingW(FILE_MAP_ALL_ACCESS, 0, name.as_ptr()) };
        Self::map(mapping)
    }

    fn map(mapping: HANDLE) -> Result<SharedCrumbs, String> {
        if mapping.is_null() {
            return Err(format!(
                "no shared memory for the crumbs ({})",
                std::io::Error::last_os_error()
            ));
        }
        let view = unsafe { MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, SIZE) };
        if view.Value.is_null() {
            unsafe {
                CloseHandle(mapping);
            }
            return Err("the crumbs' memory did not map".into());
        }
        Ok(SharedCrumbs { mapping, view })
    }

    pub fn crumbs(&self) -> Crumbs<'_> {
        Crumbs::new(self.slots())
    }

    pub fn slots(&self) -> &[AtomicU64; SLOTS] {
        // A new mapping is zeroed (all slots empty) and page-aligned.
        unsafe { &*(self.view.Value as *const [AtomicU64; SLOTS]) }
    }

    /// Makes these the slots [`crate::guard::crumbs`] marks, for the rest
    /// of the process (the engine's side; the mapping is never closed).
    pub fn share(self) -> bool {
        let kept: &'static SharedCrumbs = Box::leak(Box::new(self));
        crate::guard::share(kept.slots())
    }
}

impl Drop for SharedCrumbs {
    fn drop(&mut self) {
        unsafe {
            UnmapViewOfFile(self.view);
            CloseHandle(self.mapping);
        }
    }
}

//! What both test plugins share (included with `#[path]`): the state, the
//! faults and the editor window.
//!
//! The state is 10 bytes: `ICET`, version 1, the gain (f32, little endian)
//! and the fault. A host sets a fault by setting the state, so every test
//! runs through the plugin's real entry points.

use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, Ordering};

pub const STATE_LEN: usize = 10;

/// What the plugin does wrong, for the host's tests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Fault {
    None = 0,
    /// Writes through a null pointer while processing (the audio thread).
    CrashInProcess = 1,
    /// Never returns from processing.
    HangInProcess = 2,
    /// Gives NaN for every sample.
    Nan = 3,
    /// Writes through a null pointer while its editor opens (the main thread).
    CrashInEditor = 4,
    /// Silent unless it was told that it works for a file (#328).
    OnlyOffline = 5,
}

impl Fault {
    pub fn from_u8(v: u8) -> Fault {
        match v {
            1 => Fault::CrashInProcess,
            2 => Fault::HangInProcess,
            3 => Fault::Nan,
            4 => Fault::CrashInEditor,
            5 => Fault::OnlyOffline,
            _ => Fault::None,
        }
    }
}

/// What tells the host the state changed (its handler or its host handle),
/// called only on the main thread, by the editor.
type OnChange = Box<dyn Fn() + Send>;

/// Holds what may be used on the main thread only, inside a `Send` closure.
pub struct MainOnly<T>(T);

// SAFETY: only the editor (the main thread) calls the closure holding it.
unsafe impl<T> Send for MainOnly<T> {}

impl<T> MainOnly<T> {
    pub fn new(value: T) -> Self {
        MainOnly(value)
    }

    /// A method, not the field, so a closure captures the wrapper whole.
    pub fn get(&self) -> &T {
        &self.0
    }
}

/// The plugin's settings, shared by the processor and the editor.
pub struct Settings {
    gain: AtomicU32,
    fault: AtomicU8,
    offline: AtomicBool,
    on_change: std::sync::Mutex<Option<OnChange>>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            gain: AtomicU32::new(1.0f32.to_bits()),
            fault: AtomicU8::new(0),
            offline: AtomicBool::new(false),
            on_change: std::sync::Mutex::new(None),
        }
    }
}

impl Settings {
    /// What the editor calls after it changed the gain (none = nothing).
    pub fn set_on_change(&self, f: Option<OnChange>) {
        *self.on_change.lock().unwrap() = f;
    }

    /// The editor changed the gain: tell the host.
    pub fn changed(&self) {
        if let Some(f) = self.on_change.lock().unwrap().as_ref() {
            f();
        }
    }

    pub fn gain(&self) -> f32 {
        f32::from_bits(self.gain.load(Ordering::Relaxed))
    }

    pub fn set_gain(&self, gain: f32) {
        self.gain.store(gain.to_bits(), Ordering::Relaxed);
    }

    pub fn fault(&self) -> Fault {
        Fault::from_u8(self.fault.load(Ordering::Relaxed))
    }

    /// What the host said it works for.
    pub fn set_offline(&self, offline: bool) {
        self.offline.store(offline, Ordering::Relaxed);
    }

    pub fn save(&self) -> [u8; STATE_LEN] {
        let mut out = [0u8; STATE_LEN];
        out[..4].copy_from_slice(b"ICET");
        out[4] = 1;
        out[5..9].copy_from_slice(&self.gain().to_le_bytes());
        out[9] = self.fault() as u8;
        out
    }

    /// Takes a saved state; false (nothing changed) for anything else.
    pub fn load(&self, bytes: &[u8]) -> bool {
        if bytes.len() != STATE_LEN || &bytes[..4] != b"ICET" || bytes[4] != 1 {
            return false;
        }
        let gain = f32::from_le_bytes([bytes[5], bytes[6], bytes[7], bytes[8]]);
        if !gain.is_finite() {
            return false;
        }
        self.set_gain(gain);
        self.fault.store(bytes[9], Ordering::Relaxed);
        true
    }

    /// Processes one channel: the gain, or the fault.
    pub fn process(&self, input: &[f32], output: &mut [f32]) {
        match self.fault() {
            Fault::CrashInProcess => crash(),
            Fault::HangInProcess => hang(),
            Fault::Nan => output.fill(f32::NAN),
            Fault::OnlyOffline if !self.offline.load(Ordering::Relaxed) => output.fill(0.0),
            _ => {
                let gain = self.gain();
                for (o, i) in output.iter_mut().zip(input) {
                    *o = i * gain;
                }
            }
        }
    }
}

/// An access violation, as a buggy plugin would have.
pub fn crash() -> ! {
    unsafe {
        std::ptr::write_volatile(std::ptr::null_mut::<u8>(), 1);
    }
    std::process::abort()
}

/// A fault while a host reads the plugin's description (a scan), told by
/// the file's own name: one holding `crash-on-scan` crashes, one holding
/// `hang-on-scan` never answers. The hosts' scan tests copy the plugin
/// under such a name.
#[cfg(windows)]
pub fn scan_fault() {
    use windows_sys::Win32::System::LibraryLoader::{
        GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
        GetModuleFileNameW, GetModuleHandleExW,
    };
    let mut module = std::ptr::null_mut();
    let found = unsafe {
        GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            scan_fault as *const u16,
            &mut module,
        )
    };
    if found == 0 {
        return;
    }
    let mut name = [0u16; 1024];
    let len = unsafe { GetModuleFileNameW(module, name.as_mut_ptr(), name.len() as u32) };
    let name = String::from_utf16_lossy(&name[..len as usize]);
    if name.contains("crash-on-scan") {
        crash();
    }
    if name.contains("hang-on-scan") {
        hang();
    }
}

#[cfg(not(windows))]
pub fn scan_fault() {}

pub fn hang() -> ! {
    loop {
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
}

/// The editor: a child window showing the gain; a click halves it or puts
/// it back to 1 and tells the host, so the host can see the state change
/// through the editor.
#[cfg(windows)]
pub mod editor {
    use std::sync::Arc;

    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        BeginPaint, COLOR_WINDOW, DT_CENTER, DT_SINGLELINE, DT_VCENTER, DrawTextW, EndPaint,
        FillRect, GetSysColorBrush, InvalidateRect, PAINTSTRUCT,
    };
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CREATESTRUCTW, CreateWindowExW, DefWindowProcW, DestroyWindow, GWLP_USERDATA,
        GetClientRect, GetWindowLongPtrW, RegisterClassW, SetWindowLongPtrW, WM_LBUTTONDOWN,
        WM_NCCREATE, WM_NCDESTROY, WM_PAINT, WNDCLASSW, WS_CHILD, WS_VISIBLE,
    };

    use super::Settings;

    pub const WIDTH: i32 = 320;
    pub const HEIGHT: i32 = 120;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Opens the editor inside `parent`; the window to close later.
    pub fn open(parent: HWND, settings: Arc<Settings>, title: &str) -> HWND {
        // The class outlives this DLL: after an unload and a load at another
        // address the same name would still call the old `proc_`, so its
        // address is part of the name.
        let class = wide(&format!(
            "IceTestEditor{title}{:x}",
            proc_ as *const () as usize
        ));
        unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            let wc = WNDCLASSW {
                lpfnWndProc: Some(proc_),
                hInstance: instance,
                lpszClassName: class.as_ptr(),
                hbrBackground: GetSysColorBrush(COLOR_WINDOW),
                ..std::mem::zeroed()
            };
            // A second registration fails, which is fine.
            RegisterClassW(&wc);
            let name = wide(title);
            CreateWindowExW(
                0,
                class.as_ptr(),
                name.as_ptr(),
                WS_CHILD | WS_VISIBLE,
                0,
                0,
                WIDTH,
                HEIGHT,
                parent,
                std::ptr::null_mut(),
                instance,
                Arc::into_raw(settings) as *const std::ffi::c_void,
            )
        }
    }

    pub fn close(window: HWND) {
        if !window.is_null() {
            unsafe {
                DestroyWindow(window);
            }
        }
    }

    unsafe extern "system" fn proc_(
        window: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        unsafe {
            match message {
                WM_NCCREATE => {
                    let create = &*(lparam as *const CREATESTRUCTW);
                    SetWindowLongPtrW(window, GWLP_USERDATA, create.lpCreateParams as isize);
                }
                WM_NCDESTROY => {
                    let settings = GetWindowLongPtrW(window, GWLP_USERDATA) as *const Settings;
                    if !settings.is_null() {
                        drop(Arc::from_raw(settings));
                        SetWindowLongPtrW(window, GWLP_USERDATA, 0);
                    }
                }
                WM_LBUTTONDOWN => {
                    if let Some(settings) = settings_of(window) {
                        let gain = if settings.gain() == 1.0 { 0.5 } else { 1.0 };
                        settings.set_gain(gain);
                        settings.changed();
                        InvalidateRect(window, std::ptr::null(), 1);
                    }
                    return 0;
                }
                WM_PAINT => {
                    let mut paint: PAINTSTRUCT = std::mem::zeroed();
                    let dc = BeginPaint(window, &mut paint);
                    let mut rect: RECT = std::mem::zeroed();
                    GetClientRect(window, &mut rect);
                    FillRect(dc, &rect, GetSysColorBrush(COLOR_WINDOW));
                    let gain = settings_of(window).map(|s| s.gain()).unwrap_or(0.0);
                    let mut text: Vec<u16> = format!("ICE test gain × {gain} (click to change)")
                        .encode_utf16()
                        .collect();
                    DrawTextW(
                        dc,
                        text.as_mut_ptr(),
                        text.len() as i32,
                        &mut rect,
                        DT_CENTER | DT_VCENTER | DT_SINGLELINE,
                    );
                    EndPaint(window, &paint);
                    return 0;
                }
                _ => {}
            }
            DefWindowProcW(window, message, wparam, lparam)
        }
    }

    unsafe fn settings_of<'a>(window: HWND) -> Option<&'a Settings> {
        unsafe { (GetWindowLongPtrW(window, GWLP_USERDATA) as *const Settings).as_ref() }
    }
}

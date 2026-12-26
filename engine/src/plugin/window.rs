//! The engine's own windows that hold a plugin's editor (D7: one window
//! per editor, never inside the app's), and the message pump the thread
//! that made them must run.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AdjustWindowRectEx, CREATESTRUCTW, CW_USEDEFAULT, CreateWindowExW, DefWindowProcW,
    DestroyWindow, DispatchMessageW, GWLP_USERDATA, GetWindowLongPtrW, MSG, PM_REMOVE,
    PeekMessageW, RegisterClassW, SW_SHOW, SWP_NOMOVE, SWP_NOZORDER, SetWindowLongPtrW,
    SetWindowPos, ShowWindow, TranslateMessage, WM_CLOSE, WM_NCCREATE, WM_NCDESTROY, WNDCLASSW,
    WS_CAPTION, WS_CLIPCHILDREN, WS_MINIMIZEBOX, WS_OVERLAPPED, WS_SYSMENU,
};

const STYLE: u32 = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_CLIPCHILDREN;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// A top-level window an editor is put into. Its × only asks to close
/// ([`EditorWindow::close_requested`]): the host takes the editor out
/// first (and keeps its state), then drops the window.
pub struct EditorWindow {
    hwnd: HWND,
    closing: Arc<AtomicBool>,
}

impl EditorWindow {
    /// Opens a window whose inside is `width` × `height` (physical pixels).
    pub fn open(title: &str, width: i32, height: i32) -> Result<EditorWindow, String> {
        let class = wide("IceEngineEditor");
        let closing = Arc::new(AtomicBool::new(false));
        let hwnd = unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            let wc = WNDCLASSW {
                lpfnWndProc: Some(proc_),
                hInstance: instance,
                lpszClassName: class.as_ptr(),
                ..std::mem::zeroed()
            };
            // Registered once a process; a second call fails harmlessly.
            RegisterClassW(&wc);
            let (w, h) = outer_size(width, height);
            let name = wide(title);
            CreateWindowExW(
                0,
                class.as_ptr(),
                name.as_ptr(),
                STYLE,
                CW_USEDEFAULT,
                CW_USEDEFAULT,
                w,
                h,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                instance,
                Arc::into_raw(closing.clone()) as *const std::ffi::c_void,
            )
        };
        if hwnd.is_null() {
            return Err("the editor's window did not open".into());
        }
        Ok(EditorWindow { hwnd, closing })
    }

    pub fn hwnd(&self) -> HWND {
        self.hwnd
    }

    /// Shows it (after the editor is in, so it never flashes empty).
    pub fn show(&self) {
        unsafe {
            ShowWindow(self.hwnd, SW_SHOW);
        }
    }

    /// Its × was clicked.
    pub fn close_requested(&self) -> bool {
        self.closing.load(Ordering::Relaxed)
    }

    /// The editor asked for another size.
    pub fn resize(&self, width: i32, height: i32) {
        let (w, h) = outer_size(width, height);
        unsafe {
            SetWindowPos(
                self.hwnd,
                std::ptr::null_mut(),
                0,
                0,
                w,
                h,
                SWP_NOMOVE | SWP_NOZORDER,
            );
        }
    }
}

impl Drop for EditorWindow {
    fn drop(&mut self) {
        unsafe {
            DestroyWindow(self.hwnd);
        }
    }
}

fn outer_size(width: i32, height: i32) -> (i32, i32) {
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: width,
        bottom: height,
    };
    unsafe {
        AdjustWindowRectEx(&mut rect, STYLE, 0, 0);
    }
    (rect.right - rect.left, rect.bottom - rect.top)
}

unsafe extern "system" fn proc_(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    unsafe {
        match message {
            WM_NCCREATE => {
                let create = &*(lparam as *const CREATESTRUCTW);
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, create.lpCreateParams as isize);
            }
            WM_NCDESTROY => {
                let closing = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const AtomicBool;
                if !closing.is_null() {
                    drop(Arc::from_raw(closing));
                    SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                }
            }
            WM_CLOSE => {
                let closing = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const AtomicBool;
                if let Some(closing) = closing.as_ref() {
                    closing.store(true, Ordering::Relaxed);
                }
                return 0;
            }
            _ => {}
        }
        DefWindowProcW(hwnd, message, wparam, lparam)
    }
}

/// Handles every message waiting for this thread's windows; never blocks.
pub fn pump() {
    unsafe {
        let mut msg: MSG = std::mem::zeroed();
        while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

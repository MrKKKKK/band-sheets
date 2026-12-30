//! VST3 effects through the `vst3` crate's raw bindings (MIT, generated
//! from the SDK's headers): our own thin layer, as docs/mix-design.md §4
//! chose. Stereo in, stereo out, 32-bit; no parameters, events or
//! automation yet (D7-3).

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use vst3::Steinberg::Vst::{
    BusDirections_, Event, IAudioProcessor, IAudioProcessorTrait, IComponent, IComponentHandler,
    IComponentHandler2, IComponentHandler2Trait, IComponentHandlerTrait, IComponentTrait,
    IConnectionPoint, IConnectionPointTrait, IEditController, IEditControllerTrait, IEventList,
    IEventListTrait, IHostApplication, IHostApplicationTrait, IParamValueQueue, IParameterChanges,
    IParameterChangesTrait, MediaTypes_, ParamID, ParamValue, ProcessContext, ProcessData,
    ProcessModes_, ProcessSetup, RestartFlags_, SpeakerArr, String128, SymbolicSampleSizes_,
};
use vst3::Steinberg::{
    FIDString, FUnknown, IBStream, IBStream_, IBStreamTrait, IPlugFrame, IPlugFrameTrait,
    IPlugView, IPlugViewTrait, IPluginBaseTrait, IPluginFactory, IPluginFactoryTrait, PClassInfo,
    TBool, TUID, ViewRect, int32, int64, kInvalidArgument, kNoInterface, kNotImplemented,
    kPlatformTypeHWND, kResultFalse, kResultOk, tresult,
};
use vst3::{Class, ComPtr, ComRef, ComWrapper, Interface};
use windows_sys::Win32::Foundation::{FreeLibrary, HMODULE};
use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};

use super::Info;
use super::window::EditorWindow;

/// The category of the classes that are effects or instruments.
const AUDIO_CLASS: &[u8] = b"Audio Module Class";

/// A loaded module; freed when the last plugin made from it goes.
struct Module {
    library: HMODULE,
    factory: std::mem::ManuallyDrop<ComPtr<IPluginFactory>>,
}

unsafe impl Send for Module {}
unsafe impl Sync for Module {}

impl Drop for Module {
    fn drop(&mut self) {
        unsafe {
            // The factory first: its release runs code in the library.
            std::mem::ManuallyDrop::drop(&mut self.factory);
            if let Some(exit) = GetProcAddress(self.library, c"ExitDll".as_ptr().cast()) {
                let exit: extern "system" fn() -> bool = std::mem::transmute(exit);
                exit();
            }
            FreeLibrary(self.library);
        }
    }
}

/// The file inside a bundle (`X.vst3/Contents/x86_64-win/X.vst3`), or the
/// path itself (a single file, the older layout).
fn library_path(path: &Path) -> PathBuf {
    if path.is_dir() {
        let stem = path.file_name().unwrap_or_default();
        path.join("Contents").join("x86_64-win").join(stem)
    } else {
        path.to_path_buf()
    }
}

fn load_module(path: &Path) -> Result<Arc<Module>, String> {
    let file = library_path(path);
    let wide: Vec<u16> = file
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let library = LoadLibraryW(wide.as_ptr());
        if library.is_null() {
            return Err(format!(
                "{} did not load ({})",
                file.display(),
                std::io::Error::last_os_error()
            ));
        }
        if let Some(init) = GetProcAddress(library, c"InitDll".as_ptr().cast()) {
            let init: extern "system" fn() -> bool = std::mem::transmute(init);
            if !init() {
                FreeLibrary(library);
                return Err("InitDll failed".into());
            }
        }
        let Some(entry) = GetProcAddress(library, c"GetPluginFactory".as_ptr().cast()) else {
            FreeLibrary(library);
            return Err("not a VST3 module (no GetPluginFactory)".into());
        };
        let entry: extern "system" fn() -> *mut IPluginFactory = std::mem::transmute(entry);
        let Some(factory) = ComPtr::from_raw(entry()) else {
            FreeLibrary(library);
            return Err("GetPluginFactory gave nothing".into());
        };
        Ok(Arc::new(Module {
            library,
            factory: std::mem::ManuallyDrop::new(factory),
        }))
    }
}

fn c_text(bytes: &[std::ffi::c_char]) -> String {
    let bytes: Vec<u8> = bytes
        .iter()
        .take_while(|&&c| c != 0)
        .map(|&c| c as u8)
        .collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

/// A class id as the 32 hex digits the song's line keeps.
pub fn class_id_text(cid: &TUID) -> String {
    cid.iter().map(|&b| format!("{:02X}", b as u8)).collect()
}

fn parse_class_id(text: &str) -> Option<TUID> {
    if text.len() != 32 {
        return None;
    }
    let mut cid: TUID = [0; 16];
    for (i, byte) in cid.iter_mut().enumerate() {
        *byte = u8::from_str_radix(text.get(i * 2..i * 2 + 2)?, 16).ok()? as std::ffi::c_char;
    }
    Some(cid)
}

/// The effects and instruments a module offers.
pub fn scan(path: &Path) -> Result<Vec<Info>, String> {
    let module = load_module(path)?;
    Ok(classes(&module))
}

fn classes(module: &Module) -> Vec<Info> {
    let mut vendor = String::new();
    unsafe {
        let mut info: vst3::Steinberg::PFactoryInfo = std::mem::zeroed();
        if module.factory.getFactoryInfo(&mut info) == kResultOk {
            vendor = c_text(&info.vendor);
        }
    }
    // The sub-categories (effect or instrument) are only in the second
    // version of the class info.
    let factory2 = module.factory.cast::<vst3::Steinberg::IPluginFactory2>();
    let mut found = Vec::new();
    let count = unsafe { module.factory.countClasses() };
    for index in 0..count {
        let mut info: PClassInfo = unsafe { std::mem::zeroed() };
        if unsafe { module.factory.getClassInfo(index, &mut info) } != kResultOk {
            continue;
        }
        let category = c_text(&info.category);
        if category.as_bytes() != AUDIO_CLASS {
            continue;
        }
        let kind = factory2
            .as_ref()
            .and_then(|f| {
                let mut info2: vst3::Steinberg::PClassInfo2 = unsafe { std::mem::zeroed() };
                use vst3::Steinberg::IPluginFactory2Trait;
                (unsafe { f.getClassInfo2(index, &mut info2) } == kResultOk)
                    .then(|| super::Kind::of_vst3(&c_text(&info2.subCategories)))
            })
            .unwrap_or(super::Kind::Other);
        found.push(Info {
            format: super::Format::Vst3,
            id: class_id_text(&info.cid),
            name: c_text(&info.name),
            vendor: vendor.clone(),
            kind,
        });
    }
    found
}

// --- What the host gives the plugin -------------------------------------

struct Host;

impl Class for Host {
    type Interfaces = (IHostApplication,);
}

impl IHostApplicationTrait for Host {
    unsafe fn getName(&self, name: *mut String128) -> tresult {
        let Some(name) = (unsafe { name.as_mut() }) else {
            return kInvalidArgument;
        };
        for (d, s) in name.iter_mut().zip("ICE".encode_utf16().chain([0])) {
            *d = s;
        }
        kResultOk
    }

    unsafe fn createInstance(
        &self,
        _cid: *mut TUID,
        _iid: *mut TUID,
        obj: *mut *mut c_void,
    ) -> tresult {
        // No IMessage / IAttributeList yet: plugins that talk between their
        // halves through the host get nothing (D7-3 if one needs it).
        if let Some(obj) = unsafe { obj.as_mut() } {
            *obj = std::ptr::null_mut();
        }
        kNoInterface
    }
}

/// The controller's edits: each marks the state changed (D7-3b, so the
/// page knows it is not saved); the values are not passed on yet (D7:
/// parameters and automation).
struct Handler {
    dirty: Arc<AtomicBool>,
    /// `restartComponent` with `kLatencyChanged` (D7-3c).
    latency: Arc<AtomicBool>,
}

impl Class for Handler {
    type Interfaces = (IComponentHandler, IComponentHandler2);
}

impl IComponentHandlerTrait for Handler {
    unsafe fn beginEdit(&self, _id: ParamID) -> tresult {
        kResultOk
    }
    unsafe fn performEdit(&self, _id: ParamID, _value: ParamValue) -> tresult {
        self.dirty.store(true, Ordering::Relaxed);
        kResultOk
    }
    unsafe fn endEdit(&self, _id: ParamID) -> tresult {
        kResultOk
    }
    unsafe fn restartComponent(&self, flags: int32) -> tresult {
        self.dirty.store(true, Ordering::Relaxed);
        if flags & RestartFlags_::kLatencyChanged != 0 {
            self.latency.store(true, Ordering::Relaxed);
        }
        kResultOk
    }
}

impl IComponentHandler2Trait for Handler {
    unsafe fn setDirty(&self, state: TBool) -> tresult {
        self.dirty.store(state != 0, Ordering::Relaxed);
        kResultOk
    }
    unsafe fn requestOpenEditor(&self, _name: FIDString) -> tresult {
        kNotImplemented
    }
    unsafe fn startGroupEdit(&self) -> tresult {
        kResultOk
    }
    unsafe fn finishGroupEdit(&self) -> tresult {
        kResultOk
    }
}

/// A byte stream in memory, for the states.
struct Stream {
    data: Mutex<(Vec<u8>, usize)>,
}

impl Stream {
    fn new(bytes: Vec<u8>) -> ComWrapper<Stream> {
        ComWrapper::new(Stream {
            data: Mutex::new((bytes, 0)),
        })
    }

    fn bytes(&self) -> Vec<u8> {
        self.data
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .0
            .clone()
    }
}

impl Class for Stream {
    type Interfaces = (IBStream,);
}

impl IBStreamTrait for Stream {
    unsafe fn read(&self, buffer: *mut c_void, count: int32, read: *mut int32) -> tresult {
        let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let (bytes, pos) = &mut *data;
        let n = (count.max(0) as usize).min(bytes.len().saturating_sub(*pos));
        unsafe {
            std::ptr::copy_nonoverlapping(bytes[*pos..].as_ptr(), buffer.cast(), n);
            if let Some(read) = read.as_mut() {
                *read = n as int32;
            }
        }
        *pos += n;
        kResultOk
    }

    unsafe fn write(&self, buffer: *mut c_void, count: int32, written: *mut int32) -> tresult {
        let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let (bytes, pos) = &mut *data;
        let n = count.max(0) as usize;
        let end = *pos + n;
        if bytes.len() < end {
            bytes.resize(end, 0);
        }
        unsafe {
            std::ptr::copy_nonoverlapping(buffer.cast::<u8>(), bytes[*pos..].as_mut_ptr(), n);
            if let Some(written) = written.as_mut() {
                *written = n as int32;
            }
        }
        *pos = end;
        kResultOk
    }

    unsafe fn seek(&self, offset: int64, mode: int32, result: *mut int64) -> tresult {
        let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let (bytes, pos) = &mut *data;
        let base = match mode {
            IBStream_::IStreamSeekMode_::kIBSeekSet => 0,
            IBStream_::IStreamSeekMode_::kIBSeekCur => *pos as i64,
            IBStream_::IStreamSeekMode_::kIBSeekEnd => bytes.len() as i64,
            _ => return kInvalidArgument,
        };
        let to = base + offset;
        if to < 0 {
            return kInvalidArgument;
        }
        *pos = to as usize;
        if let Some(result) = unsafe { result.as_mut() } {
            *result = to;
        }
        kResultOk
    }

    unsafe fn tell(&self, at: *mut int64) -> tresult {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        match unsafe { at.as_mut() } {
            Some(at) => {
                *at = data.1 as i64;
                kResultOk
            }
            None => kInvalidArgument,
        }
    }
}

/// No parameter changes (handed over every block: some plugins do not
/// check for null).
struct NoChanges;

impl Class for NoChanges {
    type Interfaces = (IParameterChanges,);
}

impl IParameterChangesTrait for NoChanges {
    unsafe fn getParameterCount(&self) -> int32 {
        0
    }
    unsafe fn getParameterData(&self, _index: int32) -> *mut IParamValueQueue {
        std::ptr::null_mut()
    }
    unsafe fn addParameterData(
        &self,
        _id: *const ParamID,
        _index: *mut int32,
    ) -> *mut IParamValueQueue {
        std::ptr::null_mut()
    }
}

/// No events, likewise.
struct NoEvents;

impl Class for NoEvents {
    type Interfaces = (IEventList,);
}

impl IEventListTrait for NoEvents {
    unsafe fn getEventCount(&self) -> int32 {
        0
    }
    unsafe fn getEvent(&self, _index: int32, _e: *mut Event) -> tresult {
        kResultFalse
    }
    unsafe fn addEvent(&self, _e: *mut Event) -> tresult {
        kResultFalse
    }
}

/// The editor's window frame: a resize the editor asks for.
struct Frame {
    size: Mutex<Option<(i32, i32)>>,
}

impl Class for Frame {
    type Interfaces = (IPlugFrame,);
}

impl IPlugFrameTrait for Frame {
    unsafe fn resizeView(&self, view: *mut IPlugView, size: *mut ViewRect) -> tresult {
        let (Some(view), Some(rect)) =
            (unsafe { ComRef::from_raw(view) }, unsafe { size.as_ref() })
        else {
            return kInvalidArgument;
        };
        let (w, h) = (rect.right - rect.left, rect.bottom - rect.top);
        *self.size.lock().unwrap_or_else(|e| e.into_inner()) = Some((w, h));
        let mut rect = *rect;
        unsafe {
            view.onSize(&mut rect);
        }
        kResultOk
    }
}

// --- The plugin ---------------------------------------------------------

/// The main thread's side: the component, its controller, the editor.
pub struct Vst3 {
    editor: Option<Editor>,
    connections: Option<(ComPtr<IConnectionPoint>, ComPtr<IConnectionPoint>)>,
    /// A controller made apart from the component (else the component is
    /// both, like the SDK's `SingleComponentEffect`).
    separate: Option<ComPtr<IEditController>>,
    controller: Option<ComPtr<IEditController>>,
    processor: ComPtr<IAudioProcessor>,
    component: ComPtr<IComponent>,
    _host: ComWrapper<Host>,
    _handler: ComWrapper<Handler>,
    /// The controller said the state changed since it was last saved.
    dirty: Arc<AtomicBool>,
    latency_changed: Arc<AtomicBool>,
    module: Arc<Module>,
}

struct Editor {
    view: ComPtr<IPlugView>,
    frame: ComWrapper<Frame>,
    window: EditorWindow,
}

/// The audio thread's side.
pub struct Processor {
    /// `ProcessModes_`.
    mode: int32,
    processor: ComPtr<IAudioProcessor>,
    changes: ComWrapper<NoChanges>,
    events: ComWrapper<NoEvents>,
    context: ProcessContext,
    rate: f64,
    /// The input copied here: the plugin may write into its input buffers.
    scratch: [Vec<f32>; 2],
    _module: Arc<Module>,
}

unsafe impl Send for Processor {}

/// Loads the class `id` (32 hex digits; none = the first effect) of the
/// module at `path`, ready to process stereo blocks of up to `max_block`
/// frames at `rate`.
pub fn load(
    path: &Path,
    id: Option<&str>,
    rate: f64,
    max_block: usize,
    offline: bool,
) -> Result<(Vst3, Processor), String> {
    let mode = if offline {
        ProcessModes_::kOffline
    } else {
        ProcessModes_::kRealtime
    } as int32;
    let module = load_module(path)?;
    let cid = match id {
        Some(id) => parse_class_id(id).ok_or_else(|| format!("{id} is not a class id"))?,
        None => {
            let first = classes(&module)
                .into_iter()
                .next()
                .ok_or("the module has no effect")?;
            parse_class_id(&first.id).ok_or("bad class id")?
        }
    };
    let host = ComWrapper::new(Host);
    let host_ptr = host
        .to_com_ptr::<IHostApplication>()
        .ok_or("no host object")?;
    let context = host_ptr.as_ptr() as *mut FUnknown;
    unsafe {
        let component: ComPtr<IComponent> = create(&module.factory, &cid)?;
        if component.initialize(context) != kResultOk {
            return Err("the component did not initialize".into());
        }
        // From here a failure terminates what was started (`Partial`).
        let mut partial = Partial {
            component: component.clone(),
            separate: None,
            connections: None,
            active: false,
            done: false,
        };
        let processor = component
            .cast::<IAudioProcessor>()
            .ok_or("the component is not an audio processor")?;

        // The controller: the component itself, else its own class.
        let mut separate = None;
        let controller = match component.cast::<IEditController>() {
            Some(c) => Some(c),
            None => {
                let mut controller_id: TUID = [0; 16];
                if component.getControllerClassId(&mut controller_id) == kResultOk {
                    match create::<IEditController>(&module.factory, &controller_id) {
                        Ok(c) if c.initialize(context) == kResultOk => {
                            separate = Some(c.clone());
                            partial.separate = Some(c.clone());
                            Some(c)
                        }
                        _ => None,
                    }
                } else {
                    None
                }
            }
        };
        let dirty = Arc::new(AtomicBool::new(false));
        let latency_changed = Arc::new(AtomicBool::new(false));
        let handler = ComWrapper::new(Handler {
            dirty: dirty.clone(),
            latency: latency_changed.clone(),
        });
        let mut connections = None;
        if let Some(controller) = &controller {
            if let Some(h) = handler.to_com_ptr::<IComponentHandler>() {
                controller.setComponentHandler(h.as_ptr());
            }
            if separate.is_some()
                && let (Some(a), Some(b)) = (
                    component.cast::<IConnectionPoint>(),
                    controller.cast::<IConnectionPoint>(),
                )
            {
                a.connect(b.as_ptr());
                b.connect(a.as_ptr());
                partial.connections = Some((a.clone(), b.clone()));
                connections = Some((a, b));
            }
            // The controller learns the component's state.
            let stream = Stream::new(Vec::new());
            let s = stream.to_com_ptr::<IBStream>().ok_or("no stream")?;
            if component.getState(s.as_ptr()) == kResultOk {
                s.seek(
                    0,
                    IBStream_::IStreamSeekMode_::kIBSeekSet,
                    std::ptr::null_mut(),
                );
                controller.setComponentState(s.as_ptr());
            }
        }

        let mut stereo = [SpeakerArr::kStereo];
        let mut stereo_out = [SpeakerArr::kStereo];
        processor.setBusArrangements(stereo.as_mut_ptr(), 1, stereo_out.as_mut_ptr(), 1);
        if processor.canProcessSampleSize(SymbolicSampleSizes_::kSample32 as int32) != kResultOk {
            return Err("the plugin cannot process 32-bit samples".into());
        }
        let mut setup = ProcessSetup {
            processMode: mode,
            symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
            maxSamplesPerBlock: max_block as int32,
            sampleRate: rate,
        };
        if processor.setupProcessing(&mut setup) != kResultOk {
            return Err("the plugin refused the rate or the block size".into());
        }
        let audio = MediaTypes_::kAudio;
        component.activateBus(audio, BusDirections_::kInput, 0, 1);
        component.activateBus(audio, BusDirections_::kOutput, 0, 1);
        if component.setActive(1) != kResultOk {
            return Err("the plugin did not activate".into());
        }
        partial.active = true;
        // Some plugins answer false here and still process: not a failure.
        processor.setProcessing(1);
        partial.done = true;
        // What starting made it say is no change of the person's.
        dirty.store(false, Ordering::Relaxed);

        let plugin = Vst3 {
            editor: None,
            connections,
            separate,
            controller,
            processor: processor.clone(),
            component,
            _host: host,
            _handler: handler,
            dirty,
            latency_changed,
            module: module.clone(),
        };
        let processor = Processor {
            mode,
            processor,
            changes: ComWrapper::new(NoChanges),
            events: ComWrapper::new(NoEvents),
            context: std::mem::zeroed(),
            rate,
            scratch: [vec![0.0; max_block], vec![0.0; max_block]],
            _module: module,
        };
        Ok((plugin, processor))
    }
}

/// What `load` started, undone when it fails halfway.
struct Partial {
    component: ComPtr<IComponent>,
    separate: Option<ComPtr<IEditController>>,
    connections: Option<(ComPtr<IConnectionPoint>, ComPtr<IConnectionPoint>)>,
    active: bool,
    done: bool,
}

impl Drop for Partial {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        unsafe {
            if self.active {
                self.component.setActive(0);
            }
            if let Some((a, b)) = self.connections.take() {
                a.disconnect(b.as_ptr());
                b.disconnect(a.as_ptr());
            }
            if let Some(separate) = self.separate.take() {
                separate.terminate();
            }
            self.component.terminate();
        }
    }
}

unsafe fn create<I: Interface>(
    factory: &ComPtr<IPluginFactory>,
    cid: &TUID,
) -> Result<ComPtr<I>, String> {
    let mut obj: *mut c_void = std::ptr::null_mut();
    let iid = I::IID;
    let r = unsafe {
        factory.createInstance(
            cid.as_ptr(),
            iid.as_ptr() as *const std::ffi::c_char,
            &mut obj,
        )
    };
    if r != kResultOk {
        return Err(format!("the factory made no instance ({r:#x})"));
    }
    unsafe { ComPtr::from_raw(obj as *mut I) }.ok_or_else(|| "the factory gave null".into())
}

impl Vst3 {
    pub fn latency(&self) -> u32 {
        unsafe { self.processor.getLatencySamples() }
    }

    /// The controller said the latency changed since this was last asked.
    pub fn take_latency_change(&self) -> bool {
        self.latency_changed.swap(false, Ordering::Relaxed)
    }

    /// The state: the component's and the controller's, each with its
    /// length first (u32, little endian).
    pub fn save_state(&self) -> Result<Vec<u8>, String> {
        // Taken before the state is read, so a change while it is read
        // stays unsaved; put back when there is no state.
        let was = self.dirty.swap(false, Ordering::Relaxed);
        let read = self.read_state();
        if read.is_err() && was {
            self.mark_state_dirty();
        }
        read
    }

    /// The same, without counting it as saved.
    pub fn read_state(&self) -> Result<Vec<u8>, String> {
        let component = Stream::new(Vec::new());
        let c = component.to_com_ptr::<IBStream>().ok_or("no stream")?;
        if unsafe { self.component.getState(c.as_ptr()) } != kResultOk {
            return Err("the plugin gave no state".into());
        }
        let controller = Stream::new(Vec::new());
        if let Some(separate) = &self.separate {
            let s = controller.to_com_ptr::<IBStream>().ok_or("no stream")?;
            unsafe {
                separate.getState(s.as_ptr());
            }
        }
        let (a, b) = (component.bytes(), controller.bytes());
        let mut out = Vec::with_capacity(8 + a.len() + b.len());
        out.extend((a.len() as u32).to_le_bytes());
        out.extend(&a);
        out.extend((b.len() as u32).to_le_bytes());
        out.extend(&b);
        Ok(out)
    }

    pub fn load_state(&self, state: &[u8]) -> Result<(), String> {
        let (component, controller) = split_state(state).ok_or("not a VST3 state")?;
        let c = Stream::new(component.to_vec());
        let cp = c.to_com_ptr::<IBStream>().ok_or("no stream")?;
        if unsafe { self.component.setState(cp.as_ptr()) } != kResultOk {
            return Err("the plugin refused the state".into());
        }
        if let Some(controller_ptr) = &self.controller {
            let again = Stream::new(component.to_vec());
            let ap = again.to_com_ptr::<IBStream>().ok_or("no stream")?;
            unsafe {
                controller_ptr.setComponentState(ap.as_ptr());
            }
        }
        if let Some(separate) = &self.separate
            && !controller.is_empty()
        {
            let s = Stream::new(controller.to_vec());
            let sp = s.to_com_ptr::<IBStream>().ok_or("no stream")?;
            unsafe {
                separate.setState(sp.as_ptr());
            }
        }
        // What loading made it say is no change of the person's.
        self.dirty.store(false, Ordering::Relaxed);
        Ok(())
    }

    /// The controller said its state changed since it was last saved.
    pub fn state_dirty(&self) -> bool {
        self.dirty.load(Ordering::Relaxed)
    }

    /// Counts the state as not saved (a reload carried a change over, or
    /// the state read could not be stored).
    pub fn mark_state_dirty(&self) {
        self.dirty.store(true, Ordering::Relaxed);
    }

    /// Opens the editor in a window of its own titled `title`.
    pub fn open_editor(&mut self, title: &str) -> Result<(), String> {
        if self.editor.is_some() {
            return Ok(());
        }
        let controller = self.controller.as_ref().ok_or("the plugin has no editor")?;
        unsafe {
            let view = ComPtr::from_raw(controller.createView(c"editor".as_ptr()))
                .ok_or("the plugin has no editor")?;
            if view.isPlatformTypeSupported(kPlatformTypeHWND) != kResultOk {
                return Err("the editor is not a Windows one".into());
            }
            let mut rect: ViewRect = std::mem::zeroed();
            view.getSize(&mut rect);
            let (w, h) = (
                (rect.right - rect.left).max(100),
                (rect.bottom - rect.top).max(50),
            );
            let window = EditorWindow::open(title, w, h)?;
            let frame = ComWrapper::new(Frame {
                size: Mutex::new(None),
            });
            if let Some(f) = frame.to_com_ptr::<IPlugFrame>() {
                view.setFrame(f.as_ptr());
            }
            if view.attached(window.hwnd(), kPlatformTypeHWND) != kResultOk {
                view.setFrame(std::ptr::null_mut());
                return Err("the editor did not open".into());
            }
            window.show();
            self.editor = Some(Editor {
                view,
                frame,
                window,
            });
        }
        Ok(())
    }

    pub fn editor_open(&self) -> bool {
        self.editor.is_some()
    }

    /// The editor's window was asked to close (its ×).
    pub fn editor_close_requested(&self) -> bool {
        self.editor
            .as_ref()
            .is_some_and(|e| e.window.close_requested())
    }

    /// Between messages on the main thread: a resize the editor asked for.
    pub fn idle(&self) {
        if let Some(editor) = &self.editor
            && let Some((w, h)) = editor
                .frame
                .size
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
        {
            editor.window.resize(w, h);
        }
    }

    /// The editor's window, for tests that click in it.
    pub fn editor_window(&self) -> Option<windows_sys::Win32::Foundation::HWND> {
        self.editor.as_ref().map(|e| e.window.hwnd())
    }

    pub fn close_editor(&mut self) {
        if let Some(editor) = self.editor.take() {
            unsafe {
                editor.view.setFrame(std::ptr::null_mut());
                editor.view.removed();
            }
            drop(editor.view);
            drop(editor.window);
        }
    }

    /// Stops the plugin; `processor` must be the one `load` gave.
    pub fn close(mut self, processor: Processor) {
        self.close_editor();
        drop(processor);
        unsafe {
            self.processor.setProcessing(0);
            self.component.setActive(0);
            if let Some((a, b)) = self.connections.take() {
                a.disconnect(b.as_ptr());
                b.disconnect(a.as_ptr());
            }
            if let Some(separate) = self.separate.take() {
                separate.terminate();
            }
            self.controller = None;
            self.component.terminate();
        }
        let _ = &self.module;
    }
}

fn split_state(state: &[u8]) -> Option<(&[u8], &[u8])> {
    let len = |at: usize| -> Option<usize> {
        Some(u32::from_le_bytes(state.get(at..at + 4)?.try_into().ok()?) as usize)
    };
    let a = len(0)?;
    let component = state.get(4..4 + a)?;
    let b = len(4 + a)?;
    let controller = state.get(8 + a..8 + a + b)?;
    (8 + a + b == state.len()).then_some((component, controller))
}

impl Processor {
    /// Processes one stereo block into `output`: as many frames as the
    /// shortest of the four buffers, at most the `max_block` given to `load`.
    pub fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], playing: bool) {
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
        let mut ins = [a.as_mut_ptr(), b.as_mut_ptr()];
        let [o0, o1] = output;
        let mut outs = [o0.as_mut_ptr(), o1.as_mut_ptr()];
        let mut in_bus = vst3::Steinberg::Vst::AudioBusBuffers {
            numChannels: 2,
            silenceFlags: 0,
            __field0: vst3::Steinberg::Vst::AudioBusBuffers__type0 {
                channelBuffers32: ins.as_mut_ptr(),
            },
        };
        let mut out_bus = vst3::Steinberg::Vst::AudioBusBuffers {
            numChannels: 2,
            silenceFlags: 0,
            __field0: vst3::Steinberg::Vst::AudioBusBuffers__type0 {
                channelBuffers32: outs.as_mut_ptr(),
            },
        };
        self.context.sampleRate = self.rate;
        self.context.state = if playing {
            vst3::Steinberg::Vst::ProcessContext_::StatesAndFlags_::kPlaying as u32
        } else {
            0
        };
        let changes = self
            .changes
            .as_com_ref::<IParameterChanges>()
            .map_or(std::ptr::null_mut(), |c| c.as_ptr());
        let events = self
            .events
            .as_com_ref::<IEventList>()
            .map_or(std::ptr::null_mut(), |e| e.as_ptr());
        let mut data = ProcessData {
            processMode: self.mode,
            symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
            numSamples: frames as int32,
            numInputs: 1,
            numOutputs: 1,
            inputs: &mut in_bus,
            outputs: &mut out_bus,
            inputParameterChanges: changes,
            outputParameterChanges: std::ptr::null_mut(),
            inputEvents: events,
            outputEvents: std::ptr::null_mut(),
            processContext: &mut self.context,
        };
        unsafe {
            self.processor.process(&mut data);
        }
        self.context.projectTimeSamples += frames as i64;
        self.context.continousTimeSamples += frames as i64;
    }
}

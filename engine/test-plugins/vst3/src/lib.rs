//! A VST3 effect for the engine's plugin tests (D7-0): stereo gain, one
//! object that is both the processor and the controller (as the SDK's
//! `SingleComponentEffect`), an editor, and the faults of `common.rs`.

// Every method is an `unsafe fn` of the generated traits; the test plugin
// does not split each body into `unsafe` blocks.
#![allow(unsafe_op_in_unsafe_fn, clippy::missing_safety_doc)]

#[path = "../../common.rs"]
mod common;

use std::ffi::{CStr, c_void};
use std::sync::{Arc, Mutex};

use vst3::Steinberg::Vst::{
    BusDirection, BusInfo, BusInfo_, BusTypes_, IAudioProcessor, IAudioProcessorTrait, IComponent,
    IComponentHandler, IComponentHandlerTrait, IComponentTrait, IEditController,
    IEditControllerTrait, IoMode, MediaType, MediaTypes_, ParamID, ParamValue, ParameterInfo,
    ProcessData, ProcessSetup, RoutingInfo, SpeakerArr, SpeakerArrangement, String128,
    SymbolicSampleSizes_, TChar,
};
use vst3::Steinberg::{
    FIDString, FUnknown, IBStream, IBStreamTrait, IPlugFrame, IPlugView, IPlugViewTrait,
    IPluginBaseTrait, IPluginFactory, IPluginFactory2, IPluginFactory2Trait, IPluginFactoryTrait,
    PClassInfo, PClassInfo_, PClassInfo2, PFactoryInfo, TBool, TUID, ViewRect, char16, int16,
    int32, kInvalidArgument, kNotImplemented, kPlatformTypeHWND, kResultFalse, kResultOk, tresult,
    uint32,
};
use vst3::{Class, ComRef, ComWrapper, uid};

use common::{Fault, MainOnly, STATE_LEN, Settings};

/// The class id the host's tests look for.
pub const CLASS_ID: TUID = uid(0x1CE7E571, 0x6A1B4C2D, 0x9E3F0A1B, 0x2C3D4E5F);

fn copy_str<const N: usize>(dst: &mut [std::ffi::c_char; N], src: &str) {
    for (d, s) in dst.iter_mut().zip(src.bytes().take(N - 1)) {
        *d = s as std::ffi::c_char;
    }
}

fn copy_wide(dst: &mut String128, src: &str) {
    for (d, s) in dst.iter_mut().zip(src.encode_utf16().take(127)) {
        *d = s;
    }
}

struct Plugin {
    settings: Arc<Settings>,
}

impl Class for Plugin {
    type Interfaces = (IComponent, IAudioProcessor, IEditController);
}

impl IPluginBaseTrait for Plugin {
    unsafe fn initialize(&self, _context: *mut FUnknown) -> tresult {
        kResultOk
    }

    unsafe fn terminate(&self) -> tresult {
        kResultOk
    }
}

unsafe fn read_state(stream: *mut IBStream) -> Option<[u8; STATE_LEN]> {
    let stream = vst3::ComRef::from_raw(stream)?;
    let mut bytes = [0u8; STATE_LEN];
    let mut read = 0;
    let r = stream.read(bytes.as_mut_ptr().cast(), STATE_LEN as int32, &mut read);
    (r == kResultOk && read == STATE_LEN as int32).then_some(bytes)
}

impl IComponentTrait for Plugin {
    unsafe fn getControllerClassId(&self, _class_id: *mut TUID) -> tresult {
        // The controller is this object.
        kNotImplemented
    }

    unsafe fn setIoMode(&self, _mode: IoMode) -> tresult {
        kResultOk
    }

    unsafe fn getBusCount(&self, kind: MediaType, _dir: BusDirection) -> int32 {
        if kind == MediaTypes_::kAudio as MediaType {
            1
        } else {
            0
        }
    }

    unsafe fn getBusInfo(
        &self,
        kind: MediaType,
        dir: BusDirection,
        index: int32,
        bus: *mut BusInfo,
    ) -> tresult {
        if kind != MediaTypes_::kAudio as MediaType || index != 0 || bus.is_null() {
            return kInvalidArgument;
        }
        let bus = &mut *bus;
        bus.mediaType = kind;
        bus.direction = dir;
        bus.channelCount = 2;
        copy_wide(&mut bus.name, "Stereo");
        bus.busType = BusTypes_::kMain as _;
        bus.flags = BusInfo_::BusFlags_::kDefaultActive as uint32;
        kResultOk
    }

    unsafe fn getRoutingInfo(&self, _in: *mut RoutingInfo, _out: *mut RoutingInfo) -> tresult {
        kNotImplemented
    }

    unsafe fn activateBus(
        &self,
        _kind: MediaType,
        _dir: BusDirection,
        _index: int32,
        _state: TBool,
    ) -> tresult {
        kResultOk
    }

    unsafe fn setActive(&self, _state: TBool) -> tresult {
        kResultOk
    }

    unsafe fn setState(&self, stream: *mut IBStream) -> tresult {
        match read_state(stream) {
            Some(bytes) if self.settings.load(&bytes) => kResultOk,
            _ => kResultFalse,
        }
    }

    unsafe fn getState(&self, stream: *mut IBStream) -> tresult {
        let Some(stream) = vst3::ComRef::from_raw(stream) else {
            return kInvalidArgument;
        };
        let mut bytes = self.settings.save();
        let mut written = 0;
        let r = stream.write(bytes.as_mut_ptr().cast(), STATE_LEN as int32, &mut written);
        if r == kResultOk && written == STATE_LEN as int32 {
            kResultOk
        } else {
            kResultFalse
        }
    }
}

impl IAudioProcessorTrait for Plugin {
    unsafe fn setBusArrangements(
        &self,
        inputs: *mut SpeakerArrangement,
        num_ins: int32,
        outputs: *mut SpeakerArrangement,
        num_outs: int32,
    ) -> tresult {
        let stereo = SpeakerArr::kStereo;
        if num_ins == 1 && num_outs == 1 && *inputs == stereo && *outputs == stereo {
            kResultOk
        } else {
            kResultFalse
        }
    }

    unsafe fn getBusArrangement(
        &self,
        _dir: BusDirection,
        index: int32,
        arr: *mut SpeakerArrangement,
    ) -> tresult {
        if index != 0 || arr.is_null() {
            return kInvalidArgument;
        }
        *arr = SpeakerArr::kStereo;
        kResultOk
    }

    unsafe fn canProcessSampleSize(&self, size: int32) -> tresult {
        if size == SymbolicSampleSizes_::kSample32 as int32 {
            kResultOk
        } else {
            kResultFalse
        }
    }

    unsafe fn getLatencySamples(&self) -> uint32 {
        0
    }

    unsafe fn setupProcessing(&self, setup: *mut ProcessSetup) -> tresult {
        let offline =
            (*setup).processMode == vst3::Steinberg::Vst::ProcessModes_::kOffline as int32;
        self.settings.set_offline(offline);
        kResultOk
    }

    unsafe fn setProcessing(&self, _state: TBool) -> tresult {
        kResultOk
    }

    unsafe fn process(&self, data: *mut ProcessData) -> tresult {
        let Some(data) = data.as_mut() else {
            return kInvalidArgument;
        };
        // The same as at the setup, or it is not told right.
        self.settings.set_offline(
            data.processMode == vst3::Steinberg::Vst::ProcessModes_::kOffline as int32,
        );
        let frames = data.numSamples.max(0) as usize;
        if frames == 0 || data.numInputs < 1 || data.numOutputs < 1 {
            return kResultOk;
        }
        let input = &*data.inputs;
        let output = &mut *data.outputs;
        let channels = input.numChannels.min(output.numChannels).max(0) as usize;
        for c in 0..channels {
            let i = *input.__field0.channelBuffers32.add(c);
            let o = *output.__field0.channelBuffers32.add(c);
            let i = std::slice::from_raw_parts(i, frames);
            let o = std::slice::from_raw_parts_mut(o, frames);
            self.settings.process(i, o);
        }
        kResultOk
    }

    unsafe fn getTailSamples(&self) -> uint32 {
        0
    }
}

impl IEditControllerTrait for Plugin {
    unsafe fn setComponentState(&self, _state: *mut IBStream) -> tresult {
        // The same object read it already.
        kResultOk
    }

    unsafe fn setState(&self, _state: *mut IBStream) -> tresult {
        kResultOk
    }

    unsafe fn getState(&self, _state: *mut IBStream) -> tresult {
        kResultOk
    }

    unsafe fn getParameterCount(&self) -> int32 {
        0
    }

    unsafe fn getParameterInfo(&self, _index: int32, _info: *mut ParameterInfo) -> tresult {
        kInvalidArgument
    }

    unsafe fn getParamStringByValue(
        &self,
        _id: ParamID,
        _value: ParamValue,
        _string: *mut String128,
    ) -> tresult {
        kInvalidArgument
    }

    unsafe fn getParamValueByString(
        &self,
        _id: ParamID,
        _string: *mut TChar,
        _value: *mut ParamValue,
    ) -> tresult {
        kInvalidArgument
    }

    unsafe fn normalizedParamToPlain(&self, _id: ParamID, value: ParamValue) -> ParamValue {
        value
    }

    unsafe fn plainParamToNormalized(&self, _id: ParamID, value: ParamValue) -> ParamValue {
        value
    }

    unsafe fn getParamNormalized(&self, _id: ParamID) -> ParamValue {
        0.0
    }

    unsafe fn setParamNormalized(&self, _id: ParamID, _value: ParamValue) -> tresult {
        kInvalidArgument
    }

    unsafe fn setComponentHandler(&self, handler: *mut IComponentHandler) -> tresult {
        // The editor's change is told as an edit of parameter 0, as a
        // plugin's GUI would.
        let on_change = ComRef::from_raw(handler).map(|h| {
            let h = MainOnly::new(h.to_com_ptr());
            let settings = Arc::downgrade(&self.settings);
            Box::new(move || {
                let h = h.get();
                let gain = settings.upgrade().map_or(1.0, |s| s.gain());
                unsafe {
                    h.beginEdit(0);
                    h.performEdit(0, f64::from(gain));
                    h.endEdit(0);
                }
            }) as Box<dyn Fn() + Send>
        });
        self.settings.set_on_change(on_change);
        kResultOk
    }

    unsafe fn createView(&self, name: FIDString) -> *mut IPlugView {
        if name.is_null() || CStr::from_ptr(name).to_bytes() != b"editor" {
            return std::ptr::null_mut();
        }
        let view = View {
            settings: self.settings.clone(),
            window: Mutex::new(0),
        };
        ComWrapper::new(view)
            .to_com_ptr::<IPlugView>()
            .map(|p| p.into_raw())
            .unwrap_or(std::ptr::null_mut())
    }
}

struct View {
    settings: Arc<Settings>,
    /// The editor's window (an HWND as an integer, 0 = none).
    window: Mutex<isize>,
}

impl Class for View {
    type Interfaces = (IPlugView,);
}

impl IPlugViewTrait for View {
    unsafe fn isPlatformTypeSupported(&self, kind: FIDString) -> tresult {
        if !kind.is_null() && CStr::from_ptr(kind) == CStr::from_ptr(kPlatformTypeHWND) {
            kResultOk
        } else {
            kResultFalse
        }
    }

    unsafe fn attached(&self, parent: *mut c_void, kind: FIDString) -> tresult {
        if self.isPlatformTypeSupported(kind) != kResultOk {
            return kResultFalse;
        }
        if self.settings.fault() == Fault::CrashInEditor {
            common::crash();
        }
        #[cfg(windows)]
        {
            let window = common::editor::open(parent, self.settings.clone(), "VST3");
            *self.window.lock().unwrap() = window as isize;
            if window.is_null() {
                return kResultFalse;
            }
            kResultOk
        }
        #[cfg(not(windows))]
        {
            let _ = parent;
            kResultFalse
        }
    }

    unsafe fn removed(&self) -> tresult {
        let window = std::mem::take(&mut *self.window.lock().unwrap());
        #[cfg(windows)]
        common::editor::close(window as _);
        #[cfg(not(windows))]
        let _ = window;
        kResultOk
    }

    unsafe fn onWheel(&self, _distance: f32) -> tresult {
        kResultFalse
    }

    unsafe fn onKeyDown(&self, _key: char16, _code: int16, _modifiers: int16) -> tresult {
        kResultFalse
    }

    unsafe fn onKeyUp(&self, _key: char16, _code: int16, _modifiers: int16) -> tresult {
        kResultFalse
    }

    unsafe fn getSize(&self, size: *mut ViewRect) -> tresult {
        let Some(size) = size.as_mut() else {
            return kInvalidArgument;
        };
        #[cfg(windows)]
        let (w, h) = (common::editor::WIDTH, common::editor::HEIGHT);
        #[cfg(not(windows))]
        let (w, h) = (320, 120);
        *size = ViewRect {
            left: 0,
            top: 0,
            right: w,
            bottom: h,
        };
        kResultOk
    }

    unsafe fn onSize(&self, _size: *mut ViewRect) -> tresult {
        kResultOk
    }

    unsafe fn onFocus(&self, _state: TBool) -> tresult {
        kResultOk
    }

    unsafe fn setFrame(&self, _frame: *mut IPlugFrame) -> tresult {
        kResultOk
    }

    unsafe fn canResize(&self) -> tresult {
        kResultFalse
    }

    unsafe fn checkSizeConstraint(&self, _rect: *mut ViewRect) -> tresult {
        kResultOk
    }
}

struct Factory;

impl Class for Factory {
    type Interfaces = (IPluginFactory2,);
}

impl IPluginFactory2Trait for Factory {
    /// The second version of the class info: says it is an effect (D7-2).
    unsafe fn getClassInfo2(&self, index: int32, info: *mut PClassInfo2) -> tresult {
        let Some(info) = info.as_mut() else {
            return kInvalidArgument;
        };
        if index != 0 {
            return kInvalidArgument;
        }
        info.cid = CLASS_ID;
        info.cardinality = PClassInfo_::ClassCardinality_::kManyInstances as int32;
        copy_str(&mut info.category, "Audio Module Class");
        copy_str(&mut info.name, "ICE Test Gain");
        copy_str(&mut info.subCategories, "Fx|Tools");
        copy_str(&mut info.vendor, "ICE tests");
        kResultOk
    }
}

impl IPluginFactoryTrait for Factory {
    unsafe fn getFactoryInfo(&self, info: *mut PFactoryInfo) -> tresult {
        let Some(info) = info.as_mut() else {
            return kInvalidArgument;
        };
        copy_str(&mut info.vendor, "ICE tests");
        info.flags = 0;
        kResultOk
    }

    unsafe fn countClasses(&self) -> int32 {
        1
    }

    unsafe fn getClassInfo(&self, index: int32, info: *mut PClassInfo) -> tresult {
        common::scan_fault();
        let Some(info) = info.as_mut() else {
            return kInvalidArgument;
        };
        if index != 0 {
            return kInvalidArgument;
        }
        info.cid = CLASS_ID;
        info.cardinality = PClassInfo_::ClassCardinality_::kManyInstances as int32;
        copy_str(&mut info.category, "Audio Module Class");
        copy_str(&mut info.name, "ICE Test Gain");
        kResultOk
    }

    unsafe fn createInstance(
        &self,
        cid: FIDString,
        iid: FIDString,
        obj: *mut *mut c_void,
    ) -> tresult {
        if cid.is_null() || iid.is_null() || obj.is_null() {
            return kInvalidArgument;
        }
        *obj = std::ptr::null_mut();
        let cid = &*(cid as *const TUID);
        if *cid != CLASS_ID {
            return kResultFalse;
        }
        let plugin = ComWrapper::new(Plugin {
            settings: Arc::new(Settings::default()),
        });
        let Some(component) = plugin.to_com_ptr::<IComponent>() else {
            return kResultFalse;
        };
        let unknown = component.as_ptr() as *mut FUnknown;
        ((*(*unknown).vtbl).queryInterface)(unknown, iid as *const TUID, obj)
    }
}

/// The module's entry point.
#[unsafe(no_mangle)]
pub extern "system" fn GetPluginFactory() -> *mut IPluginFactory {
    ComWrapper::new(Factory)
        .to_com_ptr::<IPluginFactory>()
        .map(|p| p.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "system" fn InitDll() -> bool {
    true
}

#[unsafe(no_mangle)]
pub extern "system" fn ExitDll() -> bool {
    true
}

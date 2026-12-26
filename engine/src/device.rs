//! The sound card through `cpal`'s default host (WASAPI in shared mode on
//! Windows: other apps keep sounding; the callback never gets shorter than
//! Windows' period, ~10 ms, whatever buffer is asked for).
//!
//! - [`list`] = the outputs and inputs, for the audio settings.
//! - [`open`] = the chosen output (else the default one, `fallback`) at the
//!   chosen rate and buffer when it takes them, in its own sample format:
//!   the renderer works in f32 and each callback converts. The stream lives
//!   as long as the returned value.
//! - [`open_input`] = the chosen input (else the default) at its own rate
//!   and format, for a take (D6-2): the chosen channel goes into a ring (D6-3c).
//! - Glitches: WASAPI does not report underruns, so a callback that comes
//!   much later than the last one's length is counted as one.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Instant;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde_json::{Value, json};

use crate::mix::{Feed, Renderer, Shared};
use crate::record::{InputSource, input_ring};
use crate::server::{AudioSettings, DeviceInfo};

/// Frames rendered at once; a longer callback is rendered in parts.
const MAX_FRAMES: usize = 8_192;

fn name_of(device: &cpal::Device) -> String {
    device
        .description()
        .map(|d| d.name().to_string())
        .unwrap_or_else(|_| "?".into())
}

fn id_of(device: &cpal::Device) -> Option<String> {
    device.id().ok().map(|id| id.to_string())
}

/// One device for the settings.
fn entry(device: &cpal::Device, default: Option<&str>, output: bool) -> Option<Value> {
    let id = id_of(device)?;
    let config = if output {
        device.default_output_config()
    } else {
        device.default_input_config()
    }
    .ok()?;
    let ranges: Vec<_> = if output {
        device.supported_output_configs().map(|c| c.collect()).ok()
    } else {
        device.supported_input_configs().map(|c| c.collect()).ok()
    }
    .unwrap_or_default();
    let mut rates: Vec<u32> = ranges
        .iter()
        .filter(|r| r.sample_format() == config.sample_format())
        .flat_map(|r| [r.min_sample_rate(), r.max_sample_rate()])
        .collect();
    rates.push(config.sample_rate());
    rates.sort_unstable();
    rates.dedup();
    let mut formats: Vec<String> = ranges
        .iter()
        .map(|r| r.sample_format().to_string())
        .collect();
    formats.sort();
    formats.dedup();
    Some(json!({
        "isDefault": default == Some(id.as_str()),
        "id": id,
        "name": name_of(device),
        "sampleRates": rates,
        "defaultSampleRate": config.sample_rate(),
        "channels": config.channels(),
        "formats": formats,
    }))
}

/// `engine.devices`: `{outputs, inputs}`.
pub fn list() -> Value {
    let host = cpal::default_host();
    let default_out = host.default_output_device().and_then(|d| id_of(&d));
    let default_in = host.default_input_device().and_then(|d| id_of(&d));
    let outputs: Vec<Value> = host
        .output_devices()
        .map(|ds| {
            ds.filter_map(|d| entry(&d, default_out.as_deref(), true))
                .collect()
        })
        .unwrap_or_default();
    let inputs: Vec<Value> = host
        .input_devices()
        .map(|ds| {
            ds.filter_map(|d| entry(&d, default_in.as_deref(), false))
                .collect()
        })
        .unwrap_or_default();
    json!({ "outputs": outputs, "inputs": inputs })
}

/// Opens the output `settings` ask for and starts it with a renderer fed
/// by `commands`. On failure the engine still runs (without sound) and says
/// why.
pub fn open(
    settings: &AudioSettings,
    commands: Feed,
    shared: Arc<Shared>,
) -> Result<(cpal::Stream, DeviceInfo), String> {
    let host = cpal::default_host();
    let chosen = settings.output.as_deref().and_then(|id| {
        host.output_devices()
            .ok()?
            .find(|d| id_of(d).as_deref() == Some(id))
    });
    let fallback = settings.output.is_some() && chosen.is_none();
    let device = match chosen {
        Some(d) => d,
        None => host.default_output_device().ok_or("no output device")?,
    };
    let name = name_of(&device);
    let default = device
        .default_output_config()
        .map_err(|e| format!("{name}: {e}"))?;
    let format = default.sample_format();
    // The chosen rate when the device takes it in its own format.
    let sample_rate = settings
        .sample_rate
        .filter(|rate| {
            device.supported_output_configs().is_ok_and(|mut cs| {
                cs.any(|c| {
                    c.sample_format() == format
                        && c.channels() == default.channels()
                        && (c.min_sample_rate()..=c.max_sample_rate()).contains(rate)
                })
            })
        })
        .unwrap_or(default.sample_rate());
    let mut config = default.config();
    config.sample_rate = sample_rate;
    if let Some(frames) = settings.buffer_frames {
        config.buffer_size = cpal::BufferSize::Fixed(match default.buffer_size() {
            cpal::SupportedBufferSize::Range { min, max } => frames.clamp(*min, (*max).max(*min)),
            cpal::SupportedBufferSize::Unknown => frames,
        });
    }
    let renderer = Renderer::new(sample_rate, config.channels, commands, shared.clone());
    let stream =
        build(&device, &config, format, renderer, shared).map_err(|e| format!("{name}: {e}"))?;
    stream.play().map_err(|e| format!("{name}: {e}"))?;
    let buffer_frames = match default.buffer_size() {
        cpal::SupportedBufferSize::Range { min, max } if min == max => Some(*min),
        _ => None,
    };
    Ok((
        stream,
        DeviceInfo {
            host: host.id().name().to_string(),
            device: name,
            output_id: id_of(&device),
            sample_rate,
            channels: config.channels,
            format: format.to_string(),
            buffer_frames,
            requested_buffer_frames: settings.buffer_frames,
            fallback,
            error: None,
        },
    ))
}

fn build(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    format: cpal::SampleFormat,
    renderer: Renderer,
    shared: Arc<Shared>,
) -> Result<cpal::Stream, String> {
    use cpal::SampleFormat as F;
    match format {
        F::F32 => stream::<f32>(device, config, renderer, shared),
        F::F64 => stream::<f64>(device, config, renderer, shared),
        F::I8 => stream::<i8>(device, config, renderer, shared),
        F::I16 => stream::<i16>(device, config, renderer, shared),
        F::I24 => stream::<cpal::I24>(device, config, renderer, shared),
        F::I32 => stream::<i32>(device, config, renderer, shared),
        F::I64 => stream::<i64>(device, config, renderer, shared),
        F::U8 => stream::<u8>(device, config, renderer, shared),
        F::U16 => stream::<u16>(device, config, renderer, shared),
        F::U24 => stream::<cpal::U24>(device, config, renderer, shared),
        F::U32 => stream::<u32>(device, config, renderer, shared),
        F::U64 => stream::<u64>(device, config, renderer, shared),
        other => Err(format!("the output's format {other} is not supported")),
    }
}

/// A stream writing `T`: render in f32 into a buffer made here (never in
/// the callback), then convert.
fn stream<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    mut renderer: Renderer,
    shared: Arc<Shared>,
) -> Result<cpal::Stream, String>
where
    T: cpal::SizedSample + cpal::FromSample<f32>,
{
    let channels = usize::from(config.channels.max(1));
    let rate = f64::from(config.sample_rate.max(1));
    let mut scratch = vec![0.0f32; MAX_FRAMES * channels];
    let mut last: Option<(Instant, usize)> = None;
    let glitches = shared.clone();
    let errors = shared;
    device
        .build_output_stream(
            config,
            move |out: &mut [T], _: &cpal::OutputCallbackInfo| {
                let now = Instant::now();
                if let Some((then, frames)) = last {
                    // Late by more than its own length again: a gap was heard.
                    let expected = frames as f64 / rate;
                    if now.duration_since(then).as_secs_f64() > 2.0 * expected + 0.002 {
                        glitches.underruns.fetch_add(1, Ordering::Relaxed);
                    }
                }
                last = Some((now, out.len() / channels));
                for part in out.chunks_mut(scratch.len()) {
                    let buffer = &mut scratch[..part.len()];
                    renderer.render(buffer);
                    for (o, v) in part.iter_mut().zip(buffer.iter()) {
                        *o = T::from_sample(*v);
                    }
                }
            },
            move |e| match e {
                cpal::StreamError::BufferUnderrun => {
                    errors.underruns.fetch_add(1, Ordering::Relaxed);
                }
                cpal::StreamError::DeviceNotAvailable | cpal::StreamError::StreamInvalidated => {
                    errors.lost.store(true, Ordering::Relaxed);
                }
                other => eprintln!("ice-engine: output error: {other}"),
            },
            None,
        )
        .map_err(|e| e.to_string())
}

/// The input a take is recorded from.
#[derive(Debug, Clone, PartialEq)]
pub struct InputInfo {
    pub device: String,
    pub input_id: Option<String>,
    pub sample_rate: u32,
    pub channels: u16,
    /// The chosen input was not found: the default one is used.
    pub fallback: bool,
    /// The channel recorded (from 1).
    pub channel: u16,
    /// The channel asked for is not on the device: its first is recorded.
    pub channel_fallback: bool,
}

/// Opens the input `settings` ask for (WASAPI shared: at the mixer's rate)
/// and starts it; channel `channel` (from 1; else its first, see
/// `record::input_channel`) flows into the returned ring.
pub fn open_input(
    settings: &AudioSettings,
    channel: u16,
    shared: Arc<Shared>,
) -> Result<(cpal::Stream, InputInfo, InputSource), String> {
    let host = cpal::default_host();
    let chosen = settings.input.as_deref().and_then(|id| {
        host.input_devices()
            .ok()?
            .find(|d| id_of(d).as_deref() == Some(id))
    });
    let fallback = settings.input.is_some() && chosen.is_none();
    let device = match chosen {
        Some(d) => d,
        None => host.default_input_device().ok_or("no input device")?,
    };
    let name = name_of(&device);
    let default = device
        .default_input_config()
        .map_err(|e| format!("{name}: {e}"))?;
    let config = default.config();
    let rate = config.sample_rate;
    let (index, used, channel_fallback) = crate::record::input_channel(channel, config.channels);
    shared.reset_recording();
    let (sink, source) = input_ring(rate, shared.clone());
    let stream = build_input(
        &device,
        &config,
        default.sample_format(),
        index,
        sink,
        shared,
    )
    .map_err(|e| format!("{name}: {e}"))?;
    stream.play().map_err(|e| format!("{name}: {e}"))?;
    Ok((
        stream,
        InputInfo {
            device: name,
            input_id: id_of(&device),
            sample_rate: rate,
            channels: config.channels,
            fallback,
            channel: used,
            channel_fallback,
        },
        source,
    ))
}

fn build_input(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    format: cpal::SampleFormat,
    index: usize,
    sink: crate::record::InputSink,
    shared: Arc<Shared>,
) -> Result<cpal::Stream, String> {
    use cpal::SampleFormat as F;
    match format {
        F::F32 => input_stream::<f32>(device, config, index, sink, shared),
        F::F64 => input_stream::<f64>(device, config, index, sink, shared),
        F::I8 => input_stream::<i8>(device, config, index, sink, shared),
        F::I16 => input_stream::<i16>(device, config, index, sink, shared),
        F::I24 => input_stream::<cpal::I24>(device, config, index, sink, shared),
        F::I32 => input_stream::<i32>(device, config, index, sink, shared),
        F::U8 => input_stream::<u8>(device, config, index, sink, shared),
        F::U16 => input_stream::<u16>(device, config, index, sink, shared),
        F::U32 => input_stream::<u32>(device, config, index, sink, shared),
        other => Err(format!("the input's format {other} is not supported")),
    }
}

/// An input stream of `T`: each packet's channel `index`, as f32, stamped
/// with the callback's time on the shared clock.
fn input_stream<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    index: usize,
    mut sink: crate::record::InputSink,
    shared: Arc<Shared>,
) -> Result<cpal::Stream, String>
where
    T: cpal::SizedSample,
    f32: cpal::FromSample<T>,
{
    use cpal::Sample;
    let channels = usize::from(config.channels.max(1));
    let rate = u64::from(config.sample_rate.max(1));
    let clock = shared.clone();
    device
        .build_input_stream(
            config,
            move |data: &[T], info: &cpal::InputCallbackInfo| {
                let ns = clock.now_ns();
                // The host's capture time of the packet's first frame, as
                // our clock's: moved to its last frame (what the marks say).
                let stamp = info.timestamp();
                let frames = (data.len() / channels) as u64;
                let capture = stamp
                    .callback
                    .duration_since(&stamp.capture)
                    .and_then(|before| ns.checked_sub(before.as_nanos() as u64))
                    .map(|first| first + frames * 1_000_000_000 / rate);
                sink.packet_captured(
                    data.chunks_exact(channels)
                        .map(|f| f32::from_sample(f[index])),
                    ns,
                    capture,
                );
            },
            move |e| eprintln!("ice-engine: input error: {e}"),
            None,
        )
        .map_err(|e| e.to_string())
}

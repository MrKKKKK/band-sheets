//! The sound card through `cpal`'s default host (WASAPI in shared mode on
//! Windows: other apps keep sounding; the callback never gets shorter than
//! Windows' period, ~10 ms, whatever buffer is asked for).
//!
//! - [`list`] = the outputs and inputs, for the audio settings (an input
//!   with what `exclusive` mode gives, #257).
//! - [`open`] = the chosen output (else the default one, `fallback`) at the
//!   chosen rate and buffer when it takes them, in its own sample format:
//!   the renderer works in f32 and each callback converts. The stream lives
//!   as long as the returned value.
//! - [`open_input`] = the chosen input (else the default) at its own rate
//!   and format, once for everything that listens to it: its callback runs
//!   an `input::Splitter` (D8-1).
//! - Glitches: WASAPI does not report underruns, so a callback that comes
//!   much later than the last one's length is counted as one.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Instant;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde_json::{Value, json};

use crate::input::{InputControls, InputInfo, Splitter, splitter};
use crate::mix::{Feed, Renderer, Shared};
use crate::server::{AudioSettings, DeviceInfo};

/// Frames rendered at once; a longer callback is rendered in parts.
const MAX_FRAMES: usize = 8_192;

fn name_of(device: &cpal::Device) -> String {
    device
        .description()
        .map(|d| full_name(d.name(), d.driver(), d.extended()))
        .unwrap_or_else(|_| "?".into())
}

/// The name Windows' own sound settings show: 「ライン (ZOOM L-12)」. On
/// WASAPI cpal's `name` is only the endpoint's (「ライン」, #256); the whole
/// one is an extended line, the interface's is `driver`.
fn full_name(name: &str, driver: Option<&str>, extended: &[String]) -> String {
    let name = name.trim();
    let driver = driver.map(str::trim).unwrap_or_default();
    if name.is_empty() {
        return if driver.is_empty() { "?" } else { driver }.to_string();
    }
    // 「name (…)」 only: another text may begin with the same word.
    let whole = extended.iter().map(|line| line.trim()).find(|line| {
        line.strip_prefix(name)
            .is_some_and(|rest| rest.trim_start().starts_with('('))
    });
    match whole {
        Some(whole) => whole.to_string(),
        None if driver.is_empty() || name.contains(driver) => name.to_string(),
        None => format!("{name} ({driver})"),
    }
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
    let exclusive = (!output)
        .then(|| crate::exclusive::offer(&id, config.sample_rate()))
        .flatten();
    let mut entry = json!({
        "isDefault": default == Some(id.as_str()),
        "id": id,
        "name": name_of(device),
        "sampleRates": rates,
        "defaultSampleRate": config.sample_rate(),
        "channels": config.channels(),
        "formats": formats,
    });
    if let Some((channels, rate)) = exclusive {
        entry["exclusive"] = json!({ "channels": channels, "sampleRate": rate });
    }
    Some(entry)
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

/// Opens the input `settings` ask for (WASAPI shared: at the mixer's rate)
/// and starts it; what listens to it is put in through the returned
/// controls. `Shared::input_lost` says when it went away.
pub fn open_input(
    settings: &AudioSettings,
    shared: Arc<Shared>,
) -> Result<(cpal::Stream, InputInfo, InputControls), String> {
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
    let (controls, split) = splitter(config.channels, shared.clone());
    shared.input_lost.store(false, Ordering::Relaxed);
    let stream = build_input(&device, &config, default.sample_format(), split, shared)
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
            exclusive: false,
        },
        controls,
    ))
}

fn build_input(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    format: cpal::SampleFormat,
    split: Splitter,
    shared: Arc<Shared>,
) -> Result<cpal::Stream, String> {
    use cpal::SampleFormat as F;
    match format {
        F::F32 => input_stream::<f32>(device, config, split, shared),
        F::F64 => input_stream::<f64>(device, config, split, shared),
        F::I8 => input_stream::<i8>(device, config, split, shared),
        F::I16 => input_stream::<i16>(device, config, split, shared),
        F::I24 => input_stream::<cpal::I24>(device, config, split, shared),
        F::I32 => input_stream::<i32>(device, config, split, shared),
        F::U8 => input_stream::<u8>(device, config, split, shared),
        F::U16 => input_stream::<u16>(device, config, split, shared),
        F::U32 => input_stream::<u32>(device, config, split, shared),
        other => Err(format!("the input's format {other} is not supported")),
    }
}

/// An input stream of `T`: each packet as f32, stamped with the callback's
/// time on the shared clock.
fn input_stream<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    mut split: Splitter,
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
                let frames = data.len() / channels;
                let capture = stamp
                    .callback
                    .duration_since(&stamp.capture)
                    .and_then(|before| ns.checked_sub(before.as_nanos() as u64))
                    .map(|first| first + frames as u64 * 1_000_000_000 / rate);
                split.packet(frames, |i| f32::from_sample(data[i]), ns, capture);
            },
            move |e| match e {
                cpal::StreamError::DeviceNotAvailable | cpal::StreamError::StreamInvalidated => {
                    shared.input_lost.store(true, Ordering::Relaxed);
                }
                other => eprintln!("ice-engine: input error: {other}"),
            },
            None,
        )
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::full_name;

    #[test]
    fn a_device_is_named_with_its_interface() {
        let whole = ["ライン (ZOOM L-12)".to_string()];
        // The whole name as Windows gives it.
        assert_eq!(
            full_name("ライン", Some("L-12 driver"), &whole),
            "ライン (ZOOM L-12)"
        );
        // Without it: put together from the interface's name.
        assert_eq!(
            full_name("ライン", Some("ZOOM L-12"), &[]),
            "ライン (ZOOM L-12)"
        );
        // An extended line that is something else is not a name.
        assert_eq!(full_name("ライン", None, &["USB".to_string()]), "ライン");
        // The name says it already, or there is nothing to add.
        assert_eq!(
            full_name("ZOOM L-12 Out", Some("ZOOM L-12"), &[]),
            "ZOOM L-12 Out"
        );
        assert_eq!(full_name("ライン", Some(" "), &[]), "ライン");
        // Another text that begins with the name, or only a space more.
        for line in ["Line-level input", "Line "] {
            assert_eq!(
                full_name("Line", Some("L-12"), &[line.to_string()]),
                "Line (L-12)"
            );
        }
        // No endpoint name.
        assert_eq!(full_name(" ", Some("L-12"), &["USB".into()]), "L-12");
        assert_eq!(full_name("", None, &["USB".into()]), "?");
    }
}

//! The sound card: the default output of the default host through `cpal`
//! (WASAPI in shared mode on Windows: the mixer's rate and format, other
//! apps keep sounding). The stream lives as long as the returned value.

use std::sync::Arc;
use std::sync::atomic::Ordering;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

use crate::mix::{Command, Renderer, Shared};
use crate::server::DeviceInfo;

/// Opens the default output and starts it with a renderer fed by `commands`.
/// On failure the engine still runs (without sound) and says why.
pub fn open(
    commands: rtrb::Consumer<Command>,
    shared: Arc<Shared>,
) -> Result<(cpal::Stream, DeviceInfo), String> {
    let host = cpal::default_host();
    let device = host.default_output_device().ok_or("no output device")?;
    let name = device
        .description()
        .map(|d| d.name().to_string())
        .unwrap_or_else(|_| "?".into());
    let supported = device
        .default_output_config()
        .map_err(|e| format!("{name}: {e}"))?;
    if supported.sample_format() != cpal::SampleFormat::F32 {
        return Err(format!(
            "{name}: the output's format is {} (only 32-bit float yet)",
            supported.sample_format()
        ));
    }
    let config = supported.config();
    let buffer_frames = match supported.buffer_size() {
        cpal::SupportedBufferSize::Range { min, max } if min == max => Some(*min),
        _ => None,
    };
    let info = DeviceInfo {
        host: host.id().name().to_string(),
        device: name.clone(),
        sample_rate: config.sample_rate,
        channels: config.channels,
        buffer_frames,
        error: None,
    };
    let mut renderer = Renderer::new(
        config.sample_rate,
        config.channels,
        commands,
        shared.clone(),
    );
    let errors = shared;
    let stream = device
        .build_output_stream(
            &config,
            move |out: &mut [f32], _: &cpal::OutputCallbackInfo| renderer.render(out),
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
        .map_err(|e| format!("{name}: {e}"))?;
    stream.play().map_err(|e| format!("{name}: {e}"))?;
    Ok((stream, info))
}

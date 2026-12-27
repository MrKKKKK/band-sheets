//! D8-0's checks with the real SYNCROOM bridge (docs/syncroom-design.md §8;
//! results in docs/ice-decisions.md §6 「D8-0」). Windows only; the bridge
//! is `syncroom_vst_bridge2.vst3` from SYNCROOM's download.
//!
//! - `cargo run -p ice-engine --release --example syncroom_spike -- bridge
//!   <file.vst3> [seconds] [--input]`: the default output plays what the
//!   bridge gives back; into the bridge go short beeps (440 Hz, −18 dBFS,
//!   a quarter of a second every second), or with `--input` the default
//!   input's first channel. Before the bridge goes to the output's callback
//!   it is run once on this thread (does that take the first block's
//!   wait?). Every 2 s: callbacks, the slowest block, the peaks sent and
//!   given back.
//! - `… -- two <file.vst3>`: two bridges at once, 10 s, the same report.
//! - `… -- passthrough [seconds] [--hear]`: the default input into the
//!   default output through a ring, as the engine's live input would be
//!   (docs/syncroom-design.md §2): how late a frame is heard, from the
//!   input's capture time and the output's playback time. Silent unless
//!   `--hear` (headphones only: speakers and a mic feed back).

#[cfg(all(windows, feature = "plugins", feature = "device"))]
fn main() {
    spike::main();
}

#[cfg(not(all(windows, feature = "plugins", feature = "device")))]
fn main() {
    eprintln!("Windows with the `plugins` and `device` features only");
}

#[cfg(all(windows, feature = "plugins", feature = "device"))]
mod spike {
    use std::path::Path;
    use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use ice_engine::plugin::{self, Processor};

    const MAX_FRAMES: usize = 8192;

    /// What makes the bridges' input, a block at a time.
    type Source = Box<dyn FnMut(&mut [f32]) + Send>;
    /// The input's stream, its samples and its packets' (first frame,
    /// capture time).
    type Input = (
        cpal::Stream,
        rtrb::Consumer<f32>,
        rtrb::Consumer<(u64, cpal::StreamInstant)>,
    );

    pub fn main() {
        let args: Vec<String> = std::env::args().collect();
        let flag = |name: &str| args.iter().any(|a| a == name);
        let number =
            |at: usize, default: u64| args.get(at).and_then(|a| a.parse().ok()).unwrap_or(default);
        match args.get(1).map(String::as_str) {
            Some("bridge") => match args.get(2) {
                Some(path) => bridge(Path::new(path), number(3, 60), flag("--input")),
                None => eprintln!("usage: syncroom_spike bridge <file.vst3> [seconds] [--input]"),
            },
            Some("two") => match args.get(2) {
                Some(path) => two(Path::new(path)),
                None => eprintln!("usage: syncroom_spike two <file.vst3>"),
            },
            Some("passthrough") => passthrough(number(2, 10), flag("--hear")),
            _ => eprintln!(
                "usage: syncroom_spike bridge <file> [seconds] [--input] | two <file> | passthrough [seconds] [--hear]"
            ),
        }
    }

    /// What the output's callback reports; peaks as f32 bits (positive
    /// floats order like their bits).
    #[derive(Default)]
    struct Stats {
        callbacks: AtomicU64,
        frames: AtomicU64,
        max_ns: AtomicU64,
        sent: AtomicU32,
        back: [AtomicU32; 2],
    }

    impl Stats {
        fn peak(at: &AtomicU32, v: f32) {
            at.fetch_max(v.abs().to_bits(), Ordering::Relaxed);
        }

        fn take(at: &AtomicU32) -> f32 {
            f32::from_bits(at.swap(0, Ordering::Relaxed))
        }
    }

    fn db(v: f32) -> String {
        if v <= 0.0 {
            "-inf".into()
        } else {
            format!("{:.1}", 20.0 * v.log10())
        }
    }

    fn name(device: &cpal::Device) -> String {
        device
            .description()
            .map(|d| d.to_string())
            .unwrap_or_default()
    }

    /// The default input's first channel into a ring, with each packet's
    /// first frame and capture time into another; none when its rate is
    /// not `rate`.
    fn input(rate: f64) -> Option<Input> {
        let host = cpal::default_host();
        let device = host.default_input_device()?;
        let config = device.default_input_config().ok()?;
        let in_rate = config.sample_rate() as f64;
        println!(
            "input: {} at {in_rate} Hz, {} channels, {:?}",
            name(&device),
            config.channels(),
            config.sample_format()
        );
        if in_rate != rate || config.sample_format() != cpal::SampleFormat::F32 {
            println!("the input must be f32 at the output's rate ({rate} Hz) here");
            return None;
        }
        let channels = config.channels() as usize;
        let (mut samples, read) = rtrb::RingBuffer::new(rate as usize * 2);
        let (mut marks, read_marks) = rtrb::RingBuffer::new(4096);
        let mut frame = 0u64;
        let stream = device
            .build_input_stream(
                &config.config(),
                move |data: &[f32], info: &cpal::InputCallbackInfo| {
                    let _ = marks.push((frame, info.timestamp().capture));
                    for f in data.chunks(channels) {
                        let _ = samples.push(f[0]);
                    }
                    frame += (data.len() / channels) as u64;
                },
                |e| eprintln!("input error: {e}"),
                None,
            )
            .ok()?;
        stream.play().ok()?;
        Some((stream, read, read_marks))
    }

    /// The default output: each block made by `source` (into the bridges'
    /// input), run through every processor in the slot (summed), then out.
    fn output(
        slot: Arc<Mutex<Vec<Processor>>>,
        stats: Arc<Stats>,
        mut source: impl FnMut(&mut [f32]) + Send + 'static,
    ) -> (f64, cpal::Stream) {
        let host = cpal::default_host();
        let device = host.default_output_device().expect("an output");
        let config = device.default_output_config().unwrap();
        let rate = config.sample_rate() as f64;
        let channels = config.channels() as usize;
        println!(
            "output: {} at {rate} Hz, {channels} channels, {:?}",
            name(&device),
            config.sample_format()
        );
        if rate != 44_100.0 && rate != 48_000.0 {
            println!("SYNCROOM takes 44.1 kHz or 48 kHz only");
        }
        let mut send = vec![0f32; MAX_FRAMES];
        let mut ol = vec![0f32; MAX_FRAMES];
        let mut or = vec![0f32; MAX_FRAMES];
        let mut sum = [vec![0f32; MAX_FRAMES], vec![0f32; MAX_FRAMES]];
        let stream = device
            .build_output_stream(
                &config.config(),
                move |data: &mut [f32], _| {
                    let frames = (data.len() / channels).min(MAX_FRAMES);
                    source(&mut send[..frames]);
                    for &s in &send[..frames] {
                        Stats::peak(&stats.sent, s);
                    }
                    let start = Instant::now();
                    for side in &mut sum {
                        side[..frames].fill(0.0);
                    }
                    if let Ok(mut processors) = slot.try_lock() {
                        for (n, p) in processors.iter_mut().enumerate() {
                            p.process(
                                [&send[..frames], &send[..frames]],
                                [&mut ol[..frames], &mut or[..frames]],
                                true,
                            );
                            for i in 0..frames {
                                Stats::peak(&stats.back[n.min(1)], ol[i].abs().max(or[i].abs()));
                                sum[0][i] += ol[i];
                                sum[1][i] += or[i];
                            }
                        }
                    }
                    let ns = start.elapsed().as_nanos() as u64;
                    stats.callbacks.fetch_add(1, Ordering::Relaxed);
                    stats.frames.fetch_add(frames as u64, Ordering::Relaxed);
                    stats.max_ns.fetch_max(ns, Ordering::Relaxed);
                    for (i, frame) in data.chunks_mut(channels).enumerate().take(frames) {
                        for (c, out) in frame.iter_mut().enumerate() {
                            *out = sum[c % 2][i].clamp(-1.0, 1.0);
                        }
                    }
                },
                |e| eprintln!("output error: {e}"),
                None,
            )
            .expect("the output opens (f32)");
        stream.play().unwrap();
        (rate, stream)
    }

    /// Beeps: 440 Hz at −18 dBFS for a quarter of a second every second.
    fn beeps(rate: f64) -> impl FnMut(&mut [f32]) + Send + 'static {
        let mut n = 0u64;
        move |out: &mut [f32]| {
            for s in out {
                let t = n as f64 / rate;
                *s = if t.fract() < 0.25 {
                    (0.125 * (t * 440.0 * std::f64::consts::TAU).sin()) as f32
                } else {
                    0.0
                };
                n += 1;
            }
        }
    }

    /// The input's samples as they come, with at most two output blocks
    /// waiting (older ones dropped).
    fn from_input(mut read: rtrb::Consumer<f32>) -> impl FnMut(&mut [f32]) + Send + 'static {
        move |out: &mut [f32]| {
            let extra = read.slots().saturating_sub(out.len() * 2);
            for _ in 0..extra {
                let _ = read.pop();
            }
            for s in out {
                *s = read.pop().unwrap_or(0.0);
            }
        }
    }

    /// Loads the bridge and runs it once here on silence, so its first
    /// block's wait (0.4–0.5 s in the first try) is not on the output's
    /// callback.
    fn load(path: &Path, rate: f64) -> Option<(plugin::Plugin, Processor)> {
        let start = Instant::now();
        let (mut p, mut q) = match plugin::load(path, None, rate, MAX_FRAMES) {
            Ok(loaded) => loaded,
            Err(e) => {
                println!("it did not load: {e}");
                return None;
            }
        };
        let loaded = start.elapsed();
        let start = Instant::now();
        let silence = vec![0f32; 512];
        let (mut l, mut r) = (vec![0f32; 512], vec![0f32; 512]);
        q.process([&silence, &silence], [&mut l, &mut r], true);
        let first = start.elapsed();
        let start = Instant::now();
        q.process([&silence, &silence], [&mut l, &mut r], true);
        println!(
            "loaded in {:.0} ms, latency {} frames; a first block here took {:.1} ms, the next {:.2} ms",
            loaded.as_secs_f64() * 1000.0,
            p.latency(),
            first.as_secs_f64() * 1000.0,
            start.elapsed().as_secs_f64() * 1000.0
        );
        Some((p, q))
    }

    fn run(stats: &Stats, plugins: &mut [plugin::Plugin], seconds: u64) {
        let start = Instant::now();
        let mut last = Instant::now();
        while start.elapsed() < Duration::from_secs(seconds) {
            for p in plugins.iter_mut() {
                p.idle();
            }
            std::thread::sleep(Duration::from_millis(20));
            if last.elapsed() >= Duration::from_secs(2) {
                last = Instant::now();
                let calls = stats.callbacks.swap(0, Ordering::Relaxed);
                let frames = stats.frames.swap(0, Ordering::Relaxed);
                println!(
                    "{:>3.0} s: {calls} callbacks ({} frames each), slowest block {:.1} ms, sent {} dB, back {} dB / {} dB",
                    start.elapsed().as_secs_f64(),
                    frames / calls.max(1),
                    stats.max_ns.swap(0, Ordering::Relaxed) as f64 / 1e6,
                    db(Stats::take(&stats.sent)),
                    db(Stats::take(&stats.back[0])),
                    db(Stats::take(&stats.back[1])),
                );
            }
        }
    }

    fn bridge(path: &Path, seconds: u64, live: bool) {
        let slot = Arc::new(Mutex::new(Vec::new()));
        let stats = Arc::new(Stats::default());
        // The output's rate is needed for the input and the beeps: open it
        // with nothing, then give it its source through a ring of one.
        let (mut give, mut take) = rtrb::RingBuffer::<Source>::new(1);
        let mut source: Source = Box::new(|out| out.fill(0.0));
        let (rate, _stream) = output(slot.clone(), stats.clone(), move |out| {
            if let Ok(next) = take.pop() {
                source = next;
            }
            source(out);
        });
        let _input = if live {
            match input(rate) {
                Some((stream, read, _marks)) => {
                    let _ = give.push(Box::new(from_input(read)));
                    Some(stream)
                }
                None => return,
            }
        } else {
            let _ = give.push(Box::new(beeps(rate)));
            None
        };
        let Some((p, q)) = load(path, rate) else {
            return;
        };
        slot.lock().unwrap().push(q);
        println!(
            "into the bridge: {}; {seconds} s",
            if live { "the input" } else { "beeps" }
        );
        let mut plugins = [p];
        run(&stats, &mut plugins, seconds);
        let q = slot.lock().unwrap().pop().unwrap();
        let [p] = plugins;
        p.close(q);
    }

    fn two(path: &Path) {
        let slot = Arc::new(Mutex::new(Vec::new()));
        let stats = Arc::new(Stats::default());
        let rate = cpal::default_host()
            .default_output_device()
            .and_then(|d| d.default_output_config().ok())
            .map(|c| c.sample_rate() as f64)
            .unwrap_or(48_000.0);
        let (_, _stream) = output(slot.clone(), stats.clone(), beeps(rate));
        let mut plugins = Vec::new();
        for n in 1..=2 {
            println!("bridge {n}:");
            let Some((p, q)) = load(path, rate) else {
                break;
            };
            slot.lock().unwrap().push(q);
            plugins.push(p);
        }
        println!("{} bridges running; 10 s", plugins.len());
        run(&stats, &mut plugins, 10);
        let mut processors = std::mem::take(&mut *slot.lock().unwrap());
        while let (Some(p), Some(q)) = (plugins.pop(), processors.pop()) {
            p.close(q);
        }
    }

    /// The latest lateness (µs) and how many were taken, for the main
    /// thread to collect.
    #[derive(Default)]
    struct Late {
        latest_us: AtomicU64,
        count: AtomicU64,
        dropped: AtomicU64,
        short: AtomicU64,
    }

    fn passthrough(seconds: u64, hear: bool) {
        let host = cpal::default_host();
        let out = host.default_output_device().expect("an output");
        let config = out.default_output_config().unwrap();
        let rate = config.sample_rate() as f64;
        let channels = config.channels() as usize;
        println!(
            "output: {} at {rate} Hz, {channels} channels, {:?}",
            name(&out),
            config.sample_format()
        );
        let Some((_input, mut read, mut marks)) = input(rate) else {
            return;
        };
        let late = Arc::new(Late::default());
        let seen = late.clone();
        let gain = if hear { 1.0 } else { 0.0 };
        // The input frame the next sample read is, and the last mark at or
        // before it.
        let mut next = 0u64;
        let mut mark: Option<(u64, cpal::StreamInstant)> = None;
        let mut started = false;
        let stream = out
            .build_output_stream(
                &config.config(),
                move |data: &mut [f32], info: &cpal::OutputCallbackInfo| {
                    let frames = data.len() / channels;
                    // Wait for one block's worth first, then keep at most
                    // two blocks waiting.
                    if !started {
                        if read.slots() < frames {
                            data.fill(0.0);
                            return;
                        }
                        started = true;
                    }
                    let extra = read.slots().saturating_sub(frames * 2);
                    for _ in 0..extra {
                        let _ = read.pop();
                        next += 1;
                    }
                    if extra > 0 {
                        seen.dropped.fetch_add(extra as u64, Ordering::Relaxed);
                    }
                    while let Ok(m) = marks.peek() {
                        if m.0 > next {
                            break;
                        }
                        mark = Some(*m);
                        let _ = marks.pop();
                    }
                    if let Some((at, captured)) = mark {
                        let captured =
                            captured.add(Duration::from_secs_f64((next - at) as f64 / rate));
                        if let Some(d) =
                            captured.and_then(|c| info.timestamp().playback.duration_since(&c))
                        {
                            seen.latest_us
                                .store(d.as_micros() as u64, Ordering::Relaxed);
                            seen.count.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    for frame in data.chunks_mut(channels) {
                        let s = match read.pop() {
                            Ok(s) => {
                                next += 1;
                                s
                            }
                            Err(_) => {
                                seen.short.fetch_add(1, Ordering::Relaxed);
                                0.0
                            }
                        };
                        frame.fill(s * gain);
                    }
                },
                |e| eprintln!("output error: {e}"),
                None,
            )
            .expect("the output opens (f32)");
        stream.play().unwrap();
        println!(
            "measuring {seconds} s{}",
            if hear { ", heard" } else { ", silent" }
        );
        let start = Instant::now();
        let mut values = Vec::new();
        let mut count = 0;
        while start.elapsed() < Duration::from_secs(seconds) {
            std::thread::sleep(Duration::from_millis(50));
            let now = late.count.load(Ordering::Relaxed);
            if now != count {
                count = now;
                values.push(late.latest_us.load(Ordering::Relaxed));
            }
        }
        drop(stream);
        values.sort_unstable();
        if values.is_empty() {
            println!("nothing measured (no input?)");
            return;
        }
        let ms = |us: u64| us as f64 / 1000.0;
        println!(
            "input to heard: median {:.1} ms, min {:.1} ms, max {:.1} ms ({} readings); dropped {} frames, short {} frames",
            ms(values[values.len() / 2]),
            ms(values[0]),
            ms(values[values.len() - 1]),
            values.len(),
            late.dropped.load(Ordering::Relaxed),
            late.short.load(Ordering::Relaxed),
        );
    }
}

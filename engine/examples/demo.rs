//! Renders four bars of drums, bass, chords and a melody with the engine's
//! built-in synth to a WAV file, to hear the sounds without the app:
//! `cargo run -p ice-engine --example demo --no-default-features -- out.wav`
//! (D5-2, #231).

use std::io::Write;
use std::sync::Arc;

use ice_engine::mix::{BusSettings, Command, Note, PartData, Renderer, Shared, channel};
use ice_engine::synth::Instrument;

const RATE: u32 = 48_000;
const Q: u64 = 960; // ticks per quarter

fn notes(list: &[(u64, u64, u8, u8)]) -> Vec<Note> {
    list.iter()
        .map(|&(tick, ticks, key, velocity)| Note {
            tick,
            ticks: ticks as u32,
            key,
            velocity,
        })
        .collect()
}

fn main() {
    let path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "ice-engine-demo.wav".into());
    let mut drums = Vec::new();
    let mut bass = Vec::new();
    let mut chords = Vec::new();
    // C – Am – F – G, one bar each.
    let roots = [36u8, 33, 29, 31];
    let triads = [[60u8, 64, 67], [57, 60, 64], [53, 57, 60], [55, 59, 62]];
    for bar in 0..4u64 {
        let at = bar * 4 * Q;
        for eighth in 0..8 {
            let t = at + eighth * Q / 2;
            drums.push((t, Q / 2, 42, if eighth % 2 == 0 { 90 } else { 60 }));
        }
        drums.push((at, Q, 36, 115));
        drums.push((at + 2 * Q + Q / 2, Q / 2, 36, 100));
        drums.push((at + Q, Q, 38, 110));
        drums.push((at + 3 * Q, Q, 38, 110));
        let root = roots[bar as usize];
        for beat in 0..4 {
            bass.push((at + beat * Q, Q - 60, root, 100));
        }
        for key in triads[bar as usize] {
            chords.push((at, 4 * Q - 120, key, 90));
        }
    }
    drums.push((16 * Q, Q, 49, 110));
    drums.push((16 * Q, Q, 36, 115));
    let melody = notes(&[
        (0, 2 * Q, 72, 100),
        (2 * Q, Q, 74, 100),
        (3 * Q, Q, 76, 100),
        (4 * Q, 4 * Q, 72, 100),
        (8 * Q, 2 * Q, 69, 100),
        (10 * Q, 2 * Q, 72, 100),
        (12 * Q, 4 * Q, 71, 100),
    ]);

    let (mut tx, rx) = channel(64);
    let shared = Arc::new(Shared::default());
    let mut r = Renderer::new(RATE, 2, rx, shared);
    let mut send = |c| tx.push(c).expect("ring");
    send(Command::Tempo {
        deck: 0,
        bpm: 110.0,
        beats_per_bar: 4,
    });
    send(Command::Project {
        slot: 0,
        bus: BusSettings::default(),
    });
    for (part, (instrument, list)) in [
        (Instrument::Drums, notes(&drums)),
        (Instrument::Bass, notes(&bass)),
        (Instrument::Chords, notes(&chords)),
        (Instrument::Lead, melody),
    ]
    .into_iter()
    .enumerate()
    {
        send(Command::Part {
            project: 0,
            part,
            data: Some(Box::new(PartData {
                instrument,
                notes: list,
            })),
        });
    }
    send(Command::Play);

    // Four bars at 110 bpm and two seconds to ring out.
    let seconds = 4.0 * 4.0 * 60.0 / 110.0 + 2.0;
    let mut out = vec![0.0f32; (seconds * f64::from(RATE)) as usize * 2];
    for block in out.chunks_mut(960) {
        r.render(block);
    }
    let mut wav = Vec::with_capacity(44 + out.len() * 2);
    let data = (out.len() * 2) as u32;
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&RATE.to_le_bytes());
    wav.extend_from_slice(&(RATE * 4).to_le_bytes());
    wav.extend_from_slice(&4u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data.to_le_bytes());
    for v in out {
        wav.extend_from_slice(&((v.clamp(-1.0, 1.0) * 32_767.0) as i16).to_le_bytes());
    }
    std::fs::File::create(&path)
        .and_then(|mut f| f.write_all(&wav))
        .expect("write the wav");
    eprintln!("wrote {path}");
}

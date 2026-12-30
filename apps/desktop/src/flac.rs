//! Takes and imported files go into `blobs/` as FLAC (D10, #308): less than
//! half of the WAV the engine wrote, the same sound to the last bit.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

/// Files compressed side by side at most.
const WORKERS: usize = 4;

/// What is stored of a WAV: the FLAC made next to it, which goes with this;
/// the WAV itself where that could not be made.
pub struct Smaller {
    wav: PathBuf,
    flac: Option<PathBuf>,
}

impl Smaller {
    fn new(wav: &Path) -> Self {
        let flac = wav.with_extension("flac");
        let made = std::panic::catch_unwind(|| ice_engine::audio::compress(wav, &flac));
        let made = made.unwrap_or_else(|_| {
            let _ = std::fs::remove_file(&flac);
            Err(std::io::Error::other("the encoder failed"))
        });
        if let Err(e) = &made {
            log::warn!("{} stays a WAV: {e}", wav.display());
        }
        Self {
            wav: wav.into(),
            flac: made.is_ok().then_some(flac),
        }
    }

    pub fn path(&self) -> &Path {
        self.flac.as_ref().unwrap_or(&self.wav)
    }
}

impl Drop for Smaller {
    fn drop(&mut self) {
        if let Some(flac) = &self.flac {
            let _ = std::fs::remove_file(flac);
        }
    }
}

/// One for each of `wavs`, in their order, whatever happens: the callers
/// remove a WAV by its place here. The ones not begun when `stop` says so
/// stay WAVs.
pub fn smaller(wavs: &[PathBuf], stop: impl Fn() -> bool + Sync) -> Vec<Smaller> {
    let cores = std::thread::available_parallelism().map_or(1, usize::from);
    let next = AtomicUsize::new(0);
    let work = || {
        let mut done = Vec::new();
        while !stop() {
            let n = next.fetch_add(1, Ordering::Relaxed);
            let Some(wav) = wavs.get(n) else { break };
            done.push((n, Smaller::new(wav)));
        }
        done
    };
    let mut all: Vec<Option<Smaller>> = wavs.iter().map(|_| None).collect();
    std::thread::scope(|scope| {
        let workers = (cores / 2).clamp(1, WORKERS).min(wavs.len());
        let threads: Vec<_> = (0..workers).map(|_| scope.spawn(work)).collect();
        for (n, one) in threads
            .into_iter()
            .flat_map(|t| t.join().unwrap_or_default())
        {
            all[n] = Some(one);
        }
    });
    let as_it_is = |wav: &PathBuf| Smaller {
        wav: wav.clone(),
        flac: None,
    };
    (all.into_iter().zip(wavs))
        .map(|(one, wav)| one.unwrap_or_else(|| as_it_is(wav)))
        .collect()
}

/// Removes what a run that ended in the middle left in `dir`: a FLAC there
/// always has its WAV beside it, or is in `blobs/`.
pub fn clean(dir: &Path) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.extension().is_some_and(|e| e == "flac") {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ice_engine::wav;

    #[test]
    fn wavs_become_flacs_that_go_again() {
        let dir = std::env::temp_dir().join(format!("band-sheets-flac-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let wavs: Vec<PathBuf> = (0..6).map(|n| dir.join(format!("{n}.wav"))).collect();
        for (n, path) in wavs.iter().enumerate() {
            let mut bytes = wav::header_pcm24(48_000, 1, 1_000 + n as u64).to_vec();
            bytes.resize(bytes.len() + (1_000 + n) * wav::PCM24, 0);
            std::fs::write(path, bytes).unwrap();
        }
        // Not a WAV: it goes as it is.
        std::fs::write(&wavs[3], "x").unwrap();
        let made = smaller(&wavs, || false);
        assert_eq!(made.len(), 6);
        for (n, (one, wav)) in made.iter().zip(&wavs).enumerate() {
            if n == 3 {
                assert_eq!(one.path(), wav);
                continue;
            }
            assert_eq!(one.path(), wav.with_extension("flac"));
            let info = ice_engine::audio::open(one.path()).unwrap().info;
            assert_eq!(info.frames, 1_000 + n as u64);
        }
        drop(made);
        let left = || std::fs::read_dir(&dir).unwrap().count();
        assert_eq!(left(), 6);
        let stopped = smaller(&wavs, || true);
        assert!(stopped.iter().map(Smaller::path).eq(&wavs));
        // One that fails in the middle takes no other's place.
        let calls = AtomicUsize::new(0);
        let made = smaller(&wavs, || {
            assert!(calls.fetch_add(1, Ordering::Relaxed) != 5, "on purpose");
            false
        });
        assert_eq!(made.len(), 6);
        for (one, wav) in made.iter().zip(&wavs) {
            assert_eq!(one.path().with_extension("wav"), *wav);
        }
        drop(made);
        assert!(smaller(&[], || false).is_empty());
        std::fs::write(dir.join("old.flac"), "").unwrap();
        clean(&dir);
        assert_eq!(left(), 6);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

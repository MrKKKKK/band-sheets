//! The plugin files in the folders to search (D7-2, docs/mix-design.md §3),
//! found without loading any of them (`ice-engine --list`; platform-free,
//! so CI tests it): `.vst3` bundles and files, `.clap` files, and `.dll`
//! files that export `VSTPluginMain` (VST2, shown as not supported), read
//! from the file's export table, never by loading it.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

/// How deep under a root the search goes.
const MAX_DEPTH: usize = 8;
/// The most files one search lists (a root such as `C:\` must end).
const MAX_FILES: usize = 5000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileFormat {
    Vst3,
    Clap,
    /// A VST2 plugin: listed, never loaded.
    Vst2,
}

impl FileFormat {
    pub fn name(self) -> &'static str {
        match self {
            FileFormat::Vst3 => "vst3",
            FileFormat::Clap => "clap",
            FileFormat::Vst2 => "vst2",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginFile {
    pub path: PathBuf,
    pub format: FileFormat,
}

fn extension(path: &Path) -> Option<String> {
    Some(path.extension()?.to_str()?.to_ascii_lowercase())
}

/// The plugin files under `roots` (each root as far as [`MAX_DEPTH`]), in a
/// stable order, each once. A `.vst3` folder is a bundle: listed, not
/// searched inside. Folders that cannot be read are skipped.
pub fn list(roots: &[PathBuf]) -> Vec<PluginFile> {
    let mut found = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for root in roots {
        walk(root, 0, &mut found, &mut seen);
    }
    found
}

fn walk(
    dir: &Path,
    depth: usize,
    found: &mut Vec<PluginFile>,
    seen: &mut std::collections::HashSet<PathBuf>,
) {
    if depth > MAX_DEPTH || found.len() >= MAX_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if found.len() >= MAX_FILES {
            return;
        }
        let path = entry.path();
        // Links are not followed (a loop would never end).
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_symlink() {
            continue;
        }
        let ext = extension(&path);
        let format = match (kind.is_dir(), ext.as_deref()) {
            (true, Some("vst3")) => Some(FileFormat::Vst3),
            (true, _) => {
                walk(&path, depth + 1, found, seen);
                None
            }
            (false, Some("vst3")) => Some(FileFormat::Vst3),
            (false, Some("clap")) => Some(FileFormat::Clap),
            (false, Some("dll")) if exports(&path, "VSTPluginMain") => Some(FileFormat::Vst2),
            _ => None,
        };
        if let Some(format) = format
            && seen.insert(path.clone())
        {
            found.push(PluginFile { path, format });
        }
    }
}

/// `--list`'s answer: `{files: [{path, format}]}`.
pub fn list_answer(roots: &[PathBuf]) -> Value {
    json!({
        "files": list(roots).iter().map(|f| json!({
            "path": f.path.to_string_lossy(),
            "format": f.format.name(),
        })).collect::<Vec<_>>()
    })
}

/// Whether the PE file at `path` exports `name` (false for anything that
/// is not a readable PE file).
pub fn exports(path: &Path, name: &str) -> bool {
    File::open(path)
        .ok()
        .and_then(|mut f| export_names(&mut f))
        .is_some_and(|names| names.iter().any(|n| n == name))
}

fn u16_at(b: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?))
}

fn u32_at(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn read_at(f: &mut (impl Read + Seek), at: u64, len: usize) -> Option<Vec<u8>> {
    f.seek(SeekFrom::Start(at)).ok()?;
    let mut buf = vec![0; len];
    f.read_exact(&mut buf).ok()?;
    Some(buf)
}

/// The most names an export table is read for.
const MAX_NAMES: u32 = 65_536;

/// The names a PE file exports, reading only its headers and export table.
pub fn export_names(f: &mut (impl Read + Seek)) -> Option<Vec<String>> {
    let dos = read_at(f, 0, 64)?;
    if dos.get(0..2)? != b"MZ" {
        return None;
    }
    let pe = u32_at(&dos, 0x3c)? as u64;
    // Signature, COFF header (20 bytes), then the optional header.
    let head = read_at(f, pe, 24)?;
    if head.get(0..4)? != b"PE\0\0" {
        return None;
    }
    let sections = u16_at(&head, 6)? as usize;
    let optional_len = u16_at(&head, 20)? as usize;
    let optional = read_at(f, pe + 24, optional_len)?;
    // The data directories start at 96 (PE32) or 112 (PE32+); the export
    // table is the first.
    let dirs = match u16_at(&optional, 0)? {
        0x10b => 96,
        0x20b => 112,
        _ => return None,
    };
    let export_rva = u32_at(&optional, dirs)?;
    if export_rva == 0 {
        return Some(Vec::new());
    }
    let table = read_at(f, pe + 24 + optional_len as u64, sections.min(96) * 40)?;
    // An RVA → where it is in the file.
    let offset = |rva: u32| -> Option<u64> {
        (0..sections.min(96)).find_map(|i| {
            let s = &table[i * 40..i * 40 + 40];
            let va = u32_at(s, 12)?;
            let size = u32_at(s, 8)?.max(u32_at(s, 16)?);
            let raw = u32_at(s, 20)?;
            (rva >= va && rva < va.checked_add(size)?).then(|| u64::from(raw) + u64::from(rva - va))
        })
    };
    let dir = read_at(f, offset(export_rva)?, 40)?;
    let count = u32_at(&dir, 24)?.min(MAX_NAMES);
    let names_rva = u32_at(&dir, 32)?;
    let names = read_at(f, offset(names_rva)?, count as usize * 4)?;
    let mut out = Vec::with_capacity(count as usize);
    for i in 0..count as usize {
        // One read of at most 256 bytes per name (no byte-by-byte reads).
        let at = offset(u32_at(&names, i * 4)?)?;
        f.seek(SeekFrom::Start(at)).ok()?;
        let mut name = Vec::with_capacity(256);
        f.by_ref().take(256).read_to_end(&mut name).ok()?;
        if let Some(end) = name.iter().position(|&b| b == 0) {
            name.truncate(end);
        }
        out.push(String::from_utf8_lossy(&name).into_owned());
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    /// A minimal PE32+ file whose export table names `names`.
    pub(crate) fn pe_with_exports(names: &[&str]) -> Vec<u8> {
        let mut b = vec![0u8; 0x400];
        b[0..2].copy_from_slice(b"MZ");
        b[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        b[0x80..0x84].copy_from_slice(b"PE\0\0");
        // COFF: one section, an optional header of 240 bytes.
        b[0x86..0x88].copy_from_slice(&1u16.to_le_bytes());
        b[0x94..0x96].copy_from_slice(&240u16.to_le_bytes());
        let opt = 0x98;
        b[opt..opt + 2].copy_from_slice(&0x20bu16.to_le_bytes());
        // The export directory at RVA 0x1000.
        b[opt + 112..opt + 116].copy_from_slice(&0x1000u32.to_le_bytes());
        // One section: RVA 0x1000, raw data at 0x200, 0x200 bytes.
        let sec = opt + 240;
        b[sec + 8..sec + 12].copy_from_slice(&0x200u32.to_le_bytes());
        b[sec + 12..sec + 16].copy_from_slice(&0x1000u32.to_le_bytes());
        b[sec + 16..sec + 20].copy_from_slice(&0x200u32.to_le_bytes());
        b[sec + 20..sec + 24].copy_from_slice(&0x200u32.to_le_bytes());
        // Export directory at file 0x200: names count, names table at RVA 0x1040.
        let dir = 0x200;
        b[dir + 24..dir + 28].copy_from_slice(&(names.len() as u32).to_le_bytes());
        b[dir + 32..dir + 36].copy_from_slice(&0x1040u32.to_le_bytes());
        let mut text = 0x1080u32;
        for (i, name) in names.iter().enumerate() {
            let at = 0x240 + i * 4;
            b[at..at + 4].copy_from_slice(&text.to_le_bytes());
            let file = (text - 0x1000 + 0x200) as usize;
            b[file..file + name.len()].copy_from_slice(name.as_bytes());
            text += name.len() as u32 + 1;
        }
        b
    }

    #[test]
    fn reads_the_names_a_pe_file_exports() {
        let pe = pe_with_exports(&["VSTPluginMain", "main"]);
        assert_eq!(
            export_names(&mut Cursor::new(pe)),
            Some(vec!["VSTPluginMain".to_string(), "main".to_string()])
        );
        assert_eq!(export_names(&mut Cursor::new(b"MZ".to_vec())), None);
        assert_eq!(export_names(&mut Cursor::new(vec![0u8; 512])), None);
        // A header that points past the end is not a PE file.
        let mut cut = pe_with_exports(&["VSTPluginMain"]);
        cut.truncate(0x210);
        assert_eq!(export_names(&mut Cursor::new(cut)), None);
        // A section whose raw data starts near the u32 limit: no overflow.
        let mut far = pe_with_exports(&["VSTPluginMain"]);
        let raw = 0x98 + 240 + 20;
        far[raw..raw + 4].copy_from_slice(&0xFFFF_FFF0u32.to_le_bytes());
        assert_eq!(export_names(&mut Cursor::new(far)), None);
        // A name with no end is cut at 256 bytes.
        let long = "x".repeat(300);
        let mut pe = pe_with_exports(&[&long]);
        pe.truncate(0x280 + 256);
        assert_eq!(
            export_names(&mut Cursor::new(pe)),
            Some(vec!["x".repeat(256)])
        );
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("ice-plugin-files-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn lists_bundles_files_and_vst2_dlls_without_going_into_a_bundle() {
        let root = temp_dir("list");
        let bundle = root.join("Comp.vst3/Contents/x86_64-win");
        std::fs::create_dir_all(&bundle).unwrap();
        std::fs::write(bundle.join("Comp.vst3"), b"x").unwrap();
        std::fs::create_dir_all(root.join("vendor")).unwrap();
        std::fs::write(root.join("vendor/Old.VST3"), b"x").unwrap();
        std::fs::write(root.join("vendor/Synth.clap"), b"x").unwrap();
        std::fs::write(
            root.join("vendor/Legacy.dll"),
            pe_with_exports(&["VSTPluginMain"]),
        )
        .unwrap();
        std::fs::write(root.join("vendor/helper.dll"), pe_with_exports(&["Other"])).unwrap();
        std::fs::write(root.join("readme.txt"), b"x").unwrap();

        let found = list(&[root.clone(), root.join("vendor"), root.join("gone")]);
        let rel: Vec<(String, &str)> = found
            .iter()
            .map(|f| {
                (
                    f.path
                        .strip_prefix(&root)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/"),
                    f.format.name(),
                )
            })
            .collect();
        assert_eq!(
            rel,
            vec![
                ("Comp.vst3".into(), "vst3"),
                ("vendor/Legacy.dll".into(), "vst2"),
                ("vendor/Old.VST3".into(), "vst3"),
                ("vendor/Synth.clap".into(), "clap"),
            ]
        );
        let answer = list_answer(std::slice::from_ref(&root));
        assert_eq!(answer["files"].as_array().unwrap().len(), 4);
        assert_eq!(answer["files"][0]["format"], "vst3");
        std::fs::remove_dir_all(&root).unwrap();
    }
}

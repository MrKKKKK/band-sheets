//! Devices that announce themselves in the sync root (issue #156 C,
//! decided 2026-12-06): the folder does not tell who wrote a file, so each
//! device writes its own card, `<root>/.ice/devices/<device>.json`, with
//! its name and its owner's, and the people check its short code
//! ([`device_code`]) by eye before a mainline device registers it. One file
//! per writer: only that device rewrites its card. A card is a claim, not a
//! proof (no signatures, decided 2026-12-05).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::Error;
use crate::library::Library;
use crate::song_doc::validate_device;

const CARD_FORMAT: &str = "band-sheets-device-1";

/// `<root>/.ice/devices/<device>.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCard {
    #[serde(default = "card_format")]
    pub format: String,
    pub device: String,
    /// The device's name as its owner calls it (「自宅のデスクトップ」).
    pub name: String,
    /// The owner's name as shown in the mainline writers.
    pub owner: String,
    /// The person id this device writes as in the registries.
    pub person: String,
    /// Devices this device knows as its owner's own (registered as such).
    #[serde(default)]
    pub own: Vec<String>,
}

fn card_format() -> String {
    CARD_FORMAT.to_string()
}

impl DeviceCard {
    pub fn new(device: &str, name: &str, owner: &str, person: &str, own: Vec<String>) -> Self {
        Self {
            format: card_format(),
            device: device.into(),
            name: name.into(),
            owner: owner.into(),
            person: person.into(),
            own,
        }
    }
}

/// Code characters: no 0/O and 1/I, so a code read by eye is not mistaken.
const CODE_CHARS: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/// The device's short code for people to compare by eye, `D-XXXX-XX`: six
/// characters from a hash of the id (30 bits; not unique, only a check).
pub fn device_code(device: &str) -> String {
    // FNV-1a, 64 bits: the same everywhere (unlike `DefaultHasher`).
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in device.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    let chars: String = (0..6)
        .map(|i| CODE_CHARS[((h >> (i * 5)) & 31) as usize] as char)
        .collect();
    format!("D-{}-{}", &chars[..4], &chars[4..])
}

impl Library {
    fn cards_dir(&self) -> PathBuf {
        self.root().join(".ice").join("devices")
    }

    /// Writes this device's card (through a temporary name).
    pub fn write_card(&self, card: &DeviceCard) -> Result<(), Error> {
        validate_device(&card.device)?;
        let dir = self.cards_dir();
        fs::create_dir_all(&dir)?;
        let bytes = serde_json::to_vec_pretty(card).expect("card serializes");
        let name = format!("{}.json", card.device);
        let temp = dir.join(format!("{name}.tmp"));
        fs::write(&temp, bytes)?;
        fs::rename(&temp, dir.join(name))?;
        Ok(())
    }

    /// Every device's card, sorted by device. A card that does not read (still
    /// arriving, broken, another format) is skipped this time.
    pub fn cards(&self) -> Result<Vec<DeviceCard>, Error> {
        let entries = match fs::read_dir(self.cards_dir()) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.into()),
        };
        let mut cards = Vec::new();
        for entry in entries {
            let path = entry?.path();
            if let Some(card) = read_card(&path) {
                cards.push(card);
            }
        }
        cards.sort_by(|a, b| a.device.cmp(&b.device));
        Ok(cards)
    }
}

fn read_card(path: &Path) -> Option<DeviceCard> {
    let device = path.file_name()?.to_str()?.strip_suffix(".json")?;
    let card: DeviceCard = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let ok = card.format == CARD_FORMAT && card.device == device && validate_device(device).is_ok();
    ok.then_some(card)
}

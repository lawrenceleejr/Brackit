//! Cleaning up a card: which days are done with, what deleting them would
//! take away, and whether each exported photo's copy is really there.
//! Nothing here deletes; `server.rs` does, after checking the plan again.

use crate::library::{self, Library, Photo};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// What the app remembers about photos: exported ("name:size:time" keys and,
/// for older exports, "name:size") and picked but not exported yet.
#[derive(Default)]
pub struct Known {
    pub exported: HashSet<String>,
    pub imported: HashSet<String>,
    pub picks: HashSet<String>,
    /// added to Apple Photos, where Brackit can't check
    pub photos: HashSet<String>,
}

impl Known {
    fn exported(&self, p: &Photo) -> bool {
        self.exported.contains(&p.key) || self.imported.contains(&format!("{}:{}", p.name, p.size))
    }
    fn waiting(&self, p: &Photo) -> bool {
        self.picks.contains(&p.key) && !self.exported.contains(&p.key)
    }
}

struct Copy {
    file: PathBuf,
    size: u64,
    mtime: f64,
}

/// The photos in the export folders, by name. Files on the card itself never
/// count: they aren't a copy that survives cleaning it up.
pub struct Copies(HashMap<String, Vec<Copy>>);

fn name_key(stem: &str, name: &str) -> String {
    format!("{}.{}", stem.to_ascii_lowercase(), library::ext_lower(name))
}

fn stem(name: &str) -> &str {
    Path::new(name).file_stem().and_then(|s| s.to_str()).unwrap_or(name)
}

impl Copies {
    pub fn index(dirs: &[PathBuf], card: &Path) -> Copies {
        let mut files = Vec::new();
        for d in dirs {
            let d = fs::canonicalize(d).unwrap_or_else(|_| d.clone());
            library::walk(&d, 0, &mut files);
        }
        files.sort();
        files.dedup();
        let mut by_name: HashMap<String, Vec<Copy>> = HashMap::new();
        for file in files {
            if file.starts_with(card) {
                continue;
            }
            let Ok(md) = fs::metadata(&file) else { continue };
            let name = file.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            let s = stem(&name);
            // an export whose name was taken is called "DSCF0001-1.JPG"
            let plain = s.rsplit_once('-').filter(|(a, n)| !a.is_empty() && !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())).map(|(a, _)| a);
            let key = name_key(s, &name);
            let copy = || Copy { file: file.clone(), size: md.len(), mtime: library::mtime_ms(&md) };
            if let Some(a) = plain {
                by_name.entry(name_key(a, &name)).or_default().push(copy());
            }
            by_name.entry(key).or_default().push(copy());
        }
        Copies(by_name)
    }

    /// Is this file's copy there? The same size and the same first and last
    /// 64 KB. `edited`: also a copy re-encoded with a crop or levels, which
    /// has another size but keeps the photo's name and time.
    fn hold(&self, file: &Path, name: &str, size: u64, mtime: f64, edited: bool) -> bool {
        self.0.get(&name_key(stem(name), name)).map_or(false, |c| {
            c.iter().any(|c| (c.size == size && same_ends(file, &c.file, size)) || (edited && c.size > 0 && (c.mtime - mtime).abs() <= 2000.0 && is_whole_jpeg(&c.file, c.size)))
        })
    }
}

const END: u64 = 65_536;

fn ends(f: &Path, size: u64) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut f = File::open(f).ok()?;
    let mut head = Vec::new();
    (&mut f).take(END).read_to_end(&mut head).ok()?;
    f.seek(SeekFrom::Start(size.saturating_sub(END))).ok()?;
    let mut tail = Vec::new();
    f.take(END).read_to_end(&mut tail).ok()?;
    Some((head, tail))
}

fn same_ends(a: &Path, b: &Path, size: u64) -> bool {
    match (ends(a, size), ends(b, size)) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

fn is_whole_jpeg(f: &Path, size: u64) -> bool {
    // (Brackit writes these itself: they end with the end marker)
    ends(f, size).map_or(false, |(h, t)| h.starts_with(&[0xff, 0xd8]) && t.ends_with(&[0xff, 0xd9]))
}

/// What cleaning up some days would delete.
pub struct Plan {
    pub id: String,
    pub root: PathBuf,
    /// every photo to delete, its RAW attached
    pub photos: Vec<Photo>,
    /// photos, videos and RAW files
    pub files: usize,
    /// shots, and RAW files, with no copy anywhere we know of
    pub no_copy: usize,
    pub raw_no_copy: usize,
    /// picks not exported yet: these days can't be cleaned up
    pub waiting: usize,
    pub body: Value,
}

#[derive(Default)]
struct Day {
    shots: usize,
    photos: usize,
    videos: usize,
    raws: usize,
    bytes: u64,
    saved: usize,
    gone: Vec<String>,
    /// added to Apple Photos: probably there, but it can't be checked
    in_photos: Vec<String>,
    never: Vec<String>,
    waiting: usize,
    raws_no_copy: usize,
}

/// `lib` is the card, scanned for just `days`.
pub fn plan(id: String, lib: &Library, days: &HashSet<String>, known: &Known, copies: &Copies) -> Plan {
    let root = lib.root.clone().unwrap_or_default();
    let mut by_day: BTreeMap<String, Day> = BTreeMap::new();
    let mut photos = Vec::new();
    let mut raws: HashSet<PathBuf> = HashSet::new();
    for set in &lib.sets {
        let shot: Vec<&Photo> = set.photos.iter().filter_map(|id| lib.photos.get(id)).collect();
        let Some(first) = shot.first() else { continue };
        let d = by_day.entry(library::local_day(first.mtime)).or_default();
        d.shots += 1;
        let (mut exported, mut saved, mut in_photos) = (false, false, false);
        for p in &shot {
            if p.video { d.videos += 1 } else { d.photos += 1 }
            d.bytes += p.size;
            d.waiting += known.waiting(p) as usize;
            if known.exported(p) {
                exported = true;
            }
            in_photos = in_photos || known.photos.contains(&p.key);
            // (looked for even if this app doesn't remember exporting it)
            saved = saved || copies.hold(&p.file, &p.name, p.size, p.mtime, known.exported.contains(&p.key));
            let mut p = (*p).clone();
            // a RAW taken on a day that isn't being cleaned up stays
            p.raw = p.raw.filter(|r| fs::metadata(r).map_or(false, |m| days.contains(&library::local_day(library::mtime_ms(&m)))));
            if let Some(raw) = &p.raw {
                if raws.insert(raw.clone()) {
                    d.raws += 1;
                    d.bytes += p.raw_size;
                    let name = raw.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                    d.raws_no_copy += !copies.hold(raw, &name, p.raw_size, 0.0, false) as usize;
                }
            }
            photos.push(p);
        }
        let shown = first.id.clone();
        if saved {
            d.saved += 1
        } else if in_photos {
            d.in_photos.push(shown)
        } else if exported {
            d.gone.push(shown)
        } else {
            d.never.push(shown)
        }
    }
    let sum = |f: &dyn Fn(&Day) -> usize| by_day.values().map(f).sum::<usize>();
    let files = photos.len() + raws.len();
    let no_copy = sum(&|d| d.gone.len() + d.in_photos.len() + d.never.len());
    let raw_no_copy = sum(&|d| d.raws_no_copy);
    let waiting = sum(&|d| d.waiting);
    let rows: Vec<Value> = by_day
        .iter()
        .map(|(day, d)| {
            json!({
                "day": day, "shots": d.shots, "photos": d.photos, "videos": d.videos, "raws": d.raws,
                "files": d.photos + d.videos + d.raws, "bytes": d.bytes,
                "saved": d.saved, "gone": d.gone, "inPhotos": d.in_photos, "never": d.never,
                "rawsNoCopy": d.raws_no_copy, "waiting": d.waiting,
            })
        })
        .collect();
    let videos: Vec<&String> = photos.iter().filter(|p| p.video).map(|p| &p.id).collect();
    let body = json!({
        "plan": id, "files": files, "noCopy": no_copy, "rawNoCopy": raw_no_copy, "waiting": waiting,
        "bytes": by_day.values().map(|d| d.bytes).sum::<u64>(), "days": rows, "videos": videos,
    });
    Plan { id, root, photos, files, no_copy, raw_no_copy, waiting, body }
}

/// Is every file still the one that was looked at?
pub fn unchanged(plan: &Plan) -> bool {
    !plan.photos.is_empty()
        && plan.photos.iter().all(|p| {
            p.file.starts_with(&plan.root)
                && fs::metadata(&p.file).map_or(false, |m| m.len() == p.size && (library::mtime_ms(&m) - p.mtime).abs() < 1.0)
                && p.raw.as_ref().map_or(true, |r| r.starts_with(&plan.root) && fs::metadata(r).map_or(false, |m| m.len() == p.raw_size))
        })
}

use std::collections::BTreeSet;

use serde::Serialize;

use std::io::{self, Read};

use crate::{
    Archive, ArchiveEntry, EntryKind, Error, Result,
    archive::{EntryReader, MAX_ENTRY_SIZE},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PairStatus {
    OnlyLeft,
    OnlyRight,
    Identical,
    Different,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComparePair {
    pub path: String,
    pub left: Option<ArchiveEntry>,
    pub right: Option<ArchiveEntry>,
    pub status: PairStatus,
}

impl ComparePair {
    /// A directory only when no side holds data under this name.
    pub fn kind(&self) -> EntryKind {
        [&self.left, &self.right]
            .into_iter()
            .flatten()
            .map(|entry| entry.kind)
            .find(|&kind| kind != EntryKind::Directory)
            .unwrap_or(EntryKind::Directory)
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ArchiveDiff {
    pub pairs: Vec<ComparePair>,
}

pub fn compare(left: &Archive, right: &Archive) -> ArchiveDiff {
    let mut contents = Contents::new(left, right);
    let paths = left
        .entries()
        .map(|entry| entry.path.as_str())
        .chain(right.entries().map(|entry| entry.path.as_str()))
        .collect::<BTreeSet<_>>();
    let pairs = paths
        .into_iter()
        .map(|path| {
            let left = left.entry(path).cloned();
            let right = right.entry(path).cloned();
            let status = match (&left, &right) {
                (Some(left), Some(right))
                    if left.crc32 == right.crc32
                        && left.uncompressed_size == right.uncompressed_size
                        && contents.same(left, right) =>
                {
                    PairStatus::Identical
                }
                (Some(_), Some(_)) => PairStatus::Different,
                (Some(_), None) => PairStatus::OnlyLeft,
                (None, Some(_)) => PairStatus::OnlyRight,
                (None, None) => unreachable!("path is collected from at least one archive"),
            };
            ComparePair {
                path: path.to_owned(),
                left,
                right,
                status,
            }
        })
        .collect();
    ArchiveDiff { pairs }
}

/// True when two entries, which may have different names, hold the same bytes.
pub fn same_entry(left: &Archive, left_path: &str, right: &Archive, right_path: &str) -> bool {
    match (left.entry(left_path), right.entry(right_path)) {
        (Some(left_entry), Some(right_entry)) => {
            left_entry.crc32 == right_entry.crc32
                && left_entry.uncompressed_size == right_entry.uncompressed_size
                && Contents::new(left, right).same(left_entry, right_entry)
        }
        _ => false,
    }
}

/// Checks entries whose size and CRC match. A ZIP only claims its CRC, and Java
/// runs a class whose CRC is wrong, so equal numbers do not prove equal bytes.
struct Contents<'a> {
    same_source: bool,
    readers: Option<(EntryReader<'a>, EntryReader<'a>)>,
}

impl<'a> Contents<'a> {
    fn new(left: &'a Archive, right: &'a Archive) -> Self {
        Self {
            same_source: left.path() == right.path(),
            readers: EntryReader::new(left)
                .and_then(|left| Ok((left, EntryReader::new(right)?)))
                .ok(),
        }
    }

    fn same(&mut self, left: &ArchiveEntry, right: &ArchiveEntry) -> bool {
        if left.kind == EntryKind::Directory || right.kind == EntryKind::Directory {
            return left.kind == right.kind;
        }
        if self.same_source && left.path == right.path {
            return true;
        }
        // Unreadable is not the same as unchanged.
        self.readers
            .as_mut()
            .is_some_and(|(left_reader, right_reader)| {
                same_bytes(left_reader, &left.path, right_reader, &right.path).unwrap_or(false)
            })
    }
}

fn same_bytes(
    left: &mut EntryReader,
    left_path: &str,
    right: &mut EntryReader,
    right_path: &str,
) -> Result<bool> {
    // Two copies of one build are compressed alike; no need to unpack them.
    if let (Some((left_method, left)), Some((right_method, right))) =
        (left.open_raw(left_path)?, right.open_raw(right_path)?)
        && left_method == right_method
        && same_stream(left, right)?
    {
        return Ok(true);
    }
    same_stream(left.open(left_path)?, right.open(right_path)?)
}

fn same_stream(mut left: impl Read, mut right: impl Read) -> Result<bool> {
    let mut left_buffer = vec![0; 64 * 1024];
    let mut right_buffer = vec![0; 64 * 1024];
    let mut total = 0;
    loop {
        let left_count = fill(&mut left, &mut left_buffer)?;
        let right_count = fill(&mut right, &mut right_buffer)?;
        if left_buffer[..left_count] != right_buffer[..right_count] {
            return Ok(false);
        }
        if left_count == 0 {
            return Ok(true);
        }
        total += left_count as u64;
        if total > MAX_ENTRY_SIZE {
            return Err(Error::EntryTooLarge(String::new()));
        }
    }
}

fn fill(reader: &mut impl Read, buffer: &mut [u8]) -> io::Result<usize> {
    let mut filled = 0;
    while filled < buffer.len() {
        match reader.read(&mut buffer[filled..])? {
            0 => break,
            count => filled += count,
        }
    }
    Ok(filled)
}

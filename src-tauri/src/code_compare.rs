//! Tells an entry whose code changed from one that was only built again.

use std::sync::Mutex;

use lcdiff_core::{
    Archive, ArchiveSourceKind, ComparePair, EntryKind, NestedArchiveCache, PairStatus, compare,
    is_build_metadata,
};

use crate::sidecar_process::SidecarClient;

/// Archives inside archives are followed this deep; a small file can hold far more.
pub(crate) const MAX_NESTING: usize = 8;

/// An archive stored inside another one. The cache owns the extracted copy, so
/// it has to live as long as the archive is read.
pub(crate) struct InnerArchive {
    pub(crate) archive: Archive,
    _extracted: Option<NestedArchiveCache>,
}

pub(crate) fn open_inner(parent: &Archive, path: &str) -> Result<InnerArchive, String> {
    // A folder already holds the archive as a file; no need to copy it.
    if parent.metadata().source_kind == ArchiveSourceKind::Directory
        && let Some(source_path) = parent.source_path(path)
    {
        let archive = Archive::open_validated(parent.path().join(source_path))
            .map_err(|error| error.to_string())?;
        // Opened as a single file it would hold itself, without end.
        if archive.metadata().source_kind == ArchiveSourceKind::File {
            return Err(format!("not a valid zip/jar: {path}"));
        }
        return Ok(InnerArchive {
            archive,
            _extracted: None,
        });
    }
    let mut cache = NestedArchiveCache::new().map_err(|error| error.to_string())?;
    let archive = cache
        .resolve_archive(parent, path)
        .map_err(|error| error.to_string())?;
    Ok(InnerArchive {
        archive,
        _extracted: Some(cache),
    })
}

/// True when both class files hold the same code, debug data aside.
pub(crate) fn same_code(
    left: &Archive,
    right: &Archive,
    path: &str,
    sidecar: &Mutex<SidecarClient>,
) -> Result<bool, String> {
    let hash = |archive: &Archive| {
        let source_path = archive
            .source_path(path)
            .ok_or("entry source path is not indexed")?;
        sidecar
            .lock()
            .map_err(|_| "sidecar lock is poisoned".to_owned())?
            .code_hash(archive.path().display().to_string(), source_path.to_owned())
    };
    Ok(hash(left)? == hash(right)?)
}

/// True when a differing pair holds the same code on both sides: a class that
/// differs only in debug data, or an archive that differs only in such classes
/// and build metadata. Anything that cannot be read counts as changed.
pub(crate) fn is_rebuilt(
    left: &Archive,
    right: &Archive,
    pair: &ComparePair,
    sidecar: &Mutex<SidecarClient>,
    cancelled: &dyn Fn() -> bool,
) -> bool {
    is_rebuilt_at(left, right, pair, sidecar, cancelled, 0)
}

fn is_rebuilt_at(
    left: &Archive,
    right: &Archive,
    pair: &ComparePair,
    sidecar: &Mutex<SidecarClient>,
    cancelled: &dyn Fn() -> bool,
    depth: usize,
) -> bool {
    if cancelled() || pair.status != PairStatus::Different || depth > MAX_NESTING {
        return false;
    }
    match pair.kind() {
        EntryKind::Class => same_code(left, right, &pair.path, sidecar).unwrap_or(false),
        EntryKind::Archive => {
            let (Ok(left), Ok(right)) =
                (open_inner(left, &pair.path), open_inner(right, &pair.path))
            else {
                return false;
            };
            let (left, right) = (&left.archive, &right.archive);
            compare(left, right).pairs.iter().all(|pair| {
                pair.status == PairStatus::Identical
                    || pair.kind() == EntryKind::Directory
                    || is_build_metadata(&pair.path)
                    || is_rebuilt_at(left, right, pair, sidecar, cancelled, depth + 1)
            })
        }
        _ => false,
    }
}

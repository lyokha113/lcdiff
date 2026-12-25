//! On-demand extraction of nested archives to temp files.

pub const ARCHIVE_SEPARATOR: &str = "!/";

/// True when `path` addresses an entry inside a nested archive.
pub fn is_nested(path: &str) -> bool {
    path.contains(ARCHIVE_SEPARATOR)
}

use std::{
    collections::HashMap,
    fs::{self, File},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
};

use tempfile::TempDir;

use crate::{Archive, ArchiveSourceKind, Error, Result};

/// The folder all caches of this process extract into. It goes away with the last
/// cache, or at exit, when the caches are not dropped.
static EXTRACTION_ROOT: Mutex<Weak<TempDir>> = Mutex::new(Weak::new());

fn extraction_root() -> Result<Arc<TempDir>> {
    let mut shared = EXTRACTION_ROOT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(root) = shared.upgrade() {
        return Ok(root);
    }
    let root = Arc::new(
        tempfile::Builder::new()
            .prefix("lcdiff-nested-")
            .tempdir()?,
    );
    *shared = Arc::downgrade(&root);
    Ok(root)
}

/// Delete everything extracted by this process. Call it only when the process
/// ends: open nested archives cannot be read afterwards.
pub fn remove_extracted_archives() {
    let shared = EXTRACTION_ROOT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(root) = shared.upgrade() {
        fs::remove_dir_all(root.path()).ok();
    }
}

/// Extracts nested archives to temp files on demand and caches the opened
/// `Archive` keyed by its archive-chain prefix (e.g. `"lib/inner.jar"` or
/// `"lib/inner.jar!/inner2.jar"`).
pub struct NestedArchiveCache {
    temp_dir: TempDir,
    // Dropped after `temp_dir`, which is inside it.
    _root: Arc<TempDir>,
    archives: HashMap<String, Archive>,
    counter: usize,
}

impl NestedArchiveCache {
    pub fn new() -> Result<Self> {
        let root = extraction_root()?;
        Ok(Self {
            temp_dir: tempfile::tempdir_in(root.path())?,
            _root: root,
            archives: HashMap::new(),
            counter: 0,
        })
    }

    /// Evict all cached `Archive` handles. The extracted temp files remain on
    /// disk until this cache is dropped; only the in-memory index is cleared.
    /// Resetting the counter lets the next extraction reuse the freed temp file
    /// names (safe because no live handle references them once the map is empty).
    pub fn clear(&mut self) {
        self.archives.clear();
        self.counter = 0;
    }

    /// Open the archive addressed by `archive_path` (every `!/`-segment is an
    /// archive, including the last).
    pub fn resolve_archive(&mut self, root: &Archive, archive_path: &str) -> Result<Archive> {
        let mut current = root.clone();
        let mut prefix = String::new();
        for segment in archive_path.split(ARCHIVE_SEPARATOR) {
            prefix = if prefix.is_empty() {
                segment.to_owned()
            } else {
                format!("{prefix}{ARCHIVE_SEPARATOR}{segment}")
            };
            if !self.archives.contains_key(&prefix) {
                let path = self.next_temp_path();
                let archive = extract(&current, segment, &path).inspect_err(|_| {
                    fs::remove_file(&path).ok();
                })?;
                self.archives.insert(prefix.clone(), archive);
            }
            current = self.archives.get(&prefix).expect("just inserted").clone();
        }
        Ok(current)
    }

    /// Resolve a (possibly nested) entry path to its innermost `Archive` plus
    /// the leaf entry path inside that archive. Non-nested paths return a clone
    /// of `root` and the path unchanged.
    pub fn resolve(&mut self, root: &Archive, entry_path: &str) -> Result<(Archive, String)> {
        match entry_path.rsplit_once(ARCHIVE_SEPARATOR) {
            None => Ok((root.clone(), entry_path.to_owned())),
            Some((archive_chain, leaf)) => {
                let archive = self.resolve_archive(root, archive_chain)?;
                Ok((archive, leaf.to_owned()))
            }
        }
    }

    fn next_temp_path(&mut self) -> PathBuf {
        let name = format!("nested-{}.zip", self.counter);
        self.counter += 1;
        self.temp_dir.path().join(name)
    }
}

fn extract(parent: &Archive, entry: &str, path: &Path) -> Result<Archive> {
    parent.copy_entry(entry, &mut File::create(path)?)?;
    let archive = Archive::open_validated(path.to_path_buf())?;
    // Opened as a single file it would hold itself, without end.
    if archive.metadata().source_kind == ArchiveSourceKind::File {
        return Err(Error::InvalidArchive(PathBuf::from(entry)));
    }
    Ok(archive)
}

#[cfg(test)]
mod tests {
    use super::{ARCHIVE_SEPARATOR, is_nested};

    #[test]
    fn detects_nesting() {
        assert!(!is_nested("lib/inner.jar"));
        assert!(is_nested("lib/inner.jar!/com/A.class"));
        assert!(is_nested("a.jar!/b.jar!/B.class"));
        assert_eq!(ARCHIVE_SEPARATOR, "!/");
    }
}

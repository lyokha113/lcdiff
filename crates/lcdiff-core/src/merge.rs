use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Cursor, Read, Seek, Write},
    path::{Path, PathBuf},
};

use serde::Serialize;
use zip::{CompressionMethod, ZIP64_BYTES_THR, ZipArchive, ZipWriter, write::SimpleFileOptions};

use crate::archive::{MAX_ENTRY_SIZE, is_empty_directory, is_folder_furniture};
use crate::detect::detect_entry_kind;
use crate::nested::ARCHIVE_SEPARATOR;
use crate::{
    Archive, ArchiveSourceKind, EntryKind, Error, NestedArchiveCache, Result, is_nested,
    normalize_archive_entry_path,
};

#[derive(Clone, Debug)]
pub enum StagedOp {
    Copy {
        source_archive: PathBuf,
        source_entry_path: String,
        target_entry_path: String,
        source_snapshot: Archive,
    },
    Write {
        target_entry_path: String,
        new_bytes: Vec<u8>,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StagedKind {
    Copy,
    Write,
}

impl StagedOp {
    pub fn target_entry_path(&self) -> &str {
        match self {
            StagedOp::Copy {
                target_entry_path, ..
            } => target_entry_path,
            StagedOp::Write {
                target_entry_path, ..
            } => target_entry_path,
        }
    }

    pub fn kind(&self) -> StagedKind {
        match self {
            StagedOp::Copy { .. } => StagedKind::Copy,
            StagedOp::Write { .. } => StagedKind::Write,
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct CommitOptions {
    pub backup: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub rewritten_path: PathBuf,
    pub backup_path: Option<PathBuf>,
    pub signature_invalidated: bool,
    pub copied_entries: usize,
}

pub fn export_archive_atomic(
    source: impl AsRef<Path>,
    destination: impl AsRef<Path>,
) -> Result<()> {
    let source = source.as_ref();
    let destination = destination.as_ref();
    if paths_refer_to_same_file(source, destination)? {
        return Ok(());
    }
    let temp_path = temp_path_for(destination);
    export_archive_atomic_with_temp_path(source, destination, &temp_path)
}

fn export_archive_atomic_with_temp_path(
    source: &Path,
    destination: &Path,
    temp_path: &Path,
) -> Result<()> {
    let mut output = create_temp(temp_path, destination)?;
    let result = (|| {
        let mut input = File::open(source)?;
        io::copy(&mut input, &mut output)?;
        output.sync_all()?;
        drop(output);
        atomic_replace(temp_path, destination)
    })();
    if result.is_err() {
        fs::remove_file(temp_path).ok();
    }
    result
}

fn paths_refer_to_same_file(source: &Path, destination: &Path) -> Result<bool> {
    let source = fs::canonicalize(source)?;
    let destination = match fs::canonicalize(destination) {
        Ok(destination) => destination,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    if source == destination {
        return Ok(true);
    }
    same_file::is_same_file(source, destination).map_err(Error::from)
}

#[derive(Clone, Debug, Default)]
pub struct MergePlan {
    ops: Vec<StagedOp>,
}

impl MergePlan {
    pub fn new() -> Self {
        Self::default()
    }

    fn replace_or_push(&mut self, target_entry_path: &str, op: StagedOp) {
        if let Some(existing) = self
            .ops
            .iter_mut()
            .find(|existing| existing.target_entry_path() == target_entry_path)
        {
            *existing = op;
        } else {
            self.ops.push(op);
        }
    }

    pub fn stage_copy(
        &mut self,
        source: &Archive,
        source_entry_path: &str,
        target_entry_path: &str,
    ) -> Result<()> {
        let source_entry_path = normalize_archive_entry_path(source_entry_path)?;
        let target_entry_path = normalize_archive_entry_path(target_entry_path)?;
        if !is_nested(&source_entry_path) {
            let source_entry = source
                .entry(&source_entry_path)
                .ok_or_else(|| Error::EntryNotFound(source_entry_path.clone()))?;
            if source_entry.kind == EntryKind::Directory {
                return Err(Error::CannotCopyDirectory(source_entry_path));
            }
        }
        let op = StagedOp::Copy {
            source_archive: source.path().to_path_buf(),
            source_entry_path,
            target_entry_path: target_entry_path.clone(),
            source_snapshot: source.clone(),
        };
        self.replace_or_push(&target_entry_path, op);
        Ok(())
    }

    pub fn stage_write(&mut self, target_entry_path: &str, new_bytes: Vec<u8>) -> Result<()> {
        let target_entry_path = normalize_archive_entry_path(target_entry_path)?;
        let op = StagedOp::Write {
            target_entry_path: target_entry_path.clone(),
            new_bytes,
        };
        self.replace_or_push(&target_entry_path, op);
        Ok(())
    }

    pub fn staged(&self) -> &[StagedOp] {
        &self.ops
    }

    pub fn is_empty(&self) -> bool {
        self.ops.is_empty()
    }

    pub fn unstage(&mut self, target_entry_path: &str) -> Result<bool> {
        let target_entry_path = normalize_archive_entry_path(target_entry_path)?;
        let previous_len = self.ops.len();
        self.ops
            .retain(|op| op.target_entry_path() != target_entry_path);
        Ok(self.ops.len() != previous_len)
    }

    pub fn clear(&mut self) {
        self.ops.clear();
    }

    pub fn commit(&mut self, target: &Archive, options: CommitOptions) -> Result<CommitResult> {
        if self.ops.is_empty() {
            return Err(Error::EmptyMergePlan);
        }
        if target.changed_on_disk()? {
            return Err(Error::ArchiveChanged(target.path().to_path_buf()));
        }
        ensure_target_writable(target.path())?;
        self.ensure_fits_single_file(target)?;
        let signature_invalidated = self.touches_signed_archive(target)?;
        let raw = self.read_replacements()?;
        let copied_entries = raw.len();
        let replacements = flatten_nested_replacements(target, raw)?;
        let source_kind = target.metadata().source_kind;
        let backup_path = options.backup.then(|| {
            if source_kind == ArchiveSourceKind::Directory {
                free_backup_folder(target.path())
            } else {
                backup_path_for(target.path())
            }
        });
        let result = if source_kind == ArchiveSourceKind::Directory {
            rewrite_directory(target, &replacements, backup_path.as_deref())
        } else {
            replace_file(target.path(), backup_path.as_deref(), |output| {
                if source_kind == ArchiveSourceKind::Archive {
                    let source = ZipArchive::new(File::open(target.path())?)?;
                    rewrite_zip(source, output, &replacements)?.sync_all()?;
                } else {
                    // The entry key is irrelevant: the bytes are the whole file.
                    let bytes = replacements.values().next().ok_or(Error::EmptyMergePlan)?;
                    let mut output = output;
                    output.write_all(bytes)?;
                    output.sync_all()?;
                }
                Ok(())
            })
        }
        .map(|()| CommitResult {
            rewritten_path: target.path().to_path_buf(),
            backup_path,
            signature_invalidated,
            copied_entries,
        });
        if result.is_ok() {
            self.clear();
        }
        result
    }

    /// A single file has no entries to add to: the one replacement becomes the
    /// whole file, so it has to be that file and not, say, a class from a JAR.
    fn ensure_fits_single_file(&self, target: &Archive) -> Result<()> {
        if target.metadata().source_kind != ArchiveSourceKind::File {
            return Ok(());
        }
        let fits = match self.ops.as_slice() {
            [StagedOp::Write { .. }] => true,
            [
                StagedOp::Copy {
                    source_snapshot,
                    target_entry_path,
                    ..
                },
            ] => {
                source_snapshot.metadata().source_kind == ArchiveSourceKind::File
                    || target.entry(target_entry_path).is_some()
            }
            _ => false,
        };
        if fits {
            Ok(())
        } else {
            Err(Error::SingleFileTarget(target.path().to_path_buf()))
        }
    }

    /// True when saving breaks the signature of `target` or of a JAR inside it.
    pub fn touches_signed_archive(&self, target: &Archive) -> Result<bool> {
        if target.metadata().signed {
            return Ok(true);
        }
        let mut cache = NestedArchiveCache::new()?;
        for op in &self.ops {
            let path = op.target_entry_path();
            for (index, _) in path.match_indices(ARCHIVE_SEPARATOR) {
                match cache.resolve_archive(target, &path[..index]) {
                    Ok(archive) if archive.metadata().signed => return Ok(true),
                    Ok(_) => {}
                    // The whole inner archive may be staged as a copy as well.
                    Err(Error::EntryNotFound(_)) => break,
                    Err(error) => return Err(error),
                }
            }
        }
        Ok(false)
    }

    fn read_replacements(&self) -> Result<BTreeMap<String, Vec<u8>>> {
        let mut replacements = BTreeMap::new();
        let mut cache = NestedArchiveCache::new()?;
        for op in &self.ops {
            match op {
                StagedOp::Copy {
                    source_archive,
                    source_entry_path,
                    target_entry_path,
                    source_snapshot,
                } => {
                    if source_snapshot.changed_on_disk()? {
                        return Err(Error::ArchiveChanged(source_archive.clone()));
                    }
                    let (archive, leaf) = cache.resolve(source_snapshot, source_entry_path)?;
                    replacements.insert(target_entry_path.clone(), archive.read_entry(&leaf)?);
                }
                StagedOp::Write {
                    target_entry_path,
                    new_bytes,
                } => {
                    replacements.insert(target_entry_path.clone(), new_bytes.clone());
                }
            }
        }
        Ok(replacements)
    }
}

fn ensure_target_writable(target_path: &Path) -> Result<()> {
    let metadata = fs::metadata(target_path)?;
    // Windows marks customised folders read-only; it says nothing about files in them.
    if (cfg!(unix) || metadata.is_file()) && metadata.permissions().readonly() {
        return Err(Error::Io(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("target is read-only: {}", target_path.display()),
        )));
    }
    if metadata.is_file() {
        OpenOptions::new().write(true).open(target_path)?;
    }
    Ok(())
}

/// Write a new version beside `target_path` and swap it in, so an interrupted
/// save leaves the old file. A link keeps pointing at the file it names.
fn replace_file(
    target_path: &Path,
    backup_path: Option<&Path>,
    write: impl FnOnce(File) -> Result<()>,
) -> Result<()> {
    let real_path = if fs::symlink_metadata(target_path)?.file_type().is_symlink() {
        fs::canonicalize(target_path)?
    } else {
        target_path.to_path_buf()
    };
    let temp_path = temp_path_for(&real_path);
    let output = create_temp(&temp_path, &real_path)?;
    write(output)
        .and_then(|()| {
            if let Some(backup_path) = backup_path {
                fs::copy(target_path, backup_path)?;
            }
            atomic_replace(&temp_path, &real_path)
        })
        .inspect_err(|_| {
            fs::remove_file(&temp_path).ok();
        })
}

/// The new file replaces `target_path`, so it starts with the same permissions.
fn create_temp(temp_path: &Path, target_path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(temp_path)?;
    if let Ok(metadata) = fs::metadata(target_path)
        && let Err(error) = file.set_permissions(metadata.permissions())
    {
        fs::remove_file(temp_path).ok();
        return Err(error.into());
    }
    Ok(file)
}

fn rewrite_directory(
    target: &Archive,
    replacements: &BTreeMap<String, Vec<u8>>,
    backup_path: Option<&Path>,
) -> Result<()> {
    let root = target.path();
    // Refuse the whole save before the first write, not halfway through it.
    let outputs = replacements
        .iter()
        .map(|(entry_path, bytes)| Ok((folder_output(target, entry_path)?, bytes)))
        .collect::<Result<Vec<_>>>()?;
    ensure_distinct_on_disk(root, replacements.keys())?;
    if let Some(backup_path) = backup_path {
        copy_dir_all(root, backup_path)?;
    }
    let mut temps = Vec::new();
    let written = (|| {
        for (output_path, bytes) in &outputs {
            if let Some(parent) = output_path.parent() {
                fs::create_dir_all(parent)?;
            }
            let temp_path = temp_path_for(output_path);
            let mut file = create_temp(&temp_path, output_path)?;
            temps.push((temp_path, output_path));
            file.write_all(bytes)?;
            file.sync_all()?;
        }
        for (temp_path, output_path) in &temps {
            atomic_replace(temp_path, output_path)?;
        }
        sync_parent(root)
    })();
    if written.is_err() {
        for (temp_path, _) in &temps {
            fs::remove_file(temp_path).ok();
        }
    }
    written
}

/// Where a folder target stores `entry_path`, when writing there replaces only
/// the entry the user chose.
fn folder_output(target: &Archive, entry_path: &str) -> Result<PathBuf> {
    let normalized = normalize_archive_entry_path(entry_path)?;
    let mut output_path = target.path().to_path_buf();
    for part in normalized.split('/') {
        output_path.push(part);
        if fs::symlink_metadata(&output_path).is_ok_and(|metadata| metadata.is_symlink()) {
            return Err(Error::SymlinkInTarget(output_path));
        }
    }
    if output_path.is_dir() {
        return Err(Error::CannotCopyDirectory(normalized));
    }
    // The index holds exact names, so a file it does not know was found under
    // another spelling (`A.class` for `a.class`).
    if output_path.exists()
        && target.entry(&normalized).is_none()
        && !output_path.file_name().is_some_and(is_folder_furniture)
    {
        return Err(Error::NameCollision(normalized));
    }
    Ok(output_path)
}

/// Two staged names that differ only by case are one file on most Macs and PCs.
fn ensure_distinct_on_disk<'a>(root: &Path, paths: impl Iterator<Item = &'a String>) -> Result<()> {
    let mut seen = HashSet::new();
    let Some(clash) = paths
        .into_iter()
        .find(|path| !seen.insert(path.to_lowercase()))
    else {
        return Ok(());
    };
    let probe = tempfile::Builder::new()
        .prefix(".lcdiff-case-")
        .tempfile_in(root)?;
    let upper = probe
        .path()
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_uppercase();
    if root.join(upper).exists() {
        return Err(Error::NameCollision(clash.clone()));
    }
    Ok(())
}

fn copy_dir_all(source: &Path, destination: &Path) -> Result<()> {
    fs::create_dir_all(destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let destination_path = destination.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_all(&entry.path(), &destination_path)?;
        } else if file_type.is_file() {
            fs::copy(entry.path(), destination_path)?;
        }
    }
    Ok(())
}

/// Read a single entry's bytes from an in-memory zip.
pub fn read_zip_entry_from_bytes(zip_bytes: &[u8], name: &str) -> Result<Vec<u8>> {
    let name = normalize_archive_entry_path(name)?;
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes))?;
    let entry = archive
        .by_name(&name)
        .map_err(|_| Error::EntryNotFound(name.clone()))?;
    let mut out = Vec::new();
    if entry.take(MAX_ENTRY_SIZE + 1).read_to_end(&mut out)? as u64 > MAX_ENTRY_SIZE {
        return Err(Error::EntryTooLarge(name));
    }
    Ok(out)
}

/// Rewrite an in-memory zip, substituting any entry present in `replacements`
/// (keyed by normalized entry path). Entries only present in `replacements`
/// are appended.
pub fn rewrite_zip_bytes(
    zip_bytes: &[u8],
    replacements: &BTreeMap<String, Vec<u8>>,
) -> Result<Vec<u8>> {
    let source = ZipArchive::new(Cursor::new(zip_bytes))?;
    let output = rewrite_zip(source, Cursor::new(Vec::new()), replacements)?;
    Ok(output.into_inner())
}

/// Copy `source` to `output` with `replacements` in place. Entries that stay are
/// copied as stored, so their metadata and compressed bytes do not change.
fn rewrite_zip<R: Read + Seek, W: Write + Seek>(
    mut source: ZipArchive<R>,
    mut output: W,
    replacements: &BTreeMap<String, Vec<u8>>,
) -> Result<W> {
    // An executable JAR has a shell script in front of the first entry.
    let mut prefix = None::<u64>;
    for index in 0..source.len() {
        let start = source.by_index_raw(index)?.header_start();
        prefix = Some(prefix.map_or(start, |current| current.min(start)));
    }
    let comment = source.comment().to_vec();
    if let Some(prefix) = prefix.filter(|&prefix| prefix > 0) {
        let mut input = source.into_inner();
        input.rewind()?;
        io::copy(&mut input.by_ref().take(prefix), &mut output)?;
        source = ZipArchive::new(input)?;
    }
    let mut writer = ZipWriter::new(output);
    writer.set_raw_comment(comment.into_boxed_slice());
    let mut pending = replacements.clone();
    for index in 0..source.len() {
        let entry = source.by_index_raw(index)?;
        let name = entry.name().to_owned();
        let options = entry.options();
        if is_empty_directory(&entry) {
            writer.add_directory(name, options)?;
        } else if let Some(bytes) = pending.remove(&normalize_archive_entry_path(&name)?) {
            let method = match entry.compression() {
                CompressionMethod::Stored => CompressionMethod::Stored,
                _ => CompressionMethod::Deflated,
            };
            let options = options
                .compression_method(method)
                .large_file(bytes.len() as u64 >= ZIP64_BYTES_THR);
            writer.start_file(name, options)?;
            writer.write_all(&bytes)?;
        } else if entry.is_symlink() {
            drop(entry);
            let mut link = String::new();
            source.by_index(index)?.read_to_string(&mut link)?;
            writer.add_symlink(name, link, options)?;
        } else {
            writer.raw_copy_file(entry)?;
        }
    }
    for (path, bytes) in pending {
        // Java reads JARs inside an executable JAR in place, which needs them stored.
        let method = if detect_entry_kind(&path, false) == EntryKind::Archive {
            CompressionMethod::Stored
        } else {
            CompressionMethod::Deflated
        };
        writer.start_file(
            path,
            SimpleFileOptions::default()
                .large_file(bytes.len() as u64 >= ZIP64_BYTES_THR)
                .compression_method(method),
        )?;
        writer.write_all(&bytes)?;
    }
    Ok(writer.finish()?)
}

/// Apply replacements (keys relative to `archive_bytes`, possibly nested via
/// `!/`) to an in-memory archive, recursively repacking inner archives.
fn apply_nested_replacements(
    archive_bytes: &[u8],
    replacements: &BTreeMap<String, Vec<u8>>,
) -> Result<Vec<u8>> {
    let mut direct: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut nested: BTreeMap<String, BTreeMap<String, Vec<u8>>> = BTreeMap::new();
    for (key, bytes) in replacements {
        match key.split_once(ARCHIVE_SEPARATOR) {
            Some((head, rest)) => {
                nested
                    .entry(head.to_owned())
                    .or_default()
                    .insert(rest.to_owned(), bytes.clone());
            }
            None => {
                direct.insert(key.clone(), bytes.clone());
            }
        }
    }
    for (child_entry, child_repls) in nested {
        // A copy of the whole inner archive may be staged next to edits inside it.
        let original = match direct.remove(&child_entry) {
            Some(staged) => staged,
            None => read_zip_entry_from_bytes(archive_bytes, &child_entry)?,
        };
        let rewritten = apply_nested_replacements(&original, &child_repls)?;
        direct.insert(child_entry, rewritten);
    }
    rewrite_zip_bytes(archive_bytes, &direct)
}

/// Collapse nested replacements into top-level-only replacements by reading the
/// affected top-level archive entries from `target` and repacking them.
fn flatten_nested_replacements(
    target: &Archive,
    replacements: BTreeMap<String, Vec<u8>>,
) -> Result<BTreeMap<String, Vec<u8>>> {
    let mut direct: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut nested: BTreeMap<String, BTreeMap<String, Vec<u8>>> = BTreeMap::new();
    for (key, bytes) in replacements {
        match key.split_once(ARCHIVE_SEPARATOR) {
            Some((head, rest)) => {
                nested
                    .entry(head.to_owned())
                    .or_default()
                    .insert(rest.to_owned(), bytes);
            }
            None => {
                direct.insert(key, bytes);
            }
        }
    }
    for (archive_entry, child_repls) in nested {
        let original = match direct.remove(&archive_entry) {
            Some(staged) => staged,
            None => target.read_entry(&archive_entry)?,
        };
        let rewritten = apply_nested_replacements(&original, &child_repls)?;
        direct.insert(archive_entry, rewritten);
    }
    Ok(direct)
}

fn atomic_replace(temp_path: &Path, target_path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        fs::rename(temp_path, target_path)?;
        sync_parent(target_path)?;
        Ok(())
    }
    #[cfg(windows)]
    {
        atomic_replace_windows(temp_path, target_path)
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        let _ = (temp_path, target_path);
        Err(Error::Io(io::Error::new(
            io::ErrorKind::Unsupported,
            "atomic replacement is not implemented for this platform",
        )))
    }
}

#[cfg(windows)]
fn atomic_replace_windows(temp_path: &Path, target_path: &Path) -> Result<()> {
    use std::{ffi::OsStr, os::windows::ffi::OsStrExt};
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };

    fn wide(path: &OsStr) -> Vec<u16> {
        path.encode_wide().chain(std::iter::once(0)).collect()
    }

    let from = wide(temp_path.as_os_str());
    let to = wide(target_path.as_os_str());
    let replaced = unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if replaced == 0 {
        return Err(Error::Io(io::Error::last_os_error()));
    }
    Ok(())
}

/// Windows cannot open a folder as a file; its renames are written through.
fn sync_parent(path: &Path) -> Result<()> {
    if cfg!(unix)
        && let Some(parent) = path.parent()
    {
        File::open(parent)?.sync_all()?;
    }
    Ok(())
}

fn temp_path_for(path: &Path) -> PathBuf {
    let mut candidate = path.as_os_str().to_owned();
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    candidate.push(format!(".lcdiff-{}-{nonce}.tmp", std::process::id()));
    PathBuf::from(candidate)
}

fn backup_path_for(path: &Path) -> PathBuf {
    // Collecting drops a trailing slash, which would put the backup inside a folder.
    let mut backup = path.components().collect::<PathBuf>().into_os_string();
    backup.push(".bak");
    PathBuf::from(backup)
}

/// A folder named `<folder>.bak` may not be ours to delete, so take a free name.
fn free_backup_folder(path: &Path) -> PathBuf {
    let first = backup_path_for(path);
    let mut candidate = first.clone();
    let mut number = 2;
    while fs::symlink_metadata(&candidate).is_ok() {
        let mut name = first.clone().into_os_string();
        name.push(format!("-{number}"));
        candidate = PathBuf::from(name);
        number += 1;
    }
    candidate
}

#[cfg(test)]
mod stage_write_tests {
    use super::*;
    use crate::Archive;

    fn write_zip(
        dir: &std::path::Path,
        name: &str,
        entries: &[(&str, &[u8])],
    ) -> std::path::PathBuf {
        let path = dir.join(name);
        let file = std::fs::File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        for (entry, bytes) in entries {
            zip.start_file(*entry, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();
        path
    }

    #[test]
    fn export_temp_collision_keeps_the_existing_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.jar");
        let destination = dir.path().join("destination.jar");
        let collision = dir.path().join("collision.tmp");
        std::fs::write(&source, b"source").unwrap();
        std::fs::write(&collision, b"another export").unwrap();

        export_archive_atomic_with_temp_path(&source, &destination, &collision).unwrap_err();

        assert_eq!(std::fs::read(&collision).unwrap(), b"another export");
        assert!(!destination.exists());
    }

    #[test]
    fn stage_write_replaces_entry_bytes_on_commit() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_zip(dir.path(), "t.jar", &[("config.xml", b"<old/>")]);
        let target = Archive::open(path.to_str().unwrap()).unwrap();

        let mut plan = MergePlan::new();
        plan.stage_write("config.xml", b"<new/>".to_vec()).unwrap();
        let result = plan.commit(&target, CommitOptions::default()).unwrap();
        assert_eq!(result.copied_entries, 1);

        let reopened = Archive::open(path.to_str().unwrap()).unwrap();
        assert_eq!(reopened.read_entry("config.xml").unwrap(), b"<new/>");
    }

    #[test]
    fn mixed_copy_and_write_commit() {
        let dir = tempfile::tempdir().unwrap();
        let src = write_zip(dir.path(), "src.jar", &[("Main.class", b"CLASSBYTES")]);
        let tgt = write_zip(
            dir.path(),
            "tgt.jar",
            &[("Main.class", b"OLD"), ("a.txt", b"x")],
        );
        let source = Archive::open(src.to_str().unwrap()).unwrap();
        let target = Archive::open(tgt.to_str().unwrap()).unwrap();

        let mut plan = MergePlan::new();
        plan.stage_copy(&source, "Main.class", "Main.class")
            .unwrap();
        plan.stage_write("a.txt", b"y".to_vec()).unwrap();
        assert_eq!(plan.staged().len(), 2);
        plan.commit(&target, CommitOptions::default()).unwrap();

        let reopened = Archive::open(tgt.to_str().unwrap()).unwrap();
        assert_eq!(reopened.read_entry("Main.class").unwrap(), b"CLASSBYTES");
        assert_eq!(reopened.read_entry("a.txt").unwrap(), b"y");
    }

    #[test]
    fn unstage_removes_a_write_and_kind_is_reported() {
        let mut plan = MergePlan::new();
        plan.stage_write("a.txt", b"y".to_vec()).unwrap();
        assert_eq!(plan.staged()[0].kind(), StagedKind::Write);
        assert_eq!(plan.staged()[0].target_entry_path(), "a.txt");
        assert!(plan.unstage("a.txt").unwrap());
        assert!(plan.staged().is_empty());
    }

    #[test]
    fn commit_writes_file_source_in_place_with_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes.txt");
        std::fs::write(&path, b"old\n").unwrap();

        let target = Archive::open(path.to_string_lossy()).unwrap();
        let mut plan = MergePlan::new();
        plan.stage_write("notes.txt", b"new\n".to_vec()).unwrap();
        let result = plan
            .commit(&target, CommitOptions { backup: true })
            .unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"new\n");
        assert!(result.backup_path.is_some());
        assert_eq!(
            std::fs::read(result.backup_path.unwrap()).unwrap(),
            b"old\n"
        );
        assert_eq!(result.copied_entries, 1);
        assert!(!result.signature_invalidated);
    }

    #[test]
    fn commit_file_source_without_backup_writes_no_bak() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes.txt");
        std::fs::write(&path, b"old\n").unwrap();

        let target = Archive::open(path.to_string_lossy()).unwrap();
        let mut plan = MergePlan::new();
        plan.stage_write("notes.txt", b"new\n".to_vec()).unwrap();
        let result = plan
            .commit(&target, CommitOptions { backup: false })
            .unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"new\n");
        assert!(result.backup_path.is_none());
    }

    #[test]
    fn restaging_same_target_replaces_regardless_of_kind() {
        let dir = tempfile::tempdir().unwrap();
        let src = write_zip(dir.path(), "src.jar", &[("a.txt", b"FROM_SOURCE")]);
        let source = Archive::open(src.to_str().unwrap()).unwrap();

        let mut plan = MergePlan::new();
        plan.stage_write("a.txt", b"edited".to_vec()).unwrap();
        plan.stage_copy(&source, "a.txt", "a.txt").unwrap();
        assert_eq!(plan.staged().len(), 1);
        assert_eq!(plan.staged()[0].kind(), StagedKind::Copy);

        // re-stage the other way: copy then write -> Write wins
        plan.stage_write("a.txt", b"edited2".to_vec()).unwrap();
        assert_eq!(plan.staged().len(), 1);
        assert_eq!(plan.staged()[0].kind(), StagedKind::Write);
    }
}

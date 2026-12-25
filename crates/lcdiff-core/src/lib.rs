mod archive;
mod class_search;
mod detect;
mod diff;
pub mod edit;
mod error;
mod merge;
mod nested;
mod path;
mod rebuild;
mod sidecar_protocol;
mod temp_archive;

pub use archive::{Archive, ArchiveEntry, ArchiveMetadata, ArchiveSourceKind};
pub use class_search::{ConstantPoolMatch, search_constant_pool};
pub use detect::EntryKind;
pub use diff::{ArchiveDiff, ComparePair, PairStatus, compare, same_entry};
pub use error::{Error, Result};
pub use merge::{
    CommitOptions, CommitResult, MergePlan, StagedKind, StagedOp, export_archive_atomic,
    read_zip_entry_from_bytes, rewrite_zip_bytes,
};
pub use nested::{ARCHIVE_SEPARATOR, NestedArchiveCache, is_nested, remove_extracted_archives};
pub use path::{normalize_archive_entry_path, validate_path};
pub use rebuild::{RenamedArchives, is_build_metadata, outer_class, pair_renamed_archives};
pub use sidecar_protocol::{
    DEFAULT_DECOMPILE_ENGINE, DecompileEngine, DecompileOptions, SidecarAction, SidecarRequest,
    SidecarResponse, read_frame, write_frame,
};
pub use temp_archive::create_empty_archive;

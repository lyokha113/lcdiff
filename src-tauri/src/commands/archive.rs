use std::sync::{Arc, atomic::Ordering};

use lcdiff_core::{Archive, ArchiveDiff, ComparePair, PairStatus, compare};
use tauri::State;

use crate::{
    Side,
    archive_access::{
        open_archive_from_path, open_compare_archives_from_paths, open_view_archive_from_path,
        resolve_optional_side_nested_archive, resolve_view_nested_archive,
    },
    code_compare::is_rebuilt,
    state::{
        ArchiveSummary, CompareSourcesResult, SharedState, ViewSourceSummary,
        install_prepared_compare_archives, prepare_compare_archives, side_snapshot,
    },
};

#[tauri::command]
pub(crate) async fn open_archive(
    path: String,
    side: Side,
    state: State<'_, SharedState>,
) -> Result<ArchiveSummary, String> {
    let tickets = {
        let mut state = state
            .lock()
            .map_err(|_| "state lock is poisoned".to_owned())?;
        // Fast-path: avoid the blocking open if staging is already in progress;
        // install_archive re-checks after the lock is re-acquired (TOCTOU guard).
        if state.any_pending() {
            return Err("save staged copies before changing an archive".to_owned());
        }
        state.begin_open(&[side])
    };
    let archive = open_archive_from_path(path).await?;
    let mut state = state
        .lock()
        .map_err(|_| "state lock is poisoned".to_owned())?;
    state.ensure_latest_open(&[side], tickets)?;
    state.install_archive(archive, side)
}

#[tauri::command]
pub(crate) async fn open_compare_sources(
    left_path: String,
    right_path: String,
    state: State<'_, SharedState>,
) -> Result<CompareSourcesResult, String> {
    let tickets = state
        .lock()
        .map_err(|_| "state lock is poisoned".to_owned())?
        .begin_open(&[Side::Left, Side::Right]);
    let (left, right, diff) = open_compare_archives_from_paths(left_path, right_path).await?;
    let prepared = prepare_compare_archives(left, right)?;
    let (left, right, displaced) =
        install_prepared_compare_archives(state.inner(), prepared, tickets)?;
    drop(displaced);
    Ok(CompareSourcesResult { left, right, diff })
}

#[tauri::command]
pub(crate) async fn compute_diff(state: State<'_, SharedState>) -> Result<ArchiveDiff, String> {
    let (left, right) = {
        let mut state = state
            .lock()
            .map_err(|_| "state lock is poisoned".to_owned())?;
        // The tree has to describe the files as they are now: View can save either
        // side while Compare holds an older handle on it.
        state.refresh_side_if_rewritten(Side::Left)?;
        state.refresh_side_if_rewritten(Side::Right)?;
        (
            state.left.clone().ok_or("left archive is not loaded")?,
            state.right.clone().ok_or("right archive is not loaded")?,
        )
    };
    tauri::async_runtime::spawn_blocking(move || Ok(compare(&left, &right)))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn compute_nested_diff(
    nested_path: String,
    state: State<'_, SharedState>,
) -> Result<ArchiveDiff, String> {
    let (left, right) = {
        let state = state
            .lock()
            .map_err(|_| "state lock is poisoned".to_owned())?;
        (
            side_snapshot(&state, Side::Left),
            side_snapshot(&state, Side::Right),
        )
    };
    let left = resolve_optional_side_nested_archive(left, nested_path.clone()).await?;
    let right = resolve_optional_side_nested_archive(right, nested_path).await?;
    tauri::async_runtime::spawn_blocking(move || compute_nested_diff_from_archives(left, right))
        .await
        .map_err(|error| error.to_string())?
}

/// Paths that differ in bytes but not in code. Slow on a big archive, so the
/// tree appears first and asks for these afterwards; a new root request cancels
/// the ones before it.
#[tauri::command]
pub(crate) async fn find_rebuilt_entries(
    nested_path: Option<String>,
    state: State<'_, SharedState>,
) -> Result<Vec<String>, String> {
    let (left, right, sidecar, generation, generation_id) = {
        let state = state
            .lock()
            .map_err(|_| "state lock is poisoned".to_owned())?;
        let generation = Arc::clone(&state.rebuild_generation);
        if nested_path.is_none() {
            generation.fetch_add(1, Ordering::SeqCst);
        }
        let generation_id = generation.load(Ordering::SeqCst);
        (
            side_snapshot(&state, Side::Left),
            side_snapshot(&state, Side::Right),
            Arc::clone(&state.prefetch_sidecar),
            generation,
            generation_id,
        )
    };
    let (left, right) = match nested_path {
        Some(path) => (
            resolve_optional_side_nested_archive(left, path.clone()).await?,
            resolve_optional_side_nested_archive(right, path).await?,
        ),
        None => (
            left.map(|source| source.archive),
            right.map(|source| source.archive),
        ),
    };
    let (Some(left), Some(right)) = (left, right) else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        let cancelled = || generation.load(Ordering::SeqCst) != generation_id;
        let rebuilt = compare(&left, &right)
            .pairs
            .into_iter()
            .filter(|pair| is_rebuilt(&left, &right, pair, &sidecar, &cancelled))
            .map(|pair| pair.path)
            .collect();
        if cancelled() {
            return Err("comparison was replaced".to_owned());
        }
        Ok(rebuilt)
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(crate) fn compute_nested_diff_from_archives(
    left: Option<Archive>,
    right: Option<Archive>,
) -> Result<ArchiveDiff, String> {
    match (left, right) {
        (None, None) => Err("nested archive is not present on either side".to_owned()),
        (Some(left), Some(right)) => Ok(compare(&left, &right)),
        (Some(only), None) => Ok(one_sided_diff(&only, Side::Left)),
        (None, Some(only)) => Ok(one_sided_diff(&only, Side::Right)),
    }
}

#[tauri::command]
pub(crate) async fn open_view_source(
    path: String,
    state: State<'_, SharedState>,
) -> Result<ViewSourceSummary, String> {
    let archive = open_view_archive_from_path(path).await?;
    state
        .lock()
        .map_err(|_| "state lock is poisoned".to_owned())?
        .insert_view_source(archive)
}

#[tauri::command]
pub(crate) fn list_view_sources(
    state: State<'_, SharedState>,
) -> Result<Vec<ViewSourceSummary>, String> {
    let state = state
        .lock()
        .map_err(|_| "state lock is poisoned".to_owned())?;
    Ok(state.list_view_sources())
}

pub(crate) fn one_sided_diff(archive: &Archive, side: Side) -> ArchiveDiff {
    let pairs = archive
        .entries()
        .map(|entry| {
            let entry = entry.clone();
            match side {
                Side::Left => ComparePair {
                    path: entry.path.clone(),
                    left: Some(entry),
                    right: None,
                    status: PairStatus::OnlyLeft,
                },
                Side::Right => ComparePair {
                    path: entry.path.clone(),
                    left: None,
                    right: Some(entry),
                    status: PairStatus::OnlyRight,
                },
            }
        })
        .collect();
    ArchiveDiff { pairs }
}

#[tauri::command]
pub(crate) async fn compute_view_nested_entries(
    source_id: String,
    nested_path: String,
    state: State<'_, SharedState>,
) -> Result<ArchiveDiff, String> {
    let source = {
        let mut state = state
            .lock()
            .map_err(|_| "state lock is poisoned".to_owned())?;
        state.view_source_snapshot(&source_id)?
    };
    tauri::async_runtime::spawn_blocking(move || {
        let archive = resolve_view_nested_archive(&source, &nested_path)?;
        Ok(one_sided_diff(&archive, Side::Left))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn close_view_source(
    source_id: String,
    state: State<'_, SharedState>,
) -> Result<(), String> {
    state
        .lock()
        .map_err(|_| "state lock is poisoned".to_owned())?
        .close_view_source(&source_id)
}

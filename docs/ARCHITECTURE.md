# Architecture

## LCDiff Application Shape

```text
src/app/App.tsx composition root
  -> feature state/controllers and presentational components
    -> src/ipc typed command/event/platform adapters
      -> stable Tauri command and event contracts
        -> src-tauri command modules
          -> stored state + lcdiff-core
            -> lazy ZIP/JAR reads and atomic rewrite
          -> sidecar_process
            -> length-prefixed JSON Java 17 sidecar

native menu / single instance / OS open
  -> src-tauri/menu.rs
    -> src-tauri/events.rs
      -> src/ipc/events.ts
        -> shell/source feature state
```

`lcdiff-core` remains the Tauri-free domain crate. It owns archive metadata,
normalized entries, byte-exact diff, class constant-pool search, nested extraction,
staged original bytes, and atomic save/backup semantics. The desktop host and
frontend are adapters. Decompiled Java is a view only and never enters merge
writes.

## Final File Ownership

### Tauri adapter

```text
src-tauri/src/
  main.rs                 binary entrypoint; calls lcdiff_desktop::run()
  cli.rs                  terminal commands (`diff`, `--help`, `--version`) and the diff report
  code_compare.rs         rebuilt-or-changed verdict for class and archive pairs
  lib.rs                  terminal command dispatch, plugins, setup, handler registration and run loop
  state.rs                AppState storage and lifecycle invariants
  events.rs               four stable event names, payloads and emit helpers
  menu.rs                 menu, accelerators, single instance and OS-open handoff
  archive_access.rs       validated/canonical opens and nested-entry resolution
  commands/
    app.rs                path validation, platform hints, pending paths, fonts
    archive.rs            archive/diff/nested/View-source lifecycle and atomic pair opens
    preview.rs            entry reads, UTF-8 text-file reads, decompile, bytecode and engine selection
    merge.rs              stage, unstage, commit and signed-save boundary
    temp_merge.rs         thin Tauri adapters for temporary-target lifecycle commands
    search.rs             T2/T3 search, cancellation and sibling prefetch
  sidecar_process.rs      Java process, protocol, cache, timeout and retry
  system_fonts.rs         blocking native font enumeration
```

`lib.rs` preserves the ordered 39-command handler list and constructs the
existing single `Arc<Mutex<AppState>>`. `state.rs` stores archives, per-source
nested caches, View sources, merge plans, sidecar workers, cancellation
generations, engine selection, and pending open paths. Command modules own
workflow orchestration; `archive_access.rs` provides neutral, reusable
archive-opening and nested-resolution operations; stored state owns lifecycle
invariants.

### Frontend

```text
src/
  app/App.tsx             composition and cross-feature lifecycle wiring
  ipc/
    types.ts              exact Rust wire DTOs and event payloads
    commands.ts           typed wrappers for the 39 stable commands
    events.ts             typed subscriptions and unlisten ownership
    platform.ts           dialog/window/drop/asset adapters
    updater.ts            app/updater/process/opener adapters
  features/
    shell/                mode, navigation, history, onboarding and status
    sources/              source inputs, View state/tabs and file tree
    workspace/            Monaco runtime, models, tab LRU and previews
    free-text/            feature-owned drafts, file-drop loading, readonly results and bounded history
    search/               search controls, projection and result state
    merge/                generation-guarded staging, temporary-target UI flow, and save confirmation
    preferences/          preferences, fonts and updater state/UI
  components/ui/          approved shared shadcn/Radix primitives only
  lib/                    pure React/Monaco/Tauri/feature-free utilities
```

`src/app/App.tsx` is the single composition root, not a second service layer.
Workspace and merge side effects live in `useWorkspaceController`,
`useMergeController`, and `useTempMergeController`; feature components render
typed state and emit intent.
`useWorkspaceController` keeps Compare and View workspace projections separate,
so source tabs, entry tabs, selection, and previews do not leak between those
workspaces. `useFreeTextController` owns Free text drafts, temporary history,
and active-result selection independently, allowing mode changes to preserve
each in-session workspace context.

## Completed Ownership Mapping

| Before standardization | Final owner |
| --- | --- |
| `src/App.tsx` | `src/app/App.tsx` plus workspace and merge controllers |
| UI projections and wire assumptions in `src/lib/types.ts` | exact DTOs in `src/ipc/types.ts`; feature projections remain in `src/lib/types.ts` |
| `src/lib/update-client.ts` | `src/ipc/updater.ts` plus `src/features/preferences/update-client.ts` |
| `src/lib/monaco.ts`, editor lifecycle in the root | `src/features/workspace/monaco-runtime.ts`, `editor-types.ts`, and `useWorkspaceController.ts` |
| components under `src/components/` | matching `src/features/*`; only approved primitives remain in `src/components/ui/` |
| free-text/history/search/preferences/source/tab helpers under generic folders | their matching `src/features/*` owner |
| builder, state, commands, events and menu in `src-tauri/src/main.rs` | `lib.rs`, `state.rs`, `commands/*`, `events.rs`, and `menu.rs` |
| JVM process/cache mixed with desktop orchestration | `src-tauri/src/sidecar_process.rs` |
| temporary target session, filesystem lifecycle, and recovery mixed with general merge handling | `src-tauri/src/state.rs`; `commands/temp_merge.rs` is the thin Tauri adapter and `useTempMergeController.ts` owns frontend intent/state only |

## Dependency Directions

Allowed arrows are:

```text
feature intent -> src/ipc -> stable command/event
command module -> archive_access | state | events | sidecar_process | system_fonts | lcdiff-core
archive_access -> state snapshots | Tauri async runtime | lcdiff-core
menu -> events -> frontend IPC subscriptions
src/app -> feature controllers/components + typed IPC orchestration
feature -> same-feature files + non-component feature contracts
        -> src/lib + src/components/ui + src/ipc
```

The reverse arrows are forbidden:

- only `src/ipc/**` may import `@tauri-apps/*` or access Tauri internals;
- non-literal dynamic imports are forbidden outside `src/ipc/**` production
  files because their dependency target cannot be verified statically;
- `src/lib/**` may not import React, Monaco, Tauri, or a feature;
- a feature may not import a React component owned by another feature;
- a feature may not depend on `src/app/**`, directly or through re-export
  barrels;
- non-primitive components may not live under `src/components`;
- a command submodule may not import another command submodule; shared archive
  access belongs in `archive_access.rs`;
- `state.rs`, `events.rs`, `menu.rs`, `sidecar_process.rs`, and
  `system_fonts.rs` may not depend on command modules;
- Tauri command annotations belong only under `src-tauri/src/commands`;
- `main.rs` is exactly the thin `lcdiff_desktop::run()` entrypoint;
- `lcdiff-core` has no Tauri dependency.

## Wire Contract Authority

`src/ipc/types.ts` is the frontend wire authority and mirrors Rust serialization
exactly. It includes the complete archive fields, exact wire enum sets, required
`ViewSourceSummary.signed`, complete `PlatformHints`, explicit nullable fields,
and omitted optional `SearchHit.line`/`preview`. Feature view models are
deliberate projections after the IPC boundary and are not wire declarations.

The command names, handler order, argument keys, event names, camelCase fields,
enum spelling, null/omission behavior, and error strings are compatibility
contracts. `open_compare_sources(leftPath, rightPath)` opens and installs a
Compare pair as one backend operation; `read_text_file(path)` canonicalizes and
accepts only regular UTF-8 text files for Free text drops. Rust serialization
fixtures and frontend facade tests lock them.

## Executable Architecture Guard

`npm run verify:architecture` runs `scripts/verify-architecture.mjs` against the
tracked source tree. Its independent rules enforce the exact thin entrypoint
and Tauri-free core; backend command/event allowlists, reverse dependencies,
and sibling-command isolation; frontend Tauri/command/event ownership,
including conservative non-literal dynamic-import rejection; pure-lib,
feature-to-app, and graph-aware cross-feature component ownership; and the
workspace/merge controller boundaries. `scripts/verify-architecture.test.mjs`
contains focused mutation and allowance fixtures for each rule.

The guard is phase-independent after standardization: it is the first step of
`npm run verify:all` and each release workflow has an explicit architecture
validation step. Platform release scripts still run the aggregate gate before
packaging where supported.

## Preserved Runtime Contracts

- `NestedArchiveCache` remains scoped per left/right/View source and resets on
  source replacement or successful commit; `!/` lookup stays lazy.
- A two-source Compare drop uses `open_compare_sources` so both sides and their
  initial diff install together; a Free text drop uses `read_text_file` and
  changes only Free text drafts.
- `MergePlan` remains the only write path. Original entry bytes are staged and
  saved atomically with optional backup; signed targets require confirmation.
- A directory source ignores `.DS_Store` in both its entry index and its
  on-disk fingerprint: Finder rewrites that file while a folder is merely
  being browsed, which would otherwise block every commit as "changed since
  it was opened".
- `read_entry` and `read_view_entry` report `EntryPreview.path` as the path the
  caller addressed (`lib/inner.jar!/docs/file.txt`), not the leaf inside the
  resolved archive: the tree, the editor and both staging guards compare on it,
  and a mismatch drops the edit without a message.
- Staging never refuses an edit because of what is on disk. It used to compare a
  SHA-256 `revision` from the preview against the entry bytes and reject a
  mismatch; that turned every desynchronised preview into a dead save button, so
  it is gone. View stays correct by reloading instead of by refusing - see the
  two bullets below - and a command that really fails keeps its message on
  screen in the problem bar rather than flashing through the status line.
- Diff status colour lives on `.status-chip`, which `FileTree` renders only in
  Compare, for files and expandable archives alike. Entry names stay neutral, so
  View never reads as a diff (every View entry is `onlyLeft`). Left is the old
  side: `onlyLeft` is `−` and red, `onlyRight` is `+` and green, as in the diff
  editor.
- `FileTree` flattens the open tree into rows of one fixed height and renders
  only a window of them above 200 rows. The height is `ROW_HEIGHT` in the
  component, passed to CSS as `--tree-row-height`; a row that grows breaks the
  scroll arithmetic.
- `view_source_snapshot` and `commit_view` re-open a View source whose file
  changed on disk, so a save made from Compare (or Finder) does not leave View
  unable to commit. They re-open even while edits are staged: the plan holds
  fully materialised bytes, so refusing only deadlocks the source - every read
  fails and the commit is rejected as "changed since it was opened". The re-open
  is the whole staleness defence: the last writer wins, entry by entry.
- `refresh_side_if_rewritten` does the same for Compare's two `Archive` handles, on
  every path that reads or writes a side: `compute_diff`, `read_entry`,
  `stage_write`, `stage_copy` and `commit_merge`. Without it a View save made the
  Compare target unsaveable - the commit refused with "target archive changed since
  it was opened" and no later action could clear it.
- Entering View mode reloads the workspace from disk (`refreshViewEntryAfterModeSwitch`):
  the tree first (`compute_view_nested_entries`, which re-opens the source on the
  backend), then the entry under the cursor - falling back to the most recently
  focused tab when the projection has no active entry. Entry tabs survive a mode
  switch; their cached previews must not, and a still-staged edit is discarded
  rather than left pointing at bytes nobody can save. The status bar names what
  was reloaded and says when it dropped an unsaved edit.
- Returning to Compare re-inspects the entry it had selected (`compareSelectionRef`,
  tracked live because saving clears the selection). With no entry of its own it
  opens nothing: falling back to the first pair made an idle Compare jump to an
  arbitrary file.
  `selected`/`preview` belong to whichever mode is on screen, so View leaves
  Compare with no entry under the cursor - an empty diff, no merge controls, and
  no way to save. The path is captured on the way out and force-re-read on the way
  back, which also picks up bytes another mode wrote.
- `state.rs` owns the temporary merge session, filesystem creation/apply/save/
  discard operations, and recovery. `commands/temp_merge.rs` only adapts the
  stable Tauri commands; `useTempMergeController` owns frontend intent/state.
  `create_temp_target` begins from an empty archive or copies the selected
  source; each replacement source follows preview/conflict decisions/stage,
  then `apply_temp_merge`. A conflict decision of `skip` leaves the target
  entry's original bytes unchanged. `save_temp_target_as` exports explicitly,
  while `discard_temp_target` removes only the owned temporary workspace.
- `find_rebuilt_entries` runs after a diff is on screen and moves pairs with equal
  code to `differentMetadataOnly`. Equality is the sidecar's `codeHash`: ASM text
  without debug data and stack map frames, plus `-parameters` names and the bytes of
  attributes ASM does not know. Frames are skipped because reading them adds labels
  that depend on constant pool order. A new root comparison cancels the
  running job, and an unreadable entry stays "modified".
- `lcdiff diff` runs before Tauri starts and shares the same verdict. It fails when
  the sidecar is unavailable instead of reporting every class as changed.
- Vineflower receives a class together with its `Name$*.class` entries; given the
  outer class alone it prints `new 1(this)` for an anonymous class.
- An OS-open request is `{ paths, focus }`. Exactly two paths open Compare, anything
  else opens the first path in View. A later request replaces a pending one, so two
  single opens never look like a pair.
- Size and CRC only rule pairs out. Pairs with equal size and CRC are still compared
  byte by byte, because a CRC is easy to forge. One entry is read up to 1 GiB
  whatever size its header claims, and the CLI follows eight levels of archives.
- A save copies untouched entries as stored and keeps the script in front of an
  executable JAR, the archive comment, links, and file permissions. New inner
  archives are stored uncompressed, which Java needs to read them in place.
- A folder save checks every path before the first write. It refuses links and names
  that differ from an existing file only by case. A folder backup takes the first
  free name (`<folder>.bak`, `<folder>.bak-2`, ...); an archive or file backup
  replaces the previous `.bak`.
- A signature counts as broken when the edited archive or a JAR inside it on the
  staged path is signed.
- Each open takes a ticket for its side. When a newer open has started, the older one
  fails with "superseded by a newer open" instead of replacing what is on screen.
- The Quit menu item closes the main window, so the unsaved-changes prompt also
  covers Quit. Quitting from the Dock or by an Apple event ends the process directly.
- Extracted inner archives live in one folder per process, and each sidecar has its
  own temporary folder. Both are removed at exit without taking the state lock.
- Only frames are written to the sidecar's standard output; everything a library
  prints goes to standard error.
- Java 17 resource lookup, framed JSON, the 30-second watchdog, one
  restart/retry, 128 MiB shared response cache, warm start, and separate
  interactive/prefetch/deep-search workers remain unchanged.
- Menu IDs, accelerators, macOS close policy, single-instance arguments,
  `RunEvent::Opened`, and store-before-emit pending path order remain unchanged.
- Monaco models/workers, ten-tab LRU, staged buffers, diff options, installed
  font fallback/remeasure, and read-only editability boundaries remain
  feature-owned. Compare, View, and Free text retain independent in-session
  workspace state across mode changes.
- Persistence keys remain `lcdiff.history`, `lcdiff.freeTextHistory.v1` with a
  20-entry cap, and `lcdiff.onboarding.v1.<mode>`.

Nested archive, sidecar, staged-save, frontend render, and native bundle checks
are part of the local proof ladder in `docs/DEVELOPMENT.md`. Windows atomic
replace, Linux compositor behavior, Developer ID notarization, Authenticode,
and public release/AUR publication remain external gates in
`docs/PLATFORM_VALIDATION.md`.

## Frontend Interaction Zones

The desktop shell is organized around the primary Compare workflow without
moving archive or merge state into presentation components:

```text
command bar
  -> source rail
    -> Files/open-diff navigator
      -> tree or Monaco workspace canvas
        -> persistent status bar

context overlays: search, preferences, pending changes, confirmations
```

`src/app/App.tsx` composes the workflow controllers and feature surfaces.
`MenuBar`, `SourceChips`, `WorkspaceTabs`, `TreeToolbar`, `FileTree`, `DiffView`,
`SearchBar`, `SearchResultsPanel`, `CommandPalette`, `ConfigDrawer`, and
`StatusBar` render state and emit
typed intent callbacks. Search opens on demand and closes after result
selection, so the contextual surface cannot block the Files navigator.

Opening a Compare entry keeps the tree beside the diff as one column with a
trailing status; the Files tab returns to the aligned two-pane tree. Below 720px
the diff takes the full width. Previous/next file and the command palette follow
the tree order under the active filters and are ordinary entries in the action
registry, mirrored by the native menu in `src-tauri/src/menu.rs`.

View mode is a multi-source inspector with source tabs, a single-column tree
for the active source, and per-source entry tabs. It uses View-specific state
and backend source handles instead of the Compare left/right slots. Root-level
UTF-8 text entries use a View-owned merge plan, so edits stay staged until Save
and preserve the same atomic rewrite/backup contract as Compare. Decompiled
classes, binary entries, signed archives, and entries inside nested archives
remain read-only. The entry preview carries the backend's `editable` verdict, so
the editor never unlocks an entry that staging would reject: preview content is
decoded lossily and cannot reveal invalid UTF-8 or NUL bytes on its own. The Compare status filter, the Compare content-line filter,
and cross-side merge controls do not render in View. The content filter is
display-only: it leaves Monaco's original models, line coordinates, navigation,
and staged merge operations intact.

Compare rows also take a modifier selection: Ctrl/Cmd-click toggles a row,
Shift-click takes the visible range, and a plain click returns to single
selection. Right-clicking a selected row copies the whole selection as one
batch, sized to the rows that actually have the source side, and a failed path
is reported without rolling back the ones that staged. Entries inside an
expanded archive stay outside the selection because they belong to that
archive's own staging flow.

Free text mode is a frontend workspace for ad hoc paste/type comparison. It
keeps editable left/right draft buffers separate from readonly confirmed diff
results. A result is created only when the user confirms comparison, and
confirmed results are stored in local temporary history with a fixed limit and
clear action.

Leaving a workspace that holds staged work - changing mode, or switching or
closing the active View source - opens a confirmation offering Save and
continue, Discard and continue, or Cancel. The navigation runs only once the
staged target is gone, so a slow save or a chained signed-archive confirmation
cannot switch away from work that was never written. Batch opens, such as
dropping several archives while staged, stay a per-entry status message because
each blocked path is reported on its own.

Startup and workspace motion use CSS animations and transitions, while reduced
motion suppresses nonessential animation. Geist and JetBrains Mono remain
self-hosted so the desktop bundle renders offline.

## Generic Boundary Rules

The following boundary rules continue to apply.

## Discovery Before Shape

Before proposing implementation shape, identify:

- Product surfaces: browser, mobile, desktop, CLI, API, worker, or service.
- Runtime stack: language, framework, database, queues, providers, and hosting.
- Core domains: the product concepts that deserve stable names and contracts.
- Boundary inputs: user input, API requests, webhooks, jobs, files, credentials,
  provider payloads, and environment configuration.
- Validation ladder: the smallest checks that can prove the selected stack.

Record stack choices in this document when they meaningfully constrain
future work.

## Default Layering

```text
domain
  <- application
      <- infrastructure
          <- interface
              <- app surfaces
```

## Candidate Structure

```text
app/
  domain/
    entities/
    value-objects/
    repositories/
    services/

  application/
    commands/
    queries/
    handlers/

  infrastructure/
    database/
    logging/
    notifications/

  interface/
    controllers/
    dto/
    presenters/
    routes/
    middlewares/

surfaces/
  browser/
  mobile/
  desktop/
  cli/
```

This is a thinking template, not a scaffold. Create real folders only when a
story enters implementation and the selected stack needs them.

## Dependency Rule

Inner layers must not depend on outer layers.

| Layer | May depend on | Must not depend on |
| --- | --- | --- |
| domain | nothing project-external except tiny pure utilities | framework, database, UI, provider, process/env |
| application | domain | framework, UI, provider, database concrete clients |
| infrastructure | domain, application | interface controllers or UI |
| interface | all backend layers | UI state or platform shell assumptions |
| app surfaces | API contracts and app-facing clients | domain internals directly |

## Parse-First Boundary Rule

Unknown data must be parsed at boundaries before it enters inner code.

Boundaries include:

- HTTP request bodies, params, and query strings.
- Session payloads and identity claims.
- Environment variables.
- Database rows returned from external clients.
- Platform shell payloads.
- Deep links, tokens, and signed URLs.
- Provider webhooks, events, and async payloads.

Target flow:

```text
unknown input
  -> parser
  -> typed DTO or command
  -> application use case
  -> domain object/value object
```

Inner layers should work with meaningful product types such as `UserId`,
`AccountId`, `WorkspaceId`, `Role`, `DateRange`, or domain-specific IDs,
rather than repeatedly validating raw strings.

## Command/Query Boundary

If the product has both reads and writes, keep command/query separation clear at
the code level even when the storage layer is simple:

- Commands mutate state and own audit side effects.
- Queries read state and format for consumers.
- Shared domain rules live in domain/application, not controllers.

## Observability Contract

The future server should emit one canonical JSON log line per request with:

- timestamp
- level
- request_id
- user_id when known
- action
- duration_ms
- status_code
- message

Audit logs are product records. Application logs are operational records. Do not
use one as a substitute for the other.

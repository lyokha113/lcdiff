# LCDiff

<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="96" alt="LCDiff app icon">
</p>

<p align="center">
  <strong>Inspect, compare, search, decompile, and safely merge Java archives.</strong>
</p>

<p align="center">
  A native desktop workbench for JAR, ZIP, WAR, EAR, folders, and free-text diffs.
  Decompiled Java stays read-only; saved merges always use the original entry bytes.
</p>

<p align="center">
  <a href="https://github.com/lyokha113/lcdiff/releases/latest">Download</a>
  · <a href="#features">Features</a>
  · <a href="#install">Install</a>
  · <a href="#quick-start">Quick start</a>
  · <a href="docs/DEVELOPMENT.md">Develop</a>
</p>

---

## See LCDiff in action

### Compare archives and folders

Load both sides, filter the tree by name or status, and open any matching entry
beside the tree as a source, bytecode, text, metadata, or hex diff. In a Compare
tab, switch line display between all content and differences to collapse long
unchanged regions.

![LCDiff Compare workspace: file tree with status filters beside a decompiled Java diff](docs/images/lcdiff-compare.png)

### Inspect one or many sources

View mode keeps multiple archives or folders open as source tabs and gives each
source its own entry workspace.

![LCDiff View workspace: two archives open as source tabs with a decompiled class](docs/images/lcdiff-view.png)

> Screenshots were captured directly from the LCDiff macOS desktop build using
> small local demo JARs.

## Features

| Area | What LCDiff provides |
| --- | --- |
| Three focused workspaces | **View** for inspection and staged edits to supported text entries, **Compare** for archive diff/merge, and **Free text** for pasted or typed snippets. Each keeps its in-session context when you switch modes. |
| Broad source support | Open JAR, ZIP, WAR, EAR, directories, and common text files from pickers, drag-and-drop, or the operating system. |
| Lazy archive browser | Navigate large archives without eagerly extracting everything; nested archives expand only when requested. |
| Structural comparison | CRC-based added, removed, changed, metadata-only, and identical states with aligned left/right trees and filters by name and status. Left is the old side: `+` marks entries only on the right, `−` entries only on the left. Drop exactly two sources together to open a Compare pair, and stage edits to supported text entries even when the entry exists on only one side. |
| View source tabs | Drop multiple sources into **View** to open them as independent source tabs; use **Expand all folders** and **Collapse all folders** in Files to navigate each source quickly. |
| Free-text inputs | Paste or type drafts, drop one or two UTF-8 text files into the left/right drafts, and use **Clear drafts** to start over without clearing temporary result history. |
| Java decompilation | Read-only Java through Vineflower, CFR, JD-Core, or JD-Core v0, with ASM Textifier bytecode as a separate view. |
| Monaco diff workspace | Source, bytecode, and text diffs with tabs, line navigation, **All / Differences** line display, whitespace controls, font settings, and compact layouts. Differences keeps local context and lets Monaco reveal collapsed unchanged regions on demand. |
| Fast navigation | Command palette for files and commands (`Cmd/Ctrl+K`), previous/next file stepping, arrow-key movement in the tree, and a resizable divider between tree and diff. |
| Rebuild detection | Classes that differ only in line numbers and other debug data move to **meta only** by themselves, and so do nested JARs that contain nothing but such classes and build metadata. |
| Command line | `lcdiff diff` prints what really changed between two JARs or folders of JARs, as text or JSON; `lcdiff <left> <right> --focus <class>` opens Compare on that class. |
| Binary inspection | Size, CRC, SHA-256, metadata, and hex previews when an entry is not safely renderable as text. |
| Deep search | Path, text, constant-pool, and optional decompiled-source search with cancellable background work and clickable results. |
| Safe staged merge | Copy selected entries or hunks between sides, review pending changes, then save atomically with optional backups. For cumulative work, create a session-only temporary target from an empty archive or a copy of one source, merge replacement sources into it, then explicitly save or discard it. |
| Signed-JAR guard rails | Warnings before rewriting signed archives or discarding staged work. |
| Native desktop integration | File associations, Finder/Explorer open-with support, keyboard shortcuts, themes, and installed editor fonts. |
| In-app updates | Automatic checks plus signed native updater artifacts; GitHub Releases remains the fallback when native update is unavailable. |

### The safety contract

- Decompiled Java is a view, never a write path.
- Archive merges copy original entry bytes.
- Changes are staged before save.
- A temporary merge target is session-only until **Save temp as**; **Discard temp** removes only that temporary workspace.
- Saves are atomic and can preserve a `.bak` backup. A folder backup never replaces an existing `.bak` folder.
- Signed archives and destructive transitions require confirmation.

## Install

Download the newest build from
[GitHub Releases](https://github.com/lyokha113/lcdiff/releases/latest).

### macOS

Download `LCDiff-<version>-aarch64.dmg`, open it, and move LCDiff to
Applications.

LCDiff is currently distributed without Apple Developer ID notarization. If
macOS reports that the app is damaged, close LCDiff, download the matching
release helper, and run it on the DMG:

```bash
bash install-macos.sh LCDiff-<version>-aarch64.dmg
```

### Ubuntu

Choose the artifact matching the installed Ubuntu LTS release:

| Ubuntu | Artifact |
| --- | --- |
| 22.04 LTS | `ubuntu22.04-amd64` AppImage or `.deb` |
| 24.04 LTS | `ubuntu24.04-amd64` AppImage or `.deb` |

Close LCDiff first; the installer does not replace a running app.

```bash
bash install-linux.sh LCDiff_<version>_ubuntu22.04_amd64.AppImage
bash install-linux.sh LCDiff_<version>_ubuntu22.04_amd64.deb
```

### Arch Linux

```bash
yay -S lcdiff
# or
paru -S lcdiff
```

### Windows

Download `LCDiff-<version>-windows-x64-setup.exe` on Windows 10 or 11.
Unsigned builds may display a SmartScreen warning until Authenticode signing is
configured. Release builds use the Windows GUI subsystem, so the packaged app
launches without a console window.

## Automatic updates

LCDiff checks for a newer version at startup when automatic checks are enabled.
You can also open **Preferences → Misc → Updates → Check for updates**.

Release builds use per-platform signed updater metadata. If the current package
cannot complete a native update, LCDiff opens the matching GitHub Release so you
can install it manually.

## Quick start

### Inspect a source

1. Choose **View**.
2. Open a JAR, ZIP, WAR, EAR, folder, or text file.
3. Expand the tree and select an entry.
4. Edit supported text entries, review the pending change, then save when ready.
5. Decompiled source, bytecode, metadata, and binary views remain read-only.

### Compare and merge

1. Choose **Compare**.
2. Open the left and right sources.
3. Filter the file tree by name or status and select an entry; step through the
   rest with **Previous file** and **Next file**.
4. Use **All** to inspect full content or **Differences** to focus on changed
   blocks with nearby context; expand a collapsed region when you need it.
5. Inspect the diff, then stage an entry, text hunk, or supported one-sided
   text edit in the intended direction.
6. Review pending changes and save the target. For a cumulative merge, choose
   **Create temp target...** on one side, select **Empty** or **Copy current
   source**. For each replacement source, preview conflicts, choose overwrite
   or skip, stage the decisions, then choose **Apply**. Repeat for more
   sources, then choose **Save temp as** or **Discard temp**.

### Compare from a terminal

```bash
lcdiff diff old.jar new.jar --json          # only real changes, with code diffs
lcdiff diff old/lib new/lib                 # every JAR: changed, rebuilt, added, removed
lcdiff old.jar new.jar --focus com.x.Order  # open Compare on one class
```

`diff` leaves out classes that were only built again and counts inner classes
with their outer class. In folders it pairs JARs whose names differ only by
version, such as `server-SNAPSHOT.jar` and `server.jar`; names that could pair
in more than one way are listed and left unpaired. Differing manifests, Maven
files, and signatures are listed as build metadata. The exit code is 0 after
comparing and 2 on an error.

The `lcdiff` command comes with the Linux packages. On macOS, install with
`LCDIFF_LINK_CLI=1 bash install-macos.sh LCDiff-<version>-aarch64.dmg`, or run
`/Applications/LCDiff.app/Contents/MacOS/lcdiff-desktop` directly. On Windows,
run `lcdiff-desktop.exe` from the install folder.

### Compare pasted text

Choose **Free text**, edit or drop one or two UTF-8 text files into the drafts,
and confirm the comparison. **Clear drafts** clears both inputs without removing
the confirmed results, which remain read-only in bounded local temporary history
until cleared.

### Search

Open Search from the left rail or press `Cmd/Ctrl+F`. Start with fast path or
text search; use constant-pool or deep decompiled-source search only when the
surface result is not enough.

## Keyboard shortcuts

`Cmd` is used on macOS and `Ctrl` on Linux/Windows for command-style
shortcuts.

| Action | Shortcut |
| --- | --- |
| Open left/source file | `Cmd/Ctrl+O` |
| Open left/source directory | `Cmd/Ctrl+Alt+O` |
| Open right file | `Cmd/Ctrl+Shift+O` |
| Open right directory | `Cmd/Ctrl+Alt+Shift+O` |
| Search | `Cmd/Ctrl+F` |
| Command palette | `Cmd/Ctrl+K` |
| Save staged target | `Cmd/Ctrl+S` |
| Preferences | `Cmd/Ctrl+,` |
| Keyboard shortcuts | `Cmd/Ctrl+/` |
| Next / previous tab | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| Close active tab | `Cmd/Ctrl+W` |
| Next / previous file | `Cmd/Ctrl+Shift+]` / `Cmd/Ctrl+Shift+[` |
| Copy entry to left / right | `Alt+[` / `Alt+]` |

The complete shortcut reference is available inside LCDiff.

## Platform notes

- Decompile and bytecode views use the bundled Java 17 sidecar.
- On Linux Wayland, Browse and direct path input are the most reliable open
  paths. If drag-and-drop misbehaves, try `GDK_BACKEND=x11 lcdiff`.
- AppImage installation does not require root; `.deb` installation does.
- Arch uses AUR rather than a GitHub Linux bundle.
- Windows installers are produced by GitHub-hosted Windows runners.

## Development

Architecture, setup, validation, packaging, and release operations live in:

- [Architecture](docs/ARCHITECTURE.md)
- [Development](docs/DEVELOPMENT.md)
- [macOS operations](docs/OPERATIONS_MACOS.md)
- [Platform validation](docs/PLATFORM_VALIDATION.md)
- [Releasing](docs/RELEASING.md)

The main local umbrella gate is:

```bash
npm run verify:all
```

Full release verification also includes the Rust workspace gates, JVM sidecar
smoke test, and a packaged desktop launch. See
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for exact commands.

## License

MIT

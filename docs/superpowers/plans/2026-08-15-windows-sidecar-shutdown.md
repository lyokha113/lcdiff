# Windows Sidecar Shutdown Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close LCDiff without leaving a JVM child behind and prevent the JVM sidecar from creating a Windows console window.

**Architecture:** Keep `AppState` as the owner of the three `SidecarClient` workers. Configure the existing Java `Command` with a Windows-only native creation flag, expose explicit sidecar shutdown through `AppState`, and call it from the existing Tauri run-event adapter before `App::run` exits directly.

**Tech Stack:** Rust, Tauri 2.11, Java 17 sidecar, PowerShell Windows process inspection.

## Global Constraints

- Keep the existing eager sidecar warm-start and three-worker ownership model.
- Preserve temporary-target, recovery, and staged-change close confirmation behavior.
- Do not add a dependency, shell wrapper, alternate Java launcher, IPC command, or frontend state.
- Use `CREATE_NO_WINDOW` only when compiling for Windows.
- Local verification cannot replace the Windows process-tree gate.

---

### Task 1: Capture the Windows shutdown regression before production changes

**Files:**
- Create: `scripts/verify-windows-sidecar-shutdown.ps1`

**Interfaces:**
- Consumes: an already-built `lcdiff-desktop.exe` with assembled sidecar resources.
- Produces: `verify-windows-sidecar-shutdown.ps1 -Path <exe> -TimeoutSeconds <n>`.

- [ ] **Step 1: Add the process-tree smoke script**

Create the script with this behavior:

```powershell
param(
  [string] $Path = "target\release\lcdiff-desktop.exe",
  [int] $TimeoutSeconds = 15
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not $IsWindows) { throw "Windows is required." }
if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
  throw "LCDiff executable not found: $Path"
}

$app = Start-Process -FilePath (Resolve-Path $Path) -PassThru
$javaPid = $null
$startupDeadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
try {
  while ([DateTime]::UtcNow -lt $startupDeadline -and $null -eq $javaPid) {
    Start-Sleep -Milliseconds 100
    $java = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($app.Id)" |
      Where-Object Name -eq "java.exe" |
      Select-Object -First 1
    if ($null -ne $java) { $javaPid = [int] $java.ProcessId }
  }
  if ($null -eq $javaPid) { throw "warmed Java sidecar was not observed" }

  $app.Refresh()
  if (-not $app.CloseMainWindow()) { throw "LCDiff main window did not accept close" }
  if (-not $app.WaitForExit($TimeoutSeconds * 1000)) { throw "LCDiff did not exit" }

  $exitDeadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  while ([DateTime]::UtcNow -lt $exitDeadline -and (Get-Process -Id $javaPid -ErrorAction SilentlyContinue)) {
    Start-Sleep -Milliseconds 100
  }
  if (Get-Process -Id $javaPid -ErrorAction SilentlyContinue) {
    throw "Java sidecar $javaPid survived LCDiff exit"
  }
} finally {
  $cleanupPids = @($app.Id)
  if ($null -ne $javaPid) { $cleanupPids += $javaPid }
  Get-Process -Id $cleanupPids -ErrorAction SilentlyContinue | Stop-Process -Force
}
```

- [ ] **Step 2: Run against unpatched `v0.3.13` and verify RED on Windows**

Run from a clean `fe4eda5` checkout after assembling resources and building the release executable:

```powershell
scripts\verify-windows-sidecar-shutdown.ps1 -Path target\release\lcdiff-desktop.exe
```

Expected: FAIL because the host does not close or the recorded `java.exe` survives. If it passes, stop implementation of the shutdown half and capture the actual remaining process name, PID, parent PID, and command line; the console-window fix remains independently valid.

- [ ] **Step 3: Commit the standalone regression gate**

```bash
git add scripts/verify-windows-sidecar-shutdown.ps1
git commit -m "test: capture Windows sidecar shutdown"
```

---

### Task 2: Spawn the Windows JVM without a console

**Files:**
- Modify: `src-tauri/src/sidecar_process.rs:204-218`
- Test: `src-tauri/src/sidecar_process.rs:400-573`

**Interfaces:**
- Consumes: existing `std::process::Command` sidecar spawn path.
- Produces: `configure_sidecar_process(&mut Command)` and `windows_sidecar_creation_flags() -> u32`.

- [ ] **Step 1: Add a failing contract test**

```rust
#[test]
fn windows_sidecar_creation_flags_disable_console() {
    assert_eq!(super::windows_sidecar_creation_flags(), 0x0800_0000);
    assert!(include_str!("sidecar_process.rs")
        .contains("configure_sidecar_process(&mut process);"));
}
```

- [ ] **Step 2: Run the focused test and verify RED**

```bash
cargo test --manifest-path src-tauri/Cargo.toml windows_sidecar_creation_flags_disable_console
```

Expected: compilation fails because `windows_sidecar_creation_flags` does not exist.

- [ ] **Step 3: Add the minimal Windows-only configuration**

```rust
#[cfg(any(windows, test))]
fn windows_sidecar_creation_flags() -> u32 {
    0x0800_0000
}

#[cfg(windows)]
fn configure_sidecar_process(command: &mut Command) {
    use std::os::windows::process::CommandExt;

    command.creation_flags(windows_sidecar_creation_flags());
}

#[cfg(not(windows))]
fn configure_sidecar_process(_command: &mut Command) {}
```

In `SidecarClient::start`, retain the arguments and stdio configuration, call `configure_sidecar_process(&mut process)`, then call `.spawn()`.

- [ ] **Step 4: Verify GREEN**

```bash
cargo test --manifest-path src-tauri/Cargo.toml sidecar_process::tests
```

Expected: all sidecar-process tests pass.

- [ ] **Step 5: Commit Task 2**

```bash
git add src-tauri/src/sidecar_process.rs
git commit -m "fix: hide Windows sidecar console"
```

---

### Task 3: Explicitly stop all sidecars on Tauri exit

**Files:**
- Modify: `src-tauri/src/sidecar_process.rs:228-249`
- Modify: `src-tauri/src/state.rs:628`
- Modify: `src-tauri/src/menu.rs:337-354`
- Modify: `src-tauri/src/ipc_contracts.rs:263-274,710-735`
- Test: `src-tauri/src/sidecar_process.rs:551-572`
- Test: `src-tauri/src/ipc_contracts.rs:710-735`

**Interfaces:**
- Consumes: `AppState.sidecar`, `AppState.prefetch_sidecar`, and `AppState.deep_search_sidecar`.
- Produces: `SidecarClient::shutdown(&mut self)` and `AppState::shutdown_sidecars(&self)`.

- [ ] **Step 1: Add failing behavior and routing tests**

Duplicate the existing Unix cancellation test, name it `shutdown_stops_running_process`, and call `client.shutdown()` instead of `cancel_current_request()`.

Extend `routing_helper_calls` with:

```rust
("shutdown_sidecars(", "shutdown_sidecars")
```

Then require the run-event route and all worker fields:

```rust
assert_eq!(
    routing_helper_calls(function_body(MENU_SOURCE, "handle_run_event")),
    ["shutdown_sidecars", "store_and_emit_open_paths"],
);

let shutdown = function_body(include_str!("state.rs"), "shutdown_sidecars");
for worker in ["sidecar", "prefetch_sidecar", "deep_search_sidecar"] {
    assert!(shutdown.contains(worker), "shutdown must cover {worker}");
}
```

- [ ] **Step 2: Run the focused tests and verify RED**

```bash
cargo test --manifest-path src-tauri/Cargo.toml shutdown_stops_running_process
cargo test --manifest-path src-tauri/Cargo.toml locks_native_open_and_menu_producers_to_their_event_helpers
```

Expected: compilation fails because `shutdown` and `shutdown_sidecars` do not exist.

- [ ] **Step 3: Add the minimum shared shutdown path**

Expose the existing stop operation:

```rust
pub(crate) fn shutdown(&mut self) {
    self.stop();
}
```

Add to `AppState`:

```rust
pub(crate) fn shutdown_sidecars(&self) {
    for worker in [
        &self.sidecar,
        &self.prefetch_sidecar,
        &self.deep_search_sidecar,
    ] {
        if let Ok(mut worker) = worker.lock() {
            worker.shutdown();
        }
    }
}
```

At the start of `handle_run_event`, before macOS `Opened` handling, add:

```rust
if matches!(&event, RunEvent::Exit)
    && let Some(state) = app.try_state::<SharedState>()
    && let Ok(state) = state.lock()
{
    state.shutdown_sidecars();
}
```

Delete the non-macOS no-op binding because both arguments are now used on every desktop platform.

- [ ] **Step 4: Verify GREEN and run Rust gates**

```bash
cargo fmt --all -- --check
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

Expected: all commands exit 0.

- [ ] **Step 5: Commit Task 3**

```bash
git add src-tauri/src/sidecar_process.rs src-tauri/src/state.rs src-tauri/src/menu.rs src-tauri/src/ipc_contracts.rs
git commit -m "fix: stop sidecars before app exit"
```

---

### Task 4: Make the Windows runtime check a release gate

**Files:**
- Modify: `scripts/build-windows.ps1:75-84`
- Modify: `scripts/verify-windows-platform.ps1:67-72`
- Test: `scripts/verify-windows-sidecar-shutdown.ps1`

**Interfaces:**
- Consumes: the Task 1 PowerShell script and built debug/release executables.
- Produces: automatic process-tree checks in both Windows build paths.

- [ ] **Step 1: Wire the release and platform scripts**

After release bundle creation, add:

```powershell
Invoke-Step "verify Windows sidecar shutdown" {
  scripts/verify-windows-sidecar-shutdown.ps1 -Path "target\release\lcdiff-desktop.exe"
}
```

After debug bundle creation in `verify-windows-platform.ps1`, add the same step using `target\debug\lcdiff-desktop.exe`. Do not run it when `-SkipBundle` is supplied.

- [ ] **Step 2: Run Windows GREEN verification**

```powershell
scripts\build-windows.ps1 -Bundles nsis
```

Expected: GUI subsystem, sidecar smoke, process-tree shutdown, bundle, and updater artifact checks all pass.

- [ ] **Step 3: Run local non-Windows regression gates**

```bash
npm test
npm run verify:all
cargo fmt --all -- --check
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
git diff --check
```

Expected: all local commands exit 0. Report the Windows runtime gate separately; do not imply it ran locally.

- [ ] **Step 4: Commit Task 4**

```bash
git add scripts/build-windows.ps1 scripts/verify-windows-platform.ps1
git commit -m "test: verify Windows sidecar shutdown"
```
